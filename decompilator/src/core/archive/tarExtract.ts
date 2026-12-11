import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { once } from 'node:events';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { UserError, errorMessage } from '../types.js';
import { formatBytes } from '../util/bytes.js';
import { DEFAULT_LIMITS, LimitError, type ExtractLimits } from './limits.js';
import { OutputTree } from './outputTree.js';
import type { ExtractOptions, ExtractResult } from './zipExtract.js';
import { XzDecodeStream } from './xz.js';

/**
 * Streaming tar reader (ustar, GNU long names, pax headers), for `.tar` and
 * `.tar.gz`. Nothing is read into memory beyond one block at a time.
 *
 * Safety: entry names go through the same checks as ZIP entries (no `..`, no
 * absolute paths, no device names). Links are never created: a symbolic or hard link
 * to a file inside the archive becomes a copy of that file, anything else is skipped.
 * Devices and FIFOs are skipped. Limits on total size, file count, one file's size
 * and the compression ratio apply as for ZIP.
 */

export class TarFormatError extends UserError {}

export interface TarExtractOptions extends ExtractOptions {
  /** `.tar.gz` (default) or plain `.tar`. Ignored when `compression` is set. */
  gzip?: boolean | undefined;
  /** gzip (default), xz (decoded in memory: for small tool downloads) or none. */
  compression?: 'gzip' | 'xz' | 'none' | undefined;
  /** Keep the executable bit (POSIX only): files with any x bit become 0o755. */
  keepExecutable?: boolean | undefined;
  /** Rename or drop entries before they are checked: return undefined to skip one. */
  mapName?: ((name: string) => string | undefined) | undefined;
}

const BLOCK = 512;
/** `.tar.xz` is decoded in memory, so it is only for small archives such as tool downloads. */
const XZ_MAX_INPUT = 256 * 1024 * 1024;
const XZ_MAX_OUTPUT = 1024 * 1024 * 1024;

interface Header {
  name: string;
  mode: number;
  size: number;
  type: string;
  linkName: string;
}

function octal(b: Buffer, start: number, length: number): number {
  const first = b[start] ?? 0;
  if (first & 0x80) {
    // GNU base-256: big-endian two's complement in the remaining bytes.
    let v = first & 0x3f;
    for (let i = 1; i < length; i++) v = v * 256 + (b[start + i] ?? 0);
    return v;
  }
  const raw = b.toString('latin1', start, start + length);
  const nul = raw.indexOf('\u0000');
  const text = (nul >= 0 ? raw.slice(0, nul) : raw).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarFormatError(`A tar header holds an invalid number ("${text}"); the archive is damaged.`);
  return parseInt(text, 8);
}

function cstr(b: Buffer, start: number, length: number): string {
  const end = b.indexOf(0, start);
  return b.toString('utf8', start, end >= start && end < start + length ? end : start + length);
}

function checksumOk(b: Buffer): boolean {
  const stored = octal(b, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (b[i] ?? 0);
  return sum === stored;
}

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let o = 0;
  while (o < data.length) {
    const space = data.indexOf(0x20, o);
    if (space < 0) break;
    const len = parseInt(data.toString('latin1', o, space), 10);
    if (!Number.isFinite(len) || len <= 0 || o + len > data.length) break;
    const record = data.toString('utf8', space + 1, o + len - 1);
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    o += len;
  }
  return out;
}

/** Pulls bytes from a stream in exact amounts. */
class Puller {
  private buf: Buffer = Buffer.alloc(0);
  private readonly it: AsyncIterator<Buffer>;
  constructor(source: AsyncIterable<Buffer>) {
    this.it = source[Symbol.asyncIterator]();
  }

  private async more(): Promise<boolean> {
    const r = await this.it.next();
    if (r.done) return false;
    this.buf = this.buf.length === 0 ? r.value : Buffer.concat([this.buf, r.value]);
    return true;
  }

  /** Exactly `n` bytes, or undefined at a clean end of the stream. Throws when the stream ends mid-way. */
  async take(n: number): Promise<Buffer | undefined> {
    while (this.buf.length < n) {
      if (!(await this.more())) {
        if (this.buf.length === 0) return undefined;
        throw new TarFormatError('The tar archive ends in the middle of an entry; it is truncated.');
      }
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  /** Hand `n` bytes to `sink` as they arrive. */
  async pipe(n: number, sink: (chunk: Buffer) => Promise<void> | void): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      if (this.buf.length === 0 && !(await this.more())) {
        throw new TarFormatError('The tar archive ends in the middle of a file; it is truncated.');
      }
      const k = Math.min(remaining, this.buf.length);
      await sink(this.buf.subarray(0, k));
      this.buf = this.buf.subarray(k);
      remaining -= k;
    }
  }

  async skip(n: number): Promise<void> {
    await this.pipe(n, () => undefined);
  }

  async drain(): Promise<void> {
    this.buf = Buffer.alloc(0);
    while ((await this.it.next()).done !== true) {
      // read to the end so the source stream closes cleanly
    }
  }
}

class CountingStream extends Transform {
  bytes = 0;
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.bytes += chunk.length;
    cb(null, chunk);
  }
}

function abortError(): Error {
  const err = new Error('cancelled');
  err.name = 'AbortError';
  return err;
}

/** Unpack a `.tar.gz` (or `.tar`) file into `outDir`. */
export async function extractTar(file: string, outDir: string, opts: TarExtractOptions = {}): Promise<ExtractResult> {
  const limits: ExtractLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const result: ExtractResult = { files: 0, directories: 0, bytes: 0, skipped: 0, warnings: [], written: [] };
  const warn = (text: string): void => {
    if (result.warnings.length < 200) result.warnings.push(text);
    else if (result.warnings.length === 200) result.warnings.push('More warnings were left out.');
  };
  const keepExec = opts.keepExecutable === true && process.platform !== 'win32';

  await fsp.mkdir(outDir, { recursive: true });
  const tree = new OutputTree(outDir);
  const input = fs.createReadStream(file);
  const counter = new CountingStream();
  const compression = opts.compression ?? (opts.gzip === false ? 'none' : 'gzip');
  const decoded: Readable =
    compression === 'none'
      ? input.pipe(counter)
      : input.pipe(counter).pipe(compression === 'xz' ? new XzDecodeStream(XZ_MAX_INPUT, Math.min(limits.maxTotalBytes + BLOCK * 4, XZ_MAX_OUTPUT)) : zlib.createGunzip());
  const errors: Error[] = [];
  for (const s of [input, counter, decoded]) s.on('error', (err: Error) => errors.push(err));
  const puller = new Puller(decoded as AsyncIterable<Buffer>);

  /** Written files by their cleaned archive path, for turning links into copies. */
  const writtenByName = new Map<string, string>();
  const links: { name: string; target: string; hard: boolean }[] = [];
  let entries = 0;
  let total = 0;
  let pax: Record<string, string> = {};
  let longName: string | undefined;
  let longLink: string | undefined;

  const countEntry = (): void => {
    if (++entries > limits.maxEntries) {
      throw new LimitError(`The archive has more than ${limits.maxEntries.toLocaleString('en-US')} entries.`);
    }
    if (entries % 200 === 0) opts.onProgress?.(entries, 0);
  };

  try {
    let zeroBlocks = 0;
    for (;;) {
      if (opts.signal?.aborted) throw abortError();
      if (errors[0]) throw errors[0];
      const block = await puller.take(BLOCK);
      if (!block) break;
      if (block.every((b) => b === 0)) {
        if (++zeroBlocks >= 2) break;
        continue;
      }
      zeroBlocks = 0;
      if (!checksumOk(block)) throw new TarFormatError('A tar header failed its checksum; the archive is damaged or not a tar file.');

      const magic = block.toString('latin1', 257, 263);
      const isPosix = magic === 'ustar\u0000';
      const header: Header = {
        name: cstr(block, 0, 100),
        mode: octal(block, 100, 8),
        size: octal(block, 124, 12),
        type: String.fromCharCode(block[156] ?? 0x30),
        linkName: cstr(block, 157, 100),
      };
      if (isPosix) {
        const prefix = cstr(block, 345, 155);
        if (prefix) header.name = `${prefix}/${header.name}`;
      }
      const padded = Math.ceil(header.size / BLOCK) * BLOCK;

      // Metadata entries that describe the next one.
      if (header.type === 'x' || header.type === 'g' || header.type === 'L' || header.type === 'K') {
        if (header.size > 1024 * 1024) throw new TarFormatError('A tar metadata record is unreasonably large; the archive is damaged.');
        const data = (await puller.take(padded)) ?? Buffer.alloc(0);
        const body = data.subarray(0, header.size);
        if (header.type === 'x') pax = parsePax(body);
        else if (header.type === 'L') longName = cstr(body, 0, body.length);
        else if (header.type === 'K') longLink = cstr(body, 0, body.length);
        continue;
      }

      if (pax['path']) header.name = pax['path'];
      if (pax['linkpath']) header.linkName = pax['linkpath'];
      if (pax['size'] && /^\d+$/.test(pax['size'])) header.size = Number(pax['size']);
      if (longName !== undefined) header.name = longName;
      if (longLink !== undefined) header.linkName = longLink;
      pax = {};
      longName = undefined;
      longLink = undefined;
      const dataBytes = header.type === '0' || header.type === '\u0000' || header.type === '7' ? header.size : 0;
      const dataPadded = Math.ceil(header.size / BLOCK) * BLOCK;

      const mapped = opts.mapName ? opts.mapName(header.name) : header.name;
      countEntry();
      if (mapped === undefined || mapped.replace(/\/+$/, '') === '') {
        await puller.skip(dataPadded);
        continue;
      }

      if (header.type === '5') {
        const t = await tree.directory(mapped).catch((err: unknown) => ({ ok: false as const, reason: errorMessage(err) }));
        if (t.ok) result.directories++;
        await puller.skip(dataPadded);
        continue;
      }
      if (header.type === '1' || header.type === '2') {
        // A hard link names its target from the archive root, so it is mapped like an entry name.
        const hard = header.type === '1';
        const target = hard && opts.mapName ? opts.mapName(header.linkName) : header.linkName;
        if (target !== undefined) links.push({ name: mapped, target, hard });
        await puller.skip(dataPadded);
        continue;
      }
      if (dataBytes === 0 && header.type !== '0' && header.type !== '\u0000' && header.type !== '7') {
        result.skipped++;
        warn(`Skipped "${header.name}": it is a device, FIFO or other special file.`);
        await puller.skip(dataPadded);
        continue;
      }

      if (header.size > limits.maxEntryBytes) {
        throw new LimitError(`"${header.name}" is ${formatBytes(header.size)}; the limit for one file is ${formatBytes(limits.maxEntryBytes)}.`);
      }
      if (total + header.size > limits.maxTotalBytes) {
        throw new LimitError(`The archive unpacks to more than ${formatBytes(limits.maxTotalBytes)}.`);
      }
      const target = await tree.file(mapped).catch((err: unknown) => ({ ok: false as const, reason: errorMessage(err) }));
      if (!target.ok) {
        result.skipped++;
        warn(`Skipped "${header.name}": ${target.reason}.`);
        await puller.skip(dataPadded);
        continue;
      }
      const out = fs.createWriteStream(target.abs, { flags: 'wx' });
      let outError: Error | undefined;
      out.on('error', (err) => {
        outError = err;
      });
      await puller.pipe(header.size, async (chunk) => {
        if (outError) throw outError;
        total += chunk.length;
        if (total > limits.ratioGraceBytes && total / Math.max(1, counter.bytes) > limits.maxRatio) {
          throw new LimitError(`The archive expands more than ${limits.maxRatio} times (over ${formatBytes(total)} so far).`);
        }
        if (!out.write(chunk)) await once(out, 'drain');
      });
      out.end();
      await once(out, 'close');
      if (outError) throw outError;
      await puller.skip(dataPadded - header.size);
      if (keepExec && (header.mode & 0o111) !== 0) await fsp.chmod(target.abs, 0o755);
      writtenByName.set(normalizeName(mapped), target.abs);
      result.files++;
      if (result.written.length < 50_000) result.written.push(target.rel);
    }
    await puller.drain().catch(() => undefined);
    if (errors[0]) throw errors[0];
  } catch (err) {
    input.destroy();
    if (err instanceof LimitError || err instanceof UserError || (err instanceof Error && err.name === 'AbortError')) throw err;
    if ((err as NodeJS.ErrnoException).code === 'Z_DATA_ERROR' || (err as NodeJS.ErrnoException).code === 'Z_BUF_ERROR') {
      throw new TarFormatError(`The gzip data is damaged: ${errorMessage(err)}`);
    }
    throw err;
  }

  // Links become copies of their target when it is a file from this archive.
  for (const link of links) {
    const source = resolveLink(link, writtenByName, links);
    if (!source) {
      result.skipped++;
      warn(`Skipped link "${link.name}" -> "${link.target}": links are never created, and its target is not a file in the archive.`);
      continue;
    }
    const target = await tree.file(link.name).catch((err: unknown) => ({ ok: false as const, reason: errorMessage(err) }));
    if (!target.ok) {
      result.skipped++;
      warn(`Skipped link "${link.name}": ${target.reason}.`);
      continue;
    }
    await fsp.copyFile(source, target.abs, fs.constants.COPYFILE_EXCL);
    if (keepExec) {
      const mode = (await fsp.stat(source)).mode;
      if ((mode & 0o111) !== 0) await fsp.chmod(target.abs, 0o755);
    }
    result.files++;
    writtenByName.set(normalizeName(link.name), target.abs);
    if (result.written.length < 50_000) result.written.push(target.rel);
  }
  if (tree.renamed > 0) warn(`${tree.renamed} name(s) were changed to be safe on this system.`);
  result.bytes = total;
  opts.onProgress?.(entries, entries);
  return result;
}

function normalizeName(name: string): string {
  return path.posix.normalize(name.replace(/\\/g, '/')).replace(/^(\.\/)+/, '').replace(/\/+$/, '');
}

/** The written file a link ends at, following up to 8 links, never leaving the archive. */
function resolveLink(
  link: { name: string; target: string; hard: boolean },
  written: Map<string, string>,
  links: readonly { name: string; target: string; hard: boolean }[],
): string | undefined {
  let current = link;
  for (let hop = 0; hop < 8; hop++) {
    const target = current.target.replace(/\\/g, '/');
    if (target.startsWith('/') || /^[a-zA-Z]:/.test(target)) return undefined;
    // Hard links name a path from the archive root; symbolic links are relative to their folder.
    const joined = current.hard ? target : path.posix.join(path.posix.dirname(normalizeName(current.name)), target);
    const name = normalizeName(joined);
    if (name === '' || name === '..' || name.startsWith('../')) return undefined;
    const file = written.get(name);
    if (file) return file;
    const next = links.find((l) => normalizeName(l.name) === name);
    if (!next) return undefined;
    current = next;
  }
  return undefined;
}
