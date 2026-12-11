import { RELEASE_MAGIC, pycHeaderSize, pythonVersionFromMagic } from '../detect/pyc.js';
import type { PyVersion } from './marshal.js';

/**
 * .pyc headers: reading them, and rebuilding them for bytecode that was stored
 * without one (PyInstaller, py2exe and cx_Freeze keep bare marshal data).
 *
 *   Python 1.x-3.2:  magic(4) mtime(4)                     8 bytes
 *   Python 3.3-3.6:  magic(4) mtime(4) source size(4)      12 bytes
 *   Python 3.7+:     magic(4) flags(4) mtime+size or hash  16 bytes (PEP 552)
 */

export function parseVersion(text: string | undefined): PyVersion | undefined {
  const m = /^(\d+)\.(\d+)/.exec(text ?? '');
  if (!m) return undefined;
  return { major: Number(m[1]), minor: Number(m[2]) };
}

export function versionText(v: PyVersion): string {
  return `${v.major}.${v.minor}`;
}

/** PyInstaller's cookie stores the version as 27, 36 (old) or 308, 312 (new). */
export function versionFromPyvers(pyvers: number): PyVersion | undefined {
  if (pyvers >= 100 && pyvers < 1000) return { major: Math.floor(pyvers / 100), minor: pyvers % 100 };
  if (pyvers >= 10 && pyvers < 100) return { major: Math.floor(pyvers / 10), minor: pyvers % 10 };
  return undefined;
}

export interface PycHeader {
  /** The 16-bit magic number. */
  magic: number;
  version: PyVersion | undefined;
  /** Where the marshal data starts. */
  size: number;
  /** PEP 552: checked against a source hash instead of a timestamp. */
  hashBased: boolean;
}

/** The header of a .pyc file, when the bytes start with one ("\r\n" after a known magic). */
export function readPycHeader(b: Uint8Array): PycHeader | undefined {
  if (b.length < 8 || b[2] !== 0x0d || b[3] !== 0x0a) return undefined;
  const magic = (b[0] ?? 0) | ((b[1] ?? 0) << 8);
  const text = pythonVersionFromMagic(magic);
  if (!text) return undefined;
  const size = pycHeaderSize(text);
  if (b.length < size) return undefined;
  const hashBased = size === 16 && ((b[4] ?? 0) & 1) === 1;
  return { magic, version: parseVersion(text), size, hashBased };
}

/** The magic of a version's final release, which its .pyc files carry. */
export function releaseMagic(v: PyVersion): number | undefined {
  return RELEASE_MAGIC[versionText(v)];
}

export function headerSize(v: PyVersion): number {
  return pycHeaderSize(versionText(v));
}

/**
 * A complete .pyc: header (the given magic, zero timestamp and size, or flags 0 from
 * 3.7) followed by the marshal data. Python accepts it like any other .pyc.
 */
export function buildPyc(magic: number, v: PyVersion, marshal: Uint8Array): Uint8Array {
  const size = headerSize(v);
  const out = new Uint8Array(size + marshal.length);
  out[0] = magic & 0xff;
  out[1] = (magic >> 8) & 0xff;
  out[2] = 0x0d;
  out[3] = 0x0a;
  out.set(marshal, size);
  return out;
}

/**
 * The magic numbers pycdc accepts (pyc_module.h at the pinned commit): one per
 * version, plus the 3.5.3 variant. A .pyc with a pre-release magic is handed to it
 * with the release magic of its version.
 */
const PYCDC_MAGIC: Readonly<Record<string, number>> = {
  '1.5': 0x4e99,
  '1.6': 0xc4fc,
  '2.0': 0xc687,
  '2.1': 0xeb2a,
  '2.2': 0xed2d,
  '2.3': 0xf23b,
  '2.4': 0xf26d,
  '2.5': 0xf2b3,
  '2.6': 0xf2d1,
  '2.7': 0xf303,
  '3.0': 0x0c3a,
  '3.1': 0x0c4e,
  '3.2': 0x0c6c,
  '3.3': 0x0c9e,
  '3.4': 0x0cee,
  '3.5': 0x0d16,
  '3.6': 0x0d33,
  '3.7': 0x0d42,
  '3.8': 0x0d55,
  '3.9': 0x0d61,
  '3.10': 0x0d6f,
  '3.11': 0x0da7,
  '3.12': 0x0dcb,
  '3.13': 0x0df3,
};

/** The magic to give pycdc for this version, or undefined when pycdc cannot read it. */
export function pycdcMagic(v: PyVersion, original?: number): number | undefined {
  const known = PYCDC_MAGIC[versionText(v)];
  if (known === undefined) return undefined;
  // 3.5.2 and later changed one opcode; pycdc knows both.
  if (v.major === 3 && v.minor === 5 && original === 3351) return 0x0d17;
  return known;
}

export type Quality = 'good' | 'fair' | 'weak' | 'none';

/**
 * How well pycdc does for a version, in plain words. Honest by design: pycdc was
 * written for Python 2 and early Python 3; every version from 3.9 adds bytecode it
 * only partly understands, and 3.14 is not supported at all.
 */
export function pycdcQuality(v: PyVersion): { quality: Quality; note: string } {
  const text = versionText(v);
  if (v.major < 3 || (v.major === 3 && v.minor <= 8)) {
    return { quality: 'good', note: `pycdc handles Python ${text} well; most code comes back as readable source.` };
  }
  if (v.major === 3 && v.minor <= 10) {
    return {
      quality: 'fair',
      note: `pycdc's support for Python ${text} is fair: most code comes back, but some constructs (with, try/finally, comprehensions, match) can be missing or wrong.`,
    };
  }
  if (PYCDC_MAGIC[text] !== undefined) {
    return {
      quality: 'weak',
      note: `pycdc's support for Python ${text} is weak: names, classes, function signatures and simple code come back, but many function bodies are incomplete. The disassembly beside each file is exact; read it where the source looks wrong.`,
    };
  }
  return {
    quality: 'none',
    note: `pycdc cannot read Python ${text} bytecode yet. Only an outline (functions, classes, names and constants) is shown.`,
  };
}
