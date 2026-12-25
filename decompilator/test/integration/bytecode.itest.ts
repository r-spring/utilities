import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Dispatcher } from '../../src/core/dispatcher.js';
import { detectBytes } from '../../src/core/detect/index.js';
import { allFunctions, decodeInstruction, opcodeTable, parseLuaChunk } from '../../src/core/bytecode/lua.js';
import { luajitOpcodes, parseLuajitChunk } from '../../src/core/bytecode/luajit.js';
import { analyzeEvm, evmListing, readEvmInput } from '../../src/core/bytecode/evm.js';
import { toHex } from '../../src/core/bytecode/keccak.js';
import { parseSwf } from '../../src/core/bytecode/swf.js';
import { tempDir } from '../helpers/tmp.js';
import { buildSwf, tag, traceActions } from '../helpers/swf.js';
import { REPO, allText, exists, failureMarkers, ok, pipeline, readTexts } from './setup.js';

/**
 * The bytecode formats with real compilers and real tools: fixtures built by
 * test/fixtures/bytecode/build.sh in CI (.github/workflows/decompilator-bytecode.yml), decompiled
 * through the same dispatcher the extension uses, every tool downloaded from its pin.
 */

const BYTECODE = process.env['DECOMPILATOR_IT_BYTECODE'] ?? path.join(REPO, 'build', 'bytecode');

let root: string;
let dispatcher: Dispatcher;

beforeAll(async () => {
  root = await tempDir('decompilator-bc-');
  dispatcher = await pipeline(root);
  if (!(await exists(path.join(BYTECODE, 'lua', 'lua54.luac')))) {
    throw new Error(`The bytecode fixtures are missing from ${BYTECODE}; run test/fixtures/bytecode/build.sh first.`);
  }
});

async function read(file: string): Promise<Uint8Array> {
  return fs.readFile(file);
}

async function primaryText(entry: { outputDir: string; record: { primary?: string | null | undefined } }): Promise<string> {
  const primary = entry.record.primary;
  if (!primary) throw new Error('the result has no main file');
  return fs.readFile(path.join(entry.outputDir, ...primary.split('/')), 'utf8');
}

// ---------------------------------------------------------------------------
// Lua 5.1 to 5.4
// ---------------------------------------------------------------------------

/** Opcode names, in order, from `luac -l -l` (every function, main first, depth first). */
function luacOps(listing: string): string[] {
  const ops: string[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const m = /^\s+\d+\s+\[[-\d]+\]\s+([A-Z][A-Z0-9_]*)/.exec(line);
    if (m?.[1]) ops.push(m[1]);
  }
  return ops;
}

/** Names that survive stripping: globals, fields and strings are constants. */
const LUA_KEPT = ['deposit', 'balance', 'owner', 'decompilator', 'deposit must be positive', 'setmetatable', 'ipairs', 'select'];
/** Local names, gone from stripped bytecode. */
const LUA_LOCALS = ['make_counter', 'summarize', 'next_id', 'amount'];

describe('Lua', () => {
  for (const v of ['51', '52', '53', '54']) {
    const version = `${v[0]}.${v[1]}`;

    it(`Lua ${version}: the built-in listing reads every instruction luac lists`, async () => {
      const bytes = await read(path.join(BYTECODE, 'lua', `lua${v}.luac`));
      const chunk = parseLuaChunk(bytes);
      expect(chunk.trailing).toBe(0);
      expect(chunk.header.version).toBe(version);
      const vb = chunk.header.versionByte;
      const fns = allFunctions(chunk.main);
      const ours = fns.flatMap(({ fn }) => fn.code.map((w) => opcodeTable(vb)[decodeInstruction(vb, w).op]?.[0] ?? '?'));
      const listing = await fs.readFile(path.join(BYTECODE, 'lua', `lua${v}.list`), 'utf8');
      expect(ours).toEqual(luacOps(listing));
      expect(fns.length).toBe((listing.match(/^(main|function) </gm) ?? []).length);
    });

    for (const stripped of [false, true]) {
      const name = `lua${v}${stripped ? '-stripped' : ''}`;

      it(`Lua ${version}${stripped ? ' stripped' : ''}: detected, decompiled by unluac, listed next to it`, async () => {
        const file = path.join(BYTECODE, 'lua', `${name}.luac`);
        const report = await detectBytes(await read(file), `${name}.luac`);
        expect(report.matches[0]?.id).toBe('lua-bytecode');
        expect(report.matches[0]?.details).toMatchObject({ version, stripped, format: 0 });

        const entry = ok(await dispatcher.decompile(file));
        expect(entry.handlerId).toBe('lua-unluac');
        expect(entry.record.primary).toBe(`${name}.lua`);
        expect(entry.record.warnings.join(' ')).not.toMatch(/could not decompile/);
        const code = await primaryText(entry);
        for (const s of LUA_KEPT) expect(code, s).toContain(s);
        if (!stripped) for (const s of LUA_LOCALS) expect(code, s).toContain(s);
        else expect(entry.record.warnings.join(' ')).toMatch(/stripped/);
        const listing = await fs.readFile(path.join(entry.outputDir, `${name}.listing.txt`), 'utf8');
        expect(listing).toContain(`Lua ${version} bytecode listing`);
        expect(listing).not.toMatch(/unknown opcode/);
      });
    }

    it(`Lua ${version}: the listing handler on its own`, async () => {
      const entry = ok(await dispatcher.decompile(path.join(BYTECODE, 'lua', `lua${v}-stripped.luac`), { handlerId: 'lua-listing' }));
      const text = await primaryText(entry);
      expect(text).toMatch(/Stripped \(luac -s\)/);
      expect(text).toContain('"deposit must be positive"');
    });
  }
});

// ---------------------------------------------------------------------------
// LuaJIT
// ---------------------------------------------------------------------------

/** Opcode names, in file order, from `luajit -bl` (children before their parent, as in the file). */
function luajitOps(listing: string): string[] {
  const ops: string[] = [];
  for (const line of listing.split(/\r?\n/)) {
    const m = /^\d{4} (?: {2}|=>) ([A-Z][A-Z0-9]*)\b/.exec(line);
    if (m?.[1]) ops.push(m[1]);
  }
  return ops;
}

describe('LuaJIT', () => {
  it('the built-in listing reads every instruction luajit -bl lists', async () => {
    const chunk = parseLuajitChunk(await read(path.join(BYTECODE, 'lua', 'luajit.ljbc')));
    expect(chunk.trailing).toBe(0);
    const ops = luajitOpcodes(chunk.header.formatVersion);
    const ours = chunk.protos.flatMap((p) => p.code.map((ins) => ops[ins & 0xff]?.[0] ?? '?'));
    const theirs = luajitOps(await fs.readFile(path.join(BYTECODE, 'lua', 'luajit.list'), 'utf8'));
    expect(theirs.length).toBeGreaterThan(20);
    expect(ours).toEqual(theirs);
  });

  for (const stripped of [false, true]) {
    const name = `luajit${stripped ? '-stripped' : ''}`;

    it(`${name}: decompiled on Windows, listed elsewhere`, async () => {
      const file = path.join(BYTECODE, 'lua', `${name}.ljbc`);
      const report = await detectBytes(await read(file), `${name}.ljbc`);
      expect(report.matches[0]?.id).toBe('luajit-bytecode');
      expect(report.matches[0]?.details).toMatchObject({ luajit: '2.1', stripped });

      const entry = ok(await dispatcher.decompile(file));
      const listing = await fs.readFile(path.join(entry.outputDir, `${name}.listing.txt`), 'utf8');
      expect(listing).toContain('"deposit must be positive"');
      if (process.platform === 'win32') {
        expect(entry.handlerId).toBe('luajit-decompiler-v2');
        expect(entry.record.primary).toBe(`${name}.lua`);
        expect(entry.record.warnings.join(' ')).not.toMatch(/could not decompile/);
        const code = await primaryText(entry);
        for (const s of LUA_KEPT) expect(code, s).toContain(s);
        if (!stripped) for (const s of LUA_LOCALS) expect(code, s).toContain(s);
      } else {
        expect(entry.handlerId).toBe('lua-listing');
        expect(entry.record.primary).toBe(`${name}.listing.txt`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Ethereum (EVM)
// ---------------------------------------------------------------------------

/** The "Function signatures:" section of `solc --hashes`. */
function solcSelectors(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let inFunctions = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^Function signatures:/.test(line)) inFunctions = true;
    else if (/^\S.*:$/.test(line) || line.trim() === '') inFunctions = false;
    else if (inFunctions) {
      const m = /^([0-9a-f]{8}): (.+)$/.exec(line.trim());
      if (m?.[1] && m[2]) out.set(m[1], m[2]);
    }
  }
  return out;
}

describe('EVM', () => {
  const dir = path.join(BYTECODE, 'evm');

  it('the built-in analysis finds the runtime code and every selector solc lists', async () => {
    const a = analyzeEvm(readEvmInput(await read(path.join(dir, 'Vault.bin'))));
    expect(a.kind).toBe('creation');
    expect(a.split?.method).toBe('codecopy');
    expect(a.metadata?.compiler).toMatch(/^solc \d+\.\d+\.\d+$/);
    const runtime = (await fs.readFile(path.join(dir, 'Vault.runtime.hex'), 'utf8')).trim().replace(/^0x/, '');
    expect(toHex(a.runtime)).toBe(runtime);
    const solc = solcSelectors(await fs.readFile(path.join(dir, 'Vault.hashes.txt'), 'utf8'));
    expect(solc.size).toBeGreaterThanOrEqual(7);
    expect(a.selectors.map((s) => s.selector).sort()).toEqual([...solc.keys()].sort());
    for (const s of a.selectors) {
      expect(s.entry, s.selector).toBeDefined();
      if (s.signatures.length > 0) expect(s.signatures, s.selector).toContain(solc.get(s.selector));
    }
    expect(a.selectors.find((s) => s.selector === 'a9059cbb')?.signatures).toEqual(['transfer(address,uint256)']);
    const listing = evmListing(a);
    expect(listing).not.toMatch(/not an opcode/);
  });

  const cases: [string, 'creation' | 'runtime', 'hex' | 'binary'][] = [
    ['Vault.bin', 'creation', 'hex'],
    ['Vault.deploy.hex', 'creation', 'hex'],
    ['Vault.runtime.hex', 'runtime', 'hex'],
    ['Vault.runtime.evm', 'runtime', 'binary'],
  ];
  for (const [file, kind, encoding] of cases) {
    it(`${file}: detected, decompiled by heimdall, listed next to it`, async () => {
      const full = path.join(dir, file);
      const report = await detectBytes(await read(full), file);
      expect(report.matches[0]?.id).toBe('evm-bytecode');
      expect(report.matches[0]?.details).toMatchObject({ kind, encoding, functions: 7 });
      if (file === 'Vault.deploy.hex') expect(report.matches[0]?.details['constructorArguments']).toBe(96);

      const entry = ok(await dispatcher.decompile(full));
      const base = file.slice(0, file.lastIndexOf('.'));
      const listing = await fs.readFile(path.join(entry.outputDir, `${base}.disassembly.txt`), 'utf8');
      expect(listing).toContain('transfer(address,uint256)');
      // heimdall everywhere: its own builds on Linux and macOS, the CI-built one on Windows.
      expect(entry.handlerId).toBe('evm-heimdall');
      expect(entry.record.primary).toBe(`${base}.sol`);
      expect(entry.record.warnings.join(' ')).not.toMatch(/could not decompile/);
      const sol = await primaryText(entry);
      expect(sol).toContain('0xa9059cbb = transfer(address,uint256)');
      expect(sol).toMatch(/function\s+\w+/);
      expect(sol).toContain('a9059cbb');
      expect(await exists(path.join(entry.outputDir, `${base}.abi.json`))).toBe(true);
    });
  }
});

// ---------------------------------------------------------------------------
// Flash SWF
// ---------------------------------------------------------------------------

describe('Flash SWF', () => {
  const dir = path.join(BYTECODE, 'swf');
  const HAXE_CLASSES = ['demo.Main', 'demo.Account', 'demo.Payload'];

  it('reads the Haxe movie alike in all three compressions; LZMA unpacks to the same bytes', async () => {
    const movies = await Promise.all(['demo.swf', 'demo-fws.swf', 'demo-zws.swf'].map(async (f) => parseSwf(await read(path.join(dir, f)))));
    expect(movies.map((m) => m.header.signature)).toEqual(['CWS', 'FWS', 'ZWS']);
    for (const m of movies) {
      expect(m.problems).toEqual([]);
      const classes = m.abc.flatMap((a) => a.classes.map((c) => c.name));
      for (const c of HAXE_CLASSES) expect(classes, c).toContain(c);
      const payload = m.characters.find((c) => c.name === 'demo.Payload');
      expect(payload?.kind).toBe('binary data');
      expect(payload?.detail).toMatch(/a Flash movie/);
    }
    const [, fws, zws] = movies;
    expect(Buffer.from(zws?.data ?? []).equals(Buffer.from(fws?.data ?? [0]))).toBe(true);
    expect(movies[0]?.width).toBe(550);
    expect(movies[0]?.background).toBe('#336699');
  });

  for (const file of ['demo.swf', 'demo-zws.swf']) {
    it(`${file}: detected, ActionScript 3 decompiled by FFDec, assets listed and the embedded movie offered`, async () => {
      const full = path.join(dir, file);
      const report = await detectBytes(await read(full), file);
      expect(report.matches[0]?.id).toBe('swf');
      expect(report.matches[0]?.details).toMatchObject({ actionScript: '3', binaryData: 1 });

      const entry = ok(await dispatcher.decompile(full));
      expect(entry.handlerId).toBe('swf-ffdec');
      expect(entry.record.warnings.join(' ')).not.toMatch(/could not decompile|stopped with an error/);
      expect(entry.record.primary).toMatch(/^scripts\/.+\.as$/);
      const scripts = await readTexts(path.join(entry.outputDir, 'scripts'), /\.as$/);
      const account = scripts.get('demo/Account.as');
      expect(account, [...scripts.keys()].join(', ')).toBeDefined();
      expect(account).toContain('deposit must be positive');
      expect(account).toMatch(/function deposit\(/);
      expect(scripts.get('demo/Main.as')).toContain('decompilator');
      expect(failureMarkers(allText(scripts))).toEqual([]);

      const base = file.slice(0, -'.swf'.length);
      const listing = await fs.readFile(path.join(entry.outputDir, `${base}.listing.txt`), 'utf8');
      expect(listing).toContain('class demo.Account');
      const child = entry.record.children?.files?.[0]?.path;
      expect(child).toMatch(/^assets\/binary\/\d+-demo\.Payload\.swf$/);
      const inner = parseSwf(await read(path.join(entry.outputDir, ...(child ?? '').split('/'))));
      expect(inner.abc.flatMap((a) => a.classes.map((c) => c.name))).toContain('Inner');
    });
  }

  it('a hand-made ActionScript 2 movie: FFDec decompiles the frame script', async () => {
    const file = path.join(root, 'as2.swf');
    await fs.writeFile(file, buildSwf({ version: 8, tags: [tag(12, traceActions('deposit must be positive', 'decompilator')), tag(1)] }));
    const entry = ok(await dispatcher.decompile(file));
    expect(entry.handlerId).toBe('swf-ffdec');
    expect(entry.record.primary).toMatch(/^scripts\/.+\.as$/);
    const code = allText(await readTexts(path.join(entry.outputDir, 'scripts'), /\.as$/));
    expect(code).toContain('trace("deposit must be positive");');
    expect(code).toContain('trace("decompilator");');
  });

  it('the listing handler on its own', async () => {
    const entry = ok(await dispatcher.decompile(path.join(dir, 'demo-fws.swf'), { handlerId: 'swf-listing' }));
    expect(entry.record.primary).toBe('demo-fws.listing.txt');
    const text = await primaryText(entry);
    for (const c of HAXE_CLASSES) expect(text, c).toContain(c);
    // Haxe's --swf-version names the Flash Player version; the file's own version differs.
    expect(text).toMatch(/Uncompressed \(FWS\), SWF version \d+, \d+ bytes unpacked/);
  });
});
// ---------------------------------------------------------------------------
// AutoIt: compiled in CI by Aut2Exe (test/fixtures/bytecode/autoit/build.ps1)
// ---------------------------------------------------------------------------

/** Code lines without comments, directives or blank lines; spaces and case ignored (AutoIt ignores case). */
function au3Code(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(';') && !l.startsWith('#'))
    .map((l) => l.replace(/\s+/g, '').toLowerCase());
}

describe('AutoIt', () => {
  const dir = path.join(BYTECODE, 'autoit');
  const cases = [
    { file: 'fixture-x86.exe', version: 'EA06', form: 'tokens' },
    { file: 'fixture-x64.exe', version: 'EA06', form: 'tokens' },
    { file: 'fixture.a3x', version: 'EA06', form: 'tokens' },
    { file: 'fixture-3.2.exe', version: 'EA05', form: 'text' },
    { file: 'fixture-3.2u.exe', version: 'EA05', form: undefined },
  ];

  for (const c of cases) {
    it(`${c.file}: ${c.version}, the script and its FileInstall file recovered`, async () => {
      const full = path.join(dir, c.file);
      const report = await detectBytes(await read(full), c.file);
      const match = report.matches[0];
      expect(match?.id, report.matches.map((m) => m.id).join(', ')).toBe('autoit-script');
      expect(match?.details).toMatchObject({ version: c.version, files: 1 });
      if (c.form) expect(match?.details['scriptForm']).toBe(c.form);
      if (c.file.endsWith('.exe')) expect(match?.details['container']).toBe('program');

      const entry = ok(await dispatcher.decompile(full));
      expect(entry.handlerId).toBe('autoit-ripper');
      expect(entry.record.warnings.join(' ')).not.toMatch(/AU3 archive:|could not be recovered/);
      expect(entry.record.primary).toMatch(/\.au3$/);
      const script = await primaryText(entry);
      expect(script).not.toContain('the script stops here');
      expect(script).toContain('deposit must be positive');
      expect(script).toContain('decompilator');
      expect(script).toMatch(/Func\s+Deposit\s*\(/i);
      // Every line of code comes back; only comments and layout may differ.
      const source = await fs.readFile(path.join(dir, 'src', 'fixture.au3'), 'utf8');
      expect(au3Code(script)).toEqual(au3Code(source));
      if (c.form === 'tokens') expect(entry.record.warnings.join(' ')).toMatch(/comments, blank lines/);

      expect(entry.record.children?.files?.map((f) => f.path)).toEqual(['files/payload.txt']);
      const payload = await read(path.join(entry.outputDir, 'files', 'payload.txt'));
      expect(Buffer.from(payload).equals(Buffer.from(await read(path.join(dir, 'src', 'payload.txt'))))).toBe(true);
      const listing = await fs.readFile(path.join(entry.outputDir, `${c.file}.autoit.txt`), 'utf8');
      expect(listing).toContain(`AU3 archive ${c.version}`);
      expect(listing).toContain('-> files/payload.txt');
    });
  }
});

// ---------------------------------------------------------------------------
// Obfuscated .NET (ConfuserEx, built on Windows in CI) and JADX's renaming
// ---------------------------------------------------------------------------

/** Invisible or control characters (not line breaks or tabs): what ConfuserEx's renaming leaves. */
const UNREADABLE = /\p{Cf}|(?![\t\n\r])\p{Cc}/u;

describe('obfuscated .NET', () => {
  const dir = path.join(BYTECODE, 'dotnet');

  it('the plain program is not called obfuscated; the ConfuserEx one is, by name and version', async () => {
    const plain = await detectBytes(await read(path.join(dir, 'Bank.exe')), 'Bank.exe');
    expect(plain.matches[0]?.id).toBe('dotnet-assembly');
    const r = await detectBytes(await read(path.join(dir, 'Bank-confused.exe')), 'Bank-confused.exe');
    expect(r.matches.map((m) => m.id).slice(0, 2)).toEqual(['dotnet-obfuscated', 'dotnet-assembly']);
    expect(r.matches[0]?.details).toMatchObject({ obfuscator: 'ConfuserEx', obfuscatorVersion: expect.stringMatching(/^1\.6\.0/) });
    expect(r.matches[0]?.label).toMatch(/^Obfuscated \.NET assembly \(ConfuserEx 1\.6\.0/);
  });

  it(`decompiles: ${process.platform === 'win32' ? 'de4dot cleans it, then ILSpy' : 'ILSpy, with the obfuscator named'}`, async () => {
    const entry = ok(await dispatcher.decompile(path.join(dir, 'Bank-confused.exe')));
    const cs = allText(await readTexts(entry.outputDir, /\.cs$/));
    expect(cs).toContain('deposit must be positive');
    expect(cs).toContain('decompilator');
    const warnings = entry.record.warnings.join(' ');
    expect(warnings).toMatch(/Obfuscated with ConfuserEx 1\.6\.0/);
    if (process.platform === 'win32') {
      expect(entry.handlerId).toBe('dotnet-de4dot');
      expect(warnings).toMatch(/Cleaned with de4dot 3\.2\.0 before ILSpy/);
      expect(await exists(path.join(entry.outputDir, 'de4dot', 'Bank-confused-cleaned.exe'))).toBe(true);
      const log = await fs.readFile(path.join(entry.outputDir, 'de4dot', 'de4dot.log.txt'), 'utf8');
      expect(log).toMatch(/Detected /);
      // de4dot gave the invisible names readable placeholders.
      expect(cs).not.toMatch(UNREADABLE);
      expect(cs).toMatch(/\b(Class|method_|field_)\d+/);
    } else {
      expect(entry.handlerId).toBe('dotnet-ilspy');
      expect(entry.record.attempts.find((a) => a.handlerId === 'dotnet-de4dot')?.outcome).toBe('unavailable');
    }
  });

  it('the plain program still goes straight to ILSpy', async () => {
    const entry = ok(await dispatcher.decompile(path.join(dir, 'Bank.exe')));
    expect(entry.handlerId).toBe('dotnet-ilspy');
    const cs = allText(await readTexts(entry.outputDir, /\.cs$/));
    expect(cs).toMatch(/internal int Deposit\(int amount\)/);
  });
});

describe('JADX with renaming', () => {
  it('gives obfuscator-style names unique ones and keeps the code', async () => {
    const jar = path.join(BYTECODE, 'java', 'obfuscated.jar');
    const entry = ok(await dispatcher.decompile(jar, { handlerId: 'android-jadx-deobf' }));
    expect(entry.handlerId).toBe('android-jadx-deobf');
    const sources = await readTexts(entry.outputDir, /\.java$/);
    const names = [...sources.keys()];
    const code = allText(sources);
    expect(code).toContain('deposit must be positive');
    expect(code).toContain('decompilator');
    expect(names.some((n) => /(^|\/)[ab]\.java$/.test(n)), names.join(', ')).toBe(false);
    expect(code).toMatch(/renamed from: /);
    expect(entry.record.warnings[0]).toMatch(/^Decompiled with renaming \(JADX --deobf\)/);
  });
});
