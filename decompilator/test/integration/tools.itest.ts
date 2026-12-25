import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import { currentPlatform } from '../../src/core/toolchain/manager.js';
import { buildZip } from '../helpers/zip.js';
import { sampleManifest } from '../helpers/axml.js';
import { tempDir, writeFile } from '../helpers/tmp.js';
import { FIXTURES, TOOLCHAIN, allText, exists, failureMarkers, ok, pipeline, readTexts, wasmModule } from './setup.js';

/**
 * Real tools on real fixtures (built by test/fixtures/build.sh in CI), through the
 * same dispatcher the extension uses, with every tool downloaded from its pin.
 */

let root: string;
let dispatcher: Dispatcher;

beforeAll(async () => {
  root = await tempDir('decompilator-it-');
  dispatcher = await pipeline(root);
  for (const f of ['fixture.jar', 'classes/demo/Main.class', 'dotnet/Fixture.dll']) {
    if (!(await exists(path.join(FIXTURES, ...f.split('/'))))) throw new Error(`Fixture ${f} is missing from ${FIXTURES}; run test/fixtures/build.sh first.`);
  }
});

const JAVA_NAMES = ['class Main', 'Box', 'Counter', 'shout', 'increment'];

function expectJava(text: string): void {
  for (const name of JAVA_NAMES) expect(text, name).toContain(name);
  expect(failureMarkers(text)).toEqual([]);
}

describe('Java', () => {
  it('JAR: Vineflower by default, opening the Main-Class', async () => {
    const entry = ok(await dispatcher.decompile(path.join(FIXTURES, 'fixture.jar')));
    expect(entry.handlerId).toBe('java-vineflower');
    expect(entry.record.primary).toBe('demo/Main.java');
    const main = await fs.readFile(path.join(entry.outputDir, 'demo', 'Main.java'), 'utf8');
    expectJava(main);
    // The lambda comes back as a lambda, and the generic bound survives.
    expect(main).toMatch(/->/);
    expect(main).toMatch(/Box<T extends Comparable<T>>/);
  });

  it('JAR: CFR', async () => {
    const entry = ok(await dispatcher.decompile(path.join(FIXTURES, 'fixture.jar'), { handlerId: 'java-cfr' }));
    const text = allText(await readTexts(entry.outputDir, /\.java$/));
    expectJava(text);
    expect(text).toMatch(/->/);
  });

  it('JAR: JADX', async () => {
    const entry = ok(await dispatcher.decompile(path.join(FIXTURES, 'fixture.jar'), { handlerId: 'android-jadx' }));
    const text = allText(await readTexts(entry.outputDir, /\.java$/));
    expectJava(text);
  });

  it('a class file in its package folder brings its nested classes', async () => {
    const entry = ok(await dispatcher.decompile(path.join(FIXTURES, 'classes', 'demo', 'Main.class')));
    expect(entry.handlerId).toBe('java-vineflower');
    const files = await readTexts(entry.outputDir, /\.java$/);
    const text = allText(files);
    expectJava(text);
    // Box and Counter are inside Main.java, not missing.
    expect(entry.record.primary).toMatch(/Main\.java$/);
    expect(files.get(entry.record.primary ?? '')).toMatch(/class Counter/);
  });
});

describe('Android', () => {
  const dex = path.join(FIXTURES, 'dex', 'classes.dex');

  it('DEX and APK with JADX: sources, and the decoded manifest for the APK', async (t) => {
    if (!(await exists(dex))) {
      console.warn(`SKIPPED on ${currentPlatform()}: no DEX fixture (this runner has no Android SDK).`);
      t.skip();
      return;
    }
    const dexEntry = ok(await dispatcher.decompile(dex));
    expect(dexEntry.handlerId).toBe('android-jadx');
    expectJava(allText(await readTexts(dexEntry.outputDir, /\.java$/)));

    const apk = await writeFile(
      root,
      'fixture.apk',
      buildZip([
        { name: 'AndroidManifest.xml', data: sampleManifest() },
        { name: 'classes.dex', data: await fs.readFile(dex) },
      ]),
    );
    const apkEntry = ok(await dispatcher.decompile(apk));
    expect(apkEntry.handlerId).toBe('android-jadx');
    expect(apkEntry.record.primary).toBe('resources/AndroidManifest.xml');
    const manifest = await fs.readFile(path.join(apkEntry.outputDir, 'resources', 'AndroidManifest.xml'), 'utf8');
    expect(manifest).toMatch(/<manifest[\s\S]*package=/);
    expectJava(allText(await readTexts(path.join(apkEntry.outputDir, 'sources'), /\.java$/)));
  });
});

describe('.NET', () => {
  it('assembly: a C# project with records, async and LINQ', async () => {
    const entry = ok(await dispatcher.decompile(path.join(FIXTURES, 'dotnet', 'Fixture.dll')));
    expect(entry.handlerId).toBe('dotnet-ilspy');
    const files = await readTexts(entry.outputDir, /\.(cs|csproj)$/);
    expect([...files.keys()].some((f) => f.endsWith('.csproj'))).toBe(true);
    const text = allText(files);
    for (const name of ['record Point', 'class Geometry', 'FarFromOrigin', 'SumLaterAsync', 'async', 'await']) expect(text, name).toContain(name);
    // ILSpy turns the LINQ calls back into a query expression (or leaves the method calls).
    expect(text).toMatch(/\bwhere\s+p\.Length > min\b|\.Where\(/);
    expect(failureMarkers(text)).toEqual([]);
    expect(files.get(entry.record.primary ?? '')).toMatch(/Main\s*\(/);
  });

  it('single-file bundle: detected, unpacked, and the app decompiled', async () => {
    const single = path.join(FIXTURES, 'single', process.platform === 'win32' ? 'Fixture.exe' : 'Fixture');
    const info = await dispatcher.identify(single);
    expect(info.report.matches[0]?.id).toBe('dotnet-bundle');
    expect(info.report.matches[0]?.details['appName']).toBe('Fixture');
    const entry = ok(await dispatcher.decompile(single));
    expect(entry.handlerId).toBe('dotnet-ilspy');
    expect(await exists(path.join(entry.outputDir, 'files', 'Fixture.dll'))).toBe(true);
    const text = allText(await readTexts(path.join(entry.outputDir, 'Fixture'), /\.cs$/));
    expect(text).toContain('SumLaterAsync');
    expect(entry.record.primary).toMatch(/^Fixture\/.*\.cs$/);
  });
});

describe('WebAssembly', () => {
  it('wasm-decompile pseudo-code and wasm2wat text', async (t) => {
    if (currentPlatform() === 'darwin-x64') {
      console.warn('SKIPPED on darwin-x64: WABT publishes no build for it.');
      t.skip();
      return;
    }
    const file = await writeFile(root, 'math.wasm', wasmModule());
    const entry = ok(await dispatcher.decompile(file));
    expect(entry.handlerId).toBe('wasm-wabt');
    expect(entry.record.primary).toBe('math.dcmp');
    const dcmp = await fs.readFile(path.join(entry.outputDir, 'math.dcmp'), 'utf8');
    expect(dcmp).toMatch(/export function add\(/);
    expect(dcmp).toMatch(/export function fib\(/);
    const wat = await fs.readFile(path.join(entry.outputDir, 'math.wat'), 'utf8');
    expect(wat).toMatch(/\(export "fib"/);
    expect(wat).toContain('i32.add');
  });
});

describe('the toolchain after the runs', () => {
  it('holds only verified, marked installs', async () => {
    const ids = (await fs.readdir(TOOLCHAIN)).filter((n) => !n.startsWith('.'));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      for (const version of await fs.readdir(path.join(TOOLCHAIN, id))) {
        const marker = JSON.parse(await fs.readFile(path.join(TOOLCHAIN, id, version, '.decompilator-tool.json'), 'utf8')) as { sha256: string };
        expect(marker.sha256, `${id} ${version}`).toMatch(/^[0-9a-f]{64}$/);
      }
    }
    console.log(`Downloaded tools on ${currentPlatform()}: ${ids.join(', ')}`);
  });
});
