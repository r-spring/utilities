/**
 * A plain LZMA ("LZMA1") decoder, for SWF files compressed with LZMA ("ZWS").
 *
 * Written from Igor Pavlov's LZMA specification (LzmaSpec.cpp, public domain). The
 * whole output is kept in memory, so the dictionary is simply the output so far.
 * archive/xz.ts decodes LZMA2, whose chunked framing differs; the two share no code.
 */

export class LzmaError extends Error {}

export interface LzmaProperties {
  lc: number;
  lp: number;
  pb: number;
  dictSize: number;
}

/** The 5-byte properties header: one byte for lc/lp/pb, then the dictionary size. */
export function parseLzmaProperties(props: Uint8Array): LzmaProperties {
  if (props.length < 5) throw new LzmaError('The LZMA properties are cut short.');
  let d = props[0] as number;
  if (d >= 9 * 5 * 5) throw new LzmaError(`Bad LZMA properties byte 0x${d.toString(16)}.`);
  const lc = d % 9;
  d = Math.floor(d / 9);
  const lp = d % 5;
  const pb = Math.floor(d / 5);
  const dictSize = ((props[1] as number) | ((props[2] as number) << 8) | ((props[3] as number) << 16) | ((props[4] as number) << 24)) >>> 0;
  return { lc, lp, pb, dictSize };
}

const TOP = 1 << 24;
const PROB_BITS = 11;
const PROB_INIT = 1 << (PROB_BITS - 1);
const MOVE_BITS = 5;
const STATES = 12;
const POS_STATES_MAX = 1 << 4;
const END_POS_MODEL_INDEX = 14;
const FULL_DISTANCES = 1 << (END_POS_MODEL_INDEX >> 1);
const ALIGN_BITS = 4;
const LEN_TO_POS_STATES = 4;
const MATCH_MIN_LEN = 2;
/** Overreading the input by more than this means the data is cut short, not merely ending. */
const OVERREAD_SLACK = 4;

function probs(n: number): Uint16Array {
  return new Uint16Array(n).fill(PROB_INIT);
}

class RangeDecoder {
  range = 0xffffffff;
  code = 0;
  overread = 0;

  constructor(
    private readonly data: Uint8Array,
    private pos: number,
  ) {
    // The first byte is always 0. LzmaSpec only flags a bad start and goes on; so does
    // this, and the distance checks below catch data that really is corrupt.
    this.next();
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | this.next()) >>> 0;
  }

  get position(): number {
    return this.pos;
  }

  private next(): number {
    if (this.pos < this.data.length) return this.data[this.pos++] as number;
    if (++this.overread > OVERREAD_SLACK) throw new LzmaError('The LZMA data ends before the file does: the file is cut short.');
    return 0;
  }

  private normalize(): void {
    if (this.range < TOP) {
      this.range = (this.range << 8) >>> 0;
      this.code = ((this.code << 8) | this.next()) >>> 0;
    }
  }

  /** The range coder has reached a clean end (code 0). */
  finishedOk(): boolean {
    return this.code === 0;
  }

  direct(count: number): number {
    let res = 0;
    for (let i = 0; i < count; i++) {
      this.range = this.range >>> 1;
      const code = (this.code - this.range) >>> 0;
      const t = code >>> 31 ? -1 : 0; // 0 when the subtraction did not wrap
      this.code = (code + (this.range & t)) >>> 0;
      this.normalize();
      res = res * 2 + t + 1;
    }
    return res;
  }

  bit(p: Uint16Array, i: number): number {
    const v = p[i] as number;
    const bound = (this.range >>> PROB_BITS) * v;
    let sym: number;
    if (this.code < bound) {
      p[i] = v + (((1 << PROB_BITS) - v) >>> MOVE_BITS);
      this.range = bound;
      sym = 0;
    } else {
      p[i] = v - (v >>> MOVE_BITS);
      this.code -= bound;
      this.range -= bound;
      sym = 1;
    }
    this.normalize();
    return sym;
  }

  tree(p: Uint16Array, base: number, bits: number): number {
    let m = 1;
    for (let i = 0; i < bits; i++) m = (m << 1) + this.bit(p, base + m);
    return m - (1 << bits);
  }

  reverseTree(p: Uint16Array, base: number, bits: number): number {
    let m = 1;
    let sym = 0;
    for (let i = 0; i < bits; i++) {
      const b = this.bit(p, base + m);
      m = (m << 1) + b;
      sym |= b << i;
    }
    return sym;
  }
}

/** Length coder layout: choice, choice2, low[16][8], mid[16][8], high[256]. */
const LEN_LOW = 2;
const LEN_MID = LEN_LOW + POS_STATES_MAX * 8;
const LEN_HIGH = LEN_MID + POS_STATES_MAX * 8;
const LEN_SIZE = LEN_HIGH + 256;

function decodeLen(rc: RangeDecoder, p: Uint16Array, posState: number): number {
  if (rc.bit(p, 0) === 0) return rc.tree(p, LEN_LOW + posState * 8, 3);
  if (rc.bit(p, 1) === 0) return 8 + rc.tree(p, LEN_MID + posState * 8, 3);
  return 16 + rc.tree(p, LEN_HIGH, 8);
}

export interface LzmaDecodeOptions {
  /** Refuse to produce more than this many bytes. */
  maxOutput?: number;
}

export interface LzmaResult {
  data: Uint8Array;
  /** Bytes of input used, from `start`. */
  consumed: number;
  /** The stream ended with an end marker rather than at the expected size. */
  endMarker: boolean;
}

/**
 * Decode raw LZMA data (no .lzma header) that starts at `start`, given its properties.
 * `outSize` is the expected size when known; the stream may also end with a marker.
 */
export function decodeLzma(props: LzmaProperties, input: Uint8Array, start: number, outSize: number | undefined, opts: LzmaDecodeOptions = {}): LzmaResult {
  const { lc, lp, pb } = props;
  const max = opts.maxOutput ?? 512 * 1024 * 1024;
  if (outSize !== undefined && outSize > max) throw new LzmaError(`The data would unpack to ${outSize} bytes, above the ${max}-byte limit.`);
  let out = new Uint8Array(outSize ?? Math.min(max, Math.max(1024, (input.length - start) * 4)));
  let outPos = 0;
  const grow = (need: number): void => {
    if (need <= out.length) return;
    if (need > max) throw new LzmaError(`The data unpacks to more than the ${max}-byte limit.`);
    const next = new Uint8Array(Math.min(max, Math.max(need, out.length * 2)));
    next.set(out.subarray(0, outPos));
    out = next;
  };

  const rc = new RangeDecoder(input, start);
  const literal = probs(0x300 << (lc + lp));
  const posSlot = probs(LEN_TO_POS_STATES << 6);
  const posDecoders = probs(1 + FULL_DISTANCES - END_POS_MODEL_INDEX);
  const align = probs(1 << ALIGN_BITS);
  const isMatch = probs(STATES << 4);
  const isRep = probs(STATES);
  const isRepG0 = probs(STATES);
  const isRepG1 = probs(STATES);
  const isRepG2 = probs(STATES);
  const isRep0Long = probs(STATES << 4);
  const lenCoder = probs(LEN_SIZE);
  const repLenCoder = probs(LEN_SIZE);
  const pbMask = (1 << pb) - 1;
  const lpMask = (1 << lp) - 1;

  let state = 0;
  let rep0 = 0;
  let rep1 = 0;
  let rep2 = 0;
  let rep3 = 0;
  let endMarker = false;

  const decodeDistance = (len: number): number => {
    const lenState = Math.min(len, LEN_TO_POS_STATES - 1);
    const slot = rc.tree(posSlot, lenState << 6, 6);
    if (slot < 4) return slot;
    const directBits = (slot >>> 1) - 1;
    let dist = (2 | (slot & 1)) * 2 ** directBits;
    if (slot < END_POS_MODEL_INDEX) dist += rc.reverseTree(posDecoders, dist - slot, directBits);
    else {
      dist += rc.direct(directBits - ALIGN_BITS) * 2 ** ALIGN_BITS;
      dist += rc.reverseTree(align, 0, ALIGN_BITS);
    }
    return dist;
  };

  for (;;) {
    if (outSize !== undefined && outPos >= outSize) break;
    const posState = outPos & pbMask;

    if (rc.bit(isMatch, (state << 4) + posState) === 0) {
      grow(outPos + 1);
      const prev = outPos > 0 ? (out[outPos - 1] as number) : 0;
      const base = 0x300 * (((outPos & lpMask) << lc) + (prev >>> (8 - lc)));
      let symbol = 1;
      if (state >= 7) {
        let matchByte = out[outPos - rep0 - 1] as number;
        do {
          const matchBit = (matchByte >>> 7) & 1;
          matchByte <<= 1;
          const b = rc.bit(literal, base + ((1 + matchBit) << 8) + symbol);
          symbol = (symbol << 1) | b;
          if (matchBit !== b) break;
        } while (symbol < 0x100);
      }
      while (symbol < 0x100) symbol = (symbol << 1) | rc.bit(literal, base + symbol);
      out[outPos++] = symbol - 0x100;
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      continue;
    }

    let len: number;
    if (rc.bit(isRep, state) !== 0) {
      if (outPos === 0) throw new LzmaError('The LZMA data is corrupt (a repeat before any output).');
      if (rc.bit(isRepG0, state) === 0) {
        if (rc.bit(isRep0Long, (state << 4) + posState) === 0) {
          state = state < 7 ? 9 : 11;
          grow(outPos + 1);
          out[outPos] = out[outPos - rep0 - 1] as number;
          outPos++;
          continue;
        }
      } else {
        let dist: number;
        if (rc.bit(isRepG1, state) === 0) dist = rep1;
        else {
          if (rc.bit(isRepG2, state) === 0) dist = rep2;
          else {
            dist = rep3;
            rep3 = rep2;
          }
          rep2 = rep1;
        }
        rep1 = rep0;
        rep0 = dist;
      }
      len = decodeLen(rc, repLenCoder, posState);
      state = state < 7 ? 8 : 11;
    } else {
      rep3 = rep2;
      rep2 = rep1;
      rep1 = rep0;
      len = decodeLen(rc, lenCoder, posState);
      state = state < 7 ? 7 : 10;
      rep0 = decodeDistance(len);
      if (rep0 === 0xffffffff) {
        if (!rc.finishedOk()) throw new LzmaError('The LZMA data is corrupt (bad end marker).');
        endMarker = true;
        break;
      }
      if (rep0 >= outPos) throw new LzmaError(`The LZMA data is corrupt (a match reaches ${rep0 + 1} bytes back from byte ${outPos}).`);
    }

    len += MATCH_MIN_LEN;
    if (outSize !== undefined && outPos + len > outSize) throw new LzmaError('The LZMA data is corrupt (a match runs past the expected size).');
    grow(outPos + len);
    for (let i = 0; i < len; i++, outPos++) out[outPos] = out[outPos - rep0 - 1] as number;
  }

  if (outSize !== undefined && outPos < outSize) throw new LzmaError(`The LZMA data ended after ${outPos} of ${outSize} bytes.`);
  return { data: out.subarray(0, outPos), consumed: rc.position - start, endMarker };
}
