import { has, u16le, u32le, utf16le, utf8 } from '../util/bytes.js';
import { UserError } from '../types.js';

/**
 * Decoder for Android binary XML (AXML), the format of AndroidManifest.xml inside an
 * APK. Produces readable XML text. Resource references cannot be resolved without
 * resources.arsc, so they print as @0x7F010001 (and @android:0x... for framework ids).
 */

export class AxmlError extends UserError {}

const RES_STRING_POOL = 0x0001;
const RES_XML = 0x0003;
const RES_XML_START_NAMESPACE = 0x0100;
const RES_XML_END_NAMESPACE = 0x0101;
const RES_XML_START_ELEMENT = 0x0102;
const RES_XML_END_ELEMENT = 0x0103;
const RES_XML_CDATA = 0x0104;
const RES_XML_RESOURCE_MAP = 0x0180;
const NO_INDEX = 0xffffffff;
const UTF8_FLAG = 1 << 8;

const ANDROID_NS = 'http://schemas.android.com/apk/res/android';

/** Common android: attribute ids, used when an obfuscator has blanked the names. */
const ANDROID_ATTRS: Record<number, string> = {
  0x01010000: 'theme',
  0x01010001: 'label',
  0x01010002: 'icon',
  0x01010003: 'name',
  0x01010006: 'permission',
  0x0101000c: 'process',
  0x0101000f: 'debuggable',
  0x01010010: 'exported',
  0x01010018: 'authorities',
  0x0101001d: 'screenOrientation',
  0x0101001f: 'configChanges',
  0x01010020: 'description',
  0x01010024: 'value',
  0x01010025: 'resource',
  0x0101002b: 'host',
  0x01010027: 'scheme',
  0x0101002a: 'mimeType',
  0x0101020c: 'minSdkVersion',
  0x0101021b: 'versionCode',
  0x0101021c: 'versionName',
  0x01010270: 'targetSdkVersion',
  0x01010271: 'maxSdkVersion',
  0x01010280: 'allowBackup',
  0x0101028e: 'installLocation',
  0x010102b7: 'required',
  0x010102d3: 'largeHeap',
  0x01010473: 'roundIcon',
  0x01010490: 'compileSdkVersion',
  0x01010491: 'compileSdkVersionCodename',
  0x010104ea: 'supportsRtl',
  0x0101054c: 'usesCleartextTraffic',
  0x01010572: 'appComponentFactory',
  0x0101057a: 'requestLegacyExternalStorage',
};

export function isBinaryXml(b: Uint8Array): boolean {
  return b.length >= 8 && u16le(b, 0) === RES_XML && u16le(b, 2) === 8;
}

function readStringPool(b: Uint8Array, off: number, chunkSize: number): string[] {
  const count = u32le(b, off + 8);
  const flags = u32le(b, off + 16);
  const stringsStart = u32le(b, off + 20);
  const headerSize = u16le(b, off + 2);
  if (count > 1_000_000) throw new AxmlError('Binary XML string pool is implausibly large.');
  const end = off + chunkSize;
  const isUtf8 = (flags & UTF8_FLAG) !== 0;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const rel = u32le(b, off + headerSize + i * 4);
    let p = off + stringsStart + rel;
    if (p >= end) {
      out.push('');
      continue;
    }
    if (isUtf8) {
      // UTF-16 length (skipped), then UTF-8 byte length; each 1 or 2 bytes.
      p += (b[p] ?? 0) & 0x80 ? 2 : 1;
      let len = b[p] ?? 0;
      if (len & 0x80) {
        len = ((len & 0x7f) << 8) | (b[p + 1] ?? 0);
        p += 2;
      } else {
        p += 1;
      }
      out.push(utf8(b, p, Math.min(end, p + len)));
    } else {
      let len = u16le(b, p);
      if (len & 0x8000) {
        len = ((len & 0x7fff) << 16) | u16le(b, p + 2);
        p += 4;
      } else {
        p += 2;
      }
      out.push(utf16le(b, p, Math.min(end, p + len * 2)));
    }
  }
  return out;
}

function hex8(n: number): string {
  return (n >>> 0).toString(16).toUpperCase().padStart(8, '0');
}

function trimNumber(v: number): string {
  return String(Number(v.toFixed(4)));
}

function complexToFloat(data: number): number {
  const mantissa = (data & 0xffffff00) | 0;
  const radix = (data >> 4) & 3;
  const mult = [1 / 256, 1 / 32768, 1 / 8388608, 1 / 2147483648][radix] ?? 1;
  return mantissa * mult;
}

export function formatTypedValue(dataType: number, data: number, strings: readonly string[]): string {
  switch (dataType) {
    case 0x00:
      return data === 1 ? '@empty' : '@null';
    case 0x01:
      return data === 0 ? '@null' : `@${data >>> 24 === 0x01 ? 'android:' : ''}0x${hex8(data)}`;
    case 0x02:
      return `?${data >>> 24 === 0x01 ? 'android:' : ''}0x${hex8(data)}`;
    case 0x03:
      return strings[data] ?? '';
    case 0x04: {
      const view = new DataView(new ArrayBuffer(4));
      view.setUint32(0, data >>> 0);
      return trimNumber(view.getFloat32(0));
    }
    case 0x05:
      return `${trimNumber(complexToFloat(data))}${['px', 'dp', 'sp', 'pt', 'in', 'mm'][data & 0xf] ?? ''}`;
    case 0x06:
      return `${trimNumber(complexToFloat(data) * 100)}${['%', '%p'][data & 0xf] ?? ''}`;
    case 0x07:
      return `@dynamic:0x${hex8(data)}`;
    case 0x10:
      return String(data | 0);
    case 0x11:
      return `0x${(data >>> 0).toString(16)}`;
    case 0x12:
      return data !== 0 ? 'true' : 'false';
    case 0x1c:
      return `#${hex8(data)}`;
    case 0x1d:
      return `#${hex8(data).slice(2)}`;
    case 0x1e:
      return `#${hex8(data).slice(4)}`;
    case 0x1f:
      return `#${hex8(data).slice(5)}`;
    default:
      return `(type 0x${dataType.toString(16)}) 0x${hex8(data)}`;
  }
}

export function escapeXml(s: string): string {
  let out = '';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === '"') out += '&quot;';
    else if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) out += `&#x${c.toString(16)};`;
    else out += ch;
  }
  return out;
}

/** Decode Android binary XML to text. Throws AxmlError on malformed input. */
export function decodeAxml(b: Uint8Array): string {
  if (!isBinaryXml(b)) throw new AxmlError('Not Android binary XML (wrong header).');
  const end = Math.min(b.length, u32le(b, 4) || b.length);
  let strings: string[] = [];
  let resourceIds: number[] = [];
  const uriToPrefix = new Map<string, string>();
  const pendingNs: { prefix: string; uri: string }[] = [];
  const lines: string[] = ['<?xml version="1.0" encoding="utf-8"?>'];
  let depth = 0;
  let openTag: string | undefined;
  const closeNames: string[] = [];

  const str = (i: number): string => (i === NO_INDEX ? '' : (strings[i] ?? ''));
  const flushOpen = (): void => {
    if (openTag !== undefined) {
      lines.push(`${openTag}>`);
      openTag = undefined;
    }
  };
  const attrName = (nsIdx: number, nameIdx: number): string => {
    let name = str(nameIdx);
    if (!name) {
      const id = resourceIds[nameIdx];
      name = id !== undefined ? (ANDROID_ATTRS[id] ?? `attr_0x${hex8(id)}`) : `attr${nameIdx}`;
    }
    const uri = str(nsIdx);
    if (!uri) return name;
    const prefix = uriToPrefix.get(uri) ?? (uri === ANDROID_NS ? 'android' : undefined);
    return prefix ? `${prefix}:${name}` : name;
  };

  let off = u16le(b, 2);
  while (off + 8 <= end) {
    const type = u16le(b, off);
    const headerSize = u16le(b, off + 2);
    const size = u32le(b, off + 4);
    if (size < 8 || headerSize < 8 || headerSize > size || off + size > end) {
      throw new AxmlError(`Damaged binary XML: bad chunk at offset ${off}.`);
    }
    switch (type) {
      case RES_STRING_POOL:
        strings = readStringPool(b, off, size);
        break;
      case RES_XML_RESOURCE_MAP: {
        resourceIds = [];
        for (let p = off + headerSize; p + 4 <= off + size; p += 4) resourceIds.push(u32le(b, p));
        break;
      }
      case RES_XML_START_NAMESPACE: {
        const prefix = str(u32le(b, off + 16));
        const uri = str(u32le(b, off + 20));
        uriToPrefix.set(uri, prefix);
        pendingNs.push({ prefix, uri });
        break;
      }
      case RES_XML_END_NAMESPACE:
        break;
      case RES_XML_START_ELEMENT: {
        flushOpen();
        const ext = off + headerSize;
        if (!has(b, ext, 20)) throw new AxmlError(`Damaged binary XML: short element at offset ${off}.`);
        const ns = u32le(b, ext);
        const name = str(u32le(b, ext + 4));
        const attrStart = u16le(b, ext + 8);
        const attrSize = u16le(b, ext + 10) || 20;
        const attrCount = u16le(b, ext + 12);
        const nsPrefix = ns !== NO_INDEX ? uriToPrefix.get(str(ns)) : undefined;
        const tag = nsPrefix ? `${nsPrefix}:${name}` : name;
        const parts: string[] = [];
        for (const { prefix, uri } of pendingNs.splice(0)) {
          parts.push(`xmlns${prefix ? `:${prefix}` : ''}="${escapeXml(uri)}"`);
        }
        for (let i = 0; i < attrCount; i++) {
          const a = ext + attrStart + i * attrSize;
          if (a + 20 > off + size) throw new AxmlError(`Damaged binary XML: attribute outside its element at offset ${off}.`);
          const aName = attrName(u32le(b, a), u32le(b, a + 4));
          const raw = u32le(b, a + 8);
          const dataType = b[a + 15] ?? 0;
          const data = u32le(b, a + 16);
          const value = raw !== NO_INDEX && dataType === 0x03 ? str(raw) : formatTypedValue(dataType, data, strings);
          parts.push(`${aName}="${escapeXml(value)}"`);
        }
        const indent = '    '.repeat(depth);
        openTag = parts.length > 0 ? `${indent}<${tag}\n${parts.map((p) => `${indent}    ${p}`).join('\n')}` : `${indent}<${tag}`;
        // Single-attribute elements read better on one line.
        if (parts.length === 1) openTag = `${indent}<${tag} ${parts[0] ?? ''}`;
        depth++;
        closeNames.push(tag);
        break;
      }
      case RES_XML_END_ELEMENT: {
        depth = Math.max(0, depth - 1);
        const tag = closeNames.pop() ?? str(u32le(b, off + headerSize + 4));
        if (openTag !== undefined) {
          lines.push(`${openTag} />`);
          openTag = undefined;
        } else {
          lines.push(`${'    '.repeat(depth)}</${tag}>`);
        }
        break;
      }
      case RES_XML_CDATA: {
        flushOpen();
        const text = str(u32le(b, off + headerSize));
        if (text.trim()) lines.push(`${'    '.repeat(depth)}${escapeXml(text.trim())}`);
        break;
      }
      default:
        // Unknown chunk: skip it.
        break;
    }
    off += size;
  }
  flushOpen();
  if (lines.length === 1) throw new AxmlError('The binary XML has no elements.');
  return `${lines.join('\n')}\n`;
}

