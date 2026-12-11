import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, ChildHint, FormatMatch, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { errorMessage } from '../types.js';
import { openFileSource } from '../detect/source.js';
import { readZipDirectory, type ZipEntry } from '../archive/zipReader.js';
import { extractZip } from '../archive/zipExtract.js';
import { decodeAxml, isBinaryXml } from '../archive/axml.js';
import { hermesVersion } from '../detect/mobile.js';
import { frameworkNames, rankAssemblies, scanFrameworks, type MobileContainer } from '../mobile/frameworks.js';
import { unpackDotnet, type UnpackReport } from '../mobile/assemblies.js';
import { isBinaryPlist, parseBinaryPlist, plistToXml, plistTopLevel } from '../mobile/plist.js';
import { describeEncryption, machoEncryption, type SliceEncryption } from '../mobile/fairplay.js';
import { peekZipEntry } from '../mobile/zipPeek.js';
import { il2cppMetadataEra, il2cppMetadataInfo, unityVersionFromBinary, unityVersionFromHeader } from '../mobile/unity.js';
import { exists } from './common.js';

/**
 * Android and iOS apps built with a cross-platform framework, and iOS apps in general.
 *
 * Takes out of the package what the app is really written in (the React Native bundle,
 * the .NET assemblies, the Unity IL2CPP pair or Mono assemblies, the Flutter snapshot,
 * the iOS executable), turns packed forms into plain files, writes a report, and hands
 * the code to the next layer: Hermes, ILSpy, Cpp2IL, the Flutter reader or Ghidra.
 */

/** Files "Decompile" follows straight away; the rest wait for "Decompile Deeply". */
const MAX_MAIN = 6;

export const MOBILE_APP_FORMATS = ['react-native-app', 'xamarin-app', 'unity-il2cpp-app', 'unity-mono-app', 'flutter-app', 'ipa'] as const;

interface Row {
  file: string;
  what: string;
  next: string;
}

export class MobileAppHandler implements Handler {
  readonly id = 'mobile-app';
  readonly displayName = 'Mobile app (React Native, .NET, Unity, Flutter, iOS; built in)';
  readonly formats = MOBILE_APP_FORMATS;
  /** Above the plain archive unpacker (10), which stays the fallback for IPAs. */
  readonly priority = 60;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    ctx.progress.report({ message: 'reading the package…' });
    const entries = await zipEntries(ctx.input.path);
    const names = entries.filter((e) => !e.isDirectory).map((e) => e.name);
    const container = containerOf(ctx.format, names);
    const fw = scanFrameworks(names, container);
    const warnings: string[] = [];
    const rows: Row[] = [];
    const children: ChildHint[] = [];
    const facts: string[] = [];
    const notes: string[] = [];
    const appRoot = fw?.appRoot ?? (container === 'ipa' ? ipaRoot(names) : '');

    // 1. Choose what to take out. Outputs keep their path in the package.
    const outputs = new Set<string>();
    const raw = new Set<string>();
    const has = new Set(names);
    if (container === 'apk' && has.has('AndroidManifest.xml')) outputs.add('AndroidManifest.xml');
    let infoPlist: string | undefined;
    if (container === 'ipa' && has.has(`${appRoot}Info.plist`)) infoPlist = `${appRoot}Info.plist`;
    const fullIpa = container === 'ipa' && !fw;

    const peekSrc = await openFileSource(ctx.input.path);
    let unityVersion: string | undefined;
    const hermes = new Map<string, number | undefined>();
    let metadataInfo: ReturnType<typeof il2cppMetadataInfo> = undefined;
    try {
      const byName = new Map(entries.map((e) => [e.name, e]));
      const peek = async (name: string | undefined, n: number): Promise<Uint8Array | undefined> => {
        const e = name ? byName.get(name) : undefined;
        return e ? peekZipEntry(peekSrc, e, n) : undefined;
      };
      if (fw?.reactNative) {
        for (const b of fw.reactNative.bundles) {
          outputs.add(b);
          const head = await peek(b, 16);
          hermes.set(b, head ? hermesVersion(head) : undefined);
        }
      }
      if (fw?.dotnet) {
        if (fw.dotnet.layout === 'ios') fw.dotnet.entries.forEach((e) => outputs.add(e));
        else {
          fw.dotnet.entries.forEach((e) => raw.add(e));
          if (fw.dotnet.manifest) raw.add(fw.dotnet.manifest);
        }
      }
      if (fw?.unity) {
        const u = fw.unity;
        for (const f of u.versionFiles) {
          const head = await peek(f, 128);
          unityVersion = head ? unityVersionFromHeader(head) : undefined;
          if (unityVersion) break;
        }
        if (u.backend === 'il2cpp') {
          if (u.metadata) {
            outputs.add(u.metadata);
            const head = await peek(u.metadata, 8);
            metadataInfo = head ? il2cppMetadataInfo(head) : undefined;
          }
          if (u.binaries[0]) outputs.add(u.binaries[0]);
        } else {
          u.managed.forEach((m) => outputs.add(m));
        }
        if (!unityVersion && container !== 'ipa' && u.abi) {
          const lib = names.find((n) => n.endsWith(`lib/${u.abi}/libunity.so`));
          if (lib) raw.add(lib);
        }
      }
      if (fw?.flutter) {
        if (fw.flutter.appBinaries[0]) outputs.add(fw.flutter.appBinaries[0]);
        if (fw.flutter.engines[0]) outputs.add(fw.flutter.engines[0]);
      }
    } finally {
      await peekSrc.close();
    }
    if (infoPlist) outputs.add(infoPlist);

    // The iOS executable, named by Info.plist.
    let executable: string | undefined;
    let info = new Map<string, string>();
    if (infoPlist) {
      const bytes = await readSmallEntry(ctx.input.path, entries, infoPlist, 8 * 1024 * 1024);
      if (bytes) {
        try {
          info = plistTopLevel(bytes);
        } catch (err) {
          warnings.push(`Info.plist could not be read: ${errorMessage(err)}`);
        }
      }
      const exe = info.get('CFBundleExecutable');
      if (exe && has.has(`${appRoot}${exe}`)) executable = `${appRoot}${exe}`;
      if (executable) outputs.add(executable);
    }
    // Java and Kotlin code: for "Decompile Deeply", and so nothing in the app is hidden.
    const dex = names.filter((n) => (container === 'apk' ? /^classes\d*\.dex$/.test(n) : container === 'aab' ? /^[^/]+\/dex\/classes\d*\.dex$/.test(n) : false));
    dex.forEach((d) => outputs.add(d));

    // 2. Unpack.
    ctx.progress.report({ message: fullIpa ? 'unpacking the app…' : 'unpacking the app code…' });
    const result = await extractZip(ctx.input.path, ctx.outDir, {
      signal: ctx.signal,
      mapName: fullIpa ? undefined : (n) => (outputs.has(n) ? n : undefined),
      keepExecutable: true,
      onProgress: (done, total) => ctx.progress.report({ message: `unpacking ${done.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} files` }),
    });
    warnings.push(...result.warnings);
    const written = new Set(result.written);
    const rawDir = path.join(ctx.tempDir, 'pkg');
    let rawWritten = new Set<string>();
    if (raw.size > 0) {
      const r = await extractZip(ctx.input.path, rawDir, { signal: ctx.signal, mapName: (n) => (raw.has(n) ? n : undefined) });
      warnings.push(...r.warnings);
      rawWritten = new Set(r.written);
    }
    const out = (rel: string): string => path.join(ctx.outDir, ...rel.split('/'));

    // 3. Package facts.
    if (container === 'apk' && written.has('AndroidManifest.xml')) {
      try {
        const bytes = await fs.readFile(out('AndroidManifest.xml'));
        if (isBinaryXml(bytes)) {
          const xml = decodeAxml(bytes);
          await fs.writeFile(out('AndroidManifest.decoded.xml'), xml, 'utf8');
          rows.push({ file: 'AndroidManifest.decoded.xml', what: 'the app manifest, decoded', next: '' });
          const pkg = /\spackage="([^"]+)"/.exec(xml)?.[1];
          const ver = /\sandroid:versionName="([^"]+)"/.exec(xml)?.[1];
          if (pkg) facts.push(`Package: ${pkg}${ver ? `, version ${ver}` : ''}`);
        }
      } catch (err) {
        warnings.push(`AndroidManifest.xml could not be decoded: ${errorMessage(err)}`);
      }
    }
    if (container === 'ipa') {
      const id = info.get('CFBundleIdentifier');
      const ver = info.get('CFBundleShortVersionString') ?? info.get('CFBundleVersion');
      const name = info.get('CFBundleDisplayName') ?? info.get('CFBundleName');
      if (id || name) facts.push(`App: ${[name, id ? `(${id})` : '', ver ? `version ${ver}` : ''].filter(Boolean).join(' ')}`);
      const minOs = info.get('MinimumOSVersion');
      if (minOs) facts.push(`Needs iOS ${minOs} or later`);
      // Binary plists become the XML Apple's own tools show.
      const converted = await convertPlists(ctx.outDir, result.written, warnings);
      if (converted > 0) notes.push(`${converted} binary property list(s) were converted to XML in place.`);
    }

    // 4. The iOS executable: encrypted or not.
    let encryption: SliceEncryption[] | undefined;
    if (executable && written.has(executable)) {
      const src = await openFileSource(out(executable));
      try {
        encryption = await machoEncryption(src);
      } finally {
        await src.close();
      }
      const enc = encryption?.some((s) => s.encrypted) ?? false;
      const text = encryption ? describeEncryption(encryption) : 'Not a Mach-O file.';
      facts.push(`Executable: ${executable.slice(appRoot.length)}: ${text}`);
      if (enc) warnings.push(`The app's executable is encrypted with App Store FairPlay. ${ENCRYPTED_ADVICE}`);
      rows.push({ file: executable, what: 'the iOS executable (native code)', next: enc ? 'not decompiled: encrypted' : fw ? '"Decompile Deeply" with native code on, or Decompile With… Ghidra' : 'Ghidra (native code)' });
      if (!enc) children.push(hint(executable, !fw, "the app's executable"));
    }

    // 5. The frameworks.
    if (fw) {
      facts.push(`Built with: ${frameworkNames(fw).join(', ')}`);
      if (fw.abis.length > 0) facts.push(`Native code for: ${fw.abis.join(', ')}`);
    }
    if (fw?.reactNative) {
      const rn = fw.reactNative;
      rn.bundles.forEach((b, i) => {
        if (!written.has(b)) return;
        const v = hermes.get(b);
        rows.push({ file: b, what: v !== undefined ? `JavaScript compiled to Hermes bytecode (version ${v})` : 'JavaScript bundle', next: v !== undefined ? 'Hermes disassembler' : 'JavaScript step' });
        children.push(hint(b, i === 0, i === 0 ? "the app's JavaScript" : 'another JavaScript bundle'));
      });
    }
    if (fw?.dotnet) {
      const dn = fw.dotnet;
      let names2: string[];
      if (dn.layout === 'ios') {
        names2 = dn.entries.filter((e) => written.has(e));
        notes.push(
          'In release builds for iOS, .NET compiles the code ahead of time and usually strips the method bodies from the assemblies (EnableAssemblyILStripping): the decompiled C# then shows types and signatures, with empty methods. The machine code is in the executable.',
        );
      } else {
        const manifestText = dn.manifest && rawWritten.has(dn.manifest) ? await fs.readFile(path.join(rawDir, ...dn.manifest.split('/')), 'utf8') : undefined;
        const inputs = dn.entries.filter((e) => rawWritten.has(e)).map((e) => ({ path: path.join(rawDir, ...e.split('/')), name: e }));
        ctx.progress.report({ message: 'unpacking the .NET assemblies…' });
        const rep: UnpackReport = await unpackDotnet(inputs, ctx.outDir, { manifestText, signal: ctx.signal });
        warnings.push(...rep.warnings);
        rep.stores.forEach((s) => facts.push(s));
        if (rep.ignored > 0) notes.push(`${rep.ignored} store entries are marked as not present and were left out.`);
        const kinds = new Set(rep.assemblies.map((a) => a.compression));
        notes.push(
          `${rep.assemblies.length} assemblies were unpacked to managed/${kinds.has('lz4') ? ' (LZ4-compressed ones decompressed)' : ''}${kinds.has('zstd') ? ' (Zstandard-compressed ones decompressed)' : ''}.`,
        );
        names2 = rep.assemblies.map((a) => a.rel);
      }
      addAssemblies(names2, false, rows, children);
    }
    if (fw?.unity) {
      const u = fw.unity;
      if (!unityVersion && u.abi) {
        const lib = [...rawWritten].find((n) => n.endsWith(`lib/${u.abi}/libunity.so`));
        if (lib) unityVersion = await versionFromBinaryFile(path.join(rawDir, ...lib.split('/')));
      }
      if (!unityVersion && u.binaries[0] && container === 'ipa' && written.has(u.binaries[0])) unityVersion = await versionFromBinaryFile(out(u.binaries[0]));
      facts.push(`Unity version: ${unityVersion ?? 'not found in the package'}`);
      if (u.backend === 'il2cpp') {
        const meta = u.metadata;
        const bin = u.binaries[0];
        if (metadataInfo?.plain) facts.push(`IL2CPP metadata version ${metadataInfo.version} (${il2cppMetadataEra(metadataInfo.version)})`);
        if (meta && unityVersion && written.has(meta)) {
          // Cpp2IL needs the engine version; leave it next to the metadata for the next step.
          await fs.writeFile(path.join(path.dirname(out(meta)), 'unity-version.txt'), `${unityVersion}\n`, 'utf8');
        }
        if (bin && written.has(bin)) rows.push({ file: bin, what: 'the game code, compiled to native code by IL2CPP', next: 'read by Cpp2IL together with the metadata' });
        if (!meta || !written.has(meta)) {
          warnings.push('global-metadata.dat is not in this package (it may be in an expansion file or an asset pack), so the C# types and method names cannot be recovered from it alone.');
        } else if (metadataInfo && !metadataInfo.plain) {
          warnings.push('global-metadata.dat is encrypted or obfuscated (its magic number is missing): Cpp2IL cannot read it, so the C# names cannot be recovered.');
          rows.push({ file: meta, what: 'IL2CPP metadata, encrypted or obfuscated', next: 'not decompiled' });
        } else {
          rows.push({ file: meta, what: 'IL2CPP metadata: every type, method and string of the game', next: 'Cpp2IL: C# types and signatures, with method addresses' });
          children.push({ path: meta, main: true, note: 'the game\'s C# metadata (IL2CPP)' });
        }
        if (container === 'ipa' && bin) {
          const src = await openFileSource(out(bin)).catch(() => undefined);
          if (src) {
            try {
              const slices = await machoEncryption(src);
              if (slices?.some((s) => s.encrypted)) warnings.push(`UnityFramework is encrypted with App Store FairPlay. ${ENCRYPTED_ADVICE}`);
            } finally {
              await src.close();
            }
          }
        }
      } else {
        const managed = u.managed.filter((m) => written.has(m));
        addAssemblies(managed, true, rows, children);
      }
    }
    if (fw?.flutter) {
      const f = fw.flutter;
      const app = f.appBinaries[0];
      if (app && written.has(app)) {
        rows.push({ file: app, what: 'the Dart code, compiled ahead of time (AOT snapshot)', next: 'Flutter reader: Dart version, snapshot, libraries and strings' });
        children.push({ path: app, main: true, note: 'the app\'s Dart code' });
      }
      const engine = f.engines[0];
      if (engine && written.has(engine)) rows.push({ file: engine, what: 'the Flutter engine (states the Dart version)', next: '' });
      if (f.kernelBlob) notes.push('This is a debug build: the Dart code is also in flutter_assets/kernel_blob.bin as Dart kernel.');
    }
    for (const d of dex) {
      if (!written.has(d)) continue;
      rows.push({ file: d, what: 'Java / Kotlin code (Android side)', next: fw ? '"Decompile Deeply", or Decompile With… Jadx for the whole app' : 'Jadx' });
      children.push(hint(d, false, 'Java / Kotlin code'));
    }
    if (fullIpa && !executable) notes.push('Info.plist does not name an executable that is in the package.');

    // 6. Report.
    const title = info.get('CFBundleDisplayName') ?? info.get('CFBundleName') ?? fw?.appName ?? ctx.input.name;
    const md: string[] = [`# ${title}`, '', ctx.format.label, ''];
    if (facts.length > 0) md.push(...facts.map((f) => `- ${f}`), '');
    if (rows.length > 0) {
      md.push('## Unpacked', '', '| File | What it is | Next step |', '|---|---|---|');
      for (const r of rows) md.push(`| ${cell(r.file)} | ${cell(r.what)} | ${cell(r.next)} |`);
      md.push('');
    }
    const mainKids = children.filter((c) => c.main);
    md.push('## Next', '');
    if (mainKids.length > 0) md.push(`"Decompile" goes on with: ${mainKids.map((c) => c.path).join(', ')}.`);
    if (children.some((c) => !c.main)) md.push(`"Decompile Deeply" also takes: ${children.filter((c) => !c.main).length} more file(s).`);
    if (!fullIpa) md.push('', `Only the app's code was unpacked (${result.files} file(s)). To see every file, use Decompile With… "Unpack archive".`);
    if (container !== 'ipa') md.push('For the Java and Kotlin side of the app as a whole, use Decompile With… Jadx.');
    md.push('');
    if (notes.length > 0) md.push('## Notes', '', ...notes.map((n) => `- ${n}`), '');
    if (warnings.length > 0) md.push('## Warnings', '', ...warnings.map((w) => `- ${w}`), '');
    await fs.writeFile(path.join(ctx.outDir, 'index.md'), md.join('\n'), 'utf8');

    return {
      ok: true,
      primary: 'index.md',
      language: 'markdown',
      warnings,
      children: { files: children, ...(fullIpa ? { scan: true } : {}) },
    };
  }
}

const ENCRYPTED_ADVICE =
  'Encrypted code can only be decrypted on an iPhone or iPad that has the app installed (with a jailbreak or a debugging tool); a copy from the App Store or from a backup stays encrypted. Decompiling it as it is would only show ciphertext.';

/** A child file; `main` only when set (results store it that way). */
export function hint(rel: string, main: boolean, note: string): ChildHint {
  return main ? { path: rel, main: true, note } : { path: rel, note };
}

function cell(s: string): string {
  return s.replace(/\|/g, '\\|');
}

function addAssemblies(rels: string[], unity: boolean, rows: Row[], children: ChildHint[]): void {
  const own = rankAssemblies(rels, unity);
  const ownSet = new Set(own);
  own.forEach((rel, i) => {
    rows.push({ file: rel, what: 'the app\'s own .NET code', next: i < MAX_MAIN ? 'ILSpy (C#)' : 'ILSpy, with "Decompile Deeply"' });
    children.push(hint(rel, i < MAX_MAIN, "the app's .NET code"));
  });
  const others = rels.filter((r) => !ownSet.has(r));
  if (others.length > 0) rows.push({ file: `${others.length} more assemblies`, what: '.NET runtime, platform bindings and libraries', next: 'not decompiled (open one to decompile it)' });
}

async function zipEntries(file: string): Promise<ZipEntry[]> {
  const src = await openFileSource(file);
  try {
    const dir = await readZipDirectory(src, { maxEntries: 2_000_000, maxDirectoryBytes: 128 * 1024 * 1024 });
    if (!dir) throw new Error('The package has no ZIP directory.');
    return dir.entries;
  } finally {
    await src.close();
  }
}

function containerOf(format: FormatMatch, names: readonly string[]): MobileContainer {
  const c = format.details['container'];
  if (c === 'apk' || c === 'aab' || c === 'ipa') return c;
  if (format.id === 'ipa' || names.some((n) => /^Payload\/[^/]+\.app\//.test(n))) return 'ipa';
  if (names.includes('BundleConfig.pb')) return 'aab';
  return 'apk';
}

function ipaRoot(names: readonly string[]): string {
  const m = names.map((n) => /^(Payload\/[^/]+\.app\/)/.exec(n)).find((x) => x);
  return m?.[1] ?? '';
}

async function readSmallEntry(file: string, entries: readonly ZipEntry[], name: string, max: number): Promise<Uint8Array | undefined> {
  const e = entries.find((x) => x.name === name);
  if (!e || e.uncompressedSize > max) return undefined;
  const src = await openFileSource(file);
  try {
    const bytes = await peekZipEntry(src, e, e.uncompressedSize);
    return bytes && bytes.length === e.uncompressedSize ? bytes : undefined;
  } finally {
    await src.close();
  }
}

/** Convert the binary plists among the unpacked files to XML, in place. */
async function convertPlists(outDir: string, written: readonly string[], warnings: string[]): Promise<number> {
  let n = 0;
  for (const rel of written) {
    if (!/\.plist$/i.test(rel)) continue;
    const abs = path.join(outDir, ...rel.split('/'));
    try {
      const st = await fs.stat(abs);
      if (st.size > 32 * 1024 * 1024) continue;
      const bytes = await fs.readFile(abs);
      if (!isBinaryPlist(bytes)) continue;
      await fs.writeFile(abs, plistToXml(parseBinaryPlist(bytes)), 'utf8');
      n++;
    } catch (err) {
      if (n < 1000) warnings.push(`${rel}: ${errorMessage(err)}`);
    }
  }
  return n;
}

/** The Unity version string inside libunity.so or UnityFramework (read in slices). */
async function versionFromBinaryFile(file: string): Promise<string | undefined> {
  if (!(await exists(file))) return undefined;
  const src = await openFileSource(file);
  try {
    const step = 16 * 1024 * 1024;
    for (let off = 0; off < src.size && off < 512 * 1024 * 1024; off += step - 64) {
      const v = unityVersionFromBinary(await src.read(off, step));
      if (v) return v;
    }
    return undefined;
  } finally {
    await src.close();
  }
}

