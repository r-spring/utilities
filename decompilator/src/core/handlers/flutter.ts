import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Availability, Handler, HandlerContext, HandlerOutcome } from '../types.js';
import { UserError } from '../types.js';
import { openFileSource, type ByteSource } from '../detect/source.js';
import { elfSymbolFileRange, findElfSymbols, readElfImage } from '../mobile/elfSymbols.js';
import {
  DART_SNAPSHOT_SYMBOLS,
  dartPackages,
  dartSnapshotLayout,
  dartVersionFromEngine,
  findDartSnapshots,
  flutterEngineCommit,
  printableStrings,
  readDartSnapshotHeader,
  type DartSnapshotHeader,
  type DartVersion,
} from '../mobile/flutter.js';
import { formatBytes } from '../util/bytes.js';

/**
 * Flutter app code: the Dart AOT snapshot in libapp.so (Android) or App.framework/App
 * (iOS). Reports the snapshot (its version hash and build features), the Dart and
 * Flutter engine versions from the engine next to it, the Dart libraries the app is made
 * of, and the strings in the snapshot. Built in.
 *
 * The Dart code itself is machine code with no symbols: see report() for why there is no
 * Dart source here.
 */

const MAX_INPUT = 512 * 1024 * 1024;
const MAX_STRINGS = 300_000;

interface Region {
  name: string;
  offset: number;
  size: number;
}

export class FlutterHandler implements Handler {
  readonly id = 'mobile-flutter';
  readonly displayName = 'Flutter app reader (Dart AOT snapshot; built in)';
  readonly formats = ['flutter-aot-snapshot'];
  readonly priority = 100;

  available(): Promise<Availability> {
    return Promise.resolve({ available: true });
  }

  async run(ctx: HandlerContext): Promise<HandlerOutcome> {
    if (ctx.input.size > MAX_INPUT) throw new UserError(`The file is ${formatBytes(ctx.input.size)}; Decompilator reads Flutter code up to ${formatBytes(MAX_INPUT)}.`);
    ctx.progress.report({ message: 'reading the Dart snapshot…' });
    const bytes = await fs.readFile(ctx.input.path);
    const regions = await snapshotRegions(ctx.input.path, bytes);
    const layout = dartSnapshotLayout(
      regions.map((r) => r.name),
      regions.length > 0 ? 0 : findDartSnapshots(bytes, 2).length,
    );
    const headers = new Map<string, DartSnapshotHeader>();
    for (const r of regions) {
      const h = readDartSnapshotHeader(bytes, r.offset, layout);
      if (h) headers.set(r.name, h);
    }
    if (headers.size === 0) {
      for (const s of findDartSnapshots(bytes, 2, layout)) headers.set(headers.size === 0 ? 'snapshot' : `snapshot ${headers.size + 1}`, s.header);
    }
    const isolate = headers.get('_kDartIsolateSnapshotData') ?? headers.get('_kDartSnapshotData') ?? [...headers.values()][headers.size > 1 ? 1 : 0];
    const vm = headers.get('_kDartVmSnapshotData');
    const warnings: string[] = [];
    if (!isolate) warnings.push('No Dart snapshot header was found: this may not be a Flutter release build, or the snapshot is packed differently.');

    // The engine next to the app code states the Dart version.
    const engine = await findEngine(ctx.input.path);
    let dart: DartVersion | undefined;
    let engineCommit: string | undefined;
    if (engine) {
      ctx.progress.report({ message: 'reading the Flutter engine…' });
      ({ dart, commit: engineCommit } = await readEngine(engine));
    }

    // Strings from the isolate snapshot (the app's objects), else from the whole file.
    ctx.progress.report({ message: 'collecting strings…' });
    const data = regions.find((r) => r.name === '_kDartIsolateSnapshotData' || r.name === '_kDartSnapshotData');
    const strings = data ? printableStrings(bytes, data.offset, data.offset + data.size, 4, MAX_STRINGS) : printableStrings(bytes, 0, bytes.length, 6, MAX_STRINGS);
    if (strings.length >= MAX_STRINGS) warnings.push(`Only the first ${MAX_STRINGS.toLocaleString('en-US')} strings were kept.`);
    const unique = [...new Set(strings)];
    const libraries = [...new Set(unique.filter((s) => /^(package:[\w.-]+\/[\w./-]+\.dart|dart:[\w.:]+)$/.test(s)))].sort();
    const packages = [...dartPackages(unique).entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    const appPackage = guessAppPackage(libraries);
    const obfuscated = libraries.length === 0 && unique.length > 0;

    await fs.writeFile(path.join(ctx.outDir, 'strings.txt'), `${unique.join('\n')}\n`, 'utf8');
    await fs.writeFile(path.join(ctx.outDir, 'libraries.txt'), `${libraries.join('\n')}\n`, 'utf8');
    await fs.writeFile(
      path.join(ctx.outDir, 'index.md'),
      report({ name: ctx.input.name, size: bytes.length, isolate, vm, regions, dart, engineCommit, engine: engine ? path.basename(engine) : undefined, libraries, packages, appPackage, strings: unique.length, obfuscated }),
      'utf8',
    );
    if (obfuscated) warnings.push('No Dart library names were found: the app may be built with --obfuscate, which replaces names with short random ones.');
    return { ok: true, primary: 'index.md', language: 'markdown', warnings };
  }
}

/** The snapshot symbols of libapp.so, as file ranges. */
async function snapshotRegions(file: string, bytes: Uint8Array): Promise<Region[]> {
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45) return [];
  const src: ByteSource = await openFileSource(file);
  try {
    const img = await readElfImage(src);
    if (!img) return [];
    const syms = await findElfSymbols(src, img, new Set(DART_SNAPSHOT_SYMBOLS));
    const out: Region[] = [];
    for (const name of DART_SNAPSHOT_SYMBOLS) {
      const s = syms.get(name);
      const r = s ? elfSymbolFileRange(img, s, bytes.length) : undefined;
      if (r) out.push({ name, offset: r.offset, size: r.size });
    }
    return out;
  } finally {
    await src.close();
  }
}

/** libflutter.so next to libapp.so, or Flutter.framework next to App.framework. */
async function findEngine(app: string): Promise<string | undefined> {
  const dir = path.dirname(app);
  for (const c of [path.join(dir, 'libflutter.so'), path.join(dir, '..', 'Flutter.framework', 'Flutter')]) {
    if ((await fs.stat(c).catch(() => undefined))?.isFile()) return c;
  }
  return undefined;
}

async function readEngine(file: string): Promise<{ dart: DartVersion | undefined; commit: string | undefined }> {
  const src = await openFileSource(file);
  try {
    const step = 16 * 1024 * 1024;
    let dart: DartVersion | undefined;
    let commit: string | undefined;
    for (let off = 0; off < src.size && off < 512 * 1024 * 1024 && (!dart || !commit); off += step - 4096) {
      const chunk = await src.read(off, step);
      dart ??= dartVersionFromEngine(chunk);
      commit ??= flutterEngineCommit(chunk);
    }
    return { dart, commit };
  } finally {
    await src.close();
  }
}

/** The package most of the app's own libraries belong to (not Flutter's or Dart's). */
function guessAppPackage(libraries: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const l of libraries) {
    const m = /^package:([\w.-]+)\//.exec(l);
    if (!m?.[1] || /^(flutter|flutter_\w+|collection|meta|vector_math|characters|material_color_utilities|async|path|sky_engine|typed_data|clock|stack_trace|matcher|boolean_selector|string_scanner|term_glyph|source_span|leak_tracker\w*|vm_service)$/.test(m[1])) continue;
    counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

function report(r: {
  name: string;
  size: number;
  isolate: DartSnapshotHeader | undefined;
  vm: DartSnapshotHeader | undefined;
  regions: Region[];
  dart: DartVersion | undefined;
  engineCommit: string | undefined;
  engine: string | undefined;
  libraries: string[];
  packages: [string, number][];
  appPackage: string | undefined;
  strings: number;
  obfuscated: boolean;
}): string {
  const features = r.isolate?.features.split(/\s+/).filter(Boolean) ?? [];
  const arch = features.find((f) => /^(arm64|arm|x64|ia32|riscv64|riscv32)$/.test(f));
  const os = features.find((f) => /^(android|ios|linux|macos|windows|fuchsia)$/.test(f));
  const md = [
    `# ${r.name}`,
    '',
    `Flutter app code: a Dart AOT snapshot${arch ? ` for ${arch}` : ''}${os ? ` (${os})` : ''}, ${formatBytes(r.size)}.`,
    '',
    `- Dart: ${r.dart ? `${r.dart.version} (${r.dart.channel}, ${r.dart.date}), from ${r.engine ?? 'the engine'}` : r.engine ? `not found in ${r.engine}` : 'unknown (the Flutter engine is not next to this file)'}`,
    r.engineCommit ? `- Flutter engine commit: ${r.engineCommit}` : '',
    r.isolate ? `- Snapshot: ${r.isolate.kind}, version hash ${r.isolate.hash}` : '- Snapshot: no header found',
    r.vm && r.vm.hash !== r.isolate?.hash ? `- VM snapshot version hash: ${r.vm.hash}` : '',
    features.length > 0 ? `- Build features: ${features.join(' ')}` : '',
    features.includes('compressed-pointers') ? '- Compressed pointers: yes' : '',
    r.appPackage ? `- The app's own package: ${r.appPackage}` : '',
    `- Dart libraries named in the snapshot: ${r.libraries.length.toLocaleString('en-US')} (libraries.txt); strings: ${r.strings.toLocaleString('en-US')} (strings.txt)`,
    '',
  ].filter((l, i, all) => l !== '' || all[i - 1] !== '');
  if (r.regions.length > 0) {
    md.push('## Snapshot parts', '', '| Symbol | File offset | Size |', '|---|---|---|');
    for (const g of r.regions) md.push(`| ${g.name} | 0x${g.offset.toString(16)} | ${formatBytes(g.size)} |`);
    md.push('');
  }
  if (r.packages.length > 0) {
    md.push('## Packages', '', 'Dart packages the app\'s code names (from `package:` library URIs), most-named first:', '');
    md.push(r.packages.slice(0, 200).map(([p, n]) => `${p} (${n})`).join(', '), '');
  }
  const own = r.appPackage ? r.libraries.filter((l) => l.startsWith(`package:${r.appPackage}/`)) : [];
  if (own.length > 0) {
    md.push(`## The app's own source files`, '', ...own.slice(0, 500).map((l) => `- ${l}`), '');
  }
  md.push(
    '## What this is',
    '',
    'Flutter release builds compile the app\'s Dart code ahead of time into machine code. The snapshot keeps the names of the app\'s libraries, classes and functions and its strings (unless the app was built with --obfuscate), but no Dart source: what can be read here is the build facts, the library list and the strings.',
    '',
    'Recovering the Dart functions needs blutter (MIT), which reads the snapshot with the Dart VM\'s own code for the exact Dart version the app was built with: it has to be compiled for that version, from the Dart SDK source, before it can read one app. A new Dart release appears every few weeks, each with its own snapshot format, so Decompilator cannot ship one ready-made program for every app; it handles only arm64 apps, and its output is annotated assembly, not Dart. To use it, build it for the Dart version above (https://github.com/worawit/blutter).',
    '',
  );
  if (r.obfuscated) md.push('No Dart library names were found: the app may be obfuscated (--obfuscate).', '');
  return md.join('\n');
}
