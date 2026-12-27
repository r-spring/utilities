import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { detectFile } from '../detect/index.js';
import { extensionForFormat } from '../handlers/common.js';
import { killTree } from '../process/killTree.js';
import type { ResolvedTool, Toolbox } from '../toolchain/toolbox.js';
import { type Logger, type ProgressReporter, UserError, nullLogger } from '../types.js';
import { sha256File } from '../util/hash.js';
import { prepareGhidra } from './ghidraNatives.js';
import { BRIDGE_SCRIPT, type GhidraLaunch, ghidraEnv, ghidraLaunch, headlessArgs } from './ghidraLaunch.js';
import { analyseIntoProject, type GhidraProjectStore, PROJECT_NAME, type ProjectState } from './ghidraProject.js';
import type {
  CrossReferences,
  DecompileFunctionOptions,
  DecompileStatus,
  DecompiledFunction,
  NativeFunction,
  NativeSession,
  NativeSessions,
  NativeString,
  OpenSessionOptions,
  ProgramInfo,
  StringQuery,
} from './session.js';

/**
 * Ghidra sessions: one Ghidra process per open program, kept running so that each
 * function is decompiled when it is asked for, without analysing again.
 *
 * A session runs `analyzeHeadless <project> -process <program> -noanalysis` with the
 * post-script scripts/ghidra/DecompilatorBridge.java, which answers requests on stdin
 * (protocol in the script's header). Requests carry a random token that the process
 * gets in its environment. The program was imported and analysed once before, into a
 * project saved by its SHA-256 (ghidraProject.ts), so opening it again costs seconds.
 *
 * Processes never outlive their window: idle sessions close after `idleMs`, the
 * window closes all of them, a request that gets no answer in time kills its
 * process tree, and a session whose stdin closes (the editor crashed) ends itself.
 */

/** File formats a session opens (the Ghidra handler's formats). */
export const NATIVE_FORMATS: ReadonlySet<string> = new Set(['pe', 'elf', 'macho', 'macho-universal', 'mz', 'nuitka', 'cython-module']);

/** The marker of a function file that is decompiled when it is opened. */
export const PENDING_RE = /\/\* decompilator:pending ([A-Za-z0-9_.:]{1,80}) \*\//;

const START_TIMEOUT_MS = 5 * 60_000;
const QUIT_GRACE_MS = 60_000;
const MAX_LINE = 256 * 1024 * 1024;
const DEFAULT_IDLE_MS = 10 * 60_000;

function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** The project is open in another process (another window's session). */
class ProjectLockedError extends UserError {}

/** No saved analysis exists and no file was given to analyse. */
class NoSavedProjectError extends UserError {}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  onProgress?: ((done: number, total: number) => void) | undefined;
  cleanup(): void;
}

interface RequestOptions {
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  onProgress?: ((done: number, total: number) => void) | undefined;
  /** Stop the process when the request is cancelled (it cannot be interrupted otherwise). */
  killOnAbort?: boolean | undefined;
}

/** The Ghidra process of one session and its line protocol. */
class Bridge {
  private readonly pending = new Map<number, Pending>();
  private readonly recent: string[] = [];
  private nextId = 1;
  private exited = false;
  private exitInfo = '';
  private onReady: (() => void) | undefined;
  private onReadyFail: ((err: Error) => void) | undefined;
  private readonly exitListeners: (() => void)[] = [];

  private constructor(
    private readonly child: ChildProcess,
    private readonly token: string,
    private readonly logger: Logger,
  ) {
    const outState = { parts: [] as string[], size: 0 };
    const errState = { parts: [] as string[], size: 0 };
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk: Buffer) => this.feed(outDecoder.write(chunk), outState, (l) => this.onLine(l)));
    child.stderr?.on('data', (chunk: Buffer) => this.feed(errDecoder.write(chunk), errState, (l) => this.remember(l)));
    child.stdin?.on('error', () => undefined);
    child.on('error', (err) => this.ended(`it could not start: ${err.message}`));
    child.on('exit', (code, signal) => this.ended(`exit code ${code ?? signal ?? '?'}`));
  }

  static async start(o: {
    launch: GhidraLaunch;
    projectDir: string;
    programName: string;
    tempDir: string;
    logger: Logger;
    signal?: AbortSignal | undefined;
  }): Promise<Bridge> {
    const token = randomBytes(32).toString('hex');
    const args = headlessArgs(o.launch, o.tempDir, [
      o.projectDir,
      PROJECT_NAME,
      '-process',
      o.programName,
      '-noanalysis',
      '-scriptPath',
      o.launch.scriptsDir,
      '-postScript',
      BRIDGE_SCRIPT,
      '-scriptlog',
      path.join(o.tempDir, 'ghidra-session.log'),
    ]);
    o.logger.debug(`ghidra session: starting on ${o.projectDir}`);
    const child = spawn(o.launch.java.path, args, {
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: o.tempDir,
      env: ghidraEnv(o.launch, { DECOMPILATOR_BRIDGE_TOKEN: token }),
    });
    const bridge = new Bridge(child, token, o.logger);
    await bridge.waitReady(START_TIMEOUT_MS, o.signal);
    return bridge;
  }

  get alive(): boolean {
    return !this.exited;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  onExit(listener: () => void): void {
    if (this.exited) listener();
    else this.exitListeners.push(listener);
  }

  request(command: string, args: readonly string[], opts: RequestOptions): Promise<unknown> {
    if (this.exited) return Promise.reject(new UserError(this.describeEnd()));
    if (opts.signal?.aborted) return Promise.reject(new UserError('Cancelled.'));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        this.pending.delete(id);
        cleanup();
        if (opts.killOnAbort) void this.kill();
        reject(new UserError('Cancelled.'));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanup();
        this.logger.warn(`ghidra session: no answer to "${command}" within ${Math.round(opts.timeoutMs / 1000)} s; stopping it`);
        void this.kill();
        reject(new UserError(`Ghidra did not answer within ${Math.round(opts.timeoutMs / 1000)} seconds, so its session was stopped.`));
      }, opts.timeoutMs);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, onProgress: opts.onProgress, cleanup });
      this.child.stdin?.write(`${[this.token, String(id), command, ...args].join('\t')}\n`);
    });
  }

  /** Ask Ghidra to stop (it saves renamed functions), and kill it if it does not. */
  async close(): Promise<void> {
    if (this.exited) return;
    const gone = new Promise<void>((resolve) => this.onExit(resolve));
    try {
      this.child.stdin?.write(`${this.token}\t0\tquit\n`);
      this.child.stdin?.end();
    } catch {
      // the pipe is already closed
    }
    const timer = setTimeout(() => void this.kill(), QUIT_GRACE_MS);
    await gone;
    clearTimeout(timer);
  }

  async kill(): Promise<void> {
    if (this.exited) return;
    const gone = new Promise<void>((resolve) => this.onExit(resolve));
    await killTree(this.child);
    // 'exit' normally follows at once; do not hang if it does not.
    await Promise.race([gone, new Promise<void>((resolve) => setTimeout(resolve, 5_000).unref())]);
  }

  private waitReady(timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.exited) {
        reject(this.endError());
        return;
      }
      const done = (err?: Error): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.onReady = undefined;
        this.onReadyFail = undefined;
        if (err) reject(err);
        else resolve();
      };
      const onAbort = (): void => {
        void this.kill();
        done(new UserError('Cancelled.'));
      };
      const timer = setTimeout(() => {
        void this.kill();
        done(new UserError(`Ghidra did not open the analysed program within ${Math.round(timeoutMs / 1000)} seconds. ${this.recentErrors()}`.trim()));
      }, timeoutMs);
      this.onReady = () => done();
      this.onReadyFail = (err) => done(err);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private feed(text: string, state: { parts: string[]; size: number }, onLine: (line: string) => void): void {
    let start = 0;
    for (;;) {
      const i = text.indexOf('\n', start);
      if (i < 0) break;
      const piece = text.slice(start, i);
      const line = state.parts.length > 0 ? state.parts.join('') + piece : piece;
      state.parts = [];
      state.size = 0;
      onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
      start = i + 1;
    }
    if (start < text.length) {
      state.parts.push(text.slice(start));
      state.size += text.length - start;
      if (state.size > MAX_LINE) {
        state.parts = [];
        state.size = 0;
        this.logger.warn('ghidra session: an output line was too long; stopping it');
        void this.kill();
      }
    }
  }

  private onLine(line: string): void {
    if (line.startsWith('#DCB\t')) {
      const m = /^#DCB\t(\d+)\t(ok|err)\t/.exec(line);
      if (!m) return;
      const id = Number(m[1]);
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      p.cleanup();
      let value: unknown;
      try {
        value = JSON.parse(line.slice(m[0].length));
      } catch {
        p.reject(new Error('Ghidra sent a reply that is not JSON.'));
        return;
      }
      if (m[2] === 'ok') p.resolve(value);
      else p.reject(new UserError(`Ghidra: ${typeof value === 'string' ? value : 'the request failed'}`));
      return;
    }
    if (line.startsWith('#DCB-PROGRESS\t')) {
      const [, id, done, total] = line.split('\t');
      this.pending.get(Number(id))?.onProgress?.(Number(done), Number(total));
      return;
    }
    if (line.startsWith('#DCB-READY\t')) {
      this.onReady?.();
      return;
    }
    if (line.startsWith('#DCB-FATAL\t') || line.startsWith('#DCB-NOTE\t')) {
      this.logger.warn(`ghidra session: ${line.slice(line.indexOf('\t') + 1)}`);
    }
    this.remember(line);
  }

  private remember(line: string): void {
    if (!line.trim()) return;
    this.logger.trace(`ghidra: ${line}`);
    this.recent.push(line.trim().slice(0, 300));
    if (this.recent.length > 40) this.recent.shift();
  }

  private recentErrors(): string {
    const errors = this.recent.filter((l) => /ERROR|Exception|FATAL/.test(l)).slice(-3);
    return errors.length > 0 ? `Ghidra said: ${errors.join(' | ')}` : '';
  }

  private locked(): boolean {
    return /Unable to lock project|LockException|project is locked|locked by another/i.test(this.recent.join('\n'));
  }

  private describeEnd(): string {
    return `Ghidra's session ended (${this.exitInfo || 'stopped'}). ${this.recentErrors()}`.trim();
  }

  private endError(): Error {
    if (this.locked()) {
      return new ProjectLockedError('The analysed program is open in Ghidra in another VS Code window.');
    }
    return new UserError(`Ghidra stopped before the program was open (${this.exitInfo}). ${this.recentErrors()}`.trim());
  }

  private ended(info: string): void {
    if (this.exited) return;
    this.exited = true;
    this.exitInfo = info;
    const message = this.describeEnd();
    for (const p of this.pending.values()) {
      p.cleanup();
      p.reject(new UserError(message));
    }
    this.pending.clear();
    this.onReadyFail?.(this.endError());
    for (const l of this.exitListeners.splice(0)) l();
  }
}

// -------------------------------------------------------------------------------------
// One session
// -------------------------------------------------------------------------------------

interface RawDecompiled {
  function: NativeFunction;
  status: DecompileStatus;
  text: string;
  error: string | null;
  durationMs: number;
}

interface RawRef {
  address: string;
  fullName: string;
}

interface RawXrefs {
  function: RawRef | null;
  callers: RawRef[];
  callees: RawRef[];
  references: { from: string; to: string; kind: string; fromFunction: RawRef | null }[];
}

interface RawInfo {
  format: string;
  language: string;
  compiler: string;
  imageBase: string;
  entryPoints: string[];
  functionCount: number;
  primary: string | null;
}

/** A function's file as the output folder holds it: header comments and C code, or why it failed. */
export interface FunctionFile {
  function: NativeFunction;
  status: DecompileStatus;
  text: string;
  error?: string | undefined;
  durationMs: number;
}

export interface FillOptions {
  /** About how long this call may take; functions being decompiled then are finished first. */
  seconds: number;
  timeoutSeconds: number;
  workers: number;
}

export interface ExportOptions {
  /** Seconds to spend decompiling functions ahead (main always); the rest are decompiled when opened. */
  aheadSeconds: number;
  /** Seconds the decompiler may spend on one function. */
  timeoutSeconds: number;
  /** Decompiler processes side by side. */
  workers?: number | undefined;
  /** Shown as the index's title. */
  title: string;
  /** Lines for the index's Notes section. */
  notes: readonly string[];
  /** Limit for the whole export. */
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
}

export interface ExportSummary {
  total: number;
  decompiled: number;
  failed: number;
  pending: number;
  /** Functions that timed out and are being tried once more with a longer limit (`fill` only). */
  retrying?: number | undefined;
  /** The file to open first, relative to the output folder. */
  primary: string | null;
}

export class GhidraSession implements NativeSession {
  private busy = 0;
  private used = Date.now();
  private closing: Promise<void> | undefined;

  constructor(
    readonly info: ProgramInfo,
    private readonly bridge: Bridge,
    /** The saved analysis this session reads. */
    readonly state: ProjectState,
    /** True when the project was open in another window, so this session reads a copy and renames are not kept. */
    readonly readOnlyCopy: boolean,
    private readonly onRenamed?: ((address: string, name: string) => Promise<void>) | undefined,
  ) {}

  get open(): boolean {
    return this.bridge.alive && this.closing === undefined;
  }

  /** The process id, for tests and logs. */
  get pid(): number | undefined {
    return this.bridge.pid;
  }

  /** When the last request finished, or undefined while one runs. */
  get idleSince(): number | undefined {
    return this.busy > 0 ? undefined : this.used;
  }

  onExit(listener: () => void): void {
    this.bridge.onExit(listener);
  }

  private async call<T>(command: string, args: readonly string[], opts: RequestOptions): Promise<T> {
    if (!this.open) throw new UserError('This Ghidra session is closed.');
    this.busy++;
    this.used = Date.now();
    try {
      return (await this.bridge.request(command, args, opts)) as T;
    } finally {
      this.busy--;
      this.used = Date.now();
    }
  }

  listFunctions(): Promise<NativeFunction[]> {
    return this.call<NativeFunction[]>('functions', [], { timeoutMs: 5 * 60_000 });
  }

  async decompileFunction(target: string, opts: DecompileFunctionOptions = {}): Promise<DecompiledFunction> {
    const r = await this.decompileFile(target, opts);
    return { function: r.function, status: r.status, code: r.status === 'ok' ? r.text : undefined, error: r.error, durationMs: r.durationMs };
  }

  /** A function's whole file text, as the output folder holds it. */
  async decompileFile(target: string, opts: DecompileFunctionOptions = {}): Promise<FunctionFile> {
    const seconds = Math.max(1, Math.min(3600, Math.round(opts.timeoutSeconds ?? 60)));
    const r = await this.call<RawDecompiled>('decompile', [b64(target), String(seconds)], {
      timeoutMs: seconds * 1000 + 120_000,
      signal: opts.signal,
    });
    return { function: r.function, status: r.status, text: r.text, error: r.error ?? undefined, durationMs: r.durationMs };
  }

  async xrefs(target: string): Promise<CrossReferences> {
    const r = await this.call<RawXrefs>('xrefs', [b64(target)], { timeoutMs: 5 * 60_000 });
    return {
      function: r.function ?? undefined,
      callers: r.callers,
      callees: r.callees,
      references: r.references.map((x) => ({ from: x.from, to: x.to, kind: x.kind, fromFunction: x.fromFunction ?? undefined })),
    };
  }

  strings(query: StringQuery = {}): Promise<{ total: number; items: NativeString[] }> {
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const limit = Math.max(1, Math.min(5000, Math.floor(query.limit ?? 200)));
    return this.call<{ total: number; items: NativeString[] }>('strings', [String(offset), String(limit), b64(query.contains ?? '')], {
      timeoutMs: 5 * 60_000,
    });
  }

  async rename(target: string, newName: string): Promise<NativeFunction> {
    const f = await this.call<NativeFunction>('rename', [b64(target), b64(newName)], { timeoutMs: 2 * 60_000 });
    if (!this.readOnlyCopy) await this.onRenamed?.(f.address, f.name);
    return f;
  }

  /** Keep this session open while `fn` runs, also between its requests. */
  async keep<T>(fn: () => Promise<T>): Promise<T> {
    this.busy++;
    try {
      return await fn();
    } finally {
      this.busy--;
      this.used = Date.now();
    }
  }

  /**
   * Decompile functions an export left pending in `outDir`, for about `seconds`. Other
   * requests are answered between two calls. Call `fillSave` after the last one.
   */
  fill(outDir: string, o: FillOptions): Promise<ExportSummary> {
    return this.call<ExportSummary>('fill', [b64(outDir), String(o.seconds), String(o.timeoutSeconds), String(o.workers)], {
      timeoutMs: (o.seconds + o.timeoutSeconds) * 1000 + 5 * 60_000,
    });
  }

  /** Bring the index in `outDir` up to date with what `fill` decompiled. */
  fillSave(outDir: string): Promise<ExportSummary> {
    return this.call<ExportSummary>('fillsave', [b64(outDir)], { timeoutMs: 5 * 60_000 });
  }

  /** Write the output folder: index, one file per function (decompiled ahead or when opened), strings, imports, exports, sections, call graph. */
  export(outDir: string, o: ExportOptions): Promise<ExportSummary> {
    return this.call<ExportSummary>(
      'export',
      [b64(outDir), String(Math.max(0, Math.round(o.aheadSeconds))), String(Math.max(1, Math.round(o.timeoutSeconds))), b64(o.title), b64(o.notes.join('\n')), String(o.workers ?? 1)],
      {
        timeoutMs: o.timeoutMs,
        signal: o.signal,
        killOnAbort: true,
        onProgress: (done, total) => o.progress?.report({ message: `Ghidra: writing function ${done} of ${total}` }),
      },
    );
  }

  close(): Promise<void> {
    this.closing ??= this.bridge.close();
    return this.closing;
  }

  /** Stop at once, without saving. */
  kill(): Promise<void> {
    this.closing ??= this.bridge.kill();
    return this.closing;
  }
}

// -------------------------------------------------------------------------------------
// The sessions of a window
// -------------------------------------------------------------------------------------

export interface GhidraSessionsOptions {
  toolbox: Toolbox;
  /** The extension root (holds scripts/ghidra). */
  resourcesDir: string;
  store: GhidraProjectStore;
  logger?: Logger | undefined;
  /** Time limit for analysing one program. */
  processTimeoutMs: () => number;
  /** Close a session unused for this long. Default 10 minutes; 0 keeps sessions until closed. */
  idleMs?: number | undefined;
  /** Live sessions at most; opening one more closes the least recently used idle one. Default 2. */
  maxSessions?: number | undefined;
}

export interface SessionInput {
  /** The file the user chose. */
  path: string;
  name: string;
  /** The extension Ghidra should see (".exe", ".so"...). */
  extension: string;
}

interface StartRequest extends OpenSessionOptions {
  input?: SessionInput | undefined;
  tools?: { ghidra: ResolvedTool; java: ResolvedTool } | undefined;
  /** Analyse again even when a saved analysis exists. */
  fresh?: boolean | undefined;
  /** When there is no saved analysis: make a quick look, not the full analysis. */
  quick?: boolean | undefined;
  /** Do not take a saved quick look. */
  fullOnly?: boolean | undefined;
}

export class GhidraSessions implements NativeSessions {
  /** Counts for tests and logs: analyses run, Ghidra processes started. */
  readonly stats = { analyses: 0, launches: 0 };
  /** Full analyses that will replace a quick look, by SHA-256. */
  private readonly finishing = new Map<string, { stop: AbortController; done: Promise<unknown> }>();
  private readonly live = new Map<string, GhidraSession>();
  private readonly starting = new Map<string, Promise<GhidraSession>>();
  private readonly logger: Logger;
  private readonly sweeper: NodeJS.Timeout | undefined;

  constructor(private readonly o: GhidraSessionsOptions) {
    this.logger = o.logger ?? nullLogger;
    const idle = o.idleMs ?? DEFAULT_IDLE_MS;
    if (idle > 0) {
      this.sweeper = setInterval(() => void this.closeIdle(idle), Math.min(60_000, idle));
      this.sweeper.unref();
    }
  }

  get store(): GhidraProjectStore {
    return this.o.store;
  }

  find(sha256: string): GhidraSession | undefined {
    const s = this.live.get(sha256);
    return s?.open ? s : undefined;
  }

  list(): GhidraSession[] {
    return [...this.live.values()].filter((s) => s.open);
  }

  /** Open a file the user chose: its live session, its saved analysis, or a new analysis. */
  async open(filePath: string, opts: OpenSessionOptions = {}): Promise<GhidraSession> {
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat?.isFile()) throw new UserError(`"${filePath}" is not a file.`);
    const sha256 = await sha256File(filePath, opts.signal);
    const live = this.find(sha256);
    if (live) return live;
    const report = await detectFile(filePath);
    const match = report.matches.find((m) => NATIVE_FORMATS.has(m.id));
    if (!match) throw new UserError(`"${path.basename(filePath)}" is not a program Ghidra opens here (PE, ELF or Mach-O).`);
    const name = path.basename(filePath);
    return this.start(sha256, { ...opts, input: { path: filePath, name, extension: extensionForFormat(match.id, name) } });
  }

  /** The session of a program analysed before, from its saved project alone; undefined when none is saved. */
  async openSaved(sha256: string, opts: OpenSessionOptions = {}): Promise<GhidraSession | undefined> {
    const live = this.find(sha256);
    if (live) return live;
    try {
      return await this.start(sha256, opts);
    } catch (err) {
      if (err instanceof NoSavedProjectError) return undefined;
      throw err;
    }
  }

  /** For the Ghidra handler: the tools are resolved; `fresh` analyses again. */
  async openForRun(sha256: string, input: SessionInput, tools: { ghidra: ResolvedTool; java: ResolvedTool }, opts: OpenSessionOptions & Pick<StartRequest, 'fresh' | 'quick' | 'fullOnly'>): Promise<GhidraSession> {
    if (opts.fresh) {
      await this.stopFinishing(sha256);
      await this.close(sha256);
    } else {
      const live = this.find(sha256);
      if (live && !(opts.fullOnly && live.state.quick)) return live;
      if (live) await this.close(sha256);
    }
    return this.start(sha256, { ...opts, input, tools });
  }

  /**
   * Run the full analysis of a program whose saved analysis is a quick look, while the
   * quick look stays usable. The session on it closes when the full analysis replaces it;
   * names given to functions meanwhile are taken over.
   */
  async finishAnalysis(sha256: string, input: SessionInput, opts: OpenSessionOptions & { timeoutMs: number }): Promise<void> {
    if (this.finishing.has(sha256)) throw new UserError('The full analysis of this program is already running.');
    const stop = new AbortController();
    const forward = (): void => stop.abort();
    if (opts.signal?.aborted) stop.abort();
    opts.signal?.addEventListener('abort', forward, { once: true });
    const done = this.analyseFully(sha256, input, stop.signal, opts);
    this.finishing.set(sha256, { stop, done });
    try {
      await done;
    } finally {
      this.finishing.delete(sha256);
      opts.signal?.removeEventListener('abort', forward);
    }
  }

  /** Stop the full analysis of a program, if one runs; its quick look stays. */
  async stopFinishing(sha256: string): Promise<void> {
    const f = this.finishing.get(sha256);
    f?.stop.abort();
    await f?.done.catch(() => undefined);
  }

  private async analyseFully(sha256: string, input: SessionInput, signal: AbortSignal, opts: OpenSessionOptions & { timeoutMs: number }): Promise<void> {
    const store = this.o.store;
    const { logger } = this;
    const { progress } = opts;
    const { ghidra, java } = await this.tools(input.name, signal, progress);
    await prepareGhidra(ghidra, { signal, progress, logger });
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-ghidra-'));
    let renames: Record<string, string> = {};
    try {
      const launch = await ghidraLaunch(ghidra, java, this.o.resourcesDir, work, logger);
      await store.lock(
        sha256,
        async () => {
          const saved = await store.state(sha256, ghidra.version ?? '');
          if (saved && !saved.quick) return; // another window did it
          this.stats.analyses++;
          await analyseIntoProject({
            launch,
            store,
            sha256,
            inputPath: input.path,
            sourceName: input.name,
            extension: input.extension,
            tempDir: work,
            timeoutMs: opts.timeoutMs,
            signal,
            progress,
            logger,
            beforeSave: async (state) => {
              renames = (await store.state(sha256))?.renames ?? {};
              if (Object.keys(renames).length > 0) state.renames = renames;
              // The project this session has open is removed next.
              await this.close(sha256);
            },
          });
        },
        signal,
        () => progress?.report({ message: 'Ghidra: another window is analysing this file; waiting…' }),
      );
    } finally {
      await fs.rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
    }
    const names = Object.entries(renames);
    if (names.length === 0) return;
    const session = await this.openSaved(sha256, { progress });
    for (const [address, name] of names) {
      await session?.rename(address, name).catch((err: unknown) => logger.warn(`the name "${name}" was not taken over: ${(err as Error).message}`));
    }
  }

  async close(sha256: string): Promise<void> {
    const s = this.live.get(sha256);
    this.live.delete(sha256);
    await s?.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.finishing.keys()].map((sha) => this.stopFinishing(sha)));
    const all = [...this.live.values()];
    this.live.clear();
    await Promise.all(all.map((s) => s.close().catch(() => undefined)));
  }

  /** Close everything and stop the idle timer (the window is closing). */
  async dispose(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    await this.closeAll();
  }

  private start(sha256: string, req: StartRequest): Promise<GhidraSession> {
    const running = this.starting.get(sha256);
    if (running) {
      // Another caller is opening the same program: share its session, or try again if that failed.
      return running.catch(() => this.start(sha256, req));
    }
    const p = this.doStart(sha256, req).finally(() => this.starting.delete(sha256));
    this.starting.set(sha256, p);
    return p;
  }

  private async doStart(sha256: string, req: StartRequest): Promise<GhidraSession> {
    const logger = this.logger;
    const { signal, progress } = req;
    const label = req.input?.name ?? `program ${sha256.slice(0, 12)}`;
    const store = this.o.store;
    // Without a file, a session is possible only from a saved analysis.
    if (!req.input && !(await store.state(sha256))) throw new NoSavedProjectError('This program has no saved analysis.');
    const { ghidra, java } = req.tools ?? (await this.tools(label, signal, progress));
    const prepWarnings = await prepareGhidra(ghidra, { signal, progress, logger });
    const work = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-ghidra-'));
    try {
      const launch = await ghidraLaunch(ghidra, java, this.o.resourcesDir, work, logger);
      const version = ghidra.version ?? '';
      let analysedNow = false;
      const usable = async (): Promise<ProjectState | undefined> => {
        const saved = req.fresh ? undefined : await store.state(sha256, version);
        return saved?.quick && req.fullOnly ? undefined : saved;
      };
      // A saved analysis needs no lock: the full analysis that will replace a quick look
      // holds it for as long as it runs.
      const state = (await usable()) ?? (await store.lock(
        sha256,
        async () => {
          const saved = await usable();
          if (saved) return saved;
          if (!req.input) throw new NoSavedProjectError(`This program's saved analysis was made by another Ghidra version than ${version}.`);
          analysedNow = true;
          this.stats.analyses++;
          return analyseIntoProject({
            launch,
            store,
            sha256,
            inputPath: req.input.path,
            sourceName: req.input.name,
            extension: req.input.extension,
            tempDir: work,
            timeoutMs: this.o.processTimeoutMs(),
            quick: req.quick,
            signal,
            progress,
            logger,
          });
        },
        signal,
        () => progress?.report({ message: 'Ghidra: another window is analysing this file; waiting…' }),
      ));
      await store.touch(sha256);
      await this.makeRoom();

      progress?.report({ message: 'Ghidra: opening the analysed program…' });
      const { bridge, copy } = await this.launchBridge(launch, state, work, signal);
      const raw = (await bridge.request('info', [], { timeoutMs: 2 * 60_000, signal })) as RawInfo;
      const notes = [...state.notes, ...state.warnings, ...prepWarnings];
      if (copy) notes.push('This program is open in Ghidra in another VS Code window, so this window reads a copy: renamed functions are not kept.');
      const info: ProgramInfo = {
        sha256,
        name: state.sourceName,
        format: raw.format,
        language: raw.language,
        compiler: raw.compiler,
        imageBase: raw.imageBase,
        entryPoints: raw.entryPoints,
        functionCount: raw.functionCount,
        primary: raw.primary ?? undefined,
        analysedNow,
        notes,
        tool: { name: 'Ghidra', version: ghidra.version },
      };
      const session = new GhidraSession(info, bridge, state, copy, async (address, name) => {
        state.renames = { ...state.renames, [address]: name };
        const saved = await store.state(sha256);
        if (saved?.project === state.project) await store.save(state);
      });
      this.live.set(sha256, session);
      session.onExit(() => {
        if (this.live.get(sha256) === session) this.live.delete(sha256);
        void fs.rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
      });
      void store.evict(new Set([...this.live.keys(), sha256])).catch(() => undefined);
      logger.info(`ghidra session open for ${label} (pid ${bridge.pid ?? '?'}${analysedNow ? ', analysed now' : ', saved analysis'})`);
      return session;
    } catch (err) {
      await fs.rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
      throw err;
    }
  }

  private async launchBridge(launch: GhidraLaunch, state: ProjectState, work: string, signal: AbortSignal | undefined): Promise<{ bridge: Bridge; copy: boolean }> {
    const projectDir = this.o.store.projectDir(state);
    this.stats.launches++;
    try {
      const bridge = await Bridge.start({ launch, projectDir, programName: state.programName, tempDir: work, logger: this.logger, signal });
      return { bridge, copy: false };
    } catch (err) {
      if (!(err instanceof ProjectLockedError)) throw err;
      this.logger.info('ghidra session: the project is open in another window; reading a copy');
      const copyDir = path.join(work, 'project-copy');
      await fs.cp(projectDir, copyDir, { recursive: true, filter: (src) => !/\.lock~?$/i.test(src) });
      this.stats.launches++;
      const bridge = await Bridge.start({ launch, projectDir: copyDir, programName: state.programName, tempDir: work, logger: this.logger, signal });
      return { bridge, copy: true };
    }
  }

  async tools(label: string, signal: AbortSignal | undefined, progress: ProgressReporter | undefined): Promise<{ ghidra: ResolvedTool; java: ResolvedTool }> {
    const tb = this.o.toolbox;
    const g = await tb.lookupGhidra();
    const lookups = g.found || g.download ? [g, await tb.lookupJava(tb.ghidraJavaMin(g), true)] : [g];
    const [ghidra, java] = await tb.ensure(lookups, { purpose: `open "${label}" in Ghidra`, signal, progress });
    if (!ghidra || !java) throw new UserError('Ghidra or its Java could not be set up.');
    return { ghidra, java };
  }

  /** Keep at most maxSessions: close the least recently used idle one. */
  private async makeRoom(): Promise<void> {
    const max = Math.max(1, this.o.maxSessions ?? 2);
    const idle = this.list()
      .filter((s) => s.idleSince !== undefined)
      .sort((a, b) => (a.idleSince ?? 0) - (b.idleSince ?? 0));
    let count = this.list().length;
    for (const s of idle) {
      if (count < max) break;
      await this.close(s.info.sha256);
      count--;
    }
  }

  private async closeIdle(idleMs: number): Promise<void> {
    const now = Date.now();
    for (const s of this.list()) {
      const since = s.idleSince;
      if (since !== undefined && now - since > idleMs) {
        this.logger.info(`ghidra session for ${s.info.name} idle; closing it`);
        await this.close(s.info.sha256).catch(() => undefined);
      }
    }
  }
}
