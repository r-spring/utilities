import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import type { CacheEntry } from '../src/core/cache.js';
import { harness } from './helpers/handlers.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import { dartSnapshot, elfWithSymbols } from './helpers/mobile.js';

function ok(r: DecompileOutcome): CacheEntry {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}`);
  return r.entry;
}

const HASH = '0123456789abcdef0123456789abcdef';
const FEATURES = 'product no-code_comments no-dwarf_stack_traces_mode arm64 android compressed-pointers';

/** libapp.so: the VM snapshot, then the isolate snapshot with the app's names and strings. */
function libapp(objects: string, opts: { loaderOnly?: boolean; noSymbols?: boolean } = {}): Uint8Array {
  const vm = dartSnapshot(HASH, FEATURES);
  const isolate = Buffer.concat([Buffer.from(dartSnapshot(HASH, FEATURES)), Buffer.from(objects, 'latin1')]);
  const symbols = [
    { name: '_kDartVmSnapshotData', offset: 0, size: vm.length },
    { name: '_kDartIsolateSnapshotData', offset: vm.length, size: isolate.length },
  ];
  return elfWithSymbols(Buffer.concat([Buffer.from(vm), isolate]), opts.noSymbols ? [] : symbols, { loaderOnly: opts.loaderOnly ?? false });
}

describe('Flutter app code', () => {
  it('reports the snapshot, the Dart version from libflutter.so, the libraries and strings', async () => {
    const root = await tempDir();
    const dir = path.join(root, 'lib', 'arm64-v8a');
    await fs.mkdir(dir, { recursive: true });
    const objects = [
      'package:space_game/main.dart',
      'package:space_game/screens/hangar.dart',
      'package:flutter/src/widgets/framework.dart',
      'package:provider/provider.dart',
      'dart:core',
      'Tap to launch the rocket',
      'HangarScreen',
    ].join('\u0000\u0001');
    const file = await writeFile(dir, 'libapp.so', libapp(`\u0000${objects}\u0000`));
    await writeFile(dir, 'libflutter.so', `\u0000engine\u00001b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e\u0000x\u00003.7.2 (stable) (Tue Mar 11 04:27:50 2025 -0700) on "android_arm64"\u0000`);

    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('mobile-flutter');
    expect(await listFiles(entry.outputDir)).toEqual(['index.md', 'libraries.txt', 'strings.txt']);
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toContain('a Dart AOT snapshot for arm64 (android)');
    expect(index).toContain('- Dart: 3.7.2 (stable, Tue Mar 11 04:27:50 2025 -0700), from libflutter.so');
    expect(index).toContain('- Flutter engine commit: 1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e');
    expect(index).toContain(`- Snapshot: full-aot, version hash ${HASH}`);
    expect(index).toContain('- Compressed pointers: yes');
    expect(index).toContain("- The app's own package: space_game");
    expect(index).toContain('- package:space_game/screens/hangar.dart');
    expect(index).toMatch(/provider \(1\)/);
    expect(index).toContain('blutter');
    const libraries = await fs.readFile(path.join(entry.outputDir, 'libraries.txt'), 'utf8');
    expect(libraries.trim().split('\n')).toEqual([
      'dart:core',
      'package:flutter/src/widgets/framework.dart',
      'package:provider/provider.dart',
      'package:space_game/main.dart',
      'package:space_game/screens/hangar.dart',
    ]);
    const strings = await fs.readFile(path.join(entry.outputDir, 'strings.txt'), 'utf8');
    expect(strings).toContain('Tap to launch the rocket\n');
    expect(strings).toContain('HangarScreen\n');
    expect(entry.record.warnings).toEqual([]);
  });

  it('says what it cannot know without the engine, and when names look obfuscated', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'libapp.so', libapp('\u0000xq7 kz9 Lb2a\u0000'));
    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toContain('- Dart: unknown (the Flutter engine is not next to this file)');
    expect(entry.record.warnings.join(' ')).toMatch(/--obfuscate/);
  });

  it('finds the snapshot symbols through PT_DYNAMIC when libapp.so has no section headers', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'libapp.so', libapp('\u0000package:space_game/main.dart\u0000HangarScreen\u0000', { loaderOnly: true }));
    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('mobile-flutter');
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toContain(`- Snapshot: full-aot, version hash ${HASH}`);
    expect(index).toContain("- The app's own package: space_game");
  });

  it('recognises libapp.so by its snapshot header when no symbol can be read', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'libapp.so', libapp('\u0000package:space_game/main.dart\u0000HangarScreen\u0000', { noSymbols: true }));
    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('mobile-flutter');
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toContain(`- Snapshot: full-aot, version hash ${HASH}`);
    const strings = await fs.readFile(path.join(entry.outputDir, 'strings.txt'), 'utf8');
    expect(strings).toContain('HangarScreen\n');
  });
});
