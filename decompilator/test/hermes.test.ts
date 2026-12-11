import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HERMES_OPCODE_TABLES } from '../src/core/mobile/hermes/opcodes.js';
import { HermesError, hermesVersionOf, isHermesBytecode, literalText, parseHbc, readLiterals, SUPPORTED_HERMES_VERSIONS } from '../src/core/mobile/hermes/hbc.js';
import { formatFunction, opTable } from '../src/core/mobile/hermes/disasm.js';
import { bundleStructure } from '../src/core/mobile/hermes/modules.js';
import { createDefaultHandlers } from '../src/core/handlers/index.js';
import type { DecompileOutcome } from '../src/core/dispatcher.js';
import type { CacheEntry } from '../src/core/cache.js';
import { harness } from './helpers/handlers.js';
import { listFiles, tempDir, writeFile } from './helpers/tmp.js';
import { hbcFile, hbcInst } from './helpers/mobile.js';

function code(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

function i32s(...v: number[]): Uint8Array {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => b.writeInt32LE(x, i * 4));
  return new Uint8Array(b);
}

function table(version: number): string {
  const t = HERMES_OPCODE_TABLES[version];
  if (!t) throw new Error(`no table for ${version}`);
  return t;
}

/** One int32 literal: tag 0x71 (type 7, run of 1), then the value. */
function intLiteral(v: number): Uint8Array {
  const b = Buffer.alloc(5);
  b[0] = 0x71;
  b.writeInt32LE(v, 1);
  return new Uint8Array(b);
}

/**
 * A Metro bundle in miniature: the global code registers module 5 with
 * `__d(factory, 5, [9])` and starts it with `__r(5)`; the factory creates `inner`.
 */
function metroBundle(version: number): Uint8Array {
  const t = table(version);
  const I = (name: string, ...ops: number[]): Uint8Array => hbcInst(t, name, ...ops);
  const deps = intLiteral(9);
  return hbcFile(version, {
    strings: ['global', 'factory', 'inner', '__d', '__r', 'hello'],
    functions: [
      {
        name: 0,
        code: code(
          I('GetGlobalObject', 0),
          I('TryGetById', 1, 0, 0, 3),
          I('CreateClosure', 2, 3, 1),
          I('LoadConstUInt8', 4, 5),
          I('NewArrayWithBuffer', 5, 1, 1, 0),
          I('Call4', 6, 1, 7, 2, 4, 5),
          I('TryGetById', 8, 0, 1, 4),
          I('LoadConstUInt8', 9, 5),
          I('Call2', 10, 8, 7, 9),
          I('Ret', 10),
        ),
      },
      { name: 1, code: code(I('CreateClosure', 0, 1, 2), I('Ret', 0)) },
      // Jmp is two bytes: +2 lands on the Ret.
      { name: 2, code: code(I('LoadConstString', 0, 5), I('Jmp', 2), I('Ret', 0)) },
    ],
    ...(version >= 98 ? { literalBuffer: deps } : { arrayBuffer: deps }),
  });
}

describe('Hermes bytecode files', () => {
  it('knows every version it has an instruction table for', () => {
    expect(SUPPORTED_HERMES_VERSIONS).toEqual([59, 60, 62, 71, 74, 76, 83, 84, 85, 89, 90, 94, 96, 98, 99]);
  });

  for (const version of SUPPORTED_HERMES_VERSIONS) {
    it(`version ${version}: header, functions, strings, listing and Metro modules`, () => {
      const bytes = metroBundle(version);
      expect(isHermesBytecode(bytes)).toBe(true);
      expect(hermesVersionOf(bytes)).toBe(version);
      const file = parseHbc(bytes);
      expect(file.version).toBe(version);
      expect(file.strings).toEqual(['global', 'factory', 'inner', '__d', '__r', 'hello']);
      expect(file.functions.map((f) => [f.nameId, f.paramCount, f.frameSize, f.overflowed])).toEqual([
        [0, 1, 16, false],
        [1, 1, 16, false],
        [2, 1, 16, false],
      ]);
      const ops = opTable(file);

      const inner = formatFunction(file, file.functions[2]!, ops).join('\n');
      expect(inner).toContain('Function inner#2 (1 param, frame 16');
      expect(inner).toMatch(/LoadConstString\s+r0, "hello"/);
      expect(inner).toMatch(/Jmp\s+L1\nL1:\n\s+0006\s+Ret\s+r0/);
      expect(inner).not.toContain('; stopped');

      const global = formatFunction(file, file.functions[0]!, ops).join('\n');
      expect(global).toMatch(/TryGetById\s+r1, r0, 0, "__d"/);
      expect(global).toMatch(/CreateClosure\s+r2, r3, factory#1/);
      expect(global).toMatch(/NewArrayWithBuffer\s+r5, 1, 1, 0 {3}; \[9\]/);

      const s = bundleStructure(file, ops);
      expect(s.source).toBe('metro');
      expect(s.modules).toEqual([{ id: 5, functionIndex: 1, deps: [9], path: undefined }]);
      expect(s.entries).toEqual([5]);
      expect(s.parent.get(2)).toBe(1);
      expect([s.moduleOf.get(0), s.moduleOf.get(1), s.moduleOf.get(2)]).toEqual([undefined, 5, 5]);
    });
  }

  it('reads UTF-16 strings and strings from the long-string table', () => {
    const strings = ['short', 'é ü', 'x'.repeat(300), 'ü'.repeat(260)];
    for (const version of [84, 96, 99]) {
      const file = parseHbc(hbcFile(version, { strings, functions: [{ name: 0, code: hbcInst(table(version), 'Ret', 0) }] }));
      expect(file.strings).toEqual(strings);
    }
  });

  it('reads a function header that overflowed into the large form (bytecode 96)', () => {
    const t = table(96);
    const small = Buffer.from(hbcFile(96, { strings: ['big'], functions: [{ name: 0, code: code(hbcInst(t, 'LoadConstUInt8', 0, 7), hbcInst(t, 'Ret', 0)) }] }));
    const L = (small.length + 3) & ~3;
    const b = Buffer.alloc(L + 32);
    small.copy(b);
    const codeOffset = b.readUInt32LE(128) & 0x1ffffff;
    // Small header: offset and info offset now hold the large header's position.
    b.writeUInt32LE(((b.readUInt32LE(128) & ~0x1ffffff) | (L & 0xffff)) >>> 0, 128);
    b.writeUInt32LE(((b.readUInt32LE(136) & ~0x1ffffff) | (L >>> 16)) >>> 0, 136);
    b[143] = (b[143] ?? 0) | 0x20;
    [codeOffset, 3, 4, 0, 0, 40, 2].forEach((v, i) => b.writeUInt32LE(v, L + i * 4));
    b[L + 30] = 0x04; // strict
    b.writeUInt32LE(b.length, 32);
    const file = parseHbc(new Uint8Array(b));
    const fn = file.functions[0]!;
    expect([fn.overflowed, fn.offset, fn.paramCount, fn.size, fn.frameSize, fn.environmentSize, fn.strict]).toEqual([true, codeOffset, 3, 4, 40, 2, true]);
    const text = formatFunction(file, fn, opTable(file)).join('\n');
    expect(text).toContain('Function big#0 (3 params, frame 40, env 2, strict, 4 bytes');
    expect(text).toMatch(/LoadConstUInt8\s+r0, 7/);
  });

  for (const version of SUPPORTED_HERMES_VERSIONS.filter((v) => v <= 96)) {
    it(`version ${version}: exception table at the info offset`, () => {
      const t = table(version);
      const fnCode = code(hbcInst(t, 'LoadConstZero', 0), hbcInst(t, 'Ret', 0), hbcInst(t, 'Catch', 1), hbcInst(t, 'Ret', 1));
      const file = parseHbc(hbcFile(version, { strings: ['guarded'], functions: [{ name: 0, code: fnCode, exceptions: [[0, 4, 4]] }] }));
      const fn = file.functions[0]!;
      expect(fn.hasExceptionHandler).toBe(true);
      expect(fn.exceptions).toEqual([{ start: 0, end: 4, target: 4 }]);
      const text = formatFunction(file, fn, opTable(file)).join('\n');
      expect(text).toContain('; try L1 to L2, catch at L2');
      expect(text).toMatch(/L2:\n\s+0004\s+Catch\s+r1/);
    });
  }

  for (const [version, name] of [
    [96, 'SwitchImm'],
    [99, 'UIntSwitchImm'],
  ] as const) {
    it(`version ${version}: ${name} jump table`, () => {
      const t = table(version);
      // 18-byte switch, then three returns at 18, 20 and 22; the table follows the code.
      const fnCode = code(hbcInst(t, name, 0, 24, 22, 40, 42), hbcInst(t, 'Ret', 0), hbcInst(t, 'Ret', 0), hbcInst(t, 'Ret', 0));
      expect(fnCode.length).toBe(24);
      const file = parseHbc(hbcFile(version, { strings: ['pick'], functions: [{ name: 0, code: fnCode, tail: i32s(18, 20, 22) }] }));
      const text = formatFunction(file, file.functions[0]!, opTable(file)).join('\n');
      expect(text).toMatch(new RegExp(`${name}\\s+r0, 24, L3, 40, 42\\n\\s+case 40: L1\\n\\s+case 41: L2\\n\\s+case 42: L3`));
      expect(text).not.toContain('; stopped');
    });
  }

  it('version 99: StringSwitchImm table of string ids', () => {
    const t = table(99);
    const fnCode = code(hbcInst(t, 'StringSwitchImm', 0, 0, 24, 22, 2), hbcInst(t, 'Ret', 0), hbcInst(t, 'Ret', 0), hbcInst(t, 'Ret', 0));
    const file = parseHbc(hbcFile(99, { strings: ['pick', 'yes', 'no'], functions: [{ name: 0, code: fnCode, tail: i32s(1, 18, 2, 20) }] }));
    const text = formatFunction(file, file.functions[0]!, opTable(file)).join('\n');
    expect(text).toContain('case "yes": L1');
    expect(text).toContain('case "no": L2');
  });

  it('stops a listing at a byte that is not an instruction, and says so', () => {
    const file = parseHbc(hbcFile(59, { strings: ['bad'], functions: [{ name: 0, code: Uint8Array.from([0xff, 0, 0, 0]) }] }));
    expect(formatFunction(file, file.functions[0]!, opTable(file)).join('\n')).toContain('; stopped: unknown opcode 0xff at offset 0');
  });

  it('refuses what it cannot read, with the reason', () => {
    expect(() => parseHbc(new Uint8Array(256))).toThrow(HermesError);
    const dev = Buffer.from(metroBundle(99));
    dev.writeUInt32LE(100, 8);
    expect(() => parseHbc(new Uint8Array(dev))).toThrow(/version 100 is not supported.*development branch/);
    dev.writeUInt32LE(97, 8);
    expect(() => parseHbc(new Uint8Array(dev))).toThrow(/No released Hermes used it/);
    const cut = metroBundle(96);
    expect(() => parseHbc(cut.subarray(0, cut.length - 40))).toThrow(/cut short/);
  });
});

describe('Hermes literal buffers', () => {
  const f64 = (v: number): number[] => {
    const b = Buffer.alloc(8);
    b.writeDoubleLE(v);
    return [...b];
  };
  const i32 = (v: number): number[] => [...i32s(v)];

  it('bytecode <= 96: tag 6 is a one-byte string id', () => {
    const buf = Uint8Array.from([0x12, 0x31, ...f64(1.5), 0x61, 3, 0x71, ...i32(-5), 0xa0, 0x02]);
    expect(readLiterals(buf, 0, 7, 96)).toEqual([
      { t: 'bool', v: true },
      { t: 'bool', v: true },
      { t: 'number', v: 1.5 },
      { t: 'string', id: 3 },
      { t: 'number', v: -5 },
      { t: 'bool', v: false },
      { t: 'bool', v: false },
    ]);
    expect(readLiterals(Uint8Array.from([0x01]), 0, 1, 96, true)).toEqual([{ t: 'null' }]);
  });

  it('bytecode 98+: tag 6 is undefined, and tag 0 in a key buffer a private name', () => {
    const buf = Uint8Array.from([0x41, ...i32(2), 0x51, 1, 0, 0x61, 0x01]);
    expect(readLiterals(buf, 0, 4, 99)).toEqual([{ t: 'string', id: 2 }, { t: 'string', id: 1 }, { t: 'undefined' }, { t: 'null' }]);
    expect(readLiterals(Uint8Array.from([0x01]), 0, 1, 99, true)).toEqual([{ t: 'private' }]);
  });

  it('gives up on a damaged buffer instead of guessing', () => {
    expect(readLiterals(Uint8Array.from([0x31, 0, 0]), 0, 1, 96)).toBeUndefined();
    expect(readLiterals(Uint8Array.from([0x10]), 0, 1, 96)).toBeUndefined();
    expect(readLiterals(Uint8Array.from([0x11]), 0, 2, 96)).toBeUndefined();
  });

  it('writes literals as JavaScript', () => {
    const strings = ['say "hi"'];
    expect([literalText({ t: 'string', id: 0 }, strings), literalText({ t: 'number', v: -0 }, strings), literalText({ t: 'string', id: 4 }, strings)]).toEqual([
      '"say \\"hi\\""',
      '-0',
      '"<string 4>"',
    ]);
  });
});

describe('Hermes handler through the dispatcher', () => {
  function ok(r: DecompileOutcome): CacheEntry {
    if (r.status !== 'ok') throw new Error(`expected ok, got ${r.status}: ${r.status === 'failed' ? r.message : ''}`);
    return r.entry;
  }

  it('splits a bundle into its modules and says what it could not do', async () => {
    const root = await tempDir();
    const file = await writeFile(root, 'index.android.bundle', metroBundle(96));
    const entry = ok(await harness(root, createDefaultHandlers()).dispatcher.decompile(file));
    expect(entry.handlerId).toBe('mobile-hermes');
    expect(entry.record.primary).toBe('index.md');
    expect(await listFiles(entry.outputDir)).toEqual(['functions.tsv', 'global.hasm', 'index.md', 'modules.tsv', 'modules/00005.hasm', 'strings.txt']);
    const read = (rel: string): Promise<string> => fs.readFile(path.join(entry.outputDir, rel), 'utf8');
    const index = await read('index.md');
    expect(index).toContain('Hermes bytecode version 96 (Hermes 0.13 and later, React Native 0.73 and later)');
    expect(index).toContain('Modules: 1 (React Native / Metro); started with module 5');
    expect(index).toContain('There is no JavaScript here');
    const mod = await read('modules/00005.hasm');
    expect(mod).toContain('; Module 5: factory factory#1');
    expect(mod).toContain('; depends on modules 9');
    expect(mod).toContain('Function factory#1');
    expect(mod).toContain('Function inner#2');
    expect(await read('global.hasm')).toContain('Function global#0');
    expect(await read('modules.tsv')).toContain('5\tfactory#1\t9\t2\t\tmodules/00005.hasm');
    expect(await read('strings.txt')).toContain('5\t"hello"');
  });
});
