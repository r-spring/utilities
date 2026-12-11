import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { errorMessage } from '../types.js';
import { JS_FORMATS } from '../detect/javascript.js';
import { describeRunFailure, runProcess, type RunResult } from '../process/run.js';
import { isFile } from '../process/which.js';
import { formatBytes } from '../util/bytes.js';
import { lineSplitter } from './common.js';
import { locateSourceMaps } from '../js/locate.js';
import { parseSourceMap, type ParsedSourceMap } from '../js/sourceMap.js';
import { rebuildSources, type RebuildResult } from '../js/rebuild.js';
import {
  PROGRESS_PREFIX,
  WEBCRACK_VERSION,
  WORKER_RELATIVE_PATH,
  type JsWorkerJob,
  type JsWorkerMode,
  type JsWorkerResult,
} from '../js/workerProtocol.js';

/**
 * JavaScript, best result first:
 *
 * 1. **Source maps.** An inline map, the map the file names, `<file>.map`, and maps
 *    embedded in webpack `eval` modules give back the original files, under their
 *    original names, in `sources/`. When they hold every file, that is the result.
 * 2. **The JavaScript worker** (`dist/jsworker.js`, its own process on VS Code's
 *    runtime): webcrack unpacks webpack and Browserify bundles, decodes obfuscated
 *    strings in a QuickJS sandbox, and unminifies; Decompilator splits Metro (React
 *    Native) and esbuild bundles itself. Output: `deobfuscated.js` and `modules/`.
 * 3. **The floor.** When that fails, runs out of time or memory, js-beautify formats
 *    the file: `formatted.js`.
 *
 * `RECOVERY.md` says what came back and what could not, with the reason.
 */

export const JS_HANDLER_FORMATS: readonly string[] = [...JS_FORMATS, 'javascript-metro', 'javascript-sourcemap'];

/** webcrack keeps the whole syntax tree, many times the file's size, in memory. */
const MAX_DEOBFUSCATE_BYTES = 20 * 1024 * 1024;
/** Above this the file is not read into the extension to look for embedded maps. */
const MAX_SCAN_BYTES = 512 * 1024 * 1024;
const MAX_MAP_BYTES = 512 * 1024 * 1024;
const SANDBOX = { timeoutMs: 10_000, memoryBytes: 256 * 1024 * 1024 };
const FALLBACK_TIMEOUT_MS = 10 * 60 * 1000;

export interface JavaScriptHandlerOptions {
  /** The worker script; by default `dist/jsworker.js` under the extension root. */
  workerPath?: string | undefined;
}

function workerFor(env: HandlerEnvironment, opts: JavaScriptHandlerOptions): string {
  return opts.workerPath ?? path.join(env.resourcesDir, ...WORKER_RELATIVE_PATH.split('/'));
}

async function workerAvailability(env: HandlerEnvironment, opts: JavaScriptHandlerOptions): Promise<Availability> {
  const worker = workerFor(env, opts);
  if (await isFile(worker)) return { available: true, tool: { name: 'webcrack', version: WEBCRACK_VERSION, path: worker } };
  return {
    available: false,
    reason: `The JavaScript worker is missing (${worker}). It is part of the packaged extension; in a source checkout, run "npm run build".`,
  };
}

const LANGUAGES: Record<string, string> = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.jsx': 'javascriptreact',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.tsx': 'typescriptreact',
  '.json': 'json',
  '.css': 'css',
  '.scss': 'scss',
  '.less': 'less',
  '.html': 'html',
  '.coffee': 'coffeescript',
  '.md': 'markdown',
};

function languageOf(rel: string | undefined): string | undefined {
  return rel ? LANGUAGES[path.extname(rel).toLowerCase()] : undefined;
}

/** Steps and losses of one run, for the result's warnings and RECOVERY.md. */
class Account {
  readonly steps: string[] = [];
  readonly warnings: string[] = [];
}

interface WorkerRun {
  result: JsWorkerResult | undefined;
  run: RunResult;
}

/** Run the worker into a staging folder inside outDir; move its files into outDir when it succeeds. */
async function runWorker(ctx: HandlerContext, worker: string, mode: JsWorkerMode, timeoutMs: number): Promise<WorkerRun> {
  const { logger } = ctx.env;
  const jobDir = await fs.mkdtemp(path.join(ctx.tempDir, `jsworker-${mode}-`));
  const staging = path.join(ctx.outDir, `.staging-${mode}`);
  await fs.rm(staging, { recursive: true, force: true });
  await fs.mkdir(staging, { recursive: true });
  const job: JsWorkerJob = {
    input: ctx.input.path,
    outDir: staging,
    resultPath: path.join(jobDir, 'result.json'),
    mode,
    maxDeobfuscateBytes: MAX_DEOBFUSCATE_BYTES,
    sandbox: SANDBOX,
  };
  const jobPath = path.join(jobDir, 'job.json');
  await fs.writeFile(jobPath, JSON.stringify(job), 'utf8');

  // VS Code's own runtime as plain Node; NODE_OPTIONS could load other code into it.
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  delete env['NODE_OPTIONS'];
  const onStdout = lineSplitter((line) => {
    if (line.startsWith(PROGRESS_PREFIX)) {
      const m = /^(\d+) (.*)$/.exec(line.slice(PROGRESS_PREFIX.length));
      if (m) ctx.progress.report({ message: `JavaScript: ${m[2] ?? ''} (${m[1] ?? '0'}%)…` });
    } else if (line.trim()) {
      logger.trace(`jsworker: ${line}`);
    }
  });
  const onStderr = lineSplitter((line) => {
    if (line.trim()) logger.debug(`jsworker: ${line}`);
  });
  const run = await runProcess(process.execPath, {
    args: ['--max-old-space-size=4096', worker, jobPath],
    cwd: jobDir,
    env,
    timeoutMs,
    signal: ctx.signal,
    onStdout,
    onStderr,
    logger,
    maxCapture: 64 * 1024,
  });
  let result: JsWorkerResult | undefined;
  try {
    result = JSON.parse(await fs.readFile(job.resultPath, 'utf8')) as JsWorkerResult;
  } catch {
    result = undefined;
  }
  if (result?.ok && !run.cancelled && !run.timedOut) {
    for (const name of await fs.readdir(staging)) {
      await fs.rm(path.join(ctx.outDir, name), { recursive: true, force: true });
      await fs.rename(path.join(staging, name), path.join(ctx.outDir, name));
    }
  }
  await fs.rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
  return { result, run };
}

function workerFailure(w: WorkerRun, timeoutMs: number): string {
  let why: string;
  if (w.result && !w.result.ok) why = w.result.error?.split('\n')[0] ?? 'it failed without a message';
  else if (/heap out of memory|allocation failed/i.test(w.run.stderr)) why = 'it ran out of memory (the file is too large or too deeply nested to analyse)';
  else why = describeRunFailure(w.run, 'The JavaScript worker', timeoutMs).replace(/\s*\n\s*/g, ' ');
  return why.replace(/[.\s]+$/, '');
}

/** Full processing, then the formatting floor when that fails. Undefined only when even formatting failed. */
async function processWithFallback(ctx: HandlerContext, worker: string, account: Account): Promise<JsWorkerResult | undefined> {
  const timeout = ctx.env.processTimeoutMs;
  ctx.progress.report({ message: 'JavaScript: unbundling and deobfuscating…' });
  const full = await runWorker(ctx, worker, 'full', timeout);
  if (full.run.cancelled) return undefined;
  if (full.result?.ok) return full.result;
  const why = workerFailure(full, timeout);
  ctx.progress.report({ message: 'JavaScript: formatting…' });
  const fallbackTimeout = Math.min(timeout, FALLBACK_TIMEOUT_MS);
  const format = await runWorker(ctx, worker, 'format', fallbackTimeout);
  if (format.run.cancelled) return undefined;
  if (format.result?.ok) {
    account.warnings.push(`Deobfuscating and unbundling failed: ${why}. The file was only formatted.`);
    return format.result;
  }
  account.warnings.push(`Deobfuscating and unbundling failed: ${why}.`, `Formatting failed too: ${workerFailure(format, fallbackTimeout)}.`);
  return undefined;
}

function absorb(account: Account, r: JsWorkerResult): void {
  account.steps.push(...r.steps);
  account.warnings.push(...r.warnings);
}

function readMaps(found: { origin: string; text: string }[], account: Account): ParsedSourceMap[] {
  const parsed: ParsedSourceMap[] = [];
  let failedEmbedded = 0;
  for (const m of found) {
    try {
      parsed.push(parseSourceMap(m.text));
    } catch (err) {
      if (m.origin.startsWith('embedded')) failedEmbedded++;
      else account.warnings.push(`The source map (${m.origin}) could not be used: ${errorMessage(err)}.`);
    }
  }
  if (failedEmbedded > 0) account.warnings.push(`${failedEmbedded} embedded source map(s) could not be parsed.`);
  return parsed;
}

async function writeList(outDir: string, name: string, lines: readonly string[]): Promise<void> {
  await fs.writeFile(path.join(outDir, name), `${lines.join('\n')}\n`, 'utf8');
}

/** Write what the maps carry into sources/, and account for it. */
async function rebuild(ctx: HandlerContext, maps: ParsedSourceMap[], describeOrigin: string, account: Account): Promise<RebuildResult | undefined> {
  if (maps.length === 0) return undefined;
  ctx.progress.report({ message: 'JavaScript: rebuilding the original files from the source map…' });
  // In a layered run, stay inside what is left of the run's limits.
  const r = await rebuildSources(maps, path.join(ctx.outDir, 'sources'), {
    maxFiles: ctx.budget ? Math.min(200_000, ctx.budget.files) : undefined,
    maxBytes: ctx.budget ? Math.min(4 * 1024 * 1024 * 1024, ctx.budget.bytes) : undefined,
  });
  const listed = r.written.length + r.missing.length;
  const vendor = r.written.filter((w) => w.ignored || /(^|\/)node_modules\//.test(w.rel)).length;
  if (r.written.length > 0) {
    account.steps.push(
      `Source map (${describeOrigin}): ${r.written.length} original file(s) written to sources/ under their original names${vendor > 0 ? ` (${vendor} of them third-party)` : ''}.`,
    );
  }
  if (r.missing.length > 0) {
    await writeList(ctx.outDir, 'sources-missing.txt', r.missing);
    account.warnings.push(
      `${r.missing.length} of ${listed} file(s) are listed in the source map without their content (no "sourcesContent"), so they cannot be rebuilt; their names are in sources-missing.txt.`,
    );
  }
  if (r.externalSections.length > 0) {
    account.warnings.push(`${r.externalSections.length} part(s) of the index map are in other files, which were not read: ${r.externalSections.slice(0, 5).join(', ')}.`);
  }
  if (r.skipped.length > 0) account.warnings.push(`${r.skipped.length} source(s) had names that cannot be written safely: ${r.skipped.slice(0, 5).join('; ')}.`);
  if (r.truncated) account.warnings.push(`The source map is larger than the rebuild limits; ${r.written.length} file(s) were written, the rest were not.`);
  return r;
}

function complete(r: RebuildResult | undefined): boolean {
  return !!r && r.written.length > 0 && r.missing.length === 0 && !r.truncated && r.externalSections.length === 0 && r.skipped.length === 0;
}

async function writeRecovery(ctx: HandlerContext, account: Account): Promise<void> {
  const lines = [`# What Decompilator recovered from ${ctx.input.name}`, '', '## Done', ''];
  lines.push(...(account.steps.length > 0 ? account.steps.map((s) => `- ${s}`) : ['- Nothing could be recovered.']));
  lines.push('', '## Not recovered', '');
  lines.push(...(account.warnings.length > 0 ? account.warnings.map((s) => `- ${s}`) : ['- Nothing is known to be missing.']));
  lines.push(
    '',
    '## Where the code ran',
    '',
    "- The file's own code was never run. Source maps are read as data. webcrack and the splitters work on the syntax tree.",
    "- An obfuscator's string decoder, when there is one, is evaluated in QuickJS compiled to WebAssembly, inside a separate process: no file system, network or Node.js access, with a memory limit and a 10-second limit per call.",
    '',
  );
  await fs.writeFile(path.join(ctx.outDir, 'RECOVERY.md'), lines.join('\n'), 'utf8');
}

export class JavaScriptHandler implements Handler {
  readonly id = 'javascript';
  readonly displayName = 'JavaScript: source maps, unbundling, deobfuscation (webcrack)';
  readonly formats = JS_HANDLER_FORMATS;
  readonly priority = 100;

  constructor(private readonly opts: JavaScriptHandlerOptions = {}) {}

  available(env: HandlerEnvironment): Promise<Availability> {
    return workerAvailability(env, this.opts);
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const worker = workerFor(ctx.env, this.opts);
    const account = new Account();
    if (ctx.format.id === 'javascript-sourcemap') return this.runMapFile(ctx, account);

    // 1. Source maps.
    ctx.progress.report({ message: 'JavaScript: looking for source maps…' });
    let rebuilt: RebuildResult | undefined;
    let mapNotes: string[] = [];
    try {
      const code = ctx.input.size <= MAX_SCAN_BYTES ? await fs.readFile(ctx.input.path, 'utf8') : '';
      const located = await locateSourceMaps(ctx.input.path, code, { maxMapBytes: MAX_MAP_BYTES });
      mapNotes = located.notes;
      const origins = [...new Set(located.maps.map((m) => (m.how === 'embedded' ? 'embedded in eval modules' : m.how === 'inline' ? 'inline' : m.origin)))];
      rebuilt = await rebuild(ctx, readMaps(located.maps, account), origins.join(', '), account);
      if (located.maps.length === 0) {
        account.steps.push(located.reference ? `The file names a source map (${located.reference}), but it was not available.` : 'No source map was found (no sourceMappingURL comment, no .map file next to it).');
      }
    } catch (err) {
      account.warnings.push(`Looking for source maps failed: ${errorMessage(err)}.`);
    }
    account.warnings.push(...mapNotes);
    if (ctx.signal.aborted) return { ok: false, message: 'Cancelled.' };

    // 2. The bundle itself, unless the maps already gave back everything.
    let processed: JsWorkerResult | undefined;
    if (complete(rebuilt)) {
      account.steps.push('The source map holds every original file, so the bundle itself was not processed. "Decompile With…" > "Pretty-print JavaScript" shows it formatted.');
    } else {
      processed = await processWithFallback(ctx, worker, account);
      if (ctx.signal.aborted) return { ok: false, message: 'Cancelled.' };
      if (processed) absorb(account, processed);
    }

    const primary = rebuilt?.primary ? `sources/${rebuilt.primary}` : processed?.primary;
    const tool: ToolInfo = processed ? { name: 'webcrack', version: WEBCRACK_VERSION, path: worker } : { name: 'source map rebuild' };
    if (!primary) {
      return { ok: false, message: account.warnings.join(' ') || 'Nothing could be recovered from the file.', tool };
    }
    await writeRecovery(ctx, account);
    return { ok: true, primary, language: languageOf(primary), warnings: account.warnings, tool };
  }

  /** A `.map` file on its own: rebuild the tree it carries. */
  private async runMapFile(ctx: HandlerContext, account: Account): Promise<HandlerOutcome> {
    if (ctx.input.size > MAX_MAP_BYTES) {
      return { ok: false, message: `The source map is ${formatBytes(ctx.input.size)}, more than the ${formatBytes(MAX_MAP_BYTES)} Decompilator reads.` };
    }
    let map: ParsedSourceMap;
    try {
      map = parseSourceMap(await fs.readFile(ctx.input.path, 'utf8'));
    } catch (err) {
      return { ok: false, message: `"${ctx.input.name}" is not a usable source map: ${errorMessage(err)}.` };
    }
    const r = await rebuild(ctx, [map], ctx.input.name, account);
    if (map.file) account.steps.push(`The map describes "${map.file}"; decompiling that file next to it also unbundles and deobfuscates what the map does not cover.`);
    if (!r || r.written.length === 0) account.warnings.unshift('The source map carries no file contents, only names; nothing could be rebuilt.');
    await writeRecovery(ctx, account);
    const primary = r?.primary ? `sources/${r.primary}` : 'RECOVERY.md';
    return { ok: true, primary, language: languageOf(primary), warnings: account.warnings, tool: { name: 'source map rebuild' } };
  }
}

/** The floor on request: js-beautify only. Also the fallback when the full handler fails. */
export class JavaScriptFormatHandler implements Handler {
  readonly id = 'js-format';
  readonly displayName = 'Pretty-print JavaScript (js-beautify, no deobfuscation)';
  readonly formats = [...JS_FORMATS, 'javascript-metro'];
  readonly priority = 10;

  constructor(private readonly opts: JavaScriptHandlerOptions = {}) {}

  async available(env: HandlerEnvironment): Promise<Availability> {
    const a = await workerAvailability(env, this.opts);
    return a.available ? { available: true, tool: { name: 'js-beautify', path: workerFor(env, this.opts) } } : a;
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    const worker = workerFor(ctx.env, this.opts);
    const timeout = ctx.env.processTimeoutMs;
    ctx.progress.report({ message: 'JavaScript: formatting…' });
    const w = await runWorker(ctx, worker, 'format', timeout);
    if (w.run.cancelled) return { ok: false, message: 'Cancelled.' };
    if (!w.result?.ok || !w.result.primary) return { ok: false, message: `Formatting failed: ${workerFailure(w, timeout)}.` };
    return { ok: true, primary: w.result.primary, language: 'javascript', warnings: w.result.warnings, tool: { name: 'js-beautify', path: worker } };
  }
}
