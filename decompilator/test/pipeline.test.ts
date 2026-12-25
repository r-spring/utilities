import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ZipExtractHandler } from '../src/core/handlers/zip.js';
import type { LayerNode, LayersRecord } from '../src/core/layers.js';
import type { LayeredOutcome } from '../src/core/pipeline.js';
import { chooseOpen } from '../src/core/pipeline.js';
import { judgeReport, skipByName } from '../src/core/select.js';
import { detectBytes } from '../src/core/detect/index.js';
import type { Handler, HandlerContext, HandlerOutcome } from '../src/core/types.js';
import { buildPe, javaClass } from './helpers/binaries.js';
import { fakeHandler, harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';
import { buildZip } from './helpers/zip.js';

const isWin = process.platform === 'win32';

/** A small JAR; `tag` makes each one a different file. */
function jar(tag = 'a'): Uint8Array {
  return buildZip([
    { name: 'META-INF/MANIFEST.MF', data: `Manifest-Version: 1.0\nCreated-By: ${tag}\n` },
    { name: 'demo/Main.class', data: javaClass(61) },
  ]);
}

/** Stands in for a Java decompiler: writes demo/Main.java. */
function fakeJava(opts: { external?: boolean; run?: (ctx: HandlerContext) => Promise<HandlerOutcome> } = {}) {
  return fakeHandler('fake-java', ['java-jar'], 100, {
    ...(opts.external ? { external: true } : {}),
    run:
      opts.run ??
      (async (ctx) => {
        await writeFile(ctx.outDir, 'demo/Main.java', `// from ${ctx.input.name}\nclass Main {}\n`);
        return { ok: true, primary: 'demo/Main.java', language: 'java' };
      }),
  });
}

const LONG_TEXT = 'This text is long enough not to count as a tiny file.\n';

function ok(r: LayeredOutcome): Extract<LayeredOutcome, { status: 'ok' }> {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${'message' in r ? r.message : ''}`);
  return r;
}

const byPath = (layers: LayersRecord, p: string): LayerNode | undefined => layers.nodes.find((n) => n.path === p);

describe('layered pipeline', () => {
  it('follows a zip into the jar inside it with "deep", and stops at the first layer with "follow"', async () => {
    const root = await tempDir();
    const file = await writeFile(
      root,
      'bundle.zip',
      buildZip([
        { name: 'app/lib.jar', data: jar() },
        { name: 'app/readme.txt', data: LONG_TEXT },
        { name: 'app/logo.png', data: `\u0089PNG${LONG_TEXT}` },
        { name: 'app/tiny.bin', data: 'x' },
      ]),
    );
    const java = fakeJava();
    const { dispatcher, cache } = harness(root, [new ZipExtractHandler(), java]);

    const follow = ok(await dispatcher.decompileLayers(file, { mode: 'follow' }));
    expect(follow.layers.nodes).toHaveLength(1);
    expect(follow.layers.nodes[0]?.deeper).toBe(true);
    expect(java.runs).toHaveLength(0);

    const deep = ok(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    const inner = byPath(deep.layers, 'app/lib.jar');
    expect(inner?.status).toBe('ok');
    expect(inner?.depth).toBe(1);
    expect(inner?.handler?.id).toBe('fake-java');
    expect(deep.layers.nodes[0]?.children).toEqual([inner?.id]);
    expect(Object.fromEntries(deep.layers.skipped.map((s) => [s.reason, s.count]))).toEqual({ text: 1, image: 1, tiny: 1 });
    expect(deep.open?.file).toBe('demo/Main.java');
    expect(deep.open?.entry.handlerId).toBe('fake-java');
    expect(java.runs).toHaveLength(1);

    // Opening it again uses the saved tree, and "Decompile" reuses the deeper tree.
    const again = ok(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(again.fromCache).toBe(true);
    expect(again.open?.file).toBe('demo/Main.java');
    const followAgain = ok(await dispatcher.decompileLayers(file, { mode: 'follow' }));
    expect(followAgain.fromCache).toBe(true);
    expect(followAgain.layers.mode).toBe('deep');
    expect(java.runs).toHaveLength(1);

    // The jar's result is part of the tree, not a result of its own in the list.
    const roots = await cache.listRoots();
    expect(roots.map((e) => e.handlerId)).toEqual(['zip-extract']);
    expect((await cache.list()).map((e) => e.handlerId).sort()).toEqual(['fake-java', 'zip-extract']);
  });

  it('asks again about a file inside whose tool was refused, instead of reusing the saved tree', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'bundle.zip', buildZip([{ name: 'lib.jar', data: jar() }, { name: 'readme.txt', data: LONG_TEXT }]));
    const java = fakeJava({ external: true });
    let answer = false;
    const { dispatcher, confirms } = harness(root, [new ZipExtractHandler(), java], { confirm: () => answer });
    ok(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(java.runs).toHaveLength(0);
    answer = true;
    const yes = ok(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(confirms).toHaveLength(2);
    expect(byPath(yes.layers, 'lib.jar')?.handler?.id).toBe('fake-java');
    expect(ok(await dispatcher.decompileLayers(file, { mode: 'deep' })).fromCache).toBe(true);
  });

  it('follows files a handler marks as main with plain "Decompile" (one-step chains)', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'packed.zip', buildZip([{ name: 'x.txt', data: LONG_TEXT }]));
    const unpacker = fakeHandler('fake-unpacker', ['zip'], 100, {
      run: async (ctx) => {
        await writeFile(ctx.outDir, 'payload/app.jar', jar('main'));
        await writeFile(ctx.outDir, 'payload/other.jar', jar('other'));
        return { ok: true, primary: undefined, children: { files: [{ path: 'payload/app.jar', main: true, note: 'the real program' }, { path: 'payload/other.jar' }] } };
      },
    });
    const java = fakeJava();
    const { dispatcher } = harness(root, [unpacker, java]);
    const r = ok(await dispatcher.decompileLayers(file, { mode: 'follow' }));
    expect(r.layers.nodes.map((n) => [n.path, n.status, n.main ?? false])).toEqual([
      ['packed.zip', 'ok', false],
      ['payload/app.jar', 'ok', true],
    ]);
    expect(r.layers.nodes[1]?.note).toBe('the real program');
    expect(r.layers.nodes[0]?.deeper).toBe(true);
    expect(r.open?.file).toBe('demo/Main.java');
    expect(java.runs.map((c) => c.input.name)).toEqual(['app.jar']);
  });

  it('decompiles a file once per run and links repeats, which also stops cycles', async () => {
    const root = await tempDir();
    const same = jar('same');
    const inner = buildZip([{ name: 'copy.jar', data: same }, { name: 'notes.md', data: LONG_TEXT }]);
    const file = await writeFile(
      root,
      'outer.zip',
      buildZip([
        { name: 'a/x.jar', data: same },
        { name: 'b/y.jar', data: same },
        { name: 'c/inner.zip', data: inner },
      ]),
    );
    // A handler that "unpacks" the outer zip into a copy of itself: a cycle.
    const looper = fakeHandler('fake-looper', ['zip'], 50, {
      run: async (ctx) => {
        await fs.copyFile(ctx.input.path, path.join(ctx.outDir, 'again.zip'));
        return { ok: true, primary: undefined, children: { files: [{ path: 'again.zip', main: true }] } };
      },
    });
    const java = fakeJava();
    const { dispatcher } = harness(root, [new ZipExtractHandler(), java]);
    const r = ok(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    const statuses = r.layers.nodes.map((n) => [n.path, n.status]);
    expect(statuses).toContainEqual(['a/x.jar', 'ok']);
    expect(statuses).toContainEqual(['b/y.jar', 'linked']);
    expect(statuses).toContainEqual(['c/inner.zip', 'ok']);
    expect(statuses).toContainEqual(['copy.jar', 'linked']);
    expect(byPath(r.layers, 'b/y.jar')?.linkedTo).toBe(byPath(r.layers, 'a/x.jar')?.id);
    expect(java.runs).toHaveLength(1);

    const loop = harness(await tempDir(), [looper]);
    const l = ok(await loop.dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(l.layers.nodes.map((n) => [n.path, n.status, n.linkedTo])).toEqual([
      ['outer.zip', 'ok', undefined],
      ['again.zip', 'linked', 0],
    ]);
    expect(looper.runs).toHaveLength(1);
  });

  it('stops at the depth limit and says so', async () => {
    const root = await tempDir();
    let data: Uint8Array = jar('deepest');
    for (let i = 4; i >= 1; i--) data = buildZip([{ name: `level${i}.${i === 4 ? 'jar' : 'zip'}`, data }, { name: `pad${i}.dat`, data: LONG_TEXT.repeat(i) }]);
    const file = await writeFile(root, 'nest.zip', data);
    const { dispatcher } = harness(root, [new ZipExtractHandler(), fakeJava()]);
    const r = ok(await dispatcher.decompileLayers(file, { mode: 'deep', limits: { maxDepth: 2 } }));
    expect(Math.max(...r.layers.nodes.map((n) => n.depth))).toBe(2);
    expect(r.layers.skipped.find((s) => s.reason === 'depth-limit')?.count).toBe(1);
    expect(r.layers.limits.join(' ')).toMatch(/more than 2 layers deep/);
  });

  it('keeps to the file-count, per-layer and per-file time limits', async () => {
    const root = await tempDir();
    const entries = [1, 2, 3, 4, 5].map((i) => ({ name: `lib${i}.jar`, data: jar(`n${i}`) }));
    const file = await writeFile(root, 'many.zip', buildZip(entries));

    const a = harness(root, [new ZipExtractHandler(), fakeJava()]);
    const r = ok(await a.dispatcher.decompileLayers(file, { mode: 'deep', limits: { maxNodes: 3 } }));
    expect(r.layers.nodes.filter((n) => n.status === 'ok')).toHaveLength(3);
    expect(r.layers.nodes.filter((n) => n.status === 'limit')).toHaveLength(3);
    expect(r.layers.limits.join(' ')).toMatch(/stopped after 3 files/);

    const b = harness(await tempDir(), [new ZipExtractHandler(), fakeJava()]);
    const r2 = ok(await b.dispatcher.decompileLayers(file, { mode: 'deep', limits: { maxChildrenPerLayer: 2 } }));
    expect(r2.layers.nodes).toHaveLength(3);
    expect(r2.layers.skipped.find((s) => s.reason === 'layer-limit')?.count).toBe(3);

    const slow = fakeJava({
      run: (ctx) =>
        new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => resolve({ ok: false, message: 'Cancelled.' }));
        }),
    });
    const c = harness(await tempDir(), [new ZipExtractHandler(), slow]);
    const single = await writeFile(await tempDir(), 'one.zip', buildZip([{ name: 'a.jar', data: jar() }, { name: 'b.dat', data: LONG_TEXT }]));
    const r3 = ok(await c.dispatcher.decompileLayers(single, { mode: 'deep', limits: { maxNodeMs: 1000 } }));
    expect(byPath(r3.layers, 'a.jar')?.status).toBe('timeout');
    expect(byPath(r3.layers, 'a.jar')?.reason).toMatch(/time limit for one file/);
  });

  it('can be cancelled in the middle of a layer', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'two.zip', buildZip([{ name: 'a.jar', data: jar('a') }, { name: 'b.jar', data: jar('b') }]));
    const ctl = new AbortController();
    const java = fakeJava({
      run: (ctx) => {
        ctl.abort();
        // The run's own signal follows at once; a real handler sees it aborted.
        return Promise.resolve<HandlerOutcome>(ctx.signal.aborted ? { ok: false, message: 'Cancelled.' } : { ok: true });
      },
    });
    const { dispatcher } = harness(root, [new ZipExtractHandler(), java]);
    const r = await dispatcher.decompileLayers(file, { mode: 'deep', signal: ctl.signal });
    expect(r.status).toBe('cancelled');
    expect(java.runs).toHaveLength(1);
  });

  it('asks about an external program once per run, not once per file', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'two.zip', buildZip([{ name: 'a.jar', data: jar('a') }, { name: 'b.jar', data: jar('b') }]));
    const java = fakeJava({ external: true });
    const { dispatcher, confirms } = harness(root, [new ZipExtractHandler(), java], { confirm: () => true });
    ok(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(java.runs).toHaveLength(2);
    expect(confirms.map((c) => c.tool.id)).toEqual(['fake-java-tool']);
  });

  it('ends the whole run, after one question, when the user goes to choose tools instead', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'two.zip', buildZip([{ name: 'a.jar', data: jar('a') }, { name: 'b.jar', data: jar('b') }]));
    const java = fakeJava({ external: true });
    const { dispatcher, confirms } = harness(root, [new ZipExtractHandler(), java], { confirm: () => 'stop' });
    const r = await dispatcher.decompileLayers(file, { mode: 'deep' });
    expect(r.status).toBe('cancelled');
    expect(java.runs).toHaveLength(0);
    expect(confirms).toHaveLength(1);
  });

  it('drops child paths that leave the output folder', async () => {
    const root = await tempDir();
    const outside = await writeFile(root, 'secret.jar', jar('secret'));
    const file = await writeFile(root, 'evil.zip', buildZip([{ name: 'x.txt', data: LONG_TEXT }]));
    const evil = fakeHandler('fake-evil', ['zip'], 100, {
      run: async (ctx) => {
        await writeFile(ctx.outDir, 'ok.txt', LONG_TEXT);
        if (!isWin) await fs.symlink(outside, path.join(ctx.outDir, 'link.jar'));
        return {
          ok: true,
          primary: 'ok.txt',
          children: { files: [{ path: '../secret.jar', main: true }, { path: outside, main: true }, { path: 'a/../../secret.jar', main: true }, { path: 'link.jar', main: true }], scan: true },
        };
      },
    });
    const java = fakeJava();
    const { dispatcher } = harness(root, [evil, java]);
    const r = ok(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(r.entry.record.children?.files?.map((f) => f.path)).toEqual(['link.jar']);
    expect(java.runs).toHaveLength(0);
    expect(r.layers.nodes).toHaveLength(1);
    if (!isWin) expect(r.layers.skipped.find((s) => s.reason === 'link')?.count).toBeGreaterThanOrEqual(1);
  });

  it('leaves native code to Ghidra only when asked', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'bin.zip', buildZip([{ name: 'tool.exe', data: buildPe() }, { name: 'lib.jar', data: jar() }]));
    const ghidra: Handler = { ...fakeHandler('fake-ghidra', ['pe'], 80), nativeCode: true };
    const off = harness(root, [new ZipExtractHandler(), fakeJava(), ghidra]);
    const r = ok(await off.dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(byPath(r.layers, 'tool.exe')).toBeUndefined();
    expect(r.layers.skipped.find((s) => s.reason === 'native')?.examples).toEqual(['tool.exe']);

    const on = harness(await tempDir(), [new ZipExtractHandler(), fakeJava(), ghidra]);
    const r2 = ok(await on.dispatcher.decompileLayers(file, { mode: 'deep', decompileNativeCode: true }));
    expect(byPath(r2.layers, 'tool.exe')?.handler?.id).toBe('fake-ghidra');
  });
});

describe('child selection', () => {
  it('skips noise by name and size', () => {
    expect(skipByName('a/icon.png', 5000)).toBe('image');
    expect(skipByName('fonts/x.woff2', 5000)).toBe('font');
    expect(skipByName('locales/de.pak', 5000)).toBe('locale');
    expect(skipByName('LICENSE', 5000)).toBe('text');
    expect(skipByName('app.js.map', 5000)).toBe('source-map');
    expect(skipByName('src/main.py', 5000)).toBe('source');
    expect(skipByName('node_modules/left-pad/index.js', 5000)).toBe('dependency');
    expect(skipByName('System.Private.CoreLib.dll', 5000)).toBe('runtime');
    expect(skipByName('resources.pak', 5000)).toBe('runtime');
    expect(skipByName('vcruntime140.dll', 5000)).toBe('runtime');
    expect(skipByName('unins000.exe', 5000)).toBe('uninstaller');
    expect(skipByName('x.bin', 3)).toBe('tiny');
    expect(skipByName('MyApp.dll', 5000)).toBeUndefined();
    expect(skipByName('resources/app.asar', 5000)).toBeUndefined();
    expect(skipByName('dist/main.js', 5000)).toBeUndefined();
  });

  it('judges by format and handler', async () => {
    const ghidra: Handler = { ...fakeHandler('fake-ghidra', ['pe'], 80), nativeCode: true };
    const pe = await detectBytes(buildPe(), 'tool.exe');
    const candidates = [{ handler: ghidra, format: pe.matches[0] as never }];
    expect(judgeReport(pe, candidates, { allowNative: false })).toEqual({ follow: false, reason: 'native' });
    expect(judgeReport(pe, candidates, { allowNative: true }).follow).toBe(true);
    const plain = await detectBytes(Buffer.from('function hello(name) {\n  return "hi " + name;\n}\n'), 'hello.js');
    const js = fakeHandler('fake-js', ['javascript'], 100);
    expect(judgeReport(plain, [{ handler: js, format: plain.matches[0] as never }], { allowNative: false })).toEqual({ follow: false, reason: 'readable' });
    // Readable with or without a handler for it: an app's entry script is not "unknown".
    expect(judgeReport(plain, [], { allowNative: false })).toEqual({ follow: false, reason: 'readable' });
    const data = await detectBytes(Buffer.from([0x13, 0x37, 0x00, 0x42, 0x99, 0x10, 0x20, 0x30]), 'blob.bin');
    expect(judgeReport(data, [], { allowNative: false })).toEqual({ follow: false, reason: 'unknown' });
  });

  it('opens readable source on the main chain, deepest first', () => {
    const node = (id: number, parent: number | null, depth: number, language: string | null, main = false): LayerNode => ({
      id,
      parent,
      path: `n${id}`,
      name: `n${id}`,
      sha256: null,
      size: 1,
      depth,
      status: 'ok',
      result: { sha256: 'x', handlerId: 'h' },
      primary: `p${id}`,
      language,
      warnings: [],
      timings: { detectMs: 0, runMs: 0 },
      children: [],
      ...(main ? { main } : {}),
    });
    // An APK (Java at the top) with a JavaScript bundle in its assets: the Java stays first.
    expect(chooseOpen([node(0, null, 0, 'java'), node(1, 0, 1, 'javascript')])).toEqual({ node: 0, file: 'p0' });
    // A zip listing with a jar inside: the jar's Java.
    expect(chooseOpen([node(0, null, 0, 'properties'), node(1, 0, 1, 'java')])).toEqual({ node: 1, file: 'p1' });
    // A packed program: the unpacked main file wins.
    expect(chooseOpen([node(0, null, 0, null), node(1, 0, 1, 'c', true), node(2, 1, 2, 'python', true)])).toEqual({ node: 2, file: 'p2' });
    // A zip whose main file is a minified script: the readable version, unless there is none.
    const zip: LayerNode = { ...node(0, null, 0, 'javascript'), primary: 'app.min.js', children: [1] };
    const script: LayerNode = { ...node(1, 0, 1, 'javascript'), path: 'app.min.js' };
    expect(chooseOpen([zip, script])).toEqual({ node: 1, file: 'p1' });
    expect(chooseOpen([zip, { ...script, status: 'failed', primary: null }])).toEqual({ node: 0, file: 'app.min.js' });
  });
});
