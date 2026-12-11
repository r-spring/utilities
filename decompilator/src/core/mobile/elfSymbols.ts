import type { ByteSource } from '../detect/source.js';
import { BE, LE, type EndianReader, cString, matchAt } from '../util/bytes.js';

/**
 * Just enough ELF to find a named section or a dynamic symbol and turn a virtual
 * address into a file offset: .NET for Android wraps its assembly stores in shared
 * libraries, and Flutter keeps its Dart snapshot behind exported symbols.
 */

export interface ElfSectionHeader {
  name: string;
  type: number;
  flags: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

export interface ElfSegment {
  type: number;
  offset: number;
  vaddr: number;
  filesz: number;
}

export interface ElfImage {
  bits: 32 | 64;
  littleEndian: boolean;
  /** e_type: 2 executable, 3 shared object. */
  type: number;
  machine: number;
  sections: ElfSectionHeader[];
  segments: ElfSegment[];
  r: EndianReader;
}

export interface ElfSymbol {
  name: string;
  value: number;
  size: number;
  /** Section index, 0 when undefined. */
  shndx: number;
}

const SHT_DYNSYM = 11;
const SHT_SYMTAB = 2;
const PT_LOAD = 1;

export const ELF_MACHINE_NAMES: Readonly<Record<number, string>> = {
  0x03: 'x86',
  0x28: 'ARM',
  0x3e: 'x86-64',
  0xb7: 'AArch64',
};

export async function readElfImage(src: ByteSource): Promise<ElfImage | undefined> {
  const head = await src.read(0, 64);
  if (!matchAt(head, 0, [0x7f, 0x45, 0x4c, 0x46]) || head.length < 52) return undefined;
  const cls = head[4];
  const data = head[5];
  if ((cls !== 1 && cls !== 2) || (data !== 1 && data !== 2)) return undefined;
  const bits: 32 | 64 = cls === 2 ? 64 : 32;
  if (bits === 64 && head.length < 64) return undefined;
  const r = data === 1 ? LE : BE;
  const type = r.u16(head, 16);
  const machine = r.u16(head, 18);
  const phoff = bits === 64 ? r.u64(head, 32) : r.u32(head, 28);
  const shoff = bits === 64 ? r.u64(head, 40) : r.u32(head, 32);
  const phentsize = r.u16(head, bits === 64 ? 54 : 42);
  const phnum = Math.min(r.u16(head, bits === 64 ? 56 : 44), 4096);
  const shentsize = r.u16(head, bits === 64 ? 58 : 46);
  const shnum = Math.min(r.u16(head, bits === 64 ? 60 : 48), 8192);
  const shstrndx = r.u16(head, bits === 64 ? 62 : 50);

  const segments: ElfSegment[] = [];
  if (phoff > 0 && phnum > 0 && phentsize >= (bits === 64 ? 56 : 32)) {
    const ph = await src.read(phoff, phnum * phentsize);
    for (let i = 0; i < phnum; i++) {
      const o = i * phentsize;
      if (o + phentsize > ph.length) break;
      segments.push(
        bits === 64
          ? { type: r.u32(ph, o), offset: r.u64(ph, o + 8), vaddr: r.u64(ph, o + 16), filesz: r.u64(ph, o + 32) }
          : { type: r.u32(ph, o), offset: r.u32(ph, o + 4), vaddr: r.u32(ph, o + 8), filesz: r.u32(ph, o + 16) },
      );
    }
  }

  const sections: ElfSectionHeader[] = [];
  if (shoff > 0 && shnum > 0 && shentsize >= (bits === 64 ? 64 : 40)) {
    const sh = await src.read(shoff, shnum * shentsize);
    const raw: (Omit<ElfSectionHeader, 'name'> & { nameOff: number })[] = [];
    for (let i = 0; i < shnum; i++) {
      const o = i * shentsize;
      if (o + shentsize > sh.length) break;
      raw.push(
        bits === 64
          ? {
              nameOff: r.u32(sh, o),
              type: r.u32(sh, o + 4),
              flags: r.u64(sh, o + 8),
              addr: r.u64(sh, o + 16),
              offset: r.u64(sh, o + 24),
              size: r.u64(sh, o + 32),
              link: r.u32(sh, o + 40),
              entsize: r.u64(sh, o + 56),
            }
          : {
              nameOff: r.u32(sh, o),
              type: r.u32(sh, o + 4),
              flags: r.u32(sh, o + 8),
              addr: r.u32(sh, o + 12),
              offset: r.u32(sh, o + 16),
              size: r.u32(sh, o + 20),
              link: r.u32(sh, o + 24),
              entsize: r.u32(sh, o + 36),
            },
      );
    }
    const strtab = raw[shstrndx];
    const names = strtab && strtab.size > 0 && strtab.size < 4 * 1024 * 1024 ? await src.read(strtab.offset, strtab.size) : new Uint8Array(0);
    for (const s of raw) {
      const { nameOff, ...rest } = s;
      sections.push({ ...rest, name: cString(names, nameOff, 256) });
    }
  }
  return { bits, littleEndian: data === 1, type, machine, sections, segments, r };
}

/** File offset of a virtual address, from the loadable segments (or the sections). */
export function elfVaddrToOffset(img: ElfImage, vaddr: number): number | undefined {
  for (const s of img.segments) {
    if (s.type === PT_LOAD && vaddr >= s.vaddr && vaddr < s.vaddr + s.filesz) return s.offset + (vaddr - s.vaddr);
  }
  for (const s of img.sections) {
    if (s.addr !== 0 && s.type !== 8 && vaddr >= s.addr && vaddr < s.addr + s.size) return s.offset + (vaddr - s.addr);
  }
  return undefined;
}

/**
 * The symbols of `.dynsym` (or `.symtab` when asked) whose names are in `wanted`.
 * Reads at most `maxSymbols` entries.
 */
export async function findElfSymbols(
  src: ByteSource,
  img: ElfImage,
  wanted: ReadonlySet<string>,
  opts: { symtab?: boolean; maxSymbols?: number } = {},
): Promise<Map<string, ElfSymbol>> {
  const found = new Map<string, ElfSymbol>();
  const table = img.sections.find((s) => s.type === (opts.symtab ? SHT_SYMTAB : SHT_DYNSYM));
  if (!table) return found;
  const strtab = img.sections[table.link];
  if (!strtab || strtab.size === 0 || strtab.size > 64 * 1024 * 1024) return found;
  const entsize = table.entsize || (img.bits === 64 ? 24 : 16);
  const count = Math.min(Math.floor(table.size / entsize), opts.maxSymbols ?? 2_000_000);
  if (count <= 0) return found;
  const strings = await src.read(strtab.offset, strtab.size);
  const r = img.r;
  // Read in chunks so a huge table never needs one giant read.
  const perChunk = Math.max(1, Math.floor((4 * 1024 * 1024) / entsize));
  for (let first = 0; first < count && found.size < wanted.size; first += perChunk) {
    const n = Math.min(perChunk, count - first);
    const chunk = await src.read(table.offset + first * entsize, n * entsize);
    for (let i = 0; i < n; i++) {
      const o = i * entsize;
      if (o + entsize > chunk.length) break;
      const nameOff = r.u32(chunk, o);
      if (nameOff === 0 || nameOff >= strings.length) continue;
      const name = cString(strings, nameOff, 512);
      if (!wanted.has(name)) continue;
      found.set(
        name,
        img.bits === 64
          ? { name, shndx: r.u16(chunk, o + 6), value: r.u64(chunk, o + 8), size: r.u64(chunk, o + 16) }
          : { name, value: r.u32(chunk, o + 4), size: r.u32(chunk, o + 8), shndx: r.u16(chunk, o + 14) },
      );
    }
  }
  return found;
}

/**
 * Where the data of a symbol lies in the file. Uses the symbol's own section when it
 * has one, otherwise the loadable segments.
 */
export function elfSymbolFileRange(img: ElfImage, sym: ElfSymbol, fileSize: number): { offset: number; size: number } | undefined {
  const section = sym.shndx > 0 && sym.shndx < 0xff00 ? img.sections[sym.shndx] : undefined;
  let offset: number | undefined;
  let available: number;
  if (section && sym.value >= section.addr && sym.value < section.addr + section.size && section.type !== 8) {
    offset = section.offset + (sym.value - section.addr);
    available = section.size - (sym.value - section.addr);
  } else {
    offset = elfVaddrToOffset(img, sym.value);
    available = offset === undefined ? 0 : fileSize - offset;
  }
  if (offset === undefined || offset >= fileSize) return undefined;
  const size = sym.size > 0 ? Math.min(sym.size, available) : available;
  return { offset, size: Math.min(size, fileSize - offset) };
}
