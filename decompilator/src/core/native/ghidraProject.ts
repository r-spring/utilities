import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { PDB_NOTE_START, findSiblingPdb, readNativeTraits, type NativeTraits } from '../detect/native.js';
import { describeRunFailure, runProcess } from '../process/run.js';
import { withLock } from '../toolchain/lock.js';
import { type Logger, type ProgressReporter, UserError, nullLogger } from '../types.js';
import { AnalysisProgress, clock } from './analysisProgress.js';
import { ANALYSED_SCRIPT, BEFORE_SCRIPT, type GhidraLaunch, ghidraEnv, headlessArgs, logTail } from './ghidraLaunch.js';

/**
 * Analysed Ghidra projects, one per program, keyed by the file's SHA-256:
 *
 *   <root>/<sha256>/state.json        what was analysed, by which Ghidra, when
 *   <root>/<sha256>/p-<random>/       the Ghidra project (decompilator.gpr, decompilator.rep/)
 *   <root>/.locks/<sha256>.lock       held while a program is analysed
 *
 * Analysing again writes a new p-<random> folder and then switches state.json to it,
 * so a session still reading the old project (another window) is not disturbed. The
 * least recently used programs are removed beyond `maxPrograms`.
 */

export const PROJECT_NAME = 'decompilator';
const SHA_RE = /^[0-9a-f]{64}$/;
const PROJECT_RE = /^p-[0-9a-f]{8,32}$/;
const PROGRAM_RE = /^input(\.[a-z0-9]{1,10})?$/;

export interface ProjectState {
  schema: 1;
  sha256: string;
  /** The project folder inside the program's folder. */
  project: string;
  /** The program's name inside the project. */
  programName: string;
  /** The user's file name, for titles. */
  sourceName: string;
  ghidraVersion: string;
  analysedAt: string;
  analysisMs: number;
  /** Ghidra stopped analysing at its time limit; the project holds what it found until then. */
  analysisTimedOut: boolean;
  functionCount: number;
  /** Problems worth a warning (an analysis stopped at its time limit...). */
  warnings: string[];
  /** What the file carries and what that means for names (detection notes). */
  notes: string[];
  /** A quick look: a lighter analysis, to be replaced by the full one. */
  quick?: boolean | undefined;
  /** Functions renamed in a session (address -> name), so that a full analysis can take them over. */
  renames?: Record<string, string> | undefined;
}

export class GhidraProjectStore {
  private readonly logger: Logger;
  private readonly maxPrograms: number;

  constructor(
    readonly root: string,
    opts: { maxPrograms?: number | undefined; logger?: Logger | undefined } = {},
  ) {
    this.logger = opts.logger ?? nullLogger;
    this.maxPrograms = Math.max(1, opts.maxPrograms ?? 10);
  }

  programDir(sha256: string): string {
    if (!SHA_RE.test(sha256)) throw new Error('invalid program key');
    return path.join(this.root, sha256);
  }

  projectDir(state: ProjectState): string {
    return path.join(this.programDir(state.sha256), state.project);
  }

  /** The saved analysis of a program, when it is complete and made by this Ghidra version. */
  async state(sha256: string, ghidraVersion?: string): Promise<ProjectState | undefined> {
    if (!SHA_RE.test(sha256)) return undefined;
    try {
      const s = JSON.parse(await fs.readFile(path.join(this.programDir(sha256), 'state.json'), 'utf8')) as Partial<ProjectState>;
      if (s.schema !== 1 || s.sha256 !== sha256) return undefined;
      if (typeof s.project !== 'string' || !PROJECT_RE.test(s.project)) return undefined;
      if (typeof s.programName !== 'string' || !PROGRAM_RE.test(s.programName)) return undefined;
      if (ghidraVersion !== undefined && s.ghidraVersion !== ghidraVersion) return undefined;
      const state: ProjectState = {
        schema: 1,
        sha256,
        project: s.project,
        programName: s.programName,
        sourceName: typeof s.sourceName === 'string' ? s.sourceName : s.programName,
        ghidraVersion: String(s.ghidraVersion ?? ''),
        analysedAt: String(s.analysedAt ?? ''),
        analysisMs: Number(s.analysisMs ?? 0),
        analysisTimedOut: s.analysisTimedOut === true,
        functionCount: Number(s.functionCount ?? 0),
        warnings: Array.isArray(s.warnings) ? s.warnings.filter((w): w is string => typeof w === 'string') : [],
        notes: Array.isArray(s.notes) ? s.notes.filter((w): w is string => typeof w === 'string') : [],
        ...(s.quick === true ? { quick: true } : {}),
        ...(s.renames && typeof s.renames === 'object' ? { renames: Object.fromEntries(Object.entries(s.renames).filter(([, v]) => typeof v === 'string')) } : {}),
      };
      await fs.access(path.join(this.projectDir(state), `${PROJECT_NAME}.gpr`));
      return state;
    } catch {
      return undefined;
    }
  }

  async save(state: ProjectState): Promise<void> {
    const dir = this.programDir(state.sha256);
    await fs.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `state.json.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
    await fs.rename(tmp, path.join(dir, 'state.json'));
  }

  /** Mark a program as just used. */
  async touch(sha256: string): Promise<void> {
    const now = new Date();
    await fs.utimes(path.join(this.programDir(sha256), 'state.json'), now, now).catch(() => undefined);
  }

  /** Run `fn` while no other window analyses the same program. */
  lock<T>(sha256: string, fn: () => Promise<T>, signal?: AbortSignal, onWait?: () => void): Promise<T> {
    if (!SHA_RE.test(sha256)) throw new Error('invalid program key');
    return withLock(path.join(this.root, '.locks', `${sha256}.lock`), fn, { signal, onWait });
  }

  /** A new, empty project folder name for a program. */
  newProjectName(): string {
    return `p-${randomBytes(8).toString('hex')}`;
  }

  /** Remove project folders of a program other than the current one (best effort: one may be open elsewhere). */
  async removeOldProjects(state: ProjectState): Promise<void> {
    const dir = this.programDir(state.sha256);
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      if (PROJECT_RE.test(name) && name !== state.project) {
        await fs.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /** Remove the least recently used programs beyond the limit, and leftovers of failed runs. */
  async evict(keep: ReadonlySet<string> = new Set()): Promise<number> {
    const programs: { sha: string; used: number; valid: boolean }[] = [];
    for (const name of await fs.readdir(this.root).catch(() => [] as string[])) {
      if (!SHA_RE.test(name)) continue;
      const st = await fs.stat(path.join(this.root, name, 'state.json')).catch(() => undefined);
      const dirSt = st ?? (await fs.stat(path.join(this.root, name)).catch(() => undefined));
      programs.push({ sha: name, used: dirSt?.mtimeMs ?? 0, valid: st !== undefined });
    }
    let removed = 0;
    const day = 24 * 60 * 60 * 1000;
    const valid = programs.filter((p) => p.valid).sort((a, b) => b.used - a.used);
    const doomed = [...valid.slice(this.maxPrograms), ...programs.filter((p) => !p.valid && Date.now() - p.used > day)];
    for (const p of doomed) {
      if (keep.has(p.sha)) continue;
      try {
        await fs.rm(path.join(this.root, p.sha), { recursive: true, force: true });
        removed++;
      } catch (err) {
        this.logger.warn(`could not remove the Ghidra project of ${p.sha}: ${(err as Error).message}`);
      }
    }
    return removed;
  }

  /** Delete every saved project except those in `keep`. */
  async clear(keep: ReadonlySet<string> = new Set()): Promise<void> {
    for (const name of await fs.readdir(this.root).catch(() => [] as string[])) {
      if (!SHA_RE.test(name) || keep.has(name)) continue;
      await fs.rm(path.join(this.root, name), { recursive: true, force: true }).catch((err: unknown) => {
        this.logger.warn(`could not remove the Ghidra project of ${name}: ${(err as Error).message}`);
      });
    }
  }
}

/** Said in the results of a quick look. */
export const QUICK_NOTE =
  'Quick look: made with a lighter analysis, so some functions, names, types and switch statements are missing or less exact. The full analysis replaces this result when it is finished.';

export interface AnalyseOptions {
  /** Leave out the analysers that take long, for a first result; see DecompilatorBefore.java. */
  quick?: boolean | undefined;
  /** Called with the finished analysis, just before it replaces the saved one. */
  beforeSave?: ((state: ProjectState) => Promise<void>) | undefined;
  launch: GhidraLaunch;
  store: GhidraProjectStore;
  sha256: string;
  /** The file the user chose. */
  inputPath: string;
  /** Its name, for titles. */
  sourceName: string;
  /** The extension Ghidra should see (".exe", ".dll", ".so"...). */
  extension: string;
  /** Scratch space; removed by the caller. */
  tempDir: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
  logger: Logger;
}

/**
 * Import and analyse a program into a new project in the store, then make it the
 * program's current project. Call it while holding the store's lock for the program.
 */
export async function analyseIntoProject(o: AnalyseOptions): Promise<ProjectState> {
  const { launch, store, logger } = o;
  const ext = /^\.[a-z0-9]{1,10}$/i.test(o.extension) ? o.extension.toLowerCase() : '';
  const stageDir = path.join(o.tempDir, `in-${randomBytes(4).toString('hex')}`);
  await fs.mkdir(stageDir, { recursive: true });
  const staged = path.join(stageDir, `input${ext}`);
  await fs.copyFile(o.inputPath, staged, fsConstants.COPYFILE_FICLONE);
  const traits = await readNativeTraits(o.inputPath).catch(() => undefined);
  const warnings: string[] = [];
  // Nearly every released program names a PDB it does not ship with: a fact to note, not a warning.
  const pdbNote = await stagePdb(o.inputPath, staged, traits, logger);

  const project = store.newProjectName();
  const projectDir = path.join(store.programDir(o.sha256), project);
  await fs.mkdir(projectDir, { recursive: true });
  const scriptLog = path.join(o.tempDir, `ghidra-analyse-${project}.log`);
  // Leave room for decompiling after the analysis.
  const analysisSeconds = Math.max(60, Math.floor(o.timeoutMs / 2000));

  // Set from the output callback; the casts keep TypeScript from narrowing them to their first value.
  let functionCount = -1 as number;
  let timedOut = false as boolean;
  const errors: string[] = [];
  const extraNotes: string[] = [];
  let shown = 0;
  const steps = new AnalysisProgress(o.progress, o.quick ? 'Ghidra, quick look: ' : 'Ghidra: ');
  // A C++ program without debug information (or whose PDB is not here): name its classes
  // from the run-time type information, in at most half the time left after the analysis.
  const rtti = o.quick !== true && wantsClassRecovery(traits, pdbNote !== undefined);
  const rttiSeconds = Math.max(30, Math.floor(o.timeoutMs / 4000));
  const onLine = lineHandler((line) => {
    const at = /#DECOMPILATOR-STEP\t(\w+)\t(\d+)/.exec(line);
    if (at) {
      const before = steps.onStep(at[1] ?? '', Number(at[2]));
      if (before) logger.debug(`ghidra: ${before.finished}: ${clock(before.ms)}`);
      return;
    }
    const rttiFailed = /#DECOMPILATOR-RTTI-FAILED\t(.*)$/.exec(line);
    if (rttiFailed) {
      warnings.push(`Recovering C++ classes from their run-time type information failed: ${(rttiFailed[1] ?? '').slice(0, 300)}`);
      return;
    }
    if (/#DECOMPILATOR-RTTI-TIMEOUT\t/.test(line)) {
      extraNotes.push('This program has many C++ classes: they and their virtual functions are named, constructors and data fields are not (Ghidra would need much longer for those).');
      return;
    }
    const recovered = /#DECOMPILATOR-RTTI\t(\d+)/.exec(line);
    if (recovered) {
      if (Number(recovered[1]) > 0) {
        extraNotes.push(`${Number(recovered[1])} functions were put in their C++ classes from the run-time type information.`);
      }
      return;
    }
    // What the post-analysis script did (Go names from the pclntab, Rust names...).
    const note = /#DECOMPILATOR-NOTE\t(.+)$/.exec(line);
    if (note) {
      if (extraNotes.length < 10) extraNotes.push((note[1] ?? '').trim().slice(0, 300));
      return;
    }
    // Ghidra's own words on the language-specific analysis, for the log.
    if (shown < 60 && /\b(Go|golang|Golang|RTTI|Recover\w*|Demangl\w*|Rust|Swift)\b|Untested/.test(line)) {
      shown++;
      logger.debug(`ghidra: ${line.trim().slice(0, 400)}`);
    }
    const done = /#DECOMPILATOR-ANALYSED\t(\d+)/.exec(line);
    if (done) {
      functionCount = Number(done[1]);
      return;
    }
    if (/analysis.*timed out|timed out.*analy/i.test(line)) timedOut = true;
    if (/\bERROR\b/.test(line) && errors.length < 8) errors.push(line.replace(/^.*?\bERROR\b\s*/, '').trim());
    // The time each analyser took, from Ghidra's summary at the end.
    if (/^\s+\S.*\s\d+\.\d+ secs\s*$/.test(line)) logger.debug(`ghidra: ${line.trim().replace(/\s{2,}/g, ' ')}`);
    if (line.trim()) logger.trace(`ghidra: ${line}`);
  });

  const t0 = Date.now();
  const r = await runProcess(launch.java.path, {
    args: headlessArgs(launch, o.tempDir, [
      projectDir,
      PROJECT_NAME,
      '-import',
      staged,
      '-scriptPath',
      launch.scriptsDir,
      '-preScript',
      BEFORE_SCRIPT,
      ...(o.quick ? ['quick'] : []),
      '-postScript',
      ANALYSED_SCRIPT,
      ...(rtti ? [`rtti:${rttiSeconds}`] : []),
      '-analysisTimeoutPerFile',
      String(analysisSeconds),
      '-scriptlog',
      scriptLog,
    ]),
    cwd: o.tempDir,
    env: ghidraEnv(launch),
    timeoutMs: o.timeoutMs,
    signal: o.signal,
    onStdout: onLine,
    onStderr: onLine,
    logger,
  }).finally(() => steps.stop());
  const failed = r.cancelled || functionCount < 0 || !(await isFile(path.join(projectDir, `${PROJECT_NAME}.gpr`)));
  if (failed) {
    await fs.rm(projectDir, { recursive: true, force: true }).catch(() => undefined);
    if (r.cancelled) throw new UserError('Cancelled.');
    const details = errors.length > 0 ? ` Ghidra said: ${errors.slice(0, 3).join(' | ')}` : '';
    const scriptErrors = await logTail(scriptLog, /ERROR|Exception/);
    const hint = scriptErrors ? ` Script log: ${scriptErrors}` : '';
    const what = r.ok ? 'Ghidra did not finish importing and analysing the file.' : describeRunFailure(r, 'Ghidra', o.timeoutMs);
    throw new UserError(`${what}${details}${hint}`);
  }
  if (timedOut) {
    warnings.push(`Ghidra stopped analysing after ${analysisSeconds} s; names and types found until then are used, the rest of the analysis is missing.`);
  }
  const state: ProjectState = {
    schema: 1,
    sha256: o.sha256,
    project,
    programName: path.basename(staged),
    sourceName: o.sourceName,
    ghidraVersion: launch.ghidra.version ?? '',
    analysedAt: new Date().toISOString(),
    analysisMs: Date.now() - t0,
    analysisTimedOut: timedOut,
    functionCount,
    warnings,
    // The missing PDB is said once, by stagePdb, with what to do about it.
    notes: [...(pdbNote ? [pdbNote] : []), ...(traits?.notes ?? []).filter((n) => !pdbNote || !n.startsWith(PDB_NOTE_START)), ...extraNotes],
    ...(o.quick ? { quick: true } : {}),
  };
  if (o.quick) state.notes.unshift(QUICK_NOTE);
  await o.beforeSave?.(state);
  await store.save(state);
  await store.removeOldProjects(state);
  return state;
}

/** Class names come from run-time type information only when no debug information gives better ones. */
export function wantsClassRecovery(traits: NativeTraits | undefined, pdbMissing: boolean): boolean {
  return traits?.cppRtti === true && (traits.debugInfo === 'none' || (traits.debugInfo === 'PDB' && pdbMissing));
}

/**
 * Ghidra finds a PDB next to the program it imports. The program is staged under a
 * safe name, so the PDB it names (or `<program>.pdb`) is copied from beside the
 * original into the staging folder under the name the program records. Returns a
 * note when a PDB is named but not found.
 */
export async function stagePdb(original: string, staged: string, traits: NativeTraits | undefined, logger: Logger): Promise<string | undefined> {
  if (traits?.format !== 'pe') return undefined;
  const recorded = traits.pdb?.path;
  const found = await findSiblingPdb(original, recorded);
  if (!found) {
    return recorded
      ? `The program names the debug symbols "${recorded}", which were not found next to it; names and types come from analysis only. Put the .pdb file next to the program and run "Decompile Again".`
      : undefined;
  }
  const base = recorded?.split(/[\\/]/).pop();
  const name = base && /^[A-Za-z0-9 _.()+-]{1,120}\.pdb$/i.test(base) ? base : `${path.basename(staged, path.extname(staged))}.pdb`;
  await fs.copyFile(found, path.join(path.dirname(staged), name), fsConstants.COPYFILE_FICLONE);
  logger.info(`using debug symbols ${found}`);
  return undefined;
}

/** Split streamed text into lines. */
export function lineHandler(onLine: (line: string) => void): (text: string) => void {
  let buffered = '';
  return (text: string) => {
    buffered += text;
    const lines = buffered.split(/\r?\n/);
    buffered = lines.pop() ?? '';
    for (const line of lines) onLine(line);
  };
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}
