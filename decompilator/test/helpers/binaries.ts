/** Minimal but structurally valid PE, ELF, Mach-O, OLE, asar and CRX files for tests. */

export function concat(...parts: (Uint8Array | string)[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p)))));
}

export function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

/** `sig` at `offset` in a zero-filled buffer of `size` bytes. */
export function withSignature(size: number, offset: number, sig: Uint8Array | string): Uint8Array {
  const b = Buffer.alloc(size);
  (typeof sig === 'string' ? Buffer.from(sig, 'latin1') : Buffer.from(sig)).copy(b, offset);
  return new Uint8Array(b);
}

const align = (n: number, a: number): number => Math.ceil(n / a) * a;

// ---------------------------------------------------------------------------
// PE
// ---------------------------------------------------------------------------

export interface PeSectionSpec {
  name: string;
  data?: Uint8Array | string;
}

export interface PeOptions {
  bits?: 32 | 64;
  machine?: number;
  dll?: boolean;
  /** 2 = GUI, 3 = console. */
  subsystem?: number;
  sections?: PeSectionSpec[];
  /** Adds a .NET CLR header and metadata root in a ".text" section. */
  clr?: { flags: number; runtime: string; readyToRun?: boolean; metadata?: Uint8Array };
  /** Bytes appended after the image (installer payloads, archives). */
  overlay?: Uint8Array;
}

export function buildPe(opts: PeOptions = {}): Uint8Array {
  const bits = opts.bits ?? 64;
  const machine = opts.machine ?? (bits === 64 ? 0x8664 : 0x014c);
  const sections: PeSectionSpec[] = [...(opts.sections ?? [{ name: '.text', data: 'code' }])];

  let clrRva = 0;
  if (opts.clr) {
    // CLR header at the start of .text, metadata root right after it.
    // A full metadata root (test/helpers/dotnet.ts) replaces the minimal one.
    const metadata = opts.clr.metadata;
    const clr = Buffer.alloc(0x48 + (metadata ? metadata.length : 16 + 32 + 16));
    clr.writeUInt32LE(0x48, 0);
    clr.writeUInt16LE(2, 4);
    clr.writeUInt16LE(5, 6);
    clr.writeUInt32LE(0x1000 + 0x48, 8); // metadata RVA
    clr.writeUInt32LE(metadata ? metadata.length : 48, 12);
    clr.writeUInt32LE(opts.clr.flags, 16);
    clr.write('BSJB', 0x48, 'latin1');
    clr.writeUInt16LE(1, 0x48 + 4);
    clr.writeUInt16LE(1, 0x48 + 6);
    const version = Buffer.from(opts.clr.runtime, 'latin1');
    clr.writeUInt32LE(align(version.length + 1, 4), 0x48 + 12);
    version.copy(clr, 0x48 + 16);
    if (metadata) Buffer.from(metadata).copy(clr, 0x48);
    else if (opts.clr.readyToRun) {
      // ManagedNativeHeader -> a READYTORUN_HEADER ("RTR\0") after the metadata root.
      const rtr = 0x48 + 16 + 32;
      clr.writeUInt32LE(0x1000 + rtr, 0x40);
      clr.writeUInt32LE(16, 0x44);
      clr.write('RTR\u0000', rtr, 'latin1');
    }
    sections.unshift({ name: '.text', data: new Uint8Array(clr) });
    clrRva = 0x1000;
  }

  const optSize = bits === 64 ? 240 : 224;
  const peOffset = 0x80;
  const headersEnd = peOffset + 24 + optSize + sections.length * 40;
  const fileAlign = 0x200;
  let raw = align(headersEnd, fileAlign);

  const header = Buffer.alloc(align(headersEnd, fileAlign));
  header.write('MZ', 0, 'latin1');
  header.writeUInt32LE(peOffset, 0x3c);
  header.write('This program cannot be run in DOS mode.', 0x4e, 'latin1');
  header.write('PE\u0000\u0000', peOffset, 'latin1');
  const coff = peOffset + 4;
  header.writeUInt16LE(machine, coff);
  header.writeUInt16LE(sections.length, coff + 2);
  header.writeUInt16LE(optSize, coff + 16);
  header.writeUInt16LE(0x0002 | (bits === 32 ? 0x0100 : 0x0020) | (opts.dll ? 0x2000 : 0), coff + 18);
  const opt = peOffset + 24;
  header.writeUInt16LE(bits === 64 ? 0x20b : 0x10b, opt);
  header.writeUInt16LE(opts.subsystem ?? 3, opt + 68);
  const numDirsOff = bits === 64 ? opt + 108 : opt + 92;
  const dirsOff = bits === 64 ? opt + 112 : opt + 96;
  header.writeUInt32LE(16, numDirsOff);
  if (opts.clr) {
    header.writeUInt32LE(clrRva, dirsOff + 14 * 8);
    header.writeUInt32LE(0x48, dirsOff + 14 * 8 + 4);
  }

  const bodies: Buffer[] = [];
  sections.forEach((s, i) => {
    const data = typeof s.data === 'string' ? Buffer.from(s.data, 'latin1') : Buffer.from(s.data ?? new Uint8Array(0));
    const rawSize = align(Math.max(1, data.length), fileAlign);
    const t = opt + optSize + i * 40;
    header.write(s.name.slice(0, 8), t, 'latin1');
    header.writeUInt32LE(Math.max(1, data.length), t + 8);
    header.writeUInt32LE(0x1000 * (i + 1), t + 12);
    header.writeUInt32LE(rawSize, t + 16);
    header.writeUInt32LE(raw, t + 20);
    const body = Buffer.alloc(rawSize);
    data.copy(body);
    bodies.push(body);
    raw += rawSize;
  });

  return new Uint8Array(Buffer.concat([header, ...bodies, Buffer.from(opts.overlay ?? new Uint8Array(0))]));
}

/** The first bytes of an NSIS installer's data block (flags, signature, "NullsoftInst"). */
export function nsisOverlay(): Uint8Array {
  return concat(bytes(0, 0, 0, 0, 0xef, 0xbe, 0xad, 0xde), 'NullsoftInst', new Uint8Array(64));
}

/** A PyInstaller archive cookie ("MEI" magic, lengths, Python version, library name). */
export function pyInstallerCookie(pyver = 312, lib = 'libpython3.12.so.1.0'): Uint8Array {
  const b = Buffer.alloc(88);
  Buffer.from([0x4d, 0x45, 0x49, 0x0c, 0x0b, 0x0a, 0x0b, 0x0e]).copy(b, 0);
  b.writeUInt32BE(1000, 8);
  b.writeUInt32BE(500, 12);
  b.writeUInt32BE(200, 16);
  b.writeUInt32BE(pyver, 20);
  b.write(lib, 24, 'latin1');
  return new Uint8Array(b);
}

// ---------------------------------------------------------------------------
// ELF
// ---------------------------------------------------------------------------

export interface ElfOptions {
  bits?: 32 | 64;
  bigEndian?: boolean;
  machine?: number;
  /** 2 = executable, 3 = shared object / PIE. */
  type?: number;
  sections?: { name: string; data?: Uint8Array | string; type?: number }[];
}

export function buildElf(opts: ElfOptions = {}): Uint8Array {
  const bits = opts.bits ?? 64;
  const be = opts.bigEndian ?? false;
  const ehsize = bits === 64 ? 64 : 52;
  const shentsize = bits === 64 ? 64 : 40;
  const specs = opts.sections ?? [];

  // Section name table.
  const names = ['', ...specs.map((s) => s.name), '.shstrtab'];
  const nameOffsets: number[] = [];
  let strtab = Buffer.alloc(0);
  for (const n of names) {
    nameOffsets.push(strtab.length);
    strtab = Buffer.concat([strtab, Buffer.from(`${n}\u0000`, 'latin1')]);
  }

  const datas = specs.map((s) => (typeof s.data === 'string' ? Buffer.from(s.data, 'latin1') : Buffer.from(s.data ?? new Uint8Array(0))));
  let offset = ehsize;
  const placed: { off: number; size: number; type: number; name: number }[] = [{ off: 0, size: 0, type: 0, name: 0 }];
  const body: Buffer[] = [];
  datas.forEach((d, i) => {
    placed.push({ off: offset, size: d.length, type: specs[i]?.type ?? 1, name: nameOffsets[i + 1] ?? 0 });
    body.push(d);
    offset += d.length;
  });
  placed.push({ off: offset, size: strtab.length, type: 3, name: nameOffsets[names.length - 1] ?? 0 });
  body.push(strtab);
  offset += strtab.length;
  const pad = align(offset, 8) - offset;
  body.push(Buffer.alloc(pad));
  const shoff = offset + pad;

  const w16 = (b: Buffer, v: number, o: number): number => (be ? b.writeUInt16BE(v, o) : b.writeUInt16LE(v, o));
  const w32 = (b: Buffer, v: number, o: number): number => (be ? b.writeUInt32BE(v, o) : b.writeUInt32LE(v, o));
  const wAddr = (b: Buffer, v: number, o: number): number =>
    bits === 64 ? (be ? b.writeBigUInt64BE(BigInt(v), o) : b.writeBigUInt64LE(BigInt(v), o)) : w32(b, v, o);

  const h = Buffer.alloc(ehsize);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, bits === 64 ? 2 : 1, be ? 2 : 1, 1, 0]).copy(h, 0);
  w16(h, opts.type ?? 2, 16);
  w16(h, opts.machine ?? 0x3e, 18);
  w32(h, 1, 20);
  wAddr(h, shoff, bits === 64 ? 40 : 32);
  w16(h, ehsize, bits === 64 ? 52 : 40);
  w16(h, shentsize, bits === 64 ? 58 : 46);
  w16(h, placed.length, bits === 64 ? 60 : 48);
  w16(h, placed.length - 1, bits === 64 ? 62 : 50);

  const sh = Buffer.alloc(placed.length * shentsize);
  placed.forEach((s, i) => {
    const o = i * shentsize;
    w32(sh, s.name, o);
    w32(sh, s.type, o + 4);
    wAddr(sh, s.off, bits === 64 ? o + 24 : o + 16);
    wAddr(sh, s.size, bits === 64 ? o + 32 : o + 20);
  });
  return new Uint8Array(Buffer.concat([h, ...body, sh]));
}

// ---------------------------------------------------------------------------
// Mach-O
// ---------------------------------------------------------------------------

export interface MachOOptions {
  cpu?: number;
  fileType?: number;
  sections?: string[];
  encrypted?: boolean;
}

export function buildMachO64(opts: MachOOptions = {}): Uint8Array {
  const sections = opts.sections ?? ['__text'];
  const seg = Buffer.alloc(72 + 80 * sections.length);
  seg.writeUInt32LE(0x19, 0);
  seg.writeUInt32LE(seg.length, 4);
  seg.write('__TEXT', 8, 'latin1');
  seg.writeUInt32LE(sections.length, 64);
  sections.forEach((name, i) => {
    seg.write(name, 72 + i * 80, 'latin1');
    seg.write('__TEXT', 72 + i * 80 + 16, 'latin1');
  });
  const cmds: Buffer[] = [seg];
  if (opts.encrypted !== undefined) {
    const enc = Buffer.alloc(24);
    enc.writeUInt32LE(0x2c, 0);
    enc.writeUInt32LE(24, 4);
    enc.writeUInt32LE(0x4000, 8);
    enc.writeUInt32LE(0x1000, 12);
    enc.writeUInt32LE(opts.encrypted ? 1 : 0, 16);
    cmds.push(enc);
  }
  const all = Buffer.concat(cmds);
  const h = Buffer.alloc(32);
  h.writeUInt32LE(0xfeedfacf, 0);
  h.writeUInt32LE(opts.cpu ?? 0x0100000c, 4);
  h.writeUInt32LE(opts.fileType ?? 2, 12);
  h.writeUInt32LE(cmds.length, 16);
  h.writeUInt32LE(all.length, 20);
  return new Uint8Array(Buffer.concat([h, all, Buffer.alloc(256)]));
}

/** A universal binary with two (empty) slices. */
export function buildFat(cpus: number[] = [0x01000007, 0x0100000c]): Uint8Array {
  const slice = 0x1000;
  const b = Buffer.alloc(slice * (cpus.length + 1));
  b.writeUInt32BE(0xcafebabe, 0);
  b.writeUInt32BE(cpus.length, 4);
  cpus.forEach((cpu, i) => {
    const o = 8 + i * 20;
    b.writeUInt32BE(cpu, o);
    b.writeUInt32BE(slice * (i + 1), o + 8);
    b.writeUInt32BE(slice, o + 12);
    b.writeUInt32BE(12, o + 16);
  });
  return new Uint8Array(b);
}

/** A Java class file header for class-file version major.minor. */
export function javaClass(major: number, minor = 0): Uint8Array {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0xcafebabe, 0);
  b.writeUInt16BE(minor, 4);
  b.writeUInt16BE(major, 6);
  return new Uint8Array(b);
}

// ---------------------------------------------------------------------------
// OLE compound file (512-byte sectors: header, one FAT sector, one directory sector)
// ---------------------------------------------------------------------------

/** CLSID text "{XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX}" to its 16 on-disk bytes. */
export function clsidBytes(text: string): Buffer {
  const hex = text.replace(/[{}-]/g, '');
  const b = Buffer.alloc(16);
  b.writeUInt32LE(parseInt(hex.slice(0, 8), 16), 0);
  b.writeUInt16LE(parseInt(hex.slice(8, 12), 16), 4);
  b.writeUInt16LE(parseInt(hex.slice(12, 16), 16), 6);
  Buffer.from(hex.slice(16), 'hex').copy(b, 8);
  return b;
}

export function buildOle(rootClsid: string, streams: string[]): Uint8Array {
  if (streams.length > 3) throw new Error('fixture holds at most 3 streams');
  const ENDOFCHAIN = 0xfffffffe;
  const FREE = 0xffffffff;
  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x3e, 0x18);
  header.writeUInt16LE(3, 0x1a);
  header.writeUInt16LE(0xfffe, 0x1c);
  header.writeUInt16LE(9, 0x1e);
  header.writeUInt16LE(6, 0x20);
  header.writeUInt32LE(1, 0x2c); // FAT sectors
  header.writeUInt32LE(1, 0x30); // first directory sector
  header.writeUInt32LE(4096, 0x38);
  header.writeUInt32LE(ENDOFCHAIN, 0x3c);
  header.writeUInt32LE(ENDOFCHAIN, 0x44);
  header.writeUInt32LE(0, 0x4c); // FAT lives in sector 0
  for (let i = 1; i < 109; i++) header.writeUInt32LE(FREE, 0x4c + i * 4);

  const fat = Buffer.alloc(512, 0xff);
  fat.writeUInt32LE(0xfffffffd, 0); // sector 0: FAT
  fat.writeUInt32LE(ENDOFCHAIN, 4); // sector 1: directory, one sector long

  const dir = Buffer.alloc(512);
  const entry = (i: number, name: string, type: number): void => {
    const o = i * 128;
    const n = Buffer.from(`${name}\u0000`, 'utf16le');
    n.copy(dir, o);
    dir.writeUInt16LE(n.length, o + 0x40);
    dir[o + 0x42] = type;
    dir.writeUInt32LE(FREE, o + 0x44);
    dir.writeUInt32LE(FREE, o + 0x48);
    dir.writeUInt32LE(FREE, o + 0x4c);
  };
  entry(0, 'Root Entry', 5);
  clsidBytes(rootClsid).copy(dir, 0x50);
  streams.forEach((s, i) => entry(i + 1, s, 2));
  return new Uint8Array(Buffer.concat([header, fat, dir]));
}

// ---------------------------------------------------------------------------
// Electron asar
// ---------------------------------------------------------------------------

export type AsarTree = { [name: string]: string | { unpacked: true; size: number } | { link: string } | AsarTree };

/** Build an asar archive. Strings are file contents; objects are folders. */
export function buildAsar(tree: AsarTree): Uint8Array {
  const data: Buffer[] = [];
  let offset = 0;
  const toNode = (t: AsarTree): object => {
    const files: Record<string, object> = {};
    for (const [name, value] of Object.entries(t)) {
      if (typeof value === 'string') {
        const b = Buffer.from(value, 'utf8');
        files[name] = { size: b.length, offset: String(offset) };
        data.push(b);
        offset += b.length;
      } else if ((value as { unpacked?: unknown }).unpacked === true) {
        files[name] = { size: (value as { size: number }).size, unpacked: true };
      } else if (typeof (value as { link?: unknown }).link === 'string') {
        files[name] = { link: (value as { link: string }).link };
      } else {
        files[name] = toNode(value as AsarTree);
      }
    }
    return { files };
  };
  return asarFromHeader(toNode(tree), Buffer.concat(data));
}

/** An asar file from a raw header object, for hand-made hostile tables. */
export function asarFromHeader(header: object, data: Uint8Array): Uint8Array {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const padded = Buffer.alloc(align(json.length, 4));
  json.copy(padded);
  const pre = Buffer.alloc(16);
  pre.writeUInt32LE(4, 0);
  pre.writeUInt32LE(8 + padded.length, 4);
  pre.writeUInt32LE(4 + padded.length, 8);
  pre.writeUInt32LE(json.length, 12);
  return new Uint8Array(Buffer.concat([pre, padded, Buffer.from(data)]));
}

// ---------------------------------------------------------------------------
// CRX
// ---------------------------------------------------------------------------

export function crx3(zip: Uint8Array, headerLength = 40): Uint8Array {
  const h = Buffer.alloc(12);
  h.write('Cr24', 0, 'latin1');
  h.writeUInt32LE(3, 4);
  h.writeUInt32LE(headerLength, 8);
  return concat(h, new Uint8Array(headerLength).fill(0x12), zip);
}

export function crx2(zip: Uint8Array, keyLength = 162, sigLength = 128): Uint8Array {
  const h = Buffer.alloc(16);
  h.write('Cr24', 0, 'latin1');
  h.writeUInt32LE(2, 4);
  h.writeUInt32LE(keyLength, 8);
  h.writeUInt32LE(sigLength, 12);
  return concat(h, new Uint8Array(keyLength).fill(0x30), new Uint8Array(sigLength).fill(0x40), zip);
}

// ---------------------------------------------------------------------------
// Java class files with a constant pool
// ---------------------------------------------------------------------------

/** A class file whose constant pool names its class (`internalName` like "demo/Main"). */
export function javaClassNamed(internalName: string, major = 61): Uint8Array {
  const name = Buffer.from(internalName, 'utf8');
  const b = Buffer.alloc(10 + 3 + name.length + 3 + 2 + 2 + 2 + 2 + 2 + 2 + 2);
  let o = 0;
  b.writeUInt32BE(0xcafebabe, o);
  b.writeUInt16BE(0, (o += 4));
  b.writeUInt16BE(major, (o += 2));
  b.writeUInt16BE(3, (o += 2)); // constant_pool_count = entries + 1
  o += 2;
  b.writeUInt8(1, o++); // #1 Utf8
  b.writeUInt16BE(name.length, o);
  name.copy(b, (o += 2));
  o += name.length;
  b.writeUInt8(7, o++); // #2 Class -> #1
  b.writeUInt16BE(1, o);
  o += 2;
  b.writeUInt16BE(0x21, o); // access flags
  b.writeUInt16BE(2, (o += 2)); // this_class
  return new Uint8Array(b);
}

// ---------------------------------------------------------------------------
// .NET single-file bundles
// ---------------------------------------------------------------------------

export const DOTNET_BUNDLE_SIGNATURE = Uint8Array.from([
  0x8b, 0x12, 0x02, 0xb9, 0x6a, 0x61, 0x20, 0x38, 0x72, 0x7b, 0x93, 0x02, 0x14, 0xd7, 0xa0, 0x32, 0x13, 0xf5, 0xb9, 0xe6, 0xef, 0xae, 0x33,
  0x18, 0xee, 0x3b, 0x2d, 0xce, 0x24, 0xb3, 0x6a, 0xae,
]);

function dotnetString(s: string): Buffer {
  const body = Buffer.from(s, 'utf8');
  const len: number[] = [];
  let n = body.length;
  do {
    let byte = n & 0x7f;
    n >>>= 7;
    if (n > 0) byte |= 0x80;
    len.push(byte);
  } while (n > 0);
  return Buffer.concat([Buffer.from(len), body]);
}

/**
 * A .NET app host with a single-file bundle. `makeHost` builds the host (a PE or
 * ELF from the builders above) around the 40-byte marker it is given, inside one of
 * its sections, as the real app host has it in its data. The bundled files and a
 * version-6 manifest are appended and the marker is patched to point at the
 * manifest. `plainHost` leaves the offset 0: a plain launcher, not a bundle.
 */
export function dotnetBundle(
  makeHost: (marker: Uint8Array) => Uint8Array,
  files: { path: string; type: number; data: string; compressed?: boolean }[],
  opts: { plainHost?: boolean } = {},
): Uint8Array {
  const marker = new Uint8Array(40);
  marker.set(DOTNET_BUNDLE_SIGNATURE, 8);
  const host = Buffer.from(makeHost(marker));
  const at = host.indexOf(Buffer.from(DOTNET_BUNDLE_SIGNATURE)) - 8;
  if (at < 0) throw new Error('the host does not contain the marker');
  if (opts.plainHost) return new Uint8Array(host);

  const bodies: Buffer[] = [];
  const placed: { path: string; type: number; offset: number; size: number; compressedSize: number }[] = [];
  let offset = host.length;
  for (const f of files) {
    const data = Buffer.from(f.data, 'utf8');
    placed.push({ path: f.path, type: f.type, offset, size: data.length, compressedSize: f.compressed ? data.length : 0 });
    bodies.push(data);
    offset += data.length;
  }
  const i64 = (v: number): Buffer => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(v));
    return b;
  };
  const u32 = (v: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    return b;
  };
  const manifest = Buffer.concat([
    u32(6),
    u32(0),
    u32(placed.length),
    dotnetString('bundle-id-1234'),
    i64(0),
    i64(0),
    i64(0),
    i64(0),
    i64(0),
    ...placed.flatMap((p) => [i64(p.offset), i64(p.size), i64(p.compressedSize), Buffer.from([p.type]), dotnetString(p.path)]),
  ]);
  host.writeBigUInt64LE(BigInt(offset), at);
  return new Uint8Array(Buffer.concat([host, ...bodies, manifest]));
}