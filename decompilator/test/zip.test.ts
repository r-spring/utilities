import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractZip, readZipEntry } from '../src/core/archive/zipExtract.js';
import { LimitError } from '../src/core/archive/limits.js';
import { resolveInside, safeAsciiName, sanitizeEntryPath } from '../src/core/archive/safePath.js';
import { readZipDirectory, decodeName } from '../src/core/archive/zipReader.js';
import { bufferSource } from '../src/core/detect/source.js';
import { buildZip } from './helpers/zip.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';

async function setup(zip: Uint8Array): Promise<{ sandbox: string; out: string; file: string }> {
  const sandbox = await tempDir();
  const file = await writeFile(sandbox, 'input/archive.zip', zip);
  return { sandbox, out: path.join(sandbox, 'out'), file };
}

describe('sanitizeEntryPath', () => {
  it('keeps ordinary names', () => {
    expect(sanitizeEntryPath('src/main/App.java')).toEqual({ ok: true, path: 'src/main/App.java', changed: false });
  });

  it('rejects any ".." segment', () => {
    for (const bad of ['../evil', 'a/../../evil', '..\\evil', 'a\\..\\..\\b', '..']) {
      expect(sanitizeEntryPath(bad).ok, bad).toBe(false);
    }
  });

  it('makes absolute, drive and UNC paths relative', () => {
    expect(sanitizeEntryPath('/etc/passwd')).toMatchObject({ ok: true, path: 'etc/passwd', changed: true });
    expect(sanitizeEntryPath('C:\\Windows\\win.ini')).toMatchObject({ ok: true, path: 'Windows/win.ini' });
    expect(sanitizeEntryPath('C:evil.txt')).toMatchObject({ ok: true, path: 'evil.txt' });
    expect(sanitizeEntryPath('\\\\server\\share\\x.txt')).toMatchObject({ ok: true, path: 'server/share/x.txt' });
  });

  it('renames Windows device names and forbidden characters', () => {
    expect(sanitizeEntryPath('CON')).toMatchObject({ ok: true, path: '_CON' });
    expect(sanitizeEntryPath('dir/aux.txt')).toMatchObject({ ok: true, path: 'dir/_aux.txt' });
    expect(sanitizeEntryPath('lpt1')).toMatchObject({ ok: true, path: '_lpt1' });
    expect(sanitizeEntryPath('ab:c?d*e.txt')).toMatchObject({ ok: true, path: 'ab_c_d_e.txt' });
    // One letter and a colon is a drive-relative path on Windows; the drive is dropped.
    expect(sanitizeEntryPath('a:b.txt')).toMatchObject({ ok: true, path: 'b.txt' });
    expect(sanitizeEntryPath('name. ')).toMatchObject({ ok: true, path: 'name__' });
    expect(sanitizeEntryPath('tab\there')).toMatchObject({ ok: true, path: 'tab_here' });
    expect(sanitizeEntryPath('console.txt')).toMatchObject({ ok: true, path: 'console.txt', changed: false });
  });

  it('rejects NUL, empty and over-long names', () => {
    expect(sanitizeEntryPath('a\u0000b').ok).toBe(false);
    expect(sanitizeEntryPath('/./').ok).toBe(false);
    expect(sanitizeEntryPath('x'.repeat(256)).ok).toBe(false);
  });

  it('resolveInside refuses to leave the root', () => {
    const root = path.resolve('/tmp/root');
    expect(resolveInside(root, 'a/b')).toBe(path.join(root, 'a', 'b'));
    expect(() => resolveInside(root, '../x')).toThrow();
    expect(() => resolveInside(root, '')).toThrow();
  });

  it('safeAsciiName gives a command-line-safe name', () => {
    expect(safeAsciiName('my app (1).exe')).toBe('my_app_1_.exe');
    expect(safeAsciiName('.hidden')).toBe('_hidden');
    expect(safeAsciiName('ünï')).toBe('_n_');
    expect(safeAsciiName('')).toBe('file');
  });
});

describe('readZipDirectory', () => {
  it('decodes UTF-8 and code page 437 names', async () => {
    const zip = buildZip([
      { name: 'ünïcode.txt', data: 'a' },
      { name: 'cp437', nameBytes: Uint8Array.from([0x82, 0x74, 0x65, 0x2e, 0x74, 0x78, 0x74]), data: 'b' },
    ]);
    const dir = await readZipDirectory(bufferSource(zip));
    expect(dir?.entries.map((e) => e.name)).toEqual(['ünïcode.txt', 'éte.txt']);
    expect(decodeName(Uint8Array.from([0x41, 0x42]), false)).toBe('AB');
  });

  it('returns undefined for data without an end record', async () => {
    expect(await readZipDirectory(bufferSource(new Uint8Array(100)))).toBeUndefined();
  });
});

describe('extractZip', () => {
  it('unpacks stored and deflated files into folders', async () => {
    const big = 'line of text\n'.repeat(5000);
    const { out, file } = await setup(
      buildZip([
        { name: 'docs/', method: 0 },
        { name: 'docs/readme.md', data: '# hi\n', method: 0 },
        { name: 'src/a/b/c.txt', data: big },
        { name: 'empty.txt', data: '' },
      ]),
    );
    const r = await extractZip(file, out);
    expect(r.files).toBe(3);
    expect(r.skipped).toBe(0);
    expect(r.warnings).toEqual([]);
    expect(await listFiles(out)).toEqual(['docs/readme.md', 'empty.txt', 'src/a/b/c.txt']);
    expect(await fs.readFile(path.join(out, 'src', 'a', 'b', 'c.txt'), 'utf8')).toBe(big);
    expect(r.bytes).toBe(Buffer.byteLength(big) + 5);
  });

  it('never writes outside the output folder', async () => {
    const { sandbox, out, file } = await setup(
      buildZip([
        { name: '../escaped-1.txt', data: 'x' },
        { name: 'a/../../escaped-2.txt', data: 'x' },
        { name: '..\\escaped-3.txt', data: 'x' },
        { name: '/abs.txt', data: 'abs' },
        { name: 'C:\\drive.txt', data: 'drive' },
        { name: '\\\\server\\share\\unc.txt', data: 'unc' },
        { name: 'CON', data: 'device' },
        { name: 'ok/inner.txt', data: 'fine' },
      ]),
    );
    const r = await extractZip(file, out);
    expect(r.skipped).toBe(3);
    expect(r.warnings.filter((w) => w.includes('".."')).length).toBe(3);
    // Only the input and the output folder exist in the sandbox.
    expect((await fs.readdir(sandbox)).sort()).toEqual(['input', 'out']);
    expect(await listFiles(out)).toEqual(['_CON', 'abs.txt', 'drive.txt', 'ok/inner.txt', 'server/share/unc.txt']);
  });

  it('skips symbolic links and encrypted entries', async () => {
    const { out, file } = await setup(
      buildZip([
        { name: 'link', data: '/etc/passwd', unixMode: 0o120777, method: 0 },
        { name: 'secret.txt', data: 'x', flags: 1 },
        { name: 'plain.txt', data: 'y' },
      ]),
    );
    const r = await extractZip(file, out);
    expect(await listFiles(out)).toEqual(['plain.txt']);
    expect(r.skipped).toBe(2);
    expect(r.warnings.join(' ')).toMatch(/symbolic link/);
    expect(r.warnings.join(' ')).toMatch(/encrypted/);
  });

  it('skips unsupported compression methods with a reason', async () => {
    const { out, file } = await setup(buildZip([{ name: 'a.bin', data: 'x', method: 14 }, { name: 'b.txt', data: 'y' }]));
    const r = await extractZip(file, out);
    expect(r.files).toBe(1);
    expect(r.warnings.join(' ')).toMatch(/LZMA/);
  });

  it('keeps names that differ only in case apart', async () => {
    const { out, file } = await setup(buildZip([{ name: 'Readme.txt', data: '1' }, { name: 'README.txt', data: '2' }]));
    await extractZip(file, out);
    expect(await listFiles(out)).toEqual(['README (2).txt', 'Readme.txt']);
  });

  it('warns about a CRC mismatch', async () => {
    const { out, file } = await setup(buildZip([{ name: 'a.txt', data: 'hello', crc: 1234 }]));
    const r = await extractZip(file, out);
    expect(r.files).toBe(1);
    expect(r.warnings.join(' ')).toMatch(/CRC/);
  });

  it('unpacks an archive that has data in front of it', async () => {
    const zip = buildZip([{ name: 'manifest.json', data: '{}' }], { prefix: new Uint8Array(333).fill(7), relativeOffsets: true });
    const { out, file } = await setup(zip);
    await extractZip(file, out);
    expect(await fs.readFile(path.join(out, 'manifest.json'), 'utf8')).toBe('{}');
  });

  it('reads one entry into memory', async () => {
    const { file } = await setup(buildZip([{ name: 'META-INF/MANIFEST.MF', data: 'Main-Class: a.B\n' }]));
    expect(Buffer.from((await readZipEntry(file, 'META-INF/MANIFEST.MF')) ?? []).toString()).toBe('Main-Class: a.B\n');
    expect(await readZipEntry(file, 'missing')).toBeUndefined();
  });
});

describe('extractZip limits', () => {
  it('stops at too many entries', async () => {
    const { out, file } = await setup(buildZip(Array.from({ length: 20 }, (_, i) => ({ name: `f${i}.txt`, data: 'x' }))));
    await expect(extractZip(file, out, { limits: { maxEntries: 10 } })).rejects.toBeInstanceOf(LimitError);
  });

  it('stops before writing when the declared total is too large', async () => {
    const { out, file } = await setup(buildZip([{ name: 'a.txt', data: 'x'.repeat(2000) }, { name: 'b.txt', data: 'y'.repeat(2000) }]));
    await expect(extractZip(file, out, { limits: { maxTotalBytes: 3000 } })).rejects.toThrow(/would unpack to/);
    expect(await listFiles(out).catch(() => [])).toEqual([]);
  });

  it('stops a file that is larger than the per-file limit', async () => {
    const { out, file } = await setup(buildZip([{ name: 'big.txt', data: 'z'.repeat(5000) }]));
    await expect(extractZip(file, out, { limits: { maxEntryBytes: 1000 } })).rejects.toBeInstanceOf(LimitError);
  });

  it('stops an entry that unpacks to more than it declares', async () => {
    const { out, file } = await setup(buildZip([{ name: 'liar.txt', data: 'q'.repeat(100_000), declaredSize: 10 }]));
    await expect(extractZip(file, out)).rejects.toThrow(/more bytes than the archive declares/);
  });

  it('stops a zip bomb by its compression ratio', async () => {
    const { out, file } = await setup(buildZip([{ name: 'bomb.bin', data: new Uint8Array(2 * 1024 * 1024) }]));
    await expect(extractZip(file, out, { limits: { maxRatio: 50, ratioGraceBytes: 64 * 1024 } })).rejects.toThrow(/expands more than 50 times/);
  });

  it('honours cancellation', async () => {
    const { out, file } = await setup(buildZip([{ name: 'a.txt', data: 'x' }]));
    const ac = new AbortController();
    ac.abort();
    await expect(extractZip(file, out, { signal: ac.signal })).rejects.toThrow(/cancel/);
  });
});
