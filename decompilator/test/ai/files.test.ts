import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { READ_MAX_BYTES, looksBinary, readSlice } from '../../src/core/ai/read.js';
import { globToRegExp, resolveInside, walkTree } from '../../src/core/ai/results.js';
import { buildPattern, searchTree } from '../../src/core/ai/search.js';
import { tempDir, writeFile } from '../helpers/tmp.js';

async function tree(): Promise<string> {
  const root = await tempDir();
  await writeFile(root, 'com/example/Main.java', 'package com.example;\nclass Main {\n  void run() { log("Hello"); }\n}\n');
  await writeFile(root, 'com/example/util/Helper.java', 'class Helper {\n  // hello again\n}\n');
  await writeFile(root, 'res/values/strings.xml', '<resources><string name="app">Hello app</string></resources>\n');
  await writeFile(root, 'lib/native.so', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 0x48, 0x65, 0x6c, 0x6c, 0x6f]));
  await writeFile(root, 'README.txt', 'readme\n');
  return root;
}

describe('paths inside a result', () => {
  it('resolves "/" and "\\" separated paths, with or without a leading slash', async () => {
    const root = await tree();
    const real = await fs.realpath(root);
    expect((await resolveInside(root, 'com/example/Main.java')).abs).toBe(path.join(real, 'com', 'example', 'Main.java'));
    expect((await resolveInside(root, '/com/example/Main.java')).rel).toBe('com/example/Main.java');
    expect((await resolveInside(root, 'com\\example\\Main.java')).rel).toBe('com/example/Main.java');
    expect((await resolveInside(root, './com/./example')).rel).toBe('com/example');
    expect((await resolveInside(root, undefined)).rel).toBe('');
  });

  it('refuses "..", absolute paths, drive letters and missing files with a message', async () => {
    const root = await tree();
    await expect(resolveInside(root, '../outside.txt')).rejects.toThrow(/goes outside the result/);
    await expect(resolveInside(root, 'com/../../x')).rejects.toThrow(/goes outside the result/);
    await expect(resolveInside(root, 'C:/Windows/win.ini')).rejects.toThrow(/absolute path/);
    await expect(resolveInside(root, '//server/share/x')).rejects.toThrow(/absolute path/);
    await expect(resolveInside(root, 'com/nope.java')).rejects.toThrow(/has no "com\/nope.java".*list_files/);
  });

  it('refuses a link in the output that leads outside it', async () => {
    const root = await tree();
    const outside = await tempDir();
    const secret = await writeFile(outside, 'secret.txt', 'key');
    try {
      await fs.symlink(secret, path.join(root, 'link.txt'), 'file');
    } catch {
      return;
    }
    await expect(resolveInside(root, 'link.txt')).rejects.toThrow(/leads outside the result/);
  });
});

describe('walkTree', () => {
  it('lists folders and files depth first in name order, to a depth', async () => {
    const root = await tree();
    const all = await walkTree(root, { depth: 10, offset: 0, limit: 100 });
    expect(all.entries.map((e) => (e.dir ? `${e.path}/` : e.path))).toEqual([
      'README.txt',
      'com/',
      'com/example/',
      'com/example/Main.java',
      'com/example/util/',
      'com/example/util/Helper.java',
      'lib/',
      'lib/native.so',
      'res/',
      'res/values/',
      'res/values/strings.xml',
    ]);
    expect(all.total).toBe(11);
    const top = await walkTree(root, { depth: 1, offset: 0, limit: 100 });
    expect(top.entries.map((e) => e.path)).toEqual(['README.txt', 'com', 'lib', 'res']);
    expect(top.entries.find((e) => e.path === 'README.txt')?.size).toBe(7);
  });

  it('pages with offset and limit and still counts everything', async () => {
    const root = await tree();
    const page = await walkTree(root, { depth: 10, offset: 2, limit: 3 });
    expect(page.entries.map((e) => e.path)).toEqual(['com/example', 'com/example/Main.java', 'com/example/util']);
    expect(page.total).toBe(11);
  });

  it('filters files with a glob, keeping paths relative to the result', async () => {
    const root = await tree();
    const java = await walkTree(root, { depth: 100, offset: 0, limit: 100, match: globToRegExp('*.java') });
    expect(java.entries.map((e) => e.path)).toEqual(['com/example/Main.java', 'com/example/util/Helper.java']);
    const sub = await walkTree(path.join(root, 'com', 'example'), { depth: 100, offset: 0, limit: 100, match: globToRegExp('com/example/util/**'), prefix: 'com/example' });
    expect(sub.entries.map((e) => e.path)).toEqual(['com/example/util/Helper.java']);
  });

  it('stops counting at the visit limit and says so', async () => {
    const root = await tree();
    const r = await walkTree(root, { depth: 100, offset: 0, limit: 100, maxVisit: 3 });
    expect(r.incomplete).toBe(true);
  });
});

describe('globToRegExp', () => {
  it('matches like a shell glob', () => {
    const m = (g: string, p: string): boolean => globToRegExp(g).test(p);
    expect(m('*.java', 'a/b/C.java')).toBe(true);
    expect(m('*.java', 'a/b/C.javax')).toBe(false);
    expect(m('a/*.java', 'a/b/C.java')).toBe(false);
    expect(m('a/**/*.java', 'a/b/C.java')).toBe(true);
    expect(m('a/**/*.java', 'a/C.java')).toBe(true);
    expect(m('**', 'anything/at/all')).toBe(true);
    expect(m('*Activity*', 'com/x/MainActivity.java')).toBe(true);
    expect(m('*.{java,kt}', 'x/A.kt')).toBe(true);
    expect(m('?.c', 'functions/a.c')).toBe(true);
    expect(m('res/**/strings.xml', 'res/values-de/strings.xml')).toBe(true);
    expect(m('a+b(c).txt', 'a+b(c).txt')).toBe(true);
  });

  it('refuses an unclosed brace and over-long patterns', () => {
    expect(() => globToRegExp('*.{java')).toThrow(/unclosed/);
    expect(() => globToRegExp('x'.repeat(501))).toThrow(/too long/);
  });
});

describe('readSlice', () => {
  it('returns numbered lines and says where to continue', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'a.txt', Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join('\r\n'));
    const r = await readSlice(file, { startLine: 3, maxLines: 4, lineNumbers: true });
    expect(r.kind).toBe('text');
    if (r.kind !== 'text') return;
    expect(r.text).toBe('3\tline 3\n4\tline 4\n5\tline 5\n6\tline 6');
    expect([r.firstLine, r.lastLine, r.totalLines, r.more]).toEqual([3, 6, 12, true]);
    const end = await readSlice(file, { startLine: 11, maxLines: 10, lineNumbers: false });
    expect(end.kind === 'text' && [end.text, end.more]).toEqual(['line 11\nline 12', false]);
    const past = await readSlice(file, { startLine: 50, maxLines: 10, lineNumbers: true });
    expect(past.kind === 'text' && [past.text, past.lastLine, past.totalLines]).toEqual(['', 49, 12]);
  });

  it('stops at the byte limit and cuts very long lines', async () => {
    const root = await tempDir();
    const long = 'x'.repeat(10_000);
    const file = await writeFile(root, 'min.js', `${long}\nshort\n`);
    const r = await readSlice(file, { startLine: 1, maxLines: 10, lineNumbers: false });
    expect(r.kind === 'text' && r.cutLines).toEqual([1]);
    expect(r.kind === 'text' && r.text.startsWith('x'.repeat(4000) + ' [… cut: the line has 10,000 characters]')).toBe(true);

    const many = await writeFile(root, 'many.txt', `${'y'.repeat(1000)}\n`.repeat(500));
    const capped = await readSlice(many, { startLine: 1, maxLines: 2000, lineNumbers: false });
    expect(capped.kind).toBe('text');
    if (capped.kind !== 'text') return;
    expect(capped.stoppedBySize).toBe(true);
    expect(Buffer.byteLength(capped.text)).toBeLessThanOrEqual(READ_MAX_BYTES);
    expect(capped.lastLine).toBeLessThan(500);
    expect(capped.more).toBe(true);
  });

  it('reports binary files and empty files instead of text', async () => {
    const root = await tempDir();
    const bin = await writeFile(root, 'a.so', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2]));
    const r = await readSlice(bin, { startLine: 1, maxLines: 10, lineNumbers: true });
    expect(r).toEqual({ kind: 'binary', size: 7, head: '7f 45 4c 46 00 01 02' });
    const empty = await writeFile(root, 'empty.txt', '');
    expect(await readSlice(empty, { startLine: 1, maxLines: 10, lineNumbers: true })).toEqual({ kind: 'empty' });
  });

  it('decodes a UTF-8 byte order mark and UTF-16 text', async () => {
    const root = await tempDir();
    const bom = await writeFile(root, 'bom.txt', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('héllo\n')]));
    const r = await readSlice(bom, { startLine: 1, maxLines: 5, lineNumbers: false });
    expect(r.kind === 'text' && r.text).toBe('héllo');
    const u16 = await writeFile(root, 'u16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('wide\nline', 'utf16le')]));
    const w = await readSlice(u16, { startLine: 2, maxLines: 5, lineNumbers: false });
    expect(w.kind === 'text' && w.text).toBe('line');
  });

  it('tells text from binary', () => {
    expect(looksBinary(Buffer.from('plain text\n\tindented'))).toBe(false);
    expect(looksBinary(Buffer.from([0x41, 0, 0x42]))).toBe(true);
    expect(looksBinary(Buffer.from([1, 2, 3, 4, 5, 6, 0x41]))).toBe(true);
  });
});

describe('searchTree', () => {
  it('finds plain text case-insensitively by default, with file, line and column', async () => {
    const root = await tree();
    const r = await searchTree(root, { query: 'hello', regex: false, caseSensitive: false, maxResults: 50, contextLines: 0 });
    expect(r.matches.map((m) => `${m.file}:${m.line}:${m.column}`)).toEqual([
      'com/example/Main.java:3:21',
      'com/example/util/Helper.java:2:6',
      'res/values/strings.xml:1:31',
    ]);
    expect(r.matches[0]?.text).toBe('  void run() { log("Hello"); }');
    expect(r.filesWithMatches).toBe(3);
    expect(r.skippedBinary).toBe(1);
    expect(r.stopped).toBeUndefined();
  });

  it('matches case, regular expressions, a glob and a folder, with context lines', async () => {
    const root = await tree();
    const cs = await searchTree(root, { query: 'Hello', regex: false, caseSensitive: true, maxResults: 50, contextLines: 0 });
    expect(cs.matches.map((m) => m.file)).toEqual(['com/example/Main.java', 'res/values/strings.xml']);
    const re = await searchTree(root, { query: 'class\\s+\\w+', regex: true, caseSensitive: true, maxResults: 50, contextLines: 1, include: globToRegExp('*.java') });
    expect(re.matches.map((m) => [m.file, m.line, m.before, m.after])).toEqual([
      ['com/example/Main.java', 2, ['package com.example;'], ['  void run() { log("Hello"); }']],
      ['com/example/util/Helper.java', 1, [], ['  // hello again']],
    ]);
    const under = await searchTree(root, { query: 'hello', regex: false, caseSensitive: false, maxResults: 50, contextLines: 0, under: 'com/example/util' });
    expect(under.matches.map((m) => m.file)).toEqual(['com/example/util/Helper.java']);
  });

  it('treats regex characters literally in plain mode', async () => {
    const root = await tempDir();
    await writeFile(root, 'a.txt', 'a.b\naxb\n(x)+\n');
    const r = await searchTree(root, { query: 'a.b', regex: false, caseSensitive: true, maxResults: 50, contextLines: 0 });
    expect(r.matches.map((m) => m.line)).toEqual([1]);
    const p = await searchTree(root, { query: '(x)+', regex: false, caseSensitive: true, maxResults: 50, contextLines: 0 });
    expect(p.matches.map((m) => m.line)).toEqual([3]);
  });

  it('stops at max_results', async () => {
    const root = await tempDir();
    await writeFile(root, 'a.txt', 'hit\n'.repeat(100));
    const r = await searchTree(root, { query: 'hit', regex: false, caseSensitive: false, maxResults: 7, contextLines: 0 });
    expect(r.matches).toHaveLength(7);
    expect(r.stopped).toBe('results');
  });

  it('cuts long lines around the match', async () => {
    const root = await tempDir();
    await writeFile(root, 'min.js', `${'a'.repeat(5000)}NEEDLE${'b'.repeat(5000)}`);
    const r = await searchTree(root, { query: 'needle', regex: false, caseSensitive: false, maxResults: 5, contextLines: 0 });
    const t = r.matches[0]?.text ?? '';
    expect(t).toContain('NEEDLE');
    expect(t.startsWith('…') && t.endsWith('…')).toBe(true);
    expect(t.length).toBeLessThanOrEqual(302);
    expect(r.matches[0]?.column).toBe(5001);
  });

  it('gives up on a catastrophic regular expression after the time limit, without blocking', async () => {
    const root = await tempDir();
    await writeFile(root, 'evil.txt', `${'a'.repeat(40)}b\n`);
    const started = Date.now();
    const r = await searchTree(root, { query: '^(a+)+$', regex: true, caseSensitive: true, maxResults: 5, contextLines: 0, timeoutMs: 700 });
    expect(r.stopped).toBe('time');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('can be cancelled', async () => {
    const root = await tempDir();
    await writeFile(root, 'evil.txt', `${'a'.repeat(40)}b\n`);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await searchTree(root, { query: '^(a+)+$', regex: true, caseSensitive: true, maxResults: 5, contextLines: 0, signal: ac.signal });
    expect(r.stopped).toBe('cancelled');
  });

  it('skips files over the size limit and refuses bad patterns', async () => {
    const root = await tempDir();
    await writeFile(root, 'big.txt', 'hit\n'.repeat(1000));
    const r = await searchTree(root, { query: 'hit', regex: false, caseSensitive: false, maxResults: 5, contextLines: 0, maxFileBytes: 100 });
    expect([r.matches.length, r.skippedLarge]).toEqual([0, 1]);
    expect(() => buildPattern('(unclosed', true, false)).toThrow(/regular expression is not valid/);
    expect(() => buildPattern('', false, false)).toThrow(/empty/);
  });
});
