import { literalText, readLiterals, type HbcFile, type HbcFunction, type Literal } from './hbc.js';

/**
 * Hermes instructions: decoding with the version's opcode table, and a readable listing
 * with function names, strings, literals, jump labels and switch tables in place.
 */

export interface OpInfo {
  name: string;
  /** One letter per operand: r R b h w a A i d. */
  types: string;
  /** Operand index (0-based) -> 's' string, 'f' function, 'g' BigInt. */
  notes: Map<number, string>;
}

export interface Instruction {
  /** Offset from the start of the function. */
  offset: number;
  opcode: number;
  op: OpInfo;
  operands: number[];
  size: number;
}

const SIZES: Readonly<Record<string, number>> = { r: 1, R: 4, b: 1, h: 2, w: 4, a: 1, A: 4, i: 4, d: 8 };

/** Function-id operands of versions whose instruction list did not mark them yet. */
const FUNCTION_OPERANDS: readonly [RegExp, number][] = [
  [/^Create(?:Async|Generator)?Closure(?:LongIndex)?$/, 2],
  [/^CreateGenerator(?:LongIndex)?$/, 2],
  [/^CallDirect(?:LongIndex)?$/, 2],
];

export function opTable(file: HbcFile): OpInfo[] {
  return file.opcodes.map((spec) => {
    const [name = '?', types = '', notes = ''] = spec.split(':');
    const map = new Map<number, string>();
    for (const n of notes.split(',').filter(Boolean)) map.set(Number(n.slice(1)) - 1, n[0] ?? '');
    for (const [re, idx] of FUNCTION_OPERANDS) if (re.test(name) && !map.has(idx)) map.set(idx, 'f');
    return { name, types, notes: map };
  });
}

/** Decode a function's instructions. Stops at an unknown opcode or the end of the code. */
export function decodeFunction(file: HbcFile, fn: HbcFunction, ops: readonly OpInfo[]): { insts: Instruction[]; error?: string } {
  const b = file.bytes;
  const insts: Instruction[] = [];
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = 0;
  while (p < fn.size) {
    const at = fn.offset + p;
    const opcode = b[at] ?? 0;
    const op = ops[opcode];
    if (!op) return { insts, error: `unknown opcode 0x${opcode.toString(16)} at offset ${p}` };
    let q = at + 1;
    const operands: number[] = [];
    for (const t of op.types) {
      const n = SIZES[t] ?? 0;
      if (q + n > b.length) return { insts, error: `instruction ${op.name} at offset ${p} runs past the end of the file` };
      switch (t) {
        case 'r':
        case 'b':
          operands.push(b[q] ?? 0);
          break;
        case 'a':
          operands.push(view.getInt8(q));
          break;
        case 'h':
          operands.push(view.getUint16(q, true));
          break;
        case 'R':
        case 'w':
          operands.push(view.getUint32(q, true));
          break;
        case 'A':
        case 'i':
          operands.push(view.getInt32(q, true));
          break;
        case 'd':
          operands.push(view.getFloat64(q, true));
          break;
      }
      q += n;
    }
    insts.push({ offset: p, opcode, op, operands, size: q - at });
    p = q - fn.offset;
  }
  return { insts };
}

export function functionName(file: HbcFile, fn: HbcFunction): string {
  const n = file.strings[fn.nameId] ?? '';
  return n === '' ? 'anonymous' : n;
}

export function functionLabel(file: HbcFile, index: number): string {
  const fn = file.functions[index];
  return fn ? `${functionName(file, fn)}#${index}` : `function#${index}`;
}

/** Targets of a switch instruction (UIntSwitchImm / SwitchImm), or of a StringSwitchImm. */
export function switchTargets(file: HbcFile, fn: HbcFunction, inst: Instruction): { key: string; target: number }[] {
  const b = file.bytes;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: { key: string; target: number }[] = [];
  const abs = fn.offset + inst.offset;
  if (inst.op.name === 'SwitchImm' || inst.op.name === 'UIntSwitchImm') {
    const [, tableOff = 0, , min = 0, max = 0] = inst.operands;
    if (max < min || max - min > 100_000) return out;
    const start = (abs + tableOff + 3) & ~3;
    for (let i = 0; i <= max - min; i++) {
      const at = start + i * 4;
      if (at + 4 > b.length) break;
      out.push({ key: String(min + i), target: inst.offset + view.getInt32(at, true) });
    }
  } else if (inst.op.name === 'StringSwitchImm') {
    const [, , tableOff = 0, , count = 0] = inst.operands;
    if (count > 100_000) return out;
    const start = (abs + tableOff + 3) & ~3;
    for (let i = 0; i < count; i++) {
      const at = start + i * 8;
      if (at + 8 > b.length) break;
      out.push({ key: JSON.stringify(file.strings[view.getUint32(at, true)] ?? ''), target: inst.offset + view.getInt32(at + 4, true) });
    }
  }
  return out;
}

/** The functions each function creates (closures, generators, direct calls). */
export function createdFunctions(inst: Instruction): number[] {
  const out: number[] = [];
  for (const [idx, kind] of inst.op.notes) if (kind === 'f' && /^Create/.test(inst.op.name)) out.push(inst.operands[idx] ?? -1);
  return out.filter((n) => n >= 0);
}

const MAX_TEXT = 200;

function clip(s: string): string {
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s;
}

function keyText(l: Literal, strings: readonly string[]): string {
  if (l.t === 'string') {
    const s = strings[l.id] ?? '';
    return /^[A-Za-z_$][\w$]*$/.test(s) ? s : JSON.stringify(s);
  }
  return literalText(l, strings);
}

/** The literal values an array or object instruction is built from, as a comment. */
export function literalComment(file: HbcFile, inst: Instruction): string | undefined {
  const name = inst.op.name;
  const o = inst.operands;
  const v = file.version;
  const s = file.strings;
  if (/^NewArrayWithBuffer(Long)?$/.test(name)) {
    const items = readLiterals(v >= 98 ? file.literalValueBuffer : file.arrayBuffer, o[3] ?? 0, o[2] ?? 0, v);
    return items ? clip(`[${items.map((l) => literalText(l, s)).join(', ')}]`) : undefined;
  }
  let keys: Literal[] | undefined;
  let vals: Literal[] | undefined;
  if (v <= 96 && /^NewObjectWithBuffer(Long)?$/.test(name)) {
    keys = readLiterals(file.objKeyBuffer, o[3] ?? 0, o[2] ?? 0, v, true);
    vals = readLiterals(file.objValueBuffer, o[4] ?? 0, o[2] ?? 0, v);
  } else if (v >= 98 && /^(NewObjectWithBuffer(Long)?|NewObjectWithBufferAndParent|NewTypedObjectWithBuffer)$/.test(name)) {
    const withParent = name !== 'NewObjectWithBuffer' && name !== 'NewObjectWithBufferLong';
    const shape = file.shapeTable[o[withParent ? 2 : 1] ?? -1];
    if (!shape) return undefined;
    keys = readLiterals(file.objKeyBuffer, shape.keyBufferOffset, shape.numProps, v, true);
    vals = readLiterals(file.literalValueBuffer, o[withParent ? 3 : 2] ?? 0, shape.numProps, v);
  } else return undefined;
  if (!keys || !vals) return undefined;
  const values = vals;
  return clip(`{${keys.map((k, i) => { const val = values[i]; return `${keyText(k, s)}: ${val ? literalText(val, s) : '?'}`; }).join(', ')}}`);
}

function hex(n: number, w = 4): string {
  return n.toString(16).padStart(w, '0');
}

/** A function as text: header line, then one line per instruction. */
export function formatFunction(file: HbcFile, fn: HbcFunction, ops: readonly OpInfo[], extra: { module?: number | undefined } = {}): string[] {
  const { insts, error } = decodeFunction(file, fn, ops);
  const labels = new Map<number, string>();
  const addLabel = (t: number): void => {
    if (!labels.has(t)) labels.set(t, '');
  };
  const switches = new Map<number, { key: string; target: number }[]>();
  for (const inst of insts) {
    [...inst.op.types].forEach((t, i) => {
      if (t === 'a' || t === 'A') addLabel(inst.offset + (inst.operands[i] ?? 0));
    });
    if (/SwitchImm$/.test(inst.op.name)) {
      const targets = switchTargets(file, fn, inst);
      switches.set(inst.offset, targets);
      targets.forEach((t) => addLabel(t.target));
    }
  }
  for (const e of fn.exceptions) {
    addLabel(e.start);
    addLabel(e.end);
    addLabel(e.target);
  }
  [...labels.keys()].sort((a, b) => a - b).forEach((t, i) => labels.set(t, `L${i + 1}`));
  const label = (t: number): string => labels.get(t) ?? `@${t}`;

  const traits = [
    `${fn.paramCount} param${fn.paramCount === 1 ? '' : 's'}`,
    `frame ${fn.frameSize}`,
    fn.environmentSize ? `env ${fn.environmentSize}` : '',
    fn.strict ? 'strict' : '',
    fn.kind === 1 ? 'generator' : fn.kind === 2 ? 'async' : '',
    `${fn.size} bytes at 0x${fn.offset.toString(16)}`,
    extra.module !== undefined ? `module ${extra.module}` : '',
  ].filter(Boolean);
  const lines: string[] = [`Function ${functionLabel(file, fn.index)} (${traits.join(', ')})`];
  for (const e of fn.exceptions) lines.push(`  ; try ${label(e.start)} to ${label(e.end)}, catch at ${label(e.target)}`);
  for (const inst of insts) {
    const l = labels.get(inst.offset);
    if (l) lines.push(`${l}:`);
    const parts = inst.operands.map((v, i) => operandText(file, inst, i, v, label));
    let line = `    ${hex(inst.offset)}  ${inst.op.name.padEnd(28)} ${parts.join(', ')}`.trimEnd();
    const lit = literalComment(file, inst);
    if (lit) line += `   ; ${lit}`;
    lines.push(line);
    const sw = switches.get(inst.offset);
    if (sw) for (const c of sw) lines.push(`                case ${c.key}: ${label(c.target)}`);
  }
  if (error) lines.push(`    ; stopped: ${error}`);
  lines.push('');
  return lines;
}

function operandText(file: HbcFile, inst: Instruction, i: number, v: number, label: (t: number) => string): string {
  const t = inst.op.types[i] ?? '';
  if (t === 'r' || t === 'R') return `r${v}`;
  if (t === 'a' || t === 'A') return label(inst.offset + v);
  const note = inst.op.notes.get(i);
  if (note === 's') return clip(JSON.stringify(file.strings[v] ?? `<string ${v}>`));
  if (note === 'f') return functionLabel(file, v);
  if (note === 'g') return `${(file.bigInts[v] ?? 0n).toString()}n`;
  if (t === 'd') return Object.is(v, -0) ? '-0' : String(v);
  return String(v);
}
