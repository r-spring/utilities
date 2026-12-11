import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SCRIPT_TEXT, SCRIPT_TOKENS, SCRIPT_UNICODE, adler32, au3Decompress, deassembleAu3, findAu3, lameXor, mtXor, readAu3, scriptText } from '../src/core/bytecode/autoit.js';
import { detectBytes } from '../src/core/detect/index.js';
import { AutoitHandler } from '../src/core/handlers/autoit.js';
import { SAMPLE_SOURCE, Tokens, au3Archive, au3Compress, au3Program, concat, sampleTokens } from './helpers/autoit.js';
import { harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';

const text = (b: Uint8Array | undefined): string => Buffer.from(b ?? []).toString('latin1');

describe('AutoIt building blocks', () => {
  it('computes Adler-32', () => {
    expect(adler32(Buffer.from('Wikipedia'))).toBe(0x11e60398);
    expect(adler32(new Uint8Array(0))).toBe(1);
    expect(adler32(new Uint8Array(100_000).fill(0xff))).toBe(0x149a302c);
  });

  it('both ciphers are their own inverse and depend on the seed', () => {
    const data = Uint8Array.from({ length: 1500 }, (_, i) => i & 0xff);
    for (const xor of [mtXor, lameXor]) {
      const once = xor(data, 0x2477);
      expect(Buffer.from(once).equals(Buffer.from(data))).toBe(false);
      expect(Buffer.from(xor(once, 0x2477)).equals(Buffer.from(data))).toBe(true);
      expect(Buffer.from(xor(data, 0x2478)).equals(Buffer.from(once))).toBe(false);
    }
  });

  it('decompresses EA06, EA05 and JB00 streams with overlapping matches', () => {
    const pieces = ['abc', { offset: 3, length: 9 }, 'X', { offset: 1, length: 40 }, 'tail', { offset: 7, length: 600 }];
    const expected = (() => {
      let s = 'abc';
      s += 'abcabcabc';
      s += 'X';
      s += 'X'.repeat(40);
      s += 'tail';
      for (let i = 0; i < 600; i++) s += s.charAt(s.length - 7);
      return s;
    })();
    for (const magic of ['EA06', 'EA05'] as const) expect(text(au3Decompress(au3Compress(magic, pieces)))).toBe(expected);
    expect(text(au3Decompress(au3Compress('JB00', ['abcdef', { offset: 6, length: 12 }])))).toBe('abcdef'.repeat(3));
  });

  it('refuses bad compressed data plainly', () => {
    expect(() => au3Decompress(au3Compress('EA06', [{ offset: 5, length: 3 }]))).toThrow(/reaches before the start/);
    expect(() => au3Decompress(au3Compress('EA06', ['abc']).subarray(0, 9))).toThrow(/ends early/);
    expect(() => au3Decompress(Buffer.from('JB01\u0000\u0000\u0000\u0004xxxx', 'latin1'))).toThrow(/AutoHotkey/);
    expect(() => au3Decompress(Buffer.from('ZZZZ\u0000\u0000\u0000\u0004xxxx', 'latin1'))).toThrow(/unknown compression/);
  });

  it('turns the token stream back into indented source', () => {
    const d = deassembleAu3(sampleTokens());
    expect(d.problems).toEqual([]);
    expect(d.lines).toBe(6);
    expect(d.text).toBe(SAMPLE_SOURCE);
  });

  it('stops at an unknown token and says where', () => {
    const t = new Tokens().keyword('Local').str(0x33, 'x').op(0x41).op(0x99).eol();
    const d = deassembleAu3(t.bytes());
    expect(d.problems.join(' ')).toMatch(/unknown token 0x99/);
    expect(d.text).toContain('Local $x =  ; <- the script stops here');
  });
});

describe('AU3 archives', () => {
  const tokens = sampleTokens();
  const ea06 = au3Archive('EA06', [
    { type: SCRIPT_TOKENS, name: 'C:\\work\\bank.au3', stored: au3Compress('EA06', [text(tokens)]), compressed: true, size: tokens.length },
    { type: 'C:\\work\\payload.txt', name: '', stored: Buffer.from('decompilator payload\r\n') },
  ]);

  it('finds and reads an EA06 archive in a program', () => {
    const exe = au3Program(ea06);
    expect(findAu3(exe)).toEqual([{ offset: 512, version: 'EA06' }]);
    const a = readAu3(exe, { offset: 512, version: 'EA06' });
    expect(a.problems).toEqual([]);
    expect(a.entries.map((e) => [e.kind, e.type, e.name])).toEqual([
      ['script', SCRIPT_TOKENS, 'C:\\work\\bank.au3'],
      ['file', 'C:\\work\\payload.txt', ''],
    ]);
    expect(a.entries[0]?.created?.getUTCFullYear()).toBe(2024);
    expect(scriptText(a.entries[0] ?? { type: '', name: '', kind: 'script', compressed: false, size: 0, storedSize: 0 }).text).toBe(SAMPLE_SOURCE);
    expect(text(a.entries[1]?.data)).toBe('decompilator payload\r\n');
  });

  it('reads EA05 (seeded by the header sum) with a plain-text script and a compressed file', () => {
    const header = Uint8Array.from({ length: 16 }, (_, i) => i * 13);
    const archive = au3Archive(
      'EA05',
      [
        { type: SCRIPT_TEXT, name: 'C:\\old\\legacy.au3', stored: Buffer.from('MsgBox(0, "old", "decompilator")\r\n') },
        { type: 'C:\\old\\data.bin', name: '', stored: au3Compress('EA05', ['xyz', { offset: 3, length: 30 }]), compressed: true, size: 33 },
      ],
      header,
    );
    const a = readAu3(archive, findAu3(archive)[0] ?? { offset: -1, version: 'EA05' });
    expect(a.problems).toEqual([]);
    expect(text(a.entries[0]?.data)).toContain('"decompilator"');
    expect(text(a.entries[1]?.data)).toBe('xyz'.repeat(11));
  });

  it('decodes a Unicode text script with its byte-order mark', () => {
    const body = concat([0xff, 0xfe], Buffer.from('ConsoleWrite("ünïcode")', 'utf16le'));
    const a = readAu3(au3Archive('EA06', [{ type: SCRIPT_UNICODE, name: 'u.au3', stored: body }]), { offset: 0, version: 'EA06' });
    expect(scriptText(a.entries[0] ?? { type: '', name: '', kind: 'script', compressed: false, size: 0, storedSize: 0 }).text).toBe('ConsoleWrite("ünïcode")');
  });

  it('stops at a checksum mismatch and at a cut-short archive', () => {
    const bad = readAu3(au3Archive('EA06', [{ type: SCRIPT_TEXT, name: 'x.au3', stored: Buffer.from('x'), badCrc: true }]), { offset: 0, version: 'EA06' });
    expect(bad.entries[0]?.data).toBeUndefined();
    expect(bad.problems.join(' ')).toMatch(/checksum does not match/);
    const cut = readAu3(ea06.subarray(0, ea06.length - 30), { offset: 0, version: 'EA06' });
    expect(cut.problems.join(' ')).toMatch(/only \d+ are left|cut short/);
  });
});

describe('AutoIt detection and handler', () => {
  const tokens = sampleTokens();
  const exe = au3Program(
    au3Archive('EA06', [
      { type: SCRIPT_TOKENS, name: 'C:\\work\\bank.au3', stored: au3Compress('EA06', [text(tokens)]), compressed: true, size: tokens.length },
      { type: 'C:\\work\\tool.exe', name: '', stored: concat([0x4d, 0x5a], new Uint8Array(62)) },
      { type: 'C:\\other\\tool.exe', name: '', stored: Buffer.from('second') },
    ]),
  );

  it('names the script and counts the embedded files', async () => {
    const r = await detectBytes(exe, 'bank.exe');
    expect(r.matches[0]?.id).toBe('autoit-script');
    expect(r.matches[0]?.label).toBe('Compiled AutoIt script (AutoIt 3.2.6 or later, bank.au3, 2 embedded files)');
    expect(r.matches[0]?.details).toMatchObject({ version: 'EA06', container: 'program', files: 2, script: 'bank.au3', scriptForm: 'tokens' });
    const a3x = await detectBytes(au3Archive('EA06', [{ type: SCRIPT_TEXT, name: 's.au3', stored: Buffer.from('x') }]), 's.a3x');
    expect(a3x.matches[0]?.details).toMatchObject({ container: 'a3x' });
  });

  it('writes the script, the files and a listing, and offers the files as children', async () => {
    const root = await tempDir();
    const h = harness(root, [new AutoitHandler()]);
    const file = await writeFile(root, 'bank.exe', exe);
    const r = await h.dispatcher.decompile(file);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.entry.record.primary).toBe('bank.au3');
    const out = r.entry.outputDir;
    expect(await fs.readFile(path.join(out, 'bank.au3'), 'utf8')).toBe(SAMPLE_SOURCE);
    expect((await fs.readFile(path.join(out, 'files', 'tool.exe'))).length).toBe(64);
    expect(await fs.readFile(path.join(out, 'files', 'tool-2.exe'), 'utf8')).toBe('second');
    expect(r.entry.record.children).toEqual({
      files: [
        { path: 'files/tool.exe', note: 'embedded with FileInstall from C:\\work\\tool.exe' },
        { path: 'files/tool-2.exe', note: 'embedded with FileInstall from C:\\other\\tool.exe' },
      ],
      scan: ['files'],
    });
    const listing = await fs.readFile(path.join(out, 'bank.exe.autoit.txt'), 'utf8');
    expect(listing).toContain('script path when compiled: C:\\work\\bank.au3');
    expect(listing).toContain('source path when compiled: C:\\other\\tool.exe');
    expect(r.entry.record.warnings.join(' ')).toMatch(/comments, blank lines and the original layout are not stored/);
  });
});
