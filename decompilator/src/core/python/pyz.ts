import { createDecipheriv } from 'node:crypto';
import * as zlib from 'node:zlib';
import type { ByteSource } from '../detect/source.js';
import { matchAt, u32be } from '../util/bytes.js';
import { MarshalError, loadCode, loads, pyNumber, pySequence, pyText, type PyCode, type PyObject, type PyVersion } from './marshal.js';
import { parseVersion, readPycHeader } from './pyc.js';
import { pythonVersionFromMagic } from '../detect/pyc.js';

/**
 * PyInstaller's PYZ archive: the program's Python modules, each one zlib-compressed
 * marshal data (a code object without a .pyc header).
 *
 *   "PYZ\0", the 4-byte .pyc magic of the Python that built it, TOC offset (big-endian),
 *   entries, TOC (marshal: a list of (name, (type, offset, length)), or a dict in old versions)
 *
 * Types: 0 module, 1 package (its __init__), 2 data, 3 namespace package.
 *
 * PyInstaller 3.0 to 5.x could encrypt every entry with AES-128 (`--key`): 16 bytes of
 * IV, then the encrypted zlib stream; CFB-8 with pycryptodome up to 3.x, CTR with
 * tinyaes from 4.0. The key is not secret: it travels in the same file, as the
 * module `pyimod00_crypto_key` (`key = '...'`), padded with "0" on the left or cut
 * to 16 characters. PyInstaller 6 removed the option.
 */

export const PYZ_MAGIC = 'PYZ\u0000';

export const PYZ_MODULE = 0;
export const PYZ_PACKAGE = 1;
export const PYZ_DATA = 2;
export const PYZ_NAMESPACE = 3;

export interface PyzEntry {
  name: string;
  /** 0 module, 1 package, 2 data, 3 namespace package. */
  type: number;
  offset: number;
  length: number;
}

export interface Pyz {
  /** The 16-bit .pyc magic of the Python that built the archive. */
  magic: number;
  version: PyVersion | undefined;
  entries: PyzEntry[];
  problems: string[];
}

export class PyzError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PyzError';
  }
}

export function isPyz(head: Uint8Array): boolean {
  return matchAt(head, 0, PYZ_MAGIC) && head[6] === 0x0d && head[7] === 0x0a;
}

/** Read the header and table of contents. `fallback` is used when the magic is unknown. */
export async function readPyz(src: ByteSource, fallback?: PyVersion): Promise<Pyz> {
  const head = await src.read(0, 12);
  if (!matchAt(head, 0, PYZ_MAGIC)) throw new PyzError('This is not a PYZ archive ("PYZ\\0" is missing).');
  const magic = (head[4] ?? 0) | ((head[5] ?? 0) << 8);
  const version = parseVersion(pythonVersionFromMagic(magic)) ?? fallback;
  if (!version) throw new PyzError(`The PYZ archive was built by a Python with the unknown magic number ${magic}.`);
  const tocOffset = u32be(head, 8);
  if (tocOffset < 12 || tocOffset >= src.size) throw new PyzError('The PYZ table of contents is outside the archive.');
  const tocBytes = await src.read(tocOffset, src.size - tocOffset);
  let toc: PyObject;
  try {
    toc = loads(tocBytes, version);
  } catch (err) {
    throw new PyzError(`The PYZ table of contents cannot be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  let pairs: [PyObject | undefined, PyObject | undefined][];
  if (toc.t === 'dict') {
    pairs = toc.entries.map(([k, v]): [PyObject, PyObject] => [k, v]);
  } else {
    const list = pySequence(toc);
    if (!list) throw new PyzError(`The PYZ table of contents is a ${toc.t}, not a list.`);
    pairs = list.map((item): [PyObject | undefined, PyObject | undefined] => {
      const kv = pySequence(item);
      return [kv?.[0], kv?.[1]];
    });
  }
  const entries: PyzEntry[] = [];
  const problems: string[] = [];
  for (const [k, v] of pairs) {
    const name = pyText(k);
    const fields = pySequence(v);
    const first = fields?.[0];
    const type = pyNumber(first) ?? (first?.t === 'bool' ? Number(first.v) : undefined);
    const offset = pyNumber(fields?.[1]);
    const length = pyNumber(fields?.[2]);
    if (name === undefined || type === undefined || offset === undefined || length === undefined) {
      problems.push(`A table-of-contents entry of the PYZ archive is malformed${name ? ` ("${name}")` : ''}.`);
      continue;
    }
    if (offset < 0 || length < 0 || offset + length > tocOffset) {
      problems.push(`"${name}" points outside the PYZ archive and was skipped.`);
      continue;
    }
    entries.push({ name, type, offset, length });
  }
  return { magic, version, entries, problems };
}

export type PyzContent =
  | { ok: true; data: Uint8Array; decrypted: boolean }
  | { ok: false; encrypted: boolean; reason: string };

/** zlib streams start with 0x78 and a header whose 16-bit value is a multiple of 31. */
function looksZlib(b: Uint8Array): boolean {
  const cmf = b[0] ?? 0;
  const flg = b[1] ?? 0;
  return (cmf & 0x0f) === 8 && (cmf >> 4) <= 7 && ((cmf << 8) | flg) % 31 === 0;
}

function inflate(b: Uint8Array, maxBytes: number): Uint8Array | undefined {
  try {
    return new Uint8Array(zlib.inflateSync(b, { maxOutputLength: maxBytes }));
  } catch {
    return undefined;
  }
}

/** An entry's unpacked bytes: marshal data for modules, the file itself for data entries. */
export async function readPyzEntry(src: ByteSource, entry: PyzEntry, key: PyzKey | undefined, maxBytes = 256 * 1024 * 1024): Promise<PyzContent> {
  const raw = await src.read(entry.offset, entry.length);
  if (raw.length < entry.length) return { ok: false, encrypted: false, reason: 'the entry is cut off' };
  if (entry.length === 0) return { ok: true, data: raw, decrypted: false };
  if (looksZlib(raw)) {
    const data = inflate(raw, maxBytes);
    if (data) return { ok: true, data, decrypted: false };
  }
  if (!key) {
    return { ok: false, encrypted: true, reason: 'the entry is encrypted (PyInstaller --key) and the key is not in the archive' };
  }
  const data = key.decrypt(raw, maxBytes);
  if (data) return { ok: true, data, decrypted: true };
  return { ok: false, encrypted: true, reason: 'the entry is encrypted and the key found in the archive does not open it' };
}

// ---------------------------------------------------------------------------
// Encryption (PyInstaller 3.0 to 5.x)
// ---------------------------------------------------------------------------

export interface PyzKey {
  /** The key as PyInstaller uses it: 16 characters. */
  readonly key: string;
  /** Learned on the first entry that opens. */
  mode: 'aes-128-ctr' | 'aes-128-cfb8' | undefined;
  decrypt(data: Uint8Array, maxBytes: number): Uint8Array | undefined;
}

/** PyInstaller pads a short key with "0" on the left (str.zfill) and cuts a long one. */
export function normalizeKey(key: string): string {
  return key.length >= 16 ? key.slice(0, 16) : key.padStart(16, '0');
}

export function pyzKey(rawKey: string): PyzKey {
  const key = normalizeKey(rawKey);
  const keyBytes = Buffer.from(key, 'utf8').subarray(0, 16);
  const k: PyzKey = {
    key,
    mode: undefined,
    decrypt(data, maxBytes) {
      if (data.length <= 16 || keyBytes.length !== 16) return undefined;
      const iv = data.subarray(0, 16);
      const body = data.subarray(16);
      for (const mode of k.mode ? [k.mode] : (['aes-128-ctr', 'aes-128-cfb8'] as const)) {
        try {
          const d = createDecipheriv(mode, keyBytes, iv);
          const plain = new Uint8Array(Buffer.concat([d.update(body), d.final()]));
          if (!looksZlib(plain)) continue;
          const out = inflate(plain, maxBytes);
          if (out) {
            k.mode = mode;
            return out;
          }
        } catch {
          // try the other mode
        }
      }
      return undefined;
    },
  };
  return k;
}

/**
 * The key from the `pyimod00_crypto_key` module (`key = '...'`): its first string
 * constant. `data` may carry a .pyc header (PyInstaller before 5.3) or not.
 */
export function keyFromModule(data: Uint8Array, version: PyVersion): string | undefined {
  const header = readPycHeader(data);
  let code: PyCode;
  try {
    code = loadCode(header ? data.subarray(header.size) : data, version);
  } catch (err) {
    if (err instanceof MarshalError) return undefined;
    throw err;
  }
  for (const c of code.consts) {
    const s = c.t === 'str' || c.t === 'bytes' ? pyText(c) : undefined;
    if (s) return s;
  }
  return undefined;
}
