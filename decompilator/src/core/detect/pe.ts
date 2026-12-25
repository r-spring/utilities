import type { ByteSource } from './source.js';
import { beforeNul, has, indexOfBytes, latin1, matchAt, u16le, u32le } from '../util/bytes.js';

export interface PeSection {
  name: string;
  virtualAddress: number;
  virtualSize: number;
  rawOffset: number;
  rawSize: number;
}

export interface ClrInfo {
  /** CLR header version, e.g. "2.5". */
  headerVersion: string;
  flags: number;
  ilOnly: boolean;
  requires32Bit: boolean;
  prefers32Bit: boolean;
  /** Metadata version string, e.g. "v4.0.30319". */
  runtimeVersion?: string | undefined;
  /** Precompiled native code (ReadyToRun) next to the IL. */
  readyToRun: boolean;
  /** File offset and size of the metadata (the "BSJB" root). */
  metadataOffset?: number | undefined;
  metadataSize?: number | undefined;
}

export interface PeInfo {
  peOffset: number;
  machine: string;
  machineCode: number;
  bits: 32 | 64;
  isDll: boolean;
  subsystem: string;
  timestamp: number;
  sections: PeSection[];
  clr?: ClrInfo | undefined;
  /** First byte after the last section's raw data. */
  imageEnd: number;
  /** Data appended after the image (installers, self-extractors), excluding a trailing signature. */
  overlayOffset: number;
  overlaySize: number;
  certificate?: { offset: number; size: number } | undefined;
  /** Packer or protector named by section names, e.g. "UPX", "VMProtect". */
  packer?: string | undefined;
  /** "Go" when the Go build ID is present. */
  language?: string | undefined;
}

const MACHINES: Record<number, string> = {
  0x014c: 'x86',
  0x8664: 'x64',
  0x01c0: 'ARM',
  0x01c4: 'ARM (Thumb-2)',
  0xaa64: 'ARM64',
  0xa641: 'ARM64EC',
  0x0200: 'IA-64',
  0x5032: 'RISC-V 32',
  0x5064: 'RISC-V 64',
  0x6264: 'LoongArch 64',
  0x0ebc: 'EFI byte code',
};

const SUBSYSTEMS: Record<number, string> = {
  1: 'native',
  2: 'GUI',
  3: 'console',
  5: 'OS/2 console',
  7: 'POSIX console',
  9: 'Windows CE',
  10: 'EFI application',
  11: 'EFI boot driver',
  12: 'EFI runtime driver',
  13: 'EFI ROM',
  14: 'Xbox',
  16: 'boot application',
};

/** Section-name markers of packers and protectors. Checked case-sensitively. */
const PACKER_SECTIONS: { test: (name: string) => boolean; packer: string }[] = [
  { test: (n) => /^\.?UPX\d$/.test(n) || n === 'UPX!', packer: 'UPX' },
  { test: (n) => n === '.vmp0' || n === '.vmp1' || n === '.vmp2', packer: 'VMProtect' },
  { test: (n) => n === '.themida' || n === 'Themida' || n === '.winlice', packer: 'Themida' },
  { test: (n) => n === '.aspack' || n === '.adata', packer: 'ASPack' },
  { test: (n) => n === 'MPRESS1' || n === 'MPRESS2', packer: 'MPRESS' },
  { test: (n) => n === '.enigma1' || n === '.enigma2', packer: 'Enigma Protector' },
  { test: (n) => n === 'PEC2' || n === 'PEC2TO' || n === 'PEC2MO', packer: 'PECompact' },
  { test: (n) => n === '.petite', packer: 'Petite' },
  { test: (n) => n === '.nsp0' || n === '.nsp1', packer: 'NsPack' },
];

export function peMachineName(code: number): string {
  return MACHINES[code] ?? `machine 0x${code.toString(16)}`;
}

/**
 * Parse a PE file. Returns undefined when the bytes are not a valid PE
 * (MZ without a PE header is reported separately by the caller).
 */
export async function parsePe(src: ByteSource, head: Uint8Array): Promise<PeInfo | undefined> {
  if (!matchAt(head, 0, 'MZ') || !has(head, 0x3c, 4)) return undefined;
  const peOffset = u32le(head, 0x3c);
  if (peOffset < 0x40 || peOffset > src.size - 24 || peOffset > 0x10000000) return undefined;

  // COFF header + optional header + up to 96 sections fit in this read.
  const hdr = await src.read(peOffset, 24 + 240 + 96 * 40);
  if (!matchAt(hdr, 0, [0x50, 0x45, 0, 0])) return undefined;
  const machineCode = u16le(hdr, 4);
  const numSections = Math.min(u16le(hdr, 6), 96);
  const timestamp = u32le(hdr, 8);
  const optSize = u16le(hdr, 20);
  const characteristics = u16le(hdr, 22);
  const opt = 24;
  const magic = u16le(hdr, opt);
  if (magic !== 0x10b && magic !== 0x20b) return undefined;
  const bits: 32 | 64 = magic === 0x20b ? 64 : 32;
  const subsystemCode = u16le(hdr, opt + 68);
  const numDirsOff = bits === 64 ? opt + 108 : opt + 92;
  const dirsOff = bits === 64 ? opt + 112 : opt + 96;
  const numDirs = Math.min(u32le(hdr, numDirsOff), 16);
  const dir = (i: number): { rva: number; size: number } =>
    i < numDirs ? { rva: u32le(hdr, dirsOff + i * 8), size: u32le(hdr, dirsOff + i * 8 + 4) } : { rva: 0, size: 0 };

  const sections: PeSection[] = [];
  const secTable = opt + optSize;
  for (let i = 0; i < numSections; i++) {
    const s = secTable + i * 40;
    if (!has(hdr, s, 40)) break;
    sections.push({
      name: beforeNul(latin1(hdr, s, s + 8)),
      virtualSize: u32le(hdr, s + 8),
      virtualAddress: u32le(hdr, s + 12),
      rawSize: u32le(hdr, s + 16),
      rawOffset: u32le(hdr, s + 20),
    });
  }

  let imageEnd = secTable + sections.length * 40 + peOffset;
  for (const s of sections) {
    if (s.rawSize > 0 && s.rawOffset > 0) imageEnd = Math.max(imageEnd, s.rawOffset + s.rawSize);
  }
  imageEnd = Math.min(imageEnd, src.size);

  // The security directory holds a file offset (not an RVA); the signature sits after the image.
  const sec = dir(4);
  let certificate: { offset: number; size: number } | undefined;
  if (sec.rva > 0 && sec.size > 0 && sec.rva + sec.size <= src.size) {
    certificate = { offset: sec.rva, size: sec.size };
  }
  let overlayEnd = src.size;
  if (certificate && certificate.offset >= imageEnd && certificate.offset + certificate.size >= src.size - 8) {
    overlayEnd = certificate.offset;
  }
  const overlaySize = Math.max(0, overlayEnd - imageEnd);

  const rvaToOffset = (rva: number): number | undefined => {
    for (const s of sections) {
      const span = Math.max(s.virtualSize, s.rawSize);
      if (rva >= s.virtualAddress && rva < s.virtualAddress + span) {
        const off = s.rawOffset + (rva - s.virtualAddress);
        return off < src.size ? off : undefined;
      }
    }
    return rva < src.size && rva < 0x1000 ? rva : undefined;
  };

  let clr: ClrInfo | undefined;
  const clrDir = dir(14);
  if (clrDir.rva !== 0 && clrDir.size >= 0x48) {
    const off = rvaToOffset(clrDir.rva);
    if (off !== undefined) {
      const c = await src.read(off, 0x48);
      if (has(c, 0, 0x18)) {
        const flags = u32le(c, 16);
        clr = {
          headerVersion: `${u16le(c, 4)}.${u16le(c, 6)}`,
          flags,
          ilOnly: (flags & 0x1) !== 0,
          requires32Bit: (flags & 0x2) !== 0,
          prefers32Bit: (flags & 0x20000) !== 0,
          readyToRun: false,
        };
        // ManagedNativeHeader (CLR header +0x40) points at a READYTORUN_HEADER starting with "RTR".
        const nativeRva = u32le(c, 0x40);
        const nativeOff = nativeRva !== 0 && u32le(c, 0x44) >= 4 ? rvaToOffset(nativeRva) : undefined;
        if (nativeOff !== undefined) clr.readyToRun = matchAt(await src.read(nativeOff, 4), 0, [0x52, 0x54, 0x52, 0x00]);
        const mdOff = rvaToOffset(u32le(c, 8));
        if (mdOff !== undefined) {
          const md = await src.read(mdOff, 16 + 256);
          if (matchAt(md, 0, 'BSJB')) {
            clr.metadataOffset = mdOff;
            clr.metadataSize = u32le(c, 12);
            const len = Math.min(u32le(md, 12), 255);
            clr.runtimeVersion = beforeNul(latin1(md, 16, 16 + len));
          }
        }
      }
    }
  }

  let packer: string | undefined;
  for (const s of sections) {
    const hit = PACKER_SECTIONS.find((p) => p.test(s.name));
    if (hit) {
      packer = hit.packer;
      break;
    }
  }

  // Go's linker puts "\xff Go build ID: " at the start of .text, inside the first 64 KiB.
  const language = indexOfBytes(head, 'Go build ID: "') >= 0 ? 'Go' : undefined;

  return {
    peOffset,
    machine: peMachineName(machineCode),
    machineCode,
    bits,
    isDll: (characteristics & 0x2000) !== 0,
    subsystem: SUBSYSTEMS[subsystemCode] ?? `subsystem ${subsystemCode}`,
    timestamp,
    sections,
    clr,
    imageEnd,
    overlayOffset: imageEnd,
    overlaySize,
    certificate,
    packer,
    language,
  };
}

/** "x64", "AnyCPU", "x86" for a .NET assembly, from the CLR flags and the PE machine. */
export function dotnetPlatform(pe: PeInfo): string {
  if (!pe.clr) return pe.machine;
  if (pe.clr.readyToRun) return pe.machine;
  if (!pe.clr.ilOnly) return `mixed-mode, ${pe.machine}`;
  if (pe.bits === 64) return pe.machine;
  if (pe.clr.requires32Bit) return 'x86';
  return pe.clr.prefers32Bit ? 'AnyCPU (32-bit preferred)' : 'AnyCPU';
}
