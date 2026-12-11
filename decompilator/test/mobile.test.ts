import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { lz4DecompressBlock, Lz4Error } from '../src/core/mobile/lz4.js';
import {
  decodeAssembly,
  discreteAssemblyName,
  elfPayloadRange,
  parseAssemblyStore,
  parseStoreManifest,
  storeEntryFileName,
} from '../src/core/mobile/xamarin.js';
import { unpackDotnet } from '../src/core/mobile/assemblies.js';
import { isBinaryPlist, parseBinaryPlist, plistToXml, plistTopLevel, PlistError } from '../src/core/mobile/plist.js';
import { describeEncryption, machoEncryption } from '../src/core/mobile/fairplay.js';
import { rankAssemblies, scanFrameworks } from '../src/core/mobile/frameworks.js';
import { il2cppMetadataInfo, unityVersionFromBinary, unityVersionFromHeader } from '../src/core/mobile/unity.js';
import { dartPackages, dartSnapshotLayout, dartVersionFromEngine, findDartSnapshots, printableStrings, readDartSnapshotHeader } from '../src/core/mobile/flutter.js';
import { bufferSource } from '../src/core/detect/source.js';
import { detectBytes } from '../src/core/detect/index.js';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import type { CacheEntry } from '../src/core/cache.js';
import { harness } from './helpers/handlers.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import { buildZip } from './helpers/zip.js';
import { buildElf, buildMachO64 } from './helpers/binaries.js';
import { sampleManifest } from './helpers/axml.js';
import {
  bplist,
  dartSnapshot,
  elfWithSymbols,
  fakeAssembly,
  fatOf,
  il2cppMetadata,
  lz4Literals,
  storeManifest,
  storeV1,
  storeV2,
  unitySerialized,
  xalz,
} from './helpers/mobile.js';

const text = (b: Uint8Array): string => Buffer.from(b).toString('latin1');

function ok(r: DecompileOutcome): CacheEntry {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}`);
  return r.entry;
}

function defaults(root: string) {
  return harness(root, createDefaultHandlers());
}

const HERMES_96 = Uint8Array.from([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 96, 0, 0, 0, ...new Array<number>(116).fill(0)]);

describe('LZ4 blocks', () => {
  it('decodes literals and an overlapping match', () => {
    // "abc", then a 9-byte match 3 back (overlapping), then the literal "x".
    const block = Uint8Array.from([0x35, 0x61, 0x62, 0x63, 0x03, 0x00, 0x10, 0x78]);
    expect(text(lz4DecompressBlock(block, 13))).toBe('abcabcabcabcx');
  });

  it('decodes long literal runs with length bytes', () => {
    const data = Buffer.alloc(1000, 7);
    expect(Buffer.from(lz4DecompressBlock(lz4Literals(data), 1000)).equals(data)).toBe(true);
  });

  it('refuses a match before the start, and a wrong size', () => {
    expect(() => lz4DecompressBlock(Uint8Array.from([0x10, 0x61, 0x05, 0x00]), 10)).toThrow(Lz4Error);
    expect(() => lz4DecompressBlock(lz4Literals(Buffer.from('hello')), 6)).toThrow(/5 bytes, not the 6/);
    expect(() => lz4DecompressBlock(Uint8Array.from([0xf0]), 20)).toThrow(/literal length/);
  });
});

describe('.NET for Android assemblies', () => {
  it('XALZ: LZ4-compressed assemblies decode to the original', () => {
    const dll = fakeAssembly('App');
    const dec = decodeAssembly(xalz(dll, 3));
    expect(dec.compression).toBe('lz4');
    expect(Buffer.from(dec.data).equals(Buffer.from(dll))).toBe(true);
    expect(decodeAssembly(dll).compression).toBe('none');
  });

  const zstd = (zlib as unknown as { zstdCompressSync?: (b: Uint8Array) => Buffer }).zstdCompressSync;
  it.runIf(typeof zstd === 'function')('XAZS: Zstandard-compressed assemblies decode to the original', () => {
    const dll = fakeAssembly('Zstd', 4000);
    const comp = (zstd as (b: Uint8Array) => Buffer)(dll);
    const file = Buffer.concat([Buffer.from('XAZS', 'latin1'), Buffer.from([0, 0, 0, 0]), Buffer.alloc(4), comp]);
    file.writeUInt32LE(dll.length, 8);
    const dec = decodeAssembly(file);
    expect(dec.compression).toBe('zstd');
    expect(Buffer.from(dec.data).equals(Buffer.from(dll))).toBe(true);
  });

  it('store format 1 is named by assemblies.manifest', async () => {
    const store = storeV1([fakeAssembly('A'), xalz(fakeAssembly('B'))]);
    const names = parseStoreManifest(storeManifest(['MyApp', 'Mono.Android']));
    const s = await parseAssemblyStore(store, names);
    expect(s.format).toBe(1);
    expect(s.entries.map((e) => storeEntryFileName(e, 'x'))).toEqual(['MyApp.dll', 'Mono.Android.dll']);
    expect(decodeAssembly(s.entries[1]?.data ?? new Uint8Array()).compression).toBe('lz4');
  });

  it.each([
    [2, 8],
    [2, 12],
    [3, 9],
    [3, 13],
  ] as const)('store format %i with %i-byte index entries', async (format, indexEntrySize) => {
    const store = storeV2(
      [
        { name: 'MyApp.dll', data: fakeAssembly('MyApp'), debug: Buffer.from('pdb!') },
        { name: 'Gone.dll', data: fakeAssembly('Gone'), ignore: true },
      ],
      { format, indexEntrySize, abi: 1 },
    );
    const s = await parseAssemblyStore(store);
    expect(s.format).toBe(format);
    expect(s.abi).toBe('arm64-v8a');
    expect(s.is64Bit).toBe(true);
    expect(s.entries.map((e) => e.name)).toEqual(['MyApp.dll', 'Gone.dll']);
    expect(text(s.entries[0]?.debug ?? new Uint8Array())).toBe('pdb!');
    expect(s.entries[1]?.ignored).toBe(indexEntrySize === 9 || indexEntrySize === 13);
  });

  it('a damaged store is refused with a reason', async () => {
    const store = storeV2([{ name: 'A.dll', data: fakeAssembly('A') }]);
    await expect(parseAssemblyStore(store.subarray(0, store.length - 100))).rejects.toThrow(/outside the file|past the end/);
    await expect(parseAssemblyStore(Buffer.from('not a store at all, really'))).rejects.toThrow(/XABA/);
  });

  it('stores wrapped in shared libraries: the "payload" section and the _assembly_store symbol', async () => {
    const store = storeV2([{ name: 'MyApp.dll', data: fakeAssembly('MyApp') }]);
    const bySection = buildElf({ type: 3, sections: [{ name: '.text', data: 'code' }, { name: 'payload', data: store }] });
    const bySymbol = elfWithSymbols(Buffer.concat([Buffer.alloc(64), Buffer.from(store)]), [{ name: '_assembly_store', offset: 64, size: 0 }], { sectionName: '.data' });
    for (const elf of [bySection, bySymbol]) {
      const range = await elfPayloadRange(elf);
      expect(range).toBeDefined();
      const s = await parseAssemblyStore(elf);
      expect(s.wrapped).toBe(true);
      expect(s.entries[0]?.name).toBe('MyApp.dll');
    }
  });

  it('names of assemblies wrapped one by one', () => {
    expect(discreteAssemblyName('lib_MyApp.dll.so')).toBe('MyApp.dll');
    expect(discreteAssemblyName('lib-fr_MyApp.resources.dll.so')).toBe('fr/MyApp.resources.dll');
    expect(discreteAssemblyName('libmonodroid.so')).toBeUndefined();
  });

  it('unpacks every layout to plain .dll files, first copy wins', async () => {
    const root = await tempDir();
    const store = elfWithSymbols(
      storeV2([
        { name: 'MyApp.dll', data: xalz(fakeAssembly('MyApp')), debug: Buffer.from('pdb') },
        { name: 'Mono.Android.dll', data: fakeAssembly('Mono.Android') },
      ]),
      [{ name: '_assembly_store', offset: 0, size: 0 }],
    );
    const inputs = [
      { name: 'lib/arm64-v8a/libassembly-store.so', data: store },
      { name: 'lib/arm64-v8a/lib_Extra.dll.so', data: buildElf({ type: 3, sections: [{ name: 'payload', data: xalz(fakeAssembly('Extra')) }] }) },
      { name: 'lib/arm64-v8a/lib-fr_Extra.resources.dll.so', data: buildElf({ type: 3, sections: [{ name: 'payload', data: fakeAssembly('Res') }] }) },
      { name: 'assemblies/MyApp.dll', data: fakeAssembly('Duplicate') },
    ];
    const files = [];
    for (const i of inputs) files.push({ name: i.name, path: await writeFile(root, i.name.replace(/\//g, '_'), i.data) });
    const out = path.join(root, 'out');
    const rep = await unpackDotnet(files, out);
    expect(rep.warnings).toEqual([]);
    expect(rep.assemblies.map((a) => [a.rel, a.compression])).toEqual([
      ['managed/MyApp.dll', 'lz4'],
      ['managed/Mono.Android.dll', 'none'],
      ['managed/Extra.dll', 'lz4'],
      ['managed/fr/Extra.resources.dll', 'none'],
    ]);
    expect(text(await fs.readFile(path.join(out, 'managed', 'MyApp.dll'))).slice(0, 7)).toBe('MZMyApp');
    expect(await fs.readFile(path.join(out, 'managed', 'MyApp.pdb'), 'latin1')).toBe('pdb');
    expect(rankAssemblies(rep.assemblies.map((a) => a.rel))).toEqual(['managed/Extra.dll', 'managed/MyApp.dll']);
  });
});

describe('binary property lists', () => {
  const sample = {
    CFBundleExecutable: 'MyApp',
    CFBundleIdentifier: 'com.example.app',
    Count: 70000,
    Negative: -5n,
    Ratio: { $real: 1.5 },
    Enabled: true,
    Off: false,
    Data: Buffer.from('hi there'),
    When: { $date: new Date('2024-01-02T03:04:05Z') },
    Name: 'Café <&>',
    List: ['a', 1, { Nested: 'yes' }, []],
    Long: 'x'.repeat(40),
    Ref: { $uid: 7 },
  };

  it('parses every object type and writes Apple XML', () => {
    const b = bplist(sample);
    expect(isBinaryPlist(b)).toBe(true);
    const xml = plistToXml(parseBinaryPlist(b));
    expect(xml).toContain('<key>CFBundleExecutable</key>\n\t<string>MyApp</string>');
    expect(xml).toContain('<integer>70000</integer>');
    expect(xml).toContain('<integer>-5</integer>');
    expect(xml).toContain('<real>1.5</real>');
    expect(xml).toContain('<true/>');
    expect(xml).toContain('<false/>');
    expect(xml).toContain(`<data>${Buffer.from('hi there').toString('base64')}</data>`);
    expect(xml).toContain('<date>2024-01-02T03:04:05Z</date>');
    expect(xml).toContain('<string>Café &lt;&amp;&gt;</string>');
    expect(xml).toContain('<key>Nested</key>');
    expect(xml).toContain('<array/>');
    expect(xml).toContain(`<string>${'x'.repeat(40)}</string>`);
    expect(xml).toContain('<key>CF$UID</key>');
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  });

  it('reads the top-level keys of binary and XML plists alike', () => {
    const fromBinary = plistTopLevel(bplist(sample));
    expect(fromBinary.get('CFBundleExecutable')).toBe('MyApp');
    expect(fromBinary.get('Enabled')).toBe('true');
    const xml = plistToXml(parseBinaryPlist(bplist(sample)));
    const fromXml = plistTopLevel(Buffer.from(xml));
    expect(fromXml.get('CFBundleIdentifier')).toBe('com.example.app');
    expect(fromXml.get('Name')).toBe('Café <&>');
    expect(fromXml.has('Nested')).toBe(false);
  });

  it('refuses cycles and damaged trailers', () => {
    // One array that contains itself.
    const cyc = Buffer.concat([Buffer.from('bplist00', 'latin1'), Buffer.from([0xa1, 0x00, 0x08]), Buffer.alloc(32)]);
    cyc[11 + 6] = 1;
    cyc[11 + 7] = 1;
    cyc.writeBigUInt64BE(1n, 11 + 8);
    cyc.writeBigUInt64BE(10n, 11 + 24);
    expect(() => parseBinaryPlist(cyc)).toThrow(/cycle/);
    const bad = Buffer.from(bplist(sample));
    bad.writeBigUInt64BE(BigInt(bad.length), bad.length - 8);
    expect(() => parseBinaryPlist(bad)).toThrow(PlistError);
  });
});

describe('App Store encryption (FairPlay)', () => {
  it('thin and universal binaries, slice by slice', async () => {
    const thin = await machoEncryption(bufferSource(buildMachO64({ encrypted: true })));
    expect(thin?.map((s) => [s.cpu, s.encrypted])).toEqual([['ARM64', true]]);
    const fat = fatOf([
      { cpu: 0x0100000c, data: buildMachO64({ encrypted: true }) },
      { cpu: 0x01000007, data: buildMachO64({ cpu: 0x01000007, encrypted: false }) },
    ]);
    const slices = await machoEncryption(bufferSource(fat));
    expect(slices?.map((s) => [s.cpu, s.encrypted, s.hasEncryptionInfo])).toEqual([
      ['ARM64', true, true],
      ['x86-64', false, true],
    ]);
    expect(describeEncryption(slices ?? [])).toMatch(/Partly encrypted: the ARM64 slice/);
    expect(describeEncryption(thin ?? [])).toMatch(/only be decrypted on an iPhone or iPad/);
    expect(describeEncryption((await machoEncryption(bufferSource(buildMachO64()))) ?? [])).toBe('Not encrypted.');
    const report = await detectBytes(fat, 'App');
    expect(report.warnings.join(' ')).toMatch(/ARM64 code is encrypted \(App Store FairPlay\)/);
  });
});

describe('Unity and Flutter headers', () => {
  it('Unity version from serialized files and bundles, IL2CPP metadata version', () => {
    expect(unityVersionFromHeader(unitySerialized('2021.3.5f1'))).toBe('2021.3.5f1');
    expect(unityVersionFromHeader(unitySerialized('2019.4.40f1', 17))).toBe('2019.4.40f1');
    expect(unityVersionFromHeader(Buffer.from('UnityFS\0\0\0\0\x085.x.x\x002022.3.10f1\0', 'latin1'))).toBe('2022.3.10f1');
    expect(unityVersionFromBinary(Buffer.from('junk\x006000.0.23f1_1c4764c07fb4\x00more', 'latin1'))).toBe('6000.0.23f1');
    expect(il2cppMetadataInfo(il2cppMetadata(29))).toEqual({ version: 29, plain: true });
    expect(il2cppMetadataInfo(Buffer.alloc(16, 0x41))).toEqual({ version: 0, plain: false });
  });

  it('Dart snapshot header, version, packages and strings', () => {
    const hash = '0123456789abcdef0123456789abcdef';
    const snap = dartSnapshot(hash, 'product no-code_comments arm64 android compressed-pointers');
    const h = readDartSnapshotHeader(snap);
    expect(h).toEqual({ length: 256, kind: 'full-aot', hash, features: 'product no-code_comments arm64 android compressed-pointers' });
    const blob = Buffer.concat([Buffer.alloc(100), Buffer.from(snap), Buffer.from('\0package:my_app/main.dart\0package:http/http.dart\0package:my_app/ui.dart\0', 'latin1')]);
    expect(findDartSnapshots(blob).map((s) => s.offset)).toEqual([100]);
    // Newer Dart SDKs carry one snapshot (no VM isolate) and number the kinds without kFullCore.
    expect(readDartSnapshotHeader(dartSnapshot(hash, 'product arm64 android', 2), 0, 'single')?.kind).toBe('full-aot');
    expect(readDartSnapshotHeader(dartSnapshot(hash, 'product arm64 android', 2))?.kind).toBe('full-jit');
    expect(dartSnapshotLayout(['_kDartSnapshotData', '_kDartSnapshotText'], 0)).toBe('single');
    expect(dartSnapshotLayout(['_kDartVmSnapshotData', '_kDartIsolateSnapshotData'], 0)).toBe('vm-and-isolate');
    expect(dartSnapshotLayout([], 1)).toBe('single');
    expect(dartSnapshotLayout([], 2)).toBe('vm-and-isolate');
    const strings = printableStrings(blob, 0, blob.length, 6);
    expect(dartPackages(strings)).toEqual(new Map([['my_app', 2], ['http', 1]]));
    const engine = Buffer.from('\x003.5.4 (stable) (Wed Oct 16 16:27:11 2024 +0000) on "android_arm64"\x00', 'latin1');
    expect(dartVersionFromEngine(engine)).toEqual({ version: '3.5.4', channel: 'stable', date: 'Wed Oct 16 16:27:11 2024 +0000', platform: 'android_arm64' });
  });
});

describe('framework detection', () => {
  const apk = (entries: { name: string; data?: Uint8Array | string }[]): Uint8Array =>
    buildZip([{ name: 'AndroidManifest.xml', data: sampleManifest() }, { name: 'classes.dex', data: 'dex\n035\0' }, ...entries.map((e) => ({ name: e.name, data: e.data ?? 'x' }))]);

  it('React Native with Hermes outranks the APK it is in', async () => {
    const r = await detectBytes(apk([{ name: 'assets/index.android.bundle', data: HERMES_96 }, { name: 'lib/arm64-v8a/libhermes.so' }, { name: 'lib/arm64-v8a/libreactnativejni.so' }]), 'app.apk');
    expect(r.matches[0]?.id).toBe('react-native-app');
    expect(r.matches[0]?.details['hermesVersion']).toBe(96);
    expect(r.matches[0]?.label).toBe('React Native Android app (Hermes bytecode version 96)');
    expect(r.matches[1]?.id).toBe('android-apk');
  });

  it('.NET for Android: every store layout', async () => {
    const v1 = await detectBytes(apk([{ name: 'assemblies/assemblies.blob', data: storeV1([fakeAssembly('A')]) }, { name: 'assemblies/assemblies.manifest', data: storeManifest(['A']) }, { name: 'lib/arm64-v8a/libmonodroid.so' }]), 'a.apk');
    expect(v1.matches[0]?.id).toBe('xamarin-app');
    expect(v1.matches[0]?.details['storeVersion']).toBe(1);
    const v9 = await detectBytes(apk([{ name: 'lib/arm64-v8a/libassemblies.arm64-v8a.blob.so' }, { name: 'lib/x86_64/libassemblies.x86_64.blob.so' }, { name: 'lib/arm64-v8a/libmonosgen-2.0.so' }]), 'a.apk');
    expect(v9.matches[0]?.id).toBe('xamarin-app');
    expect(v9.matches[0]?.details['layout']).toBe('elf-store');
    const old = await detectBytes(apk([{ name: 'assemblies/MyApp.dll', data: xalz(fakeAssembly('MyApp')) }, { name: 'assemblies/Mono.Android.dll' }]), 'a.apk');
    expect(old.matches[0]?.label).toBe('Xamarin.Android app (2 assemblies)');
    expect(old.matches[0]?.details['compressed']).toBe(true);
  });

  it('Unity IL2CPP and Mono, Flutter', async () => {
    const il2cpp = await detectBytes(
      apk([
        { name: 'lib/arm64-v8a/libunity.so' },
        { name: 'lib/arm64-v8a/libil2cpp.so' },
        { name: 'assets/bin/Data/Managed/Metadata/global-metadata.dat', data: il2cppMetadata(29) },
        { name: 'assets/bin/Data/globalgamemanagers', data: unitySerialized('2021.3.5f1') },
      ]),
      'game.apk',
    );
    expect(il2cpp.matches[0]?.id).toBe('unity-il2cpp-app');
    expect(il2cpp.matches[0]?.label).toBe('Unity game 2021.3.5f1 (IL2CPP, metadata version 29)');
    const mono = await detectBytes(apk([{ name: 'lib/armeabi-v7a/libunity.so' }, { name: 'assets/bin/Data/Managed/Assembly-CSharp.dll', data: fakeAssembly('Game') }]), 'game.apk');
    expect(mono.matches[0]?.id).toBe('unity-mono-app');
    const flutter = await detectBytes(apk([{ name: 'lib/arm64-v8a/libapp.so' }, { name: 'lib/arm64-v8a/libflutter.so' }, { name: 'assets/flutter_assets/AssetManifest.json' }]), 'f.apk');
    expect(flutter.matches[0]?.id).toBe('flutter-app');
  });

  it('IPAs: React Native, Flutter, Unity, .NET; a plain app stays an IPA', async () => {
    const ipa = (names: string[]): Uint8Array => buildZip(['Payload/App.app/Info.plist', 'Payload/App.app/App', ...names].map((name) => ({ name, data: 'x' })));
    expect((await detectBytes(ipa(['Payload/App.app/main.jsbundle']), 'a.ipa')).matches[0]?.id).toBe('react-native-app');
    expect((await detectBytes(ipa(['Payload/App.app/Frameworks/App.framework/App', 'Payload/App.app/Frameworks/Flutter.framework/Flutter']), 'a.ipa')).matches[0]?.id).toBe('flutter-app');
    expect((await detectBytes(ipa(['Payload/App.app/Frameworks/UnityFramework.framework/UnityFramework', 'Payload/App.app/Data/Managed/Metadata/global-metadata.dat']), 'a.ipa')).matches[0]?.id).toBe('unity-il2cpp-app');
    expect((await detectBytes(ipa(['Payload/App.app/MyApp.dll', 'Payload/App.app/Microsoft.iOS.dll']), 'a.ipa')).matches[0]?.id).toBe('xamarin-app');
    expect((await detectBytes(ipa([]), 'a.ipa')).matches[0]?.id).toBe('ipa');
  });

  it('App Bundles: modules and root/ are looked through', () => {
    const fw = scanFrameworks(['BundleConfig.pb', 'base/manifest/AndroidManifest.xml', 'base/root/assemblies/assemblies.blob', 'base/lib/arm64-v8a/libmonodroid.so'], 'aab');
    expect(fw?.dotnet?.entries).toEqual(['base/root/assemblies/assemblies.blob']);
  });

  it('single files: stores, packed assemblies, IL2CPP metadata, Dart snapshots, plists', async () => {
    expect((await detectBytes(xalz(fakeAssembly('A')), 'A.dll')).matches[0]?.id).toBe('xamarin-assembly');
    expect((await detectBytes(storeV2([{ name: 'A.dll', data: fakeAssembly('A') }]), 'assemblies.arm64_v8a.blob')).matches[0]?.id).toBe('xamarin-assembly-store');
    const wrapped = await detectBytes(buildElf({ type: 3, sections: [{ name: 'payload', data: storeV2([{ name: 'A.dll', data: fakeAssembly('A') }]) }] }), 'libassemblies.arm64-v8a.blob.so');
    expect(wrapped.matches[0]).toMatchObject({ id: 'xamarin-assembly-store', confidence: 0.995 });
    expect(wrapped.matches.find((m) => m.id === 'elf')?.confidence).toBe(0.9);
    expect((await detectBytes(il2cppMetadata(31), 'global-metadata.dat')).matches[0]?.label).toMatch(/Unity IL2CPP metadata \(version 31/);
    const enc = await detectBytes(Buffer.alloc(64, 0x33), 'global-metadata.dat');
    expect(enc.warnings.join(' ')).toMatch(/encrypts or obfuscates/);
    const snap = dartSnapshot('0123456789abcdef0123456789abcdef', 'product arm64 android');
    const libapp = await detectBytes(
      elfWithSymbols(Buffer.concat([Buffer.from(snap), Buffer.from(snap)]), [
        { name: '_kDartVmSnapshotData', offset: 0, size: 256 },
        { name: '_kDartIsolateSnapshotData', offset: 256, size: 256 },
      ]),
      'libapp.so',
    );
    expect(libapp.matches[0]?.id).toBe('flutter-aot-snapshot');
    expect(libapp.matches[0]?.details['snapshotHash']).toBe('0123456789abcdef0123456789abcdef');
    expect((await detectBytes(bplist({ a: 1 }), 'Info.plist')).matches[0]?.id).toBe('binary-plist');
  });
});

describe('mobile handlers through the dispatcher', () => {
  it('a .NET for Android app: assemblies unpacked, the app\'s own ones handed on', async () => {
    const root = await tempDir();
    const store = buildElf({
      type: 3,
      sections: [
        {
          name: 'payload',
          data: storeV2([
            { name: 'MyApp.dll', data: xalz(fakeAssembly('MyApp')) },
            { name: 'MyApp.Core.dll', data: fakeAssembly('Core') },
            { name: 'Mono.Android.dll', data: fakeAssembly('Mono') },
            { name: 'System.Private.CoreLib.dll', data: fakeAssembly('Corelib') },
          ]),
        },
      ],
    });
    const file = await writeFile(
      root,
      'app.apk',
      buildZip([
        { name: 'AndroidManifest.xml', data: sampleManifest() },
        { name: 'classes.dex', data: 'dex\n035\0' },
        { name: 'lib/arm64-v8a/libassemblies.arm64-v8a.blob.so', data: store },
        { name: 'lib/arm64-v8a/libmonosgen-2.0.so', data: 'x' },
        { name: 'res/drawable/icon.png', data: 'png' },
      ]),
    );
    const entry = ok(await defaults(root).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('mobile-app');
    expect(entry.record.primary).toBe('index.md');
    const files = await listFiles(entry.outputDir);
    expect(files).toEqual(
      expect.arrayContaining(['index.md', 'AndroidManifest.decoded.xml', 'classes.dex', 'managed/MyApp.dll', 'managed/MyApp.Core.dll', 'managed/Mono.Android.dll', 'managed/System.Private.CoreLib.dll']),
    );
    expect(files).not.toContain('res/drawable/icon.png');
    expect(entry.record.children?.files).toEqual([
      { path: 'managed/MyApp.Core.dll', main: true, note: "the app's .NET code" },
      { path: 'managed/MyApp.dll', main: true, note: "the app's .NET code" },
      { path: 'classes.dex', note: 'Java / Kotlin code' },
    ]);
    const md = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(md).toContain('assembly store format 2 (arm64-v8a, in a shared library), 4 assemblies');
    expect(md).toContain('(LZ4-compressed ones decompressed)');
  });

  it('a React Native app: the Hermes bundle is the next layer', async () => {
    const root = await tempDir();
    const file = await writeFile(
      root,
      'rn.apk',
      buildZip([
        { name: 'AndroidManifest.xml', data: sampleManifest() },
        { name: 'classes.dex', data: 'dex\n035\0' },
        { name: 'assets/index.android.bundle', data: HERMES_96 },
        { name: 'lib/arm64-v8a/libhermes.so', data: 'x' },
        { name: 'lib/arm64-v8a/libreactnative.so', data: 'x' },
      ]),
    );
    const entry = ok(await defaults(root).dispatcher.decompile(file));
    expect(entry.record.children?.files?.[0]).toEqual({ path: 'assets/index.android.bundle', main: true, note: "the app's JavaScript" });
    expect(await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8')).toContain('JavaScript compiled to Hermes bytecode (version 96)');
  });

  it('a Unity IL2CPP game: metadata handed on, the Unity version left next to it', async () => {
    const root = await tempDir();
    const file = await writeFile(
      root,
      'game.apk',
      buildZip([
        { name: 'AndroidManifest.xml', data: sampleManifest() },
        { name: 'classes.dex', data: 'dex\n035\0' },
        { name: 'lib/arm64-v8a/libunity.so', data: 'x' },
        { name: 'lib/arm64-v8a/libil2cpp.so', data: buildElf({ type: 3, machine: 0xb7 }) },
        { name: 'lib/armeabi-v7a/libil2cpp.so', data: buildElf({ type: 3, machine: 0x28, bits: 32 }) },
        { name: 'assets/bin/Data/Managed/Metadata/global-metadata.dat', data: il2cppMetadata(29) },
        { name: 'assets/bin/Data/globalgamemanagers', data: unitySerialized('2021.3.5f1') },
      ]),
    );
    const entry = ok(await defaults(root).dispatcher.decompile(file));
    expect(entry.record.children?.files?.[0]).toMatchObject({ path: 'assets/bin/Data/Managed/Metadata/global-metadata.dat', main: true });
    expect(await fs.readFile(path.join(entry.outputDir, 'assets/bin/Data/Managed/Metadata/unity-version.txt'), 'utf8')).toBe('2021.3.5f1\n');
    const files = await listFiles(entry.outputDir);
    expect(files).toContain('lib/arm64-v8a/libil2cpp.so');
    expect(files).not.toContain('lib/armeabi-v7a/libil2cpp.so');
  });

  it('an IPA: plists to XML, an encrypted executable is said plainly and not handed on', async () => {
    const root = await tempDir();
    const info = bplist({ CFBundleExecutable: 'App', CFBundleIdentifier: 'com.example.app', CFBundleShortVersionString: '2.1', MinimumOSVersion: '15.0' });
    const make = (encrypted: boolean): Uint8Array =>
      buildZip([
        { name: 'Payload/App.app/Info.plist', data: info },
        { name: 'Payload/App.app/App', data: buildMachO64({ encrypted }) },
        { name: 'Payload/App.app/Assets.car', data: 'car' },
      ]);
    const enc = ok(await defaults(root).dispatcher.decompile(await writeFile(root, 'enc.ipa', make(true))));
    expect(enc.handlerId).toBe('mobile-app');
    expect(enc.record.warnings.join(' ')).toMatch(/encrypted with App Store FairPlay/);
    expect(enc.record.children?.files ?? []).toEqual([]);
    expect(await fs.readFile(path.join(enc.outputDir, 'Payload/App.app/Info.plist'), 'utf8')).toContain('<key>CFBundleIdentifier</key>');
    const md = await fs.readFile(path.join(enc.outputDir, 'index.md'), 'utf8');
    expect(md).toContain('com.example.app');
    expect(md).toContain('Needs iOS 15.0 or later');
    const plain = ok(await defaults(root).dispatcher.decompile(await writeFile(root, 'plain.ipa', make(false))));
    expect(plain.record.children).toEqual({ files: [{ path: 'Payload/App.app/App', main: true, note: "the app's executable" }], scan: true });
  });

  it('single files: an assembly store and a binary plist', async () => {
    const root = await tempDir();
    const storeFile = await writeFile(root, 'assemblies.blob', storeV1([fakeAssembly('MyApp'), fakeAssembly('Mono.Android')]));
    await writeFile(root, 'assemblies.manifest', storeManifest(['MyApp', 'Mono.Android']));
    const st = ok(await defaults(root).dispatcher.decompile(storeFile));
    expect(st.handlerId).toBe('mobile-xamarin');
    expect(await listFiles(st.outputDir)).toEqual(['index.md', 'managed/Mono.Android.dll', 'managed/MyApp.dll']);
    expect(st.record.children?.files).toEqual([{ path: 'managed/MyApp.dll', main: true, note: "the app's .NET code" }]);
    const pl = ok(await defaults(root).dispatcher.decompile(await writeFile(root, 'Info.plist', bplist({ Key: 'Value' }))));
    expect(pl.record.primary).toBe('Info.plist.xml');
    expect(await fs.readFile(path.join(pl.outputDir, 'Info.plist.xml'), 'utf8')).toContain('<key>Key</key>');
  });
});
