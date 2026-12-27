import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CacheEntry } from '../../src/core/cache.js';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import { GhidraProjectStore } from '../../src/core/native/ghidraProject.js';
import { GhidraSessions, PENDING_RE } from '../../src/core/native/ghidraSession.js';
import { ToolchainManager } from '../../src/core/toolchain/manager.js';
import { sha256File } from '../../src/core/util/hash.js';
import { Toolbox } from '../../src/core/toolchain/toolbox.js';
import { FIXTURES, REPO, TOOLCHAIN, logger, ok, pipeline } from './setup.js';

/**
 * Ghidra on native programs compiled in CI (.github/workflows/decompilator-native.yml) by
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
  linux: ['c', 'cpp', 'cpp-stripped', 'go', 'go-stripped', 'rust'],
  darwin: ['c', 'cpp', 'go', 'rust'],
  win32: ['msvc-pdb', 'msvc-nopdb', 'msvc-cpp-pdb', 'msvc-cpp-lost-pdb', 'msvc-cpp-twins', 'go', 'rust'],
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
    expect(checksum).toMatch(/strlen\s*\(/);
    expect(checksum).not.toMatch(/Decompiling failed/);

    const index = await read(entry, 'index.md');
    expect(index).toMatch(/\| _?main \| [0-9a-f]+ \| \d+ \| ok \|/);
    expect(index).toMatch(/\| _?compute_checksum \| [0-9a-f]+ \| \d+ \| ok \|/);
    expect((await read(entry, 'functions.tsv')).split('\n')[0]).toBe('name\taddress\tsize\tstatus\tfile\treason\tnamespace');
    expect(main).toMatch(/\/\* Calls: .*compute_checksum/);
    expect(checksum).toMatch(/\/\* Called by: .*main/);
    expect(await read(entry, 'sections.txt')).toMatch(/(^|\n)_*\.?text\t/);
    expect(await read(entry, 'callgraph.txt')).toMatch(/ {2}-> _?compute_checksum @ /);
    expect(await read(entry, 'strings.txt')).toContain('checksum(%s) = %d');
    expect(await read(entry, 'imports.txt')).toMatch(/printf/);
    if (has('msvc-pdb')) expect(await read(entry, 'imports.txt')).toMatch(/^KERNEL32\.DLL\t\w+$/m);
  });

  it.runIf(has('msvc-nopdb'))('finds main in a program without symbols, and leaves placeholders elsewhere', async () => {
    const entry = ok(await dispatcher.decompile(fixture('msvc-nopdb', 'hello')));
    expect(entry.handlerId).toBe('native-ghidra');
    expect(entry.record.primary).toMatch(/^functions\/.*_main\.c$/);
    expect(await read(entry, entry.record.primary ?? '')).toMatch(/printf|checksum\(%s\)/);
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
    const makeShape = await functionFile(entry, 'make_shape');
    expect(makeShape, 'make_shape').toBeDefined();
    if (has('cpp') && process.platform === 'linux') {
      // DWARF (-g) gives the parameters their source names.
      expect(makeShape).toMatch(/make_shape\s*\(\s*int\s+which\b/);
    }
  });

  it.runIf(has('cpp-stripped'))('names C++ classes from run-time type information when the symbols are stripped', async () => {
    const entry = ok(await dispatcher.decompile(fixture('cpp-stripped', 'shapes')));
    const index = await read(entry, 'index.md');
    for (const name of ['Circle', 'Square']) expect(index, name).toContain(`${name}::`);
  });

  it.runIf(has('msvc-cpp-lost-pdb'))('names C++ classes when the PDB the program names is not there', async () => {
    const entry = ok(await dispatcher.decompile(fixture('msvc-cpp-lost-pdb', 'shapes')));
    const index = await read(entry, 'index.md');
    for (const name of ['Circle', 'Square']) expect(index, name).toContain(`${name}::`);
    expect(entry.record.primary, 'main').toMatch(/_main\.c$/);
    expect(entry.record.warnings, 'a missing PDB is a note, not a warning').toEqual([]);
    expect(index).toMatch(/shapes\.pdb", which were not found next to it/);
  });

  it.runIf(has('msvc-cpp-twins'))('names C++ classes when some of them share one name', async () => {
    const entry = ok(await dispatcher.decompile(fixture('msvc-cpp-twins', 'twins')));
    expect(entry.record.warnings, 'class recovery is not stopped by them').toEqual([]);
    const index = await read(entry, 'index.md');
    expect(index).toMatch(/\d+ C\+\+ classes had the name of another one/);
    expect(index).toContain('Reporter::');
    expect(index, 'the second lambda has a class of its own').toMatch(/_Func_impl_no_alloc<[^|]*>_2::/);
  });

  it.runIf(has('go'))('recovers Go function names, also from a stripped program', async () => {
    for (const part of ['go', 'go-stripped'].filter(has)) {
      const entry = ok(await dispatcher.decompile(fixture(part, 'hello')));
      const index = await read(entry, 'index.md');
      expect(index, `${part}: computeChecksum`).toMatch(/main[.:]+computeChecksum/);
      expect(index, `${part}: AddText`).toMatch(/Counter\)?[.:]+AddText/);
      expect(entry.record.primary, `${part}: main.main opens first`).toMatch(/main\.c$/);
      const main = await read(entry, entry.record.primary ?? '');
      expect(main, `${part}: main calls computeChecksum`).toMatch(/computeChecksum/);
    }
  });

  it.runIf(has('rust'))('demangles Rust names', async () => {
    const entry = ok(await dispatcher.decompile(fixture('rust', 'hello')));
    const index = await read(entry, 'index.md');
    if (process.platform === 'win32') {
      // A Windows build keeps no symbol table: names come from the PDB, which without
      // debug information (no -g) names only the functions with public symbols.
      expect(index).toMatch(/hello::main/);
    } else {
      expect(index).toMatch(/hello::compute_checksum/);
      // v0 mangling (rustc's default) demangles an inherent method as <hello::Counter>::add_text.
      expect(index).toMatch(/<?hello::Counter>?::add_text/);
    }
    expect(index, 'crate hashes are removed').not.toMatch(/hello\[[0-9a-f]+\]/);
    expect(index).not.toMatch(/_ZN5hello16compute_checksum/);
  });});

/** A toolbox like the pipeline's: pinned downloads, nothing from the runner's environment. */
function toolbox(): Toolbox {
  return new Toolbox({
    manager: new ToolchainManager(TOOLCHAIN, { logger }),
    settings: () => (GHIDRA ? { ghidraPath: GHIDRA } : {}),
    env: {},
    confirmDownload: () => Promise.resolve(true),
    logger,
  });
}

describe('Ghidra sessions', () => {
  it.runIf(has('c') || has('msvc-pdb'))('analyses once, then decompiles functions on demand in the same process', async () => {
    const binary = has('c') ? fixture('c', 'hello') : fixture('msvc-pdb', 'hello');
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'decompilator-sessions-'));
    const sessions = new GhidraSessions({
      toolbox: toolbox(),
      resourcesDir: REPO,
      store: new GhidraProjectStore(path.join(root, 'projects'), { logger }),
      logger,
      processTimeoutMs: () => 20 * 60_000,
      idleMs: 0,
    });
    try {
      const s = await sessions.open(binary);
      expect(s.info.analysedNow).toBe(true);
      expect(s.info.functionCount).toBeGreaterThan(1);
      expect(sessions.stats).toEqual({ analyses: 1, launches: 1 });
      const pid = s.pid;

      const functions = await s.listFunctions();
      // The functions themselves, not MSVC's incremental-link jump stubs of the same name.
      const main = functions.find((f) => !f.thunk && /^_?main$/.test(f.name));
      const checksum = functions.find((f) => !f.thunk && /^_?compute_checksum$/.test(f.name));
      expect(main, 'main').toBeDefined();
      expect(checksum, 'compute_checksum').toBeDefined();
      if (!main || !checksum) return;
      expect(checksum.file).toMatch(/^functions\/.*_compute_checksum\.c$/);
      expect(checksum.nameSource).toBe('imported');

      // Two functions from one analysis: the second costs no new process and no analysis.
      const first = await s.decompileFunction(checksum.name);
      expect(first.status).toBe('ok');
      expect(first.code).toMatch(/strlen\s*\(/);
      const second = await s.decompileFunction(main.address);
      expect(second.status).toBe('ok');
      expect(second.function.name).toBe(main.name);
      expect(second.code).toContain(checksum.name);
      expect(sessions.stats).toEqual({ analyses: 1, launches: 1 });
      expect(s.pid).toBe(pid);

      const refs = await s.xrefs(checksum.name);
      expect(refs.callers.map((c) => c.fullName)).toContain(main.fullName);
      expect(refs.references.some((r) => r.kind === 'call' && r.fromFunction?.fullName === main.fullName)).toBe(true);
      const strings = await s.strings({ contains: 'CHECKSUM(' });
      expect(strings.total).toBeGreaterThan(0);
      expect(strings.items.some((i) => i.value.startsWith('checksum(%s) = %d'))).toBe(true);

      // Export with nothing decompiled ahead but main: the others wait for their file to be opened.
      const out = path.join(root, 'out');
      const summary = await s.export(out, { aheadSeconds: 0, timeoutSeconds: 60, title: 'hello', notes: ['a note'], timeoutMs: 10 * 60_000 });
      expect(summary.primary).toBe(main.file);
      expect(summary.decompiled + summary.failed).toBe(1);
      expect(summary.pending).toBe(summary.total - 1);
      const pendingText = await fsp.readFile(path.join(out, ...checksum.file.split('/')), 'utf8');
      const marker = PENDING_RE.exec(pendingText);
      expect(marker?.[1]).toBe(checksum.address);
      const filled = await s.decompileFile(marker?.[1] ?? '');
      expect(filled.status).toBe('ok');
      expect(filled.text).not.toMatch(PENDING_RE);
      expect(filled.text).toMatch(/strlen\s*\(/);
      expect(await fsp.readFile(path.join(out, 'index.md'), 'utf8')).toMatch(/decompiled when opened: [1-9]/);

      // Decompile the rest side by side; what was filled in by hand is not done again.
      let left = await s.fill(out, { seconds: 60, timeoutSeconds: 60, workers: 3 });
      for (let i = 0; left.pending > 0 && i < 20; i++) left = await s.fill(out, { seconds: 60, timeoutSeconds: 60, workers: 3 });
      expect(left).toMatchObject({ total: summary.total, pending: 0 });
      expect(left.decompiled).toBeGreaterThan(1);
      expect(await s.fillSave(out)).toMatchObject({ pending: 0, decompiled: left.decompiled });
      const index = await fsp.readFile(path.join(out, 'index.md'), 'utf8');
      expect(index).toMatch(/decompiled when opened: 0\n/);
      expect(index).toMatch(/- a note\n/);
      expect(index).not.toMatch(/\| pending \|/);
      expect(await fsp.readFile(path.join(out, 'functions.tsv'), 'utf8')).not.toMatch(/\tpending\t/);
      expect(await fsp.readFile(path.join(out, ...checksum.file.split('/')), 'utf8')).toMatch(/strlen\s*\(/);

      // The same program written with one decompiler and with several is the same.
      const one = path.join(root, 'one');
      const many = path.join(root, 'many');
      const all = { aheadSeconds: 600, timeoutSeconds: 60, title: 'hello', notes: [], timeoutMs: 10 * 60_000 };
      await s.export(one, { ...all, workers: 1 });
      await s.export(many, { ...all, workers: 4 });
      for (const f of ['functions.tsv', 'callgraph.txt', checksum.file, main.file]) {
        expect(await fsp.readFile(path.join(many, ...f.split('/')), 'utf8'), f).toBe(await fsp.readFile(path.join(one, ...f.split('/')), 'utf8'));
      }

      // A renamed function keeps its name in the saved project.
      const renamed = await s.rename(checksum.address, 'sum_of_bytes');
      expect(renamed).toMatchObject({ name: 'sum_of_bytes', nameSource: 'user', address: checksum.address });
      await sessions.closeAll();
      expect(s.open).toBe(false);

      // Opening again reuses the saved analysis.
      const again = await sessions.open(binary);
      expect(again.info.analysedNow).toBe(false);
      expect(sessions.stats).toEqual({ analyses: 1, launches: 2 });
      expect((await again.listFunctions()).find((f) => f.address === checksum.address)?.name).toBe('sum_of_bytes');
    } finally {
      await sessions.dispose();
    }
  });

  it.runIf(has('cpp') || has('msvc-cpp-pdb'))('gives a quick look, then replaces it with the full analysis and keeps the names given meanwhile', async () => {
    const binary = has('cpp') ? fixture('cpp', 'shapes') : fixture('msvc-cpp-pdb', 'shapes');
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'decompilator-quick-'));
    const store = new GhidraProjectStore(path.join(root, 'projects'), { logger });
    const sessions = new GhidraSessions({ toolbox: toolbox(), resourcesDir: REPO, store, logger, processTimeoutMs: () => 20 * 60_000, idleMs: 0 });
    try {
      const sha = await sha256File(binary);
      const input = { path: binary, name: path.basename(binary), extension: path.extname(binary) };
      const steps: string[] = [];
      const tools = await sessions.tools('shapes', undefined, undefined);
      const quick = await sessions.openForRun(sha, input, tools, { quick: true, progress: { report: (u) => steps.push(u.message ?? '') } });
      expect(quick.state.quick).toBe(true);
      expect(quick.info.notes.join(' ')).toMatch(/Quick look/);
      expect(steps.some((x) => x.startsWith('Ghidra, quick look: ')), 'names the step').toBe(true);
      const f = (await quick.listFunctions()).find((x) => !x.thunk && x.name.includes('make_shape'));
      expect(f, 'make_shape').toBeDefined();
      await quick.rename(f?.address ?? '', 'shape_factory');

      await sessions.finishAnalysis(sha, input, { timeoutMs: 20 * 60_000 });
      expect(quick.open, 'the quick look is closed').toBe(false);
      const full = await sessions.openForRun(sha, input, tools, { fullOnly: true });
      expect(full.state.quick).toBeUndefined();
      expect(sessions.stats.analyses).toBe(2);
      expect((await full.listFunctions()).find((x) => x.address === f?.address)?.name).toBe('shape_factory');
    } finally {
      await sessions.dispose();
    }
  });
});