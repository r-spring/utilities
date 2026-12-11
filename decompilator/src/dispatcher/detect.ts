import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import type { DetectionContext, FormatMatch } from './types.js';

const HEAD_BYTES = 64 * 1024;

/**
 * Detect a file format by reading its magic header and (as a fallback) extension.
 *
 * The set of formats is intentionally broad; specific handlers self-register for
 * the FormatIds they handle. See handlers/* for the consumer side.
 */
export async function detect(uri: vscode.Uri): Promise<FormatMatch[]> {
  const stat = await fs.stat(uri.fsPath);
  const fd = await fs.open(uri.fsPath, 'r');
  let head: Uint8Array;
  try {
    const buf = new Uint8Array(Math.min(stat.size, HEAD_BYTES));
    await fd.read(buf, 0, buf.length, 0);
    head = buf;
  } finally {
    await fd.close();
  }

  const ctx: DetectionContext = {
    uri,
    head,
    size: stat.size,
    extension: path.extname(uri.fsPath).toLowerCase(),
    filename: path.basename(uri.fsPath).toLowerCase(),
  };

  const matches: FormatMatch[] = [];
  for (const probe of probes) {
    const m = probe(ctx);
    if (m) matches.push(m);
  }
  // sort descending by confidence
  matches.sort((a, b) => b.confidence - a.confidence);
  return matches;
}

type Probe = (ctx: DetectionContext) => FormatMatch | undefined;

const probes: Probe[] = [
  // ----- archives that wrap something else (CRX, VSIX, etc.) come BEFORE plain ZIP -----
  ({ head }) => match(head, [0x43, 0x72, 0x32, 0x34], 'crx', 1.0), // "Cr24" Chrome extension
  ({ head, extension }) =>
    isZip(head) && extension === '.vsix'
      ? { id: 'vsix', confidence: 0.95 }
      : undefined,
  ({ head, extension }) =>
    isZip(head) && extension === '.xpi'
      ? { id: 'xpi', confidence: 0.95 }
      : undefined,
  ({ head, extension }) =>
    isZip(head) && (extension === '.nex' || extension === '.crx')
      ? { id: 'crx', confidence: 0.6 }
      : undefined,
  ({ head, extension }) =>
    isZip(head) && (extension === '.apk' || extension === '.aab')
      ? { id: extension === '.aab' ? 'android-aab' : 'android-apk', confidence: 0.9 }
      : undefined,
  ({ head, extension }) =>
    isZip(head) && extension === '.jar'
      ? { id: 'java-jar', confidence: 0.9 }
      : undefined,
  ({ head, extension }) =>
    isZip(head) && (extension === '.msix' || extension === '.appx' || extension === '.appxbundle')
      ? { id: 'msix', confidence: 0.95 }
      : undefined,
  ({ head }) =>
    isZip(head) ? { id: 'zip', confidence: 0.6 } : undefined,

  // ----- native binaries -----
  ({ head }) => (head[0] === 0x4d && head[1] === 0x5a ? probePE(head) : undefined),
  ({ head }) => match(head, [0x7f, 0x45, 0x4c, 0x46], 'elf', 1.0),
  ({ head }) =>
    match(head, [0xfe, 0xed, 0xfa, 0xce], 'macho', 1.0) ||
    match(head, [0xfe, 0xed, 0xfa, 0xcf], 'macho', 1.0) ||
    match(head, [0xce, 0xfa, 0xed, 0xfe], 'macho', 1.0) ||
    match(head, [0xcf, 0xfa, 0xed, 0xfe], 'macho', 1.0) ||
    match(head, [0xca, 0xfe, 0xba, 0xbe], 'macho-universal', 1.0),

  // ----- jvm class files -----
  ({ head }) => match(head, [0xca, 0xfe, 0xba, 0xbe], 'java-class', 1.0, { skipIfMachOUniversal: true }),

  // ----- wasm -----
  ({ head }) =>
    match(head, [0x00, 0x61, 0x73, 0x6d], 'wasm', 1.0),

  // ----- dex -----
  ({ head }) =>
    (head[0] === 0x64 && head[1] === 0x65 && head[2] === 0x78 && head[3] === 0x0a)
      ? { id: 'dex', confidence: 1.0 }
      : undefined,

  // ----- python bytecode (magic numbers vary per version; the extension is the most reliable signal) -----
  ({ extension, head }) =>
    extension === '.pyc' || extension === '.pyo'
      ? { id: 'pyc', confidence: 0.95, details: { magic: head.slice(0, 4) } }
      : undefined,

  // ----- lua bytecode -----
  ({ head }) =>
    (head[0] === 0x1b && head[1] === 0x4c && head[2] === 0x75 && head[3] === 0x61)
      ? { id: 'lua-bytecode', confidence: 1.0 }
      : undefined,

  // ----- installers -----
  ({ head, extension }) =>
    extension === '.msi' || isMSI(head)
      ? { id: 'msi', confidence: 0.95 }
      : undefined,
  ({ head, extension }) =>
    extension === '.exe' && isNSIS(head)
      ? { id: 'nsis-installer', confidence: 0.95 }
      : undefined,
  ({ head, extension }) =>
    extension === '.exe' && isInno(head)
      ? { id: 'inno-installer', confidence: 0.95 }
      : undefined,

  // ----- disc / cab / firmware -----
  ({ head, extension }) =>
    extension === '.cab' || match(head, [0x4d, 0x53, 0x43, 0x46], 'cab', 1.0)
      ? { id: 'cab', confidence: 0.95 }
      : undefined,
  ({ extension }) =>
    extension === '.iso' || extension === '.img'
      ? { id: 'disc-image', confidence: 0.8 }
      : undefined,
  ({ head }) =>
    match(head, [0x68, 0x73, 0x71, 0x73], 'squashfs', 1.0) ||
    match(head, [0x73, 0x71, 0x73, 0x68], 'squashfs', 1.0),

  // ----- docker image tarballs (just tar; rely on extension hint) -----
  ({ extension }) =>
    extension === '.tar' ? { id: 'tar', confidence: 0.5 } : undefined,

  // ----- final fallback: extension-based guesses -----
  ({ extension }) =>
    extension === '.evm' ? { id: 'evm-bytecode', confidence: 0.7 } : undefined,
];

function match(
  head: Uint8Array,
  magic: number[],
  id: string,
  confidence: number,
  opts?: { skipIfMachOUniversal?: boolean },
): FormatMatch | undefined {
  if (opts?.skipIfMachOUniversal) {
    // CAFEBABE is shared between Java class and Mach-O universal binaries.
    // Mach-O universal headers have a small fat_header (8 bytes after magic) whose
    // nfat_arch is 1-30 and follows the magic; Java class has minor/major next.
    // Heuristic: in a Mach-O universal the high 16 bits of bytes 4..7 are zero.
    if (head.length >= 8 && head[4] === 0 && head[5] === 0 && (head[6] ?? 0) < 0x10) {
      return undefined;
    }
  }
  if (head.length < magic.length) return undefined;
  for (let i = 0; i < magic.length; i++) if (head[i] !== magic[i]) return undefined;
  return { id, confidence };
}

function isZip(head: Uint8Array): boolean {
  // PK\x03\x04, PK\x05\x06 (empty), PK\x07\x08 (spanned)
  if (head.length < 4 || head[0] !== 0x50 || head[1] !== 0x4b) return false;
  const c = head[2];
  const d = head[3];
  return (c === 0x03 && d === 0x04) || (c === 0x05 && d === 0x06) || (c === 0x07 && d === 0x08);
}

function probePE(head: Uint8Array): FormatMatch | undefined {
  // PE: 'MZ' + e_lfanew offset @ 0x3C points to a 'PE\0\0' header.
  if (head.length < 0x40) return undefined;
  const peOff =
    (head[0x3c] ?? 0) |
    ((head[0x3d] ?? 0) << 8) |
    ((head[0x3e] ?? 0) << 16) |
    ((head[0x3f] ?? 0) << 24);
  if (peOff + 4 > head.length) return { id: 'mz', confidence: 0.6 };
  if (
    head[peOff] === 0x50 &&
    head[peOff + 1] === 0x45 &&
    head[peOff + 2] === 0x00 &&
    head[peOff + 3] === 0x00
  ) {
    // Check optional header magic at peOff + 24 for PE32 (0x10b) vs PE32+ (0x20b).
    const optMagicLo = head[peOff + 24];
    const optMagicHi = head[peOff + 25];
    const arch = optMagicLo === 0x0b && optMagicHi === 0x02 ? 'pe64' : 'pe32';
    // .NET assemblies have a CLR Runtime Header — checking definitively requires
    // parsing the data directories. We mark the candidate format here; the .NET
    // handler can re-check and gracefully decline if it's a native PE.
    return { id: 'pe', confidence: 0.95, details: { arch } };
  }
  return { id: 'mz', confidence: 0.6 };
}

function isMSI(head: Uint8Array): boolean {
  // MSI is an OLE Compound Document: D0 CF 11 E0 A1 B1 1A E1
  const magic = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  if (head.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (head[i] !== magic[i]) return false;
  return true;
}

function isNSIS(head: Uint8Array): boolean {
  // NSIS scripts contain "Nullsoft.NSIS" in the first ~32 KiB.
  const needle = new TextEncoder().encode('Nullsoft.NSIS');
  return indexOfBytes(head, needle) !== -1;
}

function isInno(head: Uint8Array): boolean {
  // Inno Setup contains 'Inno Setup Setup Data' (post-installer) or 'zlb' marker.
  const needle = new TextEncoder().encode('Inno Setup');
  return indexOfBytes(head, needle) !== -1;
}

function indexOfBytes(haystack: Uint8Array, needle: Uint8Array): number {
  if (needle.length === 0) return 0;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}
