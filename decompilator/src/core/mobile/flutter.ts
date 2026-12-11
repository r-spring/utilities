import { indexOfBytes, u32le, u64le } from '../util/bytes.js';

/**
 * Flutter apps: the Dart AOT snapshot in libapp.so (Android) or App.framework/App (iOS),
 * and the Dart version of the engine in libflutter.so / Flutter.framework.
 *
 * Snapshot header (dart-lang/sdk runtime/vm/snapshot.h, BSD-3-Clause): u32 magic
 * 0xdcdcf5f5, i64 length, i64 kind, then 32 characters of version hash and a
 * NUL-terminated list of features ("product no-dwarf_stack_traces_mode ... arm64 android").
 */

export const DART_SNAPSHOT_MAGIC = 0xdcdcf5f5;

/**
 * Until Dart removed its VM isolate (dart-lang/sdk d36adbacaf, May 2026) an app carried a VM
 * and an isolate snapshot; since then it carries one, under `_kDartSnapshotData`/`Text`.
 */
export const DART_SNAPSHOT_SYMBOLS = [
  '_kDartVmSnapshotData',
  '_kDartVmSnapshotInstructions',
  '_kDartIsolateSnapshotData',
  '_kDartIsolateSnapshotInstructions',
  '_kDartSnapshotData',
  '_kDartSnapshotText',
] as const;

/** `vm-and-isolate`: two snapshots (older SDKs). `single`: one snapshot (newer SDKs). */
export type DartSnapshotLayout = 'vm-and-isolate' | 'single';

/** Snapshot::Kind numbers. The same change dropped kFullCore, so the numbers after it moved. */
const KINDS: Record<DartSnapshotLayout, readonly string[]> = {
  'vm-and-isolate': ['full', 'full-core', 'full-jit', 'full-aot'],
  single: ['full', 'full-jit', 'full-aot', 'module'],
};

/** The layout from the snapshot symbols found, else from how many snapshot headers the file holds. */
export function dartSnapshotLayout(symbols: Iterable<string>, headersFound: number): DartSnapshotLayout {
  const names = [...symbols];
  if (names.includes('_kDartSnapshotData')) return 'single';
  if (names.some((n) => n.startsWith('_kDartVm') || n.startsWith('_kDartIsolate'))) return 'vm-and-isolate';
  return headersFound === 1 ? 'single' : 'vm-and-isolate';
}

export interface DartSnapshotHeader {
  length: number;
  kind: string;
  /** Snapshot version hash: changes with every Dart SDK release that changes the format. */
  hash: string;
  features: string;
}

export function readDartSnapshotHeader(b: Uint8Array, at = 0, layout: DartSnapshotLayout = 'vm-and-isolate'): DartSnapshotHeader | undefined {
  if (b.length < at + 53 || u32le(b, at) !== DART_SNAPSHOT_MAGIC) return undefined;
  const length = u64le(b, at + 4);
  const kind = u64le(b, at + 12);
  const hash = Buffer.from(b.buffer, b.byteOffset + at + 20, 32).toString('latin1');
  if (!/^[0-9a-f]{32}$/.test(hash) || kind > 10) return undefined;
  let end = at + 52;
  while (end < b.length && end < at + 52 + 1024 && b[end] !== 0) end++;
  const features = Buffer.from(b.buffer, b.byteOffset + at + 52, end - (at + 52)).toString('latin1');
  return { length, kind: KINDS[layout][kind] ?? `kind ${kind}`, hash, features };
}

/** Every snapshot header in a binary, found by its magic number. */
export function findDartSnapshots(b: Uint8Array, max = 8, layout: DartSnapshotLayout = 'vm-and-isolate'): { offset: number; header: DartSnapshotHeader }[] {
  const out: { offset: number; header: DartSnapshotHeader }[] = [];
  const magic = Uint8Array.of(0xf5, 0xf5, 0xdc, 0xdc);
  for (let i = indexOfBytes(b, magic); i >= 0 && out.length < max; i = indexOfBytes(b, magic, i + 1)) {
    const header = readDartSnapshotHeader(b, i, layout);
    if (header) out.push({ offset: i, header });
  }
  return out;
}

export interface DartVersion {
  version: string;
  channel: string;
  date: string;
  platform: string;
}

/** "3.5.4 (stable) (Wed Oct 16 16:27:11 2024 +0000) on "android_arm64"" from the engine. */
export function dartVersionFromEngine(b: Uint8Array): DartVersion | undefined {
  const text = Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');
  const m = /(\d+\.\d+\.\d+(?:-[\w.]+)?) \((stable|beta|dev|main|be)\) \(([^)\n]{8,60})\) on "([\w-]+)"/.exec(text);
  return m ? { version: m[1] ?? '', channel: m[2] ?? '', date: m[3] ?? '', platform: m[4] ?? '' } : undefined;
}

/** The Flutter engine's commit (a 40-character hash next to the Dart version). */
export function flutterEngineCommit(b: Uint8Array): string | undefined {
  const text = Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');
  // Engine builds embed their revision as a NUL-terminated 40-hex string; take the first that
  // is followed by the Dart version string within a few kilobytes of it.
  const re = /\0([0-9a-f]{40})\0/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const around = text.slice(Math.max(0, m.index - 4096), m.index + 4096);
    if (/\d+\.\d+\.\d+(?:-[\w.]+)? \((stable|beta|dev|main)\)/.test(around)) return m[1];
  }
  return undefined;
}

/** Printable ASCII runs of at least `min` characters, at most `max` of them. */
export function printableStrings(b: Uint8Array, start: number, end: number, min = 4, max = 200_000): string[] {
  const out: string[] = [];
  let run = -1;
  const stop = Math.min(end, b.length);
  for (let i = Math.max(0, start); i <= stop; i++) {
    const c = i < stop ? (b[i] ?? 0) : 0;
    const printable = (c >= 0x20 && c < 0x7f) || c === 0x09;
    if (printable) {
      if (run < 0) run = i;
      continue;
    }
    if (run >= 0 && i - run >= min) {
      out.push(Buffer.from(b.buffer, b.byteOffset + run, Math.min(i - run, 4096)).toString('latin1'));
      if (out.length >= max) break;
    }
    run = -1;
  }
  return out;
}

/** "package:" names in a list of strings, with how often each appears. */
export function dartPackages(strings: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const s of strings) {
    for (const m of s.matchAll(/package:([a-z_][a-z0-9_]*)\//g)) {
      const name = m[1] ?? '';
      out.set(name, (out.get(name) ?? 0) + 1);
    }
  }
  return out;
}
