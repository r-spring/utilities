import { ByteReader, decodeText } from './reader.js';
import { toHex } from './keccak.js';
import { knownSelectors, knownTopics } from './evmSignatures.js';

/**
 * Ethereum Virtual Machine bytecode: raw bytes or hex text, creation code (constructor
 * plus runtime) or runtime code, the compiler's CBOR metadata trailer, a disassembly
 * and the function-selector table of the dispatcher. Written from the Ethereum
 * Yellow Paper and EIPs up to Osaka (PUSH0, TLOAD/TSTORE, MCOPY, BLOBHASH,
 * BLOBBASEFEE, CLZ) and the Solidity and Vyper metadata formats.
 */

// ---------------------------------------------------------------------------
// Input: binary or hex text
// ---------------------------------------------------------------------------

export interface EvmInput {
  code: Uint8Array;
  encoding: 'hex' | 'binary';
}

const HEX_TEXT = /^[0-9a-fA-F]+$/;

/**
 * Hex text ("6080…", "0x6080…", with or without line breaks and spaces) as bytes.
 * Undefined when the text is anything else.
 */
export function parseHexText(bytes: Uint8Array): Uint8Array | undefined {
  let text = decodeText(bytes).trim();
  if (text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1).trim();
  if (text.startsWith('0x') || text.startsWith('0X')) text = text.slice(2);
  text = text.replace(/\s+/g, '');
  if (text.length < 2 || text.length % 2 !== 0) return undefined;
  if (!HEX_TEXT.test(text)) return undefined;
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The code in a file: hex text when it is hex text, else the raw bytes. */
export function readEvmInput(bytes: Uint8Array): EvmInput {
  const hex = looksLikeText(bytes) ? parseHexText(bytes) : undefined;
  return hex ? { code: hex, encoding: 'hex' } : { code: bytes, encoding: 'binary' };
}

function looksLikeText(b: Uint8Array): boolean {
  const n = Math.min(b.length, 4096);
  for (let i = 0; i < n; i++) {
    const c = b[i] ?? 0;
    if (c < 0x09 || (c > 0x0d && c < 0x20) || c > 0x7e) return false;
  }
  return n > 0;
}

// ---------------------------------------------------------------------------
// Opcodes
// ---------------------------------------------------------------------------

export interface EvmOp {
  name: string;
  /** Stack items taken and pushed. */
  pops: number;
  pushes: number;
}

const OPS: (EvmOp | undefined)[] = new Array<EvmOp | undefined>(256);

function def(code: number, name: string, pops: number, pushes: number): void {
  OPS[code] = { name, pops, pushes };
}

const BASE_OPS: readonly (readonly [number, string, number, number])[] = [
  [0x00, 'STOP', 0, 0], [0x01, 'ADD', 2, 1], [0x02, 'MUL', 2, 1], [0x03, 'SUB', 2, 1], [0x04, 'DIV', 2, 1],
  [0x05, 'SDIV', 2, 1], [0x06, 'MOD', 2, 1], [0x07, 'SMOD', 2, 1], [0x08, 'ADDMOD', 3, 1], [0x09, 'MULMOD', 3, 1],
  [0x0a, 'EXP', 2, 1], [0x0b, 'SIGNEXTEND', 2, 1],
  [0x10, 'LT', 2, 1], [0x11, 'GT', 2, 1], [0x12, 'SLT', 2, 1], [0x13, 'SGT', 2, 1], [0x14, 'EQ', 2, 1],
  [0x15, 'ISZERO', 1, 1], [0x16, 'AND', 2, 1], [0x17, 'OR', 2, 1], [0x18, 'XOR', 2, 1], [0x19, 'NOT', 1, 1],
  [0x1a, 'BYTE', 2, 1], [0x1b, 'SHL', 2, 1], [0x1c, 'SHR', 2, 1], [0x1d, 'SAR', 2, 1], [0x1e, 'CLZ', 1, 1],
  [0x20, 'KECCAK256', 2, 1],
  [0x30, 'ADDRESS', 0, 1], [0x31, 'BALANCE', 1, 1], [0x32, 'ORIGIN', 0, 1], [0x33, 'CALLER', 0, 1],
  [0x34, 'CALLVALUE', 0, 1], [0x35, 'CALLDATALOAD', 1, 1], [0x36, 'CALLDATASIZE', 0, 1], [0x37, 'CALLDATACOPY', 3, 0],
  [0x38, 'CODESIZE', 0, 1], [0x39, 'CODECOPY', 3, 0], [0x3a, 'GASPRICE', 0, 1], [0x3b, 'EXTCODESIZE', 1, 1],
  [0x3c, 'EXTCODECOPY', 4, 0], [0x3d, 'RETURNDATASIZE', 0, 1], [0x3e, 'RETURNDATACOPY', 3, 0], [0x3f, 'EXTCODEHASH', 1, 1],
  [0x40, 'BLOCKHASH', 1, 1], [0x41, 'COINBASE', 0, 1], [0x42, 'TIMESTAMP', 0, 1], [0x43, 'NUMBER', 0, 1],
  [0x44, 'PREVRANDAO', 0, 1], [0x45, 'GASLIMIT', 0, 1], [0x46, 'CHAINID', 0, 1], [0x47, 'SELFBALANCE', 0, 1],
  [0x48, 'BASEFEE', 0, 1], [0x49, 'BLOBHASH', 1, 1], [0x4a, 'BLOBBASEFEE', 0, 1],
  [0x50, 'POP', 1, 0], [0x51, 'MLOAD', 1, 1], [0x52, 'MSTORE', 2, 0], [0x53, 'MSTORE8', 2, 0], [0x54, 'SLOAD', 1, 1],
  [0x55, 'SSTORE', 2, 0], [0x56, 'JUMP', 1, 0], [0x57, 'JUMPI', 2, 0], [0x58, 'PC', 0, 1], [0x59, 'MSIZE', 0, 1],
  [0x5a, 'GAS', 0, 1], [0x5b, 'JUMPDEST', 0, 0], [0x5c, 'TLOAD', 1, 1], [0x5d, 'TSTORE', 2, 0], [0x5e, 'MCOPY', 3, 0],
  [0x5f, 'PUSH0', 0, 1],
  [0xf0, 'CREATE', 3, 1], [0xf1, 'CALL', 7, 1], [0xf2, 'CALLCODE', 7, 1], [0xf3, 'RETURN', 2, 0],
  [0xf4, 'DELEGATECALL', 6, 1], [0xf5, 'CREATE2', 4, 1], [0xfa, 'STATICCALL', 6, 1], [0xfd, 'REVERT', 2, 0],
  [0xfe, 'INVALID', 0, 0], [0xff, 'SELFDESTRUCT', 1, 0],
];
for (const [code, name, pops, pushes] of BASE_OPS) def(code, name, pops, pushes);
for (let n = 1; n <= 32; n++) def(0x5f + n, `PUSH${n}`, 0, 1);
for (let n = 1; n <= 16; n++) def(0x7f + n, `DUP${n}`, n, n + 1);
for (let n = 1; n <= 16; n++) def(0x8f + n, `SWAP${n}`, n + 1, n + 1);
for (let n = 0; n <= 4; n++) def(0xa0 + n, `LOG${n}`, n + 2, 0);

export function evmOp(code: number): EvmOp | undefined {
  return OPS[code];
}

// ---------------------------------------------------------------------------
// Disassembly
// ---------------------------------------------------------------------------

export interface EvmInstruction {
  pc: number;
  op: number;
  /** The opcode name, or undefined for a byte that is no opcode. */
  name: string | undefined;
  /** PUSH data. */
  push?: Uint8Array | undefined;
  /** PUSH data cut off by the end of the code. */
  truncated?: boolean | undefined;
}

export function disassemble(code: Uint8Array, start = 0, end = code.length): EvmInstruction[] {
  const out: EvmInstruction[] = [];
  let pc = start;
  while (pc < end) {
    const op = code[pc] ?? 0;
    const name = OPS[op]?.name;
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      const data = code.subarray(pc + 1, Math.min(end, pc + 1 + n));
      out.push({ pc: pc - start, op, name, push: data, truncated: data.length < n });
      pc += 1 + n;
    } else {
      out.push({ pc: pc - start, op, name });
      pc += 1;
    }
  }
  return out;
}

function pushValue(ins: EvmInstruction): bigint | undefined {
  if (ins.op === 0x5f) return 0n;
  if (!ins.push || ins.truncated) return undefined;
  let v = 0n;
  for (const b of ins.push) v = (v << 8n) | BigInt(b);
  return v;
}

// ---------------------------------------------------------------------------
// CBOR metadata trailer
// ---------------------------------------------------------------------------

type Cbor = number | bigint | string | Uint8Array | boolean | null | Cbor[] | Map<string, Cbor>;

class CborReader extends ByteReader {
  item(depth = 0): Cbor {
    if (depth > 8) this.fail('CBOR nested too deep');
    const ib = this.u8();
    const major = ib >> 5;
    const ai = ib & 0x1f;
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22 || ai === 23) return null;
      if (ai === 26) return this.float(4);
      if (ai === 27) return this.float(8);
      return this.fail(`unsupported CBOR simple value ${ai}`);
    }
    const len = this.argument(ai);
    switch (major) {
      case 0:
        return len;
      case 1:
        return typeof len === 'bigint' ? -1n - len : -1 - len;
      case 2:
        return this.take(this.small(len), 'CBOR bytes');
      case 3:
        return decodeText(this.take(this.small(len), 'CBOR text'));
      case 4: {
        const n = this.small(len);
        if (n > 64) this.fail('CBOR array too long');
        const arr: Cbor[] = [];
        for (let i = 0; i < n; i++) arr.push(this.item(depth + 1));
        return arr;
      }
      case 5: {
        const n = this.small(len);
        if (n > 64) this.fail('CBOR map too long');
        const map = new Map<string, Cbor>();
        for (let i = 0; i < n; i++) {
          const k = this.item(depth + 1);
          map.set(typeof k === 'string' ? k : String(k), this.item(depth + 1));
        }
        return map;
      }
      default:
        // 6: a tag; the tagged item follows.
        return this.item(depth + 1);
    }
  }

  private argument(ai: number): number | bigint {
    if (ai < 24) return ai;
    if (ai === 24) return this.u8();
    if (ai === 25) return this.u16();
    if (ai === 26) return this.u32();
    if (ai === 27) {
      const v = this.intBig(8);
      return v >= 0n && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : BigInt.asUintN(64, v);
    }
    return this.fail('indefinite-length CBOR is not used in metadata');
  }

  private small(len: number | bigint): number {
    if (typeof len !== 'number' || len > this.remaining) this.fail('CBOR item longer than the data');
    return len as number;
  }
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) {
    s = BASE58[Number(n % 58n)] + s;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    s = `1${s}`;
  }
  return s;
}

export interface EvmMetadata {
  /** Offset of the CBOR data in the code it was split from. */
  offset: number;
  /** CBOR bytes plus the 2-byte length. */
  length: number;
  compiler?: string | undefined;
  /** Decoded fields, for the listing: ["ipfs", "Qm…"], ["solc", "0.8.30"]. */
  fields: [string, string][];
}

const KNOWN_KEYS = ['ipfs', 'bzzr0', 'bzzr1', 'solc', 'vyper', 'experimental'];

function display(v: Cbor): string {
  if (v instanceof Uint8Array) return `0x${toHex(v)}`;
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${k}: ${display(x)}`).join(', ')}}`;
  if (Array.isArray(v)) return `[${v.map(display).join(', ')}]`;
  return String(v);
}

function interpretMap(map: Map<string, Cbor>, meta: EvmMetadata): boolean {
  let known = false;
  for (const [k, v] of map) {
    if (KNOWN_KEYS.includes(k)) known = true;
    if (k === 'ipfs' && v instanceof Uint8Array && v.length === 34 && v[0] === 0x12 && v[1] === 0x20) meta.fields.push(['ipfs', base58(v)]);
    else if (k === 'solc' && v instanceof Uint8Array && v.length === 3) {
      meta.compiler = `solc ${v[0]}.${v[1]}.${v[2]}`;
      meta.fields.push(['solc', `${v[0]}.${v[1]}.${v[2]}`]);
    } else if (k === 'solc' && typeof v === 'string') {
      meta.compiler = `solc ${v}`;
      meta.fields.push(['solc', v]);
    } else if (k === 'vyper' && Array.isArray(v)) {
      meta.compiler = `vyper ${v.map(String).join('.')}`;
      meta.fields.push(['vyper', v.map(String).join('.')]);
    } else meta.fields.push([k, display(v)]);
  }
  return known;
}

/**
 * The compiler's metadata at the end of the code: CBOR, then its length as two
 * big-endian bytes (Solidity since 0.4.7, Vyper since 0.3.4). Undefined when the end
 * of the code is not such a trailer.
 */
export function findMetadata(code: Uint8Array): EvmMetadata | undefined {
  if (code.length < 4) return undefined;
  const len = ((code[code.length - 2] ?? 0) << 8) | (code[code.length - 1] ?? 0);
  const start = code.length - 2 - len;
  if (len < 2 || start < 0) return undefined;
  const first = code[start] ?? 0;
  // A map (Solidity, early Vyper) or an array (Vyper 0.4).
  if (!((first >= 0xa1 && first <= 0xb7) || (first >= 0x81 && first <= 0x97))) return undefined;
  const r = new CborReader(code.subarray(start, code.length - 2), 0, false);
  let value: Cbor;
  try {
    value = r.item();
  } catch {
    return undefined;
  }
  if (!r.atEnd) return undefined;
  const meta: EvmMetadata = { offset: start, length: len + 2, fields: [] };
  if (value instanceof Map) return interpretMap(value, meta) ? meta : undefined;
  if (Array.isArray(value)) {
    // Vyper 0.4: [runtime size, [data section sizes], immutables size, {"vyper": [x, y, z]}].
    const map = value.find((v): v is Map<string, Cbor> => v instanceof Map);
    if (!map || !interpretMap(map, meta)) return undefined;
    if (typeof value[0] === 'number') meta.fields.push(['runtime size', String(value[0])]);
    if (typeof value[2] === 'number') meta.fields.push(['immutables size', String(value[2])]);
    return meta;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Creation code: where the runtime code is
// ---------------------------------------------------------------------------

export interface RuntimeSplit {
  /** Offset of the runtime code in the creation code (= size of the constructor). */
  offset: number;
  size: number;
  /** How it was found: the constructor's CODECOPY and RETURN, or the usual byte pattern. */
  method: 'codecopy' | 'pattern';
}

const TERMINATORS = new Set([0x00, 0x56, 0xf3, 0xfd, 0xfe, 0xff]);

/**
 * A constructor ends by copying the runtime code out of its own code into memory and
 * returning it: CODECOPY(dest, offset, size) … RETURN(dest, size'). Follow constant
 * pushes through each straight-line block to find those numbers.
 */
export function findRuntime(code: Uint8Array, instructions = disassemble(code)): RuntimeSplit | undefined {
  let stack: (bigint | undefined)[] = [];
  let copy: { dest: bigint; offset: bigint; size: bigint; pc: number } | undefined;
  const pop = (): bigint | undefined => stack.pop();
  for (const ins of instructions) {
    if (ins.op >= 0x5f && ins.op <= 0x7f) {
      stack.push(pushValue(ins));
    } else if (ins.op >= 0x80 && ins.op <= 0x8f) {
      const n = ins.op - 0x7f;
      stack.push(stack.length >= n ? stack[stack.length - n] : undefined);
    } else if (ins.op >= 0x90 && ins.op <= 0x9f) {
      const n = ins.op - 0x8f;
      // Items from before this block are unknown.
      while (stack.length <= n) stack.unshift(undefined);
      const top = stack.length - 1;
      const tmp = stack[top];
      stack[top] = stack[top - n];
      stack[top - n] = tmp;
    } else if (ins.op === 0x39) {
      const dest = pop();
      const offset = pop();
      const size = pop();
      if (dest !== undefined && offset !== undefined && size !== undefined && offset > BigInt(ins.pc) && size > 0n) {
        copy = { dest, offset, size, pc: ins.pc };
      }
    } else if (ins.op === 0xf3) {
      const offset = pop();
      const size = pop();
      if (copy && offset === copy.dest && (size === undefined || size >= copy.size) && copy.offset + copy.size <= BigInt(code.length)) {
        return { offset: Number(copy.offset), size: Number(copy.size), method: 'codecopy' };
      }
    } else {
      const op = OPS[ins.op];
      for (let i = 0; i < (op?.pops ?? 0); i++) pop();
      for (let i = 0; i < (op?.pushes ?? 0); i++) stack.push(undefined);
    }
    if (TERMINATORS.has(ins.op)) {
      stack = [];
      copy = undefined;
    }
  }
  // Fallback: Solidity's runtime starts with the free-memory-pointer setup, right after
  // the INVALID that ends the constructor.
  for (const sig of [[0xfe, 0x60, 0x80, 0x60, 0x40, 0x52], [0xfe, 0x60, 0x60, 0x60, 0x40, 0x52]]) {
    const at = indexOf(code, sig, 1);
    if (at > 0) return { offset: at + 1, size: code.length - at - 1, method: 'pattern' };
  }
  return undefined;
}

function indexOf(hay: Uint8Array, needle: number[], from: number): number {
  outer: for (let i = from; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// The dispatcher's function selectors
// ---------------------------------------------------------------------------

export interface EvmSelector {
  /** 8 hex digits, lower case. */
  selector: string;
  /** Where the function's code starts (the dispatcher's jump target), when known. */
  entry?: number | undefined;
  /** Known signatures with this selector. */
  signatures: string[];
}

/**
 * Selectors compared against the call data in the dispatcher: Solidity's
 * `PUSH4 sel EQ PUSH dest JUMPI` (in either operand order) and Vyper's
 * `PUSH4 sel XOR PUSH next JUMPI`.
 */
export function findSelectors(instructions: EvmInstruction[]): EvmSelector[] {
  const out: EvmSelector[] = [];
  const seen = new Set<string>();
  const known = knownSelectors();
  for (let i = 0; i < instructions.length; i++) {
    const ins = instructions[i];
    if (!ins || ins.op !== 0x63 || ins.truncated || !ins.push) continue;
    let j = i + 1;
    if (instructions[j] && (instructions[j]?.op ?? 0) >= 0x80 && (instructions[j]?.op ?? 0) <= 0x8f) j++;
    const cmp = instructions[j];
    if (!cmp || (cmp.op !== 0x14 && cmp.op !== 0x18)) continue;
    const target = instructions[j + 1];
    const jumpi = instructions[j + 2];
    if (!target || !jumpi || jumpi.op !== 0x57 || target.op < 0x60 || target.op > 0x7f) continue;
    const selector = toHex(ins.push);
    if (seen.has(selector)) continue;
    seen.add(selector);
    const dest = pushValue(target);
    // EQ jumps to the function; XOR jumps away when it does not match, so the function follows.
    const entry = cmp.op === 0x14 ? (dest === undefined ? undefined : Number(dest)) : (instructions[j + 3]?.pc ?? undefined);
    out.push({ selector, entry, signatures: known.get(selector) ?? [] });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The whole file
// ---------------------------------------------------------------------------

export interface EvmAnalysis {
  encoding: 'hex' | 'binary';
  code: Uint8Array;
  kind: 'creation' | 'runtime';
  /** Creation code only: the constructor, the runtime code and what follows it (constructor arguments). */
  constructorCode?: Uint8Array | undefined;
  runtimeOffset: number;
  runtime: Uint8Array;
  trailing?: Uint8Array | undefined;
  split?: RuntimeSplit | undefined;
  /** The runtime code's metadata trailer. */
  metadata?: EvmMetadata | undefined;
  /** The runtime code without its metadata. */
  runtimeBody: Uint8Array;
  selectors: EvmSelector[];
  /** Bytes in the runtime code that are no opcode (outside the metadata). */
  invalidOpcodes: number;
  /** EOF container (EIP-3540): not legacy bytecode. */
  eof: boolean;
}

export function analyzeEvm(input: EvmInput): EvmAnalysis {
  const { code, encoding } = input;
  const eof = code[0] === 0xef && code[1] === 0x00;
  const split = eof ? undefined : findRuntime(code);
  const runtimeOffset = split?.offset ?? 0;
  const runtime = split ? code.subarray(split.offset, split.offset + split.size) : code;
  const metadata = findMetadata(runtime);
  const runtimeBody = metadata ? runtime.subarray(0, metadata.offset) : runtime;
  const instructions = disassemble(runtimeBody);
  return {
    encoding,
    code,
    kind: split ? 'creation' : 'runtime',
    constructorCode: split ? code.subarray(0, split.offset) : undefined,
    runtimeOffset,
    runtime,
    trailing: split && split.offset + split.size < code.length ? code.subarray(split.offset + split.size) : undefined,
    split,
    metadata,
    runtimeBody,
    selectors: findSelectors(instructions),
    invalidOpcodes: instructions.filter((i) => i.name === undefined).length,
    eof,
  };
}

/** Does this look like EVM code at all? Used by detection for files without a telling start. */
export function plausibleEvm(a: EvmAnalysis): boolean {
  const ins = disassemble(a.runtimeBody);
  if (ins.length < 8) return false;
  const count = (test: (op: number) => boolean): number => ins.filter((i) => test(i.op)).length;
  const invalid = ins.filter((i) => i.name === undefined).length;
  // Zero-filled or sparse data disassembles as STOP after STOP; real code is mostly
  // pushes, with jumps between JUMPDESTs.
  const stops = count((op) => op === 0x00);
  const pushes = count((op) => op >= 0x5f && op <= 0x7f);
  const jumps = count((op) => op === 0x56 || op === 0x57 || op === 0x5b);
  return invalid / ins.length < 0.02 && stops / ins.length < 0.1 && pushes / ins.length >= 0.15 && jumps > 0;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

const hex4 = (n: number): string => n.toString(16).padStart(4, '0');

function comment(ins: EvmInstruction): string | undefined {
  if (ins.op === 0x63 && ins.push && !ins.truncated) {
    const sigs = knownSelectors().get(toHex(ins.push));
    if (sigs) return sigs.join(' or ');
  }
  if (ins.op === 0x7f && ins.push && !ins.truncated) {
    const ev = knownTopics().get(toHex(ins.push));
    if (ev) return `event ${ev}`;
  }
  if (ins.name === undefined) return 'not an opcode (data, or an opcode this listing does not know)';
  return undefined;
}

function listInstructions(out: string[], code: Uint8Array, base: number, budget: { left: number }): void {
  for (const ins of disassemble(code)) {
    if (budget.left-- <= 0) {
      out.push('… listing stopped here (too long)');
      return;
    }
    const name = ins.name ?? `0x${ins.op.toString(16).padStart(2, '0')}`;
    const arg = ins.push && ins.op !== 0x5f ? ` 0x${toHex(ins.push)}${ins.truncated ? ' (cut off by the end of the code)' : ''}` : '';
    const text = `${hex4(ins.pc + base)}  ${name}${arg}`;
    const note = comment(ins);
    if (ins.op === 0x5b) out.push('');
    out.push(note ? `${text.padEnd(30)} ; ${note}` : text);
  }
}

export function evmListing(a: EvmAnalysis, opts: { fileName?: string; maxInstructions?: number } = {}): string {
  const out: string[] = [];
  const budget = { left: opts.maxInstructions ?? 1_000_000 };
  out.push(`-- EVM bytecode listing${opts.fileName ? ` of ${opts.fileName}` : ''}, made by Decompilator.`);
  out.push(`-- ${a.code.length} bytes (${a.encoding === 'hex' ? 'read from hex text' : 'raw bytes'}).`);
  if (a.eof) out.push('-- This is an EOF container (starts with 0xEF00), not legacy bytecode: the listing below decodes it as legacy code and is not meaningful.');
  if (a.kind === 'creation' && a.split) {
    out.push(
      `-- Creation code: the constructor is bytes 0x0000-0x${hex4(a.split.offset - 1)}; the runtime code is ${a.split.size} bytes at 0x${hex4(a.split.offset)}` +
        (a.split.method === 'pattern' ? ' (found by its usual first bytes, not by following the constructor).' : ' (the constructor copies it out with CODECOPY and returns it).'),
    );
    if (a.trailing) out.push(`-- ${a.trailing.length} bytes follow the runtime code: usually the constructor arguments of a deployment.`);
  } else {
    out.push('-- Runtime code (no constructor found that returns a runtime part).');
  }
  if (a.metadata) {
    out.push(`-- Compiler metadata: ${a.metadata.fields.map(([k, v]) => `${k} ${v}`).join('; ')}.`);
  } else {
    out.push('-- No compiler metadata at the end of the runtime code.');
  }
  out.push('');
  out.push(`-- Functions in the dispatcher: ${a.selectors.length}`);
  if (a.selectors.length > 0) {
    out.push('--   selector    entry   known signature');
    for (const s of a.selectors) {
      out.push(`--   0x${s.selector}  ${s.entry === undefined ? '  ?   ' : `0x${hex4(s.entry)}`}  ${s.signatures.length ? s.signatures.join(' or ') : '(not in the bundled list)'}`);
    }
  }
  out.push('');
  if (a.constructorCode) {
    out.push('-- Constructor');
    listInstructions(out, a.constructorCode, 0, budget);
    out.push('');
    out.push(`-- Runtime code (offsets from its own start; 0x${hex4(a.runtimeOffset)} in the file)`);
  } else {
    out.push('-- Code');
  }
  listInstructions(out, a.runtimeBody, 0, budget);
  if (a.metadata) {
    out.push('');
    out.push(`-- Metadata at 0x${hex4(a.metadata.offset)}: ${a.metadata.length} bytes of CBOR, not code.`);
    for (const [k, v] of a.metadata.fields) out.push(`--   ${k}: ${v}`);
  }
  if (a.trailing) {
    out.push('');
    out.push(`-- After the runtime code (${a.trailing.length} bytes):`);
    const h = toHex(a.trailing);
    for (let i = 0; i < h.length && i < 64 * 64; i += 64) out.push(`--   ${h.slice(i, i + 64)}`);
  }
  out.push('');
  return out.join('\n');
}
