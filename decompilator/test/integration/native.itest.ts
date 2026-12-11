import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CacheEntry } from '../../src/core/cache.js';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import { FIXTURES, ok, pipeline } from './setup.js';

/**
 * Ghidra on native programs compiled in CI (.github/workflows/native.yml) by
 * test/fixtures/native/build.sh and build-msvc.ps1: gcc on Linux, clang on macOS,
 * MSVC with and without a PDB on Windows.
 *
 * Ghidra comes from DECOMPILATOR_IT_GHIDRA when set; otherwise from the pinned
 * download, with the JDK it needs, as on a machine with nothing installed (the
 * toolbox sees an empty environment). On macOS that includes building Ghidra's
 * decompiler and demangler from the sources in the release.
 */

const GHIDRA = process.env['DECOMPILATOR_IT_GHIDRA'];
const NATIVE = path.join(FIXTURES, 'native');
const isWin = process.platform === 'win32';
const exe = (name: string): string => (isWin ? `${name}.exe` : name);

/** The fixtures this platform's CI job builds; a missing one fails its test. */
const EXPECTED: Record<string, string[]> = {
  linux: ['c', 'cpp'],
  darwin: ['c', 'cpp'],
  win32: ['msvc-pdb', 'msvc-nopdb', 'msvc-cpp-pdb'],
};
const parts = EXPECTED[process.platform] ?? [];
const has = (part: string): boolean => parts.includes(part);

function fixture(part: string, name: string): string {
  const file = path.join(NATIVE, part, exe(name));
  if (!fs.existsSync(file)) throw new Error(`Fixture ${file} is missing; build it with test/fixtures/native/build.sh (or build-msvc.ps1).`);
  return file;
}

async function read(entry: CacheEntry, rel: string): Promise<string> {
  return fsp.readFile(path.join(entry.outputDir, ...rel.split('/')), 'utf8');
}

/** The text of every function file whose name ends with `_<name>.c`. */
async function functionFile(entry: CacheEntry, name: string): Promise<string | undefined> {
  const dir = path.join(entry.outputDir, 'functions');
  const stack = [dir];
  while (stack.length > 0) {
    const d = stack.pop() as string;
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name.endsWith(`_${name}.c`)) return fsp.readFile(p, 'utf8');
    }
  }
  return undefined;
}

describe('Ghidra on native programs', () => {
  let dispatcher: Dispatcher;

  beforeAll(async () => {
    // Not tempDir(): that is emptied after each test, and the results are shared by all of them.
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'decompilator-native-'));
    dispatcher = await pipeline(root, GHIDRA ? { ghidraPath: GHIDRA } : {});
  });

  it('knows which fixtures this platform builds', () => {
    expect(parts.length, `no native fixtures are expected on ${process.platform}`).toBeGreaterThan(0);
  });

  it.runIf(has('c') || has('msvc-pdb'))('decompiles a C program: main first, named functions, strings and imports', async () => {
    const binary = has('c') ? fixture('c', 'hello') : fixture('msvc-pdb', 'hello');
    const entry = ok(await dispatcher.decompile(binary));
    expect(entry.handlerId).toBe('native-ghidra');

    // main opens first (Mach-O symbols keep their leading underscore).
    expect(entry.record.primary).toMatch(/^functions\/.*_main\.c$/);
    const main = await read(entry, entry.record.primary ?? '');
    expect(main).toMatch(/(\b|_)main\s*\(/);
    expect(main).toContain('compute_checksum');
    expect(main).not.toMatch(/Decompiling failed/);

    const checksum = await functionFile(entry, 'compute_checksum');
    expect(checksum, 'compute_checksum.c').toBeDefined();
    expect(checksum).toMatch(/compute_checksum\s*\(/);
    expect(checksum).toMatch(/strlen/);
    expect(checksum).not.toMatch(/Decompiling failed/);

    const index = await read(entry, 'index.md');
    expect(index).toMatch(/\| _?main \| [0-9a-f]+ \| \d+ \| ok \|/);
    expect(index).toMatch(/\| _?compute_checksum \| [0-9a-f]+ \| \d+ \| ok \|/);
    expect((await read(entry, 'functions.tsv')).split('\n')[0]).toBe('name\taddress\tsize\tstatus\tfile\treason');
    expect(await read(entry, 'strings.txt')).toContain('checksum(%s) = %d');
    expect(await read(entry, 'imports.txt')).toMatch(/printf/);
  });

  it.runIf(has('msvc-nopdb'))('decompiles a program without symbols and says the names are placeholders', async () => {
    const entry = ok(await dispatcher.decompile(fixture('msvc-nopdb', 'hello')));
    expect(entry.handlerId).toBe('native-ghidra');
    expect(entry.record.primary).toMatch(/^functions\/.*\.c$/);
    const index = await read(entry, 'index.md');
    expect(index).toMatch(/FUN_[0-9a-f]+/);
    expect(await read(entry, 'strings.txt')).toContain('checksum(%s) = %d');
  });

  it.runIf(has('cpp') || has('msvc-cpp-pdb'))('recovers C++ class names and virtual methods', async () => {
    const binary = has('cpp') ? fixture('cpp', 'shapes') : fixture('msvc-cpp-pdb', 'shapes');
    const entry = ok(await dispatcher.decompile(binary));
    expect(entry.record.primary).toMatch(/_main\.c$/);
    const index = await read(entry, 'index.md');
    for (const name of ['Circle::area', 'Square::area', 'Circle::kind']) expect(index, name).toContain(name);
    expect(await functionFile(entry, 'make_shape'), 'make_shape').toBeDefined();
  });
});
