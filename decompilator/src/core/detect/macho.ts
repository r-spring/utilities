import type { ByteSource } from './source.js';
import { BE, LE, type EndianReader, beforeNul, has, indexOfBytes, latin1, u32be, u64be } from '../util/bytes.js';

export interface MachOInfo {
  bits: 32 | 64;
  cpu: string;
  fileType: string;
  sections: string[];
  /** "Go", "Swift" or "Objective-C" when the section names say so. */
  language?: string | undefined;
  /** True when LC_ENCRYPTION_INFO says the code is encrypted (App Store FairPlay). */
  encrypted: boolean;
  packer?: string | undefined;
  dataEnd: number;
}

export interface FatArch {
  cpu: string;
  offset: number;
  size: number;
}

const CPU_ARCH_ABI64 = 0x01000000;
const CPU_ARCH_ABI64_32 = 0x02000000;

export function machoCpuName(cpu: number): string {
  const base = cpu & 0x00ffffff;
  const is64 = (cpu & CPU_ARCH_ABI64) !== 0;
  const is6432 = (cpu & CPU_ARCH_ABI64_32) !== 0;
  switch (base) {
    case 7:
      return is64 ? 'x86-64' : 'x86';
    case 12:
      return is64 ? 'ARM64' : is6432 ? 'ARM64_32' : 'ARM';
    case 18:
      return is64 ? 'PowerPC 64' : 'PowerPC';
    default:
      return `cpu 0x${(cpu >>> 0).toString(16)}`;
  }
}

const FILE_TYPES: Record<number, string> = {
  1: 'object file',
  2: 'executable',
  3: 'fixed VM library',
  4: 'core dump',
  5: 'preloaded executable',
  6: 'dynamic library',
  7: 'dynamic linker',
  8: 'bundle',
  9: 'dynamic library stub',
  10: 'debug symbols (dSYM)',
  11: 'kernel extension',
};

/** Thin Mach-O magic, any endianness. */
export function machoMagic(head: Uint8Array): { bits: 32 | 64; r: EndianReader } | undefined {
  const m = u32be(head, 0);
  if (m === 0xfeedface) return { bits: 32, r: BE };
  if (m === 0xfeedfacf) return { bits: 64, r: BE };
  if (m === 0xcefaedfe) return { bits: 32, r: LE };
  if (m === 0xcffaedfe) return { bits: 64, r: LE };
  return undefined;
}

export async function parseMachO(src: ByteSource, head: Uint8Array): Promise<MachOInfo | undefined> {
  const magic = machoMagic(head);
  if (!magic || !has(head, 0, 28)) return undefined;
  const { bits, r } = magic;
  const cputype = r.u32(head, 4);
  const filetype = r.u32(head, 12);
  const ncmds = Math.min(r.u32(head, 16), 4096);
  const sizeofcmds = Math.min(r.u32(head, 20), 4 * 1024 * 1024);
  const start = bits === 64 ? 32 : 28;
  const cmds = await src.read(start, sizeofcmds);

  const sections: string[] = [];
  let encrypted = false;
  let dataEnd = start + cmds.length;
  let off = 0;
  for (let i = 0; i < ncmds && off + 8 <= cmds.length; i++) {
    const cmd = r.u32(cmds, off);
    const cmdsize = r.u32(cmds, off + 4);
    if (cmdsize < 8 || off + cmdsize > cmds.length) break;
    if (cmd === 0x1 || cmd === 0x19) {
      const is64 = cmd === 0x19;
      const fileoff = is64 ? r.u64(cmds, off + 40) : r.u32(cmds, off + 32);
      const filesize = is64 ? r.u64(cmds, off + 48) : r.u32(cmds, off + 36);
      if (fileoff + filesize <= src.size) dataEnd = Math.max(dataEnd, fileoff + filesize);
      const nsects = Math.min(r.u32(cmds, off + (is64 ? 64 : 48)), 1024);
      const secStart = off + (is64 ? 72 : 56);
      const secSize = is64 ? 80 : 68;
      for (let s = 0; s < nsects; s++) {
        const so = secStart + s * secSize;
        if (so + 16 > off + cmdsize) break;
        sections.push(beforeNul(latin1(cmds, so, so + 16)));
      }
    } else if (cmd === 0x21 || cmd === 0x2c) {
      // LC_ENCRYPTION_INFO(_64): cryptoff, cryptsize, cryptid
      if (r.u32(cmds, off + 16) !== 0) encrypted = true;
    }
    off += cmdsize;
  }

  const names = new Set(sections);
  let language: string | undefined;
  if (names.has('__gopclntab') || names.has('__go_buildinfo')) language = 'Go';
  else if ([...names].some((n) => n.startsWith('__swift5_'))) language = 'Swift';
  else if (names.has('__objc_classlist') || names.has('__objc_methname')) language = 'Objective-C';

  const packer = indexOfBytes(head.subarray(0, Math.min(head.length, 4096)), 'UPX!') >= 0 ? 'UPX' : undefined;

  return {
    bits,
    cpu: machoCpuName(cputype),
    fileType: FILE_TYPES[filetype] ?? `file type ${filetype}`,
    sections,
    language,
    encrypted,
    packer,
    dataEnd: Math.min(dataEnd, src.size),
  };
}

/** Parse a universal (fat) header. `nfat` was already read and checked by the caller. */
export function parseFat(head: Uint8Array, fileSize: number): FatArch[] | undefined {
  const magic = u32be(head, 0);
  const is64 = magic === 0xcafebabf;
  const n = u32be(head, 4);
  const entrySize = is64 ? 32 : 20;
  const archs: FatArch[] = [];
  for (let i = 0; i < n; i++) {
    const o = 8 + i * entrySize;
    if (!has(head, o, entrySize)) return undefined;
    const cpu = u32be(head, o);
    const offset = is64 ? u64be(head, o + 8) : u32be(head, o + 8);
    const size = is64 ? u64be(head, o + 16) : u32be(head, o + 12);
    if (offset === 0 || offset + size > fileSize) return undefined;
    archs.push({ cpu: machoCpuName(cpu), offset, size });
  }
  return archs;
}
