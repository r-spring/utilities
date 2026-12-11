import { UserError } from '../../types.js';
import { HERMES_OPCODE_TABLES } from './opcodes.js';

/**
 * Hermes bytecode files (React Native's "index.android.bundle" or "main.jsbundle" when
 * Hermes is on, or any .hbc): header, function table, strings, literal buffers and the
 * CommonJS tables, for bytecode versions 59 to 99.
 *
 * Layout from Hermes' include/hermes/BCGen/HBC/BytecodeFileFormat.h (MIT, Meta Platforms)
 * at each version: the header grew fields over time (bytecode 84: function sources;
 * 89: BigInts; 98: one literal value buffer with an object shape table, smaller function
 * headers). Every segment is aligned to 4 bytes.
 */

export const HERMES_MAGIC = [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f] as const;

export class HermesError extends UserError {}

export const SUPPORTED_HERMES_VERSIONS = Object.keys(HERMES_OPCODE_TABLES)
  .map(Number)
  .sort((a, b) => a - b);

export interface HbcFunction {
  index: number;
  /** Absolute offset of the bytecode in the file. */
  offset: number;
  paramCount: number;
  size: number;
  nameId: number;
  frameSize: number;
  environmentSize: number;
  strict: boolean;
  hasExceptionHandler: boolean;
  hasDebugInfo: boolean;
  overflowed: boolean;
  /** Bytecode 98+: 0 normal, 1 generator, 2 async (from the flags). */
  kind: number;
  exceptions: { start: number; end: number; target: number }[];
}

export interface HbcFile {
  version: number;
  bytes: Uint8Array;
  sourceHash: string;
  fileLength: number;
  globalCodeIndex: number;
  functions: HbcFunction[];
  strings: string[];
  identifierCount: number;
  /** Bytecode <= 96: separate array and object value buffers. */
  arrayBuffer: Uint8Array;
  objKeyBuffer: Uint8Array;
  objValueBuffer: Uint8Array;
  /** Bytecode 98+: one value buffer for arrays and objects, and object shapes. */
  literalValueBuffer: Uint8Array;
  shapeTable: { keyBufferOffset: number; numProps: number }[];
  bigInts: bigint[];
  regExpCount: number;
  /** [module id or string id, function index]. */
  cjsModules: [number, number][];
  cjsModulesStatic: boolean;
  functionSources: [number, number][];
  segmentId: number;
  debugInfoOffset: number;
  options: { staticBuiltins: boolean; cjsModulesStaticallyResolved: boolean; hasAsync: boolean };
  /** "Name:operands[:notes]" per opcode, in numbering order. */
  opcodes: readonly string[];
}

type HeaderField =
  | 'fileLength'
  | 'globalCodeIndex'
  | 'functionCount'
  | 'stringKindCount'
  | 'identifierCount'
  | 'stringCount'
  | 'overflowStringCount'
  | 'stringStorageSize'
  | 'bigIntCount'
  | 'bigIntStorageSize'
  | 'regExpCount'
  | 'regExpStorageSize'
  | 'arrayBufferSize'
  | 'objKeyBufferSize'
  | 'objValueBufferSize'
  | 'literalValueBufferSize'
  | 'objShapeTableCount'
  | 'numStringSwitchImms'
  | 'segmentId'
  | 'cjsModuleCount'
  | 'functionSourceCount'
  | 'debugInfoOffset';

const COMMON: HeaderField[] = ['fileLength', 'globalCodeIndex', 'functionCount', 'stringKindCount', 'identifierCount', 'stringCount', 'overflowStringCount', 'stringStorageSize'];

/** The u32 fields after the 32-byte prefix (magic, version, source hash), by version. */
function headerFields(version: number): HeaderField[] {
  if (version <= 83) return [...COMMON, 'regExpCount', 'regExpStorageSize', 'arrayBufferSize', 'objKeyBufferSize', 'objValueBufferSize', 'segmentId', 'cjsModuleCount', 'debugInfoOffset'];
  if (version <= 85) return [...COMMON, 'regExpCount', 'regExpStorageSize', 'arrayBufferSize', 'objKeyBufferSize', 'objValueBufferSize', 'segmentId', 'cjsModuleCount', 'functionSourceCount', 'debugInfoOffset'];
  if (version <= 96) {
    return [...COMMON, 'bigIntCount', 'bigIntStorageSize', 'regExpCount', 'regExpStorageSize', 'arrayBufferSize', 'objKeyBufferSize', 'objValueBufferSize', 'segmentId', 'cjsModuleCount', 'functionSourceCount', 'debugInfoOffset'];
  }
  return [
    ...COMMON,
    'bigIntCount',
    'bigIntStorageSize',
    'regExpCount',
    'regExpStorageSize',
    'literalValueBufferSize',
    'objKeyBufferSize',
    'objShapeTableCount',
    'numStringSwitchImms',
    'segmentId',
    'cjsModuleCount',
    'functionSourceCount',
    'debugInfoOffset',
  ];
}

const HEADER_SIZE = 128;

function u32(b: Uint8Array, o: number): number {
  return ((b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16) | ((b[o + 3] ?? 0) << 24)) >>> 0;
}

export function isHermesBytecode(b: Uint8Array): boolean {
  return HERMES_MAGIC.every((v, i) => b[i] === v);
}

export function hermesVersionOf(b: Uint8Array): number | undefined {
  return isHermesBytecode(b) && b.length >= 12 ? u32(b, 8) : undefined;
}

export function parseHbc(b: Uint8Array): HbcFile {
  if (!isHermesBytecode(b) || b.length < HEADER_SIZE) throw new HermesError('This is not a Hermes bytecode file (no Hermes magic number).');
  const version = u32(b, 8);
  const table = HERMES_OPCODE_TABLES[version];
  if (!table) {
    const known = SUPPORTED_HERMES_VERSIONS;
    const why =
      version === 100
        ? 'Version 100 is the development branch of Hermes, whose instruction set still changes from commit to commit; no released React Native ships it yet.'
        : version > (known[known.length - 1] ?? 0)
          ? 'It is newer than Decompilator knows.'
          : 'No released Hermes used it.';
    throw new HermesError(`Hermes bytecode version ${version} is not supported (supported: ${known.join(', ')}). ${why}`);
  }
  const h: Partial<Record<HeaderField, number>> = {};
  let p = 32;
  for (const f of headerFields(version)) {
    h[f] = u32(b, p);
    p += 4;
  }
  const optByte = b[p] ?? 0;
  const get = (f: HeaderField): number => h[f] ?? 0;
  const fileLength = get('fileLength');
  if (fileLength > b.length) throw new HermesError(`The bytecode file is cut short: its header says ${fileLength} bytes, the file has ${b.length}.`);
  const end = fileLength || b.length;

  let pos = HEADER_SIZE;
  const segment = (count: number, size: number, what: string): number => {
    pos = (pos + 3) & ~3;
    const start = pos;
    const bytes = count * size;
    if (!Number.isFinite(bytes) || start + bytes > end) throw new HermesError(`The bytecode file is damaged: its ${what} run past the end of the file.`);
    pos += bytes;
    return start;
  };

  const small = version >= 98 ? 12 : 16;
  const funcStart = segment(get('functionCount'), small, 'function headers');
  segment(get('stringKindCount'), 4, 'string kinds');
  segment(get('identifierCount'), 4, 'identifier table');
  const stringTable = segment(get('stringCount'), 4, 'string table');
  const overflowTable = segment(get('overflowStringCount'), 8, 'long string table');
  const storage = segment(get('stringStorageSize'), 1, 'string storage');
  let arrayBuffer: Uint8Array = new Uint8Array(0);
  let objKeyBuffer: Uint8Array = new Uint8Array(0);
  let objValueBuffer: Uint8Array = new Uint8Array(0);
  let literalValueBuffer: Uint8Array = new Uint8Array(0);
  const shapeTable: { keyBufferOffset: number; numProps: number }[] = [];
  if (version <= 96) {
    const a = segment(get('arrayBufferSize'), 1, 'array buffer');
    arrayBuffer = b.subarray(a, a + get('arrayBufferSize'));
    const k = segment(get('objKeyBufferSize'), 1, 'object key buffer');
    objKeyBuffer = b.subarray(k, k + get('objKeyBufferSize'));
    const v = segment(get('objValueBufferSize'), 1, 'object value buffer');
    objValueBuffer = b.subarray(v, v + get('objValueBufferSize'));
  } else {
    const l = segment(get('literalValueBufferSize'), 1, 'literal buffer');
    literalValueBuffer = b.subarray(l, l + get('literalValueBufferSize'));
    const k = segment(get('objKeyBufferSize'), 1, 'object key buffer');
    objKeyBuffer = b.subarray(k, k + get('objKeyBufferSize'));
    const s = segment(get('objShapeTableCount'), 8, 'object shape table');
    for (let i = 0; i < get('objShapeTableCount'); i++) shapeTable.push({ keyBufferOffset: u32(b, s + i * 8), numProps: u32(b, s + i * 8 + 4) });
  }
  const bigInts: bigint[] = [];
  if (version >= 89) {
    const t = segment(get('bigIntCount'), 8, 'BigInt table');
    const st = segment(get('bigIntStorageSize'), 1, 'BigInt storage');
    for (let i = 0; i < get('bigIntCount'); i++) {
      const off = u32(b, t + i * 8);
      const len = u32(b, t + i * 8 + 4);
      bigInts.push(off + len <= get('bigIntStorageSize') ? bigIntFromBytes(b.subarray(st + off, st + off + len)) : 0n);
    }
  }
  segment(get('regExpCount'), 8, 'regular expression table');
  segment(get('regExpStorageSize'), 1, 'regular expression storage');
  const cjsStart = segment(get('cjsModuleCount'), 8, 'module table');
  const cjsModules: [number, number][] = [];
  for (let i = 0; i < get('cjsModuleCount'); i++) cjsModules.push([u32(b, cjsStart + i * 8), u32(b, cjsStart + i * 8 + 4)]);
  const functionSources: [number, number][] = [];
  if (version >= 84) {
    const fs = segment(get('functionSourceCount'), 8, 'function source table');
    for (let i = 0; i < get('functionSourceCount'); i++) functionSources.push([u32(b, fs + i * 8), u32(b, fs + i * 8 + 4)]);
  }

  // Strings.
  const strings: string[] = [];
  const stringCount = get('stringCount');
  const storageSize = get('stringStorageSize');
  for (let i = 0; i < stringCount; i++) {
    const e = u32(b, stringTable + i * 4);
    const utf16 = (e & 1) === 1;
    let off = (e >>> 1) & 0x7fffff;
    let len = e >>> 24;
    if (len === 255) {
      const o = overflowTable + off * 8;
      if (off >= get('overflowStringCount')) {
        strings.push('');
        continue;
      }
      off = u32(b, o);
      len = u32(b, o + 4);
    }
    const bytes = utf16 ? len * 2 : len;
    if (off + bytes > storageSize) {
      strings.push('');
      continue;
    }
    const at = storage + off;
    strings.push(utf16 ? Buffer.from(b.buffer, b.byteOffset + at, bytes).toString('utf16le') : Buffer.from(b.buffer, b.byteOffset + at, bytes).toString('latin1'));
  }

  // Functions.
  const functions: HbcFunction[] = [];
  for (let i = 0; i < get('functionCount'); i++) functions.push(readFunction(b, version, funcStart + i * small, i, end));

  return {
    version,
    bytes: b,
    sourceHash: Buffer.from(b.buffer, b.byteOffset + 12, 20).toString('hex'),
    fileLength,
    globalCodeIndex: get('globalCodeIndex'),
    functions,
    strings,
    identifierCount: get('identifierCount'),
    arrayBuffer,
    objKeyBuffer,
    objValueBuffer,
    literalValueBuffer,
    shapeTable,
    bigInts,
    regExpCount: get('regExpCount'),
    cjsModules,
    cjsModulesStatic: (optByte & 2) !== 0,
    functionSources,
    segmentId: get('segmentId'),
    debugInfoOffset: get('debugInfoOffset'),
    options: { staticBuiltins: (optByte & 1) !== 0, cjsModulesStaticallyResolved: (optByte & 2) !== 0, hasAsync: (optByte & 4) !== 0 },
    opcodes: table.split(' '),
  };
}

function readFunction(b: Uint8Array, version: number, at: number, index: number, end: number): HbcFunction {
  const w1 = u32(b, at);
  const w2 = u32(b, at + 4);
  let f: HbcFunction;
  let flags: number;
  let large: number | undefined;
  let largeSize = 0;
  if (version <= 96) {
    const w3 = u32(b, at + 8);
    flags = b[at + 15] ?? 0;
    f = {
      index,
      offset: w1 & 0x1ffffff,
      paramCount: w1 >>> 25,
      size: w2 & 0x7fff,
      nameId: w2 >>> 15,
      frameSize: w3 >>> 25,
      environmentSize: b[at + 12] ?? 0,
      strict: false,
      hasExceptionHandler: false,
      hasDebugInfo: false,
      overflowed: false,
      kind: 0,
      exceptions: [],
    };
    if (flags & 0x20) {
      // (infoOffset << 16) | offset, in 32 bits as Hermes computes it.
      large = (((w3 & 0x1ffffff) << 16) | (w1 & 0x1ffffff)) >>> 0;
      largeSize = 31;
      if (large + largeSize <= end) {
        f.offset = u32(b, large);
        f.paramCount = u32(b, large + 4);
        f.size = u32(b, large + 8);
        f.nameId = u32(b, large + 12);
        f.frameSize = u32(b, large + 20);
        f.environmentSize = u32(b, large + 24);
        flags = b[large + 30] ?? flags;
      }
    }
  } else {
    flags = b[at + 11] ?? 0;
    f = {
      index,
      offset: w1 & 0x1ffffff,
      paramCount: (w1 >>> 25) & 0x1f,
      size: w2 & 0x3fff,
      nameId: (w2 >>> 14) & 0xff,
      frameSize: b[at + 8] ?? 0,
      environmentSize: 0,
      strict: false,
      hasExceptionHandler: false,
      hasDebugInfo: false,
      overflowed: false,
      kind: 0,
      exceptions: [],
    };
    if (flags & 0x20) {
      large = (((w2 >>> 14) & 0xff) * 0x1000000 + (w1 & 0xffffff)) >>> 0;
      largeSize = version === 98 ? 37 : 36;
      if (large + largeSize <= end) {
        f.offset = u32(b, large);
        f.paramCount = u32(b, large + 4);
        f.size = u32(b, large + 12);
        f.nameId = u32(b, large + 16);
        f.frameSize = u32(b, large + 28);
        flags = b[large + largeSize - 1] ?? flags;
      }
    }
  }
  f.strict = (flags & 0x04) !== 0;
  f.hasExceptionHandler = (flags & 0x08) !== 0;
  f.hasDebugInfo = (flags & 0x10) !== 0;
  f.overflowed = large !== undefined;
  f.kind = version >= 98 ? (flags >>> 6) & 3 : 0;

  if (f.hasExceptionHandler) {
    // Version <= 96: the table follows the info offset (or the large header);
    // 98+: only overflowed headers have one, after the large header.
    let p = large !== undefined ? large + largeSize : version <= 96 ? u32(b, at + 8) & 0x1ffffff : -1;
    if (p >= 0) {
      p = (p + 3) & ~3;
      const count = u32(b, p);
      if (count < 100_000 && p + 4 + count * 12 <= end) {
        for (let i = 0; i < count; i++) f.exceptions.push({ start: u32(b, p + 4 + i * 12), end: u32(b, p + 8 + i * 12), target: u32(b, p + 12 + i * 12) });
      }
    }
  }
  if (f.offset + f.size > end) f.size = Math.max(0, end - f.offset);
  return f;
}

function bigIntFromBytes(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  let v = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) v = (v << 8n) | BigInt(bytes[i] ?? 0);
  return BigInt.asIntN(bytes.length * 8, v);
}

// ---------------------------------------------------------------------------
// Literal buffers
// ---------------------------------------------------------------------------

export type Literal = { t: 'null' } | { t: 'undefined' } | { t: 'bool'; v: boolean } | { t: 'number'; v: number } | { t: 'string'; id: number } | { t: 'private' };

/**
 * Read `count` literals from a serialized buffer at `offset`. Tags: 0 null (98+: a
 * private name in key buffers), 1 true, 2 false, 3 double, 4 u32 string id, 5 u16 string
 * id, 6 u8 string id (98+: undefined), 7 int32; each with a 4- or 12-bit run length.
 */
export function readLiterals(buf: Uint8Array, offset: number, count: number, version: number, keys = false): Literal[] | undefined {
  const out: Literal[] = [];
  let p = offset;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  while (out.length < count) {
    if (p >= buf.length) return undefined;
    const tag = buf[p++] ?? 0;
    let run = tag & 0x0f;
    if (tag & 0x80) run = (run << 8) | (buf[p++] ?? 0);
    const type = tag & 0x70;
    if (run === 0) return undefined;
    for (let i = 0; i < run && out.length < count; i++) {
      switch (type) {
        case 0x00:
          out.push(keys && version >= 98 ? { t: 'private' } : { t: 'null' });
          break;
        case 0x10:
          out.push({ t: 'bool', v: true });
          break;
        case 0x20:
          out.push({ t: 'bool', v: false });
          break;
        case 0x30:
          if (p + 8 > buf.length) return undefined;
          out.push({ t: 'number', v: view.getFloat64(p, true) });
          p += 8;
          break;
        case 0x40:
          if (p + 4 > buf.length) return undefined;
          out.push({ t: 'string', id: view.getUint32(p, true) });
          p += 4;
          break;
        case 0x50:
          if (p + 2 > buf.length) return undefined;
          out.push({ t: 'string', id: view.getUint16(p, true) });
          p += 2;
          break;
        case 0x60:
          if (version >= 98) out.push({ t: 'undefined' });
          else {
            if (p + 1 > buf.length) return undefined;
            out.push({ t: 'string', id: buf[p] ?? 0 });
            p += 1;
          }
          break;
        case 0x70:
          if (p + 4 > buf.length) return undefined;
          out.push({ t: 'number', v: view.getInt32(p, true) });
          p += 4;
          break;
      }
    }
  }
  return out;
}

export function literalText(l: Literal, strings: readonly string[]): string {
  switch (l.t) {
    case 'null':
      return 'null';
    case 'undefined':
      return 'undefined';
    case 'private':
      return '#private';
    case 'bool':
      return String(l.v);
    case 'number':
      return Object.is(l.v, -0) ? '-0' : String(l.v);
    case 'string':
      return JSON.stringify(strings[l.id] ?? `<string ${l.id}>`);
  }
}
