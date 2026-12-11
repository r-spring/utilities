import { describe, expect, it } from 'vitest';
import { AxmlError, decodeAxml, escapeXml, formatTypedValue, isBinaryXml } from '../src/core/archive/axml.js';
import { ANDROID_NS, SAMPLE_MANIFEST_XML, encodeAxml, sampleManifest } from './helpers/axml.js';

describe('decodeAxml', () => {
  it('decodes a manifest with a UTF-16 string pool', () => {
    const bin = sampleManifest();
    expect(isBinaryXml(bin)).toBe(true);
    expect(decodeAxml(bin)).toBe(SAMPLE_MANIFEST_XML);
  });

  it('decodes a manifest with a UTF-8 string pool', () => {
    expect(decodeAxml(sampleManifest({ utf8: true }))).toBe(SAMPLE_MANIFEST_XML);
  });

  it('names attributes from the resource map when an obfuscator blanked them', () => {
    expect(decodeAxml(sampleManifest({ obfuscated: true }))).toBe(SAMPLE_MANIFEST_XML);
  });

  it('keeps text content and escapes special characters', () => {
    const bin = encodeAxml({
      name: 'resources',
      children: [{ name: 'string', attrs: [{ name: 'name', type: 0x03, str: 'a<b' }], children: ['Tom & "Jerry"'] }],
    });
    expect(decodeAxml(bin)).toBe(
      ['<?xml version="1.0" encoding="utf-8"?>', `<resources xmlns:android="${ANDROID_NS}">`, '    <string name="a&lt;b">', '        Tom &amp; &quot;Jerry&quot;', '    </string>', '</resources>', ''].join('\n'),
    );
  });

  it('throws a readable error for damaged or foreign data', () => {
    expect(() => decodeAxml(new Uint8Array(Buffer.from('<?xml version="1.0"?><manifest/>')))).toThrow(AxmlError);
    const truncated = sampleManifest().slice(0, 120);
    // Keep the header's declared size so the decoder walks into the cut-off chunk.
    expect(() => decodeAxml(truncated)).toThrow(AxmlError);
  });
});

describe('formatTypedValue', () => {
  it('formats every common value type', () => {
    expect(formatTypedValue(0x00, 0, [])).toBe('@null');
    expect(formatTypedValue(0x01, 0x7f0a0001, [])).toBe('@0x7F0A0001');
    expect(formatTypedValue(0x01, 0x01080000, [])).toBe('@android:0x01080000');
    expect(formatTypedValue(0x02, 0x01010036, [])).toBe('?android:0x01010036');
    expect(formatTypedValue(0x03, 1, ['a', 'b'])).toBe('b');
    expect(formatTypedValue(0x04, 0x3fc00000, [])).toBe('1.5');
    expect(formatTypedValue(0x05, (16 << 8) | 1, [])).toBe('16dp');
    expect(formatTypedValue(0x05, (12 << 8) | 2, [])).toBe('12sp');
    expect(formatTypedValue(0x06, (64 << 8) | (1 << 4), [])).toBe('50%');
    expect(formatTypedValue(0x10, 0xffffffff, [])).toBe('-1');
    expect(formatTypedValue(0x11, 255, [])).toBe('0xff');
    expect(formatTypedValue(0x12, 0, [])).toBe('false');
    expect(formatTypedValue(0x1c, 0xff112233, [])).toBe('#FF112233');
    expect(formatTypedValue(0x1d, 0xff112233, [])).toBe('#112233');
  });

  it('escapes XML', () => {
    expect(escapeXml('<a href="x">&\u0001</a>')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#x1;&lt;/a&gt;');
  });
});
