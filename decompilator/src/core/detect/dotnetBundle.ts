import type { ByteSource } from './source.js';
import { u32le, u64le } from '../util/bytes.js';

/**
 * .NET application hosts and single-file bundles (PE, ELF or Mach-O).
 *
 * Every .NET app host carries a 32-byte marker (the SHA-256 of ".net core bundle")
 * right after an 8-byte field holding the bundle header's offset: 0 for a plain
 * launcher, the header position for a single-file bundle. Layout from
 * dotnet/runtime src/installer/managed/Microsoft.NET.HostModel/Bundle/Manifest.cs.
 */

export const BUNDLE_SIGNATURE = Uint8Array.from([
  0x8b, 0x12, 0x02, 0xb9, 0x6a, 0x61, 0x20, 0x38, 0x72, 0x7b, 0x93, 0x02, 0x14, 0xd7, 0xa0, 0x32, 0x13, 0xf5, 0xb9, 0xe6, 0xef, 0xae, 0x33,
  0x18, 0xee, 0x3b, 0x2d, 0xce, 0x24, 0xb3, 0x6a, 0xae,
]);

export const BUNDLE_FILE_TYPES = ['unknown', 'assembly', 'native', 'deps.json', 'runtimeconfig.json', 'symbols'] as const;

export interface BundleEntry {
  path: string;
  offset: number;
  size: number;
  compressedSize: number;
  type: (typeof BUNDLE_FILE_TYPES)[number];
}

export interface DotnetHostInfo {
  /** False for a plain app host (the code is in a .dll next to it). */
  bundle: boolean;
  version?: string | undefined;
  entries?: BundleEntry[] | undefined;
  /** "App" from App.deps.json / App.runtimeconfig.json. */
  appName?: string | undefined;
  selfContained?: boolean | undefined;
  compressed?: boolean | undefined;
}

const CHUNK = 4 * 1024 * 1024;

/** Find the host marker in the first `limit` bytes and read the bundle manifest it points to. */
export async function readDotnetHost(src: ByteSource, limit: number): Promise<DotnetHostInfo | undefined> {
  const end = Math.min(src.size, limit);
  const sig = Buffer.from(BUNDLE_SIGNATURE);
  for (let start = 0; start < end; start += CHUNK - 64) {
    const chunk = Buffer.from(await src.read(start, Math.min(CHUNK, end - start)));
    let i = chunk.indexOf(sig);
    while (i >= 0) {
      if (i >= 8) {
        const offset = u64le(chunk, i - 8);
        if (offset === 0) return { bundle: false };
        if (offset > 0 && offset < src.size) {
          const info = await readManifest(src, offset);
          if (info) return info;
        }
      }
      i = chunk.indexOf(sig, i + 1);
    }
    if (start + CHUNK >= end) break;
  }
  return undefined;
}

class Reader {
  o = 0;
  constructor(private readonly b: Uint8Array) {}
  ok(n: number): boolean {
    return this.o + n <= this.b.length;
  }
  u8(): number {
    return this.b[this.o++] ?? 0;
  }
  u32(): number {
    const v = u32le(this.b, this.o);
    this.o += 4;
    return v;
  }
  i64(): number {
    const v = u64le(this.b, this.o);
    this.o += 8;
    return v;
  }
  /** .NET BinaryWriter string: 7-bit encoded length, then UTF-8. */
  str(): string | undefined {
    let len = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      if (!this.ok(1)) return undefined;
      const byte = this.u8();
      len |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
    }
    if (len > 4096 || !this.ok(len)) return undefined;
    const s = Buffer.from(this.b.buffer, this.b.byteOffset + this.o, len).toString('utf8');
    this.o += len;
    return s;
  }
}

async function readManifest(src: ByteSource, offset: number): Promise<DotnetHostInfo | undefined> {
  const head = await src.read(offset, 1024 * 1024);
  const r = new Reader(head);
  if (!r.ok(12)) return undefined;
  const major = r.u32();
  const minor = r.u32();
  const count = r.u32();
  if (major < 1 || major > 20 || count === 0 || count > 100_000) return undefined;
  if (r.str() === undefined) return undefined;
  if (major >= 2) {
    // deps.json and runtimeconfig.json offsets and sizes, then flags.
    if (!r.ok(40)) return undefined;
    for (let k = 0; k < 5; k++) r.i64();
  }
  const entries: BundleEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (!r.ok(major >= 6 ? 25 : 17)) break;
    const off = r.i64();
    const size = r.i64();
    const compressedSize = major >= 6 ? r.i64() : 0;
    const type = BUNDLE_FILE_TYPES[r.u8()] ?? 'unknown';
    const path = r.str();
    if (path === undefined) break;
    entries.push({ path, offset: off, size, compressedSize, type });
  }
  if (entries.length === 0) return undefined;
  const deps = entries.find((e) => e.type === 'deps.json' || e.type === 'runtimeconfig.json');
  const appName = deps?.path.replace(/\.(deps|runtimeconfig)\.json$/i, '');
  return {
    bundle: true,
    version: `${major}.${minor}`,
    entries,
    appName,
    selfContained: entries.some((e) => /(^|\/)System\.Private\.CoreLib\.dll$/i.test(e.path)),
    compressed: entries.some((e) => e.compressedSize > 0),
  };
}
