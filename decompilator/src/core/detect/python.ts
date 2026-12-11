import type { DetailValue, FormatMatch } from '../types.js';
import type { ByteSource } from './source.js';
import { type EndianReader, latin1, toBuffer } from '../util/bytes.js';
import { COOKIE_MAGIC, parseCookie, type CArchiveCookie } from '../python/carchive.js';
import { isPyz } from '../python/pyz.js';
import { versionFromPyvers, versionText } from '../python/pyc.js';
import { pythonVersionFromMagic } from './pyc.js';
import { machoMagic, parseFat } from './macho.js';
import { parseElf } from './elf.js';
import { parsePe } from './pe.js';
import { findScriptResource, parseScriptResource } from '../python/py2exe.js';

/**
 * Python-specific detection, run after the general probes:
 *
 * - PyInstaller: the archive cookie is checked field by field (the bootloader holds
 *   the same magic as a constant), also where the plain tail scan cannot see it:
 *   before a macOS code signature, or at the end of the ELF "pydata" section. A real
 *   archive outranks its native host, so the Python handlers run before a native
 *   decompiler.
 * - A bare PYZ archive (PyInstaller's module archive, "PYZ\0").
 * - py2exe: the PYTHONSCRIPT resource.
 * - Nuitka and Cython: Python compiled to machine code, named so the user is told plainly
 *   that only native code can come back; no handler takes them, so the native host's
 *   decompiler (Ghidra) runs. Adds to the general probe in detect/index.ts.
 */

/** The part of the detection collector this probe uses. */
export interface DetectSink {
  readonly matches: readonly FormatMatch[];
  add(id: string, label: string, confidence: number, evidence: string, details?: Record<string, DetailValue>): void;
  demote(ids: readonly string[], max: number): void;
  note(text: string): void;
  warn(text: string): void;
}

export interface PythonProbeInput {
  src: ByteSource;
  head: Uint8Array;
  tail: Uint8Array;
  tailOffset: number;
  ext: string;
  out: DetectSink;
}

const NATIVE_HOSTS = ['pe', 'elf', 'macho', 'macho-universal'];
const WINDOW = 64 * 1024;

export async function probePython(ctx: PythonProbeInput): Promise<void> {
  probePyz(ctx);
  if (await probePyInstaller(ctx)) return;
  const kind = executableKind(ctx);
  if (!kind) return;
  if (kind === 'pe' && (await probePy2exe(ctx))) return;
  await probeCompiledPython(ctx, kind);
}

function executableKind({ src, head }: PythonProbeInput): 'pe' | 'elf' | 'macho' | undefined {
  if (head[0] === 0x4d && head[1] === 0x5a) return 'pe';
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) return 'elf';
  if (machoMagic(head) || parseFat(head, src.size)) return 'macho';
  return undefined;
}

/** The last valid cookie in `buf`, which starts at file offset `bufOffset`. */
function lastCookie(buf: Uint8Array, bufOffset: number, fileSize: number): CArchiveCookie | undefined {
  const b = toBuffer(buf);
  const needle = toBuffer(COOKIE_MAGIC);
  let i = b.lastIndexOf(needle);
  while (i >= 0) {
    const c = parseCookie(b, i, bufOffset);
    if (c && c.offset + c.size <= fileSize) return c;
    i = i > 0 ? b.lastIndexOf(needle, i - 1) : -1;
  }
  return undefined;
}

async function probePyInstaller({ src, head, tail, tailOffset, out }: PythonProbeInput): Promise<boolean> {
  let cookie = lastCookie(tail, tailOffset, src.size);
  let where = 'at the end of the file';
  if (!cookie) {
    for (const region of await signatureRegions(src, head)) {
      const start = Math.max(0, region.end - WINDOW);
      cookie = lastCookie(await src.read(start, region.end - start), start, src.size);
      if (cookie) {
        where = region.where;
        break;
      }
    }
  }
  if (!cookie) return false;
  const version = versionFromPyvers(cookie.pyvers);
  const details: Record<string, DetailValue> = {
    cookieOffset: cookie.offset,
    archiveOffset: cookie.start,
    archiveSize: cookie.length,
    pyinstallerCookie: cookie.size === 88 ? '2.1+' : '2.0',
  };
  if (version) details['pythonVersion'] = versionText(version);
  if (cookie.pythonLibrary) details['pythonLibrary'] = cookie.pythonLibrary;
  const py = version ? ` (Python ${versionText(version)})` : '';
  // Slightly above the plain tail probe, so these checked details replace its match.
  out.add('pyinstaller', `PyInstaller program${py}`, 0.995, `PyInstaller archive cookie ("MEI") ${where}, archive of ${cookie.length} bytes at offset ${cookie.start}`, details);
  out.demote(NATIVE_HOSTS, 0.9);
  return true;
}

/**
 * Places a cookie can hide that are not the file's tail: just before a Mach-O code
 * signature (codesign appends it after PyInstaller's archive, in every slice of a
 * universal binary), and the end of an ELF "pydata" section.
 */
async function signatureRegions(src: ByteSource, head: Uint8Array): Promise<{ end: number; where: string }[]> {
  const out: { end: number; where: string }[] = [];
  const thin = async (base: Uint8Array, offset: number): Promise<void> => {
    const m = machoMagic(base);
    if (!m) return;
    const sig = await codeSignatureOffset(src, base, offset, m.bits, m.r);
    if (sig !== undefined) out.push({ end: offset + sig, where: 'before the macOS code signature' });
  };
  const fat = parseFat(head, src.size);
  if (fat) {
    for (const arch of fat.slice(0, 16)) await thin(await src.read(arch.offset, 4096), arch.offset);
  } else {
    await thin(head, 0);
  }
  const elf = await parseElf(src, head).catch(() => undefined);
  const pydata = elf?.sections.find((s) => s.name === 'pydata');
  if (pydata && pydata.size > 0) out.push({ end: Math.min(src.size, pydata.offset + pydata.size), where: 'at the end of the ELF "pydata" section' });
  return out;
}

/** LC_CODE_SIGNATURE's data offset, relative to the start of the Mach-O image. */
async function codeSignatureOffset(src: ByteSource, base: Uint8Array, offset: number, bits: 32 | 64, r: EndianReader): Promise<number | undefined> {
  const ncmds = Math.min(r.u32(base, 16), 4096);
  const sizeofcmds = Math.min(r.u32(base, 20), 4 * 1024 * 1024);
  const start = bits === 64 ? 32 : 28;
  const cmds = await src.read(offset + start, sizeofcmds);
  let off = 0;
  for (let i = 0; i < ncmds && off + 8 <= cmds.length; i++) {
    const cmd = r.u32(cmds, off);
    const size = r.u32(cmds, off + 4);
    if (size < 8 || off + size > cmds.length) break;
    if (cmd === 0x1d && size >= 16) {
      const dataoff = r.u32(cmds, off + 8);
      return dataoff > 0 ? dataoff : undefined;
    }
    off += size;
  }
  return undefined;
}

function probePyz({ head, out }: PythonProbeInput): void {
  if (!isPyz(head)) return;
  const magic = (head[4] ?? 0) | ((head[5] ?? 0) << 8);
  const version = pythonVersionFromMagic(magic);
  out.add('pyinstaller-pyz', `PyInstaller module archive (PYZ${version ? `, Python ${version}` : ''})`, 1, '"PYZ\\0" header followed by a .pyc magic', {
    magic,
    ...(version ? { pythonVersion: version } : {}),
  });
}

// ---------------------------------------------------------------------------
// py2exe
// ---------------------------------------------------------------------------

async function probePy2exe({ src, head, out }: PythonProbeInput): Promise<boolean> {
  const res = await findScriptResource(src, head).catch(() => undefined);
  if (!res) return false;
  const header = parseScriptResource(await src.read(res.offset, Math.min(res.size, 4096)));
  if (!header && res.size <= 4096) return false;
  const details: Record<string, DetailValue> = { scriptOffset: res.offset, scriptSize: res.size };
  if (header?.zipPath) details['library'] = header.zipPath;
  out.add('py2exe', 'py2exe program', 0.995, `PYTHONSCRIPT resource of ${res.size} bytes with the py2exe magic`, details);
  out.demote(NATIVE_HOSTS, 0.9);
  return true;
}

// ---------------------------------------------------------------------------
// Nuitka and Cython: Python compiled to machine code
// ---------------------------------------------------------------------------

const SCAN_LIMIT = 16 * 1024 * 1024;
const CHUNK = 1024 * 1024;

/** Where an executable keeps its constant strings, else its start. */
async function stringRegions(src: ByteSource, head: Uint8Array, kind: 'pe' | 'elf' | 'macho'): Promise<{ start: number; size: number }[]> {
  const regions: { start: number; size: number }[] = [];
  if (kind === 'pe') {
    const pe = await parsePe(src, head).catch(() => undefined);
    for (const s of pe?.sections ?? []) if (s.name === '.rdata' || s.name === '.data') regions.push({ start: s.rawOffset, size: s.rawSize });
  } else if (kind === 'elf') {
    const elf = await parseElf(src, head).catch(() => undefined);
    for (const s of elf?.sections ?? []) if (s.name === '.rodata' || s.name === '.data.rel.ro') regions.push({ start: s.offset, size: s.size });
  }
  if (regions.length === 0) regions.push({ start: 0, size: Math.min(src.size, 8 * 1024 * 1024) });
  return regions;
}

// The same words as the general probe (detect/index.ts), which runs first on PE and ELF.
const NUITKA_WARNING =
  'Compiled with Nuitka: the Python was translated to C and compiled, so no Python bytecode or source is inside. Only native code comes back (Ghidra shows it as C).';
const CYTHON_WARNING =
  'Compiled with Cython: the Python was translated to C and compiled, so no Python source is inside. Only native code comes back (Ghidra shows it as C).';

/**
 * Adds what the general probe does not see: Mach-O files, Nuitka's runtime type names,
 * its one-file launcher (named so the user knows the program is still packed inside),
 * Cython's version.
 */
async function probeCompiledPython({ src, head, out }: PythonProbeInput, kind: 'pe' | 'elf' | 'macho'): Promise<void> {
  const known = new Set(out.matches.map((m) => m.id));
  const found = new Set<string>();
  const needles = ['NUITKA_ONEFILE_PARENT', 'compiled_function', 'compiled_generator', 'cython_runtime', 'PyInit_', '__pyx_'];
  let budget = SCAN_LIMIT;
  for (const region of await stringRegions(src, head, kind)) {
    for (let p = region.start; p < region.start + region.size && budget > 0; p += CHUNK - 64) {
      const len = Math.min(CHUNK, region.start + region.size - p, budget);
      const text = latin1(await src.read(p, len));
      budget -= len;
      for (const n of needles) if (!found.has(n) && text.includes(n)) found.add(n);
      const cy = /_cython_(\d+)_(\d+)(?:_(\d+))?/.exec(text);
      if (cy && !found.has('cython-version')) {
        found.add('cython-version');
        found.add(`Cython ${cy.slice(1).filter(Boolean).join('.')}`);
      }
    }
  }
  // Nuitka's one-file launcher (Linux, macOS) ends with the offset of its payload, which starts "KA".
  let onefile = found.has('NUITKA_ONEFILE_PARENT');
  if (!onefile && kind !== 'pe' && src.size > 16) {
    const end = await src.read(src.size - 8, 8);
    const at = Number(new DataView(end.buffer, end.byteOffset, 8).getBigUint64(0, true));
    if (at > 0 && at < src.size - 8) onefile = latin1(await src.read(at, 2)) === 'KA';
  }
  const nuitka = onefile || known.has('nuitka') || (found.has('compiled_function') && found.has('compiled_generator'));
  if (nuitka) {
    if (!known.has('nuitka')) {
      const evidence = onefile ? 'Nuitka one-file launcher (payload offset at the end of the file)' : 'Nuitka runtime types (compiled_function, compiled_generator)';
      out.add('nuitka', onefile ? 'Nuitka one-file program' : 'Python program compiled with Nuitka', 0.96, evidence);
      out.demote(NATIVE_HOSTS, 0.9);
      out.warn(NUITKA_WARNING);
    }
    if (onefile) {
      out.warn("This is Nuitka's one-file launcher: the program itself is packed inside it, compressed, and is not unpacked here, so a native decompiler sees only the launcher.");
    }
    return;
  }
  if (known.has('cython-module')) return;
  const cython = found.has('cython_runtime') || found.has('cython-version') || (found.has('__pyx_') && found.has('PyInit_'));
  if (cython) {
    const version = [...found].find((f) => f.startsWith('Cython '));
    out.add('cython-module', `Python extension module compiled with Cython${version ? ` (${version})` : ''}`, 0.95, 'Cython runtime names (cython_runtime, _cython_x_y)', version ? { cython: version.slice(7) } : {});
    out.demote(NATIVE_HOSTS, 0.9);
    out.warn(CYTHON_WARNING);
  }
}