import * as zlib from 'node:zlib';

/** Tar fixtures built in memory: ustar headers, pax and GNU long names, links. */

export interface TarFixtureEntry {
  name: string;
  data?: Uint8Array | string;
  /** '0' file (default), '5' folder, '1' hard link, '2' symbolic link, '3' character device. */
  type?: '0' | '1' | '2' | '3' | '5';
  mode?: number;
  linkName?: string;
  /** How a name longer than 100 bytes is stored. */
  longName?: 'pax' | 'gnu';
}

const BLOCK = 512;

function octalField(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\u0000`;
}

function header(name: string, type: string, size: number, mode: number, linkName = '', corrupt = false): Buffer {
  const h = Buffer.alloc(BLOCK);
  h.write(name.slice(0, 100), 0, 'utf8');
  h.write(octalField(mode, 8), 100, 'latin1');
  h.write(octalField(0, 8), 108, 'latin1');
  h.write(octalField(0, 8), 116, 'latin1');
  h.write(octalField(size, 12), 124, 'latin1');
  h.write(octalField(0, 12), 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write(linkName.slice(0, 100), 157, 'utf8');
  h.write('ustar\u0000', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\u0000 `, 148, 'latin1');
  if (corrupt) h[0] = (h[0] ?? 0) ^ 0xff;
  return h;
}

function padded(data: Buffer): Buffer {
  const rest = data.length % BLOCK;
  return rest === 0 ? data : Buffer.concat([data, Buffer.alloc(BLOCK - rest)]);
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  let len = body.length + 1;
  while (`${len}${body}`.length !== len) len = `${len}${body}`.length;
  return `${len}${body}`;
}

export function buildTar(entries: readonly TarFixtureEntry[], opts: { corruptFirstHeader?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  let first = true;
  for (const e of entries) {
    const type = e.type ?? '0';
    const data = e.data === undefined ? Buffer.alloc(0) : Buffer.from(e.data);
    const mode = e.mode ?? (type === '5' ? 0o755 : 0o644);
    let name = e.name;
    if (Buffer.byteLength(name) > 100) {
      if (e.longName === 'gnu') {
        const body = Buffer.from(`${name}\u0000`);
        parts.push(header('././@LongLink', 'L', body.length, 0o644), padded(body));
      } else {
        const body = Buffer.from(paxRecord('path', name));
        parts.push(header('PaxHeaders/long', 'x', body.length, 0o644), padded(body));
      }
      name = name.slice(0, 100);
    }
    const size = type === '0' ? data.length : 0;
    parts.push(header(name, type, size, mode, e.linkName ?? '', first && opts.corruptFirstHeader === true));
    first = false;
    if (size > 0) parts.push(padded(data));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

export function buildTarGz(entries: readonly TarFixtureEntry[], opts: { corruptFirstHeader?: boolean } = {}): Buffer {
  return zlib.gzipSync(buildTar(entries, opts));
}
