import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerEnvironment, HandlerOutcome, ToolInfo } from '../types.js';
import { extractZip } from '../archive/zipExtract.js';
import { availabilityOf, toolInfo } from './common.js';
import { archiveChildren } from './zip.js';
import { FILES_FOLDER, writeFrozenApp, type FrozenApp } from '../python/frozen.js';
import { extractPy2exe } from '../python/py2exe.js';
import { extractPyInstaller } from '../python/pyinstaller.js';
import { decompileBatch, type BytecodeJob, type JobResult, type PycdcTools } from '../python/pycdc.js';
import { pycdcQuality, readPycHeader, versionText } from '../python/pyc.js';
import { ensurePycdc, lookupPycdc } from '../python/tools.js';

/**
 * Python: PyInstaller and py2exe programs, .pyc files and Python archives (wheels,
 * eggs, zip applications, library.zip of py2exe and cx_Freeze).
 *
 * Each comes as a pair of handlers. The first runs pycdc (and pycdas) and is tried
 * first; the second is built in and never starts a program: it unpacks, rebuilds
 * the .pyc headers and writes outlines instead of source. It is what runs when pycdc
 * is declined or cannot be had, so the user always gets the bytecode and its names.
 */

const PYCDC_TOOL = { id: 'pycdc', name: 'pycdc (Decompyle++)' };

abstract class PythonHandler implements Handler {
  abstract readonly id: string;
  abstract readonly displayName: string;
  abstract readonly formats: readonly string[];
  abstract readonly priority: number;
  readonly externalTool: { id: string; name: string } | undefined;

  constructor(protected readonly usePycdc: boolean) {
    this.externalTool = usePycdc ? PYCDC_TOOL : undefined;
  }

  async available(env: HandlerEnvironment): Promise<Availability> {
    if (!this.usePycdc) return { available: true };
    const lookup = await lookupPycdc(env.toolbox);
    return availabilityOf([lookup], lookup.found ? toolInfo(lookup.tool, 'pycdc') : { name: 'pycdc', version: lookup.download?.version });
  }

  /** pycdc for this run, or why there is none (only for the built-in variant). */
  protected async tools(ctx: HandlerContext): Promise<{ tools: PycdcTools | undefined; problem: string | undefined; tool: ToolInfo | undefined }> {
    if (!this.usePycdc) return { tools: undefined, problem: 'this is the built-in unpacker; pick the pycdc handler to decompile', tool: undefined };
    const tools = await ensurePycdc(ctx);
    return { tools, problem: undefined, tool: { name: 'pycdc', version: tools.version, path: tools.pycdc } };
  }

  abstract run(ctx: HandlerContext): Promise<HandlerOutcome>;
}

// ---------------------------------------------------------------------------
// PyInstaller
// ---------------------------------------------------------------------------

/** A frozen program: unpacked by `unpack`, written by writeFrozenApp. */
abstract class FrozenHandler extends PythonHandler {
  protected abstract readonly label: string;
  protected abstract readonly internalFolder: string;
  protected abstract unpack(ctx: HandlerContext, filesDir: string): Promise<FrozenApp>;

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    // Ask for pycdc before the slow part, so a "no" costs nothing.
    const { tools, problem, tool } = await this.tools(ctx);
    ctx.progress.report({ message: `reading the ${this.label} program…` });
    const filesDir = path.join(ctx.outDir, FILES_FOLDER);
    const app = await this.unpack(ctx, filesDir);
    // Left only when something was written there (rmdir refuses a folder that is not empty).
    await fs.rmdir(filesDir).catch(() => undefined);
    const out = await writeFrozenApp(app, {
      outDir: ctx.outDir,
      tempDir: ctx.tempDir,
      inputName: ctx.input.name,
      internalFolder: this.internalFolder,
      tools,
      toolProblem: problem,
      signal: ctx.signal,
      progress: ctx.progress,
      logger: ctx.env.logger,
      processTimeoutMs: ctx.env.processTimeoutMs,
    });
    if (ctx.signal.aborted) return { ok: false, message: 'Cancelled.', tool };
    // The modules are decompiled here; a layered run looks only at the other files the
    // program carries (data, archives, libraries), where the Python runtime is skipped.
    const hasFiles = await fs.stat(filesDir).then((s) => s.isDirectory(), () => false);
    return { ok: true, primary: out.primary, language: out.language, warnings: out.warnings, tool, ...(hasFiles ? { children: { scan: [FILES_FOLDER] } } : {}) };
  }
}

export class PyInstallerHandler extends FrozenHandler {
  readonly id: string;
  readonly displayName: string;
  readonly formats = ['pyinstaller', 'pyinstaller-pyz'];
  readonly priority: number;
  protected readonly label = 'PyInstaller';
  protected readonly internalFolder = '_pyinstaller';

  constructor(usePycdc = true) {
    super(usePycdc);
    this.id = usePycdc ? 'python-pyinstaller' : 'python-pyinstaller-unpack';
    this.displayName = usePycdc ? 'PyInstaller: unpack and decompile (pycdc)' : 'PyInstaller: unpack (built in)';
    // The built-in unpacker still outranks a native decompiler on the bootloader.
    this.priority = usePycdc ? 100 : 40;
  }

  protected unpack(ctx: HandlerContext, filesDir: string): Promise<FrozenApp> {
    const hint = ctx.format.details['cookieOffset'];
    return extractPyInstaller(ctx.input.path, {
      filesDir,
      signal: ctx.signal,
      cookieHint: typeof hint === 'number' ? hint : undefined,
      logger: ctx.env.logger,
      onProgress: (message) => ctx.progress.report({ message }),
    });
  }
}

export class Py2exeHandler extends FrozenHandler {
  readonly id: string;
  readonly displayName: string;
  readonly formats = ['py2exe'];
  readonly priority: number;
  protected readonly label = 'py2exe';
  protected readonly internalFolder = '_py2exe';

  constructor(usePycdc = true) {
    super(usePycdc);
    this.id = usePycdc ? 'python-py2exe' : 'python-py2exe-unpack';
    this.displayName = usePycdc ? 'py2exe: unpack and decompile (pycdc)' : 'py2exe: unpack (built in)';
    this.priority = usePycdc ? 100 : 40;
  }

  protected unpack(ctx: HandlerContext, filesDir: string): Promise<FrozenApp> {
    return extractPy2exe(ctx.input.path, { filesDir, signal: ctx.signal, onProgress: (message) => ctx.progress.report({ message }) });
  }
}

// ---------------------------------------------------------------------------
// A single .pyc / .pyo file
// ---------------------------------------------------------------------------

/** "mod.cpython-312.opt-1.pyc" -> "mod". */
export function pycStem(name: string): string {
  return name.replace(/\.py[co]$/i, '').replace(/\.(?:cpython|pypy)-?\d+(?:\.opt-\d)?$/i, '').replace(/\.opt-\d$/, '') || 'module';
}

export class PycHandler extends PythonHandler {
  readonly id: string;
  readonly displayName: string;
  readonly formats = ['pyc'];
  readonly priority: number;

  constructor(usePycdc = true) {
    super(usePycdc);
    this.id = usePycdc ? 'python-pycdc' : 'python-pyc-outline';
    this.displayName = usePycdc ? 'pycdc (Python bytecode to source)' : 'Python bytecode outline (built in)';
    this.priority = usePycdc ? 100 : 10;
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    if (ctx.input.size > 256 * 1024 * 1024) return { ok: false, message: 'This .pyc file is larger than 256 MB, which no real module is.' };
    const bytes = new Uint8Array(await fs.readFile(ctx.input.path));
    const header = readPycHeader(bytes);
    if (!header?.version) {
      const magic = bytes.length >= 2 ? (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8) : undefined;
      return { ok: false, message: `This is not Python bytecode of a known version${magic !== undefined ? ` (magic number ${magic})` : ''}.` };
    }
    const stem = pycStem(ctx.input.name).replace(/[\\/:*?"<>|]/g, '_');
    const job: BytecodeJob = {
      displayName: `${stem}.py`,
      marshal: bytes.subarray(header.size),
      version: header.version,
      magic: header.magic,
      sourcePath: path.join(ctx.outDir, `${stem}.py`),
      disasmPath: path.join(ctx.outDir, `${stem}.dis.txt`),
    };
    const { tools, problem, tool } = await this.tools(ctx);
    ctx.progress.report({ message: tools ? 'pycdc: decompiling…' : 'reading the bytecode…' });
    const [r] = await decompileBatch([job], tools, {
      stageDir: path.join(ctx.tempDir, 'pycdc'),
      signal: ctx.signal,
      perFileTimeoutMs: ctx.env.processTimeoutMs,
      totalTimeoutMs: ctx.env.processTimeoutMs,
      logger: ctx.env.logger,
    });
    if (ctx.signal.aborted) return { ok: false, message: 'Cancelled.', tool };
    if (!r || r.source === 'none') return { ok: false, message: `The bytecode could not be read: ${r?.problem ?? 'unknown reason'}.`, tool };
    const warnings = resultWarnings([r], tools, problem);
    if (header.hashBased) warnings.push('This .pyc is checked against a hash of its source (PEP 552); the source itself is not inside it.');
    return { ok: true, primary: `${stem}.py`, language: 'python', warnings, tool };
  }
}

function resultWarnings(results: JobResult[], tools: PycdcTools | undefined, problem: string | undefined): string[] {
  const warnings: string[] = [];
  if (!tools) warnings.push(`pycdc was not used${problem ? ` (${problem})` : ''}: this is an outline of the bytecode, not source.`);
  const seen = new Set<string>();
  for (const r of results) {
    const v = versionText(r.job.version);
    if (seen.has(v)) continue;
    seen.add(v);
    const q = pycdcQuality(r.job.version);
    if (tools && q.quality !== 'good') warnings.push(q.note);
  }
  for (const r of results) {
    if (r.source === 'pycdc' && r.incomplete.length > 0) {
      warnings.push(`${r.job.displayName}: pycdc could not fully decompile ${r.incomplete.join(', ')}; the bytecode is in ${path.basename(r.job.disasmPath)}.`);
    } else if (tools && r.source !== 'pycdc' && r.problem) {
      warnings.push(`${r.job.displayName}: ${r.problem}.`);
    }
  }
  return warnings;
}

// ---------------------------------------------------------------------------
// Python archives: wheel, egg, zip application, library.zip
// ---------------------------------------------------------------------------

const ARCHIVE_FORMATS = ['python-wheel', 'python-egg', 'python-zipapp', 'python-pyc-zip'];

export class PythonArchiveHandler extends PythonHandler {
  readonly id: string;
  readonly displayName: string;
  readonly formats: readonly string[];
  readonly priority: number;

  constructor(usePycdc = true) {
    super(usePycdc);
    this.id = usePycdc ? 'python-archive' : 'python-archive-unpack';
    this.displayName = usePycdc ? 'Python archive: unpack and decompile (pycdc)' : 'Python archive: unpack (built in)';
    // Wheels hold source: the built-in variant is enough, and pycdc is never asked for.
    this.formats = usePycdc ? ARCHIVE_FORMATS.filter((f) => f !== 'python-wheel') : ARCHIVE_FORMATS;
    this.priority = usePycdc ? 60 : 50;
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    ctx.progress.report({ message: 'unpacking…' });
    const result = await extractZip(ctx.input.path, ctx.outDir, {
      signal: ctx.signal,
      onProgress: (done, total) => ctx.progress.report({ message: `unpacking ${done} of ${total} entries` }),
    });
    if (result.files === 0) return { ok: false, message: result.skipped > 0 ? `Nothing could be unpacked. ${result.warnings.slice(0, 3).join(' ')}` : 'The archive is empty.' };
    const written = new Set(result.written);
    const warnings = [...result.warnings.slice(0, 5)];

    // Compiled modules without their source next to them.
    const jobs: BytecodeJob[] = [];
    const targets = new Set<string>();
    for (const rel of result.written) {
      if (!/\.py[co]$/i.test(rel)) continue;
      const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '';
      const stem = pycStem(rel.slice(dir.length));
      // __pycache__/mod.cpython-312.pyc is the bytecode of ../mod.py: the source goes there.
      const parent = dir.replace(/(^|\/)__pycache__\/$/, '$1');
      const target = `${parent}${stem}`;
      if (written.has(`${dir}${stem}.py`) || written.has(`${target}.py`) || targets.has(target)) continue;
      targets.add(target);
      const bytes = new Uint8Array(await fs.readFile(path.join(ctx.outDir, ...rel.split('/'))));
      const header = readPycHeader(bytes);
      if (!header?.version) {
        warnings.push(`${rel} is not bytecode of a known Python version; it was left as it is.`);
        continue;
      }
      jobs.push({
        displayName: `${target}.py`,
        marshal: bytes.subarray(header.size),
        version: header.version,
        magic: header.magic,
        sourcePath: path.join(ctx.outDir, ...`${target}.py`.split('/')),
        disasmPath: path.join(ctx.outDir, ...`${target}.dis.txt`.split('/')),
      });
      if (jobs.length >= 5000) {
        warnings.push('Only the first 5,000 compiled modules were decompiled.');
        break;
      }
    }

    let tool: ToolInfo | undefined;
    let results: JobResult[] = [];
    if (jobs.length > 0) {
      // A declined download ends this handler; the built-in variant then unpacks without pycdc.
      const got = await this.tools(ctx);
      const { tools, problem } = got;
      tool = got.tool;
      ctx.progress.report({ message: tools ? `pycdc: decompiling ${jobs.length} module(s)…` : 'reading the bytecode…' });
      results = await decompileBatch(jobs, tools, {
        stageDir: path.join(ctx.tempDir, 'pycdc'),
        signal: ctx.signal,
        perFileTimeoutMs: Math.min(ctx.env.processTimeoutMs, 120_000),
        totalTimeoutMs: ctx.env.processTimeoutMs,
        logger: ctx.env.logger,
        onProgress: (done, total) => {
          if (done % 25 === 0 || done === total) ctx.progress.report({ message: `pycdc: ${done} of ${total} modules` });
        },
      });
      if (ctx.signal.aborted) return { ok: false, message: 'Cancelled.', tool };
      warnings.unshift(...resultWarnings(results, tools, problem).slice(0, 8));
    }
    const produced = new Set(results.filter((r) => r.source !== 'none').map((r) => r.job.displayName));
    const primary = await pickPythonPrimary(ctx.outDir, ctx.format.id, written, produced);
    // An archive of plain files (a wheel holds source) is looked through like any other; one
    // with bytecode is not, or every .pyc decompiled here would be decompiled again.
    const children = result.written.some((r) => /\.py[co]$/i.test(r)) ? undefined : archiveChildren(result.written);
    return { ok: true, primary, language: primary?.endsWith('.py') ? 'python' : undefined, warnings, tool, ...(children ? { children } : {}) };
  }
}

/** The file a Python archive is about: its __main__, its package, or its metadata. */
async function pickPythonPrimary(outDir: string, formatId: string, written: Set<string>, produced: Set<string>): Promise<string | undefined> {
  const has = (rel: string): boolean => written.has(rel) || produced.has(rel);
  for (const rel of ['__main__.py']) if (has(rel)) return rel;
  const cxMain = [...produced, ...written].find((r) => /^[^/]+__main__\.py$/.test(r));
  if (cxMain) return cxMain;
  // The packages the distribution installs: top_level.txt (setuptools) or RECORD.
  const meta = [...written].find((r) => /^[^/]+\.(?:dist-info|egg-info)\/top_level\.txt$|^EGG-INFO\/top_level\.txt$/.test(r));
  if (meta) {
    const tops = (await fs.readFile(path.join(outDir, ...meta.split('/')), 'utf8').catch(() => '')).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const t of tops) {
      for (const rel of [`${t}/__init__.py`, `${t}.py`]) if (has(rel)) return rel;
    }
  }
  const topPackage = [...written, ...produced].filter((r) => /^[^/]+\/__init__\.py$/.test(r)).sort()[0];
  if (topPackage) return topPackage;
  const topModule = [...written, ...produced].filter((r) => /^[^/]+\.py$/.test(r)).sort()[0];
  if (topModule) return topModule;
  if (formatId === 'python-wheel') return [...written].find((r) => /^[^/]+\.dist-info\/METADATA$/.test(r));
  if (formatId === 'python-egg') return [...written].find((r) => r === 'EGG-INFO/PKG-INFO');
  return [...produced].sort()[0];
}
