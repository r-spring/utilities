import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createQuickJsSandbox } from '../src/jsworker/sandbox.js';
import { formatJavaScript } from '../src/jsworker/format.js';
import { splitMetro } from '../src/jsworker/split/metro.js';
import { looksScopeHoisted, splitEsbuild } from '../src/jsworker/split/esbuild.js';
import { processJob } from '../src/jsworker/process.js';
import { WEBCRACK_VERSION, type JsWorkerJob, type JsWorkerResult } from '../src/core/js/workerProtocol.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import {
  BROWSERIFY,
  ESBUILD_COMMENTS,
  ESBUILD_MINIFIED_CJS,
  METRO_DEV,
  METRO_PROD,
  ROLLUP_IIFE,
  WEBPACK4_PROD,
  WEBPACK5_CHUNK,
  WEBPACK5_CHUNK_METHODS,
  WEBPACK5_CHUNK_ISARRAY,
  WEBPACK5_CHUNK_ISARRAY_DEV,
  WEBPACK_MODULES,
  webpack5,
} from './helpers/jsSamples.js';

describe('QuickJS sandbox (the string decoder runs here)', () => {
  const limits = { timeoutMs: 5000, memoryBytes: 32 * 1024 * 1024 };

  it('evaluates a decoder expression and copies plain values out, undefined included', async () => {
    const sandbox = createQuickJsSandbox(limits);
    const code = '(() => { var a = ["aGVsbG8=", "d29ybGQ="]; return [atob(a[0]), atob(a[1]), btoa("hi"), 1 + 2, undefined, null]; })()';
    await expect(sandbox(code)).resolves.toEqual(['hello', 'world', 'aGk=', 3, undefined, null]);
  });

  it('gives the code nothing of the host: no require, process, files or network', async () => {
    const sandbox = createQuickJsSandbox(limits);
    const names = ['require', 'process', 'module', 'fetch', 'XMLHttpRequest', 'std', 'os', 'setTimeout', 'Buffer'];
    await expect(sandbox(`[${names.map((n) => `typeof ${n}`).join(', ')}]`)).resolves.toEqual(names.map(() => 'undefined'));
  });

  it('stops a decoder that never ends', async () => {
    const stats = { calls: 0, failures: 0 };
    const sandbox = createQuickJsSandbox({ timeoutMs: 300, memoryBytes: 32 * 1024 * 1024 }, stats);
    const started = Date.now();
    await expect(sandbox('(() => { while (true) {} })()')).rejects.toThrow(/QuickJS sandbox/);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(stats).toEqual({ calls: 1, failures: 1 });
  });

  it('stops a decoder that uses too much memory', async () => {
    const sandbox = createQuickJsSandbox({ timeoutMs: 20_000, memoryBytes: 8 * 1024 * 1024 });
    await expect(sandbox('(() => { var a = []; for (;;) a.push(new Array(10000).fill("x")); })()')).rejects.toThrow(/QuickJS sandbox/);
    // The engine is still usable afterwards.
    await expect(sandbox('[1]')).resolves.toEqual([1]);
  });

  it('returns the real result even if the code replaces JSON.stringify', async () => {
    const sandbox = createQuickJsSandbox(limits);
    await expect(sandbox('(JSON.stringify = function () { return "\\"replaced\\""; }, [1, "two"])')).resolves.toEqual([1, 'two']);
  });
});

describe('formatting floor (js-beautify)', () => {
  it('lays minified code out on lines and decodes escaped strings', () => {
    const out = formatJavaScript('function a(b){return b+1}var c=a(2);if(c){console.log("\\x48\\x69")}');
    expect(out).toMatch(/function a\(b\) \{\n {2}return b \+ 1;?\n\}/);
    expect(out).toContain('"Hi"');
  });

  it('formats code that does not parse instead of failing', () => {
    expect(() => formatJavaScript('function (( { var = ;')).not.toThrow();
    expect(formatJavaScript('if(a){b()')).toContain('b()');
  });
});

describe('Metro splitter', () => {
  it('splits a development build by module path, names dependencies, and finds the entry', () => {
    const r = splitMetro(METRO_DEV);
    expect(r?.type).toBe('metro');
    expect(r?.modules.map((m) => [m.id, m.name, m.entry ?? false])).toEqual([
      ['prelude', '_prelude.js', false],
      ['0', 'index.js', true],
      ['1', 'src/util/math.js', false],
    ]);
    const index = r?.modules[1]?.code ?? '';
    expect(index).toContain('_$$_REQUIRE(_dependencyMap[0] /* src/util/math.js */)');
    expect(index).toContain('// Parameters: global, _$$_REQUIRE = require');
    expect(index).toMatch(/^var _math = /m);
    expect(r?.notes.join(' ')).toMatch(/2 of 2 modules carry their file path/);
  });

  it('splits a production build by module id', () => {
    const r = splitMetro(METRO_PROD);
    expect(r?.modules.map((m) => m.name)).toEqual(['0.js', '1.js']);
    expect(r?.modules[0]?.code).toContain('r(d[0] /* 1.js */)');
    expect(r?.modules[0]?.entry).toBe(true);
    expect(r?.notes.join(' ')).toMatch(/production build/);
  });

  it('leaves files that are not Metro bundles alone', () => {
    expect(splitMetro('function __d(a) {}\n__d(1);\n')).toBeUndefined();
    expect(splitMetro(ROLLUP_IIFE)).toBeUndefined();
  });
});

describe('esbuild splitter', () => {
  it("splits at esbuild's path comments, keeping its helpers apart", () => {
    const r = splitEsbuild(ESBUILD_COMMENTS);
    expect(r?.type).toBe('esbuild');
    expect(r?.modules.map((m) => [m.name, m.entry ?? false])).toEqual([
      ['_esbuild-runtime.js', false],
      ['src/util/math.js', false],
      ['src/util/strings.js', false],
      ['src/main.js', true],
    ]);
    expect(r?.modules[1]?.code).toContain('function computeTotal(items) {\n  return items.length;\n}');
  });

  it('cuts CommonJS modules out of the __commonJS wrappers of a minified build', () => {
    const r = splitEsbuild(ESBUILD_MINIFIED_CJS);
    expect(r?.type).toBe('esbuild-commonjs');
    expect(r?.modules.map((m) => m.name)).toEqual(['commonjs/a.js', 'commonjs/b.js']);
    expect(r?.modules[1]?.code).toContain('x.greeting="Hello"');
  });

  it('says when modules were merged into one scope (Rollup), and splits nothing', () => {
    expect(splitEsbuild(ROLLUP_IIFE)).toBeUndefined();
    expect(looksScopeHoisted(ROLLUP_IIFE)).toBe(true);
    expect(looksScopeHoisted('var a = 1;\nfoo(a);\n')).toBe(false);
  });
});

async function runJob(code: string, opts: Partial<JsWorkerJob> = {}): Promise<{ result: JsWorkerResult; out: string; files: string[] }> {
  const root = await tempDir();
  const input = await writeFile(root, 'input.js', code);
  const out = path.join(root, 'out');
  await fs.mkdir(out);
  const result = await processJob({
    input,
    outDir: out,
    resultPath: path.join(root, 'result.json'),
    mode: 'full',
    maxDeobfuscateBytes: 20 * 1024 * 1024,
    sandbox: { timeoutMs: 10_000, memoryBytes: 256 * 1024 * 1024 },
    ...opts,
  });
  return { result, out, files: await listFiles(out) };
}

const read = (out: string, rel: string): Promise<string> => fs.readFile(path.join(out, ...rel.split('/')), 'utf8');

describe('worker job (webcrack in process)', () => {
  it('unpacks a webpack 5 development bundle into modules named by path', async () => {
    const { result, out, files } = await runJob(webpack5(WEBPACK_MODULES, './src/main.js'));
    expect(result).toMatchObject({ ok: true, deobfuscated: true, bundle: { type: 'webpack', modules: 2, named: 2 } });
    expect(files).toEqual(expect.arrayContaining(['deobfuscated.js', 'modules.json', 'modules/src/main.js', 'modules/src/util/math.js']));
    expect(await read(out, 'modules/src/util/math.js')).toMatch(/computeTotal/);
    expect(result.steps.join(' ')).toContain(`webcrack ${WEBCRACK_VERSION}`);
  });

  it('unpacks the method-shorthand module tables of newer webpack 5 releases, main file and chunk', async () => {
    const { result, out } = await runJob(webpack5(WEBPACK_MODULES, './src/main.js', { methodShorthand: true }));
    expect(result.bundle).toMatchObject({ type: 'webpack', modules: 2, named: 2 });
    expect(await read(out, 'modules/src/util/math.js')).toMatch(/computeTotal/);
    const chunk = await runJob(WEBPACK5_CHUNK_METHODS);
    expect(chunk.result.bundle).toMatchObject({ type: 'webpack', modules: 2 });
    expect(chunk.files).toEqual(expect.arrayContaining(['modules/17.js', 'modules/23.js']));
  });

  it("unpacks chunks that start with newer webpack's Array.isArray guard", async () => {
    const prod = await runJob(WEBPACK5_CHUNK_ISARRAY);
    expect(prod.result.bundle).toMatchObject({ type: 'webpack', modules: 1 });
    expect(prod.files).toContain('modules/899.js');
    expect(await read(prod.out, 'modules/899.js')).toContain('Loaded on demand');
    const dev = await runJob(WEBPACK5_CHUNK_ISARRAY_DEV);
    expect(dev.result.bundle).toMatchObject({ type: 'webpack', modules: 1 });
    expect(dev.files).toContain('modules/src/lazy.js');
  });

  it('leaves other Array.isArray conditionals as they are', async () => {
    const { result, out } = await runJob('const list = Array.isArray(globalThis.items) ? globalThis.items : globalThis.items = [];\nlist.push(1);\n');
    expect(result.bundle).toBeUndefined();
    expect(await read(out, 'deobfuscated.js')).toMatch(/Array\.isArray/);
  });
  it('leaves ordinary objects with methods as they are', async () => {
    const { result, out } = await runJob('const store = { save(item) { return item; }, load() { return 1; } };\nglobalThis.store = store;\n');
    expect(result.bundle).toBeUndefined();
    expect(await read(out, 'deobfuscated.js')).toMatch(/save\(item\) \{/);
  });

  it("turns webpack's eval devtool strings back into code", async () => {
    const { result, out } = await runJob(webpack5(WEBPACK_MODULES, './src/main.js', { evalDevtool: true }));
    expect(result.evalUnwrapped).toBe(2);
    expect(result.bundle?.modules).toBe(2);
    const math = await read(out, 'modules/src/util/math.js');
    expect(math).toMatch(/function computeTotal\(items\)/);
    expect(math).not.toMatch(/\beval\(/);
  });

  it('unpacks a minified webpack 4 bundle; numeric ids, the entry as index.js', async () => {
    const { result, out, files } = await runJob(WEBPACK4_PROD);
    expect(result.bundle).toMatchObject({ type: 'webpack', modules: 2, named: 0, entry: 'modules/index.js' });
    expect(result.primary).toBe('modules/index.js');
    expect(files).toEqual(expect.arrayContaining(['modules/0.js', 'modules/index.js']));
    expect(await read(out, 'modules/0.js')).toMatch(/computeTotal/);
    expect(result.steps.join(' ')).toMatch(/numeric module ids/);
  });

  it('unpacks a webpack 5 JSONP chunk', async () => {
    const { result, files } = await runJob(WEBPACK5_CHUNK);
    expect(result.bundle).toMatchObject({ type: 'webpack', modules: 2 });
    expect(files).toEqual(expect.arrayContaining(['modules/17.js', 'modules/23.js']));
  });

  it('unpacks a Browserify bundle', async () => {
    const { result, out, files } = await runJob(BROWSERIFY);
    expect(result.bundle).toMatchObject({ type: 'browserify', modules: 2 });
    const modules = files.filter((f) => f.startsWith('modules/'));
    const texts = await Promise.all(modules.map((f) => read(out, f)));
    expect(texts.some((t) => /a \+ b/.test(t))).toBe(true);
  });

  it('splits a Metro bundle after unminifying it', async () => {
    const { result, files } = await runJob(METRO_DEV);
    expect(result.bundle).toMatchObject({ type: 'metro', modules: 3, entry: 'modules/index.js' });
    expect(result.primary).toBe('modules/index.js');
    expect(files).toEqual(expect.arrayContaining(['modules/_prelude.js', 'modules/index.js', 'modules/src/util/math.js']));
  });

  it('splits an esbuild bundle at its path comments', async () => {
    const { result, files } = await runJob(ESBUILD_COMMENTS);
    expect(result.bundle?.type).toBe('esbuild');
    expect(result.primary).toBe('modules/src/main.js');
    expect(files).toEqual(expect.arrayContaining(['modules/src/util/math.js', 'modules/src/util/strings.js', 'modules/src/main.js']));
  });

  it('keeps a scope-hoisted bundle as one file and says why', async () => {
    const { result, out } = await runJob(ROLLUP_IIFE);
    expect(result.bundle).toBeUndefined();
    expect(result.primary).toBe('deobfuscated.js');
    expect(result.steps.join(' ')).toMatch(/merge all modules into one scope/);
    expect(await read(out, 'deobfuscated.js')).toContain('computeTotal');
  });

  it('formats a file over the size limit instead of deobfuscating it', async () => {
    const { result, files } = await runJob('var a=1;function b(){return a}', { maxDeobfuscateBytes: 10 });
    expect(result).toMatchObject({ ok: true, primary: 'formatted.js', deobfuscated: false });
    expect(result.warnings.join(' ')).toMatch(/too large to deobfuscate/);
    expect(files).toEqual(['formatted.js']);
  });

  it('formats only, on request', async () => {
    const { result, out } = await runJob('function a(b){return b+1}', { mode: 'format' });
    expect(result.primary).toBe('formatted.js');
    expect(await read(out, 'formatted.js')).toContain('return b + 1');
  });

  it('reports a file it cannot read', async () => {
    const root = await tempDir();
    const result = await processJob({
      input: path.join(root, 'missing.js'),
      outDir: root,
      resultPath: path.join(root, 'r.json'),
      mode: 'full',
      maxDeobfuscateBytes: 1024,
      sandbox: { timeoutMs: 1000, memoryBytes: 1024 * 1024 },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/could not be read/);
  });

  it('names the webcrack version that is installed', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join('node_modules', 'webcrack', 'package.json'), 'utf8')) as { version: string };
    expect(WEBCRACK_VERSION).toBe(pkg.version);
  });
});
