import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectBytes } from '../src/core/detect/index.js';
import { classFileName } from '../src/core/detect/classfile.js';
import { DotnetIlspyHandler, appAssemblies, pickCsPrimary } from '../src/core/handlers/dotnet.js';
import { WasmWabtHandler } from '../src/core/handlers/wasm.js';
import { GhidraHandler, ghidraMaxMemory } from '../src/core/handlers/ghidra.js';
import { ToolchainManager } from '../src/core/toolchain/manager.js';
import { forgetJavaInfo } from '../src/core/toolchain/runtimes.js';
import { renderIdentifyReport } from '../src/core/report.js';
import { buildElf, buildPe, dotnetBundle, javaClass, javaClassNamed } from './helpers/binaries.js';
import { harness } from './helpers/handlers.js';
import { fakeJava } from './helpers/tools.js';
import { tempDir, writeFile } from './helpers/tmp.js';

afterEach(() => forgetJavaInfo());

const bundleFiles = [
  { path: 'Hello.dll', type: 1, data: 'MZ app' },
  { path: 'Helper.dll', type: 1, data: 'MZ lib' },
  { path: 'Hello.deps.json', type: 3, data: '{}' },
  { path: 'Hello.runtimeconfig.json', type: 4, data: '{}' },
  { path: 'libnative.so', type: 2, data: 'ELF' },
];

describe('.NET detection', () => {
  it('sees ReadyToRun code in an assembly', async () => {
    const r = await detectBytes(buildPe({ dll: true, clr: { flags: 1, runtime: 'v4.0.30319', readyToRun: true } }), 'Fast.dll');
    const m = r.matches.find((x) => x.id === 'dotnet-assembly');
    expect(m?.details['readyToRun']).toBe(true);
    expect(m?.label).toMatch(/ReadyToRun/);
    expect(r.notes.join(' ')).toMatch(/ReadyToRun/);
    const plain = await detectBytes(buildPe({ dll: true, clr: { flags: 1, runtime: 'v4.0.30319' } }), 'Slow.dll');
    expect(plain.matches.find((x) => x.id === 'dotnet-assembly')?.details['readyToRun']).toBe(false);
  });

  it('tells ReadyToRun from C++/CLI, which both clear the IL-only flag', async () => {
    const r2r = await detectBytes(buildPe({ dll: true, clr: { flags: 0xc, runtime: 'v4.0.30319', readyToRun: true } }), 'Fast.dll');
    expect(r2r.warnings.join(' ')).not.toMatch(/Mixed-mode/);
    expect(r2r.matches.find((x) => x.id === 'dotnet-assembly')?.label).toBe('.NET assembly (x64, DLL, ReadyToRun)');
    const cli = await detectBytes(buildPe({ dll: true, clr: { flags: 0x10, runtime: 'v4.0.30319' } }), 'Mixed.dll');
    expect(cli.warnings.join(' ')).toMatch(/Mixed-mode/);
  });

  it('finds a single-file bundle in an ELF and a PE host, and reads its manifest', async () => {
    const elfHost = (m: Uint8Array) => buildElf({ type: 3, sections: [{ name: '.data', data: m }] });
    const peHost = (m: Uint8Array) => buildPe({ sections: [{ name: '.text', data: 'code' }, { name: '.data', data: m }] });
    for (const [host, name] of [
      [elfHost, 'Hello'],
      [peHost, 'Hello.exe'],
    ] as const) {
      const r = await detectBytes(dotnetBundle(host, bundleFiles), name);
      expect(r.matches[0]?.id, name).toBe('dotnet-bundle');
      const m = r.matches[0];
      expect(m?.details).toMatchObject({ appName: 'Hello', files: 5, assemblies: 2, selfContained: false, compressed: false, bundleVersion: '6.0' });
      expect(m?.label).toMatch(/\.NET single-file app "Hello" \(2 assemblies, needs the \.NET runtime\)/);
      expect(r.notes.join(' ')).toMatch(/1 native library/);
    }
  });

  it('calls a plain app host what it is', async () => {
    const r = await detectBytes(dotnetBundle((m) => buildPe({ sections: [{ name: '.data', data: m }] }), [], { plainHost: true }), 'Tool.exe');
    expect(r.matches.some((m) => m.id === 'dotnet-bundle')).toBe(false);
    expect(r.notes.join(' ')).toMatch(/application host/);
  });

  it('a self-contained, compressed bundle says so', async () => {
    const files = [...bundleFiles, { path: 'System.Private.CoreLib.dll', type: 1, data: 'MZ', compressed: true }];
    const r = await detectBytes(dotnetBundle((m) => buildElf({ sections: [{ name: '.data', data: m }] }), files), 'Hello');
    expect(r.matches[0]?.details).toMatchObject({ selfContained: true, compressed: true, assemblies: 3 });
  });
});

describe('class file names', () => {
  it('reads this_class from the constant pool', () => {
    expect(classFileName(javaClassNamed('demo/Main$Inner'))).toBe('demo/Main$Inner');
    expect(classFileName(javaClassNamed('a/b/C', 52))).toBe('a/b/C');
    expect(classFileName(javaClass(61))).toBeUndefined();
    expect(classFileName(new Uint8Array([0xca, 0xfe]))).toBeUndefined();
  });
});

describe('.NET handler helpers', () => {
  it('finds the app assemblies of an unpacked bundle, main one first', async () => {
    const root = await tempDir();
    for (const f of ['Hello.dll', 'Lib.dll', 'System.Runtime.dll', 'Newtonsoft.Json.dll']) await writeFile(root, f, 'MZ');
    await writeFile(
      root,
      'Hello.deps.json',
      JSON.stringify({ libraries: { 'Hello/1.0.0': { type: 'project' }, 'Lib/1.0.0': { type: 'project' }, 'Newtonsoft.Json/13.0.3': { type: 'package' } } }),
    );
    expect((await appAssemblies(root, undefined)).map((p) => path.basename(p))).toEqual(['Hello.dll', 'Lib.dll']);
    expect((await appAssemblies(root, 'Lib')).map((p) => path.basename(p))).toEqual(['Lib.dll', 'Hello.dll']);
  });

  it('opens the file with Main, including top-level programs', async () => {
    const root = await tempDir();
    await writeFile(root, 'Properties/AssemblyInfo.cs', '[assembly: X]');
    await writeFile(root, 'Demo/Shapes.cs', 'namespace Demo; public record Circle(double R);');
    await writeFile(root, 'Program.cs', 'internal class Program { private static async Task <Main>$(string[] args) { } }');
    expect(await pickCsPrimary(root)).toBe('Program.cs');
    const other = await tempDir();
    await writeFile(other, 'Properties/AssemblyInfo.cs', '[assembly: X]');
    await writeFile(other, 'Demo/Shapes.cs', 'namespace Demo;');
    expect(await pickCsPrimary(other)).toBe('Demo/Shapes.cs');
  });

  it('is available from a setting, or as a download, and says what it needs', async () => {
    const root = await tempDir();
    const h = new DotnetIlspyHandler();
    const exe = await writeFile(root, process.platform === 'win32' ? 'ilspy/ilspycmd.exe' : 'ilspy/ilspycmd', '');
    expect(await h.available(harness(root, [], { settings: { ilspycmdPath: path.dirname(exe) } }).env)).toMatchObject({ available: true, tool: { path: exe } });

    const none = await h.available(harness(root, []).env);
    expect(!none.available && none.reason).toMatch(/ilspycmd is not installed/);

    // On macOS ilspycmd runs on .NET: both downloads are offered together.
    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'darwin-arm64' });
    const mac = await h.available(harness(root, [], { manager }).env);
    expect(mac.available && mac.downloads?.map((d) => d.id)).toEqual(['ilspycmd', 'dotnet-runtime']);
    // On Windows x64 the native build needs nothing else.
    const win = await h.available(harness(root, [], { manager: new ToolchainManager(path.join(root, 'tc2'), { platform: 'win32-x64' }) }).env);
    expect(win.available && win.downloads?.map((d) => d.id)).toEqual(['ilspycmd']);
  });
});

describe('WebAssembly handler', () => {
  it('is offered as a download where WABT has a build, and is honest where it has none', async () => {
    const root = await tempDir();
    const h = new WasmWabtHandler();
    const linux = await h.available(harness(root, [], { manager: new ToolchainManager(path.join(root, 'a'), { platform: 'linux-x64' }) }).env);
    expect(linux.available && linux.downloads?.map((d) => d.id)).toEqual(['wabt']);
    const intelMac = await h.available(harness(root, [], { manager: new ToolchainManager(path.join(root, 'b'), { platform: 'darwin-x64' }) }).env);
    expect(!intelMac.available && intelMac.reason).toMatch(/No download of it exists for darwin-x64/);
  });

  it('shows the download in the identify report', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'm.wasm', new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    const manager = new ToolchainManager(path.join(root, 'tc'), { platform: 'linux-x64' });
    const { dispatcher } = harness(root, [new WasmWabtHandler()], { manager });
    const text = renderIdentifyReport(await dispatcher.identify(file));
    expect(text).toMatch(/downloads WABT \(WebAssembly Binary Toolkit\) \d+\.\d+\.\d+, .+ from github\.com on first use/);
  });
});

describe('Ghidra handler', () => {
  it('needs its installation, a JDK it accepts, and the bundled script', async () => {
    const root = await tempDir();
    const ghidra = new GhidraHandler();
    const resources = path.join(root, 'ext');
    for (const s of ['DecompilatorBefore.java', 'DecompilatorAnalysed.java', 'DecompilatorBridge.java']) await writeFile(resources, `scripts/ghidra/${s}`, '// script');

    const missing = await ghidra.available(harness(root, [], { settings: { ghidraPath: path.join(root, 'no-ghidra') }, resourcesDir: resources }).env);
    expect(!missing.available && missing.reason).toMatch(/decompilator\.ghidra\.path/);

    const home = path.join(root, 'ghidra_12.2_PUBLIC');
    await writeFile(home, 'Ghidra/application.properties', 'application.name=Ghidra\napplication.version=12.2\napplication.java.min=25\n');
    await writeFile(home, 'ghidraRun', '');

    const noScript = await ghidra.available(harness(root, [], { settings: { ghidraPath: home }, resourcesDir: path.join(root, 'empty') }).env);
    expect(!noScript.available && noScript.reason).toMatch(/script is missing/);

    const jre = await fakeJava(path.join(root, 'jre21'), '21.0.5', false);
    const tooOld = await ghidra.available(harness(root, [], { settings: { ghidraPath: home, javaPath: jre }, resourcesDir: resources }).env);
    expect(!tooOld.available && tooOld.reason).toMatch(/Java development kit \(JDK\) 25 or newer/);

    const jdk = await fakeJava(path.join(root, 'jdk25'), '25.0.1', true);
    const ready = await ghidra.available(harness(root, [], { settings: { ghidraPath: path.join(home, 'ghidraRun'), javaPath: jdk }, resourcesDir: resources }).env);
    expect(ready).toMatchObject({ available: true, tool: { name: 'Ghidra', version: '12.2' } });

    const manager = new ToolchainManager(path.join(root, 'toolchain'), { platform: 'linux-x64' });
    const offer = await ghidra.available(harness(root, [], { settings: { ghidraPath: home }, resourcesDir: resources, manager }).env);
    expect(offer.available && offer.downloads?.map((d) => d.id)).toEqual(['temurin-jdk']);
  });

  it('sizes the heap from the environment or the machine', () => {
    expect(ghidraMaxMemory({ GHIDRA_HEADLESS_MAXMEM: '6G' })).toBe('6G');
    expect(ghidraMaxMemory({ GHIDRA_MAXMEM: '3000M' })).toBe('3000M');
    const gb = 2 ** 30;
    const heap = (total: number, free: number): string => ghidraMaxMemory({ GHIDRA_MAXMEM: '-XX:evil' }, { totalMem: total * gb, freeMem: free * gb });
    expect(heap(4, 3)).toBe('2G');
    expect(heap(15.8, 10), 'a 16 GB machine reports a little less').toBe('4G');
    expect(heap(32, 24)).toBe('8G');
    expect(heap(32, 6), 'other programs use most of it').toBe('4G');
    expect(heap(128, 100)).toBe('16G');
  });
});
