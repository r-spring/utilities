import * as zlib from 'node:zlib';
import { UserError } from '../types.js';
import { bufferSource } from '../detect/source.js';
import { matchAt, u32le, utf8 } from '../util/bytes.js';
import { lz4DecompressBlock } from './lz4.js';
import { findElfSymbols, readElfImage, elfSymbolFileRange } from './elfSymbols.js';

/**
 * Managed assemblies of Xamarin.Android, .NET for Android and .NET MAUI apps, in every
 * layout they have been shipped in:
 *
 * - plain `assemblies/*.dll` (Xamarin.Android up to 10);
 * - the same names compressed: "XALZ" + descriptor index + size + an LZ4 block
 *   (Xamarin.Android 11 to .NET 8), or "XAZS" + Zstandard (newest .NET);
 * - assembly store v1 (.NET 6 and 7): `assemblies/assemblies.blob` and
 *   `assemblies.<abi>.blob`, named by `assemblies.manifest`;
 * - assembly store v2 and v3 (.NET 8 and later), names inside the store, also wrapped
 *   in an ELF shared library (`lib/<abi>/libassemblies.<abi>.blob.so`, .NET 9 and 10;
 *   `libassembly-store.so` with an `_assembly_store` symbol, newer);
 * - single assemblies wrapped in ELF (`lib/<abi>/lib_<Name>.dll.so`, `lib-<culture>_…`).
 *
 * Format details follow dotnet/android (MIT): Documentation/project-docs/AssemblyStores.md
 * and tests/Utilities/AssemblyStore/*.cs.
 */

export const STORE_MAGIC = 0x41424158; // "XABA"
export const XALZ_MAGIC = 0x5a4c4158; // "XALZ"
export const XAZS_MAGIC = 0x535a4158; // "XAZS"

/** Largest assembly we agree to expand (the runtime's own limit). */
const MAX_ASSEMBLY = 512 * 1024 * 1024;

export type AssemblyCompression = 'none' | 'lz4' | 'zstd';

export interface DecodedAssembly {
  data: Uint8Array;
  compression: AssemblyCompression;
}

export function isCompressedAssembly(bytes: Uint8Array): boolean {
  const m = u32le(bytes, 0);
  return bytes.length >= 12 && (m === XALZ_MAGIC || m === XAZS_MAGIC);
}

/** Uncompressed size declared by an XALZ / XAZS header. */
export function compressedAssemblyInfo(bytes: Uint8Array): { compression: 'lz4' | 'zstd'; descriptorIndex: number; size: number } | undefined {
  if (!isCompressedAssembly(bytes)) return undefined;
  return { compression: u32le(bytes, 0) === XALZ_MAGIC ? 'lz4' : 'zstd', descriptorIndex: u32le(bytes, 4), size: u32le(bytes, 8) };
}

type ZstdFn = (buf: Uint8Array, opts?: { maxOutputLength?: number }) => Buffer;

function zstdDecompress(): ZstdFn | undefined {
  const fn = (zlib as unknown as { zstdDecompressSync?: ZstdFn }).zstdDecompressSync;
  return typeof fn === 'function' ? fn : undefined;
}

/** Undo XALZ / XAZS compression; anything else is returned as is. */
export function decodeAssembly(bytes: Uint8Array): DecodedAssembly {
  const info = compressedAssemblyInfo(bytes);
  if (!info) return { data: bytes, compression: 'none' };
  if (info.size === 0 || info.size > MAX_ASSEMBLY) throw new UserError(`The compressed assembly declares ${info.size} bytes, which is not plausible.`);
  if (info.compression === 'lz4') return { data: lz4DecompressBlock(bytes, info.size, 12), compression: 'lz4' };
  const zstd = zstdDecompress();
  if (!zstd) {
    throw new UserError(
      `This assembly is compressed with Zstandard (XAZS), which needs Node.js 22.15 or newer; this VS Code runs Node.js ${process.versions.node}.`,
    );
  }
  const out = zstd(bytes.subarray(12), { maxOutputLength: info.size });
  if (out.length !== info.size) throw new UserError(`The Zstandard assembly decodes to ${out.length} bytes, not the ${info.size} declared.`);
  return { data: new Uint8Array(out.buffer, out.byteOffset, out.length), compression: 'zstd' };
}

// ---------------------------------------------------------------------------
// ELF wrappers
// ---------------------------------------------------------------------------

/**
 * The payload of a .NET for Android ELF wrapper: the `_assembly_store` symbol, else the
 * section named "payload". Undefined when the file is not such a wrapper.
 */
export async function elfPayloadRange(bytes: Uint8Array): Promise<{ offset: number; size: number } | undefined> {
  if (!matchAt(bytes, 0, [0x7f, 0x45, 0x4c, 0x46])) return undefined;
  const src = bufferSource(bytes);
  const img = await readElfImage(src);
  if (!img) return undefined;
  const syms = await findElfSymbols(src, img, new Set(['_assembly_store']), { maxSymbols: 100_000 });
  const sym = syms.get('_assembly_store');
  if (sym) {
    const range = elfSymbolFileRange(img, sym, bytes.length);
    if (range && range.size > 0) return range;
  }
  const payload = img.sections.find((s) => s.name === 'payload');
  if (payload && payload.size > 0 && payload.offset + payload.size <= bytes.length) return { offset: payload.offset, size: payload.size };
  return undefined;
}

/** The bytes inside an ELF wrapper, or the bytes themselves when there is no wrapper. */
export async function unwrapElf(bytes: Uint8Array): Promise<{ data: Uint8Array; wrapped: boolean }> {
  const range = await elfPayloadRange(bytes);
  return range ? { data: bytes.subarray(range.offset, range.offset + range.size), wrapped: true } : { data: bytes, wrapped: false };
}

// ---------------------------------------------------------------------------
// Assembly stores
// ---------------------------------------------------------------------------

export interface StoreEntry {
  /** File name with extension and, for satellite assemblies, a culture folder ("fr/App.resources.dll"). */
  name: string | undefined;
  /** Position in the store's descriptor table. */
  index: number;
  data: Uint8Array;
  debug?: Uint8Array | undefined;
  config?: Uint8Array | undefined;
  /** Marked "ignore" in a v3 index: the assembly is not really there. */
  ignored: boolean;
}

export interface AssemblyStore {
  /** 1, 2 or 3. */
  format: number;
  rawVersion: number;
  abi?: string | undefined;
  is64Bit?: boolean | undefined;
  /** v1 only: 0 for the shared store that holds the index. */
  storeId?: number | undefined;
  entries: StoreEntry[];
  /** True when the store sat inside an ELF shared library. */
  wrapped: boolean;
}

const STORE_ABIS: Record<number, string> = { 1: 'arm64-v8a', 2: 'armeabi-v7a', 3: 'x86_64', 4: 'x86' };

/** Names for v1 stores, from `assemblies.manifest`: "<store id>:<index>" -> name. */
export function parseStoreManifest(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (const line of lines.slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const storeId = Number.parseInt(f[2] ?? '', 10);
    const index = Number.parseInt(f[3] ?? '', 10);
    const name = f.slice(4).join(' ');
    if (Number.isFinite(storeId) && Number.isFinite(index) && name) out.set(`${storeId}:${index}`, name);
  }
  return out;
}

function slice(bytes: Uint8Array, offset: number, size: number, what: string): Uint8Array {
  if (offset < 0 || size < 0 || offset + size > bytes.length) {
    throw new UserError(`The assembly store is damaged: ${what} (${size} bytes at ${offset}) lies outside the file.`);
  }
  return bytes.subarray(offset, offset + size);
}

function optional(bytes: Uint8Array, offset: number, size: number): Uint8Array | undefined {
  if (offset === 0 || size === 0 || offset + size > bytes.length) return undefined;
  return bytes.subarray(offset, offset + size);
}

/** Parse an assembly store (raw or inside an ELF wrapper). Throws a UserError when it is not one. */
export async function parseAssemblyStore(file: Uint8Array, manifest?: Map<string, string>): Promise<AssemblyStore> {
  const { data: bytes, wrapped } = await unwrapElf(file);
  if (bytes.length < 20 || u32le(bytes, 0) !== STORE_MAGIC) throw new UserError('This is not a .NET for Android assembly store (no "XABA" header).');
  const rawVersion = u32le(bytes, 4);
  const format = rawVersion & 0xffff;
  if (format === 1) return parseStoreV1(bytes, rawVersion, wrapped, manifest);
  if (format === 2 || format === 3) return parseStoreV2(bytes, rawVersion, wrapped);
  throw new UserError(`Assembly store format ${format} (version 0x${rawVersion.toString(16)}) is newer than Decompilator knows.`);
}

function parseStoreV1(bytes: Uint8Array, rawVersion: number, wrapped: boolean, manifest: Map<string, string> | undefined): AssemblyStore {
  const localCount = u32le(bytes, 8);
  const storeId = u32le(bytes, 16);
  if (localCount > 100_000) throw new UserError(`The assembly store lists ${localCount} assemblies, which is not plausible.`);
  const entries: StoreEntry[] = [];
  for (let i = 0; i < localCount; i++) {
    const o = 20 + i * 24;
    if (o + 24 > bytes.length) throw new UserError('The assembly store is damaged: its table runs past the end of the file.');
    const dataOffset = u32le(bytes, o);
    const dataSize = u32le(bytes, o + 4);
    entries.push({
      name: manifest?.get(`${storeId}:${i}`),
      index: i,
      data: slice(bytes, dataOffset, dataSize, `assembly ${i}`),
      debug: optional(bytes, u32le(bytes, o + 8), u32le(bytes, o + 12)),
      config: optional(bytes, u32le(bytes, o + 16), u32le(bytes, o + 20)),
      ignored: false,
    });
  }
  return { format: 1, rawVersion, storeId, entries, wrapped };
}

function parseStoreV2(bytes: Uint8Array, rawVersion: number, wrapped: boolean): AssemblyStore {
  const entryCount = u32le(bytes, 8);
  const indexCount = u32le(bytes, 12);
  const indexSize = u32le(bytes, 16);
  if (entryCount > 100_000 || indexCount > 400_000) throw new UserError(`The assembly store lists ${entryCount} assemblies, which is not plausible.`);
  const indexStart = 20;
  slice(bytes, indexStart, indexSize, 'the index');
  const ignored = new Set<number>();
  if (indexCount > 0) {
    if (indexSize % indexCount !== 0) throw new UserError('The assembly store index is damaged (its size does not divide by its entry count).');
    const size = indexSize / indexCount;
    const hashSize = size === 9 || size === 8 ? 4 : size === 13 || size === 12 ? 8 : 0;
    if (hashSize === 0) throw new UserError(`The assembly store index uses ${size}-byte entries, which Decompilator does not know.`);
    const hasIgnore = size === 9 || size === 13;
    for (let i = 0; i < indexCount; i++) {
      const o = indexStart + i * size;
      const descriptor = u32le(bytes, o + hashSize);
      if (hasIgnore && (bytes[o + hashSize + 4] ?? 0) !== 0) ignored.add(descriptor);
    }
  }
  const descStart = indexStart + indexSize;
  slice(bytes, descStart, entryCount * 28, 'the descriptor table');
  let p = descStart + entryCount * 28;
  const names: string[] = [];
  for (let i = 0; i < entryCount; i++) {
    const len = u32le(bytes, p);
    if (len > 4096 || p + 4 + len > bytes.length) throw new UserError('The assembly store is damaged: an assembly name runs past the end of the file.');
    names.push(utf8(bytes, p + 4, p + 4 + len));
    p += 4 + len;
  }
  const entries: StoreEntry[] = [];
  for (let i = 0; i < entryCount; i++) {
    const o = descStart + i * 28;
    entries.push({
      name: names[i],
      index: i,
      data: slice(bytes, u32le(bytes, o + 4), u32le(bytes, o + 8), `assembly "${names[i] ?? i}"`),
      debug: optional(bytes, u32le(bytes, o + 12), u32le(bytes, o + 16)),
      config: optional(bytes, u32le(bytes, o + 20), u32le(bytes, o + 24)),
      ignored: ignored.has(i),
    });
  }
  return {
    format: rawVersion & 0xffff,
    rawVersion,
    abi: STORE_ABIS[(rawVersion >>> 16) & 0xff],
    is64Bit: (rawVersion & 0x80000000) !== 0,
    entries,
    wrapped,
  };
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** "lib_Foo.dll.so" -> "Foo.dll"; "lib-fr_Foo.resources.dll.so" -> "fr/Foo.resources.dll". */
export function discreteAssemblyName(fileName: string): string | undefined {
  const m = /^lib_(.+\.(?:dll|exe))\.so$/i.exec(fileName);
  if (m?.[1]) return m[1];
  const s = /^lib-([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)_(.+\.dll)\.so$/i.exec(fileName);
  if (s?.[1] && s[2]) return `${s[1]}/${s[2]}`;
  return undefined;
}

/** A store entry's name with ".dll" (v1 manifests list names without it). */
export function storeEntryFileName(entry: StoreEntry, fallbackPrefix: string): string {
  const name = entry.name ?? `${fallbackPrefix}${String(entry.index).padStart(4, '0')}`;
  return /\.(dll|exe)$/i.test(name) ? name : `${name}.dll`;
}
