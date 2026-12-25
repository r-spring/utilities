import type { ByteSource } from './source.js';
import { BE, LE, type EndianReader, cString, indexOfBytes, latin1, matchAt } from '../util/bytes.js';

export interface ElfSection {
  name: string;
  type: number;
  offset: number;
  size: number;
}

export interface ElfInfo {
  bits: 32 | 64;
  littleEndian: boolean;
  type: string;
  machine: string;
  osAbi: string;
  interpreter?: string | undefined;
  sections: ElfSection[];
  /** "Go" or "Rust" when cheaply recognisable. */
  language?: string | undefined;
  /** Compiler named in `.comment`, e.g. "GCC 13.2.0". */
  compiler?: string | undefined;
  packer?: string | undefined;
  /** First byte after everything the headers describe. */
  dataEnd: number;
}

const MACHINES: Record<number, string> = {
  0x02: 'SPARC',
  0x03: 'x86',
  0x08: 'MIPS',
  0x14: 'PowerPC',
  0x15: 'PowerPC 64',
  0x16: 's390',
  0x28: 'ARM',
  0x2a: 'SuperH',
  0x2b: 'SPARC V9',
  0x32: 'IA-64',
  0x3e: 'x86-64',
  0x53: 'AVR',
  0x5e: 'Xtensa',
  0xb7: 'AArch64',
  0xf3: 'RISC-V',
  0xf7: 'BPF',
  0x102: 'LoongArch',
};

const OS_ABI: Record<number, string> = {
  0: 'System V',
  1: 'HP-UX',
  2: 'NetBSD',
  3: 'Linux',
  6: 'Solaris',
  9: 'FreeBSD',
  12: 'OpenBSD',
  97: 'ARM EABI',
  255: 'standalone',
};

const SHT_NOBITS = 8;
const PT_INTERP = 3;

export async function parseElf(src: ByteSource, head: Uint8Array): Promise<ElfInfo | undefined> {
  if (!matchAt(head, 0, [0x7f, 0x45, 0x4c, 0x46]) || head.length < 52) return undefined;
  const cls = head[4];
  const data = head[5];
  if ((cls !== 1 && cls !== 2) || (data !== 1 && data !== 2)) return undefined;
  const bits: 32 | 64 = cls === 2 ? 64 : 32;
  const r: EndianReader = data === 1 ? LE : BE;
  if (bits === 64 && head.length < 64) return undefined;

  const eType = r.u16(head, 16);
  const eMachine = r.u16(head, 18);
  const phoff = bits === 64 ? r.u64(head, 32) : r.u32(head, 28);
  const shoff = bits === 64 ? r.u64(head, 40) : r.u32(head, 32);
  const phentsize = r.u16(head, bits === 64 ? 54 : 42);
  const phnum = Math.min(r.u16(head, bits === 64 ? 56 : 44), 4096);
  const shentsize = r.u16(head, bits === 64 ? 58 : 46);
  const shnum = Math.min(r.u16(head, bits === 64 ? 60 : 48), 4096);
  const shstrndx = r.u16(head, bits === 64 ? 62 : 50);

  let dataEnd = bits === 64 ? 64 : 52;
  let interpreter: string | undefined;

  // Program headers: file extent and interpreter.
  if (phoff > 0 && phnum > 0 && phentsize >= (bits === 64 ? 56 : 32)) {
    const ph = await src.read(phoff, phnum * phentsize);
    dataEnd = Math.max(dataEnd, phoff + ph.length);
    for (let i = 0; i < phnum; i++) {
      const o = i * phentsize;
      if (o + phentsize > ph.length) break;
      const pType = r.u32(ph, o);
      const pOffset = bits === 64 ? r.u64(ph, o + 8) : r.u32(ph, o + 4);
      const pFilesz = bits === 64 ? r.u64(ph, o + 32) : r.u32(ph, o + 16);
      if (pOffset + pFilesz <= src.size) dataEnd = Math.max(dataEnd, pOffset + pFilesz);
      if (pType === PT_INTERP && pFilesz > 0 && pFilesz < 512) {
        interpreter = cString(await src.read(pOffset, pFilesz), 0, pFilesz);
      }
    }
  }

  // Section headers and their names.
  const sections: ElfSection[] = [];
  if (shoff > 0 && shnum > 0 && shentsize >= (bits === 64 ? 64 : 40)) {
    const sh = await src.read(shoff, shnum * shentsize);
    dataEnd = Math.max(dataEnd, shoff + sh.length);
    const raw: { nameOff: number; type: number; offset: number; size: number }[] = [];
    for (let i = 0; i < shnum; i++) {
      const o = i * shentsize;
      if (o + shentsize > sh.length) break;
      raw.push({
        nameOff: r.u32(sh, o),
        type: r.u32(sh, o + 4),
        offset: bits === 64 ? r.u64(sh, o + 24) : r.u32(sh, o + 16),
        size: bits === 64 ? r.u64(sh, o + 32) : r.u32(sh, o + 20),
      });
    }
    const strtab = raw[shstrndx];
    let strtabBytes: Uint8Array = new Uint8Array(0);
    if (strtab && strtab.size > 0 && strtab.size < 4 * 1024 * 1024) {
      strtabBytes = await src.read(strtab.offset, strtab.size);
    }
    for (const s of raw) {
      sections.push({ name: cString(strtabBytes, s.nameOff, 256), type: s.type, offset: s.offset, size: s.size });
      if (s.type !== SHT_NOBITS && s.offset + s.size <= src.size) {
        dataEnd = Math.max(dataEnd, s.offset + s.size);
      }
    }
  }

  const names = new Set(sections.map((s) => s.name));
  let language: string | undefined;
  if (names.has('.gopclntab') || names.has('.go.buildinfo') || names.has('.note.go.buildid')) {
    language = 'Go';
  }

  let compiler: string | undefined;
  const comment = sections.find((s) => s.name === '.comment');
  if (comment && comment.size > 0) {
    const text = latin1(await src.read(comment.offset, Math.min(comment.size, 8192)));
    const parts = text.split('\u0000').filter((p) => p.trim().length > 0);
    const rustc = parts.find((p) => p.includes('rustc version'));
    if (rustc) {
      language ??= 'Rust';
      compiler = rustc.trim();
    } else {
      compiler = parts[parts.length - 1]?.trim();
    }
  }
  if (!language && names.has('.rustc')) language = 'Rust';

  // UPX writes "UPX!" right after the program headers.
  const packer = indexOfBytes(head.subarray(0, Math.min(head.length, 1024)), 'UPX!') >= 0 ? 'UPX' : undefined;

  return {
    bits,
    littleEndian: data === 1,
    type: elfType(eType, interpreter),
    machine: MACHINES[eMachine] ?? `machine 0x${eMachine.toString(16)}`,
    osAbi: OS_ABI[head[7] ?? 0] ?? `OS ABI ${head[7] ?? 0}`,
    interpreter,
    sections,
    language,
    compiler,
    packer,
    dataEnd: Math.min(dataEnd, src.size),
  };
}

function elfType(t: number, interpreter: string | undefined): string {
  switch (t) {
    case 1:
      return 'relocatable object';
    case 2:
      return 'executable';
    case 3:
      return interpreter ? 'position-independent executable' : 'shared library';
    case 4:
      return 'core dump';
    default:
      return `type ${t}`;
  }
}
