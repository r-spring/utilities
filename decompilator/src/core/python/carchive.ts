import { createReadStream, createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { PassThrough, type Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as zlib from 'node:zlib';
import type { ByteSource } from '../detect/source.js';
import type { LimitTracker } from '../archive/limits.js';
import { cString, has, toBuffer, u32be } from '../util/bytes.js';
import { versionFromPyvers } from './pyc.js';

/**
 * PyInstaller's CArchive ("PKG"): the archive appended to (or embedded in) the
 * bootloader. Read from the end: a cookie names where the archive starts and where
 * its table of contents is.
 *
 *   cookie, PyInstaller 2.1 to 6.x (88 bytes, big-endian):
 *     magic "MEI\x0c\x0b\x0a\x0b\x0e", archive length (to the cookie's end),
 *     TOC offset, TOC length, Python version (27, 36 or 308, 312), Python library name[64]
 *   cookie, PyInstaller 2.0 and older (24 bytes): the same without the library name
 *   TOC entry: entry length, offset, stored length, unpacked length, zlib flag,
 *     type code, NUL-padded UTF-8 name
 *
 * The archive is usually at the very end of the file, but not always: a code
 * signature can follow it (macOS, Windows), and on Linux it can sit in an ELF
 * section. The cookie is found by scanning backwards and checking every candidate,
 * because the bootloader itself contains the magic as a constant.
 */

export const COOKIE_MAGIC = Uint8Array.from([0x4d, 0x45, 0x49, 0x0c, 0x0b, 0x0a, 0x0b, 0x0e]);
const COOKIE_NEW = 88;
const COOKIE_OLD = 24;
const TOC_ENTRY = 18;

export interface CArchiveCookie {
  /** File offset of the magic. */
  offset: number;
  /** 88 for PyInstaller 2.1 and later, 24 for 2.0 and older. */
  size: 24 | 88;
  /** File offset where the archive starts; TOC and entry offsets count from here. */
  start: number;
  /** From `start` to the end of the cookie. */
  length: number;
  tocOffset: number;
  tocLength: number;
  pyvers: number;
  pythonLibrary: string | undefined;
}

export interface CArchiveEntry {
  name: string;
  /** Relative to the archive start. */
  offset: number;
  /** Bytes stored in the archive. */
  length: number;
  uncompressedLength: number;
  compressed: boolean;
  /**
   * s: script (entry point, bare code object); m/M: module/package (bootstrap);
   * z: PYZ archive; Z: zip file; b: binary; x: data; o: runtime option;
   * d: dependency in another archive; l: splash screen; n: symbolic link.
   */
  typecode: string;
}

export interface CArchive {
  cookie: CArchiveCookie;
  entries: CArchiveEntry[];
  /** Runtime options ('o' entries), e.g. "pyi-contents-directory _internal". */
  options: string[];
  /** Entries that were skipped and why. */
  problems: string[];
}

function i32be(b: Uint8Array, o: number): number {
  return u32be(b, o) | 0;
}

/** Checks a candidate cookie at `at` in `buf` (whose first byte is file offset `bufOffset`). */
export function parseCookie(buf: Uint8Array, at: number, bufOffset: number): CArchiveCookie | undefined {
  const offset = bufOffset + at;
  const check = (size: 24 | 88, pythonLibrary: string | undefined): CArchiveCookie | undefined => {
    const length = u32be(buf, at + 8);
    const tocOffset = i32be(buf, at + 12);
    const tocLength = i32be(buf, at + 16);
    const pyvers = i32be(buf, at + 20);
    const start = offset + size - length;
    if (length < size || start < 0) return undefined;
    if (tocOffset < 0 || tocLength < 0 || tocOffset + tocLength > length - size) return undefined;
    if (!versionFromPyvers(pyvers)) return undefined;
    return { offset, size, start, length, tocOffset, tocLength, pyvers, pythonLibrary };
  };
  if (has(buf, at, COOKIE_NEW)) {
    const lib = cString(buf, at + 24, 64);
    if (/python/i.test(lib) && /^[\x20-\x7e]+$/.test(lib)) {
      const c = check(COOKIE_NEW, lib);
      if (c) return c;
    }
  }
  return has(buf, at, COOKIE_OLD) ? check(COOKIE_OLD, undefined) : undefined;
}

export interface FindCookieOptions {
  /** A file offset where detection already saw the cookie. Tried first. */
  hint?: number | undefined;
  /** How far back from the end to scan. Default: 256 MB. */
  maxScanBytes?: number | undefined;
}

/** The archive cookie nearest the end of the file that describes a valid archive. */
export async function findCookie(src: ByteSource, opts: FindCookieOptions = {}): Promise<CArchiveCookie | undefined> {
  if (opts.hint !== undefined && opts.hint >= 0) {
    const c = parseCookie(await src.read(opts.hint, COOKIE_NEW), 0, opts.hint);
    if (c && c.offset + c.size <= src.size) return c;
  }
  const chunk = 1024 * 1024;
  const floor = Math.max(0, src.size - (opts.maxScanBytes ?? 256 * 1024 * 1024));
  const needle = toBuffer(COOKIE_MAGIC);
  // Candidates start in [start, end); each read reaches a full cookie past `end`.
  let end = src.size;
  while (end > floor) {
    const start = Math.max(floor, end - chunk);
    const buf = toBuffer(await src.read(start, end - start + COOKIE_NEW));
    let i = buf.lastIndexOf(needle, end - start - 1);
    while (i >= 0) {
      const c = parseCookie(buf, i, start);
      if (c && c.offset + c.size <= src.size) return c;
      i = i > 0 ? buf.lastIndexOf(needle, i - 1) : -1;
    }
    end = start;
  }
  return undefined;
}

/** Parse the table of contents. Entries pointing outside the archive are dropped with a note. */
export function parseToc(toc: Uint8Array, archiveLength: number): Omit<CArchive, 'cookie'> {
  const entries: CArchiveEntry[] = [];
  const options: string[] = [];
  const problems: string[] = [];
  const decoder = new TextDecoder('utf-8');
  let pos = 0;
  while (pos + TOC_ENTRY <= toc.length) {
    const entryLength = i32be(toc, pos);
    if (entryLength < TOC_ENTRY || pos + entryLength > toc.length) {
      problems.push(`The table of contents is damaged after ${entries.length} entries.`);
      break;
    }
    const offset = u32be(toc, pos + 4);
    const length = u32be(toc, pos + 8);
    const uncompressedLength = u32be(toc, pos + 12);
    const compressed = (toc[pos + 16] ?? 0) !== 0;
    const typecode = String.fromCharCode(toc[pos + 17] ?? 0x3f);
    const raw = toc.subarray(pos + TOC_ENTRY, pos + entryLength);
    const nul = raw.indexOf(0);
    const name = decoder.decode(nul >= 0 ? raw.subarray(0, nul) : raw);
    pos += entryLength;
    if (typecode === 'o') {
      options.push(name);
      continue;
    }
    if (offset + length > archiveLength) {
      problems.push(`"${name}" points outside the archive and was skipped.`);
      continue;
    }
    entries.push({ name, offset, length, uncompressedLength, compressed, typecode });
  }
  return { entries, options, problems };
}

export async function readCArchive(src: ByteSource, opts: FindCookieOptions = {}): Promise<CArchive | undefined> {
  const cookie = await findCookie(src, opts);
  if (!cookie) return undefined;
  const toc = await src.read(cookie.start + cookie.tocOffset, cookie.tocLength);
  if (toc.length < cookie.tocLength) return undefined;
  return { cookie, ...parseToc(toc, cookie.length) };
}

/** A view of part of another source (a PYZ inside the archive). */
export function subSource(src: ByteSource, start: number, length: number): ByteSource {
  const size = Math.max(0, Math.min(length, src.size - start));
  return {
    size,
    read: (offset, len) =>
      offset < 0 || offset >= size || len <= 0 ? Promise.resolve(new Uint8Array(0)) : src.read(start + offset, Math.min(len, size - offset)),
    close: () => Promise.resolve(),
  };
}

/** An entry's contents in memory, unpacked. For scripts and modules; refuses more than `maxBytes`. */
export async function readEntry(src: ByteSource, archive: CArchive, entry: CArchiveEntry, maxBytes = 64 * 1024 * 1024): Promise<Uint8Array> {
  if (entry.length > maxBytes || entry.uncompressedLength > maxBytes) {
    throw new Error(`"${entry.name}" is larger than ${maxBytes} bytes`);
  }
  const raw = await src.read(archive.cookie.start + entry.offset, entry.length);
  if (raw.length < entry.length) throw new Error(`"${entry.name}" is cut off`);
  if (!entry.compressed) return raw;
  return new Uint8Array(zlib.inflateSync(raw, { maxOutputLength: maxBytes }));
}

/**
 * Stream an entry from the file on disk to `target`, unpacking it, with the run's
 * limits applied (size, ratio, total). For binaries and data files of any size.
 */
export async function extractEntry(
  filePath: string,
  archive: CArchive,
  entry: CArchiveEntry,
  target: string,
  tracker: LimitTracker,
  signal?: AbortSignal,
): Promise<void> {
  if (entry.length === 0) {
    await writeFile(target, new Uint8Array(0), { flag: 'wx' });
    return;
  }
  const start = archive.cookie.start + entry.offset;
  const input = createReadStream(filePath, { start, end: start + entry.length - 1 });
  const decoder: Transform = entry.compressed ? zlib.createInflate() : new PassThrough();
  const meter = tracker.meter(entry.name, entry.length, entry.compressed ? entry.uncompressedLength : entry.length);
  const output = createWriteStream(target, { flags: 'wx' });
  await pipeline(input, decoder, meter, output, signal ? { signal } : {});
}
