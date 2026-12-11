import * as path from 'node:path';
import type { DetailValue, DetectionReport, FormatMatch } from '../types.js';
import { type ByteSource, bufferSource, openFileSource } from './source.js';
import {
  beforeNul,
  cString,
  formatBytes,
  has,
  indexOfBytes,
  lastIndexOfBytes,
  latin1,
  matchAt,
  u16be,
  u16le,
  u32be,
  u32le,
} from '../util/bytes.js';
import { dotnetPlatform, parsePe, type PeInfo } from './pe.js';
import { parseElf } from './elf.js';
import { machoMagic, parseFat, parseMachO } from './macho.js';
import { addNativeTraits } from './native.js';
import { OLE_MAGIC, parseOle } from './ole.js';
import { readZipDirectory, type ZipDirectory } from '../archive/zipReader.js';
import { classifyZip } from './zipFamily.js';
import { pythonVersionFromMagic } from './pyc.js';
import { probePython } from './python.js';
import { JS_EXTENSIONS, classifyJavaScript } from './javascript.js';
import { readDotnetHost } from './dotnetBundle.js';
import { detectJsExtra } from './jsExtra.js';
import { probeMobileApp, probeMobileFile } from './mobile.js';
import { findElectronApp } from './electron.js';

export { ZIP_FAMILY } from './zipFamily.js';
export { JS_FORMATS } from './javascript.js';

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 64 * 1024;

/** Detect the format of a file on disk. */
export async function detectFile(filePath: string): Promise<DetectionReport> {
  const src = await openFileSource(filePath);
  let report: DetectionReport;
  try {
    report = await detectSource(src, path.basename(filePath), filePath);
  } finally {
    await src.close();
  }
  return probeElectronApp(filePath, report);
}

/** A program next to its Electron app code (resources/app.asar) is that app. */
async function probeElectronApp(filePath: string, report: DetectionReport): Promise<DetectionReport> {
  const host = report.matches.find((m) => ['pe', 'elf', 'macho', 'macho-universal'].includes(m.id));
  if (!host || report.matches.some((m) => m.id === 'dotnet-assembly' || m.id === 'dotnet-bundle')) return report;
  if (host.id === 'pe' && /\.dll$/i.test(filePath)) return report;
  const app = await findElectronApp(filePath);
  if (!app) return report;
  const match: FormatMatch = {
    id: 'electron-app',
    label: `Electron app (its code is in ${app.rel.replace(/^\.\.\//, '')})`,
    confidence: 0.97,
    evidence: `a program with ${app.rel} next to it`,
    details: { app: app.rel, appKind: app.kind },
  };
  const matches = [match, ...report.matches.map((m) => (m.id === host.id && m.confidence > 0.9 ? { ...m, confidence: 0.9 } : m))].sort((a, b) => b.confidence - a.confidence);
  return { ...report, matches, notes: [...report.notes, 'Electron programs are the Chromium runtime; the app itself is JavaScript in its app.asar, which Decompilator opens instead.'] };
}

/** Detect the format of bytes in memory (used by tests and nested payloads). */
export function detectBytes(bytes: Uint8Array, name: string): Promise<DetectionReport> {
  return detectSource(bufferSource(bytes), name, name);
}

class Collector {
  readonly matches: FormatMatch[] = [];
  readonly notes: string[] = [];
  readonly warnings: string[] = [];
  add(id: string, label: string, confidence: number, evidence: string, details: Record<string, DetailValue> = {}): void {
    const existing = this.matches.findIndex((m) => m.id === id);
    const match: FormatMatch = { id, label, confidence, evidence, details };
    if (existing < 0) this.matches.push(match);
    else if ((this.matches[existing]?.confidence ?? 0) < confidence) this.matches[existing] = match;
  }
  /** Rank container matches (the native host) below a more specific payload found inside them. */
  demote(ids: readonly string[], max: number): void {
    this.matches.forEach((m, i) => {
      if (ids.includes(m.id) && m.confidence > max) this.matches[i] = { ...m, confidence: max };
    });
  }
  note(text: string): void {
    if (!this.notes.includes(text)) this.notes.push(text);
  }
  warn(text: string): void {
    if (!this.warnings.includes(text)) this.warnings.push(text);
  }
}

interface Ctx {
  src: ByteSource;
  head: Uint8Array;
  tail: Uint8Array;
  tailOffset: number;
  ext: string;
  name: string;
  out: Collector;
}

export async function detectSource(src: ByteSource, name: string, displayPath: string): Promise<DetectionReport> {
  const head = await src.read(0, HEAD_BYTES);
  const tailOffset = Math.max(0, src.size - TAIL_BYTES);
  const tail = tailOffset === 0 ? head : await src.read(tailOffset, TAIL_BYTES);
  const ext = path.extname(name).toLowerCase();
  const out = new Collector();
  const ctx: Ctx = { src, head, tail, tailOffset, ext, name, out };

  if (src.size === 0) {
    out.note('The file is empty.');
  } else {
    await probeCafebabe(ctx);
    await probePe(ctx);
    await probeElf(ctx);
    await probeMachO(ctx);
    await probeOle(ctx);
    probeMagic(ctx);
    await probeMobileFile(ctx.src, ctx.head, ctx.name, ctx.out);
    await probeZip(ctx);
    probeJavaScript(ctx);
    probeJavaScriptExtra(ctx);
    probePyInstallerTail(ctx);
    await probePython(ctx);
    // Debug information, symbols, RTTI and language runtime of native programs (detect/native.ts).
    await addNativeTraits(src, out);
  }

  const matches = out.matches.slice().sort((a, b) => b.confidence - a.confidence);
  return { path: displayPath, name, extension: ext, size: src.size, matches, warnings: out.warnings, notes: out.notes };
}

// ---------------------------------------------------------------------------
// CAFEBABE: Java class or Mach-O universal binary
// ---------------------------------------------------------------------------

async function probeCafebabe({ head, src, out }: Ctx): Promise<void> {
  const magic = u32be(head, 0);
  if ((magic !== 0xcafebabe && magic !== 0xcafebabf) || !has(head, 4, 4)) return;
  const n = u32be(head, 4);
  if (magic === 0xcafebabf || (n > 0 && n < 40)) {
    const archs = parseFat(head, src.size);
    if (archs && archs.length > 0) {
      const names = archs.map((a) => a.cpu);
      out.add('macho-universal', `macOS/iOS universal binary (${names.join(', ')})`, 1, `fat header with ${archs.length} architecture(s)`, {
        architectures: names,
      });
    }
    return;
  }
  const major = n & 0xffff;
  const minor = n >>> 16;
  if (magic === 0xcafebabe && major >= 45 && major < 100) {
    const java = javaVersion(major);
    out.add('java-class', `Java class file (Java ${java})`, 1, `CAFEBABE magic, class-file version ${major}.${minor}`, {
      classVersion: `${major}.${minor}`,
      javaVersion: java,
      preview: minor === 0xffff,
    });
  }
}

function javaVersion(major: number): string {
  if (major <= 48) return `1.${major - 44}`;
  return String(major - 44);
}

// ---------------------------------------------------------------------------
// PE / .NET / installers in the overlay
// ---------------------------------------------------------------------------

async function probePe(ctx: Ctx): Promise<void> {
  const { head, src, out } = ctx;
  if (!matchAt(head, 0, 'MZ')) return;
  const pe = await parsePe(src, head);
  if (!pe) {
    if (has(head, 0, 0x40)) out.add('mz', 'MS-DOS executable', 0.6, 'MZ header without a PE header');
    return;
  }
  const kind = pe.isDll ? 'DLL' : pe.subsystem === 'native' ? 'driver' : pe.subsystem.startsWith('EFI') ? 'EFI image' : 'executable';
  const details: Record<string, DetailValue> = {
    architecture: pe.machine,
    bits: pe.bits,
    subsystem: pe.subsystem,
    sections: pe.sections.map((s) => s.name),
  };
  if (pe.packer) details['packer'] = pe.packer;
  if (pe.language) details['language'] = pe.language;
  if (pe.overlaySize > 0) {
    details['overlayOffset'] = pe.overlayOffset;
    details['overlaySize'] = pe.overlaySize;
  }
  if (pe.certificate) details['signed'] = true;

  const extra = [pe.packer ? `packed with ${pe.packer}` : '', pe.language ? `built with ${pe.language}` : ''].filter(Boolean);
  const label = `Windows ${kind} (${pe.machine}${pe.isDll ? '' : `, ${pe.subsystem}`})${extra.length ? `, ${extra.join(', ')}` : ''}`;
  out.add('pe', label, 0.9, `MZ and PE headers parsed: ${pe.bits}-bit, ${pe.sections.length} sections`, details);

  if (pe.clr) {
    const platform = dotnetPlatform(pe);
    const r2r = pe.clr.readyToRun ? ', ReadyToRun' : '';
    out.add('dotnet-assembly', `.NET assembly (${platform}, ${pe.isDll ? 'DLL' : 'EXE'}${r2r})`, 0.98, 'PE has a CLR runtime header (data directory 14)', {
      platform,
      clrHeader: pe.clr.headerVersion,
      runtime: pe.clr.runtimeVersion ?? 'unknown',
      ilOnly: pe.clr.ilOnly,
      readyToRun: pe.clr.readyToRun,
    });
    if (pe.clr.readyToRun) {
      out.note('ReadyToRun: the assembly also carries precompiled native code. The IL is still complete, so the C# comes back in full; the native code is ignored.');
    }
    if (!pe.clr.ilOnly) {
      out.warn('Mixed-mode assembly (C++/CLI): the managed part decompiles to C#, the native C++ part does not. Use "Decompile With…" and Ghidra for the native code.');
    }
  } else if (pe.overlaySize > 0 || src.size < 2 * 1024 * 1024) {
    await probeDotnetHost(ctx, pe.overlaySize > 0 ? pe.imageEnd : src.size);
  }

  if (pe.packer === 'UPX') {
    out.add('upx-packed', `Program packed with UPX (Windows ${kind})`, 0.97, 'UPX section names', { host: 'pe' });
    out.warn('Packed with UPX: Decompilator unpacks it with UPX ("upx -d") first, then decompiles the real program.');
  } else if (pe.packer === 'VMProtect' || pe.packer === 'Themida' || pe.packer === 'Enigma Protector') {
    out.warn(`Protected with ${pe.packer}: the original code is virtualised or encrypted and cannot be recovered by decompiling.`);
  } else if (pe.packer) {
    out.warn(`Packed with ${pe.packer}: a decompiler sees mostly the unpacker until the file is unpacked.`);
  }
  if (!pe.clr) {
    await probeCompiledPython(ctx, pe.sections.filter((s) => s.name === '.rdata' || s.name === '.data').map((s) => ({ offset: s.rawOffset, size: s.rawSize })));
  }
  if (pe.sections.some((s) => s.name === '.wixburn')) {
    out.add('wix-burn', 'WiX Burn bundle (installer)', 0.97, 'PE has a .wixburn section', { overlayOffset: pe.overlayOffset });
  }
  if (pe.overlaySize > 0) {
    out.note(`${formatBytes(pe.overlaySize)} of data is appended after the program image (offset ${pe.overlayOffset}).`);
    await scanPeOverlay(ctx, pe);
  } else {
    await scanResourcesForInstallers(ctx, pe, undefined);
  }
}

async function scanPeOverlay(ctx: Ctx, pe: PeInfo): Promise<void> {
  const { src, out } = ctx;
  const overlay = await src.read(pe.overlayOffset, Math.min(pe.overlaySize, 256 * 1024));
  const at = (i: number): number => pe.overlayOffset + i;

  const nsis = indexOfBytes(overlay, 'NullsoftInst');
  if (nsis >= 4 && matchAt(overlay, nsis - 4, [0xef, 0xbe, 0xad, 0xde])) {
    out.add('nsis-installer', 'NSIS installer', 0.99, `NSIS header signature at offset ${at(nsis - 8)}`, { dataOffset: at(nsis - 8) });
  }
  const inno = indexOfBytes(overlay, 'Inno Setup Setup Data (');
  if (inno >= 0) {
    const version = /\(([^)]{1,32})\)/.exec(latin1(overlay, inno, inno + 64))?.[1];
    out.add('inno-installer', `Inno Setup installer${version ? ` (${version})` : ''}`, 0.99, `"Inno Setup Setup Data" at offset ${at(inno)}`, {
      ...(version ? { version } : {}),
    });
  }
  const sevenZip = indexOfBytes(overlay, Uint8Array.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]));
  if (sevenZip >= 0) {
    out.add('7z', '7-Zip self-extracting archive', 0.95, `7z signature in the appended data at offset ${at(sevenZip)}`, {
      offset: at(sevenZip),
      appendedTo: 'pe',
    });
  }
  const rar = indexOfBytes(overlay, 'Rar!\u001a\u0007');
  if (rar >= 0) {
    out.add('rar', 'RAR self-extracting archive', 0.95, `RAR signature in the appended data at offset ${at(rar)}`, {
      offset: at(rar),
      appendedTo: 'pe',
    });
  }
  await scanResourcesForInstallers(ctx, pe, overlay);
}

/** Installer stubs name themselves in the resource section (manifest, version info). */
async function scanResourcesForInstallers(ctx: Ctx, pe: PeInfo, overlay: Uint8Array | undefined): Promise<void> {
  const { src, head, out } = ctx;
  const rsrc = pe.sections.find((s) => s.name === '.rsrc');
  const res = rsrc && rsrc.rawSize > 0 ? await src.read(rsrc.rawOffset, Math.min(rsrc.rawSize, 2 * 1024 * 1024)) : new Uint8Array(0);
  const inAny = (needle: string): boolean => indexOfBytes(res, needle) >= 0 || indexOfBytes(head, needle) >= 0;
  if (inAny('Nullsoft.NSIS') || inAny('Nullsoft Install System')) {
    out.add('nsis-installer', 'NSIS installer', overlay ? 0.97 : 0.8, 'the program manifest names Nullsoft.NSIS');
  }
  if (inAny('JR.Inno.Setup') || indexOfBytes(res, 'rDlPtS') >= 0) {
    out.add('inno-installer', 'Inno Setup installer', overlay ? 0.97 : 0.8, 'the resources name Inno Setup (JR.Inno.Setup / rDlPtS)');
  }
}

/**
 * Python compiled to native code: Nuitka programs and Cython extension modules. Only
 * the read-only data is searched (at most 2 MB), for the strings their runtimes carry.
 */
async function probeCompiledPython({ src, out }: Pick<Ctx, 'src' | 'out'>, regions: { offset: number; size: number }[]): Promise<void> {
  let budget = 2 * 1024 * 1024;
  let nuitka = false;
  let cython = false;
  let pyInit = false;
  for (const r of regions) {
    if (budget <= 0 || r.size <= 0 || r.offset <= 0 || r.offset >= src.size) continue;
    const len = Math.min(r.size, budget, src.size - r.offset);
    budget -= len;
    const bytes = await src.read(r.offset, len);
    if (!nuitka) nuitka = ['NUITKA_ONEFILE_PARENT', '__nuitka_binary_dir', 'Nuitka-compiled', 'nuitka_types_'].some((n) => indexOfBytes(bytes, n) >= 0);
    if (!cython) cython = indexOfBytes(bytes, '__pyx_') >= 0 && indexOfBytes(bytes, 'cython') >= 0;
    if (!pyInit) pyInit = indexOfBytes(bytes, 'PyInit_') >= 0 || indexOfBytes(bytes, 'Py_InitModule') >= 0;
  }
  if (nuitka) {
    out.add('nuitka', 'Python program compiled with Nuitka', 0.96, 'Nuitka runtime strings in the read-only data');
    out.demote(['pe', 'elf', 'macho'], 0.9);
    out.warn('Compiled with Nuitka: the Python was translated to C and compiled, so no Python bytecode or source is inside. Only native code comes back (Ghidra shows it as C).');
  } else if (cython) {
    out.add('cython-module', `Python extension module compiled with Cython${pyInit ? '' : ' (probably)'}`, pyInit ? 0.95 : 0.85, 'Cython runtime strings (__pyx_) in the read-only data');
    out.demote(['pe', 'elf', 'macho'], 0.9);
    out.warn('Compiled with Cython: the Python was translated to C and compiled, so no Python source is inside. Only native code comes back (Ghidra shows it as C).');
  }
}

// ---------------------------------------------------------------------------
// ELF / Mach-O
// ---------------------------------------------------------------------------

async function probeElf({ head, src, out }: Ctx): Promise<void> {
  const elf = await parseElf(src, head);
  if (!elf) return;
  const extra = [elf.language ? `built with ${elf.language}` : '', elf.packer ? `packed with ${elf.packer}` : ''].filter(Boolean);
  const details: Record<string, DetailValue> = {
    architecture: elf.machine,
    bits: elf.bits,
    endianness: elf.littleEndian ? 'little' : 'big',
    type: elf.type,
    osAbi: elf.osAbi,
  };
  if (elf.language) details['language'] = elf.language;
  if (elf.compiler) details['compiler'] = elf.compiler;
  if (elf.interpreter) details['interpreter'] = elf.interpreter;
  if (elf.packer) details['packer'] = elf.packer;
  if (elf.dataEnd < src.size) {
    details['overlayOffset'] = elf.dataEnd;
    details['overlaySize'] = src.size - elf.dataEnd;
  }
  out.add(
    'elf',
    `ELF ${elf.bits}-bit ${elf.type} (${elf.machine}, ${elf.osAbi})${extra.length ? `, ${extra.join(', ')}` : ''}`,
    1,
    `ELF header parsed, ${elf.sections.length} sections`,
    details,
  );
  if (elf.packer === 'UPX') {
    out.add('upx-packed', `Program packed with UPX (ELF ${elf.type})`, 0.97, '"UPX!" marker in the program header', { host: 'elf' });
    out.demote(['elf'], 0.9);
    out.warn('Packed with UPX: Decompilator unpacks it with UPX ("upx -d") first, then decompiles the real program.');
  }
  await probeCompiledPython({ src, out }, elf.sections.filter((s) => s.name === '.rodata' || s.name === '.data.rel.ro' || s.name === '.data').map((s) => ({ offset: s.offset, size: s.size })));
  if (elf.dataEnd < src.size || src.size < 2 * 1024 * 1024) {
    await probeDotnetHost({ src, out }, elf.dataEnd < src.size ? elf.dataEnd : src.size);
  }
  const pydata = elf.sections.find((s) => s.name === 'pydata');
  if (pydata && pydata.size > 24) {
    const end = pydata.offset + pydata.size;
    const chunk = await src.read(Math.max(pydata.offset, end - 4096), Math.min(pydata.size, 4096));
    addPyInstaller(out, chunk, 'in the ELF "pydata" section');
  }
}

async function probeMachO({ head, src, out }: Ctx): Promise<void> {
  if (!machoMagic(head)) return;
  const m = await parseMachO(src, head);
  if (!m) return;
  const details: Record<string, DetailValue> = { architecture: m.cpu, bits: m.bits, type: m.fileType, encrypted: m.encrypted };
  if (m.language) details['language'] = m.language;
  if (m.packer) details['packer'] = m.packer;
  out.add(
    'macho',
    `Mach-O ${m.bits}-bit ${m.fileType} (${m.cpu})${m.language ? `, ${m.language}` : ''}`,
    1,
    'Mach-O header parsed',
    details,
  );
  if (m.encrypted) {
    out.warn('The code is encrypted (App Store FairPlay). It must be decrypted on a device before it can be decompiled.');
  }
  if (m.packer === 'UPX') {
    out.add('upx-packed', `Program packed with UPX (Mach-O ${m.fileType})`, 0.97, '"UPX!" marker in the header', { host: 'macho' });
    out.demote(['macho'], 0.9);
    out.warn('Packed with UPX: Decompilator unpacks it with UPX ("upx -d") first, then decompiles the real program.');
  }
  // A .NET host keeps its marker in its data segment, well inside the first 16 MB.
  await probeDotnetHost({ src, out }, 16 * 1024 * 1024);
}

/** .NET app hosts: a single-file bundle is a format of its own; a plain launcher gets a note. */
async function probeDotnetHost({ src, out }: Pick<Ctx, 'src' | 'out'>, limit: number): Promise<void> {
  const host = await readDotnetHost(src, Math.min(limit, 64 * 1024 * 1024));
  if (!host) return;
  if (!host.bundle) {
    out.note('This is a .NET application host (a launcher). The program itself is the .dll with the same name next to it; decompile that file.');
    return;
  }
  const entries = host.entries ?? [];
  const assemblies = entries.filter((e) => e.type === 'assembly').length;
  const traits = [host.selfContained ? 'self-contained' : 'needs the .NET runtime', host.compressed ? 'compressed' : ''].filter(Boolean);
  out.add(
    'dotnet-bundle',
    `.NET single-file app${host.appName ? ` "${host.appName}"` : ''} (${assemblies} assemblies, ${traits.join(', ')})`,
    0.99,
    `.NET bundle marker and manifest (bundle format ${host.version ?? '?'})`,
    {
      ...(host.appName ? { appName: host.appName } : {}),
      files: entries.length,
      assemblies,
      selfContained: host.selfContained === true,
      compressed: host.compressed === true,
      bundleVersion: host.version ?? 'unknown',
    },
  );
  // The app is .NET code: ILSpy, not a native decompiler, should get it first.
  out.demote(['pe', 'elf', 'macho', 'macho-universal'], 0.9);
  const native = entries.filter((e) => e.type === 'native').length;
  if (native > 0) {
    out.note(`The bundle holds ${native} native librar${native === 1 ? 'y' : 'ies'}; they are extracted but not decompiled to C#.`);
  }
}

// ---------------------------------------------------------------------------
// OLE compound files: MSI versus Office documents
// ---------------------------------------------------------------------------

async function probeOle({ head, src, out }: Ctx): Promise<void> {
  if (!matchAt(head, 0, OLE_MAGIC)) return;
  const ole = await parseOle(src, head);
  if (!ole) {
    out.add('ole-document', 'OLE compound file', 0.7, 'OLE signature, directory unreadable');
    return;
  }
  if (ole.msiKind) {
    const label =
      ole.msiKind === 'installer' ? 'Windows Installer package (MSI)' : ole.msiKind === 'patch' ? 'Windows Installer patch (MSP)' : 'Windows Installer transform (MST)';
    out.add('msi', label, 0.98, `OLE root storage CLSID ${ole.rootClsid}`, { kind: ole.msiKind, clsid: ole.rootClsid });
    return;
  }
  out.add('ole-document', ole.documentKind ? `${ole.documentKind} (OLE compound file)` : 'OLE compound file', 0.95, `OLE root CLSID ${ole.rootClsid}`, {
    clsid: ole.rootClsid,
    streams: ole.names.slice(0, 20),
    ...(ole.documentKind ? { kind: ole.documentKind } : {}),
  });
}

// ---------------------------------------------------------------------------
// ZIP family, including archives appended to programs
// ---------------------------------------------------------------------------

async function probeZip(ctx: Ctx): Promise<void> {
  const { src, out, ext, head } = ctx;
  // Cheap gate: a local header at the start, or an end record in the tail.
  const startsZip = matchAt(head, 0, 'PK\u0003\u0004') || matchAt(head, 0, 'PK\u0005\u0006');
  if (!startsZip && lastIndexOfBytes(ctx.tail, 'PK\u0005\u0006') < 0) return;
  let dir: ZipDirectory | undefined;
  try {
    dir = await readZipDirectory(src, { maxEntries: 2_000_000, maxDirectoryBytes: 128 * 1024 * 1024 });
  } catch (err) {
    if (startsZip) out.add('zip', 'ZIP archive (damaged)', 0.7, (err as Error).message);
    return;
  }
  if (!dir) {
    if (startsZip) out.add('zip', 'ZIP archive (no central directory)', 0.6, 'local header at the start but no end record');
    return;
  }
  const kind = classifyZip(
    dir.entries.map((e) => e.name),
    ext,
  );
  const details: Record<string, DetailValue> = { ...kind.details, entries: dir.entries.length };
  if (dir.zip64) details['zip64'] = true;
  if (dir.entries.some((e) => e.encrypted)) details['encrypted'] = true;

  // Where the archive really starts. Self-extractors often store absolute offsets
  // (prefixLength 0) although the file begins with a program, so look at the entries.
  let zipStart = dir.prefixLength;
  if (!startsZip) {
    let first = dir.centralDirectoryOffset;
    for (const e of dir.entries) first = Math.min(first, e.localHeaderOffset);
    zipStart = Math.max(zipStart, first);
  }
  if (startsZip || zipStart === 0) {
    out.add(kind.id, kind.label, kind.strength, kind.evidence, details);
    await probeMobileApp(src, dir.entries, kind.id, out);
    return;
  }
  details['offset'] = zipStart;
  const host = out.matches.find((m) => m.id === 'pe' || m.id === 'elf' || m.id === 'macho');
  const isCrx = matchAt(head, 0, 'Cr24');
  if (isCrx) {
    // The CRX handler covers this; keep the inner view as a low-ranked fallback.
    out.add(kind.id, `${kind.label} inside the CRX`, 0.5, kind.evidence, details);
  } else if (host) {
    details['appendedTo'] = host.id;
    out.add(kind.id, `${kind.label} appended to the program`, Math.min(0.95, kind.strength), `${kind.evidence}; starts at offset ${zipStart}`, details);
  } else {
    out.add(kind.id, `${kind.label} after ${zipStart} bytes of other data`, Math.min(0.85, kind.strength), kind.evidence, details);
  }
}

// ---------------------------------------------------------------------------
// Magic numbers
// ---------------------------------------------------------------------------

function probeMagic(ctx: Ctx): void {
  const { head, out, ext, src } = ctx;
  const size = src.size;

  // CRX
  if (matchAt(head, 0, 'Cr24')) {
    const version = u32le(head, 4);
    out.add('crx', `Chrome/Edge extension (CRX${version})`, 1, '"Cr24" magic', { version });
  } else if (matchAt(head, 0, 'CrOD')) {
    out.add('crx-diff', 'Chrome extension differential update (CRX diff)', 1, '"CrOD" magic');
    out.warn('This is a differential CRX update: it only holds changes against an older version and cannot be unpacked on its own.');
  }

  // Compression and archives
  if (matchAt(head, 0, [0x1f, 0x8b, 0x08])) {
    const flags = head[3] ?? 0;
    const details: Record<string, DetailValue> = {};
    let p = 10;
    if (flags & 0x04) p += 2 + u16le(head, 10);
    if (flags & 0x08) details['originalName'] = cString(head, p, 512);
    const tarHint = ext === '.tgz' || ctx.name.toLowerCase().endsWith('.tar.gz') || String(details['originalName'] ?? '').endsWith('.tar');
    out.add('gzip', tarHint ? 'gzip-compressed tar archive' : 'gzip-compressed file', 1, 'gzip magic 1F 8B 08', details);
  }
  if (matchAt(head, 0, 'BZh') && (head[3] ?? 0) >= 0x31 && (head[3] ?? 0) <= 0x39) {
    if (matchAt(head, 4, [0x31, 0x41, 0x59, 0x26, 0x53, 0x59]) || matchAt(head, 4, [0x17, 0x72, 0x45, 0x38, 0x50, 0x90])) {
      out.add('bzip2', 'bzip2-compressed file', 1, '"BZh" magic and block header');
    }
  }
  if (matchAt(head, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) out.add('xz', 'xz-compressed file', 1, 'xz magic FD 37 7A 58 5A 00');
  if (matchAt(head, 0, [0x28, 0xb5, 0x2f, 0xfd])) out.add('zstd', 'Zstandard-compressed file', 1, 'zstd magic 28 B5 2F FD');
  if (matchAt(head, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
    out.add('7z', '7-Zip archive', 1, '7z signature', { version: `${head[6] ?? 0}.${head[7] ?? 0}` });
  }
  if (matchAt(head, 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])) out.add('rar', 'RAR archive (version 5)', 1, 'RAR5 signature');
  else if (matchAt(head, 0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00])) out.add('rar', 'RAR archive (version 1.5-4)', 1, 'RAR4 signature');
  if (matchAt(head, 0, 'MSCF') && u32le(head, 4) === 0 && u32le(head, 8) <= size && head[25] === 1) {
    out.add('cab', 'Microsoft Cabinet archive', 1, '"MSCF" header', { version: `${head[25] ?? 0}.${head[24] ?? 0}` });
  }
  if (matchAt(head, 0, '!<arch>\n')) {
    const first = latin1(head, 8, 24).trim();
    if (first.startsWith('debian-binary')) out.add('deb', 'Debian package (.deb)', 1, 'ar archive whose first member is debian-binary');
    else out.add('ar', 'ar archive (static library)', 0.95, '"!<arch>" header', { firstMember: first });
  }
  if (matchAt(head, 0, [0xed, 0xab, 0xee, 0xdb])) {
    out.add('rpm', 'RPM package', 1, 'RPM lead magic', { version: `${head[4] ?? 0}.${head[5] ?? 0}` });
  }
  if (matchAt(head, 0, '070701') || matchAt(head, 0, '070702') || matchAt(head, 0, '070707')) {
    out.add('cpio', 'cpio archive', 0.95, `cpio ASCII magic ${latin1(head, 0, 6)}`);
  } else if (u16le(head, 0) === 0o070707 || u16be(head, 0) === 0o070707) {
    out.add('cpio', 'cpio archive (binary)', 0.8, 'binary cpio magic');
  }
  if (matchAt(head, 257, 'ustar')) {
    out.add('tar', 'tar archive', 0.98, '"ustar" at offset 257', { format: matchAt(head, 257, 'ustar\u0000') ? 'POSIX' : 'GNU' });
  } else if (ext === '.tar' && size >= 512 && tarChecksumOk(head)) {
    out.add('tar', 'tar archive (old format)', 0.8, 'header checksum matches');
  }
  if (matchAt(head, 0, 'SQLite format 3\u0000')) out.add('sqlite', 'SQLite database', 1, '"SQLite format 3" header');
  if (matchAt(head, 0, 'hsqs') || matchAt(head, 0, 'sqsh')) {
    const le = matchAt(head, 0, 'hsqs');
    const major = le ? u16le(head, 28) : u16be(head, 28);
    const minor = le ? u16le(head, 30) : u16be(head, 30);
    if (major >= 1 && major <= 4) {
      out.add('squashfs', `SquashFS filesystem (version ${major}.${minor})`, 1, 'SquashFS superblock', { version: `${major}.${minor}` });
    }
  }
  for (const off of [0x8001, 0x8801, 0x9001]) {
    if (matchAt(head, off, 'CD001')) {
      const volume = latin1(head, 0x8028, 0x8028 + 32).trim();
      out.add('iso9660', 'ISO 9660 disc image', 1, `"CD001" volume descriptor at offset ${off}`, volume ? { volume } : {});
      break;
    }
  }
  for (const sig of ['UnityFS', 'UnityWeb', 'UnityRaw', 'UnityArchive']) {
    if (matchAt(head, 0, `${sig}\u0000`)) {
      const engine = cString(head, sig.length + 1 + 4, 64);
      out.add('unity-bundle', `Unity asset bundle (${sig})`, 1, `"${sig}" header`, { kind: sig, engine });
      break;
    }
  }

  // Bytecode and binaries for virtual machines
  if (matchAt(head, 0, 'dex\n') && head[7] === 0) {
    out.add('dex', `Android Dalvik bytecode (DEX ${latin1(head, 4, 7)})`, 1, '"dex\\n" magic', { version: latin1(head, 4, 7) });
  }
  if (matchAt(head, 0, [0x00, 0x61, 0x73, 0x6d]) && has(head, 4, 4)) {
    const v = u32le(head, 4);
    const component = (v >>> 16) === 1;
    out.add('wasm', component ? 'WebAssembly component' : `WebAssembly module (version ${v})`, 1, '"\\0asm" magic', {
      version: v & 0xffff,
      component,
    });
  }
  if (matchAt(head, 0, '\u001bLua')) {
    const v = head[4] ?? 0;
    const version = `${v >> 4}.${v & 0xf}`;
    out.add('lua-bytecode', `Lua ${version} bytecode`, 1, '"\\x1bLua" magic', { version });
  }
  if (matchAt(head, 0, '\u001bLJ')) {
    const v = head[3] ?? 0;
    out.add('luajit-bytecode', `LuaJIT bytecode (format ${v})`, 1, '"\\x1bLJ" magic', { version: v, luajit: v === 1 ? '2.0' : '2.1' });
  }
  if (matchAt(head, 0, [0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f])) {
    const v = u32le(head, 8);
    out.add('hermes-bytecode', `Hermes bytecode (React Native, version ${v})`, 1, 'Hermes magic', { version: v });
  }
  if ((matchAt(head, 0, 'FWS') || matchAt(head, 0, 'CWS') || matchAt(head, 0, 'ZWS')) && (head[3] ?? 0) > 0 && (head[3] ?? 0) < 60) {
    const c = latin1(head, 0, 1);
    const compression = c === 'F' ? 'none' : c === 'C' ? 'zlib' : 'LZMA';
    out.add('swf', `Adobe Flash movie (SWF ${head[3] ?? 0})`, 0.95, `"${latin1(head, 0, 3)}" header`, { version: head[3] ?? 0, compression });
  }
  if (matchAt(head, 0, [0x42, 0x43, 0xc0, 0xde])) out.add('llvm-bitcode', 'LLVM bitcode', 1, '"BC" 0xC0DE magic');
  else if (matchAt(head, 0, [0xde, 0xc0, 0x17, 0x0b])) out.add('llvm-bitcode', 'LLVM bitcode (wrapper)', 1, 'bitcode wrapper magic');

  // Python bytecode
  if (has(head, 0, 16) && head[2] === 0x0d && head[3] === 0x0a) {
    const magic = u16le(head, 0);
    const version = pythonVersionFromMagic(magic);
    if (version) {
      const details: Record<string, DetailValue> = { pythonVersion: version, magic };
      if (version.startsWith('3.') && Number(version.slice(2)) >= 7) details['hashBased'] = (u32le(head, 4) & 1) === 1;
      out.add('pyc', `Python ${version} bytecode`, ext === '.pyc' || ext === '.pyo' ? 1 : 0.9, `magic number ${magic} (Python ${version})`, details);
    } else if (ext === '.pyc' || ext === '.pyo') {
      out.add('pyc', 'Python bytecode (unknown version)', 0.6, `".pyc" extension, unknown magic number ${magic}`, { magic });
    }
  }

  // Electron asar: a Chromium pickle holding a JSON header.
  if (u32le(head, 0) === 4 && has(head, 0, 20)) {
    const headerSize = u32le(head, 4);
    const payload = u32le(head, 8);
    const jsonLen = u32le(head, 12);
    if (payload + 4 === headerSize && jsonLen <= payload && matchAt(head, 16, '{"files":')) {
      out.add('asar', 'Electron app archive (asar)', 1, 'asar header with a JSON file table', { headerSize });
    }
  }
}

function tarChecksumOk(head: Uint8Array): boolean {
  const stored = parseInt(beforeNul(latin1(head, 148, 156)).trim(), 8);
  if (!Number.isFinite(stored)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : (head[i] ?? 0);
  return sum === stored;
}

// ---------------------------------------------------------------------------
// JavaScript
// ---------------------------------------------------------------------------

function probeJavaScript({ head, tail, src, ext, out }: Ctx): void {
  if (!JS_EXTENSIONS.includes(ext)) return;
  const probe = head.subarray(0, Math.min(head.length, 8192));
  if (probe.includes(0)) return;
  const headText = latin1(head);
  const kind = classifyJavaScript(headText, tail === head ? headText : latin1(tail), src.size);
  out.add(kind.id, kind.label, 0.85, kind.evidence, kind.details);
}

/** Source maps and Metro (React Native) bundles, whatever their extension. */
function probeJavaScriptExtra({ head, tail, ext, out }: Ctx): void {
  const headText = latin1(head);
  for (const m of detectJsExtra(headText, tail === head ? headText : latin1(tail), ext)) out.add(m.id, m.label, m.confidence, m.evidence, m.details);
}

// ---------------------------------------------------------------------------
// PyInstaller (any OS): the "MEI" cookie sits near the end of the file.
// ---------------------------------------------------------------------------

const MEI_MAGIC = Uint8Array.from([0x4d, 0x45, 0x49, 0x0c, 0x0b, 0x0a, 0x0b, 0x0e]);

function probePyInstallerTail({ tail, out }: Ctx): void {
  addPyInstaller(out, tail, 'at the end of the file');
}

function addPyInstaller(out: Collector, chunk: Uint8Array, where: string): void {
  const i = lastIndexOfBytes(chunk, MEI_MAGIC);
  if (i < 0) return;
  const details: Record<string, DetailValue> = {};
  if (has(chunk, i, 24)) {
    const pyver = u32be(chunk, i + 20);
    if (pyver >= 20 && pyver < 1000) {
      details['pythonVersion'] = pyver >= 100 ? `${Math.floor(pyver / 100)}.${pyver % 100}` : `${Math.floor(pyver / 10)}.${pyver % 10}`;
    }
    if (has(chunk, i, 88)) {
      const lib = cString(chunk, i + 24, 64);
      if (/^[\w.-]+$/.test(lib)) details['pythonLibrary'] = lib;
    }
  }
  const py = details['pythonVersion'] ? ` (Python ${String(details['pythonVersion'])})` : '';
  out.add('pyinstaller', `PyInstaller bundle${py}`, 0.99, `PyInstaller archive cookie ("MEI") ${where}`, details);
}
