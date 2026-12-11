import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CrxError, parseCrxHeader } from '../src/core/archive/crx.js';
import { extractZip } from '../src/core/archive/zipExtract.js';
import { crx2, crx3, withSignature } from './helpers/binaries.js';
import { zipOf } from './helpers/zip.js';
import { tempDir, writeFile } from './helpers/tmp.js';

const inner = (): Uint8Array => zipOf(['manifest.json', 'js/background.js'], { relativeOffsets: true });

describe('parseCrxHeader', () => {
  it('finds the ZIP in a CRX3', () => {
    const file = crx3(inner(), 100);
    expect(parseCrxHeader(file.subarray(0, 16), file.length)).toEqual({ version: 3, zipOffset: 112, headerLength: 100 });
  });

  it('finds the ZIP in a CRX2', () => {
    const file = crx2(inner(), 162, 128);
    expect(parseCrxHeader(file.subarray(0, 16), file.length)).toMatchObject({ version: 2, zipOffset: 16 + 162 + 128 });
  });

  it('explains a differential update instead of failing obscurely', () => {
    expect(() => parseCrxHeader(withSignature(16, 0, 'CrOD'), 1000)).toThrow(/differential CRX update/);
  });

  it('rejects other files, truncated headers and unknown versions', () => {
    expect(() => parseCrxHeader(withSignature(16, 0, 'PK'), 1000)).toThrow(CrxError);
    expect(() => parseCrxHeader(new Uint8Array(Buffer.from('Cr24\u0003\u0000')), 1000)).toThrow(/truncated/);
    const v4 = Buffer.alloc(16);
    v4.write('Cr24', 0, 'latin1');
    v4.writeUInt32LE(4, 4);
    expect(() => parseCrxHeader(new Uint8Array(v4), 1000)).toThrow(/version 4/);
  });

  it('says the download is incomplete when the ZIP would start past the end', () => {
    const file = crx3(new Uint8Array(0), 500);
    expect(() => parseCrxHeader(file.subarray(0, 16), file.length)).toThrow(/incomplete/);
  });
});

describe('CRX extraction', () => {
  for (const [name, build] of [
    ['CRX3', crx3],
    ['CRX2', crx2],
  ] as const) {
    it(`unpacks a ${name}`, async () => {
      const dir = await tempDir();
      const file = await writeFile(dir, 'ext.crx', build(inner()));
      const out = path.join(dir, 'out');
      const r = await extractZip(file, out);
      expect(r.files).toBe(2);
      expect(await fs.readFile(path.join(out, 'manifest.json'), 'utf8')).toBe('content of manifest.json');
    });
  }
});
