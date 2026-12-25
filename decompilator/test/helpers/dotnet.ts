/**
 * Builds .NET metadata roots (ECMA-335 II.24) for the obfuscation tests: the stream
 * headers, the heaps and the Module, TypeRef, TypeDef, Field and MethodDef tables.
 * Pass the result to buildPe({ clr: { ..., metadata } }).
 */

export interface TypeNameSpec {
  name: string;
  namespace?: string;
}

export interface MetadataSpec {
  module?: string;
  typeRefs?: TypeNameSpec[];
  typeDefs?: TypeNameSpec[];
  fields?: string[];
  methods?: string[];
  /** Bytes of the #Blob heap after its leading 0 (custom attribute values live here). */
  blob?: Uint8Array;
  userStrings?: string[];
  /** A second "#Strings" stream header, as some protectors add. */
  duplicateStrings?: boolean;
  /** 4-byte #Strings indexes (heap sizes bit 0). */
  wideStrings?: boolean;
}

const pad4 = (b: Buffer): Buffer => (b.length % 4 === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - (b.length % 4))]));

function u16(n: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(n);
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

/** A custom attribute value with one string argument, e.g. ConfusedBy("ConfuserEx v1.6.0"). */
export function attributeBlob(text: string): Uint8Array {
  const s = Buffer.from(text, 'utf8');
  const value = Buffer.concat([u16(1), Buffer.from([s.length]), s, u16(0)]);
  return new Uint8Array(Buffer.concat([Buffer.from([value.length]), value]));
}

export function buildMetadata(spec: MetadataSpec): Uint8Array {
  // #Strings
  const strParts: Buffer[] = [Buffer.alloc(1)];
  let strSize = 1;
  const strIndex = new Map<string, number>([['', 0]]);
  const str = (s: string): number => {
    const known = strIndex.get(s);
    if (known !== undefined) return known;
    const b = Buffer.concat([Buffer.from(s, 'utf8'), Buffer.alloc(1)]);
    strIndex.set(s, strSize);
    strParts.push(b);
    strSize += b.length;
    return strIndex.get(s) as number;
  };
  const typeRefs = spec.typeRefs ?? [];
  const typeDefs: TypeNameSpec[] = [{ name: '<Module>' }, ...(spec.typeDefs ?? [])];
  const fields = spec.fields ?? [];
  const methods = spec.methods ?? [];
  const moduleName = str(spec.module ?? 'Fixture.dll');
  const refRows = typeRefs.map((t) => [str(t.name), str(t.namespace ?? '')] as const);
  const defRows = typeDefs.map((t) => [str(t.name), str(t.namespace ?? '')] as const);
  const fieldRows = fields.map(str);
  const methodRows = methods.map(str);

  const wide = spec.wideStrings === true;
  const sIdx = (n: number): Buffer => (wide ? u32(n) : u16(n));

  // #~
  const counts: [number, number][] = [
    [0x00, 1],
    [0x01, typeRefs.length],
    [0x02, typeDefs.length],
    [0x04, fields.length],
    [0x06, methods.length],
  ];
  const present = counts.filter(([, n]) => n > 0);
  let valid = 0n;
  for (const [t] of present) valid |= 1n << BigInt(t);
  const validBuf = Buffer.alloc(8);
  validBuf.writeBigUInt64LE(valid);
  const rows: Buffer[] = [];
  rows.push(Buffer.concat([u16(0), sIdx(moduleName), u16(1), u16(0), u16(0)]));
  for (const [n, ns] of refRows) rows.push(Buffer.concat([u16(0), sIdx(n), sIdx(ns)]));
  for (const [n, ns] of defRows) rows.push(Buffer.concat([u32(0), sIdx(n), sIdx(ns), u16(0), u16(1), u16(1)]));
  for (const n of fieldRows) rows.push(Buffer.concat([u16(0), sIdx(n), u16(0)]));
  for (const n of methodRows) rows.push(Buffer.concat([u32(0), u16(0), u16(0), sIdx(n), u16(0), u16(1)]));
  const tables = pad4(
    Buffer.concat([u32(0), Buffer.from([2, 0, wide ? 1 : 0, 1]), validBuf, Buffer.alloc(8), ...present.map(([, n]) => u32(n)), ...rows]),
  );

  // #US: compressed length (UTF-16 bytes + 1), the text, a flag byte.
  const us: Buffer[] = [Buffer.alloc(1)];
  for (const s of spec.userStrings ?? []) {
    const text = Buffer.from(s, 'utf16le');
    const len = text.length + 1;
    us.push(len < 0x80 ? Buffer.from([len]) : Buffer.from([0x80 | (len >> 8), len & 0xff]), text, Buffer.alloc(1));
  }

  const streams: [string, Buffer][] = [
    ['#~', tables],
    ['#Strings', pad4(Buffer.concat(strParts))],
    ['#US', pad4(Buffer.concat(us))],
    ['#GUID', Buffer.alloc(16)],
    ['#Blob', pad4(Buffer.concat([Buffer.alloc(1), Buffer.from(spec.blob ?? new Uint8Array(0))]))],
  ];
  const version = pad4(Buffer.from('v4.0.30319\u0000', 'latin1'));
  const headerFor = (name: string, offset: number, size: number): Buffer => Buffer.concat([u32(offset), u32(size), pad4(Buffer.from(`${name}\u0000`, 'latin1'))]);
  const names = streams.map(([n]) => n);
  if (spec.duplicateStrings) names.push('#Strings');
  const headerSize = 16 + version.length + 4 + names.reduce((sum, n) => sum + 8 + Math.ceil((n.length + 1) / 4) * 4, 0);
  let offset = headerSize;
  const located = new Map<string, [number, number]>();
  for (const [n, data] of streams) {
    located.set(n, [offset, data.length]);
    offset += data.length;
  }
  const headers = names.map((n) => {
    const [o, size] = located.get(n) ?? [0, 0];
    return headerFor(n, o, size);
  });
  const root = Buffer.concat([Buffer.from('BSJB', 'latin1'), u16(1), u16(1), u32(0), u32(version.length), version, u16(0), u16(names.length), ...headers]);
  return new Uint8Array(Buffer.concat([root, ...streams.map(([, d]) => d)]));
}
