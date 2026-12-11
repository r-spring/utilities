/**
 * Synthetic files for the mobile readers: LZ4 / XALZ assemblies, .NET for Android assembly
 * stores (v1, v2, v3) and their ELF wrappers, binary plists, IL2CPP metadata, Unity
 * serialized files, Dart snapshots and Mach-O slices. Built from the published layouts,
 * so the readers are tested against the format, not against themselves.
 */

/** An LZ4 block made of one literal run (valid: the last sequence holds literals only). */
export function lz4Literals(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  const n = data.length;
  if (n < 15) out.push(n << 4);
  else {
    out.push(0xf0);
    let rest = n - 15;
    while (rest >= 255) {
      out.push(255);
      rest -= 255;
    }
    out.push(rest);
  }
  return Uint8Array.from([...out, ...data]);
}

export function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}

export function xalz(data: Uint8Array, descriptorIndex = 0): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from('XALZ', 'latin1'), u32(descriptorIndex), u32(data.length), Buffer.from(lz4Literals(data))]));
}

/** Not a real PE: enough for the store readers, which only look at "MZ". */
export function fakeAssembly(name: string, size = 256): Uint8Array {
  const b = Buffer.alloc(size, 0x2e);
  b.write('MZ', 0, 'latin1');
  b.write(name, 2, 'latin1');
  return new Uint8Array(b);
}

/** Assembly store format 1 (.NET 6/7): header, local entries; names come from assemblies.manifest. */
export function storeV1(assemblies: readonly Uint8Array[], storeId = 0): Uint8Array {
  const headerSize = 20 + assemblies.length * 24;
  // Global index of a shared store (store id 0): 20 bytes per assembly, twice (32- and 64-bit hashes).
  const globalSize = storeId === 0 ? assemblies.length * 20 * 2 : 0;
  let offset = headerSize + globalSize;
  const head = [Buffer.from('XABA', 'latin1'), u32(1), u32(assemblies.length), u32(storeId === 0 ? assemblies.length : 0), u32(storeId)];
  const table: Buffer[] = [];
  for (const a of assemblies) {
    table.push(u32(offset), u32(a.length), u32(0), u32(0), u32(0), u32(0));
    offset += a.length;
  }
  return new Uint8Array(Buffer.concat([...head, ...table, Buffer.alloc(globalSize), ...assemblies.map((a) => Buffer.from(a))]));
}

export function storeManifest(names: readonly string[], storeId = 0): string {
  const lines = ['Hash 32     Hash 64             Blob ID  Blob idx  Name'];
  names.forEach((n, i) => lines.push(`0x00000000  0x0000000000000000  ${String(storeId).padStart(3, '0')}      ${String(i).padStart(4, '0')}      ${n}`));
  return `${lines.join('\n')}\n`;
}

export interface StoreV2Entry {
  name: string;
  data: Uint8Array;
  debug?: Uint8Array;
  ignore?: boolean;
}

/**
 * Assembly store format 2 or 3 (.NET 8 and later): header, index (hash + descriptor index,
 * plus an "ignore" byte in some v3 builds), descriptors, names, then the data.
 */
export function storeV2(entries: readonly StoreV2Entry[], opts: { format?: 2 | 3; indexEntrySize?: 8 | 9 | 12 | 13; abi?: number } = {}): Uint8Array {
  const format = opts.format ?? 2;
  const ies = opts.indexEntrySize ?? 12;
  const hashSize = ies === 8 || ies === 9 ? 4 : 8;
  const version = (0x80000000 | ((opts.abi ?? 1) << 16) | format) >>> 0;
  // Two index entries per assembly, as the real stores have (name with and without extension).
  const indexCount = entries.length * 2;
  const indexSize = indexCount * ies;
  const names = entries.map((e) => Buffer.from(e.name, 'utf8'));
  const namesSize = names.reduce((s, n) => s + 4 + n.length, 0);
  let offset = 20 + indexSize + entries.length * 28 + namesSize;
  const index: Buffer[] = [];
  entries.forEach((e, i) => {
    for (let k = 0; k < 2; k++) {
      const b = Buffer.alloc(ies);
      b.writeUInt32LE((i * 2 + k + 1) * 0x01010101, 0);
      b.writeUInt32LE(i, hashSize);
      if (ies === 9 || ies === 13) b[hashSize + 4] = e.ignore ? 1 : 0;
      index.push(b);
    }
  });
  const descriptors: Buffer[] = [];
  const data: Buffer[] = [];
  entries.forEach((e, i) => {
    const d = Buffer.alloc(28);
    d.writeUInt32LE(i, 0);
    d.writeUInt32LE(offset, 4);
    d.writeUInt32LE(e.data.length, 8);
    data.push(Buffer.from(e.data));
    offset += e.data.length;
    if (e.debug) {
      d.writeUInt32LE(offset, 12);
      d.writeUInt32LE(e.debug.length, 16);
      data.push(Buffer.from(e.debug));
      offset += e.debug.length;
    }
    descriptors.push(d);
  });
  const nameTable = names.flatMap((n) => [u32(n.length), n]);
  return new Uint8Array(
    Buffer.concat([Buffer.from('XABA', 'latin1'), u32(version), u32(entries.length), u32(indexCount), u32(indexSize), ...index, ...descriptors, ...nameTable, ...data]),
  );
}

/**
 * A 64-bit little-endian ELF shared object with one data section at a virtual address and
 * a dynamic symbol table naming places in it (as .NET for Android and Flutter build them).
 */
export function elfWithSymbols(data: Uint8Array, symbols: readonly { name: string; offset: number; size: number }[], opts: { sectionName?: string; machine?: number } = {}): Uint8Array {
  const addr = 0x10000;
  const shstr = ['', opts.sectionName ?? '.rodata', '.dynsym', '.dynstr', '.shstrtab'];
  const shstrOff: number[] = [];
  let shstrtab = Buffer.alloc(0);
  for (const n of shstr) {
    shstrOff.push(shstrtab.length);
    shstrtab = Buffer.concat([shstrtab, Buffer.from(`${n}\0`, 'latin1')]);
  }
  let dynstr = Buffer.from('\0', 'latin1');
  const symNameOff: number[] = [];
  for (const s of symbols) {
    symNameOff.push(dynstr.length);
    dynstr = Buffer.concat([dynstr, Buffer.from(`${s.name}\0`, 'latin1')]);
  }
  const dynsym = Buffer.alloc(24 * (symbols.length + 1));
  symbols.forEach((s, i) => {
    const o = 24 * (i + 1);
    dynsym.writeUInt32LE(symNameOff[i] ?? 0, o);
    dynsym[o + 4] = 0x11; // global object
    dynsym.writeUInt16LE(1, o + 6);
    dynsym.writeBigUInt64LE(BigInt(addr + s.offset), o + 8);
    dynsym.writeBigUInt64LE(BigInt(s.size), o + 16);
  });
  const parts = [Buffer.from(data), dynsym, dynstr, shstrtab];
  const offsets: number[] = [];
  let off = 64;
  for (const p of parts) {
    off = (off + 7) & ~7;
    offsets.push(off);
    off += p.length;
  }
  const shoff = (off + 7) & ~7;
  const file = Buffer.alloc(shoff + 5 * 64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]).copy(file, 0);
  file.writeUInt16LE(3, 16);
  file.writeUInt16LE(opts.machine ?? 0xb7, 18);
  file.writeUInt32LE(1, 20);
  file.writeBigUInt64LE(BigInt(shoff), 40);
  file.writeUInt16LE(64, 52);
  file.writeUInt16LE(64, 58);
  file.writeUInt16LE(5, 60);
  file.writeUInt16LE(4, 62);
  parts.forEach((p, i) => p.copy(file, offsets[i] ?? 0));
  const sh = (i: number, type: number, offset: number, size: number, extra: { addr?: number; link?: number; entsize?: number } = {}): void => {
    const o = shoff + i * 64;
    file.writeUInt32LE(shstrOff[i] ?? 0, o);
    file.writeUInt32LE(type, o + 4);
    file.writeBigUInt64LE(BigInt(extra.addr ?? 0), o + 16);
    file.writeBigUInt64LE(BigInt(offset), o + 24);
    file.writeBigUInt64LE(BigInt(size), o + 32);
    file.writeUInt32LE(extra.link ?? 0, o + 40);
    file.writeBigUInt64LE(BigInt(extra.entsize ?? 0), o + 56);
  };
  sh(1, 1, offsets[0] ?? 0, data.length, { addr });
  sh(2, 11, offsets[1] ?? 0, dynsym.length, { link: 3, entsize: 24 });
  sh(3, 3, offsets[2] ?? 0, dynstr.length);
  sh(4, 3, offsets[3] ?? 0, shstrtab.length);
  return new Uint8Array(file);
}

// ---------------------------------------------------------------------------
// Binary property lists
// ---------------------------------------------------------------------------

export type PlistIn = null | boolean | number | bigint | string | Uint8Array | PlistIn[] | { $real: number } | { $date: Date } | { $uid: number } | { [k: string]: PlistIn };

/** Encode a value as "bplist00" (objects are not shared; 4-byte offsets, 2-byte refs). */
export function bplist(root: PlistIn): Uint8Array {
  const objects: Buffer[] = [];
  const intObj = (v: bigint): Buffer => {
    if (v >= 0n && v < 256n) return Buffer.from([0x10, Number(v)]);
    if (v >= 0n && v < 65536n) {
      const b = Buffer.alloc(3);
      b[0] = 0x11;
      b.writeUInt16BE(Number(v), 1);
      return b;
    }
    if (v >= 0n && v < 4294967296n) {
      const b = Buffer.alloc(5);
      b[0] = 0x12;
      b.writeUInt32BE(Number(v), 1);
      return b;
    }
    const b = Buffer.alloc(9);
    b[0] = 0x13;
    b.writeBigInt64BE(v, 1);
    return b;
  };
  const withCount = (marker: number, count: number): Buffer => (count < 15 ? Buffer.from([marker | count]) : Buffer.concat([Buffer.from([marker | 0xf]), intObj(BigInt(count))]));
  const ref = (n: number): Buffer => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n, 0);
    return b;
  };
  const add = (v: PlistIn): number => {
    const idx = objects.length;
    objects.push(Buffer.alloc(0));
    let enc: Buffer;
    if (v === null) enc = Buffer.from([0x00]);
    else if (v === false) enc = Buffer.from([0x08]);
    else if (v === true) enc = Buffer.from([0x09]);
    else if (typeof v === 'number' || typeof v === 'bigint') enc = intObj(BigInt(v));
    else if (typeof v === 'string') {
      // eslint-disable-next-line no-control-regex
      if (/^[\x00-\x7f]*$/.test(v)) enc = Buffer.concat([withCount(0x50, v.length), Buffer.from(v, 'latin1')]);
      else {
        const u = Buffer.alloc(v.length * 2);
        for (let i = 0; i < v.length; i++) u.writeUInt16BE(v.charCodeAt(i), i * 2);
        enc = Buffer.concat([withCount(0x60, v.length), u]);
      }
    } else if (v instanceof Uint8Array) enc = Buffer.concat([withCount(0x40, v.length), Buffer.from(v)]);
    else if (Array.isArray(v)) {
      const refs = v.map(add);
      enc = Buffer.concat([withCount(0xa0, refs.length), ...refs.map(ref)]);
    } else if ('$real' in v && typeof v.$real === 'number') {
      const b = Buffer.alloc(9);
      b[0] = 0x23;
      b.writeDoubleBE(v.$real, 1);
      enc = b;
    } else if ('$date' in v && v.$date instanceof Date) {
      const b = Buffer.alloc(9);
      b[0] = 0x33;
      b.writeDoubleBE(v.$date.getTime() / 1000 - 978307200, 1);
      enc = b;
    } else if ('$uid' in v && typeof v.$uid === 'number') enc = Buffer.from([0x80, v.$uid]);
    else {
      const entries = Object.entries(v as Record<string, PlistIn>);
      const keys = entries.map(([k]) => add(k));
      const vals = entries.map(([, x]) => add(x));
      enc = Buffer.concat([withCount(0xd0, entries.length), ...keys.map(ref), ...vals.map(ref)]);
    }
    objects[idx] = enc;
    return idx;
  };
  add(root);
  const body: Buffer[] = [Buffer.from('bplist00', 'latin1')];
  const offsets: number[] = [];
  let pos = 8;
  for (const o of objects) {
    offsets.push(pos);
    body.push(o);
    pos += o.length;
  }
  const table = Buffer.alloc(objects.length * 4);
  offsets.forEach((o, i) => table.writeUInt32BE(o, i * 4));
  const trailer = Buffer.alloc(32);
  trailer[6] = 4;
  trailer[7] = 2;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return new Uint8Array(Buffer.concat([...body, table, trailer]));
}

// ---------------------------------------------------------------------------
// Unity, IL2CPP, Flutter, Mach-O
// ---------------------------------------------------------------------------

export function il2cppMetadata(version: number, size = 4096): Uint8Array {
  const b = Buffer.alloc(size);
  b.writeUInt32LE(0xfab11baf, 0);
  b.writeUInt32LE(version, 4);
  return new Uint8Array(b);
}

/** A Unity serialized file header (globalgamemanagers) of format 22 or later, or 17 (older). */
export function unitySerialized(unityVersion: string, format = 22): Uint8Array {
  const b = Buffer.alloc(256);
  b.writeUInt32BE(format, 8);
  b.write(`${unityVersion}\0`, format >= 22 ? 48 : 20, 'latin1');
  return new Uint8Array(b);
}

/** A Dart snapshot header: magic, length, kind, 32-character hash, features. */
export function dartSnapshot(hash: string, features: string, kind = 3): Uint8Array {
  const b = Buffer.alloc(256);
  b.writeUInt32LE(0xdcdcf5f5, 0);
  b.writeBigInt64LE(256n, 4);
  b.writeBigInt64LE(BigInt(kind), 12);
  b.write(hash, 20, 'latin1');
  b.write(`${features}\0`, 52, 'latin1');
  return new Uint8Array(b);
}

/** A universal binary holding the given thin slices, each at a 4 KB boundary. */
export function fatOf(slices: readonly { cpu: number; data: Uint8Array }[]): Uint8Array {
  const align = 0x1000;
  let offset = align;
  const header = Buffer.alloc(8 + slices.length * 20);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  const body: Buffer[] = [];
  slices.forEach((s, i) => {
    const o = 8 + i * 20;
    header.writeUInt32BE(s.cpu, o);
    header.writeUInt32BE(offset, o + 8);
    header.writeUInt32BE(s.data.length, o + 12);
    header.writeUInt32BE(12, o + 16);
    const padded = Buffer.alloc(Math.ceil(s.data.length / align) * align);
    Buffer.from(s.data).copy(padded);
    body.push(padded);
    offset += padded.length;
  });
  const first = Buffer.alloc(align);
  header.copy(first);
  return new Uint8Array(Buffer.concat([first, ...body]));
}

// ---------------------------------------------------------------------------
// Hermes bytecode
// ---------------------------------------------------------------------------

export interface HbcSpecFunction {
  name: number;
  params?: number;
  frame?: number;
  code: Uint8Array;
  /** Bytes placed right after the code (switch tables), not counted in its size. */
  tail?: Uint8Array;
  /** Bytecode <= 96: an exception table at the info offset. */
  exceptions?: [number, number, number][];
}

/**
 * A Hermes bytecode file laid out as BytecodeFileFormat.h describes it for `version`:
 * 128-byte header, function headers, string kinds, identifier hashes, string table,
 * long-string table, string storage, literal buffers, then the code. A string with a
 * character above 0x7f is stored as UTF-16; one of 255 characters or more goes through
 * the long-string table.
 */
export function hbcFile(version: number, spec: { strings: string[]; functions: HbcSpecFunction[]; arrayBuffer?: Uint8Array; literalBuffer?: Uint8Array }): Uint8Array {
  const small = version >= 98 ? 12 : 16;
  const wide = spec.strings.map((s) => [...s].some((c) => c.charCodeAt(0) > 0x7f));
  const storage = Buffer.concat(spec.strings.map((s, i) => Buffer.from(s, wide[i] ? 'utf16le' : 'latin1')));
  const overflow = spec.strings.filter((s) => s.length >= 255).length;
  const align = (n: number): number => (n + 3) & ~3;
  let pos = 128;
  const fnHeaders = pos;
  pos = align(pos + spec.functions.length * small);
  const kinds = pos;
  pos = align(pos + 4);
  const table = pos;
  pos = align(pos + spec.strings.length * 4);
  const longTable = pos;
  pos = align(pos + overflow * 8);
  const store = pos;
  pos = align(pos + storage.length);
  const arr = spec.arrayBuffer ?? new Uint8Array(0);
  const lit = spec.literalBuffer ?? new Uint8Array(0);
  const arrayAt = pos;
  pos = align(pos + (version >= 98 ? lit.length : arr.length));
  // Code, each function 4-aligned, with its tail and exception table after it.
  const codeAt: number[] = [];
  const infoAt: number[] = [];
  for (const f of spec.functions) {
    pos = align(pos);
    codeAt.push(pos);
    pos += f.code.length + (f.tail?.length ?? 0);
    pos = align(pos);
    infoAt.push(pos);
    if (f.exceptions) pos += 4 + f.exceptions.length * 12;
  }
  const b = Buffer.alloc(align(pos) + 16);
  Buffer.from([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]).copy(b, 0);
  b.writeUInt32LE(version, 8);
  const fields: number[] = [b.length, 0, spec.functions.length, 1, 0, spec.strings.length, overflow, storage.length];
  if (version >= 89) fields.push(0, 0); // BigInts
  fields.push(0, 0); // regular expressions
  if (version <= 96) fields.push(arr.length, 0, 0); // array, object key and object value buffers
  else fields.push(lit.length, 0, 0, 0); // literal buffer, key buffer, shapes, string switches
  fields.push(0, 0); // segment id, CommonJS modules
  if (version >= 84) fields.push(0); // function sources
  fields.push(0); // debug info offset
  fields.forEach((v, i) => b.writeUInt32LE(v, 32 + i * 4));
  spec.functions.forEach((f, i) => {
    const o = fnHeaders + i * small;
    const off = codeAt[i] ?? 0;
    const flags = f.exceptions ? 0x08 : 0;
    if (version <= 96) {
      b.writeUInt32LE((off | ((f.params ?? 1) << 25)) >>> 0, o);
      b.writeUInt32LE((f.code.length | (f.name << 15)) >>> 0, o + 4);
      b.writeUInt32LE(((infoAt[i] ?? 0) | ((f.frame ?? 16) << 25)) >>> 0, o + 8);
      b[o + 15] = flags;
    } else {
      b.writeUInt32LE((off | ((f.params ?? 1) << 25)) >>> 0, o);
      b.writeUInt32LE((f.code.length | (f.name << 14)) >>> 0, o + 4);
      b[o + 8] = f.frame ?? 16;
      b[o + 11] = flags;
    }
    Buffer.from(f.code).copy(b, off);
    if (f.tail) Buffer.from(f.tail).copy(b, off + f.code.length);
    if (f.exceptions) {
      const at = infoAt[i] ?? 0;
      b.writeUInt32LE(f.exceptions.length, at);
      f.exceptions.forEach((e, k) => e.forEach((v, j) => b.writeUInt32LE(v, at + 4 + k * 12 + j * 4)));
    }
  });
  b.writeUInt32LE(spec.strings.length, kinds); // one run of plain strings
  let so = 0;
  let long = 0;
  spec.strings.forEach((s, i) => {
    const utf16 = wide[i] ? 1 : 0;
    if (s.length >= 255) {
      b.writeUInt32LE(((long << 1) | utf16 | (255 << 24)) >>> 0, table + i * 4);
      b.writeUInt32LE(so, longTable + long * 8);
      b.writeUInt32LE(s.length, longTable + long * 8 + 4);
      long++;
    } else b.writeUInt32LE(((so << 1) | utf16 | (s.length << 24)) >>> 0, table + i * 4);
    so += s.length * (utf16 ? 2 : 1);
  });
  storage.copy(b, store);
  Buffer.from(version >= 98 ? lit : arr).copy(b, arrayAt);
  return new Uint8Array(b);
}

/** Encode one instruction with an opcode table from HERMES_OPCODE_TABLES (operand sizes from the table). */
export function hbcInst(table: string, name: string, ...operands: number[]): Uint8Array {
  const ops = table.split(' ');
  const index = ops.findIndex((o) => o.split(':')[0] === name);
  if (index < 0) throw new Error(`no opcode ${name}`);
  const types = ops[index]?.split(':')[1] ?? '';
  const out = Buffer.alloc(64);
  out[0] = index;
  let p = 1;
  [...types].forEach((t, i) => {
    const v = operands[i] ?? 0;
    switch (t) {
      case 'r':
      case 'b':
        p = out.writeUInt8(v, p);
        break;
      case 'a':
        p = out.writeInt8(v, p);
        break;
      case 'h':
        p = out.writeUInt16LE(v, p);
        break;
      case 'w':
      case 'R':
        p = out.writeUInt32LE(v >>> 0, p);
        break;
      case 'A':
      case 'i':
        p = out.writeInt32LE(v, p);
        break;
      case 'd':
        p = out.writeDoubleLE(v, p);
        break;
    }
  });
  return new Uint8Array(out.subarray(0, p));
}
