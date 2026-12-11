import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import type { LayeredOutcome } from '../../src/core/pipeline.js';
import { tempDir } from '../helpers/tmp.js';
import { allText, pipeline, readTexts } from './setup.js';
import { openFileSource } from '../../src/core/detect/source.js';
import { dynamicSymbolTable, findElfSymbols, readElfImage } from '../../src/core/mobile/elfSymbols.js';
import { DART_SNAPSHOT_SYMBOLS } from '../../src/core/mobile/flutter.js';

/** How the real libapp.so is laid out: sections, segments and where its symbols are found. */
async function describeElf(file: string): Promise<string> {
  const src = await openFileSource(file);
  try {
    const img = await readElfImage(src);
    if (!img) return 'not an ELF image';
    const syms = await findElfSymbols(src, img, new Set(DART_SNAPSHOT_SYMBOLS));
    const dyn = await dynamicSymbolTable(src, img);
    return [
      `sections (${img.sections.length}): ${img.sections.map((x) => `${x.name || '-'}:${x.type}`).join(' ')}`,
      `segments: ${img.segments.map((x) => x.type.toString(16)).join(' ')}`,
      `PT_DYNAMIC symbol table: ${dyn ? `${dyn.count} symbols` : 'none'}`,
      `snapshot symbols found: ${[...syms.keys()].join(' ') || 'none'}`,
    ].join('\n');
  } finally {
    await src.close();
  }
}

/**
 * Real apps built in CI (test/fixtures/mobile/flutter.sh and dotnet-android.sh), opened
 * as a user would open the APK: "Decompile" follows the app's own code to the next layer.
 */

const DIR = process.env['DECOMPILATOR_IT_APPS'] ?? path.join(process.cwd(), 'build', 'apps');

let dispatcher: Dispatcher;

beforeAll(async () => {
  dispatcher = await pipeline(await tempDir('decompilator-apps-'));
});

function done(r: LayeredOutcome): Extract<LayeredOutcome, { status: 'ok' }> {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}\n  ${r.attempts.map((a) => `${a.handlerId}: ${a.outcome} ${a.reason ?? ''}`).join('\n  ')}`);
  return r;
}

describe('apps built here', () => {
  it('Flutter: the APK hands libapp.so to the Flutter reader, which names the Dart version, libraries and strings', async () => {
    const version = JSON.parse(await fs.readFile(path.join(DIR, 'flutter-version.json'), 'utf8')) as { dartSdkVersion: string; engineRevision?: string };
    const r = done(await dispatcher.decompileLayers(path.join(DIR, 'flutter.apk'), { mode: 'follow' }));
    expect(r.layers.nodes[0]?.handler?.id).toBe('mobile-app');
    const app = r.layers.nodes.find((n) => n.path === 'lib/arm64-v8a/libapp.so');
    console.log(`libapp.so layout:\n${await describeElf(path.join(r.entry.outputDir, 'lib', 'arm64-v8a', 'libapp.so'))}`);
    expect(app?.status, JSON.stringify(app)).toBe('ok');
    expect(app?.handler?.id).toBe('mobile-flutter');
    const entry = app ? r.entries.get(app.id) : undefined;
    if (!entry) throw new Error('no result for libapp.so');
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    console.log(index);
    // "3.10.4 (build 3.10.4)" or "3.10.4": the engine states the plain version.
    expect(index).toContain(`- Dart: ${version.dartSdkVersion.split(' ')[0]} (stable`);
    // The engine's own commit id is reported as found; logged here next to what the SDK says.
    console.log(`SDK engine revision: ${version.engineRevision ?? "?"}`);
    expect(index).toMatch(/- Snapshot: full-aot, version hash [0-9a-f]{32}/);
    expect(index).toContain('arm64 android');
    expect(index).toContain("- The app's own package: decompilator_fixture");
    expect(index).toContain('- package:decompilator_fixture/screens/hangar.dart');
    const strings = await fs.readFile(path.join(entry.outputDir, 'strings.txt'), 'utf8');
    expect(strings).toContain('Tap to launch the rocket');
    expect(strings).toContain('HangarScreen');
  });

  it('.NET for Android: the assembly store is unpacked and the app\'s assembly goes to ILSpy', async () => {
    const r = done(await dispatcher.decompileLayers(path.join(DIR, 'dotnet.apk'), { mode: 'follow' }));
    const top = r.layers.nodes[0];
    expect(top?.handler?.id).toBe('mobile-app');
    const index = await fs.readFile(path.join(r.entry.outputDir, 'index.md'), 'utf8');
    console.log(index);
    const dll = r.layers.nodes.find((n) => /(^|\/)DecompilatorFixture\.dll$/.test(n.path));
    expect(dll?.status, JSON.stringify(r.layers.nodes.map((n) => [n.path, n.status, n.handler?.id]))).toBe('ok');
    expect(dll?.handler?.id).toBe('dotnet-ilspy');
    const entry = dll ? r.entries.get(dll.id) : undefined;
    if (!entry) throw new Error('no ILSpy result for DecompilatorFixture.dll');
    const code = allText(await readTexts(entry.outputDir, /\.cs$/));
    expect(code).toMatch(/class MainActivity\b/);
    expect(code).toContain('built for Decompilator');
  });
});
