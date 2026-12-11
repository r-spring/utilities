import * as fs from 'node:fs/promises';
import * as path from 'node:path';
// webcrack is an ES module and this file compiles as CommonJS: types through resolution-mode,
// the code through import(), which esbuild bundles into the worker like any other import.
import type { WebcrackResult } from 'webcrack' with { 'resolution-mode': 'import' };
import { OutputTree } from '../core/archive/outputTree.js';
import { formatBytes } from '../core/util/bytes.js';
import { cleanSourcePaths } from '../core/js/sourceMap.js';
import { WEBCRACK_VERSION, type JsWorkerJob, type JsWorkerResult } from '../core/js/workerProtocol.js';
import { createQuickJsSandbox, type SandboxStats } from './sandbox.js';
import { evalUnwrapPlugin, type EvalUnwrapStats } from './evalUnwrap.js';
import { webpackMethodTablesPlugin, type WebpackMethodStats } from './webpackMethods.js';
import { formatJavaScript } from './format.js';
import { parseLoose, type SplitResult } from './split/common.js';
import { splitMetro } from './split/metro.js';
import { looksScopeHoisted, splitEsbuild } from './split/esbuild.js';

/**
 * What the worker does with one JavaScript file:
 *
 *   full:   webcrack (unpack webpack/Browserify, deobfuscate with the QuickJS sandbox,
 *           unminify, JSX) -> `deobfuscated.js` and `modules/`; Metro and esbuild bundles
 *           are split by Decompilator's own splitters. If deobfuscation fails, webcrack
 *           runs again without it; if that fails too, the code is formatted.
 *   format: js-beautify only -> `formatted.js`.
 */

export type ProgressFn = (percent: number, message: string) => void;

const noProgress: ProgressFn = () => undefined;

/** Identifiers in obfuscator.io's hexadecimal style; they carry no meaning, so renaming them loses nothing. */
const OBFUSCATED_NAME = /^_0x[0-9a-f]{3,}$/i;

function message(err: unknown): string {
  if (err instanceof RangeError && /call stack/i.test(err.message)) return 'the code is nested too deeply to analyse (call stack exceeded)';
  return err instanceof Error ? err.message : String(err);
}

async function readSource(file: string): Promise<string> {
  const text = await fs.readFile(file, 'utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

async function writeOut(outDir: string, rel: string, text: string): Promise<void> {
  const target = path.join(outDir, ...rel.split('/'));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text, 'utf8');
}

interface Written {
  count: number;
  named: number;
  entry: string | undefined;
  skipped: string[];
}

/** Write modules under `modules/` through the archive path checks; returns the entry's path. */
async function writeModules(outDir: string, modules: { id: string; name?: string | undefined; code: string; entry?: boolean | undefined }[]): Promise<Written> {
  const root = path.join(outDir, 'modules');
  // OutputTree makes the folders below its root, not the root itself.
  await fs.mkdir(root, { recursive: true });
  const tree = new OutputTree(root);
  const listing: { id: string; path: string; entry?: boolean }[] = [];
  const result: Written = { count: 0, named: 0, entry: undefined, skipped: [] };
  // The same cleaning as source-map names: no "..", no absolute paths, an extension.
  const cleaned = cleanSourcePaths(modules.map((m) => (m.name && m.name.trim() ? m.name : `${m.id}.js`)));
  for (const [i, m] of modules.entries()) {
    const wanted = cleaned[i] ?? `${m.id}.js`;
    const target = await tree.file(wanted);
    if (!target.ok) {
      result.skipped.push(`${wanted}: ${target.reason}`);
      continue;
    }
    await fs.writeFile(target.abs, m.code, { encoding: 'utf8', flag: 'wx' });
    result.count++;
    if (!/(^|\/)(\d+|index)\.js$/.test(target.rel)) result.named++;
    const rel = `modules/${target.rel}`;
    if (m.entry && !result.entry) result.entry = rel;
    listing.push({ id: m.id, path: rel, ...(m.entry ? { entry: true } : {}) });
  }
  await writeOut(outDir, 'modules.json', `${JSON.stringify({ modules: listing }, null, 2)}\n`);
  return result;
}

export async function processJob(job: JsWorkerJob, onProgress: ProgressFn = noProgress): Promise<JsWorkerResult> {
  const sandboxStats: SandboxStats = { calls: 0, failures: 0 };
  const evalStats: EvalUnwrapStats = { unwrapped: 0 };
  const methodStats: WebpackMethodStats = { tables: 0 };
  const result: JsWorkerResult = { ok: true, deobfuscated: false, sandboxCalls: 0, evalUnwrapped: 0, steps: [], warnings: [] };
  const finish = (): JsWorkerResult => {
    result.sandboxCalls = sandboxStats.calls;
    result.evalUnwrapped = evalStats.unwrapped;
    return result;
  };

  let code: string;
  try {
    code = await readSource(job.input);
  } catch (err) {
    return { ...finish(), ok: false, error: `The file could not be read: ${message(err)}` };
  }

  const floor = async (why: string | undefined): Promise<JsWorkerResult> => {
    onProgress(80, 'formatting');
    if (why) result.warnings.push(why);
    try {
      await writeOut(job.outDir, 'formatted.js', formatJavaScript(code));
    } catch (err) {
      return { ...finish(), ok: false, error: `Even formatting failed: ${message(err)}` };
    }
    result.steps.push('Formatted with js-beautify (whitespace only; names and logic unchanged).');
    result.primary = 'formatted.js';
    return finish();
  };

  if (job.mode === 'format') return floor(undefined);
  if (Buffer.byteLength(code, 'utf8') > job.maxDeobfuscateBytes) {
    return floor(
      `The file is larger than ${formatBytes(job.maxDeobfuscateBytes)}, too large to deobfuscate safely in memory, so it was only formatted.`,
    );
  }

  const { webcrack } = await import('webcrack');
  const sandbox = createQuickJsSandbox(job.sandbox, sandboxStats);
  const run = (deobfuscate: boolean): Promise<WebcrackResult> =>
    webcrack(code, {
      jsx: true,
      unpack: true,
      deobfuscate,
      unminify: true,
      // Only names an obfuscator made up (_0x1a2b3c) are renamed, to short ones that say what they are.
      mangle: (id) => OBFUSCATED_NAME.test(id),
      sandbox,
      plugins: { afterParse: [webpackMethodTablesPlugin(methodStats), evalUnwrapPlugin(evalStats)] },
      onProgress: (p) => onProgress(Math.round(p * 0.7), deobfuscate ? 'deobfuscating' : 'unminifying'),
    });

  let wc: WebcrackResult;
  try {
    onProgress(1, 'parsing');
    wc = await run(true);
    result.deobfuscated = true;
    result.steps.push(`webcrack ${WEBCRACK_VERSION}: unminified${sandboxStats.calls > 0 ? ', decoded obfuscated strings in the QuickJS sandbox' : ''}, and looked for a bundle to unpack.`);
  } catch (first) {
    result.warnings.push(`Deobfuscation stopped: ${message(first)}. The file was unminified without it.`);
    try {
      evalStats.unwrapped = 0;
      methodStats.tables = 0;
      wc = await run(false);
      result.steps.push(`webcrack ${WEBCRACK_VERSION}: unminified without deobfuscation, and looked for a bundle to unpack.`);
    } catch (second) {
      return floor(`webcrack could not process the file (${message(second)}), so it was only formatted.`);
    }
  }
  if (/\b_0x[0-9a-f]{3,}\b/i.test(code)) result.steps.push('Names like _0x1a2b were renamed to short descriptive ones (p1 for parameters, f1 for functions, v… for variables).');
  if (evalStats.unwrapped > 0) result.steps.push(`${evalStats.unwrapped} eval("…") string(s) were turned back into code (webpack's eval devtool).`);
  if (sandboxStats.failures > 0) result.warnings.push(`The obfuscator's string decoder failed ${sandboxStats.failures} time(s) in the sandbox; some strings may still be encoded.`);

  onProgress(75, 'writing');
  await writeOut(job.outDir, 'deobfuscated.js', wc.code);
  result.primary = 'deobfuscated.js';

  if (wc.bundle && wc.bundle.modules.size > 0) {
    // A development build's ids are the source paths ("./src/a.cjs"): better names than
    // webcrack's ("./src/a.cjs.js", "./index.js" for the entry). Numeric ids keep webcrack's.
    const modules = [...wc.bundle.modules.values()].map((m) => {
      const id = String(m.id);
      return { id, name: /[/\\]/.test(id) && /\.\w+$/.test(id) ? id : m.path, code: m.code, entry: m.isEntry };
    });
    const w = await writeModules(job.outDir, modules);
    const label = wc.bundle.type === 'webpack' ? 'webpack' : 'Browserify';
    result.bundle = { type: wc.bundle.type, modules: w.count, named: w.named, entry: w.entry };
    result.steps.push(`Unpacked a ${label} bundle into ${w.count} module file(s) under modules/ (webcrack).`);
    if (wc.bundle.type === 'webpack' && !modules.some((m) => /[^\d./]/.test(m.id))) {
      result.steps.push(`The webpack build uses numeric module ids (a production build), so modules are named by id${w.entry ? '; index.js is the entry module' : ''}.`);
    }
    if (w.skipped.length > 0) result.warnings.push(`Skipped ${w.skipped.length} module(s) with unusable names: ${w.skipped.slice(0, 5).join('; ')}`);
    if (w.entry) result.primary = w.entry;
    onProgress(100, 'done');
    return finish();
  }

  // Bundles webcrack does not unpack: Metro and esbuild. Try webcrack's readable output
  // first, then the original (esbuild's comments can be lost in rewriting).
  onProgress(80, 'looking for module boundaries');
  let split: SplitResult | undefined;
  const parsedOut = parseLoose(wc.code);
  split = splitMetro(wc.code, parsedOut) ?? splitEsbuild(wc.code, parsedOut);
  if (!split) {
    const parsedIn = parseLoose(code);
    const original = splitEsbuild(code, parsedIn);
    if (original) {
      split = original;
      result.steps.push('Module boundaries were taken from the original file, where esbuild wrote them as comments.');
    }
  }
  if (split) {
    const w = await writeModules(job.outDir, split.modules);
    result.bundle = { type: split.type, modules: w.count, named: w.named, entry: w.entry };
    result.steps.push(`Split a ${split.label} bundle into ${w.count} module file(s) under modules/.`, ...split.notes);
    if (w.skipped.length > 0) result.warnings.push(`Skipped ${w.skipped.length} module(s) with unusable names: ${w.skipped.slice(0, 5).join('; ')}`);
    if (w.entry) result.primary = w.entry;
  } else if (/__webpack_require__|__webpack_modules__|webpackChunk|webpackJsonp/.test(code)) {
    result.warnings.push(
      'The file looks like a webpack bundle, but webcrack did not recognise the layout of its module table, so the modules were not split out; the whole file is in deobfuscated.js.',
    );
  } else if (looksScopeHoisted(wc.code, parsedOut)) {
    result.steps.push(
      'No bundler runtime was found. The whole file is one function wrapper, the shape Rollup, Vite and minified esbuild builds leave: they merge all modules into one scope, so the file does not record where each module began. It is kept as one file.',
    );
  }
  onProgress(100, 'done');
  return finish();
}
