import { UserError } from '../types.js';

/**
 * Just enough of ECMA-335 (.NET metadata) to read the method addresses Cpp2IL and
 * Il2CppDumper write into the assemblies they rebuild from a Unity IL2CPP game: each
 * method carries `[AddressAttribute(RVA = "0x…", Offset = "0x…", Length = "0x…")]`.
 *
 * Reads the PE sections, the metadata root and streams, every table's row size (so any
 * assembly can be walked), then TypeDef, MethodDef, MemberRef, TypeRef, NestedClass and
 * CustomAttribute rows and the attribute value blobs.
 */

export class CliMetadataError extends UserError {}

export interface MethodAddress {
  namespace: string;
  /** The declaring type; nested types as Outer.Inner. */
  type: string;
  method: string;
  /** As written in the attribute, e.g. "0x1A2B30". */
  rva: string;
  offset: string;
  length: string;
}

const T = {
  Module: 0x00,
  TypeRef: 0x01,
  TypeDef: 0x02,
  FieldPtr: 0x03,
  Field: 0x04,
  MethodPtr: 0x05,
  MethodDef: 0x06,
  ParamPtr: 0x07,
  Param: 0x08,
  InterfaceImpl: 0x09,
  MemberRef: 0x0a,
  Constant: 0x0b,
  CustomAttribute: 0x0c,
  FieldMarshal: 0x0d,
  DeclSecurity: 0x0e,
  ClassLayout: 0x0f,
  FieldLayout: 0x10,
  StandAloneSig: 0x11,
  EventMap: 0x12,
  EventPtr: 0x13,
  Event: 0x14,
  PropertyMap: 0x15,
  PropertyPtr: 0x16,
  Property: 0x17,
  MethodSemantics: 0x18,
  MethodImpl: 0x19,
  ModuleRef: 0x1a,
  TypeSpec: 0x1b,
  ImplMap: 0x1c,
  FieldRVA: 0x1d,
  EncLog: 0x1e,
  EncMap: 0x1f,
  Assembly: 0x20,
  AssemblyProcessor: 0x21,
  AssemblyOS: 0x22,
  AssemblyRef: 0x23,
  AssemblyRefProcessor: 0x24,
  AssemblyRefOS: 0x25,
  File: 0x26,
  ExportedType: 0x27,
  ManifestResource: 0x28,
  NestedClass: 0x29,
  GenericParam: 0x2a,
  MethodSpec: 0x2b,
  GenericParamConstraint: 0x2c,
} as const;

/** Coded indexes: the tables they point into (-1: a tag no table uses) and the tag width. */
const CODED: Readonly<Record<string, { tables: readonly number[]; bits: number }>> = {
  TypeDefOrRef: { tables: [T.TypeDef, T.TypeRef, T.TypeSpec], bits: 2 },
  HasConstant: { tables: [T.Field, T.Param, T.Property], bits: 2 },
  HasCustomAttribute: {
    tables: [
      T.MethodDef, T.Field, T.TypeRef, T.TypeDef, T.Param, T.InterfaceImpl, T.MemberRef, T.Module, T.DeclSecurity, T.Property, T.Event,
      T.StandAloneSig, T.ModuleRef, T.TypeSpec, T.Assembly, T.AssemblyRef, T.File, T.ExportedType, T.ManifestResource, T.GenericParam,
      T.GenericParamConstraint, T.MethodSpec,
    ],
    bits: 5,
  },
  HasFieldMarshal: { tables: [T.Field, T.Param], bits: 1 },
  HasDeclSecurity: { tables: [T.TypeDef, T.MethodDef, T.Assembly], bits: 2 },
  MemberRefParent: { tables: [T.TypeDef, T.TypeRef, T.ModuleRef, T.MethodDef, T.TypeSpec], bits: 3 },
  HasSemantics: { tables: [T.Event, T.Property], bits: 1 },
  MethodDefOrRef: { tables: [T.MethodDef, T.MemberRef], bits: 1 },
  MemberForwarded: { tables: [T.Field, T.MethodDef], bits: 1 },
  Implementation: { tables: [T.File, T.AssemblyRef, T.ExportedType], bits: 2 },
  CustomAttributeType: { tables: [-1, -1, T.MethodDef, T.MemberRef, -1], bits: 3 },
  ResolutionScope: { tables: [T.Module, T.ModuleRef, T.AssemblyRef, T.TypeRef], bits: 2 },
  TypeOrMethodDef: { tables: [T.TypeDef, T.MethodDef], bits: 1 },
};

/**
 * Columns per table: u2 or u4 a fixed-size number, s a #Strings index, g a #GUID index,
 * b a #Blob index, a table number a row index into it, a name a coded index.
 */
type Col = 'u2' | 'u4' | 's' | 'g' | 'b' | number | keyof typeof CODED;

const SCHEMA: readonly (readonly Col[])[] = [
  /* 0x00 Module */ ['u2', 's', 'g', 'g', 'g'],
  /* 0x01 TypeRef */ ['ResolutionScope', 's', 's'],
  /* 0x02 TypeDef */ ['u4', 's', 's', 'TypeDefOrRef', T.Field, T.MethodDef],
  /* 0x03 FieldPtr */ [T.Field],
  /* 0x04 Field */ ['u2', 's', 'b'],
  /* 0x05 MethodPtr */ [T.MethodDef],
  /* 0x06 MethodDef */ ['u4', 'u2', 'u2', 's', 'b', T.Param],
  /* 0x07 ParamPtr */ [T.Param],
  /* 0x08 Param */ ['u2', 'u2', 's'],
  /* 0x09 InterfaceImpl */ [T.TypeDef, 'TypeDefOrRef'],
  /* 0x0a MemberRef */ ['MemberRefParent', 's', 'b'],
  /* 0x0b Constant */ ['u2', 'HasConstant', 'b'],
  /* 0x0c CustomAttribute */ ['HasCustomAttribute', 'CustomAttributeType', 'b'],
  /* 0x0d FieldMarshal */ ['HasFieldMarshal', 'b'],
  /* 0x0e DeclSecurity */ ['u2', 'HasDeclSecurity', 'b'],
  /* 0x0f ClassLayout */ ['u2', 'u4', T.TypeDef],
  /* 0x10 FieldLayout */ ['u4', T.Field],
  /* 0x11 StandAloneSig */ ['b'],
  /* 0x12 EventMap */ [T.TypeDef, T.Event],
  /* 0x13 EventPtr */ [T.Event],
  /* 0x14 Event */ ['u2', 's', 'TypeDefOrRef'],
  /* 0x15 PropertyMap */ [T.TypeDef, T.Property],
  /* 0x16 PropertyPtr */ [T.Property],
  /* 0x17 Property */ ['u2', 's', 'b'],
  /* 0x18 MethodSemantics */ ['u2', T.MethodDef, 'HasSemantics'],
  /* 0x19 MethodImpl */ [T.TypeDef, 'MethodDefOrRef', 'MethodDefOrRef'],
  /* 0x1a ModuleRef */ ['s'],
  /* 0x1b TypeSpec */ ['b'],
  /* 0x1c ImplMap */ ['u2', 'MemberForwarded', 's', T.ModuleRef],
  /* 0x1d FieldRVA */ ['u4', T.Field],
  /* 0x1e EncLog */ ['u4', 'u4'],
  /* 0x1f EncMap */ ['u4'],
  /* 0x20 Assembly */ ['u4', 'u2', 'u2', 'u2', 'u2', 'u4', 'b', 's', 's'],
  /* 0x21 AssemblyProcessor */ ['u4'],
  /* 0x22 AssemblyOS */ ['u4', 'u4', 'u4'],
  /* 0x23 AssemblyRef */ ['u2', 'u2', 'u2', 'u2', 'u4', 'b', 's', 's', 'b'],
  /* 0x24 AssemblyRefProcessor */ ['u4', T.AssemblyRef],
  /* 0x25 AssemblyRefOS */ ['u4', 'u4', 'u4', T.AssemblyRef],
  /* 0x26 File */ ['u4', 's', 'b'],
  /* 0x27 ExportedType */ ['u4', 'u4', 's', 's', 'Implementation'],
  /* 0x28 ManifestResource */ ['u4', 'u4', 's', 'Implementation'],
  /* 0x29 NestedClass */ [T.TypeDef, T.TypeDef],
  /* 0x2a GenericParam */ ['u2', 'u2', 'TypeOrMethodDef', 's'],
  /* 0x2b MethodSpec */ ['MethodDefOrRef', 'b'],
  /* 0x2c GenericParamConstraint */ [T.GenericParam, 'TypeDefOrRef'],
];

interface Table {
  rows: number;
  offset: number;
  rowSize: number;
  /** Column offsets and sizes within a row. */
  cols: { at: number; size: number }[];
}

export interface CliMetadata {
  bytes: Uint8Array;
  tables: Table[];
  strings: { at: number; size: number };
  blob: { at: number; size: number };
}

function u16(b: Uint8Array, o: number): number {
  return (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
}

function u32(b: Uint8Array, o: number): number {
  return ((b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16) | ((b[o + 3] ?? 0) << 24)) >>> 0;
}

function damaged(what: string): never {
  throw new CliMetadataError(`This .NET assembly is damaged: ${what}.`);
}

/** Open an assembly's metadata. Throws CliMetadataError when it is not a .NET assembly. */
export function readCliMetadata(b: Uint8Array): CliMetadata {
  if (b.length < 0x40 || b[0] !== 0x4d || b[1] !== 0x5a) throw new CliMetadataError('This is not a .NET assembly (no MZ header).');
  const pe = u32(b, 0x3c);
  if (pe + 24 > b.length || u32(b, pe) !== 0x4550) throw new CliMetadataError('This is not a .NET assembly (no PE header).');
  const coff = pe + 4;
  const sectionCount = u16(b, coff + 2);
  const optSize = u16(b, coff + 16);
  const opt = coff + 20;
  const magic = u16(b, opt);
  const dirs = opt + (magic === 0x20b ? 112 : 96);
  const dirCount = u32(b, dirs - 4);
  if (dirCount < 15 || dirs + 15 * 8 > b.length) throw new CliMetadataError('This is not a .NET assembly (no CLI header).');
  const cliRva = u32(b, dirs + 14 * 8);
  if (cliRva === 0) throw new CliMetadataError('This is not a .NET assembly (no CLI header).');
  const sections: { va: number; size: number; raw: number; rawSize: number }[] = [];
  for (let i = 0; i < sectionCount; i++) {
    const s = opt + optSize + i * 40;
    if (s + 40 > b.length) damaged('the section table is cut short');
    sections.push({ size: u32(b, s + 8), va: u32(b, s + 12), rawSize: u32(b, s + 16), raw: u32(b, s + 20) });
  }
  const offset = (rva: number): number => {
    for (const s of sections) if (rva >= s.va && rva < s.va + Math.max(s.size, s.rawSize)) return s.raw + (rva - s.va);
    return damaged(`address 0x${rva.toString(16)} is in no section`);
  };
  const cli = offset(cliRva);
  const md = offset(u32(b, cli + 8));
  if (u32(b, md) !== 0x424a5342) damaged('the metadata signature is missing');
  const verLen = u32(b, md + 12);
  let p = md + 16 + verLen + 2;
  const streamCount = u16(b, p);
  p += 2;
  const streams = new Map<string, { at: number; size: number }>();
  for (let i = 0; i < streamCount; i++) {
    const at = md + u32(b, p);
    const size = u32(b, p + 4);
    let e = p + 8;
    while (e < b.length && b[e] !== 0) e++;
    const name = Buffer.from(b.buffer, b.byteOffset + p + 8, e - p - 8).toString('latin1');
    if (at + size > b.length) damaged(`the ${name} stream runs past the end of the file`);
    streams.set(name, { at, size });
    p = md + ((e - md + 4) & ~3);
  }
  const tilde = streams.get('#~') ?? streams.get('#-');
  if (!tilde) damaged('it has no metadata tables');
  const strings = streams.get('#Strings') ?? { at: 0, size: 0 };
  const blob = streams.get('#Blob') ?? { at: 0, size: 0 };

  const t = tilde.at;
  const heapSizes = b[t + 6] ?? 0;
  const validLo = u32(b, t + 8);
  const validHi = u32(b, t + 12);
  const rowCounts: number[] = new Array<number>(64).fill(0);
  p = t + 24;
  for (let i = 0; i < 64; i++) {
    const present = i < 32 ? (validLo >>> i) & 1 : (validHi >>> (i - 32)) & 1;
    if (!present) continue;
    if (i >= SCHEMA.length) throw new CliMetadataError(`This assembly has metadata table 0x${i.toString(16)}, which only debug files (portable PDBs) use.`);
    rowCounts[i] = u32(b, p);
    p += 4;
  }
  if (heapSizes & 0x40) p += 4; // extra data after the row counts (#- streams)

  const strIdx = heapSizes & 1 ? 4 : 2;
  const guidIdx = heapSizes & 2 ? 4 : 2;
  const blobIdx = heapSizes & 4 ? 4 : 2;
  const colSize = (c: Col): number => {
    if (c === 'u2') return 2;
    if (c === 'u4') return 4;
    if (c === 's') return strIdx;
    if (c === 'g') return guidIdx;
    if (c === 'b') return blobIdx;
    if (typeof c === 'number') return (rowCounts[c] ?? 0) < 0x10000 ? 2 : 4;
    const coded = CODED[c];
    const max = Math.max(...(coded?.tables ?? []).map((x) => (x < 0 ? 0 : (rowCounts[x] ?? 0))));
    return max < 1 << (16 - (coded?.bits ?? 0)) ? 2 : 4;
  };
  const tables: Table[] = [];
  for (let i = 0; i < SCHEMA.length; i++) {
    let at = 0;
    const cols = (SCHEMA[i] ?? []).map((c) => {
      const size = colSize(c);
      const col = { at, size };
      at += size;
      return col;
    });
    tables.push({ rows: rowCounts[i] ?? 0, offset: p, rowSize: at, cols });
    p += (rowCounts[i] ?? 0) * at;
  }
  if (p > tilde.at + tilde.size + 4 || p > b.length) damaged('its tables run past the end of the metadata');
  return { bytes: b, tables, strings, blob };
}

/** Column `col` of row `row` (1-based, as metadata tokens count). */
function cell(m: CliMetadata, table: number, row: number, col: number): number {
  const t = m.tables[table];
  const c = t?.cols[col];
  if (!t || !c || row < 1 || row > t.rows) return 0;
  const at = t.offset + (row - 1) * t.rowSize + c.at;
  return c.size === 2 ? u16(m.bytes, at) : u32(m.bytes, at);
}

function str(m: CliMetadata, index: number): string {
  if (index >= m.strings.size) return '';
  const start = m.strings.at + index;
  let e = start;
  const end = m.strings.at + m.strings.size;
  while (e < end && m.bytes[e] !== 0) e++;
  return Buffer.from(m.bytes.buffer, m.bytes.byteOffset + start, e - start).toString('utf8');
}

function blobAt(m: CliMetadata, index: number): Uint8Array | undefined {
  if (index >= m.blob.size) return undefined;
  const b = m.bytes;
  let p = m.blob.at + index;
  const first = b[p] ?? 0;
  let len: number;
  if ((first & 0x80) === 0) {
    len = first;
    p += 1;
  } else if ((first & 0xc0) === 0x80) {
    len = ((first & 0x3f) << 8) | (b[p + 1] ?? 0);
    p += 2;
  } else {
    len = (((first & 0x1f) << 24) | ((b[p + 1] ?? 0) << 16) | ((b[p + 2] ?? 0) << 8) | (b[p + 3] ?? 0)) >>> 0;
    p += 4;
  }
  if (p + len > m.blob.at + m.blob.size) return undefined;
  return b.subarray(p, p + len);
}

/** Read a compressed unsigned integer (ECMA-335 II.23.2). */
function compressed(b: Uint8Array, p: number): [number, number] {
  const first = b[p] ?? 0;
  if ((first & 0x80) === 0) return [first, 1];
  if ((first & 0xc0) === 0x80) return [((first & 0x3f) << 8) | (b[p + 1] ?? 0), 2];
  return [((((first & 0x1f) << 24) | ((b[p + 1] ?? 0) << 16) | ((b[p + 2] ?? 0) << 8) | (b[p + 3] ?? 0)) >>> 0), 4];
}

/** A SerString: a compressed length and UTF-8, or 0xFF for null. */
function serString(b: Uint8Array, p: number): [string | null, number] | undefined {
  if (p >= b.length) return undefined;
  if (b[p] === 0xff) return [null, 1];
  const [len, n] = compressed(b, p);
  if (p + n + len > b.length) return undefined;
  return [Buffer.from(b.buffer, b.byteOffset + p + n, len).toString('utf8'), n + len];
}

/** The named string arguments of an attribute whose constructor takes only strings (or nothing). */
export function attributeStrings(value: Uint8Array, ctorParams: number): Map<string, string> | undefined {
  if (value.length < 4 || u16(value, 0) !== 1) return undefined;
  let p = 2;
  for (let i = 0; i < ctorParams; i++) {
    const s = serString(value, p);
    if (!s) return undefined;
    p += s[1];
  }
  const out = new Map<string, string>();
  const count = u16(value, p);
  p += 2;
  for (let i = 0; i < count; i++) {
    const kind = value[p];
    const type = value[p + 1];
    // 0x53 field, 0x54 property; 0x0e string. Anything else: stop, the rest cannot be walked.
    if ((kind !== 0x53 && kind !== 0x54) || type !== 0x0e) return out;
    p += 2;
    const name = serString(value, p);
    if (!name) return out;
    p += name[1];
    const v = serString(value, p);
    if (!v) return out;
    p += v[1];
    if (name[0] !== null && v[0] !== null) out.set(name[0], v[0]);
  }
  return out;
}

/** Parameters of a method signature whose types are all strings, or undefined. */
function stringParams(sig: Uint8Array | undefined): number | undefined {
  if (!sig || sig.length < 3) return undefined;
  let p = 1; // calling convention
  if ((sig[0] ?? 0) & 0x10) p += compressed(sig, p)[1]; // generic parameter count
  const [count, n] = compressed(sig, p);
  p += n;
  if (sig[p] !== 0x01) return undefined; // constructors return void
  p += 1;
  for (let i = 0; i < count; i++) if (sig[p + i] !== 0x0e) return undefined;
  return count;
}

/** Every type's name, namespace and methods (MethodDef rows), nested types as Outer.Inner. */
function typesOf(m: CliMetadata): { names: string[]; namespaces: string[]; methodOwner: number[] } {
  const typeRows = m.tables[T.TypeDef]?.rows ?? 0;
  const methodRows = m.tables[T.MethodDef]?.rows ?? 0;
  const methodPtr = m.tables[T.MethodPtr]?.rows ?? 0;
  const own: string[] = [''];
  const ns: string[] = [''];
  for (let i = 1; i <= typeRows; i++) {
    own.push(str(m, cell(m, T.TypeDef, i, 1)));
    ns.push(str(m, cell(m, T.TypeDef, i, 2)));
  }
  const enclosing = new Map<number, number>();
  for (let i = 1; i <= (m.tables[T.NestedClass]?.rows ?? 0); i++) enclosing.set(cell(m, T.NestedClass, i, 0), cell(m, T.NestedClass, i, 1));
  const names: string[] = [''];
  const namespaces: string[] = [''];
  for (let i = 1; i <= typeRows; i++) {
    const parts = [own[i] ?? ''];
    let outer = i;
    const seen = new Set([i]);
    for (let e = enclosing.get(outer); e !== undefined && !seen.has(e); e = enclosing.get(outer)) {
      seen.add(e);
      parts.unshift(own[e] ?? '');
      outer = e;
    }
    names.push(parts.join('.'));
    namespaces.push(ns[outer] ?? '');
  }
  const methodOwner: number[] = new Array<number>(methodRows + 1).fill(0);
  for (let i = 1; i <= typeRows; i++) {
    const start = cell(m, T.TypeDef, i, 5);
    const end = i < typeRows ? cell(m, T.TypeDef, i + 1, 5) : (methodPtr || methodRows) + 1;
    for (let r = start; r < end && r <= (methodPtr || methodRows); r++) {
      const method = methodPtr ? cell(m, T.MethodPtr, r, 0) : r;
      if (method >= 1 && method <= methodRows) methodOwner[method] = i;
    }
  }
  return { names, namespaces, methodOwner };
}

/**
 * The method addresses in an assembly rebuilt by Cpp2IL (`--use-processor
 * attributeinjector`) or Il2CppDumper: every method with an `AddressAttribute`.
 */
export function readMethodAddresses(bytes: Uint8Array, attribute = 'AddressAttribute'): MethodAddress[] {
  const m = readCliMetadata(bytes);
  const { names, namespaces, methodOwner } = typesOf(m);
  const ctorParams = new Map<number, number | undefined>();
  /** Constructor (CustomAttributeType value) -> string parameter count, when it is the wanted attribute. */
  const isAddressCtor = (coded: number): number | undefined => {
    if (ctorParams.has(coded)) return ctorParams.get(coded);
    const tag = coded & 7;
    const row = coded >>> 3;
    let typeName = '';
    let sig: Uint8Array | undefined;
    if (tag === 2) {
      typeName = names[methodOwner[row] ?? 0] ?? '';
      sig = blobAt(m, cell(m, T.MethodDef, row, 4));
    } else if (tag === 3) {
      const parent = cell(m, T.MemberRef, row, 0);
      const ptag = parent & 7;
      const prow = parent >>> 3;
      if (ptag === 0) typeName = names[prow] ?? '';
      else if (ptag === 1) typeName = str(m, cell(m, T.TypeRef, prow, 1));
      sig = blobAt(m, cell(m, T.MemberRef, row, 2));
    }
    const result = typeName === attribute || typeName.endsWith(`.${attribute}`) ? stringParams(sig) : undefined;
    ctorParams.set(coded, result);
    return result;
  };
  const out: MethodAddress[] = [];
  const rows = m.tables[T.CustomAttribute]?.rows ?? 0;
  for (let i = 1; i <= rows; i++) {
    const parent = cell(m, T.CustomAttribute, i, 0);
    if ((parent & 31) !== 0) continue; // not on a MethodDef
    const params = isAddressCtor(cell(m, T.CustomAttribute, i, 1));
    if (params === undefined) continue;
    const value = blobAt(m, cell(m, T.CustomAttribute, i, 2));
    const args = value ? attributeStrings(value, params) : undefined;
    const rva = args?.get('RVA');
    if (!args || !rva) continue;
    const method = parent >>> 5;
    const owner = methodOwner[method] ?? 0;
    out.push({
      namespace: namespaces[owner] ?? '',
      type: names[owner] ?? '',
      method: str(m, cell(m, T.MethodDef, method, 3)),
      rva,
      offset: args.get('Offset') ?? '',
      length: args.get('Length') ?? '',
    });
  }
  return out;
}
