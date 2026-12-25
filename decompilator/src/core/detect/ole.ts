import type { ByteSource } from './source.js';
import { has, hex, matchAt, u16le, u32le, utf16le } from '../util/bytes.js';

/**
 * Minimal reader for OLE compound files (CFB): enough to read the root CLSID and the
 * stream names, which tell an MSI installer apart from an old Office document.
 */

export const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

export interface OleInfo {
  rootClsid: string;
  names: string[];
  /** "installer", "patch" or "transform" when this is a Windows Installer file. */
  msiKind?: 'installer' | 'patch' | 'transform' | undefined;
  /** Kind of Office or other document, when the stream names say. */
  documentKind?: string | undefined;
}

const MSI_CLSIDS: Record<string, 'installer' | 'patch' | 'transform'> = {
  '{000C1084-0000-0000-C000-000000000046}': 'installer',
  '{000C1086-0000-0000-C000-000000000046}': 'patch',
  '{000C1082-0000-0000-C000-000000000046}': 'transform',
};

const ENDOFCHAIN = 0xfffffffe;
const MAX_DIR_SECTORS = 512;

export function formatClsid(b: Uint8Array, o: number): string {
  const d1 = hex(u32le(b, o), 8);
  const d2 = hex(u16le(b, o + 4), 4);
  const d3 = hex(u16le(b, o + 6), 4);
  const d4 = Array.from(b.subarray(o + 8, o + 16), (x) => x.toString(16).toUpperCase().padStart(2, '0'));
  return `{${d1}-${d2}-${d3}-${d4.slice(0, 2).join('')}-${d4.slice(2).join('')}}`;
}

export async function parseOle(src: ByteSource, head: Uint8Array): Promise<OleInfo | undefined> {
  if (!matchAt(head, 0, OLE_MAGIC) || !has(head, 0, 512)) return undefined;
  const shift = u16le(head, 0x1e);
  if (shift !== 9 && shift !== 12) return undefined;
  const sectorSize = 1 << shift;
  const perSector = sectorSize / 4;
  const numFat = Math.min(u32le(head, 0x2c), 1 << 16);
  const firstDir = u32le(head, 0x30);
  let difatSector = u32le(head, 0x44);
  const numDifat = Math.min(u32le(head, 0x48), 1 << 12);

  const sectorOffset = (sid: number): number => (sid + 1) * sectorSize;
  const readSector = (sid: number): Promise<Uint8Array> => src.read(sectorOffset(sid), sectorSize);

  // FAT sector ids: 109 in the header, the rest in the DIFAT chain.
  const fatSectors: number[] = [];
  for (let i = 0; i < 109 && fatSectors.length < numFat; i++) fatSectors.push(u32le(head, 0x4c + i * 4));
  for (let d = 0; d < numDifat && fatSectors.length < numFat && difatSector < ENDOFCHAIN; d++) {
    const s = await readSector(difatSector);
    if (s.length < sectorSize) break;
    for (let i = 0; i < perSector - 1 && fatSectors.length < numFat; i++) fatSectors.push(u32le(s, i * 4));
    difatSector = u32le(s, sectorSize - 4);
  }

  const fatCache = new Map<number, Uint8Array>();
  const nextSector = async (sid: number): Promise<number> => {
    const fatIndex = Math.floor(sid / perSector);
    const fatSid = fatSectors[fatIndex];
    if (fatSid === undefined || fatSid >= ENDOFCHAIN) return ENDOFCHAIN;
    let fat = fatCache.get(fatIndex);
    if (!fat) {
      fat = await readSector(fatSid);
      fatCache.set(fatIndex, fat);
    }
    return u32le(fat, (sid % perSector) * 4);
  };

  const names: string[] = [];
  let rootClsid = '';
  const seen = new Set<number>();
  let sid = firstDir;
  let entryIndex = 0;
  for (let n = 0; n < MAX_DIR_SECTORS && sid < ENDOFCHAIN && !seen.has(sid); n++) {
    seen.add(sid);
    const sector = await readSector(sid);
    if (sector.length < sectorSize) break;
    for (let e = 0; e + 128 <= sectorSize; e += 128, entryIndex++) {
      const nameLen = u16le(sector, e + 0x40);
      const type = sector[e + 0x42] ?? 0;
      if (type === 0) continue;
      const name = nameLen >= 2 && nameLen <= 64 ? utf16le(sector, e, e + nameLen - 2) : '';
      if (entryIndex === 0 && type === 5) {
        rootClsid = formatClsid(sector, e + 0x50);
      } else if (name) {
        names.push(name);
      }
    }
    sid = await nextSector(sid);
  }
  if (!rootClsid) return undefined;

  let msiKind = MSI_CLSIDS[rootClsid];
  // MSI table streams have compressed names that start with U+4840.
  if (!msiKind && names.some((n) => n.charCodeAt(0) === 0x4840)) msiKind = 'installer';

  return { rootClsid, names, msiKind, documentKind: msiKind ? undefined : documentKind(names) };
}

function documentKind(names: string[]): string | undefined {
  const set = new Set(names);
  if (set.has('WordDocument')) return 'Word 97-2003 document';
  if (set.has('Workbook') || set.has('Book')) return 'Excel 97-2003 workbook';
  if (set.has('PowerPoint Document')) return 'PowerPoint 97-2003 presentation';
  if (set.has('VisioDocument')) return 'Visio drawing';
  if (names.some((n) => n.startsWith('__substg1.0_'))) return 'Outlook message';
  if (set.has('EncryptedPackage')) return 'encrypted Office document';
  return undefined;
}
