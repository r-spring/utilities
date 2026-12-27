import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectBytes } from '../src/core/detect/index.js';
import { findSiblingPdb, goBuildVersion, nativeTraits, readNativeTraits } from '../src/core/detect/native.js';
import { parsePe } from '../src/core/detect/pe.js';
import { bufferSource } from '../src/core/detect/source.js';
import { GhidraHandler, stagePdb } from '../src/core/handlers/ghidra.js';
import { decompilerSources, ghidraOsDir, mapLimit, nativePaths, prepareGhidra } from '../src/core/native/ghidraNatives.js';
import { AnalysisProgress, clock, describeStep } from '../src/core/native/analysisProgress.js';
import { decompileAllFunctions, timeLeft, type Fillable } from '../src/core/native/fill.js';
import { GhidraProjectStore, wantsClassRecovery, type ProjectState } from '../src/core/native/ghidraProject.js';
import { GhidraSessions, PENDING_RE, type ExportSummary } from '../src/core/native/ghidraSession.js';
import { LAUNCHER_MAX_FUNCTIONS, findProgramBehind } from '../src/core/native/launcher.js';
import { MAX_DECOMPILE_WORKERS, decompileWorkers, gcThreads } from '../src/core/native/resources.js';
import { MARKER, ToolchainManager } from '../src/core/toolchain/manager.js';
import { Toolbox, hasLargeDownload } from '../src/core/toolchain/toolbox.js';
import { nullLogger } from '../src/core/types.js';
import { ResultCache, type ResultRecord } from '../src/core/cache.js';
import { buildElf, buildMachO64, buildPe } from './helpers/binaries.js';
import { harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';

/** A PE whose debug directory names `pdbPath` (a CodeView RSDS record in .rdata). */
async function peWithPdb(pdbPath: string): Promise<Uint8Array> {
  const pe = Buffer.from(buildPe({ sections: [{ name: '.text', data: 'code' }, { name: '.rdata', data: new Uint8Array(400) }] }));
  const info = await parsePe(bufferSource(pe), pe.subarray(0, 65536));
  const rdata = info?.sections[1];
  if (!rdata) throw new Error('no .rdata');
  const at = rdata.rawOffset;
  const age = Buffer.alloc(4);
  age.writeUInt32LE(3);
  const cv = Buffer.concat([Buffer.from('RSDS', 'latin1'), Buffer.from('00112233445566778899aabbccddeeff', 'hex'), age, Buffer.from(`${pdbPath}\u0000`, 'utf8')]);
  pe.writeUInt32LE(2, at + 12); // IMAGE_DEBUG_TYPE_CODEVIEW
  pe.writeUInt32LE(cv.length, at + 16);
  pe.writeUInt32LE(rdata.virtualAddress + 28, at + 20);
  pe.writeUInt32LE(at + 28, at + 24);
  cv.copy(pe, at + 28);
  const dirs = 0x80 + 24 + 112; // 64-bit optional header data directories
  pe.writeUInt32LE(rdata.virtualAddress, dirs + 6 * 8);
  pe.writeUInt32LE(28, dirs + 6 * 8 + 4);
  return new Uint8Array(pe);
}

/** A PE whose import table names these DLLs. */
async function peImporting(dlls: string[], dll = false): Promise<Uint8Array> {
  const pe = Buffer.from(buildPe({ dll, sections: [{ name: '.text', data: 'code' }, { name: '.rdata', data: new Uint8Array(2000) }] }));
  const info = await parsePe(bufferSource(pe), pe.subarray(0, 65536));
  const rdata = info?.sections[1];
  if (!rdata) throw new Error('no .rdata');
  let nameAt = 20 * (dlls.length + 1);
  dlls.forEach((name, i) => {
    pe.writeUInt32LE(rdata.virtualAddress + nameAt, rdata.rawOffset + i * 20 + 12);
    pe.write(`${name}\u0000`, rdata.rawOffset + nameAt, 'latin1');
    nameAt += name.length + 1;
  });
  pe.writeUInt32LE(rdata.virtualAddress, 0x80 + 24 + 112 + 8);
  return new Uint8Array(pe);
}

/** Write a fake managed Ghidra install (marker + application.properties). */
async function fakeManagedGhidra(toolchain: string): Promise<string> {
  const dir = path.join(toolchain, 'ghidra', '12.2');
  await writeFile(dir, 'Ghidra/application.properties', 'application.name=Ghidra\napplication.version=12.2\napplication.java.min=25\n');
  await writeFile(
    dir,
    MARKER,
    JSON.stringify({ schema: 1, id: 'ghidra', version: '12.2', sha256: 'x', url: 'u', size: 1, entry: 'Ghidra/application.properties', platform: 'linux-x64', installedAt: new Date().toISOString() }),
  );
  return dir;
}

describe('native traits', () => {
  it('reads the PDB a Windows program names, and finds it next to the program', async () => {
    const pe = await peWithPdb('D:\\build\\out\\Prog.pdb');
    const traits = await nativeTraits(bufferSource(pe));
    expect(traits).toMatchObject({ format: 'pe', symbols: 'pdb', debugInfo: 'PDB' });
    expect(traits?.pdb).toEqual({ path: 'D:\\build\\out\\Prog.pdb', guid: '33221100-5544-7766-8899-AABBCCDDEEFF', age: 3 });
    expect(traits?.notes.join(' ')).toMatch(/names the PDB "D:\\build\\out\\Prog\.pdb"/);

    const root = await tempDir();
    const exe = await writeFile(root, 'app/tool.exe', pe);
    expect(await findSiblingPdb(exe, traits?.pdb?.path)).toBeUndefined();
    await writeFile(root, 'app/tool.pdb', 'pdb');
    expect(await findSiblingPdb(exe, traits?.pdb?.path)).toBe(path.join(root, 'app', 'tool.pdb'));
    await writeFile(root, 'app/Prog.pdb', 'pdb');
    expect(await findSiblingPdb(exe, traits?.pdb?.path)).toBe(path.join(root, 'app', 'Prog.pdb'));
    // A hostile recorded name never leaves the folder.
    expect(await findSiblingPdb(exe, '..\\..\\secret:stream.pdb')).toBe(path.join(root, 'app', 'tool.pdb'));
  });

  it('says plainly when a Windows program has no symbols at all', async () => {
    const traits = await nativeTraits(bufferSource(buildPe()));
    expect(traits).toMatchObject({ symbols: 'stripped', debugInfo: 'none', cppRtti: false });
    expect(traits?.notes.join(' ')).toMatch(/placeholder names such as FUN_/);
  });

  it('sees MSVC RTTI and a Go build in a PE', async () => {
    const cpp = await nativeTraits(bufferSource(buildPe({ sections: [{ name: '.text', data: 'c' }, { name: '.rdata', data: '..?AVCircle@@..' }] })));
    expect(cpp).toMatchObject({ cppRtti: true, languages: ['C++'] });
    const go = await nativeTraits(
      bufferSource(buildPe({ sections: [{ name: '.text', data: '\u00ff Go build ID: "abc"' }, { name: '.data', data: goBuildInfo('go1.23.4') }] })),
    );
    expect(go).toMatchObject({ languages: ['Go'], goVersion: 'go1.23.4' });
  });

  it('reads DWARF, symbols and C++ RTTI from an ELF, and says when it is stripped', async () => {
    const rich = buildElf({
      sections: [
        { name: '.text', data: 'code' },
        { name: '.dynstr', type: 3, data: '\u0000_ZTVN10__cxxabiv117__class_type_infoE\u0000__cxa_throw\u0000' },
        { name: '.symtab', type: 2, data: new Uint8Array(48) },
        { name: '.strtab', type: 3, data: '\u0000main\u0000' },
        { name: '.debug_info', data: 'dwarf' },
      ],
    });
    expect(await nativeTraits(bufferSource(rich))).toMatchObject({ symbols: 'present', debugInfo: 'DWARF', cppRtti: true, languages: ['C++'] });

    const stripped = await nativeTraits(bufferSource(buildElf({ sections: [{ name: '.text', data: 'code' }] })));
    expect(stripped).toMatchObject({ symbols: 'stripped', debugInfo: 'none' });
    expect(stripped?.notes.join(' ')).toMatch(/Stripped: .*FUN_/);

    const go = await nativeTraits(bufferSource(buildElf({ sections: [{ name: '.text', data: 'code' }, { name: '.go.buildinfo', data: goBuildInfo('go1.25.1') }] })));
    expect(go).toMatchObject({ languages: ['Go'], goVersion: 'go1.25.1', symbols: 'stripped' });
    // Go's own metadata names the functions, so no "stripped" warning.
    expect(go?.notes.join(' ')).not.toMatch(/Stripped/);
    expect(go?.notes.join(' ')).toMatch(/Go \(go1\.25\.1\)/);
  });

  it('names Swift in a Mach-O and adds the traits to the detection report', async () => {
    expect(await nativeTraits(bufferSource(buildMachO64({ sections: ['__text', '__swift5_types'] })))).toMatchObject({ format: 'macho', languages: ['Swift'] });
    const r = await detectBytes(buildElf({ sections: [{ name: '.text', data: 'x' }, { name: '.debug_info', data: 'd' }, { name: '.symtab', type: 2, data: new Uint8Array(24) }] }), 'prog');
    expect(r.matches[0]?.details).toMatchObject({ symbols: 'present', debugInfo: 'DWARF', cppRtti: false });
    expect(r.notes.join(' ')).toMatch(/DWARF/);
  });

  it('reads the Go version from build information', () => {
    expect(goBuildVersion(goBuildInfo('go1.22.5'))).toBe('go1.22.5');
    expect(goBuildVersion(new Uint8Array(64))).toBeUndefined();
  });

  it('is undefined for files that are not native programs', async () => {
    const root = await tempDir();
    expect(await readNativeTraits(await writeFile(root, 'a.txt', 'hello'))).toBeUndefined();
  });
});

/** Go 1.18+ build information: magic, pointer size, flags (inline strings), then the version. */
function goBuildInfo(version: string): Uint8Array {
  const head = Buffer.alloc(32);
  Buffer.from('\u00ff Go buildinf:', 'latin1').copy(head, 0);
  head[14] = 8;
  head[15] = 2;
  return new Uint8Array(Buffer.concat([Buffer.from('pad'), head, Buffer.from([version.length]), Buffer.from(version, 'latin1'), Buffer.from([0])]));
}

describe('launchers', () => {
  const MB = 1024 * 1024;

  it('sends the user of a small launcher to the DLL that holds the program', async () => {
    const root = await tempDir();
    const exe = await writeFile(root, 'app/Tool.exe', await peImporting(['small.dll', 'libTool.dll', 'KERNEL32.dll', 'MSVCP140.dll', '..\\outside.dll']));
    const traits = await readNativeTraits(exe);
    expect(traits?.importedDlls).toEqual(['small.dll', 'libTool.dll', 'KERNEL32.dll', 'MSVCP140.dll', '..\\outside.dll']);
    expect(await findProgramBehind(exe, 88, traits), 'nothing beside it').toBeUndefined();

    await writeFile(root, 'app/small.dll', new Uint8Array(1000));
    await writeFile(root, 'app/MSVCP140.dll', new Uint8Array(4 * MB));
    await writeFile(root, 'outside.dll', new Uint8Array(4 * MB));
    expect(await findProgramBehind(exe, 88, traits), 'only a small DLL, a runtime and one outside the folder').toBeUndefined();

    const real = await writeFile(root, 'app/libTool.dll', new Uint8Array(2 * MB));
    const found = await findProgramBehind(exe, 88, traits);
    expect(found).toMatchObject({ name: 'libTool.dll', path: real, size: 2 * MB });
    expect(found?.reason).toMatch(/Tool\.exe is a small launcher \(88 functions.*libTool\.dll/);
    expect(await findProgramBehind(exe, LAUNCHER_MAX_FUNCTIONS + 1, traits), 'a program with code of its own').toBeUndefined();
  });

  it('never calls a DLL a launcher, and reads no imports where there are none', async () => {
    const root = await tempDir();
    await writeFile(root, 'libTool.dll', new Uint8Array(2 * MB));
    const plugin = await writeFile(root, 'plugin.dll', await peImporting(['libTool.dll'], true));
    expect(await findProgramBehind(plugin, 88, await readNativeTraits(plugin))).toBeUndefined();
    expect((await nativeTraits(bufferSource(buildPe())))?.importedDlls).toEqual([]);
  });

  it('recovers C++ classes when the PDB a program names is not there', async () => {
    const traits = await nativeTraits(bufferSource(await peWithPdb('C:\\src\\Prog.pdb')));
    if (!traits) throw new Error('no traits');
    const cpp = { ...traits, cppRtti: true };
    expect(wantsClassRecovery(cpp, true)).toBe(true);
    expect(wantsClassRecovery(cpp, false), 'the PDB gives better names').toBe(false);
    expect(wantsClassRecovery({ ...cpp, debugInfo: 'none' }, false)).toBe(true);
    expect(wantsClassRecovery({ ...cpp, debugInfo: 'DWARF' }, false)).toBe(false);
    expect(wantsClassRecovery(traits, true), 'no run-time type information').toBe(false);
  });
});

describe('Ghidra from the toolchain', () => {
  it('offers the pinned Ghidra with the JDK it needs in one prompt, naming its size', async () => {
    const root = await tempDir();
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'linux-x64' });
    const toolbox = new Toolbox({ manager, settings: () => ({}), env: {} });
    const lookup = await toolbox.lookupGhidra();
    expect(lookup.found).toBe(false);
    expect(!lookup.found && lookup.download?.id).toBe('ghidra');
    expect(!lookup.found && lookup.reason).toMatch(/Decompilator can download Ghidra 12\.2 \(\d+ MB, after asking\)/);
    expect(toolbox.ghidraJavaMin(lookup)).toBe(25);

    const resources = path.join(root, 'ext');
    for (const s of ['DecompilatorBefore.java', 'DecompilatorAnalysed.java', 'DecompilatorBridge.java']) await writeFile(resources, `scripts/ghidra/${s}`, '// script');
    const h = harness(root, [], { manager, settings: {}, resourcesDir: resources });
    const a = await new GhidraHandler().available(h.env);
    expect(a.available && a.downloads?.map((d) => d.id)).toEqual(['ghidra', 'temurin-jdk']);
    expect(a.available && hasLargeDownload(a.downloads ?? [])).toBe(true);
    expect(hasLargeDownload([manager.downloadInfo('temurin-jdk')].filter((d) => d !== undefined))).toBe(false);
  });

  it('uses a downloaded Ghidra, and a user setting before it', async () => {
    const root = await tempDir();
    const toolchain = path.join(root, 'toolchain');
    const dir = await fakeManagedGhidra(toolchain);
    const manager = new ToolchainManager(toolchain, { platform: 'linux-x64' });
    const managed = await new Toolbox({ manager, settings: () => ({}), env: {} }).lookupGhidra();
    expect(managed).toMatchObject({ found: true, tool: { home: dir, managed: true, source: 'downloaded', version: '12.2', javaMin: 25 } });

    const own = path.join(root, 'my-ghidra');
    await writeFile(own, 'Ghidra/application.properties', 'application.version=11.4\napplication.java.min=21\n');
    const preferred = await new Toolbox({ manager, settings: () => ({ ghidraPath: own }), env: {} }).lookupGhidra();
    expect(preferred).toMatchObject({ found: true, tool: { home: own, managed: false, version: '11.4' } });
    const fromEnv = await new Toolbox({ manager, settings: () => ({}), env: { GHIDRA_INSTALL_DIR: own } }).lookupGhidra();
    expect(fromEnv).toMatchObject({ found: true, tool: { home: own, source: 'GHIDRA_INSTALL_DIR' } });
  });

  it('copies the PDB a program names into the staging folder under its recorded name', async () => {
    const root = await tempDir();
    const pe = await peWithPdb('C:\\src\\bin\\Hello.pdb');
    const original = await writeFile(root, 'drop/hello.exe', pe);
    const staged = await writeFile(root, 'stage/in/input.exe', pe);
    const traits = await readNativeTraits(original);
    const missing = await stagePdb(original, staged, traits, nullLogger);
    expect(missing).toMatch(/names the debug symbols "C:\\src\\bin\\Hello\.pdb", which were not found next to it/);
    await writeFile(root, 'drop/Hello.pdb', 'PDB bytes');
    expect(await stagePdb(original, staged, traits, nullLogger)).toBeUndefined();
    expect(await fs.readFile(path.join(root, 'stage', 'in', 'Hello.pdb'), 'utf8')).toBe('PDB bytes');
  });
});

describe('Ghidra native helpers', () => {
  it('maps platforms to Ghidra folder names', () => {
    expect(ghidraOsDir('win32', 'x64')).toBe('win_x86_64');
    expect(ghidraOsDir('linux', 'x64')).toBe('linux_x86_64');
    expect(ghidraOsDir('linux', 'arm64')).toBe('linux_arm_64');
    expect(ghidraOsDir('darwin', 'arm64')).toBe('mac_arm_64');
    expect(ghidraOsDir('darwin', 'x64')).toBe('mac_x86_64');
    const p = nativePaths('/g', 'mac_arm_64', 'darwin');
    expect(p.decompiler.split(path.sep).join('/')).toBe('/g/Ghidra/Features/Decompiler/os/mac_arm_64/decompile');
    expect(p.demangler.split(path.sep).join('/')).toBe('/g/GPL/DemanglerGnu/os/mac_arm_64/demangler_gnu_v2_41');
  });

  it("lists the decompiler's sources from its build.gradle, skipping commented ones and the sleigh tool", () => {
    const gradle = [
      'decompile(NativeExecutableSpec) {',
      '  include "marshal.cc"',
      '\t\t\t\tinclude "space.cc"',
      '  //       include "callgraph.cc"   // debug',
      '  include "xml.cc"',
      '  // include "grammar.cc"',
      '}',
      'sleigh(NativeExecutableSpec) {',
      '  include "sleigh.cc"',
      '}',
    ].join('\n');
    expect(decompilerSources(gradle)).toEqual(['marshal.cc', 'space.cc', 'xml.cc']);
    expect(decompilerSources('nothing here')).toEqual([]);
  });

  it('tells the owner of a Ghidra without a decompiler for this platform how to build it', async () => {
    const root = await tempDir();
    const home = path.join(root, 'ghidra');
    await writeFile(home, 'Ghidra/application.properties', 'application.version=12.2\n');
    const tool = { id: 'ghidra', name: 'Ghidra', path: home, home, source: 'setting', managed: false };
    await expect(prepareGhidra(tool)).rejects.toThrow(/support\/buildNatives/);
    const paths = nativePaths(home);
    await writeFile(path.dirname(paths.decompiler), path.basename(paths.decompiler), 'bin');
    expect((await prepareGhidra(tool)).join(' ')).toMatch(/no GNU demangler/);
    await writeFile(path.dirname(paths.demangler), path.basename(paths.demangler), 'bin');
    expect(await prepareGhidra(tool)).toEqual([]);
  });

  it('prepares a downloaded Ghidra once: compiled language files become newer than their sources', async () => {
    const root = await tempDir();
    const home = await fakeManagedGhidra(path.join(root, 'tc'));
    const paths = nativePaths(home);
    await writeFile(path.dirname(paths.decompiler), path.basename(paths.decompiler), 'bin');
    await writeFile(path.dirname(paths.demangler), path.basename(paths.demangler), 'bin');
    const sla = await writeFile(home, 'Ghidra/Processors/x86/data/languages/x86.sla', 'sla');
    const old = new Date('2020-01-01T00:00:00Z');
    await fs.utimes(sla, old, old);
    const tool = { id: 'ghidra', name: 'Ghidra', path: home, home, version: '12.2', source: 'downloaded', managed: true };
    expect(await prepareGhidra(tool)).toEqual([]);
    expect((await fs.stat(sla)).mtimeMs).toBeGreaterThan(old.getTime());
    expect(JSON.parse(await fs.readFile(path.join(home, '.decompilator-prepared.json'), 'utf8'))).toMatchObject({ version: '12.2' });
  });

  it('runs work with a limit, in order, and stops at the first error', async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, n * 3));
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 30, 20, 40]);
    expect(peak).toBe(2);
    await expect(mapLimit([1, 2, 3], 2, (n) => (n === 2 ? Promise.reject(new Error('two')) : Promise.resolve(n)))).rejects.toThrow('two');
  });
});

describe('Ghidra on this machine', () => {
  const gb = 2 ** 30;

  it('runs several decompilers, leaving two cores and the memory in use alone', () => {
    expect(decompileWorkers({ cpus: 2, freeMem: 8 * gb })).toBe(1);
    expect(decompileWorkers({ cpus: 8, freeMem: 16 * gb })).toBe(6);
    expect(decompileWorkers({ cpus: 8, freeMem: 2 * gb })).toBe(2);
    expect(decompileWorkers({ cpus: 64, freeMem: 100 * gb })).toBe(MAX_DECOMPILE_WORKERS);
    expect([2, 16, 128].map((cpus) => gcThreads({ cpus }))).toEqual([2, 4, 8]);
  });

  it('says which step runs, for how long, and what was found', () => {
    expect(describeStep('AddressTableAnalyzer')).toBe('reading tables of addresses');
    expect(describeStep('ObjectiveC2MessageAnalyzer')).toBe('analysing (Objective C2 Message)');
    expect(clock(3_729_000)).toBe('1:02:09');
    let now = 0;
    const said: string[] = [];
    const p = new AnalysisProgress({ report: (u) => said.push(u.message ?? '') }, 'Ghidra: ', () => now);
    now = 5_000;
    expect(p.message()).toBe('Ghidra: loading the program (0:05)');
    expect(p.onStep('EntryPointAnalyzer', 0)).toEqual({ finished: 'loading the program', ms: 5_000 });
    now = 65_000;
    expect(p.onStep('EntryPointAnalyzer', 1234), 'the same step goes on').toBeUndefined();
    expect(p.message()).toBe('Ghidra: reading the code from the entry points (1:00 in this step, 1:05 in all; 1,234 functions so far)');
    p.stop();
    expect(said.length).toBeGreaterThan(1);
  });

  it('estimates the time left only once there is enough to go by', () => {
    expect(timeLeft(10, 1000, 60_000)).toBe('');
    expect(timeLeft(1000, 100, 60_000)).toBe(', less than a minute left');
    expect(timeLeft(1000, 10_000, 60_000)).toBe(', about 10 minutes left');
    expect(timeLeft(1000, 200_000, 60_000)).toBe(', about 3.3 hours left');
  });
});

describe('decompiling all functions of a saved result', () => {
  const SHA = 'c'.repeat(64);

  /** A session with ten functions, one of them decompiled, that does four more in every call. */
  async function setup() {
    const root = await tempDir();
    const cache = new ResultCache(path.join(root, 'cache'), { maxBytes: () => 1e9 });
    const w = await cache.begin(SHA, 'native-ghidra');
    await fs.writeFile(path.join(w.outputDir, 'index.md'), 'index');
    const record: ResultRecord = {
      schema: 1,
      source: { path: '/src/app.exe', name: 'app.exe', size: 1, sha256: SHA, mtimeMs: 0 },
      format: { id: 'pe', label: 'Windows program', confidence: 1, details: {}, evidence: 'test' },
      handler: { id: 'native-ghidra', displayName: 'Ghidra' },
      tool: null,
      primary: 'index.md',
      language: null,
      warnings: [],
      attempts: [],
      timings: { startedAt: '', finishedAt: '', hashMs: 0, detectMs: 0, runMs: 0 },
      stats: { files: 1, bytes: 5 },
      native: { total: 10, decompiled: 1, failed: 0, pending: 9, quick: false },
      extensionVersion: 'test',
    };
    const entry = await w.commit(record);
    let done = 1;
    const calls: string[] = [];
    const summary = (): ExportSummary => ({ total: 10, decompiled: done, failed: 0, pending: 10 - done, primary: null });
    const session: Fillable = {
      fill: async (dir) => {
        calls.push('fill');
        done = Math.min(10, done + 4);
        await fs.writeFile(path.join(dir, `${done}.c`), 'code');
        return summary();
      },
      fillSave: () => {
        calls.push('save');
        return Promise.resolve(summary());
      },
      keep: (fn) => fn(),
    };
    return { cache, entry, session, calls };
  }

  it('goes on until nothing is left, and saves the new counts and size', async () => {
    const { cache, entry, session, calls } = await setup();
    const said: string[] = [];
    const r = await decompileAllFunctions(session, cache, entry, { workers: 2, progress: { report: (u) => said.push(u.message ?? '') } });
    expect(calls).toEqual(['fill', 'fill', 'fill', 'save']);
    expect(said.at(-1)).toBe('10 of 10 functions decompiled');
    expect(r.record.native).toEqual({ total: 10, decompiled: 10, failed: 0, pending: 0, quick: false });
    expect(r.record.stats).toEqual({ files: 4, bytes: 17 });
    expect((await cache.get(SHA, 'native-ghidra'))?.record.native?.pending).toBe(0);
  });

  it('goes on while functions that timed out are tried again', async () => {
    const { cache, entry, session } = await setup();
    const left = [2, 1, 0];
    const said: string[] = [];
    const slow: Fillable = { ...session, fill: () => Promise.resolve({ total: 10, decompiled: 10 - (left[0] ?? 0), failed: left[0] ?? 0, pending: 0, retrying: left.shift() ?? 0, primary: null }) };
    await decompileAllFunctions(slow, cache, entry, { workers: 1, progress: { report: (u) => said.push(u.message ?? '') } });
    expect(left).toEqual([]);
    expect(said[0]).toBe('10 of 10 functions decompiled, trying 2 large ones again');
    expect(said.at(-1)).toBe('10 of 10 functions decompiled');
  });

  it('keeps what is done when it is stopped or fails', async () => {
    const a = await setup();
    const stop = new AbortController();
    const r = await decompileAllFunctions(a.session, a.cache, a.entry, { workers: 1, signal: stop.signal, progress: { report: () => stop.abort() } });
    expect(a.calls).toEqual(['fill', 'save']);
    expect(r.record.native?.pending).toBe(5);

    const b = await setup();
    let n = 0;
    const failing: Fillable = { ...b.session, fill: (dir, o) => (++n === 2 ? Promise.reject(new Error('Ghidra ended')) : b.session.fill(dir, o)) };
    await expect(decompileAllFunctions(failing, b.cache, b.entry, { workers: 1 })).rejects.toThrow('Ghidra ended');
    expect((await b.cache.get(SHA, 'native-ghidra'))?.record.native?.pending).toBe(5);
  });

  it('has saved the counts when Ghidra is killed on the way', async () => {
    const { cache, entry, session } = await setup();
    let n = 0;
    const killed: Fillable = {
      ...session,
      fill: (dir, o) => (++n === 2 ? Promise.reject(new Error('Ghidra ended')) : session.fill(dir, o)),
      fillSave: () => Promise.reject(new Error('Ghidra ended')),
    };
    await expect(decompileAllFunctions(killed, cache, entry, { workers: 1, saveMs: 0 })).rejects.toThrow('Ghidra ended');
    expect((await cache.get(SHA, 'native-ghidra'))?.record.native?.pending).toBe(5);
  });
});

describe('Ghidra projects and sessions', () => {
  const sha = (n: number): string => n.toString(16).padStart(64, '0');
  const state = (n: number): ProjectState => ({
    schema: 1,
    sha256: sha(n),
    project: 'p-0123456789abcdef',
    programName: 'input.exe',
    sourceName: `app${n}.exe`,
    ghidraVersion: '12.2',
    analysedAt: new Date().toISOString(),
    analysisMs: 1,
    analysisTimedOut: false,
    functionCount: 3,
    warnings: [],
    notes: ['a note'],
  });

  it('keeps a complete analysis by SHA-256 and Ghidra version, and only inside the store', async () => {
    const root = await tempDir();
    const store = new GhidraProjectStore(path.join(root, 'projects'));
    const s = state(1);
    await store.save(s);
    expect(await store.state(sha(1)), 'no project folder yet').toBeUndefined();
    await writeFile(store.projectDir(s), 'decompilator.gpr', '');
    expect(await store.state(sha(1))).toMatchObject({ sourceName: 'app1.exe', notes: ['a note'] });
    expect(await store.state(sha(1), '12.2')).toBeDefined();
    await store.save({ ...s, quick: true, renames: { '00401000': 'parse_header' } });
    expect(await store.state(sha(1)), 'a quick look says so').toMatchObject({ quick: true, renames: { '00401000': 'parse_header' } });
    await store.save(s);
    expect((await store.state(sha(1)))?.quick).toBeUndefined();
    expect(await store.state(sha(1), '11.4'), 'made by another Ghidra').toBeUndefined();
    expect(await store.state('../x')).toBeUndefined();
    for (const bad of [{ project: '../../elsewhere' }, { programName: '../input.exe' }, { sha256: sha(2) }]) {
      await fs.writeFile(path.join(store.programDir(sha(1)), 'state.json'), JSON.stringify({ ...s, ...bad }));
      expect(await store.state(sha(1)), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('removes the least recently used programs beyond its limit, never one in use', async () => {
    const root = await tempDir();
    const store = new GhidraProjectStore(path.join(root, 'projects'), { maxPrograms: 2 });
    for (const n of [1, 2, 3]) {
      const s = state(n);
      await store.save(s);
      await writeFile(store.projectDir(s), 'decompilator.gpr', '');
      const t = new Date(Date.now() - (10 - n) * 60_000);
      await fs.utimes(path.join(store.programDir(sha(n)), 'state.json'), t, t);
    }
    expect(await store.evict(new Set([sha(1)]))).toBe(0);
    expect(await store.evict()).toBe(1);
    expect(await store.state(sha(1))).toBeUndefined();
    expect(await store.state(sha(3))).toBeDefined();
    await store.clear(new Set([sha(3)]));
    expect(await store.state(sha(2))).toBeUndefined();
    expect(await store.state(sha(3))).toBeDefined();
  });

  it('opens only native programs, and a saved analysis only when there is one', async () => {
    const root = await tempDir();
    const sessions = new GhidraSessions({
      toolbox: new Toolbox({ settings: () => ({}), env: {} }),
      resourcesDir: root,
      store: new GhidraProjectStore(path.join(root, 'projects')),
      processTimeoutMs: () => 60_000,
      idleMs: 0,
    });
    try {
      expect(await sessions.openSaved(sha(9))).toBeUndefined();
      await expect(sessions.open(path.join(root, 'missing.exe'))).rejects.toThrow(/is not a file/);
      const text = await writeFile(root, 'notes.txt', 'just text');
      await expect(sessions.open(text)).rejects.toThrow(/not a program Ghidra opens/);
      expect(sessions.list()).toEqual([]);
    } finally {
      await sessions.dispose();
    }
  });

  it('recognises the marker of a function decompiled when opened', () => {
    expect(PENDING_RE.exec('/* f @ 00101139 */\n/* decompilator:pending 00101139 */')?.[1]).toBe('00101139');
    expect(PENDING_RE.exec('/* decompilator:pending ram:00101139 */')?.[1]).toBe('ram:00101139');
    expect(PENDING_RE.exec('/* decompilator:pending ../../x */')).toBeNull();
  });
});