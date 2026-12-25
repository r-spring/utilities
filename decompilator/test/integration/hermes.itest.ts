import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import { parseHbc, SUPPORTED_HERMES_VERSIONS } from '../../src/core/mobile/hermes/hbc.js';
import { tempDir } from '../helpers/tmp.js';
import { ok, pipeline } from './setup.js';

/**
 * Real Hermes bytecode: test/fixtures/mobile/bundle.js compiled by one Hermes compiler per
 * bytecode version (test/fixtures/mobile/hermes.sh, in .github/workflows/decompilator-mobile.yml), read
 * by the built-in disassembler through the dispatcher.
 */

const DIR = process.env['DECOMPILATOR_IT_HERMES'] ?? path.join(process.cwd(), 'build', 'hermes');

interface Fixture {
  file: string;
  expected: number;
  pkg: string;
}

// Read while the tests are collected, so each compiler gets its own test.
const fixtures: Fixture[] = readFileSync(path.join(DIR, 'hermes-fixtures.tsv'), 'utf8')
  .trim()
  .split('\n')
  .slice(1)
  .map((l) => l.split('\t'))
  .map(([file = '', expected = '0', pkg = '']) => ({ file, expected: Number(expected), pkg }));
let root: string;
let dispatcher: Dispatcher;

beforeAll(async () => {
  root = await tempDir('decompilator-hermes-');
  dispatcher = await pipeline(root);
});

describe('Hermes bytecode from real compilers', () => {
  it('covers every supported bytecode version', () => {
    const seen = fixtures.map((f) => readFileSync(path.join(DIR, f.file)).readUInt32LE(8));
    expect([...new Set(seen)].sort((a, b) => a - b)).toEqual(SUPPORTED_HERMES_VERSIONS);
  });

  for (const f of fixtures) {
    it(`${f.pkg} (bytecode ${f.expected}): functions, strings, modules, literals, switches, try/catch`, async () => {
      const file = path.join(DIR, f.file);
      const hbc = parseHbc(await fs.readFile(file));
      expect(hbc.version, f.file).toBe(f.expected);

      const entry = ok(await dispatcher.decompile(file));
      expect(entry.handlerId, f.file).toBe('mobile-hermes');
      expect(entry.record.warnings, f.file).toEqual([]);
      const out = entry.outputDir;
      const index = await fs.readFile(path.join(out, 'index.md'), 'utf8');
      expect(index, f.file).toContain(`Hermes bytecode version ${f.expected}`);
      expect(index, f.file).toContain('Modules: 2 (React Native / Metro); started with module 0');

      const modules = await fs.readFile(path.join(out, 'modules.tsv'), 'utf8');
      expect(modules.split('\n')[1], f.file).toMatch(/^0\t.*\t1\t/);
      expect(modules.split('\n')[2], f.file).toMatch(/^1\t.*\t\t/);

      const one = await fs.readFile(path.join(out, 'modules', '00000.hasm'), 'utf8');
      const two = await fs.readFile(path.join(out, 'modules', '00001.hasm'), 'utf8');
      const global = await fs.readFile(path.join(out, 'global.hasm'), 'utf8');
      const all = `${global}\n${one}\n${two}`;
      expect(all, f.file).not.toContain('; stopped:');
      expect(one, f.file).toContain('Function greet#');
      expect(one, f.file).toContain('Function classify#');
      expect(one, f.file).toContain('"hello from module one, "');
      expect(one, f.file).toContain('"the answer"');
      expect(one, f.file).toMatch(/Decompilator/);
      expect(one, f.file).toMatch(/; try L\d+ to L\d+, catch at L\d+/);
      expect(two, f.file).toContain('Function run#');
      expect(two, f.file).toContain('"module two runs with "');
      expect(global, f.file).toContain('"__d"');
      const strings = await fs.readFile(path.join(out, 'strings.txt'), 'utf8');
      expect(strings, f.file).toContain('"forty-five"');
      console.log(`${f.file}: ${hbc.functions.length} functions, ${hbc.strings.length} strings, ${(await fs.readFile(path.join(out, 'functions.tsv'), 'utf8')).split('\n').length - 2} listed`);
    });
  }
});
