import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { XzError, decodeXz, isXz } from '../src/core/archive/xz.js';
import { extractTar } from '../src/core/archive/tarExtract.js';
import { buildTar } from './helpers/tar.js';
import { tempDir, writeFile } from './helpers/tmp.js';
import { xzStore } from './helpers/xz.js';

/** Deterministic test data: text, noise, and x86-like call instructions. */
function sample(size: number): Buffer {
  const out = Buffer.alloc(size);
  let seed = 12345;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed;
  };
  const words = ['decompile', 'layer', 'archive', 'python', 'module', 'source', 'bundle', '\n'];
  let o = 0;
  while (o < size) {
    const kind = rnd() % 3;
    if (kind === 0) {
      const w = Buffer.from(`${words[rnd() % words.length]} `);
      w.copy(out, o);
      o += w.length;
    } else if (kind === 1) {
      out[o++] = 0xe8; // call rel32
      out.writeInt32LE((rnd() % 0x10000) - 0x8000, Math.min(o, size - 4));
      o += 4;
    } else {
      for (let i = 0; i < 16 && o < size; i++) out[o++] = rnd() & 0xff;
    }
  }
  return out.subarray(0, size);
}

function xzProgram(): boolean {
  try {
    return spawnSync('xz', ['--version'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
}

function xz(args: string[], input: Buffer): Buffer {
  const r = spawnSync('xz', ['-c', ...args], { input, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`xz ${args.join(' ')} failed: ${String(r.stderr)}`);
  return r.stdout;
}

describe('decodeXz', () => {
  it('reads a stream built by hand with stored LZMA2 chunks and a CRC32 check', () => {
    const data = sample(200_000);
    const file = xzStore(data);
    expect(isXz(file)).toBe(true);
    expect(decodeXz(file).equals(data)).toBe(true);
    expect(decodeXz(xzStore(Buffer.alloc(0))).length).toBe(0);
  });

  it('reads concatenated streams with padding between them', () => {
    const a = sample(1000);
    const b = Buffer.from('second stream');
    const joined = Buffer.concat([xzStore(a), Buffer.alloc(8), xzStore(b)]);
    expect(decodeXz(joined).equals(Buffer.concat([a, b]))).toBe(true);
  });

  it('refuses damaged, truncated and oversized data with a clear message', () => {
    const data = sample(5000);
    expect(() => decodeXz(xzStore(data, { corruptCheck: true }))).toThrow(XzError);
    expect(() => decodeXz(xzStore(data, { corruptCheck: true }))).toThrow(/CRC32/);
    const good = xzStore(data);
    expect(() => decodeXz(good.subarray(0, good.length - 20))).toThrow(XzError);
    const badHeader = Buffer.from(good);
    badHeader[7] = 0x04;
    expect(() => decodeXz(badHeader)).toThrow(XzError);
    expect(() => decodeXz(good, { maxOutputBytes: 1000 })).toThrow(XzError);
    expect(() => decodeXz(Buffer.from('not xz at all'))).toThrow(/signature/);
  });

  it('feeds extractTar (compression "xz")', async () => {
    const root = await tempDir();
    const tar = buildTar([
      { name: 'pkg/', type: '5' },
      { name: 'pkg/bin/tool', data: 'tool', mode: 0o755 },
      { name: 'pkg/readme.txt', data: 'hello' },
    ]);
    const file = await writeFile(root, 'a.tar.xz', xzStore(tar));
    const out = path.join(root, 'out');
    const r = await extractTar(file, out, { compression: 'xz', keepExecutable: true });
    expect(r.files).toBe(2);
    expect(await fs.readFile(path.join(out, 'pkg', 'readme.txt'), 'utf8')).toBe('hello');
  });

  const hasXz = xzProgram();
  // The xz program exists on the Linux and macOS runners; Windows runs the tests above only.
  it.skipIf(!hasXz)('decodes what the real xz program writes: presets, checks, filters and blocks', () => {
    const data = sample(600_000);
    const cases: string[][] = [
      ['-0'],
      ['-6'],
      ['-9e'],
      ['--check=none'],
      ['--check=crc32'],
      ['--check=crc64'],
      ['--check=sha256'],
      ['--x86', '--lzma2=preset=6'],
      ['--delta=dist=4', '--lzma2=preset=1'],
      ['--block-size=65536', '-6'],
      ['--lzma2=preset=6,lc=0,lp=2,pb=0'],
      ['--lzma2=preset=6,lc=4,lp=0,pb=4'],
    ];
    for (const args of cases) {
      const packed = xz(args, data);
      const decoded = decodeXz(packed);
      expect(decoded.length, args.join(' ')).toBe(data.length);
      expect(decoded.equals(data), args.join(' ')).toBe(true);
    }
    // Highly repetitive data (long matches, rep matches) and incompressible data (stored chunks).
    const repetitive = Buffer.from('abcabcabcabd'.repeat(50_000));
    expect(decodeXz(xz(['-9'], repetitive)).equals(repetitive)).toBe(true);
    const noise = Buffer.alloc(300_000);
    for (let i = 0, s = 7; i < noise.length; i++) {
      s = (s * 214013 + 2531011) & 0xffffffff;
      noise[i] = (s >>> 16) & 0xff;
    }
    expect(decodeXz(xz(['-6'], noise)).equals(noise)).toBe(true);
  });
});
