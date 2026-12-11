import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { UserError } from '../types.js';
import { resolveInside, sanitizeEntryPath } from '../archive/safePath.js';
import { cString, u16be, u32be, u64be } from '../util/bytes.js';
import { lz4DecompressBlock } from './lz4.js';
import { isUnityVersion } from './unity.js';

/**
 * Unity asset bundles in the UnityFS format (Unity 5.3 and later; the format AssetStudio
 * and AssetRipper read as "BundleFile"): a big-endian header, a block list and a file
 * list ("blocks info", often LZ4-compressed), then the files' bytes cut into blocks that
 * are stored, LZ4- or LZMA-compressed.
 *
 * This lists the files and, when every block is stored or LZ4, unpacks them. The files
 * themselves (serialized objects, .resS / .resource data) are Unity's own formats and
 * are not read here.
 */

export class UnityBundleError extends UserError {}

const COMPRESSION = ['none', 'LZMA', 'LZ4', 'LZ4HC', 'LZHAM'];

export function bundleCompressionName(c: number): string {
  return COMPRESSION[c] ?? `unknown (${c})`;
}

/** Archive flags (UnityFS header). */
const FLAG_COMPRESSION = 0x3f;
const FLAG_INFO_AT_END = 0x80;
const FLAG_PADDING_AT_START = 0x200;

export interface BundleBlock {
  uncompressedSize: number;
  compressedSize: number;
  /** 0 none, 1 LZMA, 2 LZ4, 3 LZ4HC. */
  compression: number;
  /** Where the block's bytes are in the bundle file. */
  at: number;
}

export interface BundleFile {
  /** Offset in the bundle's unpacked data. */
  offset: number;
  size: number;
  flags: number;
  path: string;
}

export interface UnityBundle {
  format: number;
  /** "5.x.x" in most bundles. */
  playerVersion: string;
  /** The Unity version that built it, when it was not stripped. */
  unityVersion: string | undefined;
  infoCompression: number;
  blocks: BundleBlock[];
  files: BundleFile[];
  /** The block data runs past the end of the file. */
  truncated: boolean;
}

type ReadAt = (at: number, length: number) => Promise<Uint8Array>;

/** The newest UnityFS format this reader knows (Unity 2019.4 and later write 7 or 8). */
const MAX_FORMAT = 8;
const MAX_INFO = 64 * 1024 * 1024;

/** Read a UnityFS bundle's header, block list and file list. */
export async function readUnityBundle(read: ReadAt, fileSize: number): Promise<UnityBundle> {
  const head = await read(0, Math.min(fileSize, 1024));
  const sig = cString(head, 0, 16);
  if (sig === 'UnityWeb' || sig === 'UnityRaw' || sig === 'UnityArchive') {
    throw new UnityBundleError(`This is a ${sig} bundle, the format of Unity 5.2 and older. Decompilator recognises it but reads only UnityFS bundles (Unity 5.3 and later).`);
  }
  if (sig !== 'UnityFS') throw new UnityBundleError('This is not a UnityFS asset bundle.');
  let p = 8;
  const format = u32be(head, p);
  p += 4;
  if (format < 6 || format > MAX_FORMAT) throw new UnityBundleError(`This UnityFS bundle has format ${format}; Decompilator reads formats 6 to ${MAX_FORMAT}.`);
  const playerVersion = cString(head, p, 64);
  p += playerVersion.length + 1;
  const engine = cString(head, p, 64);
  p += engine.length + 1;
  p += 8; // the bundle size, as written when it was built
  const infoPacked = u32be(head, p);
  const infoSize = u32be(head, p + 4);
  const flags = u32be(head, p + 8);
  p += 12;
  if (format >= 7) p = align16(p);
  if (p > head.length) throw new UnityBundleError('The bundle header is cut short.');

  const infoCompression = flags & FLAG_COMPRESSION;
  if (infoSize > MAX_INFO || infoPacked > fileSize) throw new UnityBundleError('The bundle\'s file list is larger than the bundle: the file is damaged.');
  let infoAt: number;
  let dataAt: number;
  if (flags & FLAG_INFO_AT_END) {
    infoAt = fileSize - infoPacked;
    dataAt = p;
  } else {
    infoAt = p;
    dataAt = p + infoPacked;
  }
  if (flags & FLAG_PADDING_AT_START) dataAt = align16(dataAt);
  if (infoAt < p) throw new UnityBundleError('The bundle\'s file list overlaps its header: the file is damaged.');

  const packed = await read(infoAt, infoPacked);
  let info: Uint8Array;
  if (infoCompression === 0) info = packed;
  else if (infoCompression === 2 || infoCompression === 3) info = lz4DecompressBlock(packed, infoSize);
  else {
    throw new UnityBundleError(
      `The bundle's file list is ${bundleCompressionName(infoCompression)}-compressed; Decompilator unpacks only stored and LZ4 file lists, so it cannot list this bundle.`,
    );
  }

  const need = (q: number, n: number): void => {
    if (q + n > info.length) throw new UnityBundleError('The bundle\'s file list is cut short: the file is damaged.');
  };
  let q = 16; // hash of the unpacked data
  need(q, 4);
  const blockCount = u32be(info, q);
  q += 4;
  need(q, blockCount * 10);
  const blocks: BundleBlock[] = [];
  let at = dataAt;
  for (let i = 0; i < blockCount; i++) {
    const block = { uncompressedSize: u32be(info, q), compressedSize: u32be(info, q + 4), compression: u16be(info, q + 8) & FLAG_COMPRESSION, at };
    blocks.push(block);
    at += block.compressedSize;
    q += 10;
  }
  need(q, 4);
  const fileCount = u32be(info, q);
  q += 4;
  need(q, fileCount * 21);
  const files: BundleFile[] = [];
  const total = blocks.reduce((n, b) => n + b.uncompressedSize, 0);
  for (let i = 0; i < fileCount; i++) {
    need(q, 20);
    const offset = u64be(info, q);
    const size = u64be(info, q + 8);
    const fileFlags = u32be(info, q + 16);
    q += 20;
    let e = q;
    while (e < info.length && info[e] !== 0) e++;
    if (e >= info.length) throw new UnityBundleError('The bundle\'s file list is cut short: the file is damaged.');
    const name = Buffer.from(info.buffer, info.byteOffset + q, e - q).toString('utf8');
    q = e + 1;
    if (offset + size > total) throw new UnityBundleError(`"${name}" in the bundle runs past the end of its data: the file is damaged.`);
    files.push({ offset, size, flags: fileFlags, path: name });
  }
  return {
    format,
    playerVersion,
    // Bundles built with the version stripped say 0.0.0.
    unityVersion: isUnityVersion(engine) && !/^0\.0\.0/.test(engine) ? engine : undefined,
    infoCompression,
    blocks,
    files,
    truncated: at > fileSize,
  };
}

function align16(n: number): number {
  return (n + 15) & ~15;
}

/** Why the files cannot be unpacked, or undefined when they can. */
export function whyNotUnpacked(b: UnityBundle): string | undefined {
  if (b.truncated) return 'the bundle is cut short: its data runs past the end of the file';
  const other = [...new Set(b.blocks.filter((x) => ![0, 2, 3].includes(x.compression)).map((x) => bundleCompressionName(x.compression)))];
  if (other.length > 0) return `its data is ${other.join(' and ')}-compressed, and Decompilator unpacks only stored and LZ4 data`;
  return undefined;
}

/** The output path of each file in the bundle, sanitised and unique ("/" separated). */
export function bundleFileNames(files: readonly BundleFile[]): string[] {
  const used = new Set<string>();
  return files.map((f, i) => {
    const clean = sanitizeEntryPath(f.path.replace(/^archive:\/+/i, ''));
    let name = clean.ok ? clean.path : `file-${i + 1}`;
    const base = name;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}~${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

const MAX_BLOCK = 512 * 1024 * 1024;

/**
 * Unpack every file of the bundle under `dir`, one block at a time. Call only when
 * `whyNotUnpacked` returns undefined.
 */
export async function unpackUnityBundle(read: ReadAt, b: UnityBundle, dir: string, names: readonly string[], signal: AbortSignal): Promise<void> {
  const handles = new Map<number, fs.FileHandle>();
  const open = async (i: number): Promise<fs.FileHandle> => {
    let h = handles.get(i);
    if (!h) {
      const file = resolveInside(dir, names[i] ?? `file-${i + 1}`);
      await fs.mkdir(path.dirname(file), { recursive: true });
      h = await fs.open(file, 'w');
      handles.set(i, h);
    }
    return h;
  };
  try {
    // Every file is created, empty ones too.
    for (let i = 0; i < b.files.length; i++) await open(i);
    let pos = 0;
    for (const block of b.blocks) {
      if (signal.aborted) throw new UserError('Cancelled.');
      const end = pos + block.uncompressedSize;
      const overlapping = b.files.map((f, i) => ({ f, i })).filter(({ f }) => f.size > 0 && f.offset < end && f.offset + f.size > pos);
      if (overlapping.length > 0) {
        if (block.uncompressedSize > MAX_BLOCK || block.compressedSize > MAX_BLOCK) throw new UnityBundleError('A block of this bundle is larger than 512 MB; Decompilator does not unpack it.');
        const raw = await read(block.at, block.compressedSize);
        if (raw.length < block.compressedSize) throw new UnityBundleError('The bundle is cut short.');
        const data = block.compression === 0 ? raw.subarray(0, block.uncompressedSize) : lz4DecompressBlock(raw, block.uncompressedSize);
        if (data.length < block.uncompressedSize) throw new UnityBundleError('A stored block of the bundle is shorter than its declared size.');
        for (const { f, i } of overlapping) {
          const from = Math.max(f.offset, pos);
          const to = Math.min(f.offset + f.size, end);
          const h = await open(i);
          await h.write(data, from - pos, to - from, from - f.offset);
        }
      }
      pos = end;
    }
  } finally {
    await Promise.all([...handles.values()].map((h) => h.close()));
  }
}

/** A plain description of what one file in a bundle holds, from its name. */
export function bundleFileKind(name: string): string {
  const base = name.split('/').pop() ?? name;
  if (/\.resS$/i.test(base)) return 'streamed data of textures and meshes';
  if (/\.resource$/i.test(base)) return 'audio or video data';
  if (/\.(sharedAssets|assets)$/i.test(base) || /^(CAB-|BuildPlayer-|level\d+$|sharedassets\d+)/i.test(base) || !base.includes('.')) {
    return 'serialized Unity objects (textures, meshes, prefabs, scenes, script data)';
  }
  return '';
}
