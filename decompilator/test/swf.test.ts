import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { LzmaError, decodeLzma, parseLzmaProperties } from '../src/core/bytecode/lzma.js';
import { crc32, encodePng } from '../src/core/bytecode/png.js';
import { decodeLossless, extractSwfAssets, obfuscatedNames, parseAbc, parseSwf, scanActions, sniff, swfHeader, swfListing, unpackSwf } from '../src/core/bytecode/swf.js';
import { detectBytes } from '../src/core/detect/index.js';
import { SwfFfdecHandler, SwfListingHandler } from '../src/core/handlers/swf.js';
import { FAKE_JPEG, LZMA_PROPS, abcBlock, buildSwf, concatBytes, doAbc, lzmaLiterals, richSwf, symbolClass, tag, traceActions } from './helpers/swf.js';
import { harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s.replace(/\s+/g, ''), 'hex'));
const text = (b: Uint8Array): string => Buffer.from(b).toString('latin1');

/**
 * LZMA test vectors from XZ Utils (tests/files, 0BSD): "Hello\nWorld!\n" in .lzma
 * files. Each is the 5 property bytes, an 8-byte size, then the raw stream.
 */
const XZ_VECTORS = {
  knownSizeNoMarker: hex('5d00100000 0d00000000000000 00241949986f051527270d7678d0291d2000'),
  knownSizeMarker: hex('5d00100000 0d00000000000000 00241949986f051527270d7678d02a681715ffff75f80000'),
  unknownSizeMarker: hex('5d00100000 ffffffffffffffff 00241949986f051527270d7678d02a681715ffff75f80000'),
};

describe('LZMA decoder', () => {
  it('reads the properties byte', () => {
    expect(parseLzmaProperties(hex('5d00100000'))).toEqual({ lc: 3, lp: 0, pb: 2, dictSize: 0x1000 });
    expect(() => parseLzmaProperties(hex('e100000000'))).toThrow(LzmaError);
  });

  it('decodes the XZ Utils vectors, with and without an end marker', () => {
    for (const v of Object.values(XZ_VECTORS)) {
      const props = parseLzmaProperties(v.subarray(0, 5));
      const known = v[5] === 0x0d;
      const r = decodeLzma(props, v, 13, known ? 13 : undefined);
      expect(text(r.data)).toBe('Hello\nWorld!\n');
      if (!known) expect(r.endMarker).toBe(true);
    }
  });

  it('decodes a literal-only stream of every byte value', () => {
    const data = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7 + (i >> 8)) & 0xff);
    const r = decodeLzma(parseLzmaProperties(LZMA_PROPS), lzmaLiterals(data), 0, data.length);
    expect(Buffer.from(r.data).equals(Buffer.from(data))).toBe(true);
  });

  it('says so when the data is cut short', () => {
    const v = XZ_VECTORS.knownSizeNoMarker;
    expect(() => decodeLzma(parseLzmaProperties(v), v.subarray(0, 20), 13, 13)).toThrow(LzmaError);
  });
});

describe('PNG writer', () => {
  it('computes the standard CRC-32 and writes a valid header', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    const png = encodePng(1, 1, Uint8Array.from([1, 2, 3, 4]));
    expect(text(png.subarray(1, 4))).toBe('PNG');
    expect(png.readUInt32BE(16)).toBe(1);
    expect(png[25]).toBe(6);
  });
});

describe('SWF parser', () => {
  it('reads the header of all five signatures', () => {
    expect(swfHeader(buildSwf({ tags: [] }))).toMatchObject({ signature: 'FWS', compression: 'none', version: 10, scaleform: false });
    expect(swfHeader(buildSwf({ tags: [], compression: 'zlib' }))?.compression).toBe('zlib');
    expect(swfHeader(buildSwf({ tags: [], compression: 'lzma' }))?.compression).toBe('lzma');
    expect(swfHeader(buildSwf({ tags: [], scaleform: true }))).toMatchObject({ signature: 'GFX', scaleform: true });
    expect(swfHeader(buildSwf({ tags: [], scaleform: true, compression: 'zlib' }))?.signature).toBe('CFX');
    expect(swfHeader(Buffer.from('FWS\u0000\u0000\u0000\u0000\u0000'))).toBeUndefined();
  });

  it('gives the same movie for all three compressions', () => {
    const plain = unpackSwf(richSwf('none'));
    for (const c of ['zlib', 'lzma'] as const) {
      const other = unpackSwf(richSwf(c));
      expect(other.problems).toEqual([]);
      expect(Buffer.from(other.data).equals(Buffer.from(plain.data))).toBe(true);
    }
  });

  it('reads the stage, attributes, classes, symbols and characters', () => {
    const m = parseSwf(richSwf('zlib'));
    expect(m.problems).toEqual([]);
    expect([m.width, m.height, m.frameRate, m.frameCount]).toEqual([550, 400, 24, 1]);
    expect(m.attributes).toMatchObject({ as3: true, network: true });
    expect(m.background).toBe('#336699');
    expect(m.metadata).toBe('<rdf:RDF>demo</rdf:RDF>');
    expect(m.product).toMatch(/^Adobe Flex 4\.6\.23201, compiled 2012-10-1\d$/);
    expect(m.protect).toBe('plain');
    expect(m.abc).toHaveLength(1);
    expect(m.abc[0]).toMatchObject({ name: 'frame1', lazy: true, version: '46.16' });
    expect(m.abc[0]?.classes).toEqual([
      { name: 'demo.Main', superName: 'flash.display.Sprite', interfaces: [], isInterface: false },
      { name: 'demo.IThing', superName: undefined, interfaces: [], isInterface: true },
    ]);
    expect(m.symbols).toEqual([
      { id: 0, name: 'demo.Main' },
      { id: 5, name: 'demo.Main_payload' },
    ]);
    expect(m.exports).toEqual([{ id: 6, name: 'Logo' }]);
    expect(m.labels).toEqual([{ frame: 1, name: 'start' }]);
    expect(m.characters.map((c) => [c.id, c.kind, c.name])).toEqual([
      [5, 'binary data', 'demo.Main_payload'],
      [6, 'image', 'Logo'],
      [7, 'image', undefined],
      [8, 'sound', undefined],
      [9, 'font', undefined],
      [10, 'sprite', undefined],
    ]);
    const detail = (id: number): string | undefined => m.characters.find((c) => c.id === id)?.detail;
    expect(detail(5)).toMatch(/a Flash movie \(FWS\)/);
    expect(detail(6)).toBe('2 x 1 bitmap (32-bit)');
    expect(detail(7)).toMatch(/^JPEG, 8 bytes/);
    expect(detail(8)).toBe('MP3, 44100 Hz, 16-bit stereo, 1152 samples');
    expect(detail(9)).toBe('"Arial"');
    expect(m.actions.map((a) => [a.tag.sprite, a.actions, a.constants])).toEqual([
      [undefined, 5, ['deposit must be positive', 'decompilator']],
      [10, 3, ['in a sprite']],
    ]);
  });

  it('reads ABC class names on their own', () => {
    expect(parseAbc(abcBlock()).classes.map((c) => c.name)).toEqual(['demo.Main', 'demo.IThing']);
    expect(() => parseAbc(abcBlock().subarray(0, 30))).toThrow(/unexpected end/);
  });

  it('counts actions and stops cleanly on a damaged block', () => {
    expect(scanActions(traceActions('a', 'b'))).toEqual({ actions: 5, constants: ['a', 'b'] });
    const cut = scanActions(traceActions('hello').subarray(0, 12));
    expect(cut.error).toMatch(/unexpected end/);
  });

  it('unpremultiplies DefineBitsLossless2 pixels', () => {
    const pixels = Uint8Array.from([0xff, 0xff, 0x00, 0x00, 0x80, 0x80, 0x80, 0x80]);
    const data = concatBytes([6, 0, 5, 2, 0, 1, 0], zlib.deflateSync(pixels));
    expect([...decodeLossless(data, true).rgba]).toEqual([255, 0, 0, 255, 255, 255, 255, 128]);
    // Version 1, 8-bit palette: two colours, rows padded to 4 bytes.
    const palette = concatBytes([6, 0, 3, 2, 0, 1, 0, 1], zlib.deflateSync(Uint8Array.from([10, 20, 30, 40, 50, 60, 1, 0, 0, 0])));
    expect([...decodeLossless(palette, false).rgba]).toEqual([40, 50, 60, 255, 10, 20, 30, 255]);
  });

  it('extracts binary data, images and MP3 sound under assets/', () => {
    const m = parseSwf(richSwf());
    const { assets, skipped } = extractSwfAssets(m);
    expect(skipped).toEqual([]);
    expect(assets.map((a) => a.path)).toEqual(['assets/binary/5-demo.Main_payload.swf', 'assets/images/6-Logo.png', 'assets/images/7.jpg', 'assets/sounds/8.mp3']);
    expect(swfHeader(assets[0]?.data ?? new Uint8Array(0))?.version).toBe(9);
    expect(text(assets[1]?.data.subarray(1, 4) ?? new Uint8Array(0))).toBe('PNG');
    expect([...(assets[2]?.data ?? [])]).toEqual([...FAKE_JPEG]);
    expect([...(assets[3]?.data ?? [])]).toEqual([0xff, 0xfb, 0x90, 0x00]);
  });

  it('writes a listing that names classes, symbols, assets and problems', () => {
    const m = parseSwf(richSwf('lzma'));
    const { assets, skipped } = extractSwfAssets(m);
    const listing = swfListing(m, { fileName: 'demo.swf', assets, skipped });
    expect(listing).toContain('LZMA-compressed (ZWS), SWF version 10');
    expect(listing).toContain('Stage 550 x 400 px, 24 fps, 1 frame(s), background #336699');
    expect(listing).toContain('Made with Adobe Flex 4.6.23201');
    expect(listing).toMatch(/class demo\.Main extends flash\.display\.Sprite\s+\(document class\)/);
    expect(listing).toContain('interface demo.IThing');
    expect(listing).toContain('constants: "deposit must be positive", "decompilator"');
    expect(listing).toMatch(/5 {2}binary data\s+demo\.Main_payload .*-> assets\/binary\/5-demo\.Main_payload\.swf/);
    expect(listing).toMatch(/\d+ {2}DefineSprite/);
  });

  it('reports a cut-short movie instead of failing', () => {
    const full = richSwf('zlib');
    const m = parseSwf(full.subarray(0, full.length - 40));
    expect(m.problems.join(' ')).toMatch(/cut short/);
    expect(m.abc[0]?.classes.length).toBe(2);
  });

  it('flags names an obfuscator made', () => {
    // secureSWF-style "_-3k" and raw control characters; the ABC's own names are fine.
    const swf = buildSwf({
      tags: [
        doAbc('', abcBlock()),
        symbolClass([
          [0, '\u0001\u0002'],
          [1, '_-3k'],
          [2, 'demo.Fine'],
        ]),
      ],
    });
    expect(obfuscatedNames(parseSwf(swf))).toEqual(['\u0001\u0002', '_-3k']);
  });

  it('sniffs embedded file types', () => {
    expect(sniff(buildSwf({ tags: [], compression: 'zlib' })).ext).toBe('swf');
    expect(sniff(hex('89504e470d0a1a0a')).ext).toBe('png');
    expect(sniff(hex('504b0304')).ext).toBe('zip');
    expect(sniff(hex('00010203')).ext).toBe('bin');
  });
});

describe('SWF detection', () => {
  it('describes the movie in detail', async () => {
    const r = await detectBytes(richSwf('lzma'), 'demo.swf');
    const m = r.matches[0];
    expect(m?.id).toBe('swf');
    expect(m?.label).toBe('Adobe Flash movie (SWF 10, ActionScript 3, 2 classes)');
    expect(m?.details).toMatchObject({ compression: 'LZMA', actionScript: '3', classes: 2, documentClass: 'demo.Main', binaryData: 1, images: 2, sounds: 1, fonts: 1 });
    expect(r.notes.join(' ')).toMatch(/another Flash movie: a loader/);
  });

  it('knows ActionScript 2 movies and Scaleform', async () => {
    const as2 = await detectBytes(buildSwf({ version: 8, tags: [tag(12, traceActions('hi')), tag(1)] }), 'old.swf');
    expect(as2.matches[0]?.label).toBe('Adobe Flash movie (SWF 8, ActionScript 1/2)');
    const gfx = await detectBytes(buildSwf({ scaleform: true, tags: [tag(1)] }), 'menu.gfx');
    expect(gfx.matches[0]?.label).toBe('Scaleform GFx movie (SWF 10, no ActionScript)');
  });

  it('still names a damaged movie', async () => {
    const r = await detectBytes(concatBytes(Buffer.from('CWS'), [10, 100, 0, 0, 0, 1, 2, 3, 4]), 'bad.swf');
    expect(r.matches[0]?.id).toBe('swf');
    expect(r.matches[0]?.details['parseError']).toMatch(/zlib/);
  });
});

describe('SWF handlers', () => {
  it('falls back to the listing and offers the embedded movie as a child', async () => {
    const root = await tempDir();
    const h = harness(root, [new SwfFfdecHandler(), new SwfListingHandler()]);
    const file = await writeFile(root, 'demo.swf', richSwf('zlib'));
    const r = await h.dispatcher.decompile(file);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.attempts.map((a) => `${a.handlerId}:${a.outcome}`)).toEqual(['swf-ffdec:unavailable', 'swf-listing:ok']);
    expect(r.entry.record.primary).toBe('demo.listing.txt');
    expect(r.entry.record.children).toEqual({
      files: [{ path: 'assets/binary/5-demo.Main_payload.swf', note: 'a Flash movie inside binary data 5 (demo.Main_payload)' }],
      scan: ['assets/binary'],
    });
    const listing = await fs.readFile(path.join(r.entry.outputDir, 'demo.listing.txt'), 'utf8');
    expect(listing).toContain('class demo.Main');
    expect((await fs.stat(path.join(r.entry.outputDir, 'assets', 'images', '6-Logo.png'))).size).toBeGreaterThan(40);
  });
});
