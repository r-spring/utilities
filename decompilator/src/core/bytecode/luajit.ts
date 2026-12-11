import { ByteReader, ParseError, decodeText, formatLuaNumber, quoteLua } from './reader.js';

/**
 * LuaJIT bytecode (`luajit -b`, `string.dump`): header, every prototype, and a
 * `luajit -bl`-style listing. Written from LuaJIT's lj_bcdump.h, lj_bcread.c and
 * lj_bc.h; format version 1 is LuaJIT 2.0, version 2 is LuaJIT 2.1.
 */

export const LJ_FLAG_BE = 0x01;
export const LJ_FLAG_STRIP = 0x02;
export const LJ_FLAG_FFI = 0x04;
export const LJ_FLAG_FR2 = 0x08;

export interface LuajitHeader {
  /** 1 = LuaJIT 2.0, 2 = LuaJIT 2.1. */
  formatVersion: number;
  luajit: string;
  flags: number;
  bigEndian: boolean;
  stripped: boolean;
  ffi: boolean;
  /** LuaJIT 2.1 two-slot frame mode (GC64 builds). */
  fr2: boolean;
  chunkName: string | undefined;
  /** Offset of the first prototype. */
  headerSize: number;
  problems: string[];
}

export function parseLuajitHeader(b: Uint8Array): LuajitHeader | undefined {
  if (b.length < 4 || b[0] !== 0x1b || b[1] !== 0x4c || b[2] !== 0x4a) return undefined;
  const v = b[3] as number;
  const h: LuajitHeader = {
    formatVersion: v,
    luajit: v === 1 ? '2.0' : v === 2 ? '2.1' : `unknown (format ${v})`,
    flags: 0,
    bigEndian: false,
    stripped: false,
    ffi: false,
    fr2: false,
    chunkName: undefined,
    headerSize: 4,
    problems: [],
  };
  if (v !== 1 && v !== 2) h.problems.push(`unknown LuaJIT bytecode format version ${v}`);
  try {
    const r = new ByteReader(b, 4);
    h.flags = r.uleb128();
    h.bigEndian = (h.flags & LJ_FLAG_BE) !== 0;
    h.stripped = (h.flags & LJ_FLAG_STRIP) !== 0;
    h.ffi = (h.flags & LJ_FLAG_FFI) !== 0;
    h.fr2 = (h.flags & LJ_FLAG_FR2) !== 0;
    if (h.flags & ~0x0f) h.problems.push(`unknown header flags 0x${h.flags.toString(16)}`);
    if (!h.stripped) {
      const len = r.uleb128();
      h.chunkName = decodeText(r.take(len, 'the chunk name'));
    }
    h.headerSize = r.pos;
  } catch (err) {
    h.problems.push(err instanceof Error ? err.message : String(err));
  }
  return h;
}

export type LjConstant =
  | { type: 'string'; value: string }
  | { type: 'table'; array: string[]; hash: [string, string][] }
  | { type: 'child'; proto: number }
  | { type: 'cdata'; value: string };

export type LjNumber = { type: 'int'; value: number } | { type: 'num'; value: number };

export interface LjProto {
  /** Position in the file (children come before their parent; the main chunk is last). */
  index: number;
  flags: number;
  numParams: number;
  frameSize: number;
  firstLine: number;
  numLines: number;
  code: number[];
  /** Raw upvalue descriptors (0x8000 = local of the parent, 0x4000 = immutable). */
  upvalues: number[];
  /** GC constants in file order. Instruction operands index them from the end (~D). */
  kgc: LjConstant[];
  knum: LjNumber[];
  /** Absolute source line of each instruction, when debug info is present. */
  lines: number[];
  upvalueNames: string[];
  locals: { name: string; startPc: number; endPc: number }[];
}

export interface LuajitChunk {
  header: LuajitHeader;
  protos: LjProto[];
  /** Bytes after the end marker. */
  trailing: number;
}

const PROTO_VARARG = 0x02;
const MAX_PROTOS = 1_000_000;
const INTERNAL_VARNAMES = ['', '(for index)', '(for limit)', '(for step)', '(for generator)', '(for state)', '(for control)'];

export function parseLuajitChunk(b: Uint8Array): LuajitChunk {
  const h = parseLuajitHeader(b);
  if (!h) throw new ParseError('not LuaJIT bytecode (no "\\x1bLJ" signature)', 0);
  if (h.problems.length > 0) throw new ParseError(`cannot read this header: ${h.problems.join('; ')}`, 3);
  const r = new ByteReader(b, h.headerSize, !h.bigEndian);
  const protos: LjProto[] = [];
  const stack: number[] = [];
  for (;;) {
    if (r.atEnd) break; // some writers leave out the final 0
    const len = r.uleb128();
    if (len === 0) break;
    if (protos.length >= MAX_PROTOS) r.fail('too many prototypes');
    const start = r.pos;
    r.need(len, 'a prototype');
    const pr = new ByteReader(b.subarray(start, start + len), 0, !h.bigEndian);
    protos.push(readProto(pr, h, protos.length, stack));
    stack.push(protos.length - 1);
    r.pos = start + len;
  }
  if (protos.length === 0) throw new ParseError('the file holds no function prototypes', r.pos);
  return { header: h, protos, trailing: r.remaining };
}

function readProto(r: ByteReader, h: LuajitHeader, index: number, stack: number[]): LjProto {
  const p: LjProto = {
    index,
    flags: r.u8(),
    numParams: r.u8(),
    frameSize: r.u8(),
    firstLine: 0,
    numLines: 0,
    code: [],
    upvalues: [],
    kgc: [],
    knum: [],
    lines: [],
    upvalueNames: [],
    locals: [],
  };
  const sizeuv = r.u8();
  const sizekgc = r.uleb128();
  const sizekn = r.uleb128();
  const sizebc = r.uleb128();
  let sizedbg = 0;
  if (!h.stripped) {
    sizedbg = r.uleb128();
    if (sizedbg) {
      p.firstLine = r.uleb128();
      p.numLines = r.uleb128();
    }
  }
  r.need(sizebc * 4, 'the bytecode');
  for (let i = 0; i < sizebc; i++) p.code.push(r.u32());
  r.need(sizeuv * 2, 'the upvalues');
  for (let i = 0; i < sizeuv; i++) p.upvalues.push(r.u16());
  for (let i = 0; i < sizekgc; i++) p.kgc.push(readKgc(r, stack));
  for (let i = 0; i < sizekn; i++) p.knum.push(readKnum(r));
  if (sizedbg) {
    const dbg = new ByteReader(r.take(sizedbg, 'the debug information'), 0, r.littleEndian);
    readDebug(dbg, p, sizebc, sizeuv);
  }
  if (!r.atEnd) r.fail(`${r.remaining} unexpected byte(s) at the end of prototype ${index}`);
  return p;
}

function readKgc(r: ByteReader, stack: number[]): LjConstant {
  const tp = r.uleb128();
  if (tp >= 5) return { type: 'string', value: decodeText(r.take(tp - 5, 'a string constant')) };
  switch (tp) {
    case 0: {
      const proto = stack.pop();
      if (proto === undefined) r.fail('a child prototype is referenced before it is defined');
      return { type: 'child', proto };
    }
    case 1: {
      const narray = r.uleb128();
      const nhash = r.uleb128();
      if (narray + nhash > r.remaining) r.fail('a table constant is larger than the file');
      const array: string[] = [];
      const hash: [string, string][] = [];
      for (let i = 0; i < narray; i++) array.push(readKtabk(r));
      for (let i = 0; i < nhash; i++) hash.push([readKtabk(r), readKtabk(r)]);
      return { type: 'table', array, hash };
    }
    case 2:
    case 3: {
      const lo = r.uleb128();
      const hi = r.uleb128();
      const v = (BigInt(hi) << 32n) | BigInt(lo);
      return { type: 'cdata', value: tp === 2 ? `${BigInt.asIntN(64, v)}LL` : `${v}ULL` };
    }
    case 4: {
      const re = double(r.uleb128(), r.uleb128());
      const im = double(r.uleb128(), r.uleb128());
      return { type: 'cdata', value: `${formatLuaNumber(re)}+${formatLuaNumber(im)}i` };
    }
  }
  return r.fail(`unknown constant type ${tp}`);
}

function readKtabk(r: ByteReader): string {
  const tp = r.uleb128();
  if (tp >= 5) return quoteLua(decodeText(r.take(tp - 5, 'a table string')));
  switch (tp) {
    case 0:
      return 'nil';
    case 1:
      return 'false';
    case 2:
      return 'true';
    case 3:
      return String(r.uleb128() | 0);
    default:
      return formatLuaNumber(double(r.uleb128(), r.uleb128()));
  }
}

function readKnum(r: ByteReader): LjNumber {
  const first = r.peek();
  if (first === undefined) r.fail('unexpected end of file in a number constant');
  const isNum = (first & 1) === 1;
  let v = r.u8() >>> 1;
  if (v >= 0x40) {
    v &= 0x3f;
    let sh = -1;
    for (;;) {
      const b = r.u8();
      sh += 7;
      v = (v | ((b & 0x7f) << sh)) >>> 0;
      if (b < 0x80) break;
      if (sh > 28) r.fail('a number constant is too long');
    }
  }
  if (isNum) return { type: 'num', value: double(v, r.uleb128()) };
  return { type: 'int', value: v | 0 };
}

function double(lo: number, hi: number): number {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint32(0, lo >>> 0, true);
  view.setUint32(4, hi >>> 0, true);
  return view.getFloat64(0, true);
}

function readDebug(r: ByteReader, p: LjProto, sizebc: number, sizeuv: number): void {
  // Line info: one entry per instruction, 1, 2 or 4 bytes wide depending on the span.
  const width = p.numLines < 256 ? 1 : p.numLines < 65536 ? 2 : 4;
  if (r.remaining >= sizebc * width) {
    for (let i = 0; i < sizebc; i++) p.lines.push(p.firstLine + r.uint(width));
  } else return;
  try {
    for (let i = 0; i < sizeuv && !r.atEnd; i++) p.upvalueNames.push(r.cstring());
    let lastPc = 0;
    while (!r.atEnd) {
      const b = r.peek() ?? 0;
      if (b === 0) break;
      let name: string;
      if (b < INTERNAL_VARNAMES.length) {
        r.u8();
        name = INTERNAL_VARNAMES[b] ?? '?';
      } else name = r.cstring();
      const startPc = lastPc + r.uleb128();
      const endPc = startPc + r.uleb128();
      p.locals.push({ name, startPc, endPc });
      lastPc = startPc;
    }
  } catch {
    // Names are a bonus; the listing works without them.
  }
}

// ---------------------------------------------------------------------------
// Opcodes (lj_bc.h): name, A mode, B mode, C/D mode. B mode '' means the AD format.
// ---------------------------------------------------------------------------

type Mode = '' | 'var' | 'dst' | 'base' | 'rbase' | 'uv' | 'lit' | 'lits' | 'pri' | 'num' | 'str' | 'tab' | 'func' | 'cdata' | 'jump';

const OPS_21: [string, Mode, Mode, Mode][] = [
  ['ISLT', 'var', '', 'var'], ['ISGE', 'var', '', 'var'], ['ISLE', 'var', '', 'var'], ['ISGT', 'var', '', 'var'],
  ['ISEQV', 'var', '', 'var'], ['ISNEV', 'var', '', 'var'], ['ISEQS', 'var', '', 'str'], ['ISNES', 'var', '', 'str'],
  ['ISEQN', 'var', '', 'num'], ['ISNEN', 'var', '', 'num'], ['ISEQP', 'var', '', 'pri'], ['ISNEP', 'var', '', 'pri'],
  ['ISTC', 'dst', '', 'var'], ['ISFC', 'dst', '', 'var'], ['IST', '', '', 'var'], ['ISF', '', '', 'var'],
  ['ISTYPE', 'var', '', 'lit'], ['ISNUM', 'var', '', 'lit'],
  ['MOV', 'dst', '', 'var'], ['NOT', 'dst', '', 'var'], ['UNM', 'dst', '', 'var'], ['LEN', 'dst', '', 'var'],
  ['ADDVN', 'dst', 'var', 'num'], ['SUBVN', 'dst', 'var', 'num'], ['MULVN', 'dst', 'var', 'num'], ['DIVVN', 'dst', 'var', 'num'], ['MODVN', 'dst', 'var', 'num'],
  ['ADDNV', 'dst', 'var', 'num'], ['SUBNV', 'dst', 'var', 'num'], ['MULNV', 'dst', 'var', 'num'], ['DIVNV', 'dst', 'var', 'num'], ['MODNV', 'dst', 'var', 'num'],
  ['ADDVV', 'dst', 'var', 'var'], ['SUBVV', 'dst', 'var', 'var'], ['MULVV', 'dst', 'var', 'var'], ['DIVVV', 'dst', 'var', 'var'], ['MODVV', 'dst', 'var', 'var'],
  ['POW', 'dst', 'var', 'var'], ['CAT', 'dst', 'rbase', 'rbase'],
  ['KSTR', 'dst', '', 'str'], ['KCDATA', 'dst', '', 'cdata'], ['KSHORT', 'dst', '', 'lits'], ['KNUM', 'dst', '', 'num'], ['KPRI', 'dst', '', 'pri'], ['KNIL', 'base', '', 'base'],
  ['UGET', 'dst', '', 'uv'], ['USETV', 'uv', '', 'var'], ['USETS', 'uv', '', 'str'], ['USETN', 'uv', '', 'num'], ['USETP', 'uv', '', 'pri'], ['UCLO', 'rbase', '', 'jump'], ['FNEW', 'dst', '', 'func'],
  ['TNEW', 'dst', '', 'lit'], ['TDUP', 'dst', '', 'tab'], ['GGET', 'dst', '', 'str'], ['GSET', 'var', '', 'str'],
  ['TGETV', 'dst', 'var', 'var'], ['TGETS', 'dst', 'var', 'str'], ['TGETB', 'dst', 'var', 'lit'], ['TGETR', 'dst', 'var', 'var'],
  ['TSETV', 'var', 'var', 'var'], ['TSETS', 'var', 'var', 'str'], ['TSETB', 'var', 'var', 'lit'], ['TSETM', 'base', '', 'num'], ['TSETR', 'var', 'var', 'var'],
  ['CALLM', 'base', 'lit', 'lit'], ['CALL', 'base', 'lit', 'lit'], ['CALLMT', 'base', '', 'lit'], ['CALLT', 'base', '', 'lit'],
  ['ITERC', 'base', 'lit', 'lit'], ['ITERN', 'base', 'lit', 'lit'], ['VARG', 'base', 'lit', 'lit'], ['ISNEXT', 'base', '', 'jump'],
  ['RETM', 'base', '', 'lit'], ['RET', 'rbase', '', 'lit'], ['RET0', 'rbase', '', 'lit'], ['RET1', 'rbase', '', 'lit'],
  ['FORI', 'base', '', 'jump'], ['JFORI', 'base', '', 'jump'], ['FORL', 'base', '', 'jump'], ['IFORL', 'base', '', 'jump'], ['JFORL', 'base', '', 'lit'],
  ['ITERL', 'base', '', 'jump'], ['IITERL', 'base', '', 'jump'], ['JITERL', 'base', '', 'lit'],
  ['LOOP', 'rbase', '', 'jump'], ['ILOOP', 'rbase', '', 'jump'], ['JLOOP', 'rbase', '', 'lit'], ['JMP', 'rbase', '', 'jump'],
  ['FUNCF', 'rbase', '', ''], ['IFUNCF', 'rbase', '', ''], ['JFUNCF', 'rbase', '', 'lit'], ['FUNCV', 'rbase', '', ''],
  ['IFUNCV', 'rbase', '', ''], ['JFUNCV', 'rbase', '', 'lit'], ['FUNCC', 'rbase', '', ''], ['FUNCCW', 'rbase', '', ''],
];

/** LuaJIT 2.0 lacks ISTYPE, ISNUM, TGETR and TSETR. */
const OPS_20 = OPS_21.filter(([name]) => !['ISTYPE', 'ISNUM', 'TGETR', 'TSETR'].includes(name));

export function luajitOpcodes(formatVersion: number): readonly [string, Mode, Mode, Mode][] {
  return formatVersion === 1 ? OPS_20 : OPS_21;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

function kgcAt(p: LjProto, d: number): LjConstant | undefined {
  return p.kgc[p.kgc.length - 1 - d];
}

function kgcText(k: LjConstant | undefined, protoLabel: (i: number) => string): string {
  if (!k) return '?';
  switch (k.type) {
    case 'string':
      return quoteLua(k.value);
    case 'child':
      return protoLabel(k.proto);
    case 'cdata':
      return k.value;
    case 'table': {
      const items = [...k.array.slice(1), ...k.hash.map(([a, b]) => `[${a}]=${b}`)];
      const text = items.slice(0, 6).join(', ');
      return `{${text}${items.length > 6 ? ', …' : ''}}`;
    }
  }
}

function numText(n: LjNumber | undefined): string {
  if (!n) return '?';
  return n.type === 'int' ? String(n.value) : formatLuaNumber(n.value);
}

export function formatLjInstruction(chunk: LuajitChunk, p: LjProto, pc: number, protoLabel: (i: number) => string): string {
  const ins = p.code[pc - 1] ?? 0;
  const op = ins & 0xff;
  const a = (ins >>> 8) & 0xff;
  const c = (ins >>> 16) & 0xff;
  const b = (ins >>> 24) & 0xff;
  const d = (ins >>> 16) & 0xffff;
  const def = luajitOpcodes(chunk.header.formatVersion)[op];
  if (!def) return `??? 0x${ins.toString(16).padStart(8, '0')}`;
  const [name, ma, mb, mcd] = def;
  const args: string[] = [];
  const notes: string[] = [];
  const operand = (mode: Mode, v: number): void => {
    switch (mode) {
      case '':
        return;
      case 'jump':
        args.push(`=> ${String(pc + 1 + v - 0x8000).padStart(4, '0')}`);
        return;
      case 'lits':
        args.push(String((v << 16) >> 16));
        return;
      case 'str':
      case 'tab':
      case 'func':
      case 'cdata':
        args.push(String(v));
        notes.push(kgcText(kgcAt(p, v), protoLabel));
        return;
      case 'num':
        args.push(String(v));
        notes.push(numText(p.knum[v]));
        return;
      case 'pri':
        args.push(String(v));
        notes.push(v === 0 ? 'nil' : v === 1 ? 'false' : v === 2 ? 'true' : `pri ${v}`);
        return;
      case 'uv':
        args.push(String(v));
        if (p.upvalueNames[v] !== undefined) notes.push(`upvalue ${p.upvalueNames[v]}`);
        return;
      default:
        args.push(String(v));
    }
  };
  operand(ma, a);
  if (mb === '') operand(mcd, d);
  else {
    operand(mb, b);
    operand(mcd, c);
  }
  const text = `${name.padEnd(7)} ${args.map((x) => x.padStart(4)).join(' ')}`;
  return notes.length > 0 ? `${text.padEnd(28)} ; ${notes.join(' ')}` : text;
}

export function luajitListing(chunk: LuajitChunk, opts: { fileName?: string; maxInstructions?: number } = {}): string {
  const h = chunk.header;
  const max = opts.maxInstructions ?? 2_000_000;
  const main = chunk.protos.length - 1;
  const protoLabel = (i: number): string => (i === main ? 'main chunk' : `function #${i}`);
  const out: string[] = [];
  out.push(`-- LuaJIT ${h.luajit} bytecode listing${opts.fileName ? ` of ${opts.fileName}` : ''}, made by Decompilator.`);
  const traits = [h.bigEndian ? 'big-endian' : 'little-endian', h.ffi ? 'uses the FFI' : '', h.fr2 ? 'two-slot frames (FR2/GC64)' : ''].filter(Boolean);
  out.push(`-- ${traits.join('; ')}; ${chunk.protos.length} function${chunk.protos.length === 1 ? '' : 's'}${h.chunkName ? `; chunk ${h.chunkName}` : ''}.`);
  out.push(
    h.stripped
      ? '-- Stripped (no debug information): line numbers, local and upvalue names are gone. A decompiler has to invent the names.'
      : '-- With debug information: line numbers and local names are kept.',
  );
  if (chunk.trailing > 0) out.push(`-- ${chunk.trailing} byte(s) follow the end marker.`);
  out.push('');
  let emitted = 0;
  // Main chunk first, then the others in file order.
  const order = [main, ...chunk.protos.map((_, i) => i).filter((i) => i !== main)];
  for (const i of order) {
    const p = chunk.protos[i];
    if (!p) continue;
    const where = h.chunkName ? `${h.chunkName.replace(/^[@=]/, '')}:${p.firstLine}${p.numLines ? `-${p.firstLine + p.numLines}` : ''}` : '';
    out.push(`-- ${protoLabel(i)}${where ? ` <${where}>` : ''}: ${p.code.length} instructions, ${p.numParams}${p.flags & PROTO_VARARG ? '+' : ''} params, ${p.frameSize} slots, ${p.upvalues.length} upvalues, ${p.kgc.length} GC constants, ${p.knum.length} numbers`);
    for (let pc = 1; pc <= p.code.length; pc++) {
      if (emitted++ >= max) {
        out.push(`… listing stopped after ${max} instructions`);
        break;
      }
      const line = p.lines[pc - 1];
      out.push(`${String(pc).padStart(4, '0')}  [${line === undefined ? '-' : String(line).padStart(3)}]  ${formatLjInstruction(chunk, p, pc, protoLabel)}`);
    }
    if (p.locals.length > 0) {
      out.push('-- locals:');
      for (const l of p.locals) out.push(`--   ${l.name}  ${String(l.startPc).padStart(4, '0')}-${String(l.endPc).padStart(4, '0')}`);
    }
    if (p.upvalues.length > 0) {
      out.push(
        `-- upvalues: ${p.upvalues
          .map((u, j) => `${p.upvalueNames[j] ?? `#${j}`} (${u & 0x8000 ? 'local' : 'upvalue'} ${u & 0x3fff}${u & 0x4000 ? ', immutable' : ''})`)
          .join(', ')}`,
      );
    }
    out.push('');
  }
  return out.join('\n');
}

export function describeLuajit(b: Uint8Array): { header: LuajitHeader; chunk?: LuajitChunk | undefined; error?: string | undefined } | undefined {
  const header = parseLuajitHeader(b);
  if (!header) return undefined;
  if (header.problems.length > 0) return { header };
  try {
    return { header, chunk: parseLuajitChunk(b) };
  } catch (err) {
    return { header, error: err instanceof Error ? err.message : String(err) };
  }
}
