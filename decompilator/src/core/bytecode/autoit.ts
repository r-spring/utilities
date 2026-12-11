import { ByteReader, ParseError, decodeText } from './reader.js';
import { AUTOIT_FUNCTIONS, AUTOIT_KEYWORDS, AUTOIT_MACROS } from './autoitNames.js';

/**
 * Compiled AutoIt v3 scripts: the AU3 archive Aut2Exe stores in a program (the
 * "SCRIPT" RCDATA resource, or the overlay of older versions) or in an .a3x file.
 *
 * A TypeScript port of autoit-ripper (MIT, nazywam/AutoIt-Ripper at d60d449): the EA05
 * (AutoIt 3.2.0 to 3.2.5, Mersenne Twister cipher) and EA06 (AutoIt 3.2.6 and later,
 * LAME cipher) archives, their LZ decompressor, and the token stream AutoIt 3.2.6+
 * compiles a script to, turned back into source. Comments and the original layout are
 * not stored, so they cannot come back; names and strings do.
 */

/** The 16 bytes before "AU3!" in every archive. */
export const AU3_MAGIC = Uint8Array.from([0xa3, 0x48, 0x4b, 0xbe, 0x98, 0x6c, 0x4a, 0xa9, 0x99, 0x4c, 0x53, 0x0a, 0x86, 0xd6, 0x48, 0x7d]);

export type Au3Version = 'EA05' | 'EA06';

// ---------------------------------------------------------------------------
// The two ciphers: XOR with a pseudo-random stream
// ---------------------------------------------------------------------------

/** EA05: a Mersenne Twister variant, one byte per output word. */
export function mtXor(data: Uint8Array, seed: number): Uint8Array {
  const state = new Uint32Array(624);
  state[0] = seed >>> 0;
  for (let i = 1; i < 624; i++) {
    const last = state[i - 1] as number;
    state[i] = (Math.imul(0x6c078965, (last ^ (last >>> 30)) >>> 0) + i) >>> 0;
  }
  const s = (i: number): number => state[i] as number;
  const twist = (): void => {
    for (let i = 0; i < 227; i++) {
      let v = s(i + 397) ^ ((s(i) ^ ((s(i + 1) ^ s(i)) & 0x7ffffffe)) >>> 1);
      if (s(i + 1) & 1) v ^= 0x9908b0df;
      state[i] = v >>> 0;
    }
    for (let i = 0; i < 396; i++) {
      let v = s(i) ^ ((s(i + 227) ^ ((s(i + 228) ^ s(i + 227)) & 0x7ffffffe)) >>> 1);
      if (s(i + 228) & 1) v ^= 0x9908b0df;
      state[227 + i] = v >>> 0;
    }
    let v = s(396) ^ ((s(623) ^ ((s(0) ^ s(623)) & 0x7ffffffe)) >>> 1);
    if (s(0) & 1) v ^= 0x9908b0df;
    state[623] = v >>> 0;
  };
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    if (i % 624 === 0) twist();
    let r = s(i % 624);
    r = (((((r >>> 11) ^ r) & 0xff3a58ad) << 7) ^ (r >>> 11) ^ r) >>> 0;
    const t = (((r & 0xffffdf8c) << 15) ^ r) >>> 0;
    r = (t ^ (t >>> 18)) >>> 1;
    out[i] = (data[i] as number) ^ (r & 0xff);
  }
  return out;
}

/** EA06: the LAME generator. Each output byte is the top byte of every second word. */
export function lameXor(data: Uint8Array, seed: number): Uint8Array {
  const grp = new Uint32Array(17);
  let c0 = 0;
  let c1 = 10;
  const rol = (x: number, n: number): number => ((x << n) | (x >>> (32 - n))) >>> 0;
  const next = (): number => {
    const v = (rol(grp[c0] as number, 9) + rol(grp[c1] as number, 13)) >>> 0;
    grp[c0] = v;
    c0 = c0 === 0 ? 16 : c0 - 1;
    c1 = c1 === 0 ? 16 : c1 - 1;
    // autoit-ripper builds the double 1 + v / 2^32 and keeps (d - 1) * 256: the top byte.
    return v;
  };
  let x = seed >>> 0;
  for (let i = 0; i < 17; i++) {
    x = (1 - Math.imul(x, 0x53a9b4fb)) >>> 0;
    grp[i] = x;
  }
  for (let i = 0; i < 9; i++) next();
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) {
    next();
    out[i] = (data[i] as number) ^ (next() >>> 24);
  }
  return out;
}

export function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(data.length, i + 3800);
    for (; i < end; i++) {
      a += data[i] as number;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------------------
// Decompression (EA05, EA06 and the older JB00)
// ---------------------------------------------------------------------------

class BitReader {
  private pos = 0;
  constructor(
    private readonly data: Uint8Array,
    private readonly start: number,
  ) {}

  bits(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) {
      const at = this.start * 8 + this.pos;
      if (at >= this.data.length * 8) throw new ParseError('the compressed data ends early', this.data.length);
      v = v * 2 + (((this.data[at >> 3] as number) >> (7 - (at & 7))) & 1);
      this.pos++;
    }
    return v;
  }
}

/** Match lengths: groups of 2, 3, 5, 8 and 8 bits, each all-ones meaning "more follows". */
function matchLength(b: BitReader): number {
  const groups: [number, number][] = [
    [3, 2],
    [6, 3],
    [13, 5],
    [44, 8],
    [299, 8],
  ];
  for (const [base, bits] of groups) {
    const v = b.bits(bits);
    if (v !== 2 ** bits - 1) return base + v;
  }
  let length = 299;
  for (;;) {
    length += 255;
    const v = b.bits(8);
    if (v !== 255) return length + v;
  }
}

export const AU3_MAX_UNPACKED = 256 * 1024 * 1024;

/** Undo AutoIt's compression: "EA05", "EA06" or "JB00", a big-endian size, then the bits. */
export function au3Decompress(data: Uint8Array, max = AU3_MAX_UNPACKED): Uint8Array {
  if (data.length < 8) throw new ParseError('the compressed data is cut short', 0);
  const magic = String.fromCharCode(...data.subarray(0, 4));
  const size = ((data[4] as number) * 2 ** 24 + (((data[5] as number) << 16) | ((data[6] as number) << 8) | (data[7] as number))) >>> 0;
  if (magic === 'JB01') throw new ParseError('JB01 compression (AutoHotkey) is not supported', 0);
  if (magic !== 'EA05' && magic !== 'EA06' && magic !== 'JB00') throw new ParseError(`unknown compression "${magic.replace(/[^\x20-\x7e]/g, '?')}"`, 0);
  if (size > max) throw new ParseError(`the data would unpack to ${size} bytes, above the ${max}-byte limit`, 4);
  const literal = magic === 'EA06' ? 1 : 0;
  const b = new BitReader(data, 8);
  const out = new Uint8Array(size);
  let pos = 0;
  while (pos < size) {
    if (b.bits(1) === literal) {
      out[pos++] = b.bits(8);
      continue;
    }
    let offset: number;
    let length: number;
    if (magic === 'JB00') {
      offset = b.bits(13) + 3;
      length = b.bits(4) + 3;
    } else {
      offset = b.bits(15);
      length = matchLength(b);
    }
    if (offset === 0 || offset > pos) throw new ParseError(`a back-reference of ${offset} bytes at output byte ${pos} reaches before the start`, 8);
    for (let i = 0; i < length && pos < size; i++, pos++) out[pos] = out[pos - offset] as number;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The archive
// ---------------------------------------------------------------------------

export interface Au3Keys {
  unicode: boolean;
  type: number;
  subType: [number, number];
  name: [number, number];
  size: number;
  crc: number;
  content: number;
  decrypt(data: Uint8Array, seed: number): Uint8Array;
}

const EA05_KEYS: Au3Keys = { unicode: false, type: 0x16fa, subType: [0x29bc, 0xa25e], name: [0x29ac, 0xf25e], size: 0x45aa, crc: 0xc3d2, content: 0x22af, decrypt: mtXor };
const EA06_KEYS: Au3Keys = { unicode: true, type: 0x18ee, subType: [0xadbc, 0xb33f], name: [0xf820, 0xf479], size: 0x87bc, crc: 0xa685, content: 0x2477, decrypt: lameXor };

export const KEYS: Readonly<Record<Au3Version, Au3Keys>> = { EA05: EA05_KEYS, EA06: EA06_KEYS };

export const SCRIPT_TOKENS = '>>>AUTOIT SCRIPT<<<';
export const SCRIPT_UNICODE = '>AUTOIT UNICODE SCRIPT<';
export const SCRIPT_TEXT = '>AUTOIT SCRIPT<';
export const NO_CMDEXECUTE = '>>>AUTOIT NO CMDEXECUTE<<<';

export type Au3EntryKind = 'script' | 'file' | 'marker';

export interface Au3Entry {
  /** The type string: one of the script markers, or the source path of a FileInstall file. */
  type: string;
  /** The path the script or file had where it was compiled. */
  name: string;
  kind: Au3EntryKind;
  compressed: boolean;
  /** Unpacked and stored sizes. */
  size: number;
  storedSize: number;
  created?: Date | undefined;
  modified?: Date | undefined;
  /** The decrypted, unpacked content; absent when it could not be recovered. */
  data?: Uint8Array | undefined;
  error?: string | undefined;
}

export interface Au3Archive {
  version: Au3Version;
  /** Where the 16-byte marker starts in the file. */
  offset: number;
  entries: Au3Entry[];
  problems: string[];
}

/** Every place an archive starts: the marker, "AU3!", then "EA05" or "EA06". */
export function findAu3(bytes: Uint8Array): { offset: number; version: Au3Version }[] {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found: { offset: number; version: Au3Version }[] = [];
  for (let at = buf.indexOf(AU3_MAGIC); at >= 0 && found.length < 16; at = buf.indexOf(AU3_MAGIC, at + 1)) {
    const tag = buf.toString('latin1', at + 16, at + 24);
    if (tag === 'AU3!EA05' || tag === 'AU3!EA06') found.push({ offset: at, version: tag.slice(4) as Au3Version });
  }
  return found;
}

function readString(r: ByteReader, keys: Au3Keys, k: [number, number]): string {
  const length = (r.u32() ^ k[0]) >>> 0;
  const bytes = keys.unicode ? length * 2 : length;
  if (bytes > r.remaining) r.fail(`a name of ${length} characters cannot fit in the file`);
  const plain = keys.decrypt(r.take(bytes), (length + k[1]) % 2 ** 32);
  return keys.unicode ? Buffer.from(plain).toString('utf16le') : decodeText(plain);
}

/** A FILETIME (100 ns since 1601), stored high word first; undefined when implausible. */
function fileTime(high: number, low: number): Date | undefined {
  const ms = (high * 2 ** 32 + low) / 10_000 - 11_644_473_600_000;
  return ms > 315_532_800_000 && ms < 4_102_444_800_000 ? new Date(ms) : undefined;
}

/**
 * Read the archive at `at` (see findAu3). Damage stops the reading and is named in
 * `problems`. With `contents: false` only the entry headers are read (for detection).
 */
export function readAu3(bytes: Uint8Array, at: { offset: number; version: Au3Version }, opts: { contents?: boolean; max?: number } = {}): Au3Archive {
  const max = opts.max ?? AU3_MAX_UNPACKED;
  const keys = KEYS[at.version];
  const archive: Au3Archive = { version: at.version, offset: at.offset, entries: [], problems: [] };
  const r = new ByteReader(bytes, at.offset + 24);
  try {
    const head = r.take(16, 'the archive header');
    // EA05 seeds the content cipher with the sum of these bytes; EA06 does not.
    const checksum = at.version === 'EA05' ? head.reduce((n, v) => n + v, 0) : 0;
    while (r.remaining >= 4) {
      const mark = keys.decrypt(r.take(4), keys.type);
      if (String.fromCharCode(...mark) !== 'FILE') break;
      const type = readString(r, keys, keys.subType);
      const name = readString(r, keys, keys.name);
      if (type === NO_CMDEXECUTE) {
        r.skip(1);
        r.skip(((r.u32() ^ keys.size) >>> 0) + 0x18, 'a marker entry');
        archive.entries.push({ type, name, kind: 'marker', compressed: false, size: 0, storedSize: 0 });
        continue;
      }
      const compressed = r.u8() === 1;
      const storedSize = (r.u32() ^ keys.size) >>> 0;
      const size = (r.u32() ^ keys.size) >>> 0;
      const crc = (r.u32() ^ keys.crc) >>> 0;
      const created = fileTime(r.u32(), r.u32());
      const modified = fileTime(r.u32(), r.u32());
      const kind: Au3EntryKind = type === SCRIPT_TOKENS || type === SCRIPT_UNICODE || type === SCRIPT_TEXT ? 'script' : 'file';
      const entry: Au3Entry = { type, name, kind, compressed, size, storedSize, created, modified };
      archive.entries.push(entry);
      if (storedSize > r.remaining) {
        entry.error = `it claims ${storedSize} bytes; only ${r.remaining} are left`;
        archive.problems.push(`"${name || type}": ${entry.error}.`);
        break;
      }
      if (opts.contents === false) {
        r.skip(storedSize);
        continue;
      }
      const raw = keys.decrypt(r.take(storedSize), checksum + keys.content);
      if (adler32(raw) !== crc) {
        entry.error = 'its checksum does not match after decryption (a modified AutoIt or a damaged file)';
        archive.problems.push(`"${name || type}": ${entry.error}.`);
        break;
      }
      try {
        entry.data = compressed ? au3Decompress(raw, max) : raw;
      } catch (err) {
        entry.error = `it cannot be unpacked: ${err instanceof Error ? err.message : String(err)}`;
        archive.problems.push(`"${name || type}": ${entry.error}.`);
      }
    }
  } catch (err) {
    archive.problems.push(`The archive is cut short or damaged: ${err instanceof Error ? err.message : String(err)}.`);
  }
  return archive;
}

// ---------------------------------------------------------------------------
// The token stream (AutoIt 3.2.6 and later) back to source
// ---------------------------------------------------------------------------

const upperMap = (names: readonly string[]): Map<string, string> => new Map(names.map((n) => [n.toUpperCase(), n]));
const KEYWORD_BY_NAME = upperMap(AUTOIT_KEYWORDS);
const FUNCTION_BY_NAME = upperMap(AUTOIT_FUNCTIONS);
const MACRO_BY_NAME = upperMap(AUTOIT_MACROS);

const OPERATORS: Readonly<Record<number, string>> = {
  0x40: ',',
  0x41: '=',
  0x42: '>',
  0x43: '<',
  0x44: '<>',
  0x45: '>=',
  0x46: '<=',
  0x47: '(',
  0x48: ')',
  0x49: '+',
  0x4a: '-',
  0x4b: '/',
  0x4c: '*',
  0x4d: '&',
  0x4e: '[',
  0x4f: ']',
  0x50: '==',
  0x51: '^',
  0x52: '+=',
  0x53: '-=',
  0x54: '/=',
  0x55: '*=',
  0x56: '&=',
  0x57: '?',
  0x58: ':',
};

type TokenKind = 'keyword' | 'name' | 'value' | 'member' | 'open' | 'close' | 'comma' | 'op';

interface Token {
  text: string;
  kind: TokenKind;
}

/** Tokens to a line, spaced as people write AutoIt: `Func Deposit($amount)`, `$a[1]`, `$o.Method()`. */
function joinTokens(tokens: Token[]): string {
  let s = '';
  let prev: Token | undefined;
  for (const t of tokens) {
    let space = prev !== undefined;
    if (prev) {
      if (t.kind === 'close' || t.kind === 'comma' || t.kind === 'member') space = false;
      else if (prev.kind === 'open') space = false;
      else if (t.kind === 'open' && (prev.kind === 'name' || prev.kind === 'close' || prev.kind === 'member')) space = false;
    }
    s += (space ? ' ' : '') + t.text;
    prev = t;
  }
  return s;
}

function formatFloat(v: number): string {
  if (Number.isInteger(v) && Math.abs(v) < 1e16) return `${v}.0`;
  return String(v);
}

const OPENS = ['While', 'Do', 'For', 'Select', 'Switch', 'Func', 'If', 'With'];
const MIDDLES = ['Case', 'Else', 'ElseIf'];
const CLOSES = ['WEnd', 'Until', 'Next', 'EndSelect', 'EndSwitch', 'EndFunc', 'EndIf', 'EndWith'];

/** Turn the token stream of ">>>AUTOIT SCRIPT<<<" back into source text. */
export function deassembleAu3(data: Uint8Array): { text: string; lines: number; problems: string[] } {
  const r = new ByteReader(data);
  const problems: string[] = [];
  const out: string[] = [];
  let indent = 0;
  let nextIndent = 0;
  let line: Token[] = [];
  const xored = (): string => {
    const n = r.u32();
    if (n * 2 > r.remaining) r.fail(`a string of ${n} characters cannot fit in the script`);
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode((r.u16() ^ n) & 0xffff);
    return s;
  };
  const keyword = (word: string): Token => {
    if (OPENS.includes(word)) nextIndent++;
    if (MIDDLES.includes(word)) indent--;
    if (CLOSES.includes(word)) {
      nextIndent--;
      indent--;
    }
    // A one-line If: something follows Then on the same line.
    if (word === 'Then' && r.peek() !== 0x7f) nextIndent--;
    if (word === 'EndFunc') nextIndent = 0;
    return { text: word, kind: 'keyword' };
  };

  let total = 0;
  try {
    total = r.u32();
    while (out.length < total) {
      if (r.atEnd) {
        problems.push(`The script ends after ${out.length} of ${total} lines.`);
        break;
      }
      const op = r.u8();
      if (op === 0x7f) {
        out.push('\t'.repeat(Math.max(0, indent)) + joinTokens(line));
        line = [];
        indent = nextIndent;
        continue;
      }
      const operator = OPERATORS[op];
      if (operator !== undefined) {
        const kind: TokenKind = operator === ',' ? 'comma' : operator === '(' || operator === '[' ? 'open' : operator === ')' || operator === ']' ? 'close' : 'op';
        line.push({ text: operator, kind });
        continue;
      }
      switch (op) {
        case 0x00: {
          const n = r.i32();
          line.push(keyword(AUTOIT_KEYWORDS[n] ?? `<keyword ${n}>`));
          break;
        }
        case 0x01: {
          const n = r.i32();
          line.push({ text: AUTOIT_FUNCTIONS[n] ?? `<function ${n}>`, kind: 'name' });
          break;
        }
        case 0x05:
          line.push({ text: String(r.u32()), kind: 'value' });
          break;
        case 0x10:
          line.push({ text: BigInt.asUintN(64, r.intBig(8)).toString(), kind: 'value' });
          break;
        case 0x20:
          line.push({ text: formatFloat(r.float(8)), kind: 'value' });
          break;
        case 0x30: {
          const s = xored();
          line.push(keyword(KEYWORD_BY_NAME.get(s.toUpperCase()) ?? s));
          break;
        }
        case 0x31: {
          const s = xored();
          line.push({ text: FUNCTION_BY_NAME.get(s.toUpperCase()) ?? s, kind: 'name' });
          break;
        }
        case 0x32: {
          const s = xored();
          line.push({ text: `@${MACRO_BY_NAME.get(s.toUpperCase()) ?? s}`, kind: 'name' });
          break;
        }
        case 0x33:
          line.push({ text: `$${xored()}`, kind: 'name' });
          break;
        case 0x34:
          line.push({ text: xored(), kind: 'name' });
          break;
        case 0x35:
          line.push({ text: `.${xored()}`, kind: 'member' });
          break;
        case 0x36:
          line.push({ text: `"${xored().replace(/"/g, '""')}"`, kind: 'value' });
          break;
        case 0x37:
          line.push({ text: xored(), kind: 'value' });
          break;
        default:
          r.pos--;
          r.fail(`unknown token 0x${op.toString(16).padStart(2, '0')}`);
      }
    }
  } catch (err) {
    problems.push(`The script could not be read in full: ${err instanceof Error ? err.message : String(err)}.`);
    if (line.length) out.push(`${'\t'.repeat(Math.max(0, indent))}${joinTokens(line)}  ; <- the script stops here`);
  }
  return { text: out.join('\r\n') + (out.length ? '\r\n' : ''), lines: total, problems };
}

/** The script text of a script entry, whichever of the three forms it was stored in. */
export function scriptText(entry: Au3Entry): { text: string; problems: string[] } {
  const data = entry.data ?? new Uint8Array(0);
  if (entry.type === SCRIPT_TOKENS) {
    const d = deassembleAu3(data);
    return { text: d.text, problems: d.problems };
  }
  if (entry.type === SCRIPT_UNICODE) {
    if (data[0] === 0xfe && data[1] === 0xff) {
      const even = data.subarray(2, 2 + ((data.length - 2) & ~1));
      return { text: Buffer.from(even).swap16().toString('utf16le'), problems: [] };
    }
    return { text: Buffer.from(data.subarray(data[0] === 0xff && data[1] === 0xfe ? 2 : 0)).toString('utf16le'), problems: [] };
  }
  return { text: decodeText(data), problems: [] };
}
