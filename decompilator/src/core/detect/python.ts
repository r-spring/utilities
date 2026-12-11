import type { DetailValue, FormatMatch } from '../types.js';
import type { ByteSource } from './source.js';
import { type EndianReader, toBuffer } from '../util/bytes.js';
import { COOKIE_MAGIC, parseCookie, type CArchiveCookie } from '../python/carchive.js';
import { isPyz } from '../python/pyz.js';
import { versionFromPyvers, versionText } from '../python/pyc.js';
import { pythonVersionFromMagic } from './pyc.js';
import { machoMagic, parseFat } from './macho.js';
import { parseElf } from './elf.js';

/**
 * Python-specific detection, run after the general probes:
 *
 * - PyInstaller: the archive cookie is checked field by field (the bootloader holds
 *   the same magic as a constant), also where the plain tail scan cannot see it:
 *   before a macOS code signature, or at the end of the ELF "pydata" section. A real
 *   archive outranks its native host, so the Python handlers run before a native
 *   decompiler.
 * - A bare PYZ archive (PyInstaller's module archive, "PYZ\0").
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
  await probePyInstaller(ctx);
  probePyz(ctx);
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

async function probePyInstaller({ src, head, tail, tailOffset, out }: PythonProbeInput): Promise<void> {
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
  if (!cookie) return;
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

