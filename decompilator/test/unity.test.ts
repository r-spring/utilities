import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { attributeStrings, CliMetadataError, readMethodAddresses } from '../src/core/mobile/cliMetadata.js';
import { findIl2CppGame } from '../src/core/mobile/il2cpp.js';
import { Il2CppHandler } from '../src/core/handlers/il2cpp.js';
import type { HandlerContext } from '../src/core/types.js';
import { nullProgress } from '../src/core/types.js';
import { harness } from './helpers/handlers.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import { buildMachO64, buildPe } from './helpers/binaries.js';
import { cliAssembly, il2cppMetadata, unityFs, unitySerialized } from './helpers/mobile.js';
import { readUnityBundle } from '../src/core/mobile/unityBundle.js';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import type { CacheEntry } from '../src/core/cache.js';

const ADDRESS = { ns: 'Cpp2ILInjected', name: 'AddressAttribute', methods: ['.ctor'] };

describe('method addresses in rebuilt IL2CPP assemblies', () => {
  it('reads Cpp2IL\'s AddressAttribute on methods, nested types included', () => {
    // Methods: 1 AddressAttribute..ctor, 2 Player.Jump, 3 Player.Run, 4 Player..ctor, 5 Player.Inner.Tick.
    const dll = cliAssembly({
      types: [ADDRESS, { ns: 'Game', name: 'Player', methods: ['Jump', 'Run', '.ctor'] }, { ns: '', name: 'Inner', methods: ['Tick'], nestedIn: 3 }],
      typeRefs: [{ ns: 'System', name: 'ObsoleteAttribute' }],
      memberRefs: [{ typeRef: 1, params: [] }],
      attributes: [
        { method: 2, ctor: { def: 1 }, fields: { RVA: '0x1A0', Offset: '0x5A0', Length: '0x20' } },
        { method: 3, ctor: { def: 1 }, fields: { RVA: '0x1C0', Offset: '0x5C0', Length: '0x8' } },
        { method: 4, ctor: { ref: 1 }, fields: { RVA: '0x999' } },
        { method: 5, ctor: { def: 1 }, fields: { RVA: '0x200', Offset: '0x600', Length: '0x4' } },
      ],
    });
    expect(readMethodAddresses(dll)).toEqual([
      { namespace: 'Game', type: 'Player', method: 'Jump', rva: '0x1A0', offset: '0x5A0', length: '0x20' },
      { namespace: 'Game', type: 'Player', method: 'Run', rva: '0x1C0', offset: '0x5C0', length: '0x8' },
      { namespace: 'Game', type: 'Player.Inner', method: 'Tick', rva: '0x200', offset: '0x600', length: '0x4' },
    ]);
  });

  it('reads Il2CppDumper\'s AddressAttribute from another assembly, and skips one without an RVA', () => {
    const dll = cliAssembly({
      types: [{ ns: '', name: 'Enemy', methods: ['Attack', 'Flee'] }],
      typeRefs: [{ ns: 'Il2CppDummyDll', name: 'AddressAttribute' }],
      memberRefs: [{ typeRef: 1, params: [] }],
      attributes: [
        { method: 1, ctor: { ref: 1 }, fields: { RVA: '0x10', Offset: '0x10', VA: '0x180000010', Slot: '4' } },
        { method: 2, ctor: { ref: 1 }, fields: { Offset: '0x20', RVA: null } },
      ],
    });
    expect(readMethodAddresses(dll)).toEqual([{ namespace: '', type: 'Enemy', method: 'Attack', rva: '0x10', offset: '0x10', length: '' }]);
  });

  it('reads named string arguments after string constructor arguments, and stops at other types', () => {
    const value = Uint8Array.from([0x01, 0x00, 0x02, 0x68, 0x69, 0xff, 0x02, 0x00, 0x53, 0x0e, 0x03, 0x52, 0x56, 0x41, 0x02, 0x30, 0x78, 0x54, 0x08, 0x01, 0x41, 0x01]);
    expect(attributeStrings(value, 2)).toEqual(new Map([['RVA', '0x']]));
    expect(attributeStrings(Uint8Array.from([0x02, 0x00, 0x00, 0x00]), 0)).toBeUndefined();
  });

  it('says plainly when a file is not a .NET assembly', () => {
    expect(() => readMethodAddresses(buildPe())).toThrow(CliMetadataError);
    expect(() => readMethodAddresses(new Uint8Array(100))).toThrow(/not a \.NET assembly/);
  });
});

async function layout(root: string, files: Record<string, Uint8Array | string>): Promise<void> {
  for (const [rel, data] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
  }
}

describe('finding an IL2CPP game around its metadata', () => {
  it('Android: libil2cpp.so of the best ABI, the version from unity-version.txt', async () => {
    const root = await tempDir();
    await layout(root, {
      'assets/bin/Data/Managed/Metadata/global-metadata.dat': il2cppMetadata(29),
      'assets/bin/Data/Managed/Metadata/unity-version.txt': '2021.3.5f1\n',
      'lib/armeabi-v7a/libil2cpp.so': 'v7',
      'lib/arm64-v8a/libil2cpp.so': 'v8',
    });
    const game = await findIl2CppGame(path.join(root, 'assets/bin/Data/Managed/Metadata/global-metadata.dat'));
    expect(game.binary?.path).toBe(path.join(root, 'lib', 'arm64-v8a', 'libil2cpp.so'));
    expect([game.binary?.platform, game.binary?.abi, game.unityVersion, game.versionSource]).toEqual(['android', 'arm64-v8a', '2021.3.5f1', 'unity-version.txt']);
  });

  it('Windows: GameAssembly.dll in the game folder, the version from globalgamemanagers', async () => {
    const root = await tempDir();
    await layout(root, {
      'Game_Data/il2cpp_data/Metadata/global-metadata.dat': il2cppMetadata(31),
      'Game_Data/globalgamemanagers': unitySerialized('2022.3.35f1', 22),
      'GameAssembly.dll': buildPe({ dll: true }),
      'UnityPlayer.dll': 'player 2019.4.1f1_aaaaaaaaaaaa',
    });
    const game = await findIl2CppGame(path.join(root, 'Game_Data/il2cpp_data/Metadata/global-metadata.dat'));
    expect([game.binary?.platform, path.basename(game.binary?.path ?? ''), game.unityVersion, game.versionSource]).toEqual([
      'windows',
      'GameAssembly.dll',
      '2022.3.35f1',
      '../../globalgamemanagers',
    ]);
  });

  it('iOS: UnityFramework, the version from the engine binary itself', async () => {
    const root = await tempDir();
    await layout(root, {
      'Payload/Game.app/Data/Managed/Metadata/global-metadata.dat': il2cppMetadata(29),
      'Payload/Game.app/Frameworks/UnityFramework.framework/UnityFramework': `binary 2020.3.48f1_b805b124c6b7 tail`,
    });
    const game = await findIl2CppGame(path.join(root, 'Payload/Game.app/Data/Managed/Metadata/global-metadata.dat'));
    expect([game.binary?.platform, game.unityVersion, game.versionSource]).toEqual(['ios', '2020.3.48f1', '../../../Frameworks/UnityFramework.framework/UnityFramework']);
  });

  it('nothing around a lone metadata file', async () => {
    const root = await tempDir();
    await layout(root, { 'x/global-metadata.dat': il2cppMetadata(29) });
    expect(await findIl2CppGame(path.join(root, 'x', 'global-metadata.dat'))).toEqual({});
  });
});

describe('Cpp2IL handler: what it refuses, and why', () => {
  async function run(file: string): Promise<string> {
    const root = path.dirname(file);
    const h = harness(root, []);
    const out = await tempDir();
    const tmp = await tempDir();
    const ctx: HandlerContext = {
      input: { path: file, name: path.basename(file), size: (await fs.stat(file)).size, sha256: '0'.repeat(64) },
      format: { id: 'il2cpp-metadata', label: 'IL2CPP metadata', confidence: 1, details: {}, evidence: '' },
      report: { path: file, name: path.basename(file), extension: '.dat', size: 0, matches: [], warnings: [], notes: [] },
      outDir: out,
      tempDir: tmp,
      signal: new AbortController().signal,
      progress: nullProgress,
      env: h.env,
    };
    const r = await new Il2CppHandler().run(ctx);
    if (r.ok) throw new Error('expected a refusal');
    return r.message;
  }

  it('encrypted metadata', async () => {
    const root = await tempDir();
    expect(await run(await writeFile(root, 'global-metadata.dat', new Uint8Array(64).fill(0x5a)))).toMatch(/encrypted or obfuscated/);
  });

  it('no native code next to the metadata', async () => {
    const root = await tempDir();
    expect(await run(await writeFile(root, 'global-metadata.dat', il2cppMetadata(29)))).toMatch(/needs the game's native code/);
  });

  it('no Unity version', async () => {
    const root = await tempDir();
    await layout(root, { 'Game_Data/il2cpp_data/Metadata/global-metadata.dat': il2cppMetadata(29), 'GameAssembly.dll': buildPe({ dll: true }) });
    expect(await run(path.join(root, 'Game_Data/il2cpp_data/Metadata/global-metadata.dat'))).toMatch(/needs the Unity version/);
  });

  it('an App Store binary still encrypted with FairPlay', async () => {
    const root = await tempDir();
    await layout(root, {
      'Game.app/Data/Managed/Metadata/global-metadata.dat': il2cppMetadata(29),
      'Game.app/Data/Managed/Metadata/unity-version.txt': '2021.3.5f1',
      'Game.app/Frameworks/UnityFramework.framework/UnityFramework': buildMachO64({ encrypted: true }),
    });
    expect(await run(path.join(root, 'Game.app/Data/Managed/Metadata/global-metadata.dat'))).toMatch(/encrypted with App Store FairPlay.*on an iPhone or iPad/);
  });
});

function ok(r: DecompileOutcome): CacheEntry {
  if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}`);
  return r.entry;
}

describe('Unity asset bundles (UnityFS)', () => {
  const objects = Buffer.alloc(300, 0x11);
  const resS = Buffer.alloc(200, 0x22);

  it('lists the files and unpacks them across stored and LZ4 blocks', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'data.unity3d', unityFs({
      format: 7,
      files: [
        { path: 'CAB-4f2a9c', data: objects },
        { path: 'CAB-4f2a9c.resS', data: resS },
        { path: 'empty.resource', data: '' },
      ],
      blocks: [{ size: 128, compression: 0 }, { size: 256, compression: 2 }, { compression: 3 }],
    }));
    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('mobile-unity-bundle');
    expect(await listFiles(entry.outputDir)).toEqual(['files/CAB-4f2a9c', 'files/CAB-4f2a9c.resS', 'files/empty.resource', 'index.md']);
    expect(await fs.readFile(path.join(entry.outputDir, 'files', 'CAB-4f2a9c'))).toEqual(objects);
    expect(await fs.readFile(path.join(entry.outputDir, 'files', 'CAB-4f2a9c.resS'))).toEqual(resS);
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toContain('Unity asset bundle (UnityFS format 7), built with Unity 2022.3.35f1.');
    expect(index).toContain('- Files inside: 3 (500 bytes)');
    expect(index).toContain('- Compression: file list LZ4HC; data none, LZ4, LZ4HC in 3 blocks');
    expect(index).toContain('- Unpacked to files/');
    expect(index).toContain('| [CAB-4f2a9c](files/CAB-4f2a9c) | 300 bytes | serialized Unity objects');
    expect(index).toContain('| [CAB-4f2a9c.resS](files/CAB-4f2a9c.resS) | 200 bytes | streamed data of textures and meshes |');
    expect(index).toContain('AssetRipper');
  });

  it('lists an LZMA bundle with its file list at the end, and says why it is not unpacked', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'data.unity3d', unityFs({
      format: 8,
      infoAtEnd: true,
      padding: true,
      info: 2,
      files: [{ path: 'CAB-77', data: objects }],
      blocks: [{ compression: 1 }],
    }));
    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    expect(await listFiles(entry.outputDir)).toEqual(['index.md']);
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toContain('(UnityFS format 8)');
    expect(index).toContain('- Not unpacked: its data is LZMA-compressed, and Decompilator unpacks only stored and LZ4 data.');
    expect(index).toContain('| CAB-77 | 300 bytes |');
  });

  it('format 6 without alignment, a stripped version, and names that would leave the output folder', async () => {
    const bundle = unityFs({
      format: 6,
      unity: '0.0.0',
      info: 0,
      files: [
        { path: 'archive:/CAB-1/CAB-1.resS', data: resS },
        { path: '../../evil', data: 'x' },
      ],
    });
    const root = await tempDir();
    const file = await writeFile(root, 'level.unity3d', bundle);
    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    expect(await listFiles(entry.outputDir)).toEqual(['files/CAB-1/CAB-1.resS', 'files/file-2', 'index.md']);
    const index = await fs.readFile(path.join(entry.outputDir, 'index.md'), 'utf8');
    expect(index).toContain('with its Unity version stripped');
  });

  it('refuses plainly: an LZMA file list, an old UnityWeb bundle, a damaged file list', async () => {
    const reader = (b: Uint8Array) => (at: number, n: number): Promise<Uint8Array> => Promise.resolve(b.subarray(at, at + n));
    const lzma = unityFs({ info: 1, files: [{ path: 'a', data: 'a' }] });
    await expect(readUnityBundle(reader(lzma), lzma.length)).rejects.toThrow(/LZMA-compressed; Decompilator unpacks only stored and LZ4 file lists/);
    const web = Buffer.concat([Buffer.from('UnityWeb\0', 'latin1'), Buffer.alloc(64)]);
    await expect(readUnityBundle(reader(web), web.length)).rejects.toThrow(/Unity 5\.2 and older/);
    const good = unityFs({ info: 0, files: [{ path: 'CAB-9', data: objects }] });
    const cut = good.subarray(0, 48 + 20);
    await expect(readUnityBundle(reader(cut), cut.length)).rejects.toThrow(/damaged/);
  });
});
