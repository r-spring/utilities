import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { type Logger, nullLogger } from '../types.js';
import { runProcess, type RunResult } from '../process/run.js';
import { MarshalError, loadCode, type PyCode, type PyVersion } from './marshal.js';
import { buildPyc, pycdcMagic, pycdcQuality, versionText } from './pyc.js';
import { outline, outlineDefs, topLevelDefs } from './outline.js';

/**
 * Bytecode to source with pycdc, and to a disassembly with pycdas (Decompyle++,
 * GPL-3.0, run as separate programs, never linked).
 *
 * Each module is staged as `<n>.pyc` (a header pycdc accepts, then the marshal data)
 * in a scratch folder and both programs run there with relative names, so neither
 * ever sees a path it could misread (non-ASCII user folders on Windows). Results are
 * then written under their real names.
 *
 * pycdc marks the functions it could not finish with "# WARNING: Decompyle incomplete";
 * those are listed in a header above the source and returned, so the summary can
 * name them. When pycdc cannot read a version at all, or fails, the .py file holds
 * an outline (a stub of classes and functions) and says so in its first line.
 */

export interface PycdcTools {
  pycdc: string;
  /** pycdas, next to pycdc; undefined when it is missing. */
  pycdas: string | undefined;
  version: string | undefined;
}

export interface BytecodeJob {
  /** Shown in headers and messages, e.g. "app.py" or "pkg/util.py". */
  displayName: string;
  /** A code object (marshal data, no .pyc header). */
  marshal: Uint8Array;
  version: PyVersion;
  /** The original 16-bit magic, when known (tells 3.5.0-3.5.1 from 3.5.2+). */
  magic?: number | undefined;
  /** Absolute paths to write. */
  sourcePath: string;
  disasmPath: string;
}

export interface JobResult {
  job: BytecodeJob;
  /** What the .py file holds. */
  source: 'pycdc' | 'outline' | 'none';
  disassembly: boolean;
  /** Functions pycdc marked incomplete, qualified ("Greeter.greet"); "<module>" for top-level code. */
  incomplete: string[];
  /** Why the source is missing or partial, in plain words. */
  problem: string | undefined;
}

export interface BatchOptions {
  /** An empty scratch folder. */
  stageDir: string;
  signal?: AbortSignal | undefined;
  /** Limit for one pycdc or pycdas run. */
  perFileTimeoutMs: number;
  /** Limit for the whole batch; modules not reached keep only their bytecode. */
  totalTimeoutMs: number;
  concurrency?: number | undefined;
  logger?: Logger | undefined;
  onProgress?: ((done: number, total: number) => void) | undefined;
}

const INCOMPLETE = /^([ \t]*)# WARNING: Decompyle incomplete\s*$/;
const UNKNOWN_NODE = /<NODE:\s*\d+>/;
const DEF = /^([ \t]*)(?:async[ \t]+)?(def|class)[ \t]+([^\s(:]+)/;

function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 4;
    else break;
  }
  return n;
}

/** The def/class chain around line `at` ("Greeter.greet"), or "<module>". */
export function enclosingName(lines: readonly string[], at: number): string {
  let limit = indentOf(lines[at] ?? '');
  const parts: string[] = [];
  for (let i = at - 1; i >= 0 && limit > 0; i--) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    const ind = indentOf(line);
    if (ind >= limit) continue;
    const m = DEF.exec(line);
    if (m) parts.unshift(m[3] ?? '?');
    limit = ind;
  }
  return parts.length > 0 ? parts.join('.') : '<module>';
}

/** Functions pycdc could not finish, from its markers. */
export function findIncomplete(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (INCOMPLETE.test(line) || UNKNOWN_NODE.test(line)) {
      const name = enclosingName(lines, i);
      if (!out.includes(name)) out.push(name);
    }
  });
  return out;
}

/**
 * pycdc's output with the real file name in its header and Decompilator's notes
 * under it. Works on bytes (as Latin-1) so Python 2 byte strings pass through exactly.
 */
export function annotateSource(raw: Uint8Array, job: Pick<BytecodeJob, 'displayName' | 'version'>, disasmName: string | undefined, extra: string[] = []): { data: Buffer; incomplete: string[] } {
  const text = Buffer.from(raw).toString('latin1');
  const incomplete = findIncomplete(text).map((n) => Buffer.from(n, 'latin1').toString('utf8'));
  const lines = text.split('\n');
  // pycdc starts with "# Source Generated with Decompyle++" and "# File: <name> (Python x.y)".
  let headerEnd = 0;
  while (headerEnd < Math.min(lines.length, 3) && (lines[headerEnd] ?? '').startsWith('# ')) headerEnd++;
  const fileLine = lines.findIndex((l, i) => i < headerEnd && l.startsWith('# File: '));
  const ours: string[] = [];
  if (fileLine >= 0) {
    const rest = (lines[fileLine] ?? '').replace(/^# File: .*?( \(Python [^)]*\)\s*)$/, '$1');
    ours.push(`# File: ${job.displayName}${rest.startsWith(' (') ? rest : ` (Python ${versionText(job.version)})`}`);
  }
  const q = pycdcQuality(job.version);
  if (q.quality !== 'good') ours.push(...wrapComment(`Decompilator: ${q.note}`));
  if (incomplete.length > 0) {
    ours.push(...wrapComment(`Decompilator: pycdc could not decompile all of: ${incomplete.join(', ')} (marked "# WARNING: Decompyle incomplete" below).${disasmName ? ` The exact bytecode is in ${disasmName}.` : ''}`));
  }
  for (const e of extra) ours.push(...wrapComment(`Decompilator: ${e}`));
  const head = lines.slice(0, headerEnd).filter((_l, i) => i !== fileLine).join('\n');
  const body = lines.slice(headerEnd).join('\n');
  const data = Buffer.concat([
    Buffer.from(head ? `${head}\n` : '', 'latin1'),
    Buffer.from(ours.length > 0 ? `${ours.join('\n')}\n` : '', 'utf8'),
    Buffer.from(body, 'latin1'),
  ]);
  return { data, incomplete };
}

function wrapComment(text: string, width = 100): string[] {
  const out: string[] = [];
  let line = '#';
  for (const word of text.split(/\s+/)) {
    if (line.length + 1 + word.length > width && line !== '#') {
      out.push(line);
      line = '#  ';
    }
    line += ` ${word}`;
  }
  if (line.trim() !== '#') out.push(line);
  return out;
}

/** The outline stub that stands in for the source, with the reason in its header. */
export function outlineText(job: Pick<BytecodeJob, 'displayName' | 'version' | 'marshal'>, why: string): string | undefined {
  try {
    const code = loadCode(job.marshal, job.version);
    return outline(code, `${job.displayName} (Python ${versionText(job.version)})`, why);
  } catch (err) {
    if (err instanceof MarshalError) return undefined;
    throw err;
  }
}

/**
 * When pycdc stopped before some of the module's classes and functions, their outline
 * (commented out, so the file stays Python) is added at the end of its output.
 */
export function missingDefsOutline(job: Pick<BytecodeJob, 'marshal' | 'version'>, pycdcText: string): string | undefined {
  let code: PyCode;
  try {
    code = loadCode(job.marshal, job.version);
  } catch (err) {
    if (err instanceof MarshalError) return undefined;
    throw err;
  }
  const body = pycdcText
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .join('\n');
  const missing = topLevelDefs(code).filter((name) => !new RegExp(`^[ \\t]*(?:async[ \\t]+)?(?:def|class)[ \\t]+${name.replace(/[^\w]/g, '\\$&')}\\b`, 'm').test(body));
  if (missing.length === 0) return undefined;
  const lines = [
    '',
    ...wrapComment(`Decompilator: pycdc stopped before ${missing.join(', ')}. What the bytecode defines is outlined below (not source); the disassembly beside this file has every instruction.`),
    ...outlineDefs(code).map((l) => (l.startsWith('#') ? l : `# ${l}`)),
  ];
  return `${lines.join('\n')}\n`;
}

async function writeOutline(job: BytecodeJob, why: string): Promise<'outline' | 'none'> {
  const text = outlineText(job, why);
  await fs.mkdir(path.dirname(job.sourcePath), { recursive: true });
  if (text === undefined) {
    await fs.writeFile(job.sourcePath, `${wrapComment(`Decompilator: ${why} The bytecode could not be read either, so no outline is shown.`).join('\n')}\n`, 'utf8');
    return 'none';
  }
  await fs.writeFile(job.sourcePath, text, 'utf8');
  return 'outline';
}

function failure(r: RunResult, tool: string): string {
  if (r.error) return `${tool} could not be started (${r.error.code}): ${r.error.message}`;
  if (r.timedOut) return `${tool} ran out of time`;
  if (r.cancelled) return 'cancelled';
  const why = r.signal ? `was killed by ${r.signal}` : r.exitCode !== null && (r.exitCode > 255 || r.exitCode < 0) ? `crashed (exit code ${r.exitCode})` : `exited with code ${r.exitCode ?? '?'}`;
  const detail = r.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-2)
    .join(' ');
  return `${tool} ${why}${detail ? `: ${detail}` : ''}`;
}

async function readIfAny(p: string): Promise<Uint8Array | undefined> {
  try {
    const b = await fs.readFile(p);
    return b.length > 0 ? b : undefined;
  } catch {
    return undefined;
  }
}

/** Decompile and disassemble each job. Never throws for one bad module; cancellation stops the batch. */
export async function decompileBatch(jobs: readonly BytecodeJob[], tools: PycdcTools | undefined, opts: BatchOptions): Promise<JobResult[]> {
  const logger = opts.logger ?? nullLogger;
  const results: JobResult[] = new Array<JobResult>(jobs.length);
  const deadline = Date.now() + opts.totalTimeoutMs;
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? Math.min(8, os.cpus().length || 2), 16));
  await fs.mkdir(opts.stageDir, { recursive: true });
  let next = 0;
  let done = 0;

  const one = async (i: number): Promise<JobResult> => {
    const job = jobs[i] as BytecodeJob;
    const disasmName = path.basename(job.disasmPath);
    const magic = pycdcMagic(job.version, job.magic);
    if (!tools) {
      const why = 'pycdc is not available, so this is an outline of the bytecode, not its source.';
      return { job, source: await writeOutline(job, why), disassembly: false, incomplete: [], problem: 'pycdc is not available' };
    }
    if (magic === undefined) {
      const why = pycdcQuality(job.version).note;
      return { job, source: await writeOutline(job, why), disassembly: false, incomplete: [], problem: `pycdc does not support Python ${versionText(job.version)}` };
    }
    if (Date.now() > deadline) {
      const why = 'The time limit for the whole run was reached before this module, so it was not decompiled; this is an outline.';
      return { job, source: await writeOutline(job, why), disassembly: false, incomplete: [], problem: 'not reached before the time limit' };
    }
    const stem = String(i);
    const staged = path.join(opts.stageDir, `${stem}.pyc`);
    await fs.writeFile(staged, buildPyc(magic, job.version, job.marshal));
    const run = (exe: string, out: string): Promise<RunResult> =>
      runProcess(exe, {
        args: ['-o', out, `${stem}.pyc`],
        cwd: opts.stageDir,
        timeoutMs: Math.max(1000, Math.min(opts.perFileTimeoutMs, deadline - Date.now() + 1000)),
        signal: opts.signal,
        maxCapture: 16 * 1024,
        logger,
      });
    try {
      await fs.mkdir(path.dirname(job.sourcePath), { recursive: true });
      let disassembly = false;
      let disProblem: string | undefined;
      if (tools.pycdas) {
        const r = await run(tools.pycdas, `${stem}.das`);
        const das = await readIfAny(path.join(opts.stageDir, `${stem}.das`));
        if (das) {
          await fs.writeFile(job.disasmPath, Buffer.concat([Buffer.from(`# Disassembly of ${job.displayName} by pycdas\n`, 'utf8'), das]));
          disassembly = true;
        }
        if (!r.ok) disProblem = failure(r, 'pycdas');
      }
      const r = await run(tools.pycdc, `${stem}.py`);
      if (r.cancelled) return { job, source: 'none', disassembly, incomplete: [], problem: 'cancelled' };
      const src = await readIfAny(path.join(opts.stageDir, `${stem}.py`));
      const problem = r.ok ? undefined : failure(r, 'pycdc');
      if (src) {
        const extra = problem ? [`pycdc stopped early (${problem}); what it wrote before that is below.`] : [];
        const { data, incomplete } = annotateSource(src, job, disassembly ? disasmName : undefined, extra);
        const appendix = incomplete.length > 0 || problem ? missingDefsOutline(job, data.toString('latin1')) : undefined;
        await fs.writeFile(job.sourcePath, appendix ? Buffer.concat([data, Buffer.from(appendix, 'utf8')]) : data);
        if (problem && incomplete.length === 0) incomplete.push('<module>');
        return { job, source: 'pycdc', disassembly, incomplete, problem: problem ?? (disassembly ? undefined : disProblem) };
      }
      const why = `pycdc could not decompile this module (${problem ?? 'it wrote nothing'}).${disassembly ? ` The exact bytecode is in ${disasmName}.` : ''} This is an outline of the bytecode.`;
      return { job, source: await writeOutline(job, why), disassembly, incomplete: ['<module>'], problem: problem ?? 'pycdc wrote nothing' };
    } finally {
      for (const ext of ['.pyc', '.py', '.das']) await fs.rm(path.join(opts.stageDir, `${stem}${ext}`), { force: true }).catch(() => undefined);
    }
  };

  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      if (opts.signal?.aborted) return;
      const i = next++;
      try {
        results[i] = await one(i);
      } catch (err) {
        const job = jobs[i] as BytecodeJob;
        logger.warn(`${job.displayName}: ${err instanceof Error ? err.message : String(err)}`);
        results[i] = { job, source: 'none', disassembly: false, incomplete: [], problem: err instanceof Error ? err.message : String(err) };
      }
      done++;
      opts.onProgress?.(done, jobs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()));
  return results.filter((r): r is JobResult => r !== undefined);
}
