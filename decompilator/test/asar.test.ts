import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AsarError, extractAsar, readAsarHeader } from '../src/core/archive/asar.js';
import { LimitError } from '../src/core/archive/limits.js';
import { asarFromHeader, buildAsar } from './helpers/binaries.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';

describe('asar', () => {
  it('unpacks files and folders', async () => {
    const dir = await tempDir();
    const file = await writeFile(
      dir,
      'app.asar',
      buildAsar({ 'package.json': '{"main":"dist/main.js"}', dist: { 'main.js': 'console.log(1)', 'empty.txt': '' } }),
    );
    const out = path.join(dir, 'out');
    const r = await extractAsar(file, out);
    expect(r.files).toBe(3);
    expect(await listFiles(out)).toEqual(['dist/empty.txt', 'dist/main.js', 'package.json']);
    expect(await fs.readFile(path.join(out, 'dist', 'main.js'), 'utf8')).toBe('console.log(1)');
  });

  it('copies unpacked files from the folder next to the archive', async () => {
    const dir = await tempDir();
    const file = await writeFile(dir, 'app.asar', buildAsar({ 'native.node': { unpacked: true, size: 6 }, 'a.js': 'a' }));
    await writeFile(dir, 'app.asar.unpacked/native.node', 'BINARY');
    const out = path.join(dir, 'out');
    const r = await extractAsar(file, out);
    expect(r.files).toBe(2);
    expect(await fs.readFile(path.join(out, 'native.node'), 'utf8')).toBe('BINARY');
  });

  it('skips links, escaping names and data outside the archive', async () => {
    const dir = await tempDir();
    const header = {
      files: {
        'link.js': { link: '../../etc/passwd' },
        '../escape.js': { size: 1, offset: '0' },
        'beyond.js': { size: 100, offset: '0' },
        'ok.js': { size: 1, offset: '0' },
      },
    };
    const file = await writeFile(dir, 'app.asar', asarFromHeader(header, new Uint8Array(Buffer.from('x'))));
    const out = path.join(dir, 'out');
    const r = await extractAsar(file, out);
    expect(await listFiles(out)).toEqual(['ok.js']);
    expect(r.skipped).toBe(3);
    expect((await fs.readdir(dir)).sort()).toEqual(['app.asar', 'out']);
  });

  it('applies the same limits as ZIP', async () => {
    const dir = await tempDir();
    const file = await writeFile(dir, 'app.asar', buildAsar({ 'a.txt': 'x'.repeat(5000) }));
    await expect(extractAsar(file, path.join(dir, 'out'), { limits: { maxEntryBytes: 100 } })).rejects.toBeInstanceOf(LimitError);
  });

  it('rejects a damaged header', async () => {
    const dir = await tempDir();
    const bad = await writeFile(dir, 'bad.asar', new Uint8Array(32));
    await expect(readAsarHeader(bad)).rejects.toBeInstanceOf(AsarError);
    const notJson = Buffer.from(asarFromHeader({ files: {} }, new Uint8Array(0)));
    notJson.write('#', 16, 'latin1');
    const broken = await writeFile(dir, 'broken.asar', new Uint8Array(notJson));
    await expect(readAsarHeader(broken)).rejects.toThrow(/not valid JSON/);
  });
});
