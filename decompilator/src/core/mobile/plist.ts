import { UserError } from '../types.js';
import { matchAt, u16be } from '../util/bytes.js';

/**
 * Apple property lists: binary ("bplist00") to a value tree and back out as the XML form
 * people can read, plus a small reader for the keys of an XML Info.plist.
 *
 * Binary format: CoreFoundation's CFBinaryPList.c (APSL), as documented in its comments.
 */

export type PlistNode =
  | { t: 'null' }
  | { t: 'bool'; v: boolean }
  | { t: 'int'; v: bigint }
  | { t: 'real'; v: number }
  | { t: 'date'; v: Date }
  | { t: 'data'; v: Uint8Array }
  | { t: 'string'; v: string }
  | { t: 'uid'; v: number }
  | { t: 'array'; v: PlistNode[] }
  | { t: 'set'; v: PlistNode[] }
  | { t: 'dict'; v: [string, PlistNode][] };

export class PlistError extends UserError {}

/** Seconds between 1970-01-01 and 2001-01-01, the epoch of plist dates. */
const APPLE_EPOCH = 978307200;
/** Nodes one document may expand to (shared references are expanded every time). */
const MAX_NODES = 2_000_000;
const MAX_DEPTH = 512;

export function isBinaryPlist(bytes: Uint8Array): boolean {
  return matchAt(bytes, 0, 'bplist00');
}

function uintBE(b: Uint8Array, o: number, n: number): number {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + (b[o + i] ?? 0);
  return v;
}

export function parseBinaryPlist(b: Uint8Array): PlistNode {
  if (!isBinaryPlist(b) || b.length < 40) throw new PlistError('This is not a binary property list.');
  const t = b.length - 32;
  const offsetSize = b[t + 6] ?? 0;
  const refSize = b[t + 7] ?? 0;
  const numObjects = uintBE(b, t + 8, 8);
  const topObject = uintBE(b, t + 16, 8);
  const tableOffset = uintBE(b, t + 24, 8);
  if (offsetSize < 1 || offsetSize > 8 || refSize < 1 || refSize > 8) throw new PlistError('The property list trailer is damaged.');
  if (numObjects < 1 || topObject >= numObjects || tableOffset < 8 || tableOffset + numObjects * offsetSize > t) {
    throw new PlistError('The property list offset table lies outside the file.');
  }
  let nodes = 0;
  const active = new Set<number>();

  const offsetOf = (ref: number): number => {
    if (ref >= numObjects) throw new PlistError(`The property list refers to object ${ref} of ${numObjects}.`);
    const o = uintBE(b, tableOffset + ref * offsetSize, offsetSize);
    if (o < 8 || o >= tableOffset) throw new PlistError('The property list points outside its object area.');
    return o;
  };

  /** Length that follows a marker: the low nibble, or an integer object when it is 0xF. */
  const lengthAt = (o: number, nibble: number): { count: number; start: number } => {
    if (nibble !== 0xf) return { count: nibble, start: o + 1 };
    const m = b[o + 1] ?? 0;
    if (m >> 4 !== 0x1) throw new PlistError('The property list has a damaged length field.');
    const n = 1 << (m & 0xf);
    if (n > 8) throw new PlistError('The property list declares an impossible length.');
    return { count: uintBE(b, o + 2, n), start: o + 2 + n };
  };

  const need = (start: number, len: number): void => {
    if (len < 0 || start + len > tableOffset) throw new PlistError('A property list object runs past its data.');
  };

  const refs = (start: number, count: number): number[] => {
    need(start, count * refSize);
    const out: number[] = [];
    for (let i = 0; i < count; i++) out.push(uintBE(b, start + i * refSize, refSize));
    return out;
  };

  const read = (ref: number, depth: number): PlistNode => {
    if (++nodes > MAX_NODES) throw new PlistError(`The property list expands to more than ${MAX_NODES} values.`);
    if (depth > MAX_DEPTH) throw new PlistError('The property list is nested too deeply.');
    if (active.has(ref)) throw new PlistError('The property list contains itself (a reference cycle).');
    const o = offsetOf(ref);
    const marker = b[o] ?? 0;
    const hi = marker >> 4;
    const lo = marker & 0xf;
    switch (hi) {
      case 0x0:
        if (marker === 0x08) return { t: 'bool', v: false };
        if (marker === 0x09) return { t: 'bool', v: true };
        return { t: 'null' };
      case 0x1: {
        const n = 1 << lo;
        need(o + 1, n);
        if (n > 16) throw new PlistError('The property list has an integer wider than 128 bits.');
        let v = 0n;
        for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(b[o + 1 + i] ?? 0);
        // 8-byte integers are signed; 16-byte ones hold a 64-bit value sign-extended.
        if (n === 8) v = BigInt.asIntN(64, v);
        if (n === 16) v = BigInt.asIntN(64, v & 0xffffffffffffffffn);
        return { t: 'int', v };
      }
      case 0x2: {
        const n = 1 << lo;
        need(o + 1, n);
        const dv = new DataView(b.buffer, b.byteOffset + o + 1, n);
        if (n === 4) return { t: 'real', v: dv.getFloat32(0, false) };
        if (n === 8) return { t: 'real', v: dv.getFloat64(0, false) };
        throw new PlistError(`The property list has a ${n}-byte real number.`);
      }
      case 0x3: {
        need(o + 1, 8);
        const secs = new DataView(b.buffer, b.byteOffset + o + 1, 8).getFloat64(0, false);
        return { t: 'date', v: new Date((secs + APPLE_EPOCH) * 1000) };
      }
      case 0x4: {
        const { count, start } = lengthAt(o, lo);
        need(start, count);
        return { t: 'data', v: b.subarray(start, start + count) };
      }
      case 0x5: {
        const { count, start } = lengthAt(o, lo);
        need(start, count);
        return { t: 'string', v: Buffer.from(b.buffer, b.byteOffset + start, count).toString('latin1') };
      }
      case 0x6: {
        const { count, start } = lengthAt(o, lo);
        need(start, count * 2);
        let s = '';
        for (let i = 0; i < count; i++) s += String.fromCharCode(u16be(b, start + i * 2));
        return { t: 'string', v: s };
      }
      case 0x7: {
        const { count, start } = lengthAt(o, lo);
        need(start, count);
        return { t: 'string', v: Buffer.from(b.buffer, b.byteOffset + start, count).toString('utf8') };
      }
      case 0x8: {
        need(o + 1, lo + 1);
        return { t: 'uid', v: uintBE(b, o + 1, lo + 1) };
      }
      case 0xa:
      case 0xc: {
        const { count, start } = lengthAt(o, lo);
        const items = refs(start, count);
        active.add(ref);
        const v = items.map((r) => read(r, depth + 1));
        active.delete(ref);
        return { t: hi === 0xa ? 'array' : 'set', v };
      }
      case 0xd: {
        const { count, start } = lengthAt(o, lo);
        const keys = refs(start, count);
        const values = refs(start + count * refSize, count);
        active.add(ref);
        const v: [string, PlistNode][] = [];
        for (let i = 0; i < count; i++) {
          const k = read(keys[i] as number, depth + 1);
          v.push([keyText(k), read(values[i] as number, depth + 1)]);
        }
        active.delete(ref);
        return { t: 'dict', v };
      }
      default:
        throw new PlistError(`The property list has an object of unknown type 0x${marker.toString(16)}.`);
    }
  };
  return read(topObject, 0);
}

function keyText(k: PlistNode): string {
  switch (k.t) {
    case 'string':
      return k.v;
    case 'int':
      return k.v.toString();
    case 'real':
      return String(k.v);
    case 'bool':
      return String(k.v);
    default:
      return `(${k.t} key)`;
  }
}

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function realText(v: number): string {
  if (Number.isNaN(v)) return 'nan';
  if (v === Infinity) return '+infinity';
  if (v === -Infinity) return '-infinity';
  return String(v);
}

function dateText(d: Date): string {
  return Number.isNaN(d.getTime()) ? '0001-01-01T00:00:00Z' : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The XML form Apple's tools write (`plutil -convert xml1`). */
export function plistToXml(root: PlistNode): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
  ];
  const emit = (n: PlistNode, indent: string): void => {
    switch (n.t) {
      case 'null':
        lines.push(`${indent}<string>$null</string>`);
        return;
      case 'bool':
        lines.push(`${indent}<${n.v ? 'true' : 'false'}/>`);
        return;
      case 'int':
        lines.push(`${indent}<integer>${n.v.toString()}</integer>`);
        return;
      case 'real':
        lines.push(`${indent}<real>${realText(n.v)}</real>`);
        return;
      case 'date':
        lines.push(`${indent}<date>${dateText(n.v)}</date>`);
        return;
      case 'data': {
        const b64 = Buffer.from(n.v.buffer, n.v.byteOffset, n.v.byteLength).toString('base64');
        if (b64.length <= 68) {
          lines.push(`${indent}<data>${b64}</data>`);
          return;
        }
        lines.push(`${indent}<data>`);
        for (let i = 0; i < b64.length; i += 68) lines.push(`${indent}${b64.slice(i, i + 68)}`);
        lines.push(`${indent}</data>`);
        return;
      }
      case 'string':
        lines.push(`${indent}<string>${esc(n.v)}</string>`);
        return;
      case 'uid':
        lines.push(`${indent}<dict>`, `${indent}\t<key>CF$UID</key>`, `${indent}\t<integer>${n.v}</integer>`, `${indent}</dict>`);
        return;
      case 'array':
      case 'set':
        if (n.v.length === 0) {
          lines.push(`${indent}<array/>`);
          return;
        }
        lines.push(`${indent}<array>`);
        for (const item of n.v) emit(item, `${indent}\t`);
        lines.push(`${indent}</array>`);
        return;
      case 'dict':
        if (n.v.length === 0) {
          lines.push(`${indent}<dict/>`);
          return;
        }
        lines.push(`${indent}<dict>`);
        for (const [k, v] of n.v) {
          lines.push(`${indent}\t<key>${esc(k)}</key>`);
          emit(v, `${indent}\t`);
        }
        lines.push(`${indent}</dict>`);
        return;
    }
  };
  emit(root, '');
  lines.push('</plist>', '');
  return lines.join('\n');
}

/** Top-level string, number and boolean values of a plist dictionary, binary or XML. */
export function plistTopLevel(bytes: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  if (isBinaryPlist(bytes)) {
    const root = parseBinaryPlist(bytes);
    if (root.t !== 'dict') return out;
    for (const [k, v] of root.v) {
      if (v.t === 'string') out.set(k, v.v);
      else if (v.t === 'int') out.set(k, v.v.toString());
      else if (v.t === 'real') out.set(k, String(v.v));
      else if (v.t === 'bool') out.set(k, String(v.v));
    }
    return out;
  }
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 4 * 1024 * 1024)).toString('utf8');
  // Only the outermost dictionary: drop nested ones first.
  const body = /<plist[^>]*>\s*<dict>([\s\S]*)<\/dict>\s*<\/plist>/.exec(text)?.[1] ?? '';
  let flat = body;
  for (let i = 0; i < 64 && /<(dict|array)>[\s\S]*?<\/\1>/.test(flat); i++) flat = flat.replace(/<(dict|array)>(?:(?!<(?:dict|array)>)[\s\S])*?<\/\1>/g, '<nested/>');
  const re = /<key>([^<]*)<\/key>\s*(?:<(string|integer|real)>([^<]*)<\/\2>|<(true|false)\s*\/>)/g;
  for (let m = re.exec(flat); m; m = re.exec(flat)) {
    const key = unescapeXml(m[1] ?? '');
    out.set(key, m[4] ?? unescapeXml(m[3] ?? ''));
  }
  return out;
}

function unescapeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d: string) => codePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => codePoint(Number.parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function codePoint(n: number): string {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '�';
}
