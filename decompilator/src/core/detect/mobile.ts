import type { DetailValue, FormatMatch } from '../types.js';
import type { ByteSource } from './source.js';
import type { ZipEntry } from '../archive/zipReader.js';
import { formatBytes, indexOfBytes, matchAt, u32be, u32le } from '../util/bytes.js';
import { frameworkNames, primaryFramework, scanFrameworks, type MobileContainer, type MobileFrameworks } from '../mobile/frameworks.js';
import { peekZipEntry } from '../mobile/zipPeek.js';
import { il2cppMetadataEra, il2cppMetadataInfo, IL2CPP_METADATA_MAGIC, unityVersionFromHeader } from '../mobile/unity.js';
import { STORE_MAGIC, XALZ_MAGIC, XAZS_MAGIC, discreteAssemblyName } from '../mobile/xamarin.js';
import { findElfSymbols, readElfImage, elfSymbolFileRange, type ElfSymbol } from '../mobile/elfSymbols.js';
import { machoEncryption } from '../mobile/fairplay.js';
import { DART_SNAPSHOT_SYMBOLS, dartSnapshotLayout, findDartSnapshots, readDartSnapshotHeader } from '../mobile/flutter.js';

/**
 * Detection for mobile and game frameworks: React Native, .NET for Android and iOS
 * (Xamarin, MAUI), Unity (IL2CPP and Mono) and Flutter, inside app packages and as
 * single files. Framework apps outrank the plain APK / AAB / IPA so "Decompile" reaches
 * the code the app is really written in; the Java decompiler stays the next choice.
 */

export interface MobileSink {
  readonly matches: FormatMatch[];
  add(id: string, label: string, confidence: number, evidence: string, details?: Record<string, DetailValue>): void;
  demote(ids: readonly string[], max: number): void;
  note(text: string): void;
  warn(text: string): void;
}

/** Above the package itself (APK, AAB and IPA score at most 0.99). */
export const FRAMEWORK_APP_CONFIDENCE = 0.995;

const CONTAINERS: Readonly<Record<string, MobileContainer>> = { 'android-apk': 'apk', 'android-aab': 'aab', ipa: 'ipa' };

export function hermesVersion(head: Uint8Array): number | undefined {
  return matchAt(head, 0, [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]) && head.length >= 12 ? u32le(head, 8) : undefined;
}

/** A framework app inside an APK, AAB or IPA. Called after the ZIP family is known. */
export async function probeMobileApp(src: ByteSource, entries: readonly ZipEntry[], zipKind: string, out: MobileSink): Promise<MobileFrameworks | undefined> {
  const container = CONTAINERS[zipKind];
  if (!container) return undefined;
  const fw = scanFrameworks(
    entries.filter((e) => !e.isDirectory).map((e) => e.name),
    container,
  );
  if (!fw) return undefined;
  const id = primaryFramework(fw);
  if (!id) return undefined;
  const byName = new Map(entries.map((e) => [e.name, e]));
  const peek = async (name: string | undefined, n: number): Promise<Uint8Array | undefined> => {
    const e = name ? byName.get(name) : undefined;
    return e ? peekZipEntry(src, e, n) : undefined;
  };
  const pkg = container === 'ipa' ? 'iOS app' : container === 'aab' ? 'Android App Bundle' : 'Android app';
  const details: Record<string, DetailValue> = { container, frameworks: frameworkNames(fw) };
  if (fw.abis.length > 0) details['abis'] = fw.abis;
  let label = '';
  let evidence = '';

  switch (id) {
    case 'react-native-app': {
      const rn = fw.reactNative;
      const bundle = rn?.bundles[0];
      const head = await peek(bundle, 16);
      const hv = head ? hermesVersion(head) : undefined;
      details['bundle'] = bundle ?? '';
      details['engine'] = hv !== undefined ? 'hermes' : (rn?.engine ?? 'unknown');
      if (hv !== undefined) details['hermesVersion'] = hv;
      label = `React Native ${pkg} (${hv !== undefined ? `Hermes bytecode version ${hv}` : 'JavaScript bundle'})`;
      evidence = `${bundle ?? 'a bundle'} with the React Native runtime`;
      break;
    }
    case 'xamarin-app': {
      const dn = fw.dotnet;
      details['layout'] = dn?.layout ?? '';
      details['assemblyFiles'] = dn?.entries.length ?? 0;
      let kind = dn?.layout === 'ios' ? '.NET for iOS' : '.NET for Android';
      if (dn && (dn.layout === 'store' || dn.layout === 'assemblies')) {
        const head = await peek(dn.entries[0], 12);
        if (head && u32le(head, 0) === STORE_MAGIC) details['storeVersion'] = u32le(head, 4) & 0xffff;
        if (head && (u32le(head, 0) === XALZ_MAGIC || u32le(head, 0) === XAZS_MAGIC)) details['compressed'] = true;
        if (dn.layout === 'assemblies') kind = 'Xamarin.Android';
      }
      const how =
        dn?.layout === 'elf-store' ? 'assembly store in a shared library' : dn?.layout === 'store' ? 'assembly store' : dn?.layout === 'discrete' ? 'assemblies in shared libraries' : `${dn?.entries.length ?? 0} assemblies`;
      label = `${kind} app (${how})`;
      evidence = dn?.entries[0] ? `contains ${dn.entries[0]}` : 'managed assemblies';
      break;
    }
    case 'unity-il2cpp-app':
    case 'unity-mono-app': {
      const u = fw.unity;
      let version: string | undefined;
      for (const f of u?.versionFiles ?? []) {
        const head = await peek(f, 128);
        version = head ? unityVersionFromHeader(head) : undefined;
        if (version) break;
      }
      if (version) details['unityVersion'] = version;
      let meta = '';
      if (id === 'unity-il2cpp-app') {
        const head = await peek(u?.metadata, 8);
        const info = head ? il2cppMetadataInfo(head) : undefined;
        if (info?.plain) {
          details['metadataVersion'] = info.version;
          meta = `, metadata version ${info.version}`;
        } else if (info && !info.plain) {
          details['metadataEncrypted'] = true;
          out.warn('The IL2CPP metadata (global-metadata.dat) does not start with its magic number: it is encrypted or obfuscated, so the C# names cannot be recovered from it.');
        } else if (!u?.metadata) {
          out.warn('The IL2CPP metadata (global-metadata.dat) is not in this package; it may be in an expansion file (OBB) or an asset pack.');
        }
      }
      label = `Unity game${version ? ` ${version}` : ''} (${id === 'unity-il2cpp-app' ? `IL2CPP${meta}` : 'Mono'})`;
      evidence = id === 'unity-il2cpp-app' ? 'Unity player with IL2CPP code and metadata' : 'Unity player with managed assemblies';
      break;
    }
    case 'flutter-app': {
      const f = fw.flutter;
      if (f?.kernelBlob) details['debugBuild'] = true;
      label = `Flutter ${pkg}${f?.kernelBlob ? ' (debug build)' : ''}`;
      evidence = `contains ${f?.appBinaries[0] ?? f?.engines[0] ?? 'the Flutter engine'}`;
      break;
    }
  }
  if (fw.appName) details['app'] = fw.appName;
  out.add(id, label, FRAMEWORK_APP_CONFIDENCE, evidence, details);
  return fw;
}

/** Single files: assembly stores and compressed assemblies, IL2CPP metadata, Dart snapshots, binary plists. */
export async function probeMobileFile(src: ByteSource, head: Uint8Array, name: string, out: MobileSink): Promise<void> {
  const magic = u32le(head, 0);
  if ((magic === XALZ_MAGIC || magic === XAZS_MAGIC) && head.length >= 12) {
    const size = u32le(head, 8);
    out.add('xamarin-assembly', `.NET for Android compressed assembly (${magic === XALZ_MAGIC ? 'LZ4' : 'Zstandard'}, ${formatBytes(size)} unpacked)`, 1, `"${magic === XALZ_MAGIC ? 'XALZ' : 'XAZS'}" header`, {
      compression: magic === XALZ_MAGIC ? 'lz4' : 'zstd',
      size,
    });
    return;
  }
  if (magic === STORE_MAGIC && head.length >= 20) {
    addStore(out, head, 1, '"XABA" header');
    return;
  }
  if (magic === IL2CPP_METADATA_MAGIC && head.length >= 8) {
    const v = u32le(head, 4);
    out.add('il2cpp-metadata', `Unity IL2CPP metadata (version ${v}, ${il2cppMetadataEra(v)})`, 1, 'IL2CPP metadata magic', { metadataVersion: v });
    return;
  }
  if (/^global-metadata\.dat$/i.test(name) && head.length >= 8) {
    out.add('il2cpp-metadata', 'Unity IL2CPP metadata (encrypted or obfuscated)', 0.6, 'named global-metadata.dat, but without the metadata magic', { metadataEncrypted: true });
    out.warn('This global-metadata.dat does not start with the IL2CPP magic number: the game encrypts or obfuscates it, so Cpp2IL cannot read it as it is.');
    return;
  }
  if (matchAt(head, 0, 'bplist00')) {
    out.add('binary-plist', 'Apple binary property list', 1, '"bplist00" header');
    return;
  }
  if (matchAt(head, 0, [0x7f, 0x45, 0x4c, 0x46])) {
    await probeElfPayload(src, name, out);
    return;
  }
  const m = u32be(head, 0);
  if (m === 0xcafebabe || m === 0xcafebabf || m === 0xcffaedfe || m === 0xcefaedfe) {
    await probeMachOPayload(src, head, name, out);
  }
}

function addStore(out: MobileSink, head: Uint8Array, confidence: number, evidence: string): void {
  const raw = u32le(head, 4);
  const format = raw & 0xffff;
  const count = u32le(head, 8);
  out.add('xamarin-assembly-store', `.NET for Android assembly store (format ${format}, ${count} assemblies)`, confidence, evidence, { storeVersion: format, assemblies: count });
}

/** .NET for Android ELF wrappers and Flutter's libapp.so. */
async function probeElfPayload(src: ByteSource, name: string, out: MobileSink): Promise<void> {
  const img = await readElfImage(src);
  if (!img) return;
  // Symbol tables of big C++ libraries are large; only read small ones, or likely names.
  const dynsym = img.sections.find((s) => s.type === 11);
  const dynstr = dynsym ? img.sections[dynsym.link] : undefined;
  const hinted = /^libapp\.so$|assembl|\.dll\.so$/i.test(name);
  const wanted = new Set(['_assembly_store', ...DART_SNAPSHOT_SYMBOLS]);
  const syms = hinted || (dynstr !== undefined && dynstr.size <= 256 * 1024) ? await findElfSymbols(src, img, wanted, { maxSymbols: 200_000 }) : new Map<string, ElfSymbol>();

  // Assembly stores and single assemblies wrapped in a shared library.
  const store = syms.get('_assembly_store');
  const section = img.sections.find((s) => s.name === 'payload');
  const range = store ? elfSymbolFileRange(img, store, src.size) : section ? { offset: section.offset, size: section.size } : undefined;
  if (range && range.size >= 12) {
    const head = await src.read(range.offset, 20);
    const magic = u32le(head, 0);
    if (magic === STORE_MAGIC) {
      addStore(out, head, 0.995, `assembly store in the ELF ${store ? '"_assembly_store" symbol' : '"payload" section'}`);
      out.demote(['elf'], 0.9);
      return;
    }
    if (magic === XALZ_MAGIC || magic === XAZS_MAGIC || matchAt(head, 0, 'MZ')) {
      const assembly = discreteAssemblyName(name);
      out.add('xamarin-assembly', `.NET for Android assembly in a shared library${assembly ? ` (${assembly})` : ''}`, 0.995, 'assembly in the ELF "payload" section', {
        compression: magic === XALZ_MAGIC ? 'lz4' : magic === XAZS_MAGIC ? 'zstd' : 'none',
        ...(assembly ? { assembly } : {}),
      });
      out.demote(['elf'], 0.9);
      return;
    }
  }

  // Flutter: the Dart AOT snapshot is exported under fixed names.
  const isolate = syms.get('_kDartIsolateSnapshotData') ?? syms.get('_kDartSnapshotData');
  const vm = syms.get('_kDartVmSnapshotData');
  const snap = isolate ?? vm;
  if (snap) {
    const r = elfSymbolFileRange(img, snap, src.size);
    const hdr = r ? readDartSnapshotHeader(await src.read(r.offset, 4096), 0, dartSnapshotLayout(syms.keys(), 0)) : undefined;
    const details: Record<string, DetailValue> = {};
    if (hdr) {
      details['snapshotHash'] = hdr.hash;
      details['features'] = hdr.features;
      details['kind'] = hdr.kind;
    }
    out.add('flutter-aot-snapshot', `Flutter app code (Dart AOT snapshot${hdr ? ` ${hdr.hash.slice(0, 8)}` : ''})`, 0.995, 'exports the Dart snapshot symbols', details);
    out.demote(['elf'], 0.9);
    return;
  }
  // libapp.so whose symbols could not be read: the snapshot header itself, by its magic.
  if (/^libapp\.so$/i.test(name)) {
    const head = await src.read(0, 64 * 1024 * 1024);
    const all = findDartSnapshots(head, 2, dartSnapshotLayout([], findDartSnapshots(head, 2).length));
    const found = all[all.length > 1 ? 1 : 0];
    if (found) {
      const h = found.header;
      out.add('flutter-aot-snapshot', `Flutter app code (Dart AOT snapshot ${h.hash.slice(0, 8)})`, 0.995, 'libapp.so holding a Dart snapshot header', {
        snapshotHash: h.hash,
        features: h.features,
        kind: h.kind,
      });
      out.demote(['elf'], 0.9);
    }
  }
}

/** Flutter's App.framework/App, and App Store encryption of universal binaries. */
async function probeMachOPayload(src: ByteSource, head: Uint8Array, name: string, out: MobileSink): Promise<void> {
  const fat = u32be(head, 0) === 0xcafebabe || u32be(head, 0) === 0xcafebabf;
  if (fat && out.matches.some((m) => m.id === 'macho-universal')) {
    const slices = await machoEncryption(src);
    const enc = slices?.filter((s) => s.encrypted) ?? [];
    if (enc.length > 0) {
      out.warn(
        `The ${enc.map((s) => s.cpu).join(', ')} code is encrypted (App Store FairPlay). It must be decrypted on a device before it can be decompiled.`,
      );
    }
  }
  if (name !== 'App' || src.size > 512 * 1024 * 1024) return;
  // The snapshot symbols sit in the string table near the end; the data has a fixed magic.
  const tail = await src.read(Math.max(0, src.size - 4 * 1024 * 1024), 4 * 1024 * 1024);
  if (indexOfBytes(tail, '_kDartIsolateSnapshotData') < 0) return;
  out.add('flutter-aot-snapshot', 'Flutter app code (Dart AOT snapshot, iOS)', 0.995, 'App.framework binary with the Dart snapshot symbols', {});
  out.demote(['macho', 'macho-universal'], 0.9);
}
