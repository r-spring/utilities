/** Encodes Android binary XML (the format of AndroidManifest.xml inside an APK) for tests. */

export const ANDROID_NS = 'http://schemas.android.com/apk/res/android';
const NONE = 0xffffffff;

export interface AxmlAttr {
  /** Namespace URI, or undefined for none. */
  ns?: string;
  /** Attribute name; '' simulates an obfuscator that blanked it (then `resId` names it). */
  name: string;
  resId?: number;
  /** Typed value. For 0x03 (string) pass `str` instead of `data`. */
  type: number;
  data?: number;
  str?: string;
  /** Set by the encoder: the string-pool slot reserved for a name with a resource id. */
  slot?: number;
}

export interface AxmlElement {
  name: string;
  ns?: string;
  attrs?: AxmlAttr[];
  children?: (AxmlElement | string)[];
}

export interface AxmlOptions {
  utf8?: boolean;
  namespaces?: { prefix: string; uri: string }[];
}

class Pool {
  readonly list: string[] = [];
  private readonly index = new Map<string, number>();
  /** Strings that must keep fixed slots (attribute names with resource ids). */
  addFixed(s: string): number {
    this.list.push(s);
    return this.list.length - 1;
  }
  get(s: string): number {
    const known = this.index.get(s);
    if (known !== undefined) return known;
    this.list.push(s);
    this.index.set(s, this.list.length - 1);
    return this.list.length - 1;
  }
}

function u16(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v);
  return b;
}
function u32(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0);
  return b;
}

function chunk(type: number, headerSize: number, body: Buffer[]): Buffer {
  const rest = Buffer.concat(body);
  return Buffer.concat([u16(type), u16(headerSize), u32(8 + rest.length), rest]);
}

function stringPool(strings: string[], utf8: boolean): Buffer {
  const data: Buffer[] = [];
  const offsets: number[] = [];
  let len = 0;
  for (const s of strings) {
    offsets.push(len);
    let entry: Buffer;
    if (utf8) {
      const bytes = Buffer.from(s, 'utf8');
      if (s.length > 127 || bytes.length > 127) throw new Error('fixture strings must be short');
      entry = Buffer.concat([Buffer.from([s.length, bytes.length]), bytes, Buffer.from([0])]);
    } else {
      entry = Buffer.concat([u16(s.length), Buffer.from(s, 'utf16le'), u16(0)]);
    }
    data.push(entry);
    len += entry.length;
  }
  let strData = Buffer.concat(data);
  strData = Buffer.concat([strData, Buffer.alloc((4 - (strData.length % 4)) % 4)]);
  const headerSize = 28;
  const stringsStart = headerSize + strings.length * 4;
  return chunk(0x0001, headerSize, [
    u32(strings.length),
    u32(0),
    u32(utf8 ? 1 << 8 : 0),
    u32(stringsStart),
    u32(0),
    ...offsets.map(u32),
    strData,
  ]);
}

export function encodeAxml(root: AxmlElement, opts: AxmlOptions = {}): Uint8Array {
  const pool = new Pool();
  const resIds: number[] = [];
  const namespaces = opts.namespaces ?? [{ prefix: 'android', uri: ANDROID_NS }];

  // Attribute names with resource ids come first, in the order of the resource map.
  const walkAttrs = (e: AxmlElement): void => {
    for (const a of e.attrs ?? []) {
      if (a.resId !== undefined && a.slot === undefined) {
        a.slot = pool.addFixed(a.name);
        resIds.push(a.resId);
      }
    }
    for (const c of e.children ?? []) if (typeof c !== 'string') walkAttrs(c);
  };
  walkAttrs(root);

  const nodes: Buffer[] = [];
  const nsChunks = namespaces.map((n) => ({ prefix: pool.get(n.prefix), uri: pool.get(n.uri) }));
  for (const n of nsChunks) nodes.push(chunk(0x0100, 16, [u32(1), u32(NONE), u32(n.prefix), u32(n.uri)]));

  const emit = (e: AxmlElement): void => {
    const nsIdx = e.ns ? pool.get(e.ns) : NONE;
    const nameIdx = pool.get(e.name);
    const attrs = (e.attrs ?? []).map((a) => {
      const slot = a.slot ?? pool.get(a.name);
      const aNs = a.ns ? pool.get(a.ns) : NONE;
      const isString = a.type === 0x03;
      const strIdx = isString ? pool.get(a.str ?? '') : NONE;
      return Buffer.concat([u32(aNs), u32(slot), u32(strIdx), u16(8), Buffer.from([0, a.type]), u32(isString ? strIdx : (a.data ?? 0))]);
    });
    nodes.push(
      chunk(0x0102, 16, [u32(1), u32(NONE), u32(nsIdx), u32(nameIdx), u16(20), u16(20), u16(attrs.length), u16(0), u16(0), u16(0), ...attrs]),
    );
    for (const c of e.children ?? []) {
      if (typeof c === 'string') {
        const idx = pool.get(c);
        nodes.push(chunk(0x0104, 16, [u32(1), u32(NONE), u32(idx), u16(8), Buffer.from([0, 0x03]), u32(idx)]));
      } else {
        emit(c);
      }
    }
    nodes.push(chunk(0x0103, 16, [u32(1), u32(NONE), u32(nsIdx), u32(nameIdx)]));
  };
  emit(root);
  for (const n of nsChunks.reverse()) nodes.push(chunk(0x0101, 16, [u32(1), u32(NONE), u32(n.prefix), u32(n.uri)]));

  const pieces = [stringPool(pool.list, opts.utf8 ?? false)];
  if (resIds.length > 0) pieces.push(chunk(0x0180, 8, resIds.map(u32)));
  pieces.push(...nodes);
  return new Uint8Array(chunk(0x0003, 8, pieces));
}

/** A small manifest used by several tests. */
export function sampleManifest(opts: AxmlOptions & { obfuscated?: boolean } = {}): Uint8Array {
  const n = (name: string): string => (opts.obfuscated ? '' : name);
  return encodeAxml(
    {
      name: 'manifest',
      attrs: [
        { ns: ANDROID_NS, name: n('versionCode'), resId: 0x0101021b, type: 0x10, data: 7 },
        { name: 'package', type: 0x03, str: 'com.example.app' },
      ],
      children: [
        { name: 'uses-sdk', attrs: [{ ns: ANDROID_NS, name: n('minSdkVersion'), resId: 0x0101020c, type: 0x10, data: 21 }] },
        {
          name: 'application',
          attrs: [
            { ns: ANDROID_NS, name: n('label'), resId: 0x01010001, type: 0x01, data: 0x7f0a0001 },
            { ns: ANDROID_NS, name: n('debuggable'), resId: 0x0101000f, type: 0x12, data: 0xffffffff },
          ],
          children: [{ name: 'activity', attrs: [{ ns: ANDROID_NS, name: n('name'), resId: 0x01010003, type: 0x03, str: '.MainActivity' }] }],
        },
      ],
    },
    opts,
  );
}

export const SAMPLE_MANIFEST_XML = `<?xml version="1.0" encoding="utf-8"?>
<manifest
    xmlns:android="http://schemas.android.com/apk/res/android"
    android:versionCode="7"
    package="com.example.app">
    <uses-sdk android:minSdkVersion="21" />
    <application
        android:label="@0x7F0A0001"
        android:debuggable="true">
        <activity android:name=".MainActivity" />
    </application>
</manifest>
`;
