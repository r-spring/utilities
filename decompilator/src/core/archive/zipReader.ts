import type { ByteSource } from '../detect/source.js';
import { has, lastIndexOfBytes, matchAt, toBuffer, u16le, u32le, u64le } from '../util/bytes.js';
import { UserError } from '../types.js';

/**
 * ZIP central-directory reader. Works on archives with data in front of them
 * (self-extracting EXEs, CRX files): the prefix length is worked out from where
 * the central directory really is versus where the archive says it is.
 */

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  /** Absolute offset of the local header in the file (prefix already added). */
  localHeaderOffset: number;
  isDirectory: boolean;
  encrypted: boolean;
  isSymlink: boolean;
  /** Unix permission bits when the archive was made on Unix, else 0. */
  unixMode: number;
}

export interface ZipDirectory {
  entries: ZipEntry[];
  /** Bytes of foreign data in front of the archive (0 for a plain .zip). */
  prefixLength: number;
  centralDirectoryOffset: number;
  zip64: boolean;
}

export class ZipFormatError extends UserError {}

/** The archive lists more entries than the caller allows. */
export class ZipEntryCountError extends ZipFormatError {}

const EOCD = [0x50, 0x4b, 0x05, 0x06] as const;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;

export interface ReadZipOptions {
  /** Refuse archives with more entries than this. */
  maxEntries?: number | undefined;
  /** Refuse central directories larger than this many bytes. */
  maxDirectoryBytes?: number | undefined;
}

/** Returns undefined when there is no ZIP end record; throws ZipFormatError when one exists but is broken. */
export async function readZipDirectory(src: ByteSource, opts: ReadZipOptions = {}): Promise<ZipDirectory | undefined> {
  const maxEntries = opts.maxEntries ?? 1_000_000;
  const maxDirectoryBytes = opts.maxDirectoryBytes ?? 256 * 1024 * 1024;
  if (src.size < EOCD_SIZE) return undefined;

  const tailLen = Math.min(src.size, EOCD_SIZE + MAX_COMMENT);
  const tailStart = src.size - tailLen;
  const tail = await src.read(tailStart, tailLen);

  // Search backwards for an end record whose comment length fits the file.
  let pos = -1;
  let search = tail;
  for (;;) {
    const i = lastIndexOfBytes(search, Uint8Array.from(EOCD));
    if (i < 0) break;
    if (i + EOCD_SIZE <= tail.length && i + EOCD_SIZE + u16le(tail, i + 20) <= tail.length) {
      pos = i;
      break;
    }
    search = tail.subarray(0, i);
  }
  if (pos < 0) return undefined;

  const eocdAbs = tailStart + pos;
  let totalEntries = u16le(tail, pos + 10);
  let cdSize = u32le(tail, pos + 12);
  let cdOffset = u32le(tail, pos + 16);
  let cdEnd = eocdAbs;
  let zip64 = false;

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = eocdAbs - 20;
    const loc = await src.read(locator, 20);
    if (matchAt(loc, 0, [0x50, 0x4b, 0x06, 0x07])) {
      // The record normally sits right before the locator (56 bytes); fall back to the stated offset.
      let recAbs = locator - 56;
      let rec = await src.read(recAbs, 56);
      if (!matchAt(rec, 0, [0x50, 0x4b, 0x06, 0x06])) {
        recAbs = u64le(loc, 8);
        rec = await src.read(recAbs, 56);
      }
      if (matchAt(rec, 0, [0x50, 0x4b, 0x06, 0x06])) {
        zip64 = true;
        totalEntries = u64le(rec, 32);
        cdSize = u64le(rec, 40);
        cdOffset = u64le(rec, 48);
        cdEnd = recAbs;
      }
    }
  }

  const actualCdStart = cdEnd - cdSize;
  const prefixLength = actualCdStart - cdOffset;
  if (actualCdStart < 0 || prefixLength < 0) {
    throw new ZipFormatError('The ZIP central directory points outside the file; the archive is damaged or truncated.');
  }
  if (totalEntries > maxEntries) {
    throw new ZipEntryCountError(
      `The archive lists ${totalEntries.toLocaleString('en-US')} entries; the limit is ${maxEntries.toLocaleString('en-US')}.`,
    );
  }
  if (cdSize > maxDirectoryBytes) {
    throw new ZipFormatError(`The archive's central directory is ${cdSize} bytes, more than the limit.`);
  }

  const cd = await src.read(actualCdStart, cdSize);
  if (totalEntries > 0 && !matchAt(cd, 0, [0x50, 0x4b, 0x01, 0x02])) {
    throw new ZipFormatError('The ZIP central directory is not where the end record says; the archive is damaged.');
  }

  const entries: ZipEntry[] = [];
  let o = 0;
  for (let i = 0; i < totalEntries; i++) {
    if (!has(cd, o, 46) || !matchAt(cd, o, [0x50, 0x4b, 0x01, 0x02])) break;
    const madeBy = u16le(cd, o + 4);
    const flags = u16le(cd, o + 8);
    const method = u16le(cd, o + 10);
    const crc = u32le(cd, o + 16);
    let compressedSize = u32le(cd, o + 20);
    let uncompressedSize = u32le(cd, o + 24);
    const nameLen = u16le(cd, o + 28);
    const extraLen = u16le(cd, o + 30);
    const commentLen = u16le(cd, o + 32);
    const externalAttrs = u32le(cd, o + 38);
    let localOffset = u32le(cd, o + 42);
    const nameBytes = cd.subarray(o + 46, o + 46 + nameLen);
    const extra = cd.subarray(o + 46 + nameLen, o + 46 + nameLen + extraLen);
    let name = decodeName(nameBytes, (flags & 0x800) !== 0);

    // Extra fields: ZIP64 sizes (0x0001) and the Info-ZIP Unicode path (0x7075).
    let e = 0;
    while (e + 4 <= extra.length) {
      const id = u16le(extra, e);
      const len = u16le(extra, e + 2);
      const body = extra.subarray(e + 4, e + 4 + len);
      if (id === 0x0001) {
        let p = 0;
        if (uncompressedSize === 0xffffffff && p + 8 <= body.length) {
          uncompressedSize = u64le(body, p);
          p += 8;
        }
        if (compressedSize === 0xffffffff && p + 8 <= body.length) {
          compressedSize = u64le(body, p);
          p += 8;
        }
        if (localOffset === 0xffffffff && p + 8 <= body.length) {
          localOffset = u64le(body, p);
        }
      } else if (id === 0x7075 && body.length > 5 && body[0] === 1) {
        name = toBuffer(body.subarray(5)).toString('utf8');
      }
      e += 4 + len;
    }

    const unixMode = (madeBy >> 8) === 3 ? externalAttrs >>> 16 : 0;
    entries.push({
      name,
      method,
      flags,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: localOffset + prefixLength,
      isDirectory: name.endsWith('/') || name.endsWith('\\'),
      encrypted: (flags & 0x1) !== 0,
      isSymlink: (unixMode & 0o170000) === 0o120000,
      unixMode,
    });
    o += 46 + nameLen + extraLen + commentLen;
  }

  return { entries, prefixLength, centralDirectoryOffset: actualCdStart, zip64 };
}

/** Offset of an entry's data, read from its local header. */
export async function entryDataOffset(src: ByteSource, entry: ZipEntry): Promise<number> {
  const h = await src.read(entry.localHeaderOffset, 30);
  if (!matchAt(h, 0, [0x50, 0x4b, 0x03, 0x04])) {
    throw new ZipFormatError(`The local header of "${entry.name}" is missing; the archive is damaged.`);
  }
  return entry.localHeaderOffset + 30 + u16le(h, 26) + u16le(h, 28);
}

const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

/** ZIP names are UTF-8 when flagged (or when they decode cleanly), otherwise IBM code page 437. */
export function decodeName(bytes: Uint8Array, utf8Flag: boolean): string {
  const buf = toBuffer(bytes);
  if (utf8Flag || bytes.every((b) => b < 0x80)) return buf.toString('utf8');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    let s = '';
    for (const b of bytes) s += b < 0x80 ? String.fromCharCode(b) : (CP437_HIGH[b - 0x80] ?? '?');
    return s;
  }
}
