import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../helpers/tmp.js';
import { FIXTURES, exists, ok, pipeline, readTexts } from './setup.js';

/**
 * Ghidra headless on a small C program compiled in CI, with the Java the toolbox
 * finds or downloads (a JDK 25 for Ghidra 12.2). Runs where DECOMPILATOR_IT_GHIDRA
 * names a Ghidra installation (the "ghidra" CI job).
 */

const GHIDRA = process.env['DECOMPILATOR_IT_GHIDRA'];

describe('Ghidra', () => {
  it('decompiles main and a named function to C, with the index, strings and imports', async () => {
    if (!GHIDRA) throw new Error('Set DECOMPILATOR_IT_GHIDRA to a Ghidra installation folder to run this test.');
    const binary = path.join(FIXTURES, 'hello');
    if (!(await exists(binary))) throw new Error(`Fixture ${binary} is missing; run test/fixtures/build.sh <out> native first.`);

    const root = await tempDir('decompilator-ghidra-');
    const dispatcher = await pipeline(root, { ghidraPath: GHIDRA });
    const entry = ok(await dispatcher.decompile(binary));
    expect(entry.handlerId).toBe('native-ghidra');

    // main opens first.
    expect(entry.record.primary).toMatch(/^functions\/.*_main\.c$/);
    const main = await fs.readFile(path.join(entry.outputDir, ...(entry.record.primary ?? '').split('/')), 'utf8');
    expect(main).toMatch(/\bmain\s*\(/);
    expect(main).toContain('compute_checksum');
    expect(main).not.toMatch(/Decompiling failed/);

    const functions = await readTexts(path.join(entry.outputDir, 'functions'), /\.c$/);
    const checksum = [...functions.entries()].find(([name]) => name.endsWith('_compute_checksum.c'));
    expect(checksum, 'compute_checksum.c').toBeDefined();
    expect(checksum?.[1]).toMatch(/compute_checksum\s*\(/);
    expect(checksum?.[1]).toMatch(/strlen/);
    expect(checksum?.[1]).not.toMatch(/Decompiling failed/);

    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toMatch(/\| main \| [0-9a-f]+ \| \d+ \| ok \|/);
    expect(index).toMatch(/\| compute_checksum \| [0-9a-f]+ \| \d+ \| ok \|/);
    const tsv = await fs.readFile(path.join(entry.outputDir, 'functions.tsv'), 'utf8');
    expect(tsv.split('\n')[0]).toBe('name\taddress\tsize\tstatus\tfile\treason');

    expect(await fs.readFile(path.join(entry.outputDir, 'strings.txt'), 'utf8')).toContain('checksum(%s) = %d');
    expect(await fs.readFile(path.join(entry.outputDir, 'imports.txt'), 'utf8')).toMatch(/printf/);
    expect(await fs.readFile(path.join(entry.outputDir, 'exports.txt'), 'utf8')).toMatch(/_start|main|entry/);
  });
});
