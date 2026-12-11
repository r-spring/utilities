import { createHash } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import { UserError } from '../types.js';
import { crc32 } from './crc32.js';

/**
 * A small, in-memory `.xz` decoder (LZMA2, optionally with the x86 BCJ or delta
 * filter), for tool downloads published only as `.tar.xz` (7-Zip, UPX, innoextract
 * for Linux and macOS). Node has no xz support of its own.
 *
 * It follows the xz file format 1.1.0 and the LZMA reference decoder (LzmaSpec.cpp),
 * with LZMA2 chunk handling as in xz-embedded. Everything decoded stays in one
 * buffer, which is also the dictionary, so input and output are limited in size.
 * Integrity: block headers, the index and footers are CRC32-checked; block data is
 * checked when the stream uses CRC32 or SHA-256 (CRC64 is not verified; downloads
 * are verified by their pinned SHA-256 anyway).
 */

export class XzError extends UserError {
  constructor(message: string) {
    super(`The xz data cannot be decoded: ${message}.`);
    this.name = 'XzError';
  }
}

export interface XzDecodeOptions {
  /** Refuse to produce more than this many bytes. Default 512 MiB. */
  maxOutputBytes?: number | undefined;
}

const STREAM_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00];
const DEFAULT_MAX_OUTPUT = 512 * 1024 * 1024;
const CHECK_SIZES = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];

export function isXz(bytes: Uint8Array): boolean {
  return STREAM_MAGIC.every((b, i) => bytes[i] === b);
}

/** The decoded bytes; also the LZMA dictionary. */
class Output {
  buf: Uint8Array;
  pos = 0;
  constructor(private readonly max: number) {
    this.buf = new Uint8Array(Math.min(1 << 20, Math.max(1, max)));
  }
  ensure(extra: number): void {
    const need = this.pos + extra;
    if (need > this.max) throw new XzError(`it unpacks to more than ${this.max} bytes, the limit`);
    if (need <= this.buf.length) return;
    let size = this.buf.length;
    while (size < need) size *= 2;
    const next = new Uint8Array(Math.min(size, this.max));
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }
}

class Reader {
  constructor(
    readonly data: Uint8Array,
    public pos: number,
  ) {}
  byte(): number {
    if (this.pos >= this.data.length) throw new XzError('the data ends too early');
    return this.data[this.pos++] as number;
  }
  /** xz variable-length integer (up to 9 bytes, 7 bits each). */
  vli(): number {
    let value = 0;
    let scale = 1;
    for (let i = 0; i < 9; i++) {
      const b = this.byte();
      value += (b & 0x7f) * scale;
      if ((b & 0x80) === 0) {
        if (i > 0 && b === 0) throw new XzError('a size field is not in its shortest form');
        return value;
      }
      scale *= 128;
    }
    throw new XzError('a size field is too long');
  }
  u32le(): number {
    const v = ((this.data[this.pos] ?? 0) | ((this.data[this.pos + 1] ?? 0) << 8) | ((this.data[this.pos + 2] ?? 0) << 16) | ((this.data[this.pos + 3] ?? 0) << 24)) >>> 0;
    if (this.pos + 4 > this.data.length) throw new XzError('the data ends too early');
    this.pos += 4;
    return v;
  }
}

// ---------------------------------------------------------------------------
// Range decoder
// ---------------------------------------------------------------------------

const TOP = 0x1000000;

class RangeDecoder {
  range = 0;
  code = 0;
  pos = 0;
  end = 0;
  constructor(private readonly data: Uint8Array) {}

  init(start: number, end: number): void {
    this.pos = start;
    this.end = end;
    if (this.next() !== 0) throw new XzError('an LZMA chunk does not start with a zero byte');
    this.range = 0xffffffff;
    this.code = 0;
    for (let i = 0; i < 4; i++) this.code = ((this.code * 256) + this.next()) >>> 0;
    if (this.code === this.range) throw new XzError('an LZMA chunk has a broken range coder start');
  }

  private next(): number {
    if (this.pos < this.end) return this.data[this.pos++] as number;
    // Reading past the chunk is a sign of damage; zeros make the size checks fail.
    this.pos++;
    return 0;
  }

  bit(probs: Uint16Array, i: number): number {
    const p = probs[i] as number;
    const bound = (this.range >>> 11) * p;
    let bit: number;
    if (this.code < bound) {
      this.range = bound;
      probs[i] = p + ((2048 - p) >>> 5);
      bit = 0;
    } else {
      this.range -= bound;
      this.code -= bound;
      probs[i] = p - (p >>> 5);
      bit = 1;
    }
    if (this.range < TOP) {
      this.range = (this.range * 256) >>> 0;
      this.code = ((this.code * 256) + this.next()) >>> 0;
    }
    return bit;
  }

  direct(count: number): number {
    let result = 0;
    for (let i = 0; i < count; i++) {
      this.range = this.range >>> 1;
      let bit = 0;
      if (this.code >= this.range) {
        this.code -= this.range;
        bit = 1;
      }
      result = result * 2 + bit;
      if (this.range < TOP) {
        this.range = (this.range * 256) >>> 0;
        this.code = ((this.code * 256) + this.next()) >>> 0;
      }
    }
    return result;
  }

  tree(probs: Uint16Array, base: number, bits: number): number {
    let m = 1;
    for (let i = 0; i < bits; i++) m = (m << 1) | this.bit(probs, base + m);
    return m - (1 << bits);
  }

  reverseTree(probs: Uint16Array, base: number, bits: number): number {
    let m = 1;
    let symbol = 0;
    for (let i = 0; i < bits; i++) {
      const b = this.bit(probs, base + m);
      m = (m << 1) | b;
      symbol |= b << i;
    }
    return symbol;
  }
}

// ---------------------------------------------------------------------------
// LZMA2
// ---------------------------------------------------------------------------

const STATES = 12;
const POS_STATES_MAX = 16;
const END_POS_MODEL_INDEX = 14;
const FULL_DISTANCES = 128;
const ALIGN_BITS = 4;
const MATCH_MIN_LEN = 2;
// Length decoder layout in one array: choice, choice2, low[16][8], mid[16][8], high[256].
const LEN_LOW = 2;
const LEN_MID = 2 + POS_STATES_MAX * 8;
const LEN_HIGH = 2 + POS_STATES_MAX * 16;
const LEN_SIZE = LEN_HIGH + 256;

class Lzma2Decoder {
  private lc = 0;
  private lp = 0;
  private pb = 0;
  private literal = new Uint16Array(0x300);
  private readonly isMatch = new Uint16Array(STATES * POS_STATES_MAX);
  private readonly isRep = new Uint16Array(STATES);
  private readonly isRepG0 = new Uint16Array(STATES);
  private readonly isRepG1 = new Uint16Array(STATES);
  private readonly isRepG2 = new Uint16Array(STATES);
  private readonly isRep0Long = new Uint16Array(STATES * POS_STATES_MAX);
  private readonly posSlot = new Uint16Array(4 * 64);
  private readonly posSpecial = new Uint16Array(1 + FULL_DISTANCES - END_POS_MODEL_INDEX);
  private readonly align = new Uint16Array(1 << ALIGN_BITS);
  private readonly len = new Uint16Array(LEN_SIZE);
  private readonly repLen = new Uint16Array(LEN_SIZE);
  private state = 0;
  private rep0 = 0;
  private rep1 = 0;
  private rep2 = 0;
  private rep3 = 0;
  private dictStart = 0;
  private needDictReset = true;
  private needProps = true;
  private readonly rc: RangeDecoder;

  constructor(
    private readonly input: Uint8Array,
    private readonly out: Output,
    private readonly dictSize: number,
  ) {
    this.rc = new RangeDecoder(input);
  }

  private setProps(props: number): void {
    if (props > 224) throw new XzError('invalid LZMA properties');
    this.lc = props % 9;
    const rest = Math.floor(props / 9);
    this.lp = rest % 5;
    this.pb = Math.floor(rest / 5);
    if (this.lc + this.lp > 4) throw new XzError('invalid LZMA2 properties (lc + lp > 4)');
    this.literal = new Uint16Array(0x300 << (this.lc + this.lp));
  }

  private resetState(): void {
    for (const a of [this.literal, this.isMatch, this.isRep, this.isRepG0, this.isRepG1, this.isRepG2, this.isRep0Long, this.posSlot, this.posSpecial, this.align, this.len, this.repLen]) {
      a.fill(1024);
    }
    this.state = 0;
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
  }

  /** Decode an LZMA2 stream that starts at `start`; returns the position after its end marker. */
  decode(start: number): number {
    const r = new Reader(this.input, start);
    for (;;) {
      const control = r.byte();
      if (control === 0x00) return r.pos;
      if (control >= 0xe0 || control === 0x01) {
        this.needProps = true;
        this.needDictReset = false;
        this.dictStart = this.out.pos;
      } else if (this.needDictReset) {
        throw new XzError('the first LZMA2 chunk does not reset the dictionary');
      }
      if (control >= 0x80) {
        const unpacked = (control & 0x1f) * 65536 + r.byte() * 256 + r.byte() + 1;
        const packed = r.byte() * 256 + r.byte() + 1;
        if (control >= 0xc0) {
          this.setProps(r.byte());
          this.needProps = false;
          this.resetState();
        } else if (this.needProps) {
          throw new XzError('an LZMA2 chunk needs properties that were never given');
        } else if (control >= 0xa0) {
          this.resetState();
        }
        if (r.pos + packed > this.input.length) throw new XzError('the data ends too early');
        this.lzmaChunk(r.pos, r.pos + packed, unpacked);
        r.pos += packed;
      } else {
        if (control > 0x02) throw new XzError(`unknown LZMA2 control byte 0x${control.toString(16)}`);
        const size = r.byte() * 256 + r.byte() + 1;
        if (r.pos + size > this.input.length) throw new XzError('the data ends too early');
        this.out.ensure(size);
        this.out.buf.set(this.input.subarray(r.pos, r.pos + size), this.out.pos);
        this.out.pos += size;
        r.pos += size;
      }
    }
  }

  private lzmaChunk(start: number, end: number, unpacked: number): void {
    const out = this.out;
    out.ensure(unpacked);
    const buf = out.buf;
    const rc = this.rc;
    rc.init(start, end);
    const chunkEnd = out.pos + unpacked;
    const pbMask = (1 << this.pb) - 1;
    const lpMask = (1 << this.lp) - 1;
    const lc = this.lc;
    let pos = out.pos;
    let state = this.state;
    let rep0 = this.rep0;
    let rep1 = this.rep1;
    let rep2 = this.rep2;
    let rep3 = this.rep3;

    while (pos < chunkEnd) {
      const rel = pos - this.dictStart;
      const posState = rel & pbMask;
      if (rc.bit(this.isMatch, (state << 4) + posState) === 0) {
        // Literal
        const prev = rel > 0 ? (buf[pos - 1] as number) : 0;
        const base = 0x300 * (((rel & lpMask) << lc) + (prev >>> (8 - lc)));
        let symbol = 1;
        if (state >= 7) {
          if (rep0 >= rel) throw new XzError('a match points before the start of the data');
          let matchByte = buf[pos - rep0 - 1] as number;
          do {
            const matchBit = (matchByte >>> 7) & 1;
            matchByte = (matchByte << 1) & 0xff;
            const b = rc.bit(this.literal, base + ((1 + matchBit) << 8) + symbol);
            symbol = (symbol << 1) | b;
            if (matchBit !== b) break;
          } while (symbol < 0x100);
        }
        while (symbol < 0x100) symbol = (symbol << 1) | rc.bit(this.literal, base + symbol);
        buf[pos++] = symbol - 0x100;
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
        continue;
      }
      let len: number;
      if (rc.bit(this.isRep, state) !== 0) {
        if (rel === 0) throw new XzError('a repeated match comes before any data');
        if (rc.bit(this.isRepG0, state) === 0) {
          if (rc.bit(this.isRep0Long, (state << 4) + posState) === 0) {
            // Short rep: one byte from rep0.
            if (rep0 >= rel) throw new XzError('a match points before the start of the data');
            state = state < 7 ? 9 : 11;
            buf[pos] = buf[pos - rep0 - 1] as number;
            pos++;
            continue;
          }
        } else {
          let dist: number;
          if (rc.bit(this.isRepG1, state) === 0) {
            dist = rep1;
          } else {
            if (rc.bit(this.isRepG2, state) === 0) {
              dist = rep2;
            } else {
              dist = rep3;
              rep3 = rep2;
            }
            rep2 = rep1;
          }
          rep1 = rep0;
          rep0 = dist;
        }
        len = this.decodeLen(this.repLen, posState);
        state = state < 7 ? 8 : 11;
      } else {
        rep3 = rep2;
        rep2 = rep1;
        rep1 = rep0;
        len = this.decodeLen(this.len, posState);
        state = state < 7 ? 7 : 10;
        rep0 = this.decodeDistance(len);
        if (rep0 === 0xffffffff) throw new XzError('an LZMA2 chunk contains an end marker');
      }
      len += MATCH_MIN_LEN;
      if (rep0 >= rel || rep0 >= this.dictSize) throw new XzError('a match points before the start of the data');
      if (pos + len > chunkEnd) throw new XzError('a match runs past the end of its chunk');
      const from = pos - rep0 - 1;
      for (let i = 0; i < len; i++) buf[pos + i] = buf[from + i] as number;
      pos += len;
    }
    out.pos = pos;
    this.state = state;
    this.rep0 = rep0;
    this.rep1 = rep1;
    this.rep2 = rep2;
    this.rep3 = rep3;
  }

  private decodeLen(probs: Uint16Array, posState: number): number {
    const rc = this.rc;
    if (rc.bit(probs, 0) === 0) return rc.tree(probs, LEN_LOW + posState * 8, 3);
    if (rc.bit(probs, 1) === 0) return 8 + rc.tree(probs, LEN_MID + posState * 8, 3);
    return 16 + rc.tree(probs, LEN_HIGH, 8);
  }

  private decodeDistance(len: number): number {
    const rc = this.rc;
    const lenState = Math.min(len, 3);
    const slot = rc.tree(this.posSlot, lenState * 64, 6);
    if (slot < 4) return slot;
    const directBits = (slot >>> 1) - 1;
    let dist = (2 | (slot & 1)) * 2 ** directBits;
    if (slot < END_POS_MODEL_INDEX) {
      dist += rc.reverseTree(this.posSpecial, dist - slot, directBits);
    } else {
      dist += rc.direct(directBits - ALIGN_BITS) * 16;
      dist += rc.reverseTree(this.align, 0, ALIGN_BITS);
    }
    return dist;
  }
}

// ---------------------------------------------------------------------------
// Filters applied after LZMA2
// ---------------------------------------------------------------------------

type Filter = { id: 0x03; distance: number } | { id: 0x04; start: number };

function testMsByte(b: number): boolean {
  return b === 0x00 || b === 0xff;
}

/** x86 BCJ decoder (xz-embedded bcj_x86), over a whole block at once. */
function bcjX86(buf: Uint8Array, start: number, end: number, startOffset: number): void {
  const allowed = [true, true, true, false, true, false, false, false];
  const bitNum = [0, 1, 2, 2, 3, 3, 3, 3];
  const size = end - start;
  if (size <= 4) return;
  let prevPos = -1;
  let prevMask = 0;
  const limit = size - 4;
  for (let i = 0; i < limit; i++) {
    const at = start + i;
    if (((buf[at] as number) & 0xfe) !== 0xe8) continue;
    const gap = i - prevPos;
    if (gap > 3) {
      prevMask = 0;
    } else {
      prevMask = (prevMask << (gap - 1)) & 7;
      if (prevMask !== 0) {
        const b = buf[at + 4 - (bitNum[prevMask] as number)] as number;
        if (!allowed[prevMask] || testMsByte(b)) {
          prevPos = i;
          prevMask = (prevMask << 1) | 1;
          continue;
        }
      }
    }
    prevPos = i;
    if (testMsByte(buf[at + 4] as number)) {
      let src = ((buf[at + 1] as number) | ((buf[at + 2] as number) << 8) | ((buf[at + 3] as number) << 16) | ((buf[at + 4] as number) << 24)) >>> 0;
      let dest: number;
      for (;;) {
        dest = (src - (startOffset + i + 5)) >>> 0;
        if (prevMask === 0) break;
        const j = (bitNum[prevMask] as number) * 8;
        const b = (dest >>> (24 - j)) & 0xff;
        if (!testMsByte(b)) break;
        src = (dest ^ (2 ** (32 - j) - 1)) >>> 0;
      }
      dest &= 0x01ffffff;
      if (dest & 0x01000000) dest = (dest | 0xfe000000) >>> 0;
      buf[at + 1] = dest & 0xff;
      buf[at + 2] = (dest >>> 8) & 0xff;
      buf[at + 3] = (dest >>> 16) & 0xff;
      buf[at + 4] = (dest >>> 24) & 0xff;
      i += 4;
    } else {
      prevMask = (prevMask << 1) | 1;
    }
  }
}

function deltaDecode(buf: Uint8Array, start: number, end: number, distance: number): void {
  for (let i = start + distance; i < end; i++) buf[i] = ((buf[i] as number) + (buf[i - distance] as number)) & 0xff;
}

// ---------------------------------------------------------------------------
// Streams, blocks, index
// ---------------------------------------------------------------------------

/** Decode a whole `.xz` file (one or more concatenated streams). */
export function decodeXz(input: Uint8Array, opts: XzDecodeOptions = {}): Buffer {
  const out = new Output(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT);
  let p = 0;
  let streams = 0;
  while (p < input.length) {
    if (streams > 0) {
      // Stream padding: zero bytes in groups of four.
      while (p + 4 <= input.length && input[p] === 0 && input[p + 1] === 0 && input[p + 2] === 0 && input[p + 3] === 0) p += 4;
      if (p >= input.length) break;
    }
    p = decodeStream(input, p, out);
    streams++;
  }
  if (streams === 0) throw new XzError('the file is empty');
  return Buffer.from(out.buf.buffer, out.buf.byteOffset, out.pos);
}

function decodeStream(input: Uint8Array, start: number, out: Output): number {
  if (!STREAM_MAGIC.every((b, i) => input[start + i] === b)) throw new XzError('the xz signature is missing');
  const flags = input.subarray(start + 6, start + 8);
  if (flags.length < 2 || flags[0] !== 0 || ((flags[1] as number) & 0xf0) !== 0) throw new XzError('unsupported stream flags');
  const r = new Reader(input, start + 8);
  if (r.u32le() !== crc32(flags)) throw new XzError('the stream header checksum does not match');
  const checkType = (flags[1] as number) & 0x0f;
  const checkSize = CHECK_SIZES[checkType] as number;

  let blocks = 0;
  for (;;) {
    const headerStart = r.pos;
    const sizeByte = r.byte();
    if (sizeByte === 0x00) break; // index indicator
    const headerSize = (sizeByte + 1) * 4;
    if (headerStart + headerSize > input.length) throw new XzError('the data ends too early');
    const stored = new Reader(input, headerStart + headerSize - 4).u32le();
    if (stored !== crc32(input.subarray(headerStart, headerStart + headerSize - 4))) throw new XzError('a block header checksum does not match');
    const blockFlags = r.byte();
    if (blockFlags & 0x3c) throw new XzError('a block header uses reserved flags');
    const filterCount = (blockFlags & 0x03) + 1;
    if (blockFlags & 0x40) r.vli();
    const declaredSize = blockFlags & 0x80 ? r.vli() : undefined;
    const filters: Filter[] = [];
    let dictSize = 0;
    for (let i = 0; i < filterCount; i++) {
      const id = r.vli();
      const propsSize = r.vli();
      const props = input.subarray(r.pos, r.pos + propsSize);
      r.pos += propsSize;
      const last = i === filterCount - 1;
      if (id === 0x21) {
        if (!last || propsSize !== 1) throw new XzError('LZMA2 must be the last filter, with one property byte');
        const bits = (props[0] as number) & 0x3f;
        if (bits > 40) throw new XzError('the dictionary size is invalid');
        dictSize = bits === 40 ? 0xffffffff : (2 | (bits & 1)) * 2 ** (Math.floor(bits / 2) + 11);
      } else if (last) {
        throw new XzError(`the last filter is 0x${id.toString(16)}, not LZMA2`);
      } else if (id === 0x03 && propsSize === 1) {
        filters.push({ id: 0x03, distance: (props[0] as number) + 1 });
      } else if (id === 0x04 && (propsSize === 0 || propsSize === 4)) {
        const startOffset = propsSize === 4 ? new Reader(props, 0).u32le() : 0;
        filters.push({ id: 0x04, start: startOffset });
      } else {
        throw new XzError(`filter 0x${id.toString(16)} is not supported (only LZMA2, x86 BCJ and delta are)`);
      }
    }
    const dataStart = headerStart + headerSize;
    const blockOut = out.pos;
    const lzma2 = new Lzma2Decoder(input, out, dictSize);
    let q = lzma2.decode(dataStart);
    if (declaredSize !== undefined && out.pos - blockOut !== declaredSize) throw new XzError('a block is not the size its header says');
    for (const f of filters.reverse()) {
      if (f.id === 0x04) bcjX86(out.buf, blockOut, out.pos, f.start);
      else deltaDecode(out.buf, blockOut, out.pos, f.distance);
    }
    // Block padding to a multiple of four, then the check.
    while ((q - headerStart) % 4 !== 0) {
      if (input[q] !== 0) throw new XzError('block padding is not zero');
      q++;
    }
    if (q + checkSize > input.length) throw new XzError('the data ends too early');
    const check = input.subarray(q, q + checkSize);
    const data = out.buf.subarray(blockOut, out.pos);
    if (checkType === 0x01 && new Reader(check, 0).u32le() !== crc32(data)) throw new XzError('a block failed its CRC32 check');
    if (checkType === 0x0a && !Buffer.from(check).equals(createHash('sha256').update(data).digest())) {
      throw new XzError('a block failed its SHA-256 check');
    }
    r.pos = q + checkSize;
    blocks++;
  }

  // Index: count, then (unpadded size, uncompressed size) per block, padding, CRC32.
  const indexStart = r.pos - 1;
  const records = r.vli();
  if (records !== blocks) throw new XzError('the index does not match the blocks');
  for (let i = 0; i < records; i++) {
    r.vli();
    r.vli();
  }
  while ((r.pos - indexStart) % 4 !== 0) {
    if (r.byte() !== 0) throw new XzError('index padding is not zero');
  }
  const indexCrc = r.u32le();
  if (indexCrc !== crc32(input.subarray(indexStart, r.pos - 4))) throw new XzError('the index checksum does not match');

  // Footer: CRC32, backward size, flags, "YZ".
  const footerStart = r.pos;
  if (footerStart + 12 > input.length) throw new XzError('the stream footer is missing');
  if (input[footerStart + 10] !== 0x59 || input[footerStart + 11] !== 0x5a) throw new XzError('the stream footer is damaged');
  if (input[footerStart + 8] !== flags[0] || input[footerStart + 9] !== flags[1]) throw new XzError('the stream footer flags do not match its header');
  return footerStart + 12;
}

/**
 * A stream that collects `.xz` data and emits the decoded bytes at the end. For tool
 * downloads only (a few MB): both sides are held in memory, within the given limits.
 */
export class XzDecodeStream extends Transform {
  private chunks: Buffer[] = [];
  private size = 0;
  constructor(
    private readonly maxInputBytes: number,
    private readonly maxOutputBytes: number,
  ) {
    super();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.size += chunk.length;
    if (this.size > this.maxInputBytes) {
      cb(new XzError(`the file is larger than ${this.maxInputBytes} bytes, too large to decode here`));
      return;
    }
    this.chunks.push(chunk);
    cb();
  }

  override _flush(cb: TransformCallback): void {
    let decoded: Buffer;
    try {
      decoded = decodeXz(Buffer.concat(this.chunks), { maxOutputBytes: this.maxOutputBytes });
    } catch (err) {
      cb(err as Error);
      return;
    }
    this.chunks = [];
    const step = 1 << 20;
    for (let o = 0; o < decoded.length; o += step) this.push(decoded.subarray(o, Math.min(decoded.length, o + step)));
    cb();
  }
}
