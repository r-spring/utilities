import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeInstruction, luaListing, opcodeTable, parseLuaChunk, parseLuaHeader } from '../src/core/bytecode/lua.js';
import { luajitListing, luajitOpcodes, parseLuajitChunk, parseLuajitHeader } from '../src/core/bytecode/luajit.js';
import { ParseError } from '../src/core/bytecode/reader.js';
import { detectBytes } from '../src/core/detect/index.js';
import { LuaListingHandler, LuaUnluacHandler, LuajitDecompilerHandler } from '../src/core/handlers/lua.js';
import { lua51Chunk, lua54Chunk, luajitChunk } from './helpers/lua.js';
import { harness } from './helpers/handlers.js';
import { tempDir, writeFile } from './helpers/tmp.js';

describe('Lua headers', () => {
  it('reads 5.1 and 5.4 headers', () => {
    const h51 = parseLuaHeader(lua51Chunk());
    expect(h51).toMatchObject({ version: '5.1', format: 0, littleEndian: true, sizeInt: 4, sizeSizeT: 8, sizeNumber: 8, headerSize: 12, problems: [] });
    const h54 = parseLuaHeader(lua54Chunk());
    expect(h54).toMatchObject({ version: '5.4', format: 0, littleEndian: true, sizeInstruction: 4, sizeInteger: 8, sizeNumber: 8, headerSize: 32, problems: [] });
  });

  it('flags a modified format byte and damaged check bytes', () => {
    const b = lua54Chunk();
    b[5] = 7;
    b[8] = 0;
    const h = parseLuaHeader(b);
    expect(h?.format).toBe(7);
    expect(h?.problems.join(' ')).toMatch(/LUAC_DATA/);
    expect(h?.problems.join(' ')).toMatch(/non-standard format byte 7/);
  });

  it('tells big-endian 5.3+ chunks by LUAC_INT', () => {
    const b = Buffer.alloc(40);
    b.write('\u001bLua', 0, 'latin1');
    b[4] = 0x53;
    Buffer.from([0x19, 0x93, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 6);
    b.set([4, 8, 4, 8, 8], 12);
    b.writeBigInt64BE(0x5678n, 17);
    expect(parseLuaHeader(b)?.littleEndian).toBe(false);
  });

  it('is undefined for other files', () => {
    expect(parseLuaHeader(Buffer.from('print("hi")'))).toBeUndefined();
  });
});

describe('Lua chunks', () => {
  it('parses a Lua 5.4 chunk to the last byte', () => {
    const c = parseLuaChunk(lua54Chunk());
    expect(c.trailing).toBe(0);
    expect(c.stripped).toBe(false);
    expect(c.main.source).toBe('@test.lua');
    expect(c.main.code).toHaveLength(5);
    expect(c.main.constants).toEqual([
      { type: 'string', value: 'print' },
      { type: 'string', value: 'hi' },
      { type: 'number', value: 2.5 },
    ]);
    expect(c.main.upvalues).toEqual([{ inStack: 1, index: 0, kind: 0, name: '_ENV' }]);
    expect(c.main.lines).toEqual([1, 1, 1, 1, 1]);
  });

  it('decodes 5.4 instructions', () => {
    const f = decodeInstruction(0x54, 3 | (1 << 7) | (1 << 15));
    expect(f).toMatchObject({ op: 3, A: 1, Bx: 1 });
    expect(opcodeTable(0x54)[f.op]?.[0]).toBe('LOADK');
    expect(opcodeTable(0x54)).toHaveLength(83);
    expect(opcodeTable(0x53)).toHaveLength(47);
    expect(opcodeTable(0x52)).toHaveLength(40);
    expect(opcodeTable(0x51)).toHaveLength(38);
    // sJ is signed around 2^24 - 1.
    expect(decodeInstruction(0x54, 56 | (0xffffff << 7)).sJ).toBe(0);
  });

  it('lists a 5.4 chunk with constants and upvalue names resolved', () => {
    const text = luaListing(parseLuaChunk(lua54Chunk()), { fileName: 'test.luac' });
    expect(text).toMatch(/Lua 5\.4 bytecode listing of test\.luac/);
    expect(text).toMatch(/With debug information/);
    expect(text).toMatch(/GETTABUP\s+0 0 0\s+; _ENV "print"/);
    expect(text).toMatch(/LOADK\s+1 1\s+; "hi"/);
    expect(text).toMatch(/CALL\s+0 2 1/);
    expect(text).toMatch(/number\s+2\.5/);
  });

  it('knows a stripped 5.4 chunk', () => {
    const c = parseLuaChunk(lua54Chunk({ stripped: true }));
    expect(c.stripped).toBe(true);
    expect(c.trailing).toBe(0);
    expect(luaListing(c)).toMatch(/Stripped \(luac -s\)/);
    expect(luaListing(c)).toMatch(/GETTABUP\s+0 0 0\s+; U0 "print"/);
  });

  it('parses a Lua 5.1 chunk with a nested function', () => {
    const c = parseLuaChunk(lua51Chunk());
    expect(c.trailing).toBe(0);
    expect(c.stripped).toBe(false);
    expect(c.main.protos).toHaveLength(1);
    expect(c.main.protos[0]?.source).toBe('@test.lua');
    expect(c.main.locals).toEqual([{ name: 'f', startPc: 0, endPc: 4 }]);
    const text = luaListing(c);
    expect(text).toMatch(/GETGLOBAL\s+0 0\s+; "print"/);
    expect(text).toMatch(/CLOSURE\s+2 0\s+; function main\/0/);
    expect(text).toMatch(/function main\/0 </);
  });

  it('knows a stripped 5.1 chunk', () => {
    const c = parseLuaChunk(lua51Chunk({ stripped: true }));
    expect(c.stripped).toBe(true);
    expect(c.main.source).toBeUndefined();
  });

  it('stops with a clear error on a cut file', () => {
    const b = lua54Chunk();
    expect(() => parseLuaChunk(b.subarray(0, b.length - 6))).toThrow(ParseError);
    expect(() => parseLuaChunk(b.subarray(0, b.length - 6))).toThrow(/unexpected end of file/);
  });

  it('refuses versions it cannot list', () => {
    const b = lua54Chunk();
    b[4] = 0x50;
    expect(() => parseLuaChunk(b)).toThrow(/only 5\.1 to 5\.4/);
  });
});

describe('LuaJIT', () => {
  it('reads the header flags', () => {
    expect(parseLuajitHeader(luajitChunk())).toMatchObject({ formatVersion: 2, luajit: '2.1', stripped: false, chunkName: '@test.lua', problems: [] });
    expect(parseLuajitHeader(luajitChunk({ stripped: true }))).toMatchObject({ stripped: true, chunkName: undefined });
  });

  it('has the 2.0 and 2.1 opcode tables', () => {
    expect(luajitOpcodes(2)).toHaveLength(97);
    expect(luajitOpcodes(1)).toHaveLength(93);
    expect(luajitOpcodes(2)[54]?.[0]).toBe('GGET');
    expect(luajitOpcodes(1)[52]?.[0]).toBe('GGET');
  });

  it('parses prototypes, constants and debug names', () => {
    const c = parseLuajitChunk(luajitChunk());
    expect(c.trailing).toBe(0);
    expect(c.protos).toHaveLength(2);
    const main = c.protos[1];
    expect(main?.kgc).toEqual([{ type: 'string', value: 'print' }, { type: 'string', value: 'hi' }, { type: 'child', proto: 0 }]);
    expect(main?.knum).toEqual([{ type: 'int', value: 42 }, { type: 'num', value: 1.5 }]);
    expect(main?.lines).toEqual([2, 2, 2, 3, 3]);
    expect(main?.locals).toEqual([{ name: 'cx', startPc: 1, endPc: 4 }]);
  });

  it('lists the main chunk first, with resolved constants', () => {
    const text = luajitListing(parseLuajitChunk(luajitChunk()), { fileName: 'a.ljbc' });
    expect(text.indexOf('-- main chunk')).toBeLessThan(text.indexOf('-- function #0'));
    expect(text).toMatch(/GGET\s+0\s+2\s+; "print"/);
    expect(text).toMatch(/KSTR\s+1\s+1\s+; "hi"/);
    expect(text).toMatch(/FNEW\s+0\s+0\s+; function #0/);
    expect(text).toMatch(/RET0\s+0\s+1/);
    expect(text).toMatch(/With debug information/);
  });

  it('parses a stripped chunk', () => {
    const c = parseLuajitChunk(luajitChunk({ stripped: true }));
    expect(c.protos).toHaveLength(2);
    expect(c.protos[1]?.lines).toEqual([]);
    expect(luajitListing(c)).toMatch(/Stripped/);
  });

  it('rejects a reference to a child that was never defined', () => {
    const b = Buffer.from(luajitChunk({ stripped: true }));
    // Drop the child prototype: the main chunk's FNEW constant then has nothing to pop.
    const childLen = b[5] as number;
    const without = Buffer.concat([b.subarray(0, 5), b.subarray(6 + childLen)]);
    expect(() => parseLuajitChunk(without)).toThrow(/child prototype/);
  });
});

describe('detection', () => {
  it('reports version, debug info and function count for Lua', async () => {
    const r = await detectBytes(lua51Chunk(), 'a.luac');
    expect(r.matches[0]?.id).toBe('lua-bytecode');
    expect(r.matches[0]?.details).toMatchObject({ version: '5.1', stripped: false, functions: 2, instructions: 6, source: 'test.lua' });
    expect(r.matches[0]?.label).toMatch(/Lua 5\.1 bytecode \(with debug info\)/);
    const s = await detectBytes(lua54Chunk({ stripped: true }), 'b.luac');
    expect(s.matches[0]?.details['stripped']).toBe(true);
    expect(s.notes.join(' ')).toMatch(/stripped/);
  });

  it('warns about a modified Lua', async () => {
    const b = lua54Chunk();
    b[5] = 3;
    const r = await detectBytes(b, 'game.luac');
    expect(r.matches[0]?.id).toBe('lua-bytecode');
    expect(r.warnings.join(' ')).toMatch(/modified Lua/);
  });

  it('reports LuaJIT version and flags', async () => {
    const r = await detectBytes(luajitChunk({ stripped: true }), 'a.ljbc');
    expect(r.matches[0]?.id).toBe('luajit-bytecode');
    expect(r.matches[0]?.details).toMatchObject({ luajit: '2.1', stripped: true, functions: 2, instructions: 6 });
  });
});

describe('handlers', () => {
  it('the listing handler writes a listing for Lua and LuaJIT', async () => {
    const root = await tempDir();
    const h = harness(root, [new LuaListingHandler()]);
    const lua = await writeFile(root, 'script.luac', lua54Chunk());
    const r = await h.dispatcher.decompile(lua);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.entry.record.primary).toBe('script.listing.txt');
    expect(await fs.readFile(path.join(r.entry.outputDir, 'script.listing.txt'), 'utf8')).toMatch(/GETTABUP/);

    const lj = await writeFile(root, 'mod.ljbc', luajitChunk());
    const r2 = await h.dispatcher.decompile(lj);
    expect(r2.status).toBe('ok');
    if (r2.status !== 'ok') return;
    expect(await fs.readFile(path.join(r2.entry.outputDir, 'mod.listing.txt'), 'utf8')).toMatch(/GGET/);
  });

  it('falls back to the listing when unluac cannot be set up', async () => {
    const root = await tempDir();
    const h = harness(root, [new LuaUnluacHandler(), new LuajitDecompilerHandler(), new LuaListingHandler()]);
    const lua = await writeFile(root, 'script.luac', lua51Chunk());
    const r = await h.dispatcher.decompile(lua);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    expect(r.entry.handlerId).toBe('lua-listing');
    expect(r.attempts.map((a) => `${a.handlerId}:${a.outcome}`)).toEqual(['lua-unluac:unavailable', 'lua-listing:ok']);
  });

  it('the listing handler fails plainly on unreadable bytecode', async () => {
    const root = await tempDir();
    const h = harness(root, [new LuaListingHandler()]);
    const b = lua54Chunk();
    const r = await h.dispatcher.decompile(await writeFile(root, 'cut.luac', b.subarray(0, 60)));
    expect(r.status).toBe('failed');
    if (r.status === 'failed') expect(r.message).toMatch(/could not be read/);
  });
});
