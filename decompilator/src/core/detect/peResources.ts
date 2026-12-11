import type { ByteSource } from './source.js';
import { has, matchAt, u16le, u32le } from '../util/bytes.js';

/**
 * Windows PE resources: the three-level tree (type, name, language) in the resource
 * section, read far enough to find a resource's bytes in the file. Types and names
 * are numbers (RT_RCDATA = 10) or strings ("PYTHONSCRIPT").
 */

export interface PeResource {
  type: string | number;
  name: string | number;
  language: number;
  /** File offset of the data. */
  offset: number;
  size: number;
}

export const RT_RCDATA = 10;

const MAX_ENTRIES = 4096;
const MAX_DIRECTORY = 16 * 1024 * 1024;

interface Section {
  va: number;
  vsize: number;
  raw: number;
  rawSize: number;
  name: string;
}

/** Every resource whose type is in `types` (all of them when omitted). Never throws on bad data. */
export async function peResources(src: ByteSource, head: Uint8Array, types?: readonly (string | number)[]): Promise<PeResource[]> {
  if (!matchAt(head, 0, 'MZ') || !has(head, 0x3c, 4)) return [];
  const peOffset = u32le(head, 0x3c);
  if (peOffset < 0x40 || peOffset > src.size - 24 || peOffset > 0x10000000) return [];
  const hdr = await src.read(peOffset, 24 + 240 + 96 * 40);
  if (!matchAt(hdr, 0, [0x50, 0x45, 0, 0]) || !has(hdr, 24, 2)) return [];
  const numSections = Math.min(u16le(hdr, 6), 96);
  const optSize = u16le(hdr, 20);
  const magic = u16le(hdr, 24);
  if (magic !== 0x10b && magic !== 0x20b) return [];
  const dirsOff = 24 + (magic === 0x20b ? 112 : 96);
  const numDirs = has(hdr, dirsOff - 4, 4) ? u32le(hdr, dirsOff - 4) : 0;
  const sections: Section[] = [];
  for (let i = 0; i < numSections; i++) {
    const s = 24 + optSize + i * 40;
    if (!has(hdr, s, 40)) break;
    let name = '';
    for (let j = 0; j < 8 && hdr[s + j]; j++) name += String.fromCharCode(hdr[s + j] ?? 0);
    sections.push({ name, vsize: u32le(hdr, s + 8), va: u32le(hdr, s + 12), rawSize: u32le(hdr, s + 16), raw: u32le(hdr, s + 20) });
  }
  const toOffset = (rva: number): number | undefined => {
    for (const s of sections) {
      if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rawSize)) return s.raw + (rva - s.va);
    }
    return undefined;
  };

  let rva = numDirs > 2 && has(hdr, dirsOff + 2 * 8, 8) ? u32le(hdr, dirsOff + 2 * 8) : 0;
  let size = numDirs > 2 && has(hdr, dirsOff + 2 * 8, 8) ? u32le(hdr, dirsOff + 2 * 8 + 4) : 0;
  if (rva === 0) {
    const rsrc = sections.find((s) => s.name === '.rsrc');
    if (!rsrc) return [];
    rva = rsrc.va;
    size = Math.max(rsrc.vsize, rsrc.rawSize);
  }
  const base = toOffset(rva);
  if (base === undefined || base >= src.size) return [];
  const dir = await src.read(base, Math.min(size || MAX_DIRECTORY, MAX_DIRECTORY, src.size - base));

  const out: PeResource[] = [];
  const seen = new Set<number>();
  let entries = 0;
  const label = (v: number): string | number => {
    if ((v & 0x80000000) === 0) return v & 0xffff;
    const at = v & 0x7fffffff;
    if (!has(dir, at, 2)) return '?';
    const n = Math.min(u16le(dir, at), 256);
    if (!has(dir, at + 2, n * 2)) return '?';
    return Buffer.from(dir.subarray(at + 2, at + 2 + n * 2)).toString('utf16le');
  };
  const matches = (t: string | number): boolean => !types || types.some((x) => (typeof x === 'string' && typeof t === 'string' ? x.toUpperCase() === t.toUpperCase() : x === t));

  const walk = (at: number, level: number, path: (string | number)[]): void => {
    if (level > 2 || seen.has(at) || !has(dir, at, 16)) return;
    seen.add(at);
    const count = u16le(dir, at + 12) + u16le(dir, at + 14);
    for (let i = 0; i < count && entries < MAX_ENTRIES; i++, entries++) {
      const e = at + 16 + i * 8;
      if (!has(dir, e, 8)) return;
      const id = label(u32le(dir, e));
      if (level === 0 && !matches(id)) continue;
      const target = u32le(dir, e + 4);
      if (target & 0x80000000) {
        walk(target & 0x7fffffff, level + 1, [...path, id]);
      } else if (level === 2 && has(dir, target, 16)) {
        const dataOffset = toOffset(u32le(dir, target));
        const dataSize = u32le(dir, target + 4);
        if (dataOffset !== undefined && dataOffset + dataSize <= src.size) {
          out.push({ type: path[0] ?? '?', name: path[1] ?? '?', language: typeof id === 'number' ? id : 0, offset: dataOffset, size: dataSize });
        }
      }
    }
  };
  walk(0, 0, []);
  return out;
}
