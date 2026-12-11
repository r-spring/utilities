import { AU3_MAGIC, KEYS, adler32, type Au3Version } from '../../src/core/bytecode/autoit.js';
import { AUTOIT_FUNCTIONS, AUTOIT_KEYWORDS } from '../../src/core/bytecode/autoitNames.js';

/**
 * Synthetic compiled-AutoIt containers for the unit tests. Both ciphers are XOR with
 * a generated stream, so the decoder's own cipher functions encrypt here. Whether those
 * streams match AutoIt's is proven against real Aut2Exe output in CI
 * (test/integration/bytecode.itest.ts); these tests cover the layout, the
 * decompressor, the token stream and the handler around them.
 */

const u32 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const u16 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff];

export function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

class BitWriter {
  private readonly bits: number[] = [];
  put(value: number, n: number): this {
    for (let i = n - 1; i >= 0; i--) this.bits.push(Math.floor(value / 2 ** i) & 1);
    return this;
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8));
    this.bits.forEach((b, i) => {
      if (b) out[i >> 3] = (out[i >> 3] as number) | (0x80 >> (i & 7));
    });
    return out;
  }
}

function putLength(w: BitWriter, length: number): void {
  const groups: [number, number][] = [
    [3, 2],
    [6, 3],
    [13, 5],
    [44, 8],
    [299, 8],
  ];
  for (const [base, bits] of groups) {
    const all = 2 ** bits - 1;
    if (length - base < all) {
      w.put(length - base, bits);
      return;
    }
    w.put(all, bits);
  }
  let rest = length - 299 - 255;
  while (rest >= 255) {
    w.put(255, 8);
    rest -= 255;
  }
  w.put(rest, 8);
}

export type Piece = string | { offset: number; length: number };

/**
 * AutoIt-compressed data: literal strings and back-references, in order. `JB00` uses
 * its fixed 13-bit offsets and 4-bit lengths.
 */
export function au3Compress(magic: 'EA05' | 'EA06' | 'JB00', pieces: Piece[]): Uint8Array {
  const literal = magic === 'EA06' ? 1 : 0;
  const w = new BitWriter();
  let size = 0;
  for (const p of pieces) {
    if (typeof p === 'string') {
      for (const b of Buffer.from(p, 'latin1')) w.put(literal, 1).put(b, 8);
      size += Buffer.byteLength(p, 'latin1');
    } else {
      w.put(1 - literal, 1);
      if (magic === 'JB00') w.put(p.offset - 3, 13).put(p.length - 3, 4);
      else {
        w.put(p.offset, 15);
        putLength(w, p.length);
      }
      size += p.length;
    }
  }
  const head = [...Buffer.from(magic, 'latin1'), (size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff];
  return concat(head, w.bytes());
}

// ---------------------------------------------------------------------------
// Token streams
// ---------------------------------------------------------------------------

export class Tokens {
  readonly out: number[] = [];
  lines = 0;
  keyword(name: string): this {
    const i = AUTOIT_KEYWORDS.indexOf(name);
    if (i < 0) throw new Error(`no keyword ${name}`);
    this.out.push(0x00, ...u32(i));
    return this;
  }
  fn(name: string): this {
    const i = AUTOIT_FUNCTIONS.indexOf(name);
    if (i < 0) throw new Error(`no function ${name}`);
    this.out.push(0x01, ...u32(i));
    return this;
  }
  int(v: number): this {
    this.out.push(0x05, ...u32(v));
    return this;
  }
  int64(v: bigint): this {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(v);
    this.out.push(0x10, ...b);
    return this;
  }
  float(v: number): this {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v);
    this.out.push(0x20, ...b);
    return this;
  }
  /** A string token: 0x30 keyword, 0x31 function, 0x32 macro, 0x33 variable, 0x34 name, 0x35 member, 0x36 string. */
  str(op: number, s: string): this {
    this.out.push(op, ...u32(s.length));
    for (const ch of s) this.out.push(...u16((ch.charCodeAt(0) ^ s.length) & 0xffff));
    return this;
  }
  op(code: number): this {
    this.out.push(code);
    return this;
  }
  eol(): this {
    this.out.push(0x7f);
    this.lines++;
    return this;
  }
  bytes(): Uint8Array {
    return Uint8Array.from([...u32(this.lines), ...this.out]);
  }
}

/** The token form of SAMPLE_SOURCE. */
export function sampleTokens(): Uint8Array {
  const t = new Tokens();
  t.keyword('Func').str(0x34, 'Deposit').op(0x47).str(0x33, 'amount').op(0x48).eol();
  t.keyword('If').str(0x33, 'amount').op(0x46).int(0).keyword('Then').keyword('Return').fn('SetError').op(0x47).int(1).op(0x48).eol();
  t.fn('ConsoleWrite').op(0x47).str(0x36, 'deposit "must" be positive').op(0x4d).str(0x32, 'CRLF').op(0x48).eol();
  t.str(0x33, 'o').str(0x35, 'Method').op(0x47).str(0x33, 'a').op(0x4e).int(1).op(0x4f).op(0x40).float(2.5).op(0x48).eol();
  t.keyword('EndFunc').eol();
  t.str(0x30, 'LOCAL').str(0x33, 'x').op(0x41).str(0x31, 'MSGBOX').op(0x47).int(0).op(0x40).str(0x36, 't').op(0x40).int64(12345678901n).op(0x48).eol();
  return t.bytes();
}

export const SAMPLE_SOURCE = [
  'Func Deposit($amount)',
  '\tIf $amount <= 0 Then Return SetError(1)',
  '\tConsoleWrite("deposit ""must"" be positive" & @CRLF)',
  '\t$o.Method($a[1], 2.5)',
  'EndFunc',
  'Local $x = MsgBox(0, "t", 12345678901)',
  '',
].join('\r\n');

// ---------------------------------------------------------------------------
// Archives
// ---------------------------------------------------------------------------

export interface EntrySpec {
  type: string;
  name: string;
  /** Stored bytes: already compressed when `compressed` is set. */
  stored: Uint8Array;
  compressed?: boolean;
  size?: number;
  /** Spoil the checksum. */
  badCrc?: boolean;
}

/** An AU3 archive: marker, "AU3!EA0x", 16 header bytes, the entries. */
export function au3Archive(version: Au3Version, entries: EntrySpec[], header = new Uint8Array(16).fill(7)): Uint8Array {
  const k = KEYS[version];
  const checksum = version === 'EA05' ? header.reduce((n, v) => n + v, 0) : 0;
  const str = (s: string, key: [number, number]): Uint8Array => {
    const plain = k.unicode ? Buffer.from(s, 'utf16le') : Buffer.from(s, 'latin1');
    return concat(u32((s.length ^ key[0]) >>> 0), k.decrypt(plain, s.length + key[1]));
  };
  const parts: Uint8Array[] = [AU3_MAGIC, Buffer.from(`AU3!${version}`, 'latin1'), header];
  for (const e of entries) {
    const crc = adler32(e.stored) ^ (e.badCrc ? 1 : 0);
    parts.push(
      k.decrypt(Buffer.from('FILE', 'latin1'), k.type),
      str(e.type, k.subType),
      str(e.name, k.name),
      Uint8Array.of(e.compressed ? 1 : 0),
      Uint8Array.from(u32((e.stored.length ^ k.size) >>> 0)),
      Uint8Array.from(u32(((e.size ?? e.stored.length) ^ k.size) >>> 0)),
      Uint8Array.from(u32((crc ^ k.crc) >>> 0)),
      // Created and modified: 2024-01-02 (FILETIME high word first).
      Uint8Array.from([...u32(0x01da3d7b), ...u32(0x6c8a2000), ...u32(0x01da3d7b), ...u32(0x6c8a2000)]),
      k.decrypt(e.stored, checksum + k.content),
    );
  }
  return concat(...parts);
}

/** A stand-in Windows program with the archive after it, as Aut2Exe's overlay would be. */
export function au3Program(archive: Uint8Array): Uint8Array {
  const stub = new Uint8Array(512);
  stub.set([0x4d, 0x5a]);
  return concat(stub, archive);
}
