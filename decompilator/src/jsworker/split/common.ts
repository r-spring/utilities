import { parse } from '@babel/parser';
import type * as t from '@babel/types';

/** One module cut out of a bundle. */
export interface SplitModule {
  id: string;
  /** A path-like name when the bundle records one (dev builds, esbuild comments). */
  name?: string | undefined;
  code: string;
  entry?: boolean | undefined;
}

export interface SplitResult {
  /** Short id: metro, esbuild, ... */
  type: string;
  /** For messages: "Metro (React Native)". */
  label: string;
  modules: SplitModule[];
  /** Facts about the split, in plain words. */
  notes: string[];
}

/** Parse as a script, tolerating errors; undefined when the code cannot be parsed at all. */
export function parseLoose(code: string): t.File | undefined {
  try {
    return parse(code, {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true,
      errorRecovery: true,
      plugins: ['jsx'],
    });
  } catch {
    return undefined;
  }
}

export function startOf(node: t.Node): number {
  return node.start ?? 0;
}

export function endOf(node: t.Node): number {
  return node.end ?? 0;
}

/** Remove the indentation every non-empty line shares, and blank lines at both ends. */
export function dedent(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && !lines[0]?.trim()) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1]?.trim()) lines.pop();
  let indent = Infinity;
  for (const l of lines) {
    if (!l.trim()) continue;
    const n = /^[ \t]*/.exec(l)?.[0].length ?? 0;
    indent = Math.min(indent, n);
  }
  if (!Number.isFinite(indent) || indent === 0) return lines.join('\n');
  return lines.map((l) => l.slice(Math.min(indent, /^[ \t]*/.exec(l)?.[0].length ?? 0))).join('\n');
}

/** The text inside a block statement's braces. */
export function blockText(code: string, block: t.BlockStatement): string {
  return dedent(code.slice(startOf(block) + 1, endOf(block) - 1));
}

const SKIP_KEYS = new Set(['loc', 'start', 'end', 'leadingComments', 'trailingComments', 'innerComments', 'extra', 'range']);

/** Visit every node under `root` (depth first). Return false from `visit` to skip a node's children. */
export function walk(root: t.Node, visit: (node: t.Node) => boolean | void): void {
  const stack: t.Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop() as t.Node;
    if (visit(node) === false) continue;
    for (const key of Object.keys(node)) {
      if (SKIP_KEYS.has(key)) continue;
      const value = (node as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) {
          const v: unknown = value[i];
          if (v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string') stack.push(v as t.Node);
        }
      } else if (value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string') {
        stack.push(value as t.Node);
      }
    }
  }
}

/** Insert text at positions (each relative to `base`), working from the end so offsets stay valid. */
export function insertAt(text: string, base: number, inserts: { at: number; text: string }[]): string {
  let out = text;
  for (const ins of [...inserts].sort((a, b) => b.at - a.at)) {
    const i = ins.at - base;
    if (i < 0 || i > out.length) continue;
    out = out.slice(0, i) + ins.text + out.slice(i);
  }
  return out;
}

/** The statements of a function or arrow function body; undefined for an expression body. */
export function functionBody(node: t.Node | null | undefined): t.BlockStatement | undefined {
  if (!node) return undefined;
  if ((node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') && node.body.type === 'BlockStatement') return node.body;
  return undefined;
}

/**
 * The statements that hold a bundle's modules: the body of a top-level IIFE
 * (`(() => { ... })()`, `!function(){ ... }()`, `var lib = (function(){ ... })()`),
 * or the program itself.
 */
export function moduleContainer(file: t.File): { statements: t.Statement[]; wrapped: boolean; start: number; end: number } {
  const body = file.program.body;
  const meaningful = body.filter((s) => s.type !== 'EmptyStatement');
  if (meaningful.length === 1) {
    const only = meaningful[0] as t.Statement;
    let expr: t.Node | null | undefined;
    if (only.type === 'ExpressionStatement') expr = only.expression;
    else if (only.type === 'VariableDeclaration' && only.declarations.length === 1) expr = only.declarations[0]?.init;
    if (expr?.type === 'UnaryExpression') expr = expr.argument;
    if (expr?.type === 'CallExpression') {
      const block = functionBody(expr.callee) ?? (expr.callee.type === 'MemberExpression' ? functionBody(expr.callee.object) : undefined);
      if (block) return { statements: block.body, wrapped: true, start: startOf(block) + 1, end: endOf(block) - 1 };
    }
  }
  return { statements: body, wrapped: false, start: 0, end: endOf(file.program) };
}
