import * as zlib from 'node:zlib';

/**
 * Hand-built Flash movies for the unit and integration tests, laid out as the SWF 19
 * specification describes. LZMA movies use a literal-only LZMA encoder written here
 * (a range coder and the literal model, no matches): enough to give the decoder a
 * real stream; matches are covered by the LZMA test vectors and the CI fixtures.
 */

const u16 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff];
const u32 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const cstr = (s: string): number[] => [...Buffer.from(s, 'utf8'), 0];

export function concatBytes(...parts: (Uint8Array | number[])[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** A RECT record: 5 bits of size, then four signed values of that many bits. */
export function rect(xMin: number, xMax: number, yMin: number, yMax: number): Uint8Array {
  const values = [xMin, xMax, yMin, yMax];
  const nbits = Math.max(...values.map((v) => (v === 0 ? 1 : Math.floor(Math.log2(Math.abs(v))) + 2)));
  const bits: number[] = [];
  const push = (v: number, n: number): void => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >> i) & 1);
  };
  push(nbits, 5);
  for (const v of values) push(v < 0 ? v + 2 ** nbits : v, nbits);
  while (bits.length % 8) bits.push(0);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((a, b) => a * 2 + b, 0));
  return Uint8Array.from(out);
}

export function tag(code: number, data: Uint8Array | number[] = [], long = false): Uint8Array {
  if (!long && data.length < 0x3f) return concatBytes(u16((code << 6) | data.length), data);
  return concatBytes(u16((code << 6) | 0x3f), u32(data.length), data);
}

// ---------------------------------------------------------------------------
// Literal-only LZMA encoder
// ---------------------------------------------------------------------------

class RangeEncoder {
  low = 0;
  range = 0xffffffff;
  cache = 0;
  cacheSize = 1;
  readonly out: number[] = [];

  private shiftLow(): void {
    if (this.low < 0xff000000 || this.low >= 0x1_0000_0000) {
      const carry = this.low >= 0x1_0000_0000 ? 1 : 0;
      let temp = this.cache;
      do {
        this.out.push((temp + carry) & 0xff);
        temp = 0xff;
      } while (--this.cacheSize !== 0);
      this.cache = Math.floor((this.low % 0x1_0000_0000) / 0x100_0000);
    }
    this.cacheSize++;
    this.low = (this.low % 0x100_0000) * 256;
  }

  bit(probs: Uint16Array, i: number, b: number): void {
    const p = probs[i] as number;
    const bound = (this.range >>> 11) * p;
    if (b === 0) {
      this.range = bound;
      probs[i] = p + ((2048 - p) >>> 5);
    } else {
      this.low += bound;
      this.range -= bound;
      probs[i] = p - (p >>> 5);
    }
    if (this.range < 0x100_0000) {
      this.range = (this.range * 256) >>> 0;
      this.shiftLow();
    }
  }

  flush(): Uint8Array {
    for (let i = 0; i < 5; i++) this.shiftLow();
    return Uint8Array.from(this.out);
  }
}

/** Properties lc=3, lp=0, pb=2 (0x5d) with a 64 KiB dictionary, as the 5-byte header. */
export const LZMA_PROPS = Uint8Array.from([0x5d, 0x00, 0x00, 0x01, 0x00]);

/** Raw LZMA data (no header) that holds `data` as literals only. */
export function lzmaLiterals(data: Uint8Array): Uint8Array {
  const lc = 3;
  const pbMask = 3;
  const rc = new RangeEncoder();
  const isMatch = new Uint16Array(12 << 4).fill(1024);
  const literal = new Uint16Array(0x300 << lc).fill(1024);
  for (let pos = 0; pos < data.length; pos++) {
    rc.bit(isMatch, pos & pbMask, 0); // state stays 0 after literals
    const prev = pos > 0 ? (data[pos - 1] as number) : 0;
    const base = 0x300 * (prev >>> (8 - lc));
    const byte = data[pos] as number;
    let m = 1;
    for (let i = 7; i >= 0; i--) {
      const b = (byte >> i) & 1;
      rc.bit(literal, base + m, b);
      m = (m << 1) | b;
    }
  }
  return rc.flush();
}

// ---------------------------------------------------------------------------
// Movies
// ---------------------------------------------------------------------------

export interface SwfOptions {
  version?: number;
  compression?: 'none' | 'zlib' | 'lzma';
  tags: Uint8Array[];
  width?: number;
  height?: number;
  fps?: number;
  frames?: number;
  scaleform?: boolean;
}

export function buildSwf(o: SwfOptions): Uint8Array {
  const body = concatBytes(rect(0, (o.width ?? 550) * 20, 0, (o.height ?? 400) * 20), u16(Math.round((o.fps ?? 24) * 256)), u16(o.frames ?? 1), ...o.tags, tag(0));
  const version = o.version ?? 10;
  const fileLength = 8 + body.length;
  const compression = o.compression ?? 'none';
  const sig = o.scaleform ? (compression === 'zlib' ? 'CFX' : 'GFX') : compression === 'none' ? 'FWS' : compression === 'zlib' ? 'CWS' : 'ZWS';
  const head = [...Buffer.from(sig, 'latin1'), version, ...u32(fileLength)];
  if (compression === 'none') return concatBytes(head, body);
  if (compression === 'zlib') return concatBytes(head, zlib.deflateSync(body));
  const packed = lzmaLiterals(body);
  return concatBytes(head, u32(packed.length), LZMA_PROPS, packed);
}

/** An ActionScript 1/2 block: push each string and trace it. */
export function traceActions(...messages: string[]): Uint8Array {
  const out: number[] = [];
  // A constant pool, so the listing has constants to show.
  const pool = [...u16(messages.length), ...messages.flatMap(cstr)];
  out.push(0x88, ...u16(pool.length), ...pool);
  for (const m of messages) {
    const push = [0x00, ...cstr(m)];
    out.push(0x96, ...u16(push.length), ...push, 0x26);
  }
  out.push(0x00);
  return Uint8Array.from(out);
}

/**
 * A minimal ABC block declaring `demo.Main extends flash.display.Sprite` and
 * `demo.IThing` (an interface), with empty initialisers.
 */
export function abcBlock(): Uint8Array {
  const strings = ['demo', 'Main', 'flash.display', 'Sprite', 'IThing'];
  const b: number[] = [...u16(16), ...u16(46)];
  b.push(0, 0, 0); // ints, uints, doubles
  b.push(strings.length + 1);
  for (const s of strings) b.push(Buffer.byteLength(s), ...Buffer.from(s, 'utf8'));
  b.push(3, 0x16, 1, 0x16, 3); // namespaces: package "demo", package "flash.display"
  b.push(0); // namespace sets
  b.push(4, 0x07, 1, 2, 0x07, 2, 4, 0x07, 1, 5); // names: demo.Main, flash.display.Sprite, demo.IThing
  b.push(4); // methods: 4 x (no params, any return, no name, no flags)
  for (let i = 0; i < 4; i++) b.push(0, 0, 0, 0);
  b.push(0); // metadata
  b.push(2); // classes
  b.push(1, 2, 0x01, 0, 0, 0); // Main: sealed, no interfaces, iinit 0, no traits
  b.push(3, 0, 0x04, 0, 1, 0); // IThing: interface, iinit 1, no traits
  b.push(2, 0, 3, 0); // class infos: cinit 2 and 3, no traits
  b.push(0); // scripts
  b.push(0); // method bodies
  return Uint8Array.from(b);
}

export const doAbc = (name: string, abc: Uint8Array): Uint8Array => tag(82, concatBytes(u32(1), cstr(name), abc), true);
export const symbolClass = (entries: [number, string][]): Uint8Array => tag(76, [...u16(entries.length), ...entries.flatMap(([id, n]) => [...u16(id), ...cstr(n)])]);
export const binaryData = (id: number, data: Uint8Array): Uint8Array => tag(87, concatBytes(u16(id), u32(0), data), true);

/** A 2 x 1 DefineBitsLossless2 bitmap: one opaque red pixel, one half-transparent white one (premultiplied). */
export function losslessBitmap(id: number): Uint8Array {
  const pixels = Uint8Array.from([0xff, 0xff, 0x00, 0x00, 0x80, 0x80, 0x80, 0x80]);
  return tag(36, concatBytes(u16(id), [5], u16(2), u16(1), zlib.deflateSync(pixels)), true);
}

/** A stand-in JPEG behind the pre-SWF 8 erroneous header. */
export const FAKE_JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xff, 0xd9]);

/** A movie with one of nearly everything the parser reads. */
export function richSwf(compression: 'none' | 'zlib' | 'lzma' = 'none'): Uint8Array {
  const inner = buildSwf({ version: 9, tags: [tag(12, traceActions('inner movie')), tag(1)] });
  return buildSwf({
    compression,
    version: 10,
    tags: [
      tag(69, u32(0x08 | 0x01)),
      tag(9, [0x33, 0x66, 0x99]),
      tag(77, cstr('<rdf:RDF>demo</rdf:RDF>')),
      tag(41, [...u32(3), ...u32(6), 4, 6, ...u32(23201), ...u32(0), ...u32(0x5e2b6a00), ...u32(0x0000013a)]),
      tag(24),
      doAbc('frame1', abcBlock()),
      symbolClass([
        [0, 'demo.Main'],
        [5, 'demo.Main_payload'],
      ]),
      tag(56, [...u16(1), ...u16(6), ...cstr('Logo')]),
      binaryData(5, inner),
      losslessBitmap(6),
      tag(21, concatBytes(u16(7), [0xff, 0xd9, 0xff, 0xd8], FAKE_JPEG)),
      tag(14, concatBytes(u16(8), [(2 << 4) | (3 << 2) | 2 | 1], u32(1152), [0, 0], [0xff, 0xfb, 0x90, 0x00])),
      tag(48, concatBytes(u16(9), [0, 0, 5], Buffer.from('Arial'), u16(0), u16(0))),
      tag(43, cstr('start')),
      tag(12, traceActions('deposit must be positive', 'decompilator')),
      tag(39, concatBytes(u16(10), u16(1), tag(12, traceActions('in a sprite')), tag(1), tag(0))),
      tag(1),
    ],
  });
}
