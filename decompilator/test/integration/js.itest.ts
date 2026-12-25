import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { ResultCache, type CacheEntry } from '../../src/core/cache.js';
import { Dispatcher } from '../../src/core/dispatcher.js';
import { createDefaultHandlers } from '../../src/core/handlers/index.js';
import { HandlerRegistry } from '../../src/core/registry.js';
import { Toolbox } from '../../src/core/toolchain/toolbox.js';
import type { HandlerEnvironment } from '../../src/core/types.js';
import { WORKER_RELATIVE_PATH } from '../../src/core/js/workerProtocol.js';
import { REPO, allText, exists, logger, ok, readTexts } from './setup.js';

/**
 * JavaScript on the output of real bundlers (built in CI by test/fixtures/js/build.mjs),
 * with the worker taken from the packaged extension: DECOMPILATOR_IT_JS_EXTENSION is the
 * `extension/` folder of the .vsix, unpacked outside the repository, so nothing can come
 * from the repository's node_modules.
 */

const EXTENSION = process.env['DECOMPILATOR_IT_JS_EXTENSION'] ?? '';
const FIXTURES = process.env['DECOMPILATOR_IT_JS_FIXTURES'] ?? path.join(REPO, 'test', 'fixtures', 'js', 'out');
const SOURCES = path.join(REPO, 'test', 'fixtures', 'js', 'src');
const METRO = path.join(REPO, 'test', 'fixtures', 'js', 'metro', 'index.android.bundle');

let dispatcher: Dispatcher;

beforeAll(async () => {
  if (!EXTENSION) throw new Error('DECOMPILATOR_IT_JS_EXTENSION is not set: point it at the extension/ folder of an unpacked .vsix.');
  const worker = path.join(EXTENSION, ...WORKER_RELATIVE_PATH.split('/'));
  if (!(await exists(worker))) throw new Error(`The packaged extension has no ${WORKER_RELATIVE_PATH}.`);
  if (!(await exists(path.join(FIXTURES, 'webpack-map', 'main.js')))) throw new Error(`The JavaScript fixtures are missing from ${FIXTURES}; run test/fixtures/js/build.mjs first.`);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-js-it-'));
  const env: HandlerEnvironment = {
    logger,
    toolbox: new Toolbox({ settings: () => ({}), env: {}, logger }),
    resourcesDir: EXTENSION,
    processTimeoutMs: 10 * 60 * 1000,
  };
  const registry = new HandlerRegistry();
  for (const h of createDefaultHandlers()) registry.register(h);
  dispatcher = new Dispatcher({ registry, env, cache: new ResultCache(path.join(root, 'cache'), { maxBytes: () => 4 * 1024 * 1024 * 1024 }), tempRoot: root, extensionVersion: 'integration' });
});

const fixture = (...parts: string[]): string => path.join(FIXTURES, ...parts);
const source = async (rel: string): Promise<string> => fs.readFile(path.join(SOURCES, ...rel.split('/')), 'utf8');
const read = (entry: CacheEntry, rel: string): Promise<string> => fs.readFile(path.join(entry.outputDir, ...rel.split('/')), 'utf8');
const files = async (entry: CacheEntry): Promise<string[]> => [...(await readTexts(entry.outputDir, /./)).keys()].sort();
const run = async (file: string): Promise<CacheEntry> => ok(await dispatcher.decompile(file));

async function chunkOf(dir: string): Promise<string> {
  const name = (await fs.readdir(fixture(dir))).find((n) => /^chunk-.*\.js$/.test(n));
  if (!name) throw new Error(`no chunk file in ${dir}`);
  return fixture(dir, name);
}

/** The original files, byte for byte, under their original names. */
async function expectOriginals(entry: CacheEntry, rels: string[]): Promise<void> {
  for (const rel of rels) expect(await read(entry, `sources/src/${rel}`), rel).toBe(await source(rel));
}

describe('the packaged worker', () => {
  it('is self-contained: outside the repository, no node_modules, nothing required from packages', async () => {
    const worker = path.join(EXTENSION, ...WORKER_RELATIVE_PATH.split('/'));
    expect(path.relative(REPO, worker).startsWith('..')).toBe(true);
    for (let dir = path.dirname(worker); ; dir = path.dirname(dir)) {
      expect(await exists(path.join(dir, 'node_modules', 'webcrack')), dir).toBe(false);
      if (path.dirname(dir) === dir) break;
    }
    const code = await fs.readFile(worker, 'utf8');
    expect(code.match(/require\(["'](?:webcrack|@babel\/[\w-]+|quickjs-emscripten-core|@jitl\/[\w-]+|js-beautify|debug)["']\)/g) ?? []).toEqual([]);
    const notices = await fs.readFile(path.join(EXTENSION, 'dist', 'jsworker.LICENSES.txt'), 'utf8');
    for (const name of ['webcrack', '@babel/parser', 'quickjs-emscripten-core', 'js-beautify']) expect(notices).toContain(name);
  });
});

describe('source maps from real bundlers', () => {
  it('webpack, map file: every original file back under its own name; the bundle is not needed', async () => {
    const entry = await run(fixture('webpack-map', 'main.js'));
    expect(entry.handlerId).toBe('javascript');
    expect(entry.record.primary).toBe('sources/src/main.js');
    await expectOriginals(entry, ['main.js', 'util/math.js', 'util/strings.js', 'cjs/legacy.cjs', 'cjs/config.cjs']);
    expect(await read(entry, 'RECOVERY.md')).toMatch(/holds every original file/);

    const chunk = await run(await chunkOf('webpack-map'));
    await expectOriginals(chunk, ['lazy.js']);
  });

  it('webpack, inline map', async () => {
    const entry = await run(fixture('webpack-inline', 'main.js'));
    await expectOriginals(entry, ['main.js', 'util/math.js']);
    expect(await read(entry, 'RECOVERY.md')).toMatch(/Source map \(inline\)/);
  });

  it('webpack eval-source-map: the maps inside the eval strings', async () => {
    const entry = await run(fixture('webpack-eval-map', 'main.js'));
    await expectOriginals(entry, ['main.js', 'util/math.js', 'util/strings.js']);
    expect(await read(entry, 'RECOVERY.md')).toMatch(/embedded in eval modules/);
  });

  it('esbuild, minified with a map', async () => {
    const entry = await run(fixture('esbuild-min-map', 'main.js'));
    await expectOriginals(entry, ['main.js', 'util/math.js', 'util/strings.js', 'lazy.js', 'cjs/legacy.cjs']);
  });

  it('Rollup with a map', async () => {
    const entry = await run(fixture('rollup-map', 'main.js'));
    await expectOriginals(entry, ['rollup-main.js', 'util/math.js', 'util/strings.js', 'lazy.js']);
  });
});

describe('bundles without maps', () => {
  it('webpack production: webcrack unpacks the modules and the JSONP chunk', async () => {
    const entry = await run(fixture('webpack-prod', 'main.js'));
    expect(entry.record.tool?.name).toBe('webcrack');
    expect(await read(entry, 'RECOVERY.md')).toMatch(/Unpacked a webpack bundle into \d+ module file\(s\)/);
    const text = allText(await readTexts(entry.outputDir, /\.js$/));
    for (const s of ['Decompilator fixture greeting', 'Legacy CommonJS module', 'fixture-endpoint']) expect(text).toContain(s);

    const chunk = await run(await chunkOf('webpack-prod'));
    expect(await read(chunk, 'RECOVERY.md')).toMatch(/Unpacked a webpack bundle/);
    expect(allText(await readTexts(chunk.outputDir, /\.js$/))).toContain('Loaded on demand by the fixture');
  });

  it('webpack development: modules named by their paths', async () => {
    const entry = await run(fixture('webpack-dev', 'main.js'));
    expect(await files(entry)).toEqual(expect.arrayContaining(['modules/src/util/math.js', 'modules/src/util/strings.js', 'modules/src/cjs/legacy.cjs']));
    expect(await read(entry, 'modules/src/util/math.js')).toMatch(/computeTotal/);
    const chunk = await run(await chunkOf('webpack-dev'));
    expect(await files(chunk)).toContain('modules/src/lazy.js');
  });

  it("webpack's eval devtool: the eval strings become code again", async () => {
    const entry = await run(fixture('webpack-eval', 'main.js'));
    const math = await read(entry, 'modules/src/util/math.js');
    expect(math).toMatch(/function computeTotal\(items\)/);
    expect(math).not.toMatch(/\beval\(/);
    expect(await read(entry, 'RECOVERY.md')).toMatch(/string\(s\) were turned back into code/);
  });

  it("esbuild: its path comments give every module its file", async () => {
    const entry = await run(fixture('esbuild', 'main.js'));
    expect(entry.record.primary).toBe('modules/src/main.js');
    expect(await files(entry)).toEqual(
      expect.arrayContaining(['modules/src/util/math.js', 'modules/src/util/strings.js', 'modules/src/lazy.js', 'modules/src/cjs/legacy.cjs', 'modules/src/cjs/config.cjs']),
    );
    expect(await read(entry, 'modules/src/util/math.js')).toMatch(/function computeTotal\(items\)/);
  });

  it('esbuild minified: the CommonJS modules are cut out, the rest is said plainly', async () => {
    const entry = await run(fixture('esbuild-min', 'main.js'));
    expect(await read(entry, 'RECOVERY.md')).toMatch(/2 CommonJS modules were cut out/);
    const commonjs = (await files(entry)).filter((f) => f.startsWith('modules/commonjs/'));
    expect(commonjs).toHaveLength(2);
  });

  it('Rollup: one scope, kept as one readable file, and the reason given', async () => {
    const entry = await run(fixture('rollup', 'main.js'));
    expect(entry.record.primary).toBe('deobfuscated.js');
    expect(await read(entry, 'RECOVERY.md')).toMatch(/merge all modules into one scope/);
    expect(await read(entry, 'deobfuscated.js')).toContain('Decompilator fixture greeting');
  });

  it('Metro (React Native): one file per module, dependencies named', async () => {
    const entry = await run(METRO);
    expect(entry.record.format.id).toBe('javascript-metro');
    expect(entry.record.primary).toBe('modules/index.js');
    expect(await files(entry)).toEqual(
      expect.arrayContaining([
        'modules/_prelude.js',
        'modules/index.js',
        'modules/src/App.js',
        'modules/src/util/math.js',
        'modules/node_modules/react-native/Libraries/ReactNative/AppRegistry.js',
      ]),
    );
    expect(await read(entry, 'modules/index.js')).toContain('/* src/App.js */');
  });
});

describe('obfuscated code (javascript-obfuscator), decoded in the QuickJS sandbox', () => {
  for (const encoding of ['base64', 'rc4']) {
    it(`string array, ${encoding}: the strings and readable names come back`, async () => {
      const file = fixture('obfuscated', `secret-${encoding}.js`);
      const raw = await fs.readFile(file, 'utf8');
      expect(raw).not.toContain('DECOMPILATOR-FIXTURE-KEY');
      const entry = await run(file);
      expect(entry.record.format.id).toBe('javascript-obfuscated');
      const code = await read(entry, 'deobfuscated.js');
      for (const s of ['DECOMPILATOR-FIXTURE-KEY', 'License accepted for the fixture', 'License rejected: ', 'checkLicense']) expect(code).toContain(s);
      expect(code).not.toMatch(/\b_0x[0-9a-f]{4,}\b/i);
      expect(await read(entry, 'RECOVERY.md')).toMatch(/decoded obfuscated strings in the QuickJS sandbox/);
    });
  }
});
