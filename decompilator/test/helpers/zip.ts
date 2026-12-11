import * as zlib from 'node:zlib';
import { crc32 } from '../../src/core/archive/crc32.js';

/** Builds ZIP archives byte by byte, including broken and hostile ones. */

export interface ZipFixtureEntry {
  name: string;
  data?: Uint8Array | string;
  /** 0 = stored, 8 = deflate (default). Other values are written as is with stored data. */
  method?: number;
  /** Uncompressed size written into the headers, to fake an archive that lies. */
  declaredSize?: number;
  flags?: number;
  /** Unix mode (e.g. 0o120777 for a symlink); sets "made by Unix". */
  unixMode?: number;
  crc?: number;
  /** Raw name bytes (no UTF-8 flag), for code page 437 names. */
  nameBytes?: Uint8Array;
}

export interface ZipFixtureOptions {
  /** Bytes in front of the archive (a program stub, a CRX header). */
  prefix?: Uint8Array;
  /**
   * Offsets relative to the start of the archive (as in a CRX) instead of to the
   * start of the file (as in a self-extractor that was adjusted with `zip -A`).
   */
  relativeOffsets?: boolean;
  comment?: string;
}

export function buildZip(entries: readonly ZipFixtureEntry[], opts: ZipFixtureOptions = {}): Uint8Array {
  const prefix = Buffer.from(opts.prefix ?? new Uint8Array(0));
  const base = opts.relativeOffsets ? 0 : prefix.length;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const raw = typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : Buffer.from(e.data ?? new Uint8Array(0));
    const method = e.method ?? 8;
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const name = e.nameBytes ? Buffer.from(e.nameBytes) : Buffer.from(e.name, 'utf8');
    const flags = (e.flags ?? 0) | (e.nameBytes ? 0 : 0x800);
    const crc = (e.crc ?? crc32(raw)) >>> 0;
    const size = e.declaredSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(e.unixMode !== undefined ? (3 << 8) | 20 : 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(e.unixMode !== undefined ? (e.unixMode * 0x10000) >>> 0 : 0, 38);
    central.writeUInt32LE(base + offset, 42);

    locals.push(local, name, comp);
    centrals.push(central, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const comment = Buffer.from(opts.comment ?? '', 'utf8');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(base + offset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return new Uint8Array(Buffer.concat([prefix, ...locals, cd, eocd, comment]));
}

/** Shorthand: names only, each with a little content. */
export function zipOf(names: readonly string[], opts: ZipFixtureOptions = {}): Uint8Array {
  return buildZip(
    names.map((name) => (name.endsWith('/') ? { name, method: 0 } : { name, data: `content of ${name}` })),
    opts,
  );
}
