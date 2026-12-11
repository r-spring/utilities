import type { DetailValue, FormatMatch } from '../types.js';
import type { ByteSource } from './source.js';
import { matchAt } from '../util/bytes.js';
import { describeLua } from '../bytecode/lua.js';
import { describeLuajit } from '../bytecode/luajit.js';

/**
 * Detection for the bytecode formats: Lua, LuaJIT. Called from detect/index.ts with
 * its context; reads the whole file when it is small enough to parse, so the report
 * can say whether debug information was stripped.
 */

export interface BytecodeProbeContext {
  src: ByteSource;
  head: Uint8Array;
  ext: string;
  name: string;
  out: {
    readonly matches: FormatMatch[];
    add(id: string, label: string, confidence: number, evidence: string, details?: Record<string, DetailValue>): void;
    note(text: string): void;
    warn(text: string): void;
  };
}

/** Files up to this size are parsed in full during detection. */
const PARSE_LIMIT = 32 * 1024 * 1024;

export async function probeBytecode(ctx: BytecodeProbeContext): Promise<void> {
  if (matchAt(ctx.head, 0, '\u001bLua')) await probeLua(ctx);
  else if (matchAt(ctx.head, 0, '\u001bLJ')) await probeLuajit(ctx);
}

async function wholeFile(src: ByteSource, head: Uint8Array): Promise<Uint8Array | undefined> {
  if (src.size > PARSE_LIMIT) return undefined;
  return src.size <= head.length ? head.subarray(0, src.size) : src.read(0, src.size);
}

async function probeLua({ src, head, out }: BytecodeProbeContext): Promise<void> {
  const bytes = (await wholeFile(src, head)) ?? head;
  const info = describeLua(bytes);
  if (!info) return;
  const h = info.header;
  const details: Record<string, DetailValue> = { version: h.version, format: h.format };
  if (h.headerSize > 0 && h.problems.length === 0) {
    details['endianness'] = h.littleEndian ? 'little' : 'big';
    details['instructionSize'] = h.sizeInstruction;
    details['numberSize'] = h.sizeNumber;
  }
  const traits: string[] = [];
  let confidence = 1;
  if (h.problems.length > 0) {
    confidence = 0.8;
    details['problems'] = h.problems;
    out.note(`Lua header: ${h.problems.join('; ')}.`);
  }
  if (info.chunk) {
    const c = info.chunk;
    details['stripped'] = c.stripped;
    const fns = countFunctions(c.main);
    details['functions'] = fns.functions;
    details['instructions'] = fns.instructions;
    if (c.main.source) details['source'] = c.main.source.replace(/^[@=]/, '');
    traits.push(c.stripped ? 'stripped' : 'with debug info');
    if (c.stripped) out.note('The Lua bytecode is stripped (luac -s): local variable names, upvalue names and line numbers are gone, so the decompiled code uses invented names.');
    if (c.trailing > 0) out.note(`${c.trailing} byte(s) follow the Lua main function; they are not part of standard Lua bytecode.`);
  } else if (info.error) {
    details['parseError'] = info.error;
    out.note(`The Lua bytecode could not be read in full: ${info.error}.`);
  } else if (src.size > PARSE_LIMIT) {
    out.note('The Lua file is large, so only its header was read during detection.');
  }
  if (h.format !== 0) {
    traits.push('modified format');
    out.warn(
      `Non-standard Lua bytecode (format byte ${h.format}): this is a modified Lua, as many games ship. Its opcodes or layout may differ, so decompilers can fail or produce misleading code.`,
    );
  }
  if (h.versionByte === 0x55) out.note('Lua 5.5 bytecode: the listing does not read this version yet; unluac may.');
  out.add('lua-bytecode', `Lua ${h.version} bytecode${traits.length ? ` (${traits.join(', ')})` : ''}`, confidence, '"\\x1bLua" signature and header', details);
}

function countFunctions(main: { code: unknown[]; protos: unknown[] }): { functions: number; instructions: number } {
  let functions = 0;
  let instructions = 0;
  const walk = (f: { code: unknown[]; protos: unknown[] }): void => {
    functions++;
    instructions += f.code.length;
    for (const p of f.protos) walk(p as { code: unknown[]; protos: unknown[] });
  };
  walk(main);
  return { functions, instructions };
}

async function probeLuajit({ src, head, out }: BytecodeProbeContext): Promise<void> {
  const bytes = (await wholeFile(src, head)) ?? head;
  const info = describeLuajit(bytes);
  if (!info) return;
  const h = info.header;
  const details: Record<string, DetailValue> = {
    formatVersion: h.formatVersion,
    luajit: h.luajit,
    stripped: h.stripped,
    ffi: h.ffi,
    endianness: h.bigEndian ? 'big' : 'little',
  };
  if (h.fr2) details['fr2'] = true;
  if (h.chunkName) details['source'] = h.chunkName.replace(/^[@=]/, '');
  let confidence = 1;
  if (h.problems.length > 0) {
    confidence = 0.8;
    details['problems'] = h.problems;
    out.note(`LuaJIT header: ${h.problems.join('; ')}.`);
  }
  if (info.chunk) {
    details['functions'] = info.chunk.protos.length;
    details['instructions'] = info.chunk.protos.reduce((n, p) => n + p.code.length, 0);
  } else if (info.error) {
    details['parseError'] = info.error;
    out.note(`The LuaJIT bytecode could not be read in full: ${info.error}.`);
  }
  if (h.stripped) out.note('The LuaJIT bytecode is stripped: local names, upvalue names and line numbers are gone, so decompiled code uses invented names.');
  if (h.bigEndian) out.note('Big-endian LuaJIT bytecode: the listing reads it; LuaJIT Decompiler v2 does not.');
  const traits = [h.stripped ? 'stripped' : 'with debug info', h.ffi ? 'FFI' : ''].filter(Boolean);
  out.add('luajit-bytecode', `LuaJIT ${h.luajit} bytecode (${traits.join(', ')})`, confidence, `"\\x1bLJ" signature, format ${h.formatVersion}`, details);
}
