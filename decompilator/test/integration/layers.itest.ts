import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { detectFile } from '../../src/core/detect/index.js';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import type { LayerNode } from '../../src/core/layers.js';
import type { LayeredOutcome } from '../../src/core/pipeline.js';
import { buildZip } from '../helpers/zip.js';
import { tempDir, writeFile } from '../helpers/tmp.js';
import { FIXTURES, allText, exists, failureMarkers, logger, pipeline, readTexts } from './setup.js';

/**
 * Unpacking in layers with real tools, through the same pipeline the extension runs:
 * installers, packers and archives inside archives, down to the code. Fixtures are
 * built by test/fixtures/layers/build.sh in .github/workflows/decompilator-layers.yml; every tool
 * is downloaded from its pin.
 */

const LAYERS = path.join(FIXTURES, 'layers');
const os = process.platform;

let root: string;
let dispatcher: Dispatcher;

beforeAll(async () => {
  root = await tempDir('decompilator-layers-it-');
  // No Ghidra in these tests (a setting that points nowhere is never replaced by a
  // download): native programs found in the layers stop at "not set up", and an
  // installer innoextract cannot read is not decompiled as native code instead.
  // Ghidra itself is tested in native.itest.ts.
  dispatcher = await pipeline(root, { ghidraPath: path.join(root, 'no-ghidra') });
  for (const f of ['fixture.jar', 'layers/setup-nsis.exe', 'layers/setup-electron.exe', 'layers/nested.tar.gz', 'layers/hello-upx']) {
    if (!(await exists(path.join(FIXTURES, ...f.split('/'))))) throw new Error(`Fixture ${f} is missing from ${FIXTURES}; run test/fixtures/layers/build.sh first.`);
  }
});

type Ok = Extract<LayeredOutcome, { status: 'ok' }>;

function okLayers(r: LayeredOutcome): Ok {
  if (r.status !== 'ok') {
    const attempts = r.attempts.map((a) => `${a.handlerId}: ${a.outcome}${a.reason ? ` (${a.reason})` : ''}`).join('\n  ');
    throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}\n  ${attempts}`);
  }
  for (const n of r.layers.nodes) {
    logger.info(`layer ${n.depth} ${n.path}: ${n.status}${n.handler ? ` (${n.handler.id})` : ''}${n.reason ? ` - ${n.reason}` : ''}`);
  }
  for (const s of r.layers.skipped) logger.info(`left alone: ${s.count} × ${s.label}`);
  return r;
}

function nodeBy(r: Ok, pred: (n: LayerNode) => boolean, what: string): LayerNode {
  const n = r.layers.nodes.find(pred);
  if (!n) throw new Error(`no layer for ${what}; layers: ${r.layers.nodes.map((x) => `${x.path} [${x.status} ${x.handler?.id ?? '-'}]`).join(', ')}`);
  return n;
}

function outputOf(r: Ok, n: LayerNode): string {
  const entry = r.entries.get(n.id);
  if (!entry) throw new Error(`layer ${n.path} has no output`);
  return entry.outputDir;
}

/** The C# that ILSpy wrote for test/fixtures/dotnet, found in any layer. */
async function expectFixtureCSharp(r: Ok): Promise<LayerNode> {
  const dll = nodeBy(r, (n) => n.handler?.id === 'dotnet-ilspy', 'Fixture.dll');
  expect(['ok', 'cached']).toContain(dll.status);
  const text = allText(await readTexts(outputOf(r, dll), /\.cs$/));
  for (const name of ['record Point', 'class Geometry', 'FarFromOrigin', 'SumLaterAsync']) expect(text, name).toContain(name);
  expect(failureMarkers(text)).toEqual([]);
  return dll;
}

async function skipUnless(t: { skip: () => void }, file: string, why: string): Promise<boolean> {
  if (await exists(file)) return false;
  console.warn(`SKIPPED on ${os}: no ${path.basename(file)} fixture (${why}).`);
  t.skip();
  return true;
}

describe('archives inside archives', () => {
  it('a zip holding a JAR: "Decompile" stops at the zip, "Decompile Deeply" reaches the Java', async () => {
    const zip = await writeFile(
      root,
      'bundle.zip',
      buildZip([
        { name: 'lib/fixture.jar', data: await fs.readFile(path.join(FIXTURES, 'fixture.jar')) },
        { name: 'readme.txt', data: 'A zip with a JAR inside.\n' },
      ]),
    );

    const follow = okLayers(await dispatcher.decompileLayers(zip, { mode: 'follow' }));
    expect(follow.layers.nodes.map((n) => n.handler?.id)).toEqual(['zip-extract']);
    expect(follow.layers.nodes[0]?.deeper).toBe(true);

    const deep = okLayers(await dispatcher.decompileLayers(zip, { mode: 'deep' }));
    expect(deep.fromCache).toBe(false);
    const jar = nodeBy(deep, (n) => n.path === 'lib/fixture.jar', 'lib/fixture.jar');
    expect(jar.handler?.id).toBe('java-vineflower');
    expect(jar.depth).toBe(1);
    expect(deep.open?.file).toBe('demo/Main.java');
    expect(deep.open?.entry.handlerId).toBe('java-vineflower');
    const main = await fs.readFile(path.join(outputOf(deep, jar), 'demo', 'Main.java'), 'utf8');
    expect(main).toContain('class Main');
    expect(deep.layers.skipped.map((s) => s.examples).flat()).toContain('readme.txt');

    // The second time the saved tree comes back without running anything.
    const again = okLayers(await dispatcher.decompileLayers(zip, { mode: 'deep' }));
    expect(again.fromCache).toBe(true);
    expect(again.layers.nodes.length).toBe(deep.layers.nodes.length);
  });

  it('a tar.gz holding a 7z holding a JAR, with 7-Zip downloaded from its pin', async () => {
    const r = okLayers(await dispatcher.decompileLayers(path.join(LAYERS, 'nested.tar.gz'), { mode: 'deep' }));
    expect(r.layers.nodes[0]?.handler?.id).toBe('sevenzip');
    const tar = nodeBy(r, (n) => n.depth === 1, 'the tar inside the gzip');
    expect(tar.handler?.id).toBe('sevenzip');
    expect(tar.main).toBe(true);
    const sevenZ = nodeBy(r, (n) => n.path === 'nested.7z', 'nested.7z');
    expect(sevenZ.handler?.id).toBe('sevenzip');
    const jar = nodeBy(r, (n) => n.path === 'lib/fixture.jar', 'lib/fixture.jar');
    expect(['ok', 'cached']).toContain(jar.status);
    expect(jar.depth).toBe(3);
    expect(r.open?.file).toBe('demo/Main.java');
  });
});

describe('installers', () => {
  it('NSIS: 7-Zip unpacks it and ILSpy decompiles the .NET program inside', async () => {
    const r = okLayers(await dispatcher.decompileLayers(path.join(LAYERS, 'setup-nsis.exe'), { mode: 'deep' }));
    expect(r.layers.nodes[0]?.format?.id).toBe('nsis-installer');
    expect(r.layers.nodes[0]?.handler?.id).toBe('sevenzip');
    const dll = await expectFixtureCSharp(r);
    expect(dll.path).toMatch(/(^|\/)Fixture\.dll$/);
    // The other installed file is there too, left alone as text.
    const installed = path.join(outputOf(r, r.layers.nodes[0] as LayerNode), ...path.posix.dirname(dll.path).split('/'), 'readme.txt');
    expect(await fs.readFile(installed, 'utf8')).toContain('layer fixture');
    expect(r.layers.nodes[0]?.warnings ?? []).toEqual([]);
  });

  it('Electron installer: "Decompile" follows the app inside to its code', async () => {
    const r = okLayers(await dispatcher.decompileLayers(path.join(LAYERS, 'setup-electron.exe'), { mode: 'follow' }));
    expect(r.layers.nodes.map((n) => [n.path, n.handler?.id, n.main ?? false])).toEqual([
      ['setup-electron.exe', 'sevenzip', false],
      ['$PLUGINSDIR/app-64.7z', 'sevenzip', true],
      ['resources/app.asar', 'asar-extract', true],
    ]);
    expect(r.open?.file).toBe('dist/main.js');
    const main = await fs.readFile(path.join(r.open?.entry.outputDir ?? '', 'dist', 'main.js'), 'utf8');
    expect(main).toContain('BrowserWindow');
  });

  it('Inno Setup: innounp (Windows) or innoextract (Linux) unpacks it and ILSpy decompiles the program', async (t) => {
    const file = path.join(LAYERS, 'setup-inno.exe');
    if (await skipUnless(t, file, 'Inno Setup could not be installed on the Windows fixture runner')) return;
    const r = await dispatcher.decompileLayers(file, { mode: 'deep' });
    if (os === 'darwin') {
      // innoextract publishes no macOS build: the user is told how to get it.
      expect(r.status).toBe('failed');
      if (r.status === 'failed') expect(r.attempts.find((a) => a.handlerId === 'innoextract')?.reason).toMatch(/brew install innoextract/);
      return;
    }
    const ok = okLayers(r);
    expect(ok.layers.nodes[0]?.handler?.id).toBe(os === 'win32' ? 'innounp' : 'innoextract');
    const dll = await expectFixtureCSharp(ok);
    expect(dll.path).toMatch(/(^|\/)Fixture\.dll$/);
  });

  it('Inno Setup newer than innoextract 1.9 reads: innounp unpacks it on Windows, a plain message elsewhere', async (t) => {
    const file = path.join(LAYERS, 'setup-inno-new.exe');
    if (await skipUnless(t, file, "the Windows fixture runner's own Inno Setup could not build it")) return;
    const r = await dispatcher.decompileLayers(file, { mode: 'deep' });
    if (os === 'win32') {
      const ok = okLayers(r);
      expect(ok.layers.nodes[0]?.handler?.id).toBe('innounp');
      expect(ok.entry.record.primary).toBe('install_script.iss');
      expect((await expectFixtureCSharp(ok)).path).toMatch(/(^|\/)Fixture\.dll$/);
      return;
    }
    expect(r.status).toBe('failed');
    if (r.status !== 'failed') return;
    const attempt = r.attempts.find((a) => a.handlerId === 'innoextract');
    logger.info(`innoextract on a newer installer: ${attempt?.outcome}: ${attempt?.reason ?? ''}`);
    if (os === 'darwin') expect(attempt?.reason).toMatch(/brew install innoextract/);
    else expect(attempt?.reason).toMatch(/reads installers made with Inno Setup up to 6\.1.*decompilator\.innoextract\.path/s);
  });

  it('Inno Setup: an installer that names a file outside the output folder is refused', async (t) => {
    const file = path.join(LAYERS, 'setup-inno-escape.exe');
    if (os !== 'win32') return t.skip(); // innounp runs only on Windows
    if (await skipUnless(t, file, "the Windows fixture runner's own Inno Setup could not build it")) return;
    const r = await dispatcher.decompileLayers(file, { mode: 'deep' });
    expect(r.attempts.find((a) => a.handlerId === 'innounp')?.reason).toMatch(/outside the output folder .*escaped\.txt/);
    const written = (await fs.readdir(root, { recursive: true })).map(String);
    expect(written.filter((f) => f.endsWith('escaped.txt'))).toEqual([]);
  });

  it('MSI: lessmsi with real names on Windows, 7-Zip elsewhere, then ILSpy', async (t) => {
    const file = path.join(LAYERS, 'fixture.msi');
    if (await skipUnless(t, file, 'WiX could not be installed on the Windows fixture runner')) return;
    const r = okLayers(await dispatcher.decompileLayers(file, { mode: 'deep' }));
    expect(r.layers.nodes[0]?.format?.id).toBe('msi');
    expect(r.layers.nodes[0]?.handler?.id).toBe(os === 'win32' ? 'lessmsi' : 'sevenzip');
    const dll = await expectFixtureCSharp(r);
    // lessmsi restores the real file name; 7-Zip leaves the MSI's internal one.
    if (os === 'win32') expect(dll.path).toMatch(/(^|\/)Fixture\.dll$/);
  });
});

describe('packers', () => {
  it('UPX: unpacked with "upx -d", then seen as the plain program it is', async () => {
    const packed = path.join(LAYERS, 'hello-upx');
    expect((await detectFile(packed)).matches[0]?.id).toBe('upx-packed');
    const r = await dispatcher.decompileLayers(packed, { mode: 'follow' });
    if (os === 'darwin') {
      // UPX publishes no macOS build: the user is told how to get it.
      expect(r.status).toBe('failed');
      if (r.status === 'failed') expect(r.attempts.find((a) => a.handlerId === 'upx-unpack')?.reason).toMatch(/brew install upx/);
      return;
    }
    const ok = okLayers(r);
    expect(ok.layers.nodes[0]?.handler?.id).toBe('upx-unpack');
    const program = nodeBy(ok, (n) => n.depth === 1, 'the unpacked program');
    expect(program.main).toBe(true);
    expect(program.format?.id).toBe('elf');
    // Ghidra is switched off in this file: the unpacked program is offered to it and the user is told.
    expect(program.status).toBe('unavailable');
    const unpacked = path.join(outputOf(ok, ok.layers.nodes[0] as LayerNode), ...program.path.split('/'));
    const report = await detectFile(unpacked);
    expect(report.matches.map((m) => m.id)).not.toContain('upx-packed');
    const [packedSize, unpackedSize, originalSize] = await Promise.all([packed, unpacked, path.join(LAYERS, 'hello-static')].map(async (f) => (await fs.stat(f)).size));
    expect(unpackedSize).toBeGreaterThan(packedSize ?? 0);
    expect(unpackedSize).toBe(originalSize);
  });
});
