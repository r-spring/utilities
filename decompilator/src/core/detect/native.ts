import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DetailValue, FormatMatch } from '../types.js';
import { type EndianReader, beforeNul, cString, indexOfBytes, latin1, matchAt, u32le } from '../util/bytes.js';
import { openFileSource, type ByteSource } from './source.js';
import { parsePe, type PeInfo } from './pe.js';
import { parseElf, type ElfInfo } from './elf.js';
import { machoMagic } from './macho.js';

/**
 * What a native program carries that changes how well it decompiles: debug
 * information (PDB, DWARF), symbol names or their absence, C++ RTTI, and the
 * language runtime (Go, Rust, Swift, Objective-C). Cheap: reads headers, string
 * tables and at most a few constant sections, never the whole file.
 */
export interface NativeTraits {
  format: 'pe' | 'elf' | 'macho';
  /** Languages seen, most specific first: "Go", "Rust", "Swift", "Objective-C", "C++". */
  languages: string[];
  /** Where function names come from: in the file, in a separate PDB, or nowhere. */
  symbols: 'present' | 'pdb' | 'stripped';
  /** "PDB", "DWARF", "DWARF in a separate file", "none". */
  debugInfo: string;
  /** The PDB the program names (CodeView record). */
  pdb?: { path: string; guid: string; age: number } | undefined;
  /** A Windows program's import table: the DLLs it cannot start without. */
  importedDlls?: string[] | undefined;
  /** A DLL, not a program that starts by itself (Windows). */
  isDll?: boolean | undefined;
  /** C++ run-time type information (class names and vtables) is present. */
  cppRtti: boolean;
  /** "go1.22.5" when the Go build information says so. */
  goVersion?: string | undefined;
  /** Plain sentences for the user: what will and will not come back. */
  notes: string[];
}

const SCAN_LIMIT = 32 * 1024 * 1024;
/** How the note about a PDB named by the program starts. */
export const PDB_NOTE_START = 'Debug information: the program names the PDB';

export async function readNativeTraits(filePath: string): Promise<NativeTraits | undefined> {
  const src = await openFileSource(filePath);
  try {
    return await nativeTraits(src);
  } finally {
    await src.close();
  }
}

export async function nativeTraits(src: ByteSource): Promise<NativeTraits | undefined> {
  const head = await src.read(0, 64 * 1024);
  if (matchAt(head, 0, 'MZ')) {
    const pe = await parsePe(src, head);
    return pe && !pe.clr ? peTraits(src, pe) : undefined;
  }
  if (matchAt(head, 0, [0x7f, 0x45, 0x4c, 0x46])) {
    const elf = await parseElf(src, head);
    return elf ? elfTraits(src, elf) : undefined;
  }
  if (machoMagic(head)) return machoTraits(src, head);
  return undefined;
}

/** Add the traits to the native format match of a detection report, with notes. */
export async function addNativeTraits(src: ByteSource, out: { matches: FormatMatch[]; note(text: string): void }): Promise<void> {
  const match = out.matches.find((m) => m.id === 'pe' || m.id === 'elf' || m.id === 'macho');
  if (!match) return;
  let traits: NativeTraits | undefined;
  try {
    traits = await nativeTraits(src);
  } catch {
    return;
  }
  if (!traits) return;
  const details: Record<string, DetailValue> = {
    symbols: traits.symbols,
    debugInfo: traits.debugInfo,
    cppRtti: traits.cppRtti,
  };
  if (traits.languages.length > 0) details['languages'] = traits.languages;
  if (traits.pdb) details['pdb'] = traits.pdb.path;
  if (traits.goVersion) details['goVersion'] = traits.goVersion;
  Object.assign(match.details, details);
  for (const n of traits.notes) out.note(n);
}

/** Where a PDB named by a program can be found next to it: its own name, then the program's name. */
export async function findSiblingPdb(programPath: string, pdbPath: string | undefined): Promise<string | undefined> {
  const dir = path.dirname(programPath);
  const names: string[] = [];
  const recorded = pdbPath ? pdbPath.split(/[\\/]/).pop() : undefined;
  const printable = (s: string): boolean => [...s].every((c) => c.charCodeAt(0) >= 0x20);
  if (recorded && /^[^<>:"|?*]{1,200}\.pdb$/i.test(recorded) && printable(recorded)) names.push(recorded);
  names.push(`${path.basename(programPath, path.extname(programPath))}.pdb`);
  for (const n of names) {
    const p = path.join(dir, n);
    try {
      if ((await fs.stat(p)).isFile()) return p;
    } catch {
      // not there
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// PE
// ---------------------------------------------------------------------------

async function peTraits(src: ByteSource, pe: PeInfo): Promise<NativeTraits> {
  const notes: string[] = [];
  const languages: string[] = [];
  const hdr = await src.read(pe.peOffset, 24 + 240);
  const coffSymbols = u32le(hdr, 4 + 8) !== 0 && u32le(hdr, 4 + 12) > 0;
  const pdb = await peCodeView(src, hdr, pe);
  const importedDlls = await peImportedDlls(src, hdr, pe);

  const rdata = await readSections(src, pe, ['.rdata', '.data', '.text'], SCAN_LIMIT);
  const cppRtti = indexOfBytes(rdata, '.?AV') >= 0 || indexOfBytes(rdata, '.?AU') >= 0;
  let goVersion: string | undefined;
  if (pe.language === 'Go' || indexOfBytes(rdata, 'ÿ Go buildinf:') >= 0) {
    languages.push('Go');
    goVersion = goBuildVersion(rdata);
  } else if (indexOfBytes(rdata, '/rustc/') >= 0 || indexOfBytes(rdata, '\\rustc\\') >= 0) {
    languages.push('Rust');
  }
  if (cppRtti && !languages.includes('Rust')) languages.push('C++');

  const symbols: NativeTraits['symbols'] = coffSymbols ? 'present' : pdb ? 'pdb' : 'stripped';
  if (pdb) {
    notes.push(
      `${PDB_NOTE_START} "${pdb.path}". Ghidra uses it for names and types when that file sits next to the program.`,
    );
  } else if (!coffSymbols && languages.length === 0) {
    notes.push(
      'No debug symbols: the program names no PDB and has no symbol table, so functions other than exports keep placeholder names such as FUN_140001000. The logic decompiles; the original names do not come back.',
    );
  }
  addLanguageNotes(notes, languages, cppRtti, goVersion);
  return { format: 'pe', languages, symbols, debugInfo: pdb ? 'PDB' : 'none', pdb, importedDlls, isDll: pe.isDll, cppRtti, goVersion, notes };
}

/** The CodeView (RSDS) record of the debug directory: PDB path, GUID and age. */
async function peCodeView(src: ByteSource, hdr: Uint8Array, pe: PeInfo): Promise<NativeTraits['pdb']> {
  const opt = 24;
  const dirsOff = pe.bits === 64 ? opt + 112 : opt + 96;
  const numDirs = Math.min(u32le(hdr, pe.bits === 64 ? opt + 108 : opt + 92), 16);
  if (numDirs <= 6) return undefined;
  const rva = u32le(hdr, dirsOff + 6 * 8);
  const size = Math.min(u32le(hdr, dirsOff + 6 * 8 + 4), 28 * 64);
  if (rva === 0 || size < 28) return undefined;
  const off = rvaToOffset(pe, rva);
  if (off === undefined) return undefined;
  const dir = await src.read(off, size);
  for (let i = 0; i + 28 <= dir.length; i += 28) {
    if (u32le(dir, i + 12) !== 2) continue; // IMAGE_DEBUG_TYPE_CODEVIEW
    const dataSize = Math.min(u32le(dir, i + 16), 4096);
    const ptr = u32le(dir, i + 24);
    if (dataSize < 24 || ptr === 0) continue;
    const cv = await src.read(ptr, dataSize);
    if (!matchAt(cv, 0, 'RSDS')) continue;
    const g = cv.subarray(4, 20);
    const hex = (from: number, to: number, rev: boolean): string => {
      const part = Array.from(g.subarray(from, to));
      return (rev ? part.reverse() : part).map((b) => b.toString(16).padStart(2, '0')).join('');
    };
    const guid = `${hex(0, 4, true)}-${hex(4, 6, true)}-${hex(6, 8, true)}-${hex(8, 10, false)}-${hex(10, 16, false)}`.toUpperCase();
    const age = u32le(cv, 20);
    const pdbPath = Buffer.from(cv.subarray(24)).toString('utf8').split('\u0000')[0] ?? '';
    if (pdbPath) return { path: pdbPath, guid, age };
  }
  return undefined;
}

/** The names in the import directory, in its order. */
async function peImportedDlls(src: ByteSource, hdr: Uint8Array, pe: PeInfo): Promise<string[]> {
  const opt = 24;
  const dirsOff = pe.bits === 64 ? opt + 112 : opt + 96;
  if (u32le(hdr, pe.bits === 64 ? opt + 108 : opt + 92) < 2) return [];
  const rva = u32le(hdr, dirsOff + 8);
  const off = rva === 0 ? undefined : rvaToOffset(pe, rva);
  if (off === undefined) return [];
  // 20 bytes for each DLL, ended by an empty entry (the directory's size field is not reliable).
  const table = await src.read(off, 20 * 512);
  const names: string[] = [];
  for (let i = 0; i + 20 <= table.length; i += 20) {
    const nameRva = u32le(table, i + 12);
    if (nameRva === 0) break;
    const at = rvaToOffset(pe, nameRva);
    const name = at === undefined ? '' : cString(await src.read(at, 260), 0, 260);
    if (name) names.push(name);
  }
  return names;
}

function rvaToOffset(pe: PeInfo, rva: number): number | undefined {
  for (const s of pe.sections) {
    const span = Math.max(s.virtualSize, s.rawSize);
    if (rva >= s.virtualAddress && rva < s.virtualAddress + span) return s.rawOffset + (rva - s.virtualAddress);
  }
  return undefined;
}

async function readSections(src: ByteSource, pe: PeInfo, names: string[], limit: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const name of names) {
    for (const s of pe.sections.filter((x) => x.name === name)) {
      if (total >= limit || s.rawSize === 0) continue;
      const chunk = await src.read(s.rawOffset, Math.min(s.rawSize, limit - total));
      parts.push(chunk);
      total += chunk.length;
    }
  }
  return new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.byteLength))));
}

// ---------------------------------------------------------------------------
// ELF
// ---------------------------------------------------------------------------

async function elfTraits(src: ByteSource, elf: ElfInfo): Promise<NativeTraits> {
  const notes: string[] = [];
  const languages: string[] = [];
  const byName = (n: string) => elf.sections.find((s) => s.name === n);
  const read = async (n: string, cap = SCAN_LIMIT): Promise<Uint8Array> => {
    const s = byName(n);
    return s && s.type !== 8 && s.size > 0 ? src.read(s.offset, Math.min(s.size, cap)) : new Uint8Array(0);
  };
  const hasSymtab = elf.sections.some((s) => s.type === 2); // SHT_SYMTAB
  const dwarf = !!byName('.debug_info') || !!byName('.zdebug_info');
  const debuglink = byName('.gnu_debuglink');
  const dynstr = await read('.dynstr', 8 * 1024 * 1024);
  const strtab = hasSymtab ? await read('.strtab', SCAN_LIMIT) : new Uint8Array(0);
  const cppRtti =
    indexOfBytes(dynstr, '__class_type_info') >= 0 || indexOfBytes(strtab, '__class_type_info') >= 0 || indexOfBytes(strtab, '_ZTV') >= 0;

  let goVersion: string | undefined;
  if (elf.language === 'Go') {
    languages.push('Go');
    goVersion = goBuildVersion(await read('.go.buildinfo', 64 * 1024));
  } else if (elf.language === 'Rust') {
    languages.push('Rust');
  }
  if (!languages.includes('Rust') && (cppRtti || indexOfBytes(dynstr, '__cxa_') >= 0 || indexOfBytes(dynstr, '_ZNSt') >= 0)) {
    languages.push('C++');
  }

  let debugInfo = dwarf ? 'DWARF' : 'none';
  if (!dwarf && debuglink) {
    const name = cString(await read('.gnu_debuglink', 512), 0, 256);
    debugInfo = 'DWARF in a separate file';
    notes.push(`Debug information is in a separate file${name ? ` ("${name}")` : ''}, which is not read.`);
  }
  if (dwarf) notes.push('Debug information: DWARF. Ghidra reads its function names, types and parameters.');
  const symbols: NativeTraits['symbols'] = hasSymtab ? 'present' : 'stripped';
  if (!hasSymtab && languages[0] !== 'Go') {
    notes.push(
      'Stripped: the symbol table was removed, so only exported and imported functions keep their names; the others get placeholders such as FUN_00101139. The logic decompiles; the original names do not come back.',
    );
  }
  addLanguageNotes(notes, languages, cppRtti, goVersion);
  return { format: 'elf', languages, symbols, debugInfo, cppRtti, goVersion, notes };
}

// ---------------------------------------------------------------------------
// Mach-O
// ---------------------------------------------------------------------------

interface MachSection {
  seg: string;
  name: string;
  offset: number;
  size: number;
}

async function machoTraits(src: ByteSource, head: Uint8Array): Promise<NativeTraits | undefined> {
  const magic = machoMagic(head);
  if (!magic) return undefined;
  const r: EndianReader = magic.r;
  const bits = magic.bits;
  const ncmds = Math.min(r.u32(head, 16), 4096);
  const sizeofcmds = Math.min(r.u32(head, 20), 4 * 1024 * 1024);
  const cmds = await src.read(bits === 64 ? 32 : 28, sizeofcmds);
  const sections: MachSection[] = [];
  let symtab: { symoff: number; nsyms: number; stroff: number; strsize: number } | undefined;
  let definedSymbols = -1;
  let off = 0;
  for (let i = 0; i < ncmds && off + 8 <= cmds.length; i++) {
    const cmd = r.u32(cmds, off);
    const size = r.u32(cmds, off + 4);
    if (size < 8 || off + size > cmds.length) break;
    if (cmd === 0x19 || cmd === 0x1) {
      const is64 = cmd === 0x19;
      const nsects = Math.min(r.u32(cmds, off + (is64 ? 64 : 48)), 1024);
      const first = off + (is64 ? 72 : 56);
      const each = is64 ? 80 : 68;
      for (let s = 0; s < nsects; s++) {
        const so = first + s * each;
        if (so + each > off + size) break;
        sections.push({
          name: beforeNul(latin1(cmds, so, so + 16)),
          seg: beforeNul(latin1(cmds, so + 16, so + 32)),
          size: is64 ? r.u64(cmds, so + 40) : r.u32(cmds, so + 36),
          offset: r.u32(cmds, so + (is64 ? 48 : 40)),
        });
      }
    } else if (cmd === 0x2) {
      symtab = { symoff: r.u32(cmds, off + 8), nsyms: r.u32(cmds, off + 12), stroff: r.u32(cmds, off + 16), strsize: r.u32(cmds, off + 20) };
    } else if (cmd === 0xb) {
      // LC_DYSYMTAB: ilocalsym, nlocalsym, iextdefsym, nextdefsym
      definedSymbols = r.u32(cmds, off + 12) + r.u32(cmds, off + 20);
    }
    off += size;
  }
  const names = new Set(sections.map((s) => s.name));
  const strtab = symtab && symtab.strsize > 0 ? await src.read(symtab.stroff, Math.min(symtab.strsize, SCAN_LIMIT)) : new Uint8Array(0);
  const cstrings = sections.find((s) => s.name === '__cstring');
  const consts = cstrings ? await src.read(cstrings.offset, Math.min(cstrings.size, 8 * 1024 * 1024)) : new Uint8Array(0);
  const cppRtti = indexOfBytes(strtab, '__class_type_info') >= 0 || indexOfBytes(strtab, '__ZTV') >= 0;

  const languages: string[] = [];
  let goVersion: string | undefined;
  if (names.has('__gopclntab') || names.has('__go_buildinfo')) {
    languages.push('Go');
    const bi = sections.find((s) => s.name === '__go_buildinfo');
    if (bi) goVersion = goBuildVersion(await src.read(bi.offset, Math.min(bi.size, 64 * 1024)));
  } else if ([...names].some((n) => n.startsWith('__swift5_'))) {
    languages.push('Swift');
  } else if (indexOfBytes(consts, '/rustc/') >= 0 || indexOfBytes(strtab, '__ZN4core9panicking') >= 0 || indexOfBytes(strtab, '__RNv') >= 0) {
    languages.push('Rust');
  }
  if (names.has('__objc_classlist') || names.has('__objc_methname')) languages.push('Objective-C');
  if (!languages.includes('Rust') && !languages.includes('Swift') && cppRtti) languages.push('C++');

  const dwarf = sections.some((s) => s.seg === '__DWARF');
  const symbols: NativeTraits['symbols'] = definedSymbols > 0 || (definedSymbols < 0 && (symtab?.nsyms ?? 0) > 0) ? 'present' : 'stripped';
  const notes: string[] = [];
  if (dwarf) notes.push('Debug information: DWARF. Ghidra reads its function names and types.');
  else notes.push('No debug information inside the file (on macOS it stays in the .o files or a .dSYM folder, which is not read); names come from the symbol table.');
  if (symbols === 'stripped') {
    notes.push('Stripped: only exported and imported functions keep their names; the others get placeholders such as FUN_100003f40.');
  }
  addLanguageNotes(notes, languages, cppRtti, goVersion);
  return { format: 'macho', languages, symbols, debugInfo: dwarf ? 'DWARF' : 'none', cppRtti, goVersion, notes };
}

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

/** The Go version from build information ("\xff Go buildinf:", Go 1.18 and later). */
export function goBuildVersion(data: Uint8Array): string | undefined {
  const at = indexOfBytes(data, 'ÿ Go buildinf:');
  if (at < 0 || at + 33 > data.length) return undefined;
  const flags = data[at + 15] ?? 0;
  if ((flags & 2) !== 0) {
    let o = at + 32;
    let len = 0;
    let shift = 0;
    for (let i = 0; i < 5 && o < data.length; i++) {
      const b = data[o++] ?? 0;
      len |= (b & 0x7f) << shift;
      shift += 7;
      if ((b & 0x80) === 0) break;
    }
    const v = latin1(data, o, Math.min(data.length, o + Math.min(len, 64)));
    if (/^go\d+\.\d+/.test(v)) return v;
  }
  const m = /go1\.\d+(?:\.\d+)?/.exec(latin1(data, at, Math.min(data.length, at + 4096)));
  return m?.[0];
}

function addLanguageNotes(notes: string[], languages: string[], cppRtti: boolean, goVersion: string | undefined): void {
  if (languages.includes('Go')) {
    notes.push(
      `Built with Go${goVersion ? ` (${goVersion})` : ''}: function names and types come from Go's own metadata (pclntab), also when the file is stripped.`,
    );
  }
  if (languages.includes('Rust')) notes.push('Built with Rust: names are demangled (legacy and v0 manglings) where the symbols survived.');
  if (languages.includes('Swift')) {
    notes.push('Built with Swift: Ghidra demangles Swift names only when a Swift toolchain ("swift") is on PATH; otherwise they stay mangled.');
  }
  if (languages.includes('C++') && cppRtti) notes.push('C++ with run-time type information: Ghidra can recover class names and virtual function tables from it.');
}
