import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { OutputTree } from '../archive/outputTree.js';
import { type Logger, type ProgressReporter, UserError, nullLogger } from '../types.js';
import type { PyVersion } from './marshal.js';
import { buildPyc, pycdcQuality, releaseMagic, versionText } from './pyc.js';
import { decompileBatch, type BytecodeJob, type JobResult, type PycdcTools } from './pycdc.js';
import { isPyInstallerInternal, isStdlibModule } from './stdlib.js';

/**
 * A frozen Python program (PyInstaller, py2exe) turned into a folder:
 *
 *   <entry>.py, <entry>.dis.txt   the program's own scripts: source (pycdc) and bytecode (pycdas)
 *   <package>/<module>.py ...     its modules, laid out as they are imported
 *   _bytecode/                    every code object as a .pyc with its header rebuilt
 *   _files/                       everything else the archive holds (libraries, data)
 *   _<builder>/                   the builder's own start-up scripts
 *   _summary.md                   what was found, what came back, and what did not
 *
 * Python's standard library is kept as bytecode only: hundreds of modules nobody
 * asked for. Everything else is decompiled, the program's scripts first, then
 * modules from small packages before big ones (the program's own code is usually
 * the small part), up to a limit.
 */

export interface CodeItem {
  /** As the archive names it: a script ("app") or a dotted module ("pkg.util"). */
  name: string;
  /** entry: the program's own scripts; internal: the builder's loader; module: imported code. */
  role: 'entry' | 'internal' | 'module';
  isPackage: boolean;
  /** The code object (marshal data); undefined when it could not be read (`problem` says why). */
  marshal: Uint8Array | undefined;
  problem: string | undefined;
  /** Where in the file it came from, for the summary. */
  origin: string;
}

export interface FrozenApp {
  /** "PyInstaller 6", "py2exe"... */
  kind: string;
  version: PyVersion | undefined;
  /** The .pyc magic for rebuilt headers. */
  magic: number | undefined;
  items: CodeItem[];
  /** Plain sentences for the summary. */
  facts: string[];
  warnings: string[];
  /** Other files written under _files/. */
  files: number;
  bytes: number;
  encryption: { entries: number; opened: number; key: string | undefined; mode: string | undefined } | undefined;
  onedir: boolean;
}

export interface FrozenOutputOptions {
  outDir: string;
  tempDir: string;
  /** Name of the input file, for the summary. */
  inputName: string;
  /** Folder for the builder's own scripts, e.g. "_pyinstaller". */
  internalFolder: string;
  tools: PycdcTools | undefined;
  /** Why pycdc is not used, when `tools` is undefined. */
  toolProblem?: string | undefined;
  signal: AbortSignal;
  progress: ProgressReporter;
  logger?: Logger | undefined;
  processTimeoutMs: number;
  includeStdlib?: boolean | undefined;
  maxModules?: number | undefined;
}

export interface FrozenOutput {
  primary: string | undefined;
  language: string | undefined;
  warnings: string[];
  results: JobResult[];
}

export const BYTECODE_FOLDER = '_bytecode';
export const FILES_FOLDER = '_files';
export const SUMMARY_FILE = '_summary.md';

interface Planned {
  item: CodeItem;
  stem: string;
  decompile: boolean;
  why?: string | undefined;
}

function moduleStem(item: CodeItem): string {
  const parts = item.name.split('.').filter(Boolean);
  if (parts.length === 0) parts.push('_unnamed');
  return item.isPackage ? `${parts.join('/')}/__init__` : parts.join('/');
}

export async function writeFrozenApp(app: FrozenApp, opts: FrozenOutputOptions): Promise<FrozenOutput> {
  const logger = opts.logger ?? nullLogger;
  const version = app.version;
  if (!version) throw new UserError(`The Python version of this ${app.kind} program could not be determined, so its bytecode cannot be read.`);
  const magic = app.magic ?? releaseMagic(version) ?? 0;
  const tree = new OutputTree(opts.outDir);
  const maxModules = opts.maxModules ?? 5000;

  // What goes where, and what gets decompiled.
  const planned: Planned[] = app.items.map((item) => {
    if (item.role === 'entry') return { item, stem: item.name.replace(/\.pyc?$/i, ''), decompile: true };
    if (item.role === 'internal') return { item, stem: `${opts.internalFolder}/${item.name}`, decompile: item.origin === 'script' };
    const stem = moduleStem(item);
    if (isPyInstallerInternal(item.name)) return { item, stem, decompile: false, why: 'loader' };
    if (!opts.includeStdlib && isStdlibModule(item.name)) return { item, stem, decompile: false, why: 'stdlib' };
    return { item, stem, decompile: true };
  });

  // Bytecode for everything, with a header Python itself accepts.
  let written = 0;
  for (const p of planned) {
    if (!p.item.marshal) continue;
    const t = await tree.file(`${BYTECODE_FOLDER}/${p.stem}.pyc`);
    if (!t.ok) continue;
    await fs.writeFile(t.abs, buildPyc(magic, version, p.item.marshal));
    if (++written % 500 === 0) opts.progress.report({ message: `writing bytecode: ${written} files` });
  }

  // Order: scripts, then modules from small top-level packages before big ones.
  const packageSize = new Map<string, number>();
  for (const p of planned) {
    if (p.item.role === 'module' && p.decompile) {
      const top = p.item.name.split('.')[0] ?? p.item.name;
      packageSize.set(top, (packageSize.get(top) ?? 0) + 1);
    }
  }
  const rank = (p: Planned): number => (p.item.role === 'entry' ? 0 : p.item.role === 'internal' ? 1 : 2);
  const order = new Map(planned.map((p, i) => [p, i]));
  // Scripts keep the archive's order (the main script is the first entry); modules go by package size.
  const todo = planned
    .filter((p) => p.decompile && p.item.marshal)
    .sort((a, b) => {
      const r = rank(a) - rank(b);
      if (r !== 0 || rank(a) < 2) return r || (order.get(a) ?? 0) - (order.get(b) ?? 0);
      const size = (p: Planned): number => packageSize.get(p.item.name.split('.')[0] ?? '') ?? 0;
      return size(a) - size(b) || a.item.name.localeCompare(b.item.name);
    });
  const scripts = todo.filter((p) => p.item.role !== 'module');
  const modules = todo.filter((p) => p.item.role === 'module');
  const cut = modules.slice(maxModules);
  const chosen = [...scripts, ...modules.slice(0, maxModules)];

  const jobs: BytecodeJob[] = [];
  const jobOf = new Map<BytecodeJob, Planned>();
  for (const p of chosen) {
    const src = await tree.file(`${p.stem}.py`);
    const dis = await tree.file(`${p.stem}.dis.txt`);
    if (!src.ok || !dis.ok) {
      app.warnings.push(`"${p.item.name}" has a name that cannot be used as a file name here; its bytecode is in ${BYTECODE_FOLDER}/.`);
      continue;
    }
    const job: BytecodeJob = {
      displayName: src.rel,
      marshal: p.item.marshal as Uint8Array,
      version,
      magic,
      sourcePath: src.abs,
      disasmPath: dis.abs,
    };
    jobs.push(job);
    jobOf.set(job, p);
  }

  opts.progress.report({ message: `pycdc: decompiling ${jobs.length} module(s)…` });
  const results = await decompileBatch(jobs, opts.tools, {
    stageDir: path.join(opts.tempDir, 'pycdc'),
    signal: opts.signal,
    perFileTimeoutMs: Math.min(opts.processTimeoutMs, 120_000),
    totalTimeoutMs: opts.processTimeoutMs,
    logger,
    onProgress: (done, total) => {
      if (done % 25 === 0 || done === total) opts.progress.report({ message: `pycdc: ${done} of ${total} modules` });
    },
  });

  // The file to open: the first entry script that came back.
  const firstEntry = results.find((r) => jobOf.get(r.job)?.item.role === 'entry' && r.source !== 'none');
  const toRel = (abs: string): string => path.relative(opts.outDir, abs).split(path.sep).join('/');

  const summary = renderSummary(app, opts, planned, results, jobOf, cut.length, toRel);
  await fs.writeFile(path.join(opts.outDir, SUMMARY_FILE), summary, 'utf8');

  const warnings: string[] = [];
  if (!opts.tools) {
    warnings.push(`pycdc was not used${opts.toolProblem ? ` (${opts.toolProblem})` : ''}: the .py files are outlines of the bytecode, not source. Use "Decompile With…" and pick the pycdc handler to get source.`);
  }
  warnings.push(...app.warnings.slice(0, 5));
  if (app.warnings.length > 5) warnings.push(`${app.warnings.length - 5} more notes are in ${SUMMARY_FILE}.`);
  const q = pycdcQuality(version);
  if (opts.tools && q.quality !== 'good') warnings.push(q.note);
  const partial = results.filter((r) => r.incomplete.length > 0);
  if (opts.tools && partial.length > 0) {
    const fns = partial.reduce((n, r) => n + r.incomplete.length, 0);
    warnings.push(`pycdc could not fully decompile ${fns} function(s) in ${partial.length} file(s); they are marked in the source and listed in ${SUMMARY_FILE}.`);
  }
  if (cut.length > 0) warnings.push(`Only the first ${maxModules} modules were decompiled; ${cut.length} more are in ${BYTECODE_FOLDER}/ as bytecode.`);
  if (!firstEntry && app.items.some((i) => i.role === 'entry')) warnings.push('The entry script could not be decompiled; see the summary.');

  return {
    primary: firstEntry ? toRel(firstEntry.job.sourcePath) : SUMMARY_FILE,
    language: firstEntry ? 'python' : 'markdown',
    warnings,
    results,
  };
}

function link(rel: string): string {
  return `[${rel}](${rel.split('/').map(encodeURIComponent).join('/')})`;
}

function renderSummary(
  app: FrozenApp,
  opts: FrozenOutputOptions,
  planned: Planned[],
  results: JobResult[],
  jobOf: Map<BytecodeJob, Planned>,
  cut: number,
  toRel: (abs: string) => string,
): string {
  const version = app.version as PyVersion;
  const out: string[] = [`# ${opts.inputName}: ${app.kind} program`, ''];
  for (const f of app.facts) out.push(`- ${f}`);
  out.push('');

  const byItem = new Map<CodeItem, JobResult>();
  for (const r of results) {
    const p = jobOf.get(r.job);
    if (p) byItem.set(p.item, r);
  }
  const describe = (r: JobResult | undefined, item: CodeItem): string => {
    if (!item.marshal) return `not available: ${item.problem ?? 'unknown reason'}`;
    if (!r) return 'not decompiled';
    const parts: string[] = [];
    if (r.source === 'pycdc') parts.push(r.incomplete.length > 0 ? `source, incomplete in ${r.incomplete.join(', ')}` : 'source');
    else if (r.source === 'outline') parts.push(`outline only (${r.problem ?? 'no source'})`);
    else parts.push(`no source (${r.problem ?? 'unknown'})`);
    if (r.disassembly) parts.push(`disassembly in ${link(toRel(r.job.disasmPath))}`);
    return parts.join('; ');
  };

  const entries = app.items.filter((i) => i.role === 'entry');
  out.push('## Entry points', '');
  if (entries.length === 0) out.push('No entry script was found.');
  for (const item of entries) {
    const r = byItem.get(item);
    out.push(`- ${r ? link(toRel(r.job.sourcePath)) : `\`${item.name}\``}: ${describe(r, item)}`);
  }
  out.push('');

  out.push('## How good is the source', '');
  if (opts.tools) out.push(`Decompiled by pycdc${opts.tools.version ? ` ${opts.tools.version}` : ''}. ${pycdcQuality(version).note}`);
  else out.push(`pycdc was not used${opts.toolProblem ? ` (${opts.toolProblem})` : ''}. The .py files are outlines: classes, functions, names and strings, not the code.`);
  out.push(
    '',
    'Every `.py` file has a `.dis.txt` file beside it with the exact bytecode (pycdas) when pycdas could read it. Comments and formatting of the original are gone for good; names of classes, functions, arguments and variables survive.',
    '',
  );

  const partial = results.filter((r) => r.incomplete.length > 0 || r.source !== 'pycdc');
  if (partial.length > 0) {
    out.push('## Not fully decompiled', '', '| File | What is missing |', '|---|---|');
    for (const r of partial.slice(0, 500)) {
      const what = r.source === 'pycdc' ? `incomplete: ${r.incomplete.join(', ')}` : r.source === 'outline' ? `outline only: ${r.problem ?? ''}` : `nothing: ${r.problem ?? ''}`;
      out.push(`| ${link(toRel(r.job.sourcePath))} | ${what.replace(/\|/g, '\\|')} |`);
    }
    if (partial.length > 500) out.push(`| … | ${partial.length - 500} more |`);
    out.push('');
  }

  const modules = planned.filter((p) => p.item.role === 'module');
  const decompiled = modules.filter((p) => byItem.has(p.item)).length;
  const stdlib = modules.filter((p) => p.why === 'stdlib').length;
  const loader = planned.filter((p) => p.why === 'loader' || (p.item.role === 'internal' && !p.decompile)).length;
  const missing = app.items.filter((i) => !i.marshal);
  const tops = new Map<string, number>();
  for (const p of modules) if (byItem.has(p.item)) tops.set(p.item.name.split('.')[0] ?? '', (tops.get(p.item.name.split('.')[0] ?? '') ?? 0) + 1);
  out.push('## Modules', '');
  out.push(`- ${decompiled} module(s) decompiled${tops.size > 0 ? `: ${[...tops.entries()].sort((a, b) => a[1] - b[1]).slice(0, 30).map(([t, n]) => `\`${t}\` (${n})`).join(', ')}${tops.size > 30 ? ', …' : ''}` : ''}.`);
  if (stdlib > 0) out.push(`- ${stdlib} standard-library module(s) kept as bytecode only, in \`${BYTECODE_FOLDER}/\`.`);
  if (loader > 0) out.push(`- ${loader} loader module(s) of ${app.kind} kept as bytecode only.`);
  if (cut > 0) out.push(`- ${cut} more module(s) over the limit kept as bytecode only.`);
  if (missing.length > 0) out.push(`- ${missing.length} code object(s) could not be read: ${missing.slice(0, 10).map((m) => `\`${m.name}\` (${m.problem ?? '?'})`).join(', ')}${missing.length > 10 ? ', …' : ''}.`);
  out.push('');

  out.push('## Layout', '');
  out.push(`- \`${BYTECODE_FOLDER}/\`: every code object as a .pyc for Python ${versionText(version)} (magic ${app.magic ?? releaseMagic(version) ?? '?'}), header rebuilt.`);
  if (app.files > 0) out.push(`- \`${FILES_FOLDER}/\`: the ${app.files} other file(s) the archive holds (libraries, data).`);
  out.push(`- \`${opts.internalFolder}/\`: ${app.kind}'s own start-up scripts.`);
  out.push('');

  if (app.warnings.length > 0) {
    out.push('## Notes', '');
    for (const w of app.warnings.slice(0, 200)) out.push(`- ${w}`);
    out.push('');
  }
  return `${out.join('\n')}\n`;
}
