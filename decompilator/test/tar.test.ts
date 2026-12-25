import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TarFormatError, extractTar } from '../src/core/archive/tarExtract.js';
import { buildTar, buildTarGz } from './helpers/tar.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';

const isWin = process.platform === 'win32';

describe('extractTar', () => {
  it('unpacks files, folders, long names and the executable bit', async () => {
    const root = await tempDir();
    const longPax = `deep/${'p'.repeat(120)}.txt`;
    const longGnu = `deep/${'g'.repeat(130)}.txt`;
    const file = await writeFile(
      root,
      'a.tar.gz',
      buildTarGz([
        { name: 'top/', type: '5' },
        { name: 'top/bin/run', data: 'run', mode: 0o755 },
        { name: 'top/readme.txt', data: 'hello' },
        { name: longPax, data: 'pax' },
        { name: longGnu, data: 'gnu', longName: 'gnu' },
      ]),
    );
    const out = path.join(root, 'out');
    const r = await extractTar(file, out, { keepExecutable: true });
    expect(r.files).toBe(4);
    expect(await listFiles(out)).toEqual([longGnu, longPax, 'top/bin/run', 'top/readme.txt'].sort());
    expect(await fs.readFile(path.join(out, ...longPax.split('/')), 'utf8')).toBe('pax');
    if (!isWin) {
      expect((await fs.stat(path.join(out, 'top', 'bin', 'run'))).mode & 0o111).not.toBe(0);
      expect((await fs.stat(path.join(out, 'top', 'readme.txt'))).mode & 0o111).toBe(0);
    }
  });

  it('reads a plain tar too', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'a.tar', buildTar([{ name: 'x.txt', data: 'x' }]));
    const out = path.join(root, 'out');
    await extractTar(file, out, { gzip: false });
    expect(await listFiles(out)).toEqual(['x.txt']);
  });

  it('turns links into copies of files in the archive and never follows them out', async () => {
    const root = await tempDir();
    const file = await writeFile(
      root,
      'links.tar.gz',
      buildTarGz([
        { name: 'jre/legal/java.base/LICENSE', data: 'license' },
        { name: 'jre/legal/java.sql/LICENSE', type: '2', linkName: '../java.base/LICENSE' },
        { name: 'jre/legal/chain', type: '2', linkName: 'java.sql/LICENSE' },
        { name: 'jre/bin/hard', type: '1', linkName: 'jre/legal/java.base/LICENSE' },
        { name: 'jre/escape', type: '2', linkName: '../../outside.txt' },
        { name: 'jre/absolute', type: '2', linkName: '/etc/passwd' },
        { name: 'jre/dev/tty', type: '3' },
      ]),
    );
    const out = path.join(root, 'out');
    const r = await extractTar(file, out, {});
    for (const rel of ['jre/legal/java.sql/LICENSE', 'jre/legal/chain', 'jre/bin/hard']) {
      const p = path.join(out, ...rel.split('/'));
      expect((await fs.lstat(p)).isSymbolicLink()).toBe(false);
      expect(await fs.readFile(p, 'utf8')).toBe('license');
    }
    expect(await listFiles(out)).toEqual(['jre/bin/hard', 'jre/legal/chain', 'jre/legal/java.base/LICENSE', 'jre/legal/java.sql/LICENSE']);
    expect(r.skipped).toBe(3);
    expect(r.warnings.join('\n')).toMatch(/escape/);
    expect(r.warnings.join('\n')).toMatch(/device, FIFO/);
  });

  it('keeps hostile names inside the output folder', async () => {
    const root = await tempDir();
    const file = await writeFile(
      root,
      'evil.tar.gz',
      buildTarGz([
        { name: '../evil.txt', data: 'evil' },
        { name: '/abs/evil.txt', data: 'evil' },
        { name: 'ok.txt', data: 'ok' },
      ]),
    );
    const out = path.join(root, 'out');
    await extractTar(file, out, {});
    await expect(fs.access(path.join(root, 'evil.txt'))).rejects.toThrow();
    expect(await listFiles(root)).not.toContain('evil.txt');
    expect(await fs.readFile(path.join(out, 'ok.txt'), 'utf8')).toBe('ok');
  });

  it('applies a name mapper (strip one folder)', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 's.tar.gz', buildTarGz([{ name: 'wabt-1.0/bin/wasm-decompile', data: 'x' }, { name: 'wabt-1.0/', type: '5' }]));
    const out = path.join(root, 'out');
    await extractTar(file, out, { mapName: (n) => n.split('/').slice(1).join('/') || undefined });
    expect(await listFiles(out)).toEqual(['bin/wasm-decompile']);
  });

  it('rejects damaged archives and enforces limits', async () => {
    const root = await tempDir();
    const bad = await writeFile(root, 'bad.tar.gz', buildTarGz([{ name: 'x', data: 'x' }], { corruptFirstHeader: true }));
    await expect(extractTar(bad, path.join(root, 'o1'), {})).rejects.toBeInstanceOf(TarFormatError);

    const whole = buildTar([{ name: 'x', data: 'y'.repeat(5000) }]);
    const truncated = await writeFile(root, 'cut.tar', whole.subarray(0, 1024));
    await expect(extractTar(truncated, path.join(root, 'o2'), { gzip: false })).rejects.toBeInstanceOf(TarFormatError);

    const notGzip = await writeFile(root, 'plain.tar.gz', whole);
    await expect(extractTar(notGzip, path.join(root, 'o3'), {})).rejects.toThrow(/gzip|damaged|header/i);

    const big = await writeFile(root, 'big.tar.gz', buildTarGz([{ name: 'x', data: 'z'.repeat(10_000) }]));
    await expect(extractTar(big, path.join(root, 'o4'), { limits: { maxEntryBytes: 1000 } })).rejects.toThrow(/limit for one file/);
  });
});
