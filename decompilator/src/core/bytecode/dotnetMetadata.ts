import { ByteReader, ParseError } from './reader.js';

/**
 * Just enough of .NET metadata (ECMA-335 II.24) to name what is inside an assembly:
 * the stream headers, the #Strings, #US and #Blob heaps, and the first tables of #~
 * (Module, TypeRef, TypeDef, Field, MethodDef). Obfuscators bend these structures on
 * purpose, so every read is bounded and a damaged part becomes a problem, not a crash.
 */

export interface MetadataStream {
  name: string;
  offset: number;
  size: number;
}

export interface MetadataTypeName {
  namespace: string;
  name: string;
}

export interface DotnetMetadata {
  /** Runtime version string from the root, e.g. "v4.0.30319". */
  version: string;
  streams: MetadataStream[];
  /** Raw heaps (empty when missing). */
  strings: Uint8Array;
  userStrings: Uint8Array;
  blob: Uint8Array;
  module: string | undefined;
  typeRefs: MetadataTypeName[];
  typeDefs: MetadataTypeName[];
  fields: string[];
  methods: string[];
  /** Row counts of every table present, by table number. */
  rowCounts: Map<number, number>;
  problems: string[];
}

/** Table numbers used here. */
const T = {
  Module: 0x00,
  TypeRef: 0x01,
  TypeDef: 0x02,
  FieldPtr: 0x03,
  Field: 0x04,
  MethodPtr: 0x05,
  MethodDef: 0x06,
  Param: 0x08,
  ModuleRef: 0x1a,
  TypeSpec: 0x1b,
  AssemblyRef: 0x23,
} as const;

/** More rows than this in one table is not a real assembly; reading stops there. */
const MAX_ROWS = 1 << 22;

export function parseMetadata(md: Uint8Array): DotnetMetadata {
  const out: DotnetMetadata = {
    version: '',
    streams: [],
    strings: new Uint8Array(0),
    userStrings: new Uint8Array(0),
    blob: new Uint8Array(0),
    module: undefined,
    typeRefs: [],
    typeDefs: [],
    fields: [],
    methods: [],
    rowCounts: new Map(),
    problems: [],
  };
  const r = new ByteReader(md);
  if (r.u32() !== 0x424a5342) throw new ParseError('no metadata signature ("BSJB")', 0);
  r.skip(8, 'the metadata version');
  const versionLength = r.u32();
  if (versionLength > 255) r.fail('the metadata version string is too long');
  const versionBytes = r.take(versionLength, 'the version string');
  out.version = Buffer.from(versionBytes.buffer, versionBytes.byteOffset, versionBytes.byteLength).toString('latin1').split('\0')[0] ?? '';
  r.skip(2, 'the flags');
  const count = r.u16();
  const seen = new Set<string>();
  for (let i = 0; i < count && i < 64; i++) {
    const offset = r.u32();
    const size = r.u32();
    const start = r.pos;
    const name = r.cstring(32);
    r.pos = start + Math.ceil((name.length + 1) / 4) * 4;
    const key = name.toUpperCase();
    if (seen.has(key)) {
      out.problems.push(`the stream ${name} appears twice (a sign of tampering); the first one is read`);
      continue;
    }
    seen.add(key);
    if (offset > md.length || size > md.length - offset) {
      out.problems.push(`the stream ${name} points outside the metadata`);
      continue;
    }
    out.streams.push({ name, offset, size });
  }
  const heap = (name: string): Uint8Array => {
    const s = out.streams.find((x) => x.name === name);
    return s ? md.subarray(s.offset, s.offset + s.size) : new Uint8Array(0);
  };
  out.strings = heap('#Strings');
  out.userStrings = heap('#US');
  out.blob = heap('#Blob');
  const tables = out.streams.find((s) => s.name === '#~' || s.name === '#-');
  if (!tables) {
    if (out.streams.length > 0) out.problems.push('there is no table stream (#~)');
    return out;
  }
  try {
    readTables(md.subarray(tables.offset, tables.offset + tables.size), out);
  } catch (err) {
    out.problems.push(`the tables could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  return out;
}

/** A NUL-terminated UTF-8 string from the #Strings heap. */
export function heapString(strings: Uint8Array, offset: number): string {
  if (offset >= strings.length) return '';
  let end = offset;
  while (end < strings.length && end - offset < 1024 && strings[end] !== 0) end++;
  return new TextDecoder('utf-8').decode(strings.subarray(offset, end));
}

/** Every distinct string in the #Strings heap. */
export function allHeapStrings(strings: Uint8Array): string[] {
  const out = new Set<string>();
  let start = 0;
  for (let i = 0; i < strings.length; i++) {
    if (strings[i] !== 0) continue;
    if (i > start) out.add(new TextDecoder('utf-8').decode(strings.subarray(start, i)));
    start = i + 1;
  }
  return [...out];
}

function readTables(t: Uint8Array, out: DotnetMetadata): void {
  const r = new ByteReader(t);
  r.skip(6, 'the table header');
  const heapSizes = r.u8();
  r.skip(1, 'the table header');
  const valid = BigInt.asUintN(64, r.intBig(8));
  r.skip(8, 'the sorted-tables mask');
  for (let i = 0; i < 64; i++) {
    if (((valid >> BigInt(i)) & 1n) === 0n) continue;
    const rows = r.u32();
    if (rows > MAX_ROWS) r.fail(`table ${i} claims ${rows} rows`);
    out.rowCounts.set(i, rows);
  }
  // Uncompressed (#-) and edit-and-continue tables may carry 4 extra bytes here.
  if ((heapSizes & 0x40) !== 0) r.skip(4, 'extra data');

  const rows = (table: number): number => out.rowCounts.get(table) ?? 0;
  const str = (heapSizes & 0x01) !== 0 ? 4 : 2;
  const guid = (heapSizes & 0x02) !== 0 ? 4 : 2;
  const blob = (heapSizes & 0x04) !== 0 ? 4 : 2;
  const index = (table: number): number => (rows(table) > 0xffff ? 4 : 2);
  const coded = (tagBits: number, tablesOf: readonly number[]): number => (Math.max(...tablesOf.map(rows)) < 1 << (16 - tagBits) ? 2 : 4);
  const resolutionScope = coded(2, [T.Module, T.ModuleRef, T.AssemblyRef, T.TypeRef]);
  const typeDefOrRef = coded(2, [T.TypeDef, T.TypeRef, T.TypeSpec]);
  const name = (): string => heapString(out.strings, r.uint(str, 'a string index'));

  for (let i = 0; i < rows(T.Module); i++) {
    r.skip(2, 'Module.Generation');
    const n = name();
    if (i === 0) out.module = n;
    r.skip(guid * 3, 'Module GUIDs');
  }
  for (let i = 0; i < rows(T.TypeRef); i++) {
    r.skip(resolutionScope, 'TypeRef.ResolutionScope');
    const n = name();
    out.typeRefs.push({ name: n, namespace: name() });
  }
  for (let i = 0; i < rows(T.TypeDef); i++) {
    r.skip(4, 'TypeDef.Flags');
    const n = name();
    out.typeDefs.push({ name: n, namespace: name() });
    r.skip(typeDefOrRef + index(T.Field) + index(T.MethodDef), 'TypeDef lists');
  }
  r.skip(rows(T.FieldPtr) * index(T.Field), 'FieldPtr');
  for (let i = 0; i < rows(T.Field); i++) {
    r.skip(2, 'Field.Flags');
    out.fields.push(name());
    r.skip(blob, 'Field.Signature');
  }
  r.skip(rows(T.MethodPtr) * index(T.MethodDef), 'MethodPtr');
  for (let i = 0; i < rows(T.MethodDef); i++) {
    r.skip(8, 'MethodDef.RVA and flags');
    out.methods.push(name());
    r.skip(blob + index(T.Param), 'MethodDef.Signature and ParamList');
  }
}

/** Every UTF-16 string in the #US heap (length-prefixed, ECMA-335 II.24.2.4). */
export function userStrings(us: Uint8Array, max = 100_000): string[] {
  const out: string[] = [];
  let pos = 1;
  while (pos < us.length && out.length < max) {
    const b0 = us[pos] ?? 0;
    let len: number;
    if ((b0 & 0x80) === 0) {
      len = b0;
      pos += 1;
    } else if ((b0 & 0xc0) === 0x80) {
      len = ((b0 & 0x3f) << 8) | (us[pos + 1] ?? 0);
      pos += 2;
    } else if ((b0 & 0xe0) === 0xc0) {
      len = ((b0 & 0x1f) << 24) | ((us[pos + 1] ?? 0) << 16) | ((us[pos + 2] ?? 0) << 8) | (us[pos + 3] ?? 0);
      pos += 4;
    } else {
      break;
    }
    if (len === 0) continue;
    if (pos + len > us.length) break;
    // The last byte is a flag, not text.
    const textBytes = us.subarray(pos, pos + len - (len % 2));
    out.push(new TextDecoder('utf-16le').decode(textBytes));
    pos += len;
  }
  return out;
}
