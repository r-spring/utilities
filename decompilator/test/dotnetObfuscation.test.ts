import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { allHeapStrings, parseMetadata, userStrings } from '../src/core/bytecode/dotnetMetadata.js';
import { analyzeObfuscation, looksRenamed } from '../src/core/detect/dotnetObfuscator.js';
import { detectBytes } from '../src/core/detect/index.js';
import { DotnetDe4dotHandler } from '../src/core/handlers/de4dot.js';
import { DotnetIlspyHandler } from '../src/core/handlers/dotnet.js';
import { JadxHandler } from '../src/core/handlers/java.js';
import { JadxDeobfHandler } from '../src/core/handlers/jadxDeobf.js';
import { ToolchainManager } from '../src/core/toolchain/manager.js';
import { buildPe } from './helpers/binaries.js';
import { attributeBlob, buildMetadata, type MetadataSpec } from './helpers/dotnet.js';
import { harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';
import { buildZip } from './helpers/zip.js';

const PLAIN: MetadataSpec = {
  module: 'Bank.dll',
  typeRefs: [
    { name: 'Object', namespace: 'System' },
    { name: 'Console', namespace: 'System' },
  ],
  typeDefs: [
    { name: 'Account', namespace: 'Bank' },
    { name: 'Program', namespace: 'Bank' },
  ],
  fields: ['balance', 'owner', 'X', 'Y'],
  methods: ['.ctor', 'Deposit', 'get_Balance', 'Main', '<Main>b__0_0', 'System.IDisposable.Dispose'],
  userStrings: ['deposit must be positive'],
};

const analyze = (spec: MetadataSpec): ReturnType<typeof analyzeObfuscation> => analyzeObfuscation(parseMetadata(buildMetadata(spec)));
const assembly = (spec: MetadataSpec): Uint8Array => buildPe({ dll: true, clr: { flags: 1, runtime: 'v4.0.30319', metadata: buildMetadata(spec) } });
const hex32 = (i: number): string => i.toString(16).padStart(32, 'a');

describe('.NET metadata', () => {
  it('reads streams, heaps and the first tables', () => {
    const md = parseMetadata(buildMetadata(PLAIN));
    expect(md.version).toBe('v4.0.30319');
    expect(md.streams.map((s) => s.name)).toEqual(['#~', '#Strings', '#US', '#GUID', '#Blob']);
    expect(md.module).toBe('Bank.dll');
    expect(md.typeRefs).toEqual([
      { name: 'Object', namespace: 'System' },
      { name: 'Console', namespace: 'System' },
    ]);
    expect(md.typeDefs.map((t) => `${t.namespace}.${t.name}`)).toEqual(['.<Module>', 'Bank.Account', 'Bank.Program']);
    expect(md.fields).toEqual(PLAIN.fields);
    expect(md.methods).toEqual(PLAIN.methods);
    expect(userStrings(md.userStrings)).toEqual(['deposit must be positive']);
    expect(allHeapStrings(md.strings)).toContain('Deposit');
    expect(md.problems).toEqual([]);
  });

  it('reads 4-byte string indexes', () => {
    const md = parseMetadata(buildMetadata({ ...PLAIN, wideStrings: true }));
    expect(md.methods).toEqual(PLAIN.methods);
    expect(md.typeDefs.map((t) => t.name)).toEqual(['<Module>', 'Account', 'Program']);
  });

  it('reports a doubled stream and cut-short tables instead of failing', () => {
    expect(parseMetadata(buildMetadata({ ...PLAIN, duplicateStrings: true })).problems).toEqual([
      'the stream #Strings appears twice (a sign of tampering); the first one is read',
    ]);
    const md = buildMetadata(PLAIN);
    const view = Buffer.from(md);
    // Claim 100000 TypeDef rows (the third row count): the tables run past the end of their stream.
    const tables = parseMetadata(md).streams.find((s) => s.name === '#~')?.offset ?? 0;
    view.writeUInt32LE(100_000, tables + 24 + 4 * 2);
    const broken = parseMetadata(new Uint8Array(view));
    expect(broken.problems.join(' ')).toMatch(/the tables could not be read: unexpected end of file/);
    expect(() => parseMetadata(new Uint8Array(16))).toThrow(/BSJB/);
  });
});

describe('.NET obfuscators', () => {
  it('tells machine-made names from written ones', () => {
    for (const n of ['Program', 'get_Value', 'Deposit', '_count', 'Привет', 'List`1']) expect(looksRenamed(n), n).toBe(false);
    for (const n of ['a', 'Ab', '‮⁯​', '#=zAbCd==', '\u0001\u0002\u0003', 'x y']) expect(looksRenamed(n), n).toBe(true);
  });

  it('a plain assembly is not obfuscated', () => {
    const r = analyze(PLAIN);
    expect(r.obfuscated).toBe(false);
    expect(r.names).toBe(9);
  });

  it.each([
    ['ConfuserEx', { typeDefs: [{ name: 'ConfusedByAttribute' }], blob: attributeBlob('ConfuserEx v1.6.0+447341964f') }, 'ConfuserEx', '1.6.0'],
    ['ConfuserEx, mark renamed', { blob: attributeBlob('ConfuserEx v1.4.1') }, 'ConfuserEx', '1.4.1'],
    ['Confuser', { typeDefs: [{ name: 'ConfusedByAttribute' }], blob: attributeBlob('Confuser v1.9.0.0') }, 'Confuser', '1.9.0.0'],
    ['Dotfuscator', { typeDefs: [{ name: 'DotfuscatorAttribute' }] }, 'Dotfuscator', undefined],
    ['SmartAssembly', { typeDefs: [{ name: 'PoweredByAttribute', namespace: 'SmartAssembly.Attributes' }] }, 'SmartAssembly', undefined],
    ['Babel 2', { typeDefs: [{ name: 'BabelObfuscatorAttribute' }] }, 'Babel Obfuscator', '1.x or 2.x'],
    ['Babel 3', { typeDefs: [{ name: 'BabelAttribute' }] }, 'Babel Obfuscator', '3.x'],
    ['Eazfuscator', { methods: ['#=zHU2Lqtoxa1AV==', '#=qWRahbQ', '#=zx9Kd2'] }, 'Eazfuscator.NET', undefined],
    ['.NET Reactor 6', { fields: [0, 1, 2, 3, 4].map((i) => `m_${hex32(i)}`) }, '.NET Reactor', '6.x'],
    ['.NET Reactor 6.5', { methods: ['$$method0x6000317-1', '$$method0x6000332-2'] }, '.NET Reactor', '6.5 or later'],
    ['.NET Reactor demo', { userStrings: ['This assembly is protected by an unregistered version of Eziriz\'s ".NET Reactor"! This assembly won\'t further work.'] }, '.NET Reactor', undefined],
  ] as [string, MetadataSpec, string, string | undefined][])('%s', (_label, extra, obfuscator, version) => {
    const r = analyze({ ...PLAIN, ...extra, typeDefs: [...(PLAIN.typeDefs ?? []), ...(extra.typeDefs ?? [])] });
    expect(r.obfuscated).toBe(true);
    expect(r.obfuscator).toBe(obfuscator);
    expect(r.version).toBe(version);
    expect(r.evidence.length).toBeGreaterThan(0);
  });

  it('both Babel attributes together are a fake mark', () => {
    expect(analyze({ ...PLAIN, typeDefs: [{ name: 'BabelAttribute' }, { name: 'BabelObfuscatorAttribute' }] }).obfuscator).toBeUndefined();
  });

  it('names an unknown obfuscator from renamed symbols, and its tricks', () => {
    const garbage = (i: number): string => String.fromCharCode(0x200b + (i % 5), 0x202a + (i % 4), 0x206a + (i % 6));
    const r = analyze({
      typeRefs: [{ name: 'SuppressIldasmAttribute', namespace: 'System.Runtime.CompilerServices' }],
      typeDefs: [0, 1, 2, 3].map((i) => ({ name: garbage(i) })),
      methods: ['.ctor', 'Main', ...[4, 5, 6, 7, 8, 9].map(garbage)],
      fields: ['a', 'b'],
      duplicateStrings: true,
    });
    expect(r).toMatchObject({ obfuscated: true, obfuscator: undefined, renamed: 12, names: 13 });
    expect(r.evidence).toEqual(['12 of 13 type, method and field names look machine-made']);
    expect(r.traits).toEqual([
      'SuppressIldasm (asks disassemblers to refuse; ILSpy ignores it)',
      'tampered metadata: the stream #Strings appears twice (a sign of tampering); the first one is read',
    ]);
  });

  it('detection ranks "dotnet-obfuscated" above the assembly, with a plain warning', async () => {
    const plain = await detectBytes(assembly(PLAIN), 'Bank.dll');
    expect(plain.matches.map((m) => m.id)).toEqual(['dotnet-assembly', 'pe']);

    const r = await detectBytes(assembly({ ...PLAIN, typeDefs: [...(PLAIN.typeDefs ?? []), { name: 'ConfusedByAttribute' }], blob: attributeBlob('ConfuserEx v1.6.0') }), 'Bank.dll');
    expect(r.matches.map((m) => m.id)).toEqual(['dotnet-obfuscated', 'dotnet-assembly', 'pe']);
    expect(r.matches[0]?.label).toBe('Obfuscated .NET assembly (ConfuserEx 1.6.0)');
    expect(r.matches[0]?.details).toMatchObject({ obfuscator: 'ConfuserEx', obfuscatorVersion: '1.6.0', renamedNames: '2 of 10' });
    expect(r.warnings.join(' ')).toMatch(/Obfuscated with ConfuserEx 1\.6\.0: renamed symbols do not come back/);
  });
});

describe('deobfuscating handlers', () => {
  it('de4dot comes first for an obfuscated assembly, then ILSpy on the original', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'Bank.dll', assembly({ ...PLAIN, typeDefs: [{ name: 'DotfuscatorAttribute' }] }));
    const h = harness(root, [new DotnetDe4dotHandler(), new DotnetIlspyHandler()]);
    const r = await h.dispatcher.decompile(file);
    expect(r.attempts.map((a) => `${a.handlerId}:${a.formatId}:${a.outcome}`)).toEqual(['dotnet-de4dot:dotnet-obfuscated:unavailable', 'dotnet-ilspy:dotnet-assembly:unavailable']);
  });

  it('de4dot is a Windows download, and needs ILSpy', async () => {
    const root = await tempDir();
    const win = harness(root, [], { manager: new ToolchainManager(path.join(root, 'tc-win'), { platform: 'win32-x64' }) });
    const a = await new DotnetDe4dotHandler().available(win.env);
    expect(a.available && a.downloads?.map((d) => d.id)).toEqual(['de4dot', 'ilspycmd']);
    const mac = harness(root, [], { manager: new ToolchainManager(path.join(root, 'tc-mac'), { platform: 'darwin-arm64' }) });
    const b = await new DotnetDe4dotHandler().available(mac.env);
    expect(!b.available && b.reason).toMatch(/de4dot has no download for darwin-arm64/);
  });

  it('JADX with renaming is offered only on request, and adds --deobf', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'app.jar', buildZip([{ name: 'a/a.class', data: 'Êþº¾' }]));
    const h = harness(root, [new JadxHandler(), new JadxDeobfHandler()]);
    const id = await h.dispatcher.identify(file);
    expect(id.candidates.map((c) => c.handler.id)).toEqual(['android-jadx']);
    expect(id.others.map((c) => c.handler.id)).toEqual(['android-jadx-deobf']);
    class Probe extends JadxDeobfHandler {
      args(): string[] {
        return this.toolArgs({ inputs: ['in.jar'] }, 'out');
      }
    }
    expect(new Probe().args()).toContain('--deobf');
    const forced = await h.dispatcher.decompile(file, { handlerId: 'android-jadx-deobf' });
    expect(forced.attempts.map((a) => `${a.handlerId}:${a.outcome}`)).toEqual(['android-jadx-deobf:unavailable']);
  });
});
