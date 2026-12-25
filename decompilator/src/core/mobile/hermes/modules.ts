import { readLiterals, type HbcFile } from './hbc.js';
import { createdFunctions, decodeFunction, type Instruction, type OpInfo } from './disasm.js';

/**
 * The module structure of a React Native bundle compiled to Hermes.
 *
 * Metro wraps every source file in a factory and registers it from the bundle's global
 * code: `__d(factory, moduleId, dependencyMap)`, then starts the entry module with
 * `__r(moduleId)`. In bytecode that is a closure, a number and an array literal passed to
 * a call of the global `__d`. Following the registers of the global function linearly
 * recovers every module's id, factory function and dependencies. Function nesting comes
 * from the closures each function creates.
 */

export interface BundleModule {
  id: number;
  /** The factory function. */
  functionIndex: number;
  deps: number[];
  /** Development bundles pass the file path as a fourth argument. */
  path?: string | undefined;
}

export interface BundleStructure {
  modules: BundleModule[];
  /** Modules started with __r, in order. */
  entries: number[];
  /** Function index -> the function that creates it. */
  parent: Map<number, number>;
  /** Function index -> module id (factories and everything nested in them). */
  moduleOf: Map<number, number>;
  /** How the modules were found. */
  source: 'metro' | 'commonjs' | 'none';
}

type Sym =
  | { k: 'global' }
  | { k: 'name'; name: string }
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'closure'; fn: number }
  | { k: 'array'; v: number[] }
  | { k: 'undef' };

/** Instructions whose first operand is not a register they write. */
const NO_WRITE = /^(Put|Store|Del|Jmp|J[A-Z]|Ret|Throw|SwitchImm|UIntSwitchImm|StringSwitchImm|Debugger|Unreachable|Profile|DeclareGlobalVar|CompleteGenerator|StartGenerator|SaveGenerator|AsyncBreakCheck|DirectEval|ThrowIfEmpty|ThrowIfUndefined)/;

export function bundleStructure(file: HbcFile, ops: readonly OpInfo[], decoded?: Map<number, Instruction[]>): BundleStructure {
  const insts = (i: number): Instruction[] => {
    const cached = decoded?.get(i);
    if (cached) return cached;
    const fn = file.functions[i];
    return fn ? decodeFunction(file, fn, ops).insts : [];
  };

  const parent = new Map<number, number>();
  for (let i = 0; i < file.functions.length; i++) {
    for (const inst of insts(i)) for (const child of createdFunctions(inst)) if (child !== i && !parent.has(child)) parent.set(child, i);
  }

  const modules: BundleModule[] = [];
  const entries: number[] = [];
  const regs = new Map<number, Sym>();
  const v = file.version;
  for (const inst of insts(file.globalCodeIndex)) {
    const name = inst.op.name;
    const o = inst.operands;
    const set = (s: Sym): void => {
      regs.set(o[0] ?? -1, s);
    };
    if (name === 'GetGlobalObject') set({ k: 'global' });
    else if (/^(Try)?GetById(Short|Long)?$/.test(name)) {
      const obj = regs.get(o[1] ?? -1);
      set(obj?.k === 'global' ? { k: 'name', name: file.strings[o[3] ?? -1] ?? '' } : { k: 'undef' });
    } else if (name === 'LoadConstUInt8' || name === 'LoadConstInt' || name === 'LoadConstDouble') set({ k: 'num', v: o[1] ?? 0 });
    else if (name === 'LoadConstZero') set({ k: 'num', v: 0 });
    else if (/^LoadConstString(LongIndex)?$/.test(name)) set({ k: 'str', v: file.strings[o[1] ?? -1] ?? '' });
    else if (name === 'LoadConstUndefined') set({ k: 'undef' });
    else if (/^Create(Async|Generator)?Closure(LongIndex)?$/.test(name)) set({ k: 'closure', fn: o[2] ?? -1 });
    else if (/^NewArrayWithBuffer(Long)?$/.test(name)) {
      const items = readLiterals(v >= 98 ? file.literalValueBuffer : file.arrayBuffer, o[3] ?? 0, o[2] ?? 0, v);
      set({ k: 'array', v: (items ?? []).map((l) => (l.t === 'number' ? l.v : -1)) });
    } else if (name === 'NewArray') set({ k: 'array', v: [] });
    else if (name === 'Mov' || name === 'MovLong') {
      const s = regs.get(o[1] ?? -1);
      if (s) set(s);
      else regs.delete(o[0] ?? -1);
    } else if (/^Call[2-4]$/.test(name)) {
      const callee = regs.get(o[1] ?? -1);
      const args = o.slice(3).map((r) => regs.get(r));
      const fname = callee?.k === 'name' ? callee.name : '';
      if (/__d$/.test(fname)) {
        const [factory, id, deps, path] = args;
        if (factory?.k === 'closure' && id?.k === 'num') {
          modules.push({ id: id.v, functionIndex: factory.fn, deps: deps?.k === 'array' ? deps.v : [], path: path?.k === 'str' ? path.v : undefined });
        }
      } else if (/__r$/.test(fname) && args[0]?.k === 'num') entries.push(args[0].v);
      regs.delete(o[0] ?? -1);
    } else if (!NO_WRITE.test(name) && (inst.op.types[0] === 'r' || inst.op.types[0] === 'R')) regs.delete(o[0] ?? -1);
  }

  let source: BundleStructure['source'] = modules.length > 0 ? 'metro' : 'none';
  if (modules.length === 0 && file.cjsModules.length > 0 && !file.cjsModulesStatic) {
    // Hermes' own CommonJS mode: (file name string id, function index).
    file.cjsModules.forEach(([nameId, fn], i) => modules.push({ id: i, functionIndex: fn, deps: [], path: file.strings[nameId] }));
    source = 'commonjs';
  } else if (modules.length === 0 && file.cjsModules.length > 0) {
    file.cjsModules.forEach(([id, fn]) => modules.push({ id, functionIndex: fn, deps: [] }));
    source = 'commonjs';
  }

  const moduleOf = new Map<number, number>();
  const factoryModule = new Map<number, number>();
  for (const m of modules) if (!factoryModule.has(m.functionIndex)) factoryModule.set(m.functionIndex, m.id);
  for (let i = 0; i < file.functions.length; i++) {
    const seen = new Set<number>();
    for (let f: number | undefined = i; f !== undefined && !seen.has(f); f = parent.get(f)) {
      seen.add(f);
      const m = factoryModule.get(f);
      if (m !== undefined) {
        moduleOf.set(i, m);
        break;
      }
    }
  }
  return { modules, entries, parent, moduleOf, source };
}
