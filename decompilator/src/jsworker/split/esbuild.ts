import type * as t from '@babel/types';
import { cleanSourcePaths } from '../../core/js/sourceMap.js';
import { dedent, endOf, functionBody, moduleContainer, parseLoose, startOf, type SplitModule, type SplitResult } from './common.js';

/**
 * esbuild (and Bun) bundles. Without minification esbuild writes the source path of
 * every module as a comment line before its code:
 *
 *   (() => {
 *     // node_modules/lodash/lodash.js
 *     var require_lodash = __commonJS({ "node_modules/lodash/lodash.js"(exports, module) { ... } });
 *     // src/util.ts
 *     function add(a, b) { ... }
 *   })();
 *
 * Those comments are the module boundaries. A minified build has no comments, and its
 * ES modules are merged into one scope; only the CommonJS modules it wraps in its
 * `__commonJS` helper can still be cut out (named by the helper's path key when there
 * is one).
 */

const PATH_COMMENT = /^ ((?:[\w@~.$+-]+\/)*[\w@~.$+-]+\.(?:[cm]?[jt]sx?|json|vue|svelte|css|txt|md|mdx|wasm|node)|<stdin>|<define:[^>]+>)$/;

/** Statements in `container` between `from` and `to` (exclusive), as text. */
function slice(code: string, from: number, to: number): string {
  return dedent(code.slice(from, to));
}

function byComments(code: string, file: t.File): SplitResult | undefined {
  const container = moduleContainer(file);
  const ranges = container.statements.map((s) => [startOf(s), endOf(s)] as const);
  const inside = (pos: number): boolean => ranges.some(([a, b]) => a <= pos && pos < b);
  const markers = (file.comments ?? [])
    .filter((c) => c.type === 'CommentLine' && c.start !== undefined && c.start !== null && c.start >= container.start && (c.end ?? 0) <= container.end)
    .filter((c) => PATH_COMMENT.test(c.value) && !inside(c.start ?? 0))
    .map((c) => ({ path: (PATH_COMMENT.exec(c.value)?.[1] ?? '').trim(), start: c.start ?? 0, end: c.end ?? 0 }))
    .sort((a, b) => a.start - b.start);
  if (markers.length < 2) return undefined;

  const names = cleanSourcePaths(markers.map((m) => m.path));
  const modules: SplitModule[] = [];
  const runtime = slice(code, container.start, markers[0]?.start ?? container.start);
  if (runtime.trim()) modules.push({ id: 'runtime', name: '_esbuild-runtime.js', code: `// esbuild's helper functions, shared by the modules below.\n${runtime}\n` });
  markers.forEach((m, i) => {
    const end = markers[i + 1]?.start ?? container.end;
    const text = slice(code, m.end, end);
    if (!text.trim()) return;
    modules.push({ id: m.path, name: names[i], code: `// ${m.path}\n${text}\n`, entry: i === markers.length - 1 });
  });
  return {
    type: 'esbuild',
    label: 'esbuild (or Bun), with module comments',
    modules,
    notes: [`${markers.length} module boundaries came from esbuild's path comments; the last module is the entry point.`],
  };
}

/** `(cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports)` and its non-minified form. */
function commonJsHelpers(code: string, statements: t.Statement[]): Set<string> {
  const names = new Set<string>();
  for (const s of statements) {
    if (s.type !== 'VariableDeclaration') continue;
    for (const d of s.declarations) {
      if (d.id.type !== 'Identifier' || !d.init) continue;
      if (d.init.type !== 'ArrowFunctionExpression' && d.init.type !== 'FunctionExpression') continue;
      const text = code.slice(startOf(d.init), endOf(d.init));
      if (text.length < 400 && /\{\s*exports\s*:\s*\{\s*\}\s*\}/.test(text) && /\.exports\b/.test(text)) names.add(d.id.name);
    }
  }
  return names;
}

function byCommonJsWrappers(code: string, file: t.File): SplitResult | undefined {
  const container = moduleContainer(file);
  const helpers = commonJsHelpers(code, container.statements);
  if (helpers.size === 0) return undefined;
  const found: { var: string; key: string | undefined; body: t.BlockStatement }[] = [];
  for (const s of container.statements) {
    if (s.type !== 'VariableDeclaration') continue;
    for (const d of s.declarations) {
      const init = d.init;
      if (d.id.type !== 'Identifier' || init?.type !== 'CallExpression' || init.callee.type !== 'Identifier' || !helpers.has(init.callee.name)) continue;
      const [arg] = init.arguments;
      const direct = functionBody(arg);
      if (direct) {
        found.push({ var: d.id.name, key: undefined, body: direct });
        continue;
      }
      // __commonJS({ "path/to/file.js"(exports, module) { ... } })
      if (arg?.type === 'ObjectExpression' && arg.properties.length === 1) {
        const p = arg.properties[0];
        if (p?.type === 'ObjectMethod' && p.key.type === 'StringLiteral') found.push({ var: d.id.name, key: p.key.value, body: p.body });
      }
    }
  }
  if (found.length < 2) return undefined;
  const keyed = found.map((f) => f.key ?? '');
  const cleaned = cleanSourcePaths(keyed);
  const modules: SplitModule[] = found.map((f, i) => ({
    id: f.key ?? f.var,
    name: f.key ? cleaned[i] : `commonjs/${f.var}.js`,
    code: `// CommonJS module wrapped by esbuild as "${f.var}"${f.key ? ` (${f.key})` : ''}\n${dedent(code.slice(startOf(f.body) + 1, endOf(f.body) - 1))}\n`,
  }));
  return {
    type: 'esbuild-commonjs',
    label: 'esbuild (minified)',
    modules,
    notes: [
      `${found.length} CommonJS modules were cut out of esbuild's __commonJS wrappers. esbuild merges ES modules into one scope, so their boundaries are not in the file; that code stays in the main file.`,
    ],
  };
}

export function splitEsbuild(code: string, file?: t.File): SplitResult | undefined {
  const ast = file ?? parseLoose(code);
  if (!ast) return undefined;
  return byComments(code, ast) ?? byCommonJsWrappers(code, ast);
}

/**
 * A single top-level function wrapper and no bundler runtime: the shape Rollup, Vite
 * and minified esbuild leave. Their modules are merged into one scope ("scope
 * hoisting"), so the file does not record where one ended and the next began.
 */
export function looksScopeHoisted(code: string, file?: t.File): boolean {
  const ast = file ?? parseLoose(code);
  if (!ast) return false;
  return moduleContainer(ast).wrapped;
}
