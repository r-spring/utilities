import { ByteReader, ParseError, decodeText, formatLuaNumber, quoteLua } from './reader.js';

/**
 * Lua bytecode (`luac` output) for Lua 5.0 to 5.5: the header for every version, and a
 * full parse plus a `luac -l -l`-style listing for 5.1, 5.2, 5.3 and 5.4.
 *
 * Written from the Lua sources (ldump.c, lundump.c, lopcodes.h of each version). The
 * listing never runs anything: it is the floor that is always shown, also when a
 * decompiler is missing or fails.
 */

export const LUA_SIGNATURE = '\u001bLua';
const LUAC_DATA = [0x19, 0x93, 0x0d, 0x0a, 0x1a, 0x0a];

export interface LuaHeader {
  /** "5.1", "5.4"... */
  version: string;
  versionByte: number;
  /** 0 for the official format; anything else is a modified Lua. */
  format: number;
  littleEndian: boolean;
  sizeInt: number;
  sizeSizeT: number;
  sizeInstruction: number;
  sizeNumber: number;
  /** 5.3 and later: size of lua_Integer. */
  sizeInteger: number;
  /** 5.1 and 5.2: numbers are integers (a build with LUA_NUMBER = int). */
  integralNumbers: boolean;
  /** Bytes before the main function (5.3+: including the upvalue-count byte). */
  headerSize: number;
  /** Header problems that make a standard parse impossible. */
  problems: string[];
}

/** Read the header of a Lua chunk. Undefined when the bytes do not start with "\x1bLua". */
export function parseLuaHeader(b: Uint8Array): LuaHeader | undefined {
  if (b.length < 5 || b[0] !== 0x1b || b[1] !== 0x4c || b[2] !== 0x75 || b[3] !== 0x61) return undefined;
  const v = b[4] as number;
  const version = `${v >> 4}.${v & 0xf}`;
  const h: LuaHeader = {
    version,
    versionByte: v,
    format: 0,
    littleEndian: true,
    sizeInt: 4,
    sizeSizeT: 8,
    sizeInstruction: 4,
    sizeNumber: 8,
    sizeInteger: 8,
    integralNumbers: false,
    headerSize: 0,
    problems: [],
  };
  const at = (i: number): number => b[i] ?? -1;
  const short = (n: number): boolean => {
    if (b.length >= n) return false;
    h.problems.push('the header is cut short');
    return true;
  };
  switch (v) {
    case 0x50: {
      // 5.0: version, endianness, int, size_t, Instruction, SIZE_OP, SIZE_A, SIZE_B, SIZE_C, lua_Number, test number.
      if (short(14)) return h;
      h.littleEndian = at(5) === 1;
      h.sizeInt = at(6);
      h.sizeSizeT = at(7);
      h.sizeInstruction = at(8);
      h.sizeNumber = at(13);
      h.headerSize = 14 + h.sizeNumber;
      return h;
    }
    case 0x51:
    case 0x52: {
      if (short(12)) return h;
      h.format = at(5);
      h.littleEndian = at(6) === 1;
      if (at(6) !== 0 && at(6) !== 1) h.problems.push(`unknown endianness flag ${at(6)}`);
      h.sizeInt = at(7);
      h.sizeSizeT = at(8);
      h.sizeInstruction = at(9);
      h.sizeNumber = at(10);
      h.integralNumbers = at(11) === 1;
      h.headerSize = 12;
      if (v === 0x52) {
        h.headerSize = 18;
        if (short(18)) return h;
        if (!LUAC_DATA.every((x, i) => at(12 + i) === x)) h.problems.push('the LUAC_TAIL check bytes are wrong (the file was changed in transfer, or this is a modified Lua)');
      }
      break;
    }
    case 0x53: {
      if (short(34)) return h;
      h.format = at(5);
      if (!LUAC_DATA.every((x, i) => at(6 + i) === x)) h.problems.push('the LUAC_DATA check bytes are wrong (the file was changed in transfer, or this is a modified Lua)');
      h.sizeInt = at(12);
      h.sizeSizeT = at(13);
      h.sizeInstruction = at(14);
      h.sizeInteger = at(15);
      h.sizeNumber = at(16);
      checkLuacInt(b, 17, h);
      h.headerSize = 17 + h.sizeInteger + h.sizeNumber + 1;
      break;
    }
    case 0x55:
      // Lua 5.5: identified only; its dump format is not parsed here.
      return h;
    case 0x54: {
      if (short(32)) return h;
      h.format = at(5);
      if (!LUAC_DATA.every((x, i) => at(6 + i) === x)) h.problems.push('the LUAC_DATA check bytes are wrong (the file was changed in transfer, or this is a modified Lua)');
      h.sizeInstruction = at(12);
      h.sizeInteger = at(13);
      h.sizeNumber = at(14);
      checkLuacInt(b, 15, h);
      h.headerSize = 15 + h.sizeInteger + h.sizeNumber + 1;
      break;
    }
    default:
      h.problems.push(`unknown Lua version byte 0x${v.toString(16)}`);
      return h;
  }
  if (h.format !== 0) h.problems.push(`non-standard format byte ${h.format} (a modified Lua)`);
  if (h.sizeInstruction !== 4) h.problems.push(`instructions are ${h.sizeInstruction} bytes, not 4`);
  if (![4, 8].includes(h.sizeNumber)) h.problems.push(`numbers are ${h.sizeNumber} bytes`);
  return h;
}

/** 5.3+: LUAC_INT (0x5678) tells the byte order. */
function checkLuacInt(b: Uint8Array, off: number, h: LuaHeader): void {
  const n = h.sizeInteger;
  if (n !== 4 && n !== 8) {
    h.problems.push(`integers are ${n} bytes`);
    return;
  }
  if (b[off] === 0x78 && b[off + 1] === 0x56) h.littleEndian = true;
  else if (b[off + n - 1] === 0x78 && b[off + n - 2] === 0x56) h.littleEndian = false;
  else h.problems.push('the LUAC_INT check value is wrong');
}

// ---------------------------------------------------------------------------
// The chunk
// ---------------------------------------------------------------------------

export type LuaConstant =
  | { type: 'nil' }
  | { type: 'boolean'; value: boolean }
  | { type: 'number'; value: number }
  | { type: 'integer'; value: bigint }
  | { type: 'string'; value: string };

export interface LuaUpvalue {
  inStack?: number | undefined;
  index?: number | undefined;
  kind?: number | undefined;
  name?: string | undefined;
}

export interface LuaLocal {
  name: string;
  startPc: number;
  endPc: number;
}

export interface LuaFunction {
  source: string | undefined;
  lineDefined: number;
  lastLineDefined: number;
  numParams: number;
  isVararg: number;
  maxStackSize: number;
  /** 5.1 only: the number of upvalues (later versions list them). */
  numUpvalues: number;
  code: number[];
  constants: LuaConstant[];
  upvalues: LuaUpvalue[];
  protos: LuaFunction[];
  /** The source line of each instruction, when the chunk has debug information. */
  lines: number[];
  locals: LuaLocal[];
}

export interface LuaChunk {
  header: LuaHeader;
  main: LuaFunction;
  /** No line numbers, local names or upvalue names (`luac -s`). */
  stripped: boolean;
  /** Bytes after the main function (0 for a normal chunk). */
  trailing: number;
}

const MAX_ITEMS = 50_000_000;

class LuaReader extends ByteReader {
  constructor(
    bytes: Uint8Array,
    readonly h: LuaHeader,
  ) {
    super(bytes, h.headerSize, h.littleEndian);
  }

  private get v(): number {
    return this.h.versionByte;
  }

  int(): number {
    if (this.v >= 0x54) return this.varint();
    const n = this.uint(this.h.sizeInt, 'an int');
    return this.h.sizeInt === 4 ? n | 0 : n;
  }

  count(what: string): number {
    const n = this.int();
    if (n < 0 || n > MAX_ITEMS || n > this.remaining * 8 + 16) this.fail(`implausible ${what} count ${n}`);
    return n;
  }

  /** 5.4 dumpSize: big-endian groups of 7 bits, the last byte marked with 0x80. */
  varint(): number {
    let x = 0;
    for (let i = 0; ; i++) {
      if (i > 9) this.fail('a size is too long');
      const b = this.u8();
      x = x * 128 + (b & 0x7f);
      if (b & 0x80) return x;
    }
  }

  str(): string | undefined {
    let size: number;
    if (this.v >= 0x54) size = this.varint();
    else if (this.v === 0x53) {
      size = this.u8();
      if (size === 0xff) size = this.uint(this.h.sizeSizeT, 'a string size');
    } else size = this.uint(this.h.sizeSizeT, 'a string size');
    if (size === 0) return undefined;
    // 5.1 and 5.2 store the trailing NUL; 5.3+ store size+1 but write size bytes.
    if (this.v <= 0x52) {
      const raw = this.take(size, 'a string');
      return decodeText(raw.subarray(0, raw.length - 1));
    }
    return decodeText(this.take(size - 1, 'a string'));
  }

  number(): number {
    if (this.h.integralNumbers) return Number(this.intBig(this.h.sizeNumber));
    return this.float(this.h.sizeNumber);
  }

  instruction(): number {
    return this.uint(this.h.sizeInstruction, 'an instruction');
  }
}

/** Parse a whole Lua 5.1-5.4 chunk. Throws ParseError on anything malformed. */
export function parseLuaChunk(b: Uint8Array): LuaChunk {
  const h = parseLuaHeader(b);
  if (!h) throw new ParseError('not Lua bytecode (no "\\x1bLua" signature)', 0);
  if (h.versionByte < 0x51 || h.versionByte > 0x54) {
    throw new ParseError(`Lua ${h.version} bytecode can be identified but not listed here; only 5.1 to 5.4 are`, 4);
  }
  if (h.problems.length > 0) throw new ParseError(`cannot read this header: ${h.problems.join('; ')}`, 4);
  const r = new LuaReader(b, h);
  if (h.versionByte >= 0x53) r.pos = h.headerSize - 1;
  if (h.versionByte >= 0x53) r.u8(); // sizeupvalues of the main closure
  const main = readFunction(r, undefined, 0);
  const stripped = isStripped(main);
  return { header: h, main, stripped, trailing: r.remaining };
}

function readFunction(r: LuaReader, parentSource: string | undefined, depth: number): LuaFunction {
  if (depth > 200) r.fail('functions are nested more than 200 deep');
  const v = r.h.versionByte;
  const f: LuaFunction = {
    source: undefined,
    lineDefined: 0,
    lastLineDefined: 0,
    numParams: 0,
    isVararg: 0,
    maxStackSize: 0,
    numUpvalues: 0,
    code: [],
    constants: [],
    upvalues: [],
    protos: [],
    lines: [],
    locals: [],
  };
  if (v !== 0x52) f.source = r.str() ?? parentSource;
  f.lineDefined = r.int();
  f.lastLineDefined = r.int();
  if (v === 0x51) f.numUpvalues = r.u8();
  f.numParams = r.u8();
  f.isVararg = r.u8();
  f.maxStackSize = r.u8();

  const ncode = r.count('instruction');
  r.need(ncode * r.h.sizeInstruction, 'the code');
  for (let i = 0; i < ncode; i++) f.code.push(r.instruction());

  const nk = r.count('constant');
  for (let i = 0; i < nk; i++) f.constants.push(readConstant(r));

  if (v === 0x51 || v === 0x52) {
    const np = r.count('function');
    for (let i = 0; i < np; i++) f.protos.push(readFunction(r, f.source, depth + 1));
    if (v === 0x52) readUpvalues(r, f);
  } else {
    readUpvalues(r, f);
    const np = r.count('function');
    for (let i = 0; i < np; i++) f.protos.push(readFunction(r, f.source, depth + 1));
  }

  // Debug information.
  if (v === 0x52) f.source = r.str() ?? parentSource;
  if (v === 0x54) {
    const n = r.count('line');
    const deltas = r.take(n, 'line information');
    const nabs = r.count('absolute line');
    const abs = new Map<number, number>();
    for (let i = 0; i < nabs; i++) {
      const pc = r.varint();
      abs.set(pc, r.varint());
    }
    if (n > 0) {
      let line = f.lineDefined;
      for (let pc = 0; pc < n; pc++) {
        const d = (deltas[pc] as number) << 24 >> 24;
        line = d === -0x80 ? (abs.get(pc) ?? line) : line + d;
        f.lines.push(line);
      }
    }
  } else {
    const n = r.count('line');
    r.need(n * (r.h.sizeInt || 4), 'line information');
    for (let i = 0; i < n; i++) f.lines.push(r.int());
  }
  const nloc = r.count('local');
  for (let i = 0; i < nloc; i++) {
    const name = r.str() ?? '?';
    f.locals.push({ name, startPc: r.int(), endPc: r.int() });
  }
  const nup = r.count('upvalue name');
  for (let i = 0; i < nup; i++) {
    const name = r.str();
    if (v === 0x51) f.upvalues.push({ name });
    else {
      const u = f.upvalues[i];
      if (u) u.name = name;
    }
  }
  return f;
}

function readUpvalues(r: LuaReader, f: LuaFunction): void {
  const n = r.count('upvalue');
  for (let i = 0; i < n; i++) {
    const inStack = r.u8();
    const index = r.u8();
    const kind = r.h.versionByte >= 0x54 ? r.u8() : undefined;
    f.upvalues.push({ inStack, index, kind });
  }
}

function readConstant(r: LuaReader): LuaConstant {
  const v = r.h.versionByte;
  const t = r.u8();
  if (v <= 0x52) {
    switch (t) {
      case 0:
        return { type: 'nil' };
      case 1:
        return { type: 'boolean', value: r.u8() !== 0 };
      case 3:
        return { type: 'number', value: r.number() };
      case 4:
        return { type: 'string', value: r.str() ?? '' };
    }
  } else if (v === 0x53) {
    switch (t) {
      case 0x00:
        return { type: 'nil' };
      case 0x01:
        return { type: 'boolean', value: r.u8() !== 0 };
      case 0x03:
        return { type: 'number', value: r.float(r.h.sizeNumber) };
      case 0x13:
        return { type: 'integer', value: r.intBig(r.h.sizeInteger) };
      case 0x04:
      case 0x14:
        return { type: 'string', value: r.str() ?? '' };
    }
  } else {
    switch (t) {
      case 0x00:
        return { type: 'nil' };
      case 0x01:
        return { type: 'boolean', value: false };
      case 0x11:
        return { type: 'boolean', value: true };
      case 0x13:
        return { type: 'number', value: r.float(r.h.sizeNumber) };
      case 0x03:
        return { type: 'integer', value: r.intBig(r.h.sizeInteger) };
      case 0x04:
      case 0x14:
        return { type: 'string', value: r.str() ?? '' };
    }
  }
  r.pos -= 1;
  return r.fail(`unknown constant type 0x${t.toString(16)}`);
}

function isStripped(f: LuaFunction): boolean {
  const walk = (fn: LuaFunction): boolean => {
    if (fn.code.length > 0 && fn.lines.length > 0) return false;
    if (fn.locals.length > 0 || fn.upvalues.some((u) => u.name !== undefined)) return false;
    return fn.protos.every(walk);
  };
  return walk(f);
}

/** Every function in the chunk, main first, depth-first, with its path ("main", "main/1", "main/1/2"). */
export function allFunctions(main: LuaFunction): { path: string; fn: LuaFunction }[] {
  const out: { path: string; fn: LuaFunction }[] = [];
  const walk = (fn: LuaFunction, path: string): void => {
    out.push({ path, fn });
    fn.protos.forEach((p, i) => walk(p, `${path}/${i}`));
  };
  walk(main, 'main');
  return out;
}

// ---------------------------------------------------------------------------
// Opcodes
// ---------------------------------------------------------------------------

/**
 * Operand layouts. Each token is FIELD or FIELD:KIND.
 * Fields: A B C Bx sBx Ax sJ sB sC k.
 * Kinds: K constant, RK register-or-constant (5.1-5.3), Kk constant when the k bit is set (5.4),
 * U upvalue, F nested function, J jump (pc + x + 2), Jb back jump (pc - x + 2), Jf3 (pc + x + 3).
 */
const OPS_51: [string, string][] = [
  ['MOVE', 'A B'], ['LOADK', 'A Bx:K'], ['LOADBOOL', 'A B C'], ['LOADNIL', 'A B'], ['GETUPVAL', 'A B:U'],
  ['GETGLOBAL', 'A Bx:K'], ['GETTABLE', 'A B C:RK'], ['SETGLOBAL', 'A Bx:K'], ['SETUPVAL', 'A B:U'], ['SETTABLE', 'A B:RK C:RK'],
  ['NEWTABLE', 'A B C'], ['SELF', 'A B C:RK'], ['ADD', 'A B:RK C:RK'], ['SUB', 'A B:RK C:RK'], ['MUL', 'A B:RK C:RK'],
  ['DIV', 'A B:RK C:RK'], ['MOD', 'A B:RK C:RK'], ['POW', 'A B:RK C:RK'], ['UNM', 'A B'], ['NOT', 'A B'],
  ['LEN', 'A B'], ['CONCAT', 'A B C'], ['JMP', 'sBx:J'], ['EQ', 'A B:RK C:RK'], ['LT', 'A B:RK C:RK'],
  ['LE', 'A B:RK C:RK'], ['TEST', 'A C'], ['TESTSET', 'A B C'], ['CALL', 'A B C'], ['TAILCALL', 'A B C'],
  ['RETURN', 'A B'], ['FORLOOP', 'A sBx:J'], ['FORPREP', 'A sBx:J'], ['TFORLOOP', 'A C'], ['SETLIST', 'A B C'],
  ['CLOSE', 'A'], ['CLOSURE', 'A Bx:F'], ['VARARG', 'A B'],
];

const OPS_52: [string, string][] = [
  ['MOVE', 'A B'], ['LOADK', 'A Bx:K'], ['LOADKX', 'A'], ['LOADBOOL', 'A B C'], ['LOADNIL', 'A B'],
  ['GETUPVAL', 'A B:U'], ['GETTABUP', 'A B:U C:RK'], ['GETTABLE', 'A B C:RK'], ['SETTABUP', 'A:U B:RK C:RK'], ['SETUPVAL', 'A B:U'],
  ['SETTABLE', 'A B:RK C:RK'], ['NEWTABLE', 'A B C'], ['SELF', 'A B C:RK'], ['ADD', 'A B:RK C:RK'], ['SUB', 'A B:RK C:RK'],
  ['MUL', 'A B:RK C:RK'], ['DIV', 'A B:RK C:RK'], ['MOD', 'A B:RK C:RK'], ['POW', 'A B:RK C:RK'], ['UNM', 'A B'],
  ['NOT', 'A B'], ['LEN', 'A B'], ['CONCAT', 'A B C'], ['JMP', 'A sBx:J'], ['EQ', 'A B:RK C:RK'],
  ['LT', 'A B:RK C:RK'], ['LE', 'A B:RK C:RK'], ['TEST', 'A C'], ['TESTSET', 'A B C'], ['CALL', 'A B C'],
  ['TAILCALL', 'A B C'], ['RETURN', 'A B'], ['FORLOOP', 'A sBx:J'], ['FORPREP', 'A sBx:J'], ['TFORCALL', 'A C'],
  ['TFORLOOP', 'A sBx:J'], ['SETLIST', 'A B C'], ['CLOSURE', 'A Bx:F'], ['VARARG', 'A B'], ['EXTRAARG', 'Ax'],
];

const OPS_53: [string, string][] = [
  ['MOVE', 'A B'], ['LOADK', 'A Bx:K'], ['LOADKX', 'A'], ['LOADBOOL', 'A B C'], ['LOADNIL', 'A B'],
  ['GETUPVAL', 'A B:U'], ['GETTABUP', 'A B:U C:RK'], ['GETTABLE', 'A B C:RK'], ['SETTABUP', 'A:U B:RK C:RK'], ['SETUPVAL', 'A B:U'],
  ['SETTABLE', 'A B:RK C:RK'], ['NEWTABLE', 'A B C'], ['SELF', 'A B C:RK'], ['ADD', 'A B:RK C:RK'], ['SUB', 'A B:RK C:RK'],
  ['MUL', 'A B:RK C:RK'], ['MOD', 'A B:RK C:RK'], ['POW', 'A B:RK C:RK'], ['DIV', 'A B:RK C:RK'], ['IDIV', 'A B:RK C:RK'],
  ['BAND', 'A B:RK C:RK'], ['BOR', 'A B:RK C:RK'], ['BXOR', 'A B:RK C:RK'], ['SHL', 'A B:RK C:RK'], ['SHR', 'A B:RK C:RK'],
  ['UNM', 'A B'], ['BNOT', 'A B'], ['NOT', 'A B'], ['LEN', 'A B'], ['CONCAT', 'A B C'],
  ['JMP', 'A sBx:J'], ['EQ', 'A B:RK C:RK'], ['LT', 'A B:RK C:RK'], ['LE', 'A B:RK C:RK'], ['TEST', 'A C'],
  ['TESTSET', 'A B C'], ['CALL', 'A B C'], ['TAILCALL', 'A B C'], ['RETURN', 'A B'], ['FORLOOP', 'A sBx:J'],
  ['FORPREP', 'A sBx:J'], ['TFORCALL', 'A C'], ['TFORLOOP', 'A sBx:J'], ['SETLIST', 'A B C'], ['CLOSURE', 'A Bx:F'],
  ['VARARG', 'A B'], ['EXTRAARG', 'Ax'],
];

const OPS_54: [string, string][] = [
  ['MOVE', 'A B'], ['LOADI', 'A sBx'], ['LOADF', 'A sBx'], ['LOADK', 'A Bx:K'], ['LOADKX', 'A'],
  ['LOADFALSE', 'A'], ['LFALSESKIP', 'A'], ['LOADTRUE', 'A'], ['LOADNIL', 'A B'], ['GETUPVAL', 'A B:U'],
  ['SETUPVAL', 'A B:U'], ['GETTABUP', 'A B:U C:K'], ['GETTABLE', 'A B C'], ['GETI', 'A B C'], ['GETFIELD', 'A B C:K'],
  ['SETTABUP', 'A:U B:K C:Kk'], ['SETTABLE', 'A B C:Kk'], ['SETI', 'A B C:Kk'], ['SETFIELD', 'A B:K C:Kk'], ['NEWTABLE', 'A B C k'],
  ['SELF', 'A B C:Kk'], ['ADDI', 'A B sC'], ['ADDK', 'A B C:K'], ['SUBK', 'A B C:K'], ['MULK', 'A B C:K'],
  ['MODK', 'A B C:K'], ['POWK', 'A B C:K'], ['DIVK', 'A B C:K'], ['IDIVK', 'A B C:K'], ['BANDK', 'A B C:K'],
  ['BORK', 'A B C:K'], ['BXORK', 'A B C:K'], ['SHRI', 'A B sC'], ['SHLI', 'A B sC'], ['ADD', 'A B C'],
  ['SUB', 'A B C'], ['MUL', 'A B C'], ['MOD', 'A B C'], ['POW', 'A B C'], ['DIV', 'A B C'],
  ['IDIV', 'A B C'], ['BAND', 'A B C'], ['BOR', 'A B C'], ['BXOR', 'A B C'], ['SHL', 'A B C'],
  ['SHR', 'A B C'], ['MMBIN', 'A B C'], ['MMBINI', 'A sB C k'], ['MMBINK', 'A B:K C k'], ['UNM', 'A B'],
  ['BNOT', 'A B'], ['NOT', 'A B'], ['LEN', 'A B'], ['CONCAT', 'A B'], ['CLOSE', 'A'],
  ['TBC', 'A'], ['JMP', 'sJ:J'], ['EQ', 'A B k'], ['LT', 'A B k'], ['LE', 'A B k'],
  ['EQK', 'A B:K k'], ['EQI', 'A sB k'], ['LTI', 'A sB k'], ['LEI', 'A sB k'], ['GTI', 'A sB k'],
  ['GEI', 'A sB k'], ['TEST', 'A k'], ['TESTSET', 'A B k'], ['CALL', 'A B C'], ['TAILCALL', 'A B C k'],
  ['RETURN', 'A B C k'], ['RETURN0', ''], ['RETURN1', 'A'], ['FORLOOP', 'A Bx:Jb'], ['FORPREP', 'A Bx:Jf3'],
  ['TFORPREP', 'A Bx:Jf2'], ['TFORCALL', 'A C'], ['TFORLOOP', 'A Bx:Jb'], ['SETLIST', 'A B C k'], ['CLOSURE', 'A Bx:F'],
  ['VARARG', 'A C'], ['VARARGPREP', 'A'], ['EXTRAARG', 'Ax'],
];

export function opcodeTable(versionByte: number): readonly [string, string][] {
  switch (versionByte) {
    case 0x51:
      return OPS_51;
    case 0x52:
      return OPS_52;
    case 0x53:
      return OPS_53;
    default:
      return OPS_54;
  }
}

interface Fields {
  op: number;
  A: number;
  B: number;
  C: number;
  Bx: number;
  sBx: number;
  Ax: number;
  sJ: number;
  sB: number;
  sC: number;
  k: number;
}

export function decodeInstruction(versionByte: number, i: number): Fields {
  if (versionByte >= 0x54) {
    const B = (i >>> 16) & 0xff;
    const C = (i >>> 24) & 0xff;
    const Bx = (i >>> 15) & 0x1ffff;
    const Ax = (i >>> 7) & 0x1ffffff;
    return { op: i & 0x7f, A: (i >>> 7) & 0xff, k: (i >>> 15) & 1, B, C, Bx, sBx: Bx - 0xffff, Ax, sJ: Ax - 0xffffff, sB: B - 127, sC: C - 127 };
  }
  const B = (i >>> 23) & 0x1ff;
  const C = (i >>> 14) & 0x1ff;
  const Bx = (i >>> 14) & 0x3ffff;
  return { op: i & 0x3f, A: (i >>> 6) & 0xff, k: 0, B, C, Bx, sBx: Bx - 0x1ffff, Ax: (i >>> 6) & 0x3ffffff, sJ: 0, sB: B, sC: C };
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

export function constantText(k: LuaConstant | undefined): string {
  if (!k) return '?';
  switch (k.type) {
    case 'nil':
      return 'nil';
    case 'boolean':
      return String(k.value);
    case 'number':
      return formatLuaNumber(k.value);
    case 'integer':
      return k.value.toString();
    case 'string':
      return quoteLua(k.value);
  }
}

function functionTitle(fn: LuaFunction, path: string): string {
  const src = fn.source ? fn.source.replace(/^[@=]/, '') : '?';
  const where = fn.lineDefined === 0 ? 'main chunk' : `lines ${fn.lineDefined}-${fn.lastLineDefined}`;
  return `function ${path} <${src}:${where}>`;
}

/** One instruction as text: name, operands, and a comment that resolves constants and jumps. */
export function formatInstruction(fn: LuaFunction, versionByte: number, pc: number, protoBase: string): string {
  const word = fn.code[pc] ?? 0;
  const f = decodeInstruction(versionByte, word);
  const table = opcodeTable(versionByte);
  const entry = table[f.op];
  if (!entry) return `${'?'.padEnd(10)} 0x${word.toString(16).padStart(8, '0')}   ; unknown opcode ${f.op}`;
  const [name, layout] = entry;
  const args: string[] = [];
  const notes: string[] = [];
  const upName = (i: number): string => fn.upvalues[i]?.name ?? `U${i}`;
  const kText = (i: number): string => constantText(fn.constants[i]);
  for (const token of layout.split(' ').filter(Boolean)) {
    const [field, kind] = token.split(':') as [keyof Fields, string | undefined];
    const raw = f[field];
    if (kind === 'RK' && raw >= 256) {
      args.push(String(-1 - (raw - 256)));
      notes.push(kText(raw - 256));
      continue;
    }
    args.push(String(raw));
    switch (kind) {
      case 'K':
        notes.push(kText(raw));
        break;
      case 'Kk':
        if (f.k) notes.push(kText(raw));
        break;
      case 'U':
        notes.push(upName(raw));
        break;
      case 'F':
        notes.push(`function ${protoBase}/${raw}`);
        break;
      case 'J':
        notes.push(`to ${pc + raw + 2}`);
        break;
      case 'Jb':
        notes.push(`to ${pc - raw + 2}`);
        break;
      case 'Jf3':
        notes.push(`exit to ${pc + raw + 3}`);
        break;
      case 'Jf2':
        notes.push(`to ${pc + raw + 2}`);
        break;
    }
  }
  const text = `${name.padEnd(10)} ${args.join(' ')}`;
  return notes.length > 0 ? `${text.padEnd(26)} ; ${notes.join(' ')}` : text;
}

/** A readable listing of the whole chunk (all functions, constants, locals and upvalues). */
export function luaListing(chunk: LuaChunk, opts: { fileName?: string; maxInstructions?: number } = {}): string {
  const h = chunk.header;
  const max = opts.maxInstructions ?? 2_000_000;
  const out: string[] = [];
  out.push(`-- Lua ${h.version} bytecode listing${opts.fileName ? ` of ${opts.fileName}` : ''}, made by Decompilator.`);
  out.push(`-- ${h.littleEndian ? 'little' : 'big'}-endian; ${h.sizeInstruction}-byte instructions; ${h.sizeNumber}-byte numbers${h.versionByte >= 0x53 ? `; ${h.sizeInteger}-byte integers` : ''}${h.versionByte <= 0x53 ? `; ${h.sizeSizeT}-byte size_t` : ''}.`);
  out.push(
    chunk.stripped
      ? '-- Stripped (luac -s): no line numbers, local names or upvalue names. A decompiler has to invent the names.'
      : '-- With debug information: line numbers and local names are kept.',
  );
  if (chunk.trailing > 0) out.push(`-- ${chunk.trailing} byte(s) follow the main function; they are not part of standard Lua bytecode.`);
  out.push('');
  let emitted = 0;
  for (const { path, fn } of allFunctions(chunk.main)) {
    out.push(`${functionTitle(fn, path)} (${fn.code.length} instructions)`);
    const ups = h.versionByte === 0x51 ? fn.numUpvalues : fn.upvalues.length;
    out.push(
      `${fn.numParams}${fn.isVararg ? '+' : ''} param${fn.numParams === 1 ? '' : 's'}, ${fn.maxStackSize} slots, ${ups} upvalue${ups === 1 ? '' : 's'}, ${fn.locals.length} local${fn.locals.length === 1 ? '' : 's'}, ${fn.constants.length} constant${fn.constants.length === 1 ? '' : 's'}, ${fn.protos.length} function${fn.protos.length === 1 ? '' : 's'}`,
    );
    for (let pc = 0; pc < fn.code.length; pc++) {
      if (emitted++ >= max) {
        out.push(`\t… listing stopped after ${max} instructions`);
        break;
      }
      const line = fn.lines[pc];
      out.push(`\t${pc + 1}\t[${line === undefined ? '-' : line}]\t${formatInstruction(fn, h.versionByte, pc, path)}`);
    }
    if (fn.constants.length > 0) {
      out.push(`constants (${fn.constants.length}):`);
      fn.constants.forEach((k, i) => out.push(`\t${i}\t${k.type.padEnd(7)}\t${constantText(k)}`));
    }
    if (fn.locals.length > 0) {
      out.push(`locals (${fn.locals.length}):`);
      fn.locals.forEach((l, i) => out.push(`\t${i}\t${l.name}\t${l.startPc + 1}\t${l.endPc + 1}`));
    }
    if (fn.upvalues.length > 0) {
      out.push(`upvalues (${fn.upvalues.length}):`);
      fn.upvalues.forEach((u, i) => {
        const where = u.inStack === undefined ? '' : `\t${u.inStack ? 'local' : 'upvalue'} ${u.index ?? 0}${u.kind ? ` kind ${u.kind}` : ''}`;
        out.push(`\t${i}\t${u.name ?? '-'}${where}`);
      });
    }
    out.push('');
  }
  return out.join('\n');
}

/** Short facts for detection: version, stripped, function count. Never throws. */
export function describeLua(b: Uint8Array): { header: LuaHeader; chunk?: LuaChunk | undefined; error?: string | undefined } | undefined {
  const header = parseLuaHeader(b);
  if (!header) return undefined;
  if (header.versionByte < 0x51 || header.versionByte > 0x54 || header.problems.length > 0) return { header };
  try {
    return { header, chunk: parseLuaChunk(b) };
  } catch (err) {
    return { header, error: err instanceof Error ? err.message : String(err) };
  }
}
