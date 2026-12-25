import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import type { CacheEntry } from '../src/core/cache.js';
import { harness } from './helpers/handlers.js';
import { buildWorker } from './helpers/jsworker.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import { buildAsar } from './helpers/binaries.js';
import { METRO_DEV, WEBPACK4_PROD } from './helpers/jsSamples.js';

/**
 * The JavaScript handlers through the dispatcher, with the worker bundled the way the
 * extension ships it and run as its own process.
 */

let built: { worker: string; cleanup: () => Promise<void> } | undefined;

beforeAll(async () => {
  built = await buildWorker();
}, 120_000);

afterAll(async () => {
  await built?.cleanup();
});

function js(root: string, workerPath = built?.worker) {
  return harness(root, createDefaultHandlers({ jsWorkerPath: workerPath }));
}

function ok(r: DecompileOutcome): CacheEntry {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}`);
  return r.entry;
}

const inlineMap = (map: object): string => `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`;
const read = (dir: string, rel: string): Promise<string> => fs.readFile(path.join(dir, ...rel.split('/')), 'utf8');

describe('JavaScript handler: source maps', () => {
  it('rebuilds the original files from an inline map, inside the output folder, and stops there when the map has them all', async () => {
    const root = await tempDir();
    const map = {
      version: 3,
      file: 'main.js',
      sources: ['webpack://app/./src/index.js', 'webpack://app/./src/util/math.js', 'webpack://app/../../../../../../etc/passwd'],
      sourcesContent: ['import { computeTotal } from "./util/math";', 'export const computeTotal = (x) => x.length;', 'not really'],
      names: [],
      mappings: 'AAAA',
    };
    const file = await writeFile(root, 'site/main.js', `!function(){globalThis.a=1}();\n${inlineMap(map)}`);
    const entry = ok(await js(root).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('javascript');
    expect(entry.record.primary).toBe('sources/src/index.js');
    expect(entry.record.language).toBe('javascript');
    expect(entry.record.tool?.name).toBe('source map rebuild');
    expect(await listFiles(entry.outputDir)).toEqual(['RECOVERY.md', 'sources/etc/passwd.js', 'sources/src/index.js', 'sources/src/util/math.js']);
    expect(await read(entry.outputDir, 'sources/src/util/math.js')).toBe('export const computeTotal = (x) => x.length;');
    // Nothing was written outside the result folder.
    const everywhere = await listFiles(root);
    expect(everywhere.filter((f) => f.endsWith('passwd.js'))).toHaveLength(1);
    const recovery = await read(entry.outputDir, 'RECOVERY.md');
    expect(recovery).toMatch(/Source map \(inline\): 3 original file\(s\) written to sources\//);
    expect(recovery).toMatch(/holds every original file/);
    expect(recovery).toMatch(/never run/);
  });

  it('uses the map next to the file, names what it lacks, and still unbundles the code', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'dist/app.js', `${WEBPACK4_PROD}//# sourceMappingURL=app.js.map\n`);
    await writeFile(
      root,
      'dist/app.js.map',
      JSON.stringify({ version: 3, sources: ['webpack:///./src/main.js', 'webpack:///./src/lost.js'], sourcesContent: ['main();', null], names: [], mappings: 'AAAA' }),
    );
    const entry = ok(await js(root).dispatcher.decompile(file));
    expect(entry.record.primary).toBe('sources/src/main.js');
    expect(entry.record.tool?.name).toBe('webcrack');
    const files = await listFiles(entry.outputDir);
    expect(files).toEqual(expect.arrayContaining(['RECOVERY.md', 'deobfuscated.js', 'modules.json', 'modules/0.js', 'modules/index.js', 'sources-missing.txt', 'sources/src/main.js']));
    expect(files.some((f) => f.startsWith('.staging'))).toBe(false);
    expect(await read(entry.outputDir, 'sources-missing.txt')).toBe('src/lost.js\n');
    expect(entry.record.warnings.join(' ')).toMatch(/1 of 2 file\(s\) are listed in the source map without their content/);
  });

  it('takes a .map file on its own; with names only, it says nothing could be rebuilt', async () => {
    const root = await tempDir();
    const full = await writeFile(root, 'a/bundle.js.map', JSON.stringify({ version: 3, file: 'bundle.js', sources: ['../src/app.ts'], sourcesContent: ['let a: number = 1;'], names: [], mappings: 'AAAA' }));
    const entry = ok(await js(root).dispatcher.decompile(full));
    expect(entry.record.format.id).toBe('javascript-sourcemap');
    expect(entry.record.primary).toBe('sources/src/app.ts');
    expect(entry.record.language).toBe('typescript');

    const bare = await writeFile(root, 'b/bundle.js.map', JSON.stringify({ version: 3, sources: ['src/app.ts'], names: [], mappings: 'AAAA' }));
    const names = ok(await js(root).dispatcher.decompile(bare));
    expect(names.record.primary).toBe('RECOVERY.md');
    expect(names.record.warnings.join(' ')).toMatch(/no file contents, only names/);
    expect(await read(names.outputDir, 'sources-missing.txt')).toBe('src/app.ts\n');
  });

  it('follows into a JavaScript file inside an asar and finds the map next to it there', async () => {
    const root = await tempDir();
    const map = { version: 3, sources: ['webpack:///./src/index.js'], sourcesContent: ['export const answer = 42;'], names: [], mappings: 'AAAA' };
    const asar = buildAsar({
      'package.json': '{"main":"./dist/main.js"}',
      dist: { 'main.js': '!function(){globalThis.answer=42}();\n//# sourceMappingURL=main.js.map\n', 'main.js.map': JSON.stringify(map) },
    });
    const file = await writeFile(root, 'app.asar', asar);
    const r = await js(root).dispatcher.decompileLayers(file, { mode: 'follow' });
    if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}`);
    const node = r.layers.nodes.find((n) => n.path === 'dist/main.js');
    expect(node).toMatchObject({ status: 'ok', handler: { id: 'javascript' }, primary: 'sources/src/index.js' });
    const child = node ? r.entries.get(node.id) : undefined;
    expect(child && (await read(child.outputDir, 'sources/src/index.js'))).toBe('export const answer = 42;');
  });
});

describe('JavaScript handler: the worker process', () => {
  it('splits a Metro bundle', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'index.android.bundle', METRO_DEV);
    const entry = ok(await js(root).dispatcher.decompile(file));
    expect(entry.record.format.id).toBe('javascript-metro');
    expect(entry.record.primary).toBe('modules/index.js');
    expect(await listFiles(entry.outputDir)).toEqual(
      expect.arrayContaining(['RECOVERY.md', 'deobfuscated.js', 'modules.json', 'modules/_prelude.js', 'modules/index.js', 'modules/src/util/math.js']),
    );
    expect(await read(entry.outputDir, 'RECOVERY.md')).toMatch(/Split a Metro \(React Native\) bundle into 3 module file\(s\)/);
  });

  it('formats only, with "Pretty-print JavaScript"', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'x.min.js', 'function a(b){return b+1}var c=a(2);');
    const entry = ok(await js(root).dispatcher.decompile(file, { handlerId: 'js-format' }));
    expect(entry.handlerId).toBe('js-format');
    expect(entry.record.primary).toBe('formatted.js');
    expect(await read(entry.outputDir, 'formatted.js')).toContain('return b + 1');
  });

  it('formats the file when deobfuscating runs out of memory, and says so', async () => {
    const root = await tempDir();
    const worker = await writeFile(
      root,
      'oom-worker.js',
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
        "if (job.mode === 'full') { process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n'); process.exit(134); }",
        "fs.writeFileSync(path.join(job.outDir, 'formatted.js'), 'formatted();\\n');",
        "fs.writeFileSync(job.resultPath, JSON.stringify({ ok: true, primary: 'formatted.js', deobfuscated: false, sandboxCalls: 0, evalUnwrapped: 0, steps: ['Formatted.'], warnings: [] }));",
      ].join('\n'),
    );
    const file = await writeFile(root, 'huge.js', 'function a(b){return b+1}\n');
    const entry = ok(await js(root, worker).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('javascript');
    expect(entry.record.primary).toBe('formatted.js');
    expect(entry.record.warnings.join(' ')).toMatch(/Deobfuscating and unbundling failed: it ran out of memory.*The file was only formatted\./);
    expect(await listFiles(entry.outputDir)).toEqual(['RECOVERY.md', 'formatted.js']);
  });

  it('says plainly when the worker fails, and leaves no half-written output', async () => {
    const root = await tempDir();
    const broken = await writeFile(root, 'broken-worker.js', 'process.exit(3);\n');
    const file = await writeFile(root, 'app.js', 'function a(b){return b+1}\n');
    const r = await js(root, broken).dispatcher.decompile(file);
    expect(r.status).toBe('failed');
    const reasons = r.attempts.map((a) => a.reason ?? '').join(' ');
    expect(reasons).toMatch(/Deobfuscating and unbundling failed: .*code 3/);
    expect(reasons).toMatch(/Formatting failed too/);
  });
});
