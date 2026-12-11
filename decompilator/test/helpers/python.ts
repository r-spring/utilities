import { createCipheriv } from 'node:crypto';
import * as zlib from 'node:zlib';
import type { PyVersion } from '../../src/core/python/marshal.js';

/**
 * Builders for synthetic Python data: marshal objects and code objects for any
 * Python version, .pyc files, PyInstaller PYZ archives (plain and encrypted) and
 * CArchives. Laid out as CPython and PyInstaller write them.
 */

const enc = new TextEncoder();

function cat(...parts: (Uint8Array | string | number[])[]): Uint8Array {
  const arrays = parts.map((p) => (typeof p === 'string' ? Uint8Array.from(p, (c) => c.charCodeAt(0)) : Array.isArray(p) ? Uint8Array.from(p) : p));
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrays) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

function i32(n: number): Uint8Array {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n);
  return b;
}

/** Marshal writers. Each returns one encoded object. */
export const m = {
  none: (): Uint8Array => cat('N'),
  bool: (v: boolean): Uint8Array => cat(v ? 'T' : 'F'),
  int: (n: number): Uint8Array => cat('i', i32(n)),
  /** TYPE_LONG with 15-bit digits. */
  long: (v: bigint): Uint8Array => {
    const neg = v < 0n;
    let x = neg ? -v : v;
    const digits: number[] = [];
    while (x > 0n) {
      digits.push(Number(x & 0x7fffn));
      x >>= 15n;
    }
    const body = Buffer.alloc(digits.length * 2);
    digits.forEach((d, i) => body.writeUInt16LE(d, i * 2));
    return cat('l', i32(neg ? -digits.length : digits.length), body);
  },
  float: (v: number): Uint8Array => {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v);
    return cat('g', b);
  },
  /** A Python 3 str ('u', UTF-8). */
  str: (s: string): Uint8Array => {
    const b = enc.encode(s);
    return cat('u', i32(b.length), b);
  },
  /** A short ASCII str ('z'), optionally flagged for back references. */
  short: (s: string, ref = false): Uint8Array => cat([0x7a | (ref ? 0x80 : 0), s.length], s),
  /** A back reference to the n-th flagged object. */
  ref: (n: number): Uint8Array => cat('r', i32(n)),
  /** Python 2 interned string ('t'). */
  interned: (s: string): Uint8Array => cat('t', i32(s.length), s),
  /** Python 2 string reference ('R'). */
  stringRef: (n: number): Uint8Array => cat('R', i32(n)),
  bytes: (b: Uint8Array | string): Uint8Array => {
    const data = typeof b === 'string' ? Uint8Array.from(b, (c) => c.charCodeAt(0)) : b;
    return cat('s', i32(data.length), data);
  },
  tuple: (items: Uint8Array[]): Uint8Array => cat('(', i32(items.length), ...items),
  smallTuple: (items: Uint8Array[]): Uint8Array => cat([0x29, items.length], ...items),
  list: (items: Uint8Array[]): Uint8Array => cat('[', i32(items.length), ...items),
  dict: (entries: [Uint8Array, Uint8Array][]): Uint8Array => cat('{', ...entries.flat(), '0'),
};

export interface CodeSpec {
  name: string;
  qualname?: string | undefined;
  filename?: string | undefined;
  argcount?: number | undefined;
  posonly?: number | undefined;
  kwonly?: number | undefined;
  flags?: number | undefined;
  bytecode?: Uint8Array | undefined;
  /** Encoded constants (use `m.*` or `code`). */
  consts?: Uint8Array[] | undefined;
  names?: string[] | undefined;
  varnames?: string[] | undefined;
  firstlineno?: number | undefined;
}

const atLeast = (v: PyVersion, major: number, minor: number): boolean => v.major > major || (v.major === major && v.minor >= minor);

/** A code object laid out as the given Python version marshals it. */
export function code(v: PyVersion, s: CodeSpec): Uint8Array {
  const text = (t: string): Uint8Array => (v.major >= 3 ? m.str(t) : m.interned(t));
  const names = (list: string[] = []): Uint8Array => m.tuple(list.map(text));
  const varnames = s.varnames ?? [];
  const parts: Uint8Array[] = [cat('c'), i32(s.argcount ?? 0)];
  if (atLeast(v, 3, 8)) parts.push(i32(s.posonly ?? 0));
  if (v.major >= 3) parts.push(i32(s.kwonly ?? 0));
  if (!atLeast(v, 3, 11)) parts.push(i32(varnames.length));
  parts.push(i32(4), i32(s.flags ?? 0));
  parts.push(m.bytes(s.bytecode ?? Uint8Array.from([0x64, 0x00, 0x53, 0x00])));
  parts.push(m.tuple(s.consts ?? [m.none()]));
  parts.push(names(s.names));
  parts.push(names(varnames));
  if (atLeast(v, 3, 11)) {
    parts.push(m.bytes(new Uint8Array(varnames.length).fill(0x20)));
  } else {
    parts.push(names([]), names([]));
  }
  parts.push(text(s.filename ?? '<frozen>'), text(s.name));
  if (atLeast(v, 3, 11)) parts.push(text(s.qualname ?? s.name));
  parts.push(i32(s.firstlineno ?? 1), m.bytes(''));
  if (atLeast(v, 3, 11)) parts.push(m.bytes(''));
  return cat(...parts);
}

/** CO_OPTIMIZED | CO_NEWLOCALS: what every function has. */
export const CO_FUNCTION = 0x3;

/**
 * A small program as a module code object: class Greeter with greet(self, who),
 * function main(), and a string constant. Names are distinct so tests can find them.
 */
export function sampleModule(v: PyVersion, moduleName = 'app', extra: { stringConst?: string } = {}): Uint8Array {
  const greet = code(v, {
    name: 'greet',
    qualname: 'Greeter.greet',
    argcount: 2,
    flags: CO_FUNCTION,
    varnames: ['self', 'who'],
    consts: [m.none(), m.str('Hello, ')],
    firstlineno: 5,
    filename: `${moduleName}.py`,
  });
  const greeterBody = code(v, {
    name: 'Greeter',
    qualname: 'Greeter',
    consts: [m.str('Greeter'), greet, m.none()],
    names: ['__name__', '__module__', '__qualname__', 'greet'],
    firstlineno: 4,
    filename: `${moduleName}.py`,
  });
  const main = code(v, {
    name: 'main',
    qualname: 'main',
    flags: CO_FUNCTION,
    consts: [m.none(), m.str('world')],
    names: ['Greeter', 'greet', 'print'],
    firstlineno: 9,
    filename: `${moduleName}.py`,
  });
  return code(v, {
    name: '<module>',
    consts: [greeterBody, m.str('Greeter'), main, m.str(extra.stringConst ?? 'sample-constant'), m.none()],
    names: ['Greeter', 'main', '__name__'],
    filename: `${moduleName}.py`,
  });
}

/** A .pyc: magic, then zero flags, mtime and size as the version lays them out. */
export function pyc(magic: number, v: PyVersion, marshal: Uint8Array, opts: { hashBased?: boolean } = {}): Uint8Array {
  const size = atLeast(v, 3, 7) ? 16 : atLeast(v, 3, 3) ? 12 : 8;
  const h = Buffer.alloc(size);
  h.writeUInt16LE(magic, 0);
  h[2] = 0x0d;
  h[3] = 0x0a;
  if (opts.hashBased) h.writeUInt32LE(1, 4);
  return cat(h, marshal);
}

// ---------------------------------------------------------------------------
// PYZ
// ---------------------------------------------------------------------------

export interface PyzSpecEntry {
  name: string;
  /** 0 module, 1 package, 2 data, 3 namespace package. */
  type: number;
  /** Marshal data (modules) or the file (data). */
  data: Uint8Array;
}

export interface PyzOptions {
  /** Old PyInstaller: a dict {name: (ispkg, offset, length)} instead of a list. */
  dictToc?: boolean | undefined;
  /** Encrypt every entry like PyInstaller 3 to 5 did with --key. */
  encrypt?: { key: string; mode: 'aes-128-ctr' | 'aes-128-cfb8' } | undefined;
}

export function buildPyz(magic: number, v: PyVersion, entries: PyzSpecEntry[], opts: PyzOptions = {}): Uint8Array {
  const parts: Uint8Array[] = [];
  let offset = 12;
  const toc: { name: string; type: number; offset: number; length: number }[] = [];
  entries.forEach((e, i) => {
    let body: Uint8Array = zlib.deflateSync(e.data);
    if (opts.encrypt) {
      const key = Buffer.from(opts.encrypt.key.padStart(16, '0').slice(0, 16), 'utf8');
      const iv = Buffer.alloc(16, i + 1);
      const c = createCipheriv(opts.encrypt.mode, key, iv);
      body = Buffer.concat([iv, c.update(body), c.final()]);
    }
    toc.push({ name: e.name, type: e.type, offset, length: body.length });
    parts.push(body);
    offset += body.length;
  });
  const text = (t: string): Uint8Array => (v.major >= 3 ? m.str(t) : m.bytes(t));
  const tocData = opts.dictToc
    ? m.dict(toc.map((t) => [text(t.name), m.tuple([m.int(t.type), m.int(t.offset), m.int(t.length)])]))
    : m.list(toc.map((t) => m.tuple([text(t.name), m.tuple([m.int(t.type), m.int(t.offset), m.int(t.length)])])));
  const head = Buffer.alloc(12);
  head.write('PYZ\u0000', 0, 'latin1');
  head.writeUInt16LE(magic, 4);
  head[6] = 0x0d;
  head[7] = 0x0a;
  head.writeUInt32BE(offset, 8);
  return cat(head, ...parts, tocData);
}

// ---------------------------------------------------------------------------
// CArchive
// ---------------------------------------------------------------------------

export interface CArchiveSpecEntry {
  name: string;
  /** s, m, M, z, b, x, o, d, n... */
  typecode: string;
  data: Uint8Array;
  compress?: boolean | undefined;
}

export interface CArchiveOptions {
  pyvers?: number | undefined;
  pythonLibrary?: string | undefined;
  /** 24: the PyInstaller 2.0 cookie without the library name. */
  cookieSize?: 24 | 88 | undefined;
}

/** A CArchive (PKG): entries, then the TOC, then the cookie, offsets from its start. */
export function buildCArchive(entries: CArchiveSpecEntry[], opts: CArchiveOptions = {}): Uint8Array {
  const parts: Uint8Array[] = [];
  const toc: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const stored = e.compress ? new Uint8Array(zlib.deflateSync(e.data)) : e.data;
    const name = Buffer.from(`${e.name}\u0000`, 'utf8');
    const length = Math.ceil((18 + name.length) / 16) * 16;
    const t = Buffer.alloc(length);
    t.writeInt32BE(length, 0);
    t.writeUInt32BE(offset, 4);
    t.writeUInt32BE(stored.length, 8);
    t.writeUInt32BE(e.data.length, 12);
    t[16] = e.compress ? 1 : 0;
    t.write(e.typecode, 17, 'latin1');
    name.copy(t, 18);
    toc.push(t);
    parts.push(stored);
    offset += stored.length;
  }
  const tocData = cat(...toc);
  const cookieSize = opts.cookieSize ?? 88;
  const cookie = Buffer.alloc(cookieSize);
  Buffer.from([0x4d, 0x45, 0x49, 0x0c, 0x0b, 0x0a, 0x0b, 0x0e]).copy(cookie, 0);
  cookie.writeUInt32BE(offset + tocData.length + cookieSize, 8);
  cookie.writeInt32BE(offset, 12);
  cookie.writeInt32BE(tocData.length, 16);
  cookie.writeInt32BE(opts.pyvers ?? 312, 20);
  if (cookieSize === 88) cookie.write(opts.pythonLibrary ?? 'libpython3.12.so.1.0', 24, 'latin1');
  return cat(...parts, tocData, cookie);
}

/** Bytes that look like a bootloader: they hold the cookie magic as a constant. */
export function fakeBootloader(size = 4096): Uint8Array {
  const b = Buffer.alloc(size, 0x90);
  Buffer.from([0x4d, 0x45, 0x49, 0x0c, 0x0b, 0x0a, 0x0b, 0x0e]).copy(b, 1000);
  b.write('Cannot open PyInstaller archive from executable', 1100, 'latin1');
  return new Uint8Array(b);
}

export const PY312: PyVersion = { major: 3, minor: 12 };
export const MAGIC_312 = 3531;

// ---------------------------------------------------------------------------
// Windows resources and py2exe
// ---------------------------------------------------------------------------

export interface ResourceSpec {
  type: string | number;
  name: string | number;
  data: Uint8Array;
}

/** A .rsrc section body (type, name, language 0x409 for each resource) for a section at `sectionRva`. */
export function rsrcSection(resources: ResourceSpec[], sectionRva: number): Uint8Array {
  const sorted = [...resources].sort((a, b) => Number(typeof b.type === 'string') - Number(typeof a.type === 'string'));
  const n = sorted.length;
  let off = 16 + 8 * n;
  const take = (size: number): number => {
    const at = off;
    off += size;
    return at;
  };
  const typeDir = sorted.map(() => take(24));
  const nameDir = sorted.map(() => take(24));
  const dataEntry = sorted.map(() => take(16));
  const strings = new Map<string, number>();
  for (const r of sorted) {
    for (const label of [r.type, r.name]) {
      if (typeof label === 'string' && !strings.has(label)) {
        strings.set(label, off);
        off += 2 + 2 * label.length;
      }
    }
  }
  off = Math.ceil(off / 8) * 8;
  const dataAt = sorted.map((r) => {
    const at = off;
    off = Math.ceil((off + r.data.length) / 8) * 8;
    return at;
  });
  const b = Buffer.alloc(off);
  const label = (v: string | number): number => (typeof v === 'string' ? (0x80000000 | (strings.get(v) ?? 0)) >>> 0 : v);
  const dirHeader = (at: number, named: number, ids: number): void => {
    b.writeUInt16LE(named, at + 12);
    b.writeUInt16LE(ids, at + 14);
  };
  dirHeader(0, sorted.filter((r) => typeof r.type === 'string').length, sorted.filter((r) => typeof r.type !== 'string').length);
  sorted.forEach((r, i) => {
    const td = typeDir[i] ?? 0;
    const nd = nameDir[i] ?? 0;
    const de = dataEntry[i] ?? 0;
    b.writeUInt32LE(label(r.type), 16 + i * 8);
    b.writeUInt32LE((0x80000000 | td) >>> 0, 16 + i * 8 + 4);
    dirHeader(td, typeof r.name === 'string' ? 1 : 0, typeof r.name === 'string' ? 0 : 1);
    b.writeUInt32LE(label(r.name), td + 16);
    b.writeUInt32LE((0x80000000 | nd) >>> 0, td + 20);
    dirHeader(nd, 0, 1);
    b.writeUInt32LE(0x409, nd + 16);
    b.writeUInt32LE(de, nd + 20);
    b.writeUInt32LE(sectionRva + (dataAt[i] ?? 0), de);
    b.writeUInt32LE(r.data.length, de + 4);
    Buffer.from(r.data).copy(b, dataAt[i] ?? 0);
  });
  for (const [s, at] of strings) {
    b.writeUInt16LE(s.length, at);
    b.write(s, at + 2, 'utf16le');
  }
  return new Uint8Array(b);
}

/** py2exe's PYTHONSCRIPT resource: header, library zip path, marshalled list of code objects. */
export function py2exeScript(codeList: Uint8Array, opts: { zipPath?: string; optimize?: number } = {}): Uint8Array {
  const head = Buffer.alloc(16);
  head.writeUInt32LE(0x78563412, 0);
  head.writeInt32LE(opts.optimize ?? 0, 4);
  head.writeInt32LE(0, 8);
  head.writeInt32LE(codeList.length, 12);
  return cat(head, `${opts.zipPath ?? ''}\u0000`, codeList, [0, 0]);
}