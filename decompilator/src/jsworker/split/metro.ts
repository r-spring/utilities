import type * as t from '@babel/types';
import { cleanSourcePaths } from '../../core/js/sourceMap.js';
import { dedent, endOf, insertAt, parseLoose, startOf, walk, type SplitModule, type SplitResult } from './common.js';

/**
 * React Native bundles made by Metro, as plain JavaScript (Hermes bytecode is another
 * format). Every module is a call
 *
 *   __d(function (global, require, importDefault, importAll, module, exports, dependencyMap) {
 *     ...
 *   }, <moduleId>, [<dependency ids>], "<path>")
 *
 * where the path is only there in development builds. Running the bundle starts with
 * `__r(<entry id>)`. Each factory body becomes one file, named by its path when the
 * bundle has it, else by its id; `require(d[n])` calls get a comment naming the file
 * they load.
 */

const ROLES_7 = ['global', 'require', 'importDefault', 'importAll', 'module', 'exports', 'dependencyMap'];
const ROLES_5 = ['global', 'require', 'module', 'exports', 'dependencyMap'];

interface Defined {
  id: string;
  deps: string[];
  verboseName: string | undefined;
  factory: t.FunctionExpression | t.ArrowFunctionExpression;
  body: t.BlockStatement;
}

function literalId(node: t.Node | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'NumericLiteral') return String(node.value);
  if (node.type === 'StringLiteral') return node.value;
  return undefined;
}

function calleeName(call: t.CallExpression): string | undefined {
  const c = call.callee;
  if (c.type === 'Identifier') return c.name;
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') return c.property.name;
  return undefined;
}

function asDefine(call: t.CallExpression): Defined | undefined {
  if (!/__d$/.test(calleeName(call) ?? '')) return undefined;
  const [factory, idNode, depsNode, ...rest] = call.arguments;
  if (!factory || (factory.type !== 'FunctionExpression' && factory.type !== 'ArrowFunctionExpression')) return undefined;
  if (factory.body.type !== 'BlockStatement') return undefined;
  const id = literalId(idNode);
  if (id === undefined) return undefined;
  const deps = depsNode?.type === 'ArrayExpression' ? depsNode.elements.map((e) => literalId(e ?? undefined) ?? '?') : [];
  const named = rest.find((a) => a.type === 'StringLiteral');
  return { id, deps, verboseName: named?.type === 'StringLiteral' ? named.value : undefined, factory, body: factory.body };
}

/** Calls at statement level, also inside comma sequences and `!` / `void` prefixes. */
function topLevelCalls(stmt: t.Statement): t.CallExpression[] {
  if (stmt.type !== 'ExpressionStatement') return [];
  const out: t.CallExpression[] = [];
  const visit = (e: t.Expression): void => {
    if (e.type === 'SequenceExpression') e.expressions.forEach(visit);
    else if (e.type === 'UnaryExpression') visit(e.argument);
    else if (e.type === 'CallExpression') out.push(e);
  };
  visit(stmt.expression);
  return out;
}

function paramNames(factory: t.FunctionExpression | t.ArrowFunctionExpression): string[] {
  return factory.params.map((p) => (p.type === 'Identifier' ? p.name : '?'));
}

export function splitMetro(code: string, file?: t.File): SplitResult | undefined {
  if (!/__d\s*\(/.test(code)) return undefined;
  const ast = file ?? parseLoose(code);
  if (!ast) return undefined;

  const defined: Defined[] = [];
  const entries: string[] = [];
  let firstDefineAt = -1;
  for (const stmt of ast.program.body) {
    for (const call of topLevelCalls(stmt)) {
      const d = asDefine(call);
      if (d) {
        if (firstDefineAt < 0) firstDefineAt = startOf(stmt);
        defined.push(d);
        continue;
      }
      if (/__r$/.test(calleeName(call) ?? '')) {
        const id = literalId(call.arguments[0]);
        if (id !== undefined) entries.push(id);
      }
    }
  }
  if (defined.length < 2) return undefined;

  // Names: the dev build's paths, cleaned like source-map names; ids otherwise.
  const names = defined.map((d) => d.verboseName ?? '');
  const cleaned = cleanSourcePaths(names);
  const fileOf = new Map<string, string>();
  defined.forEach((d, i) => fileOf.set(d.id, d.verboseName ? (cleaned[i] ?? `${d.id}.js`) : `${d.id}.js`));
  const entry = entries[entries.length - 1];

  const modules: SplitModule[] = [];
  const prelude = firstDefineAt > 0 ? code.slice(0, firstDefineAt).trim() : '';
  if (prelude) {
    modules.push({ id: 'prelude', name: '_prelude.js', code: `// Metro prelude: the module system and polyfills that run before any module.\n${prelude}\n` });
  }

  for (const d of defined) {
    const params = paramNames(d.factory);
    const roles = params.length === 7 ? ROLES_7 : params.length === 5 ? ROLES_5 : undefined;
    const requireParam = roles ? params[roles.indexOf('require')] : undefined;
    const loaders = new Set(roles ? ['require', 'importDefault', 'importAll'].map((r) => params[roles.indexOf(r)]).filter((p): p is string => !!p) : []);
    const mapParam = roles ? params[roles.indexOf('dependencyMap')] : undefined;

    // `require(d[3])` -> `require(d[3] /* node_modules/react/index.js */)`
    const inserts: { at: number; text: string }[] = [];
    if (mapParam) {
      walk(d.body, (node) => {
        if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier' || !loaders.has(node.callee.name)) return;
        const [arg] = node.arguments;
        if (arg?.type !== 'MemberExpression' || !arg.computed || arg.object.type !== 'Identifier' || arg.object.name !== mapParam) return;
        if (arg.property.type !== 'NumericLiteral') return;
        const target = d.deps[arg.property.value];
        if (target === undefined) return;
        inserts.push({ at: endOf(arg), text: ` /* ${fileOf.get(target) ?? `module ${target}`} */` });
      });
    }
    const bodyStart = startOf(d.body) + 1;
    const raw = code.slice(bodyStart, endOf(d.body) - 1);
    const annotated = insertAt(raw, bodyStart, inserts);
    const text = dedent(annotated);

    const header = [`// Metro module ${d.id}${d.verboseName ? ` (${d.verboseName})` : ''}${d.id === entry ? ', the entry point' : ''}`];
    if (roles) header.push(`// Parameters: ${params.map((p, i) => (p === roles[i] ? p : `${p} = ${roles[i] ?? '?'}`)).join(', ')}`);
    if (d.deps.length > 0) {
      const shown = d.deps.slice(0, 50).map((dep, i) => `[${i}] ${fileOf.get(dep) ?? dep}`);
      header.push(`// ${mapParam ?? 'dependencyMap'}: ${shown.join(', ')}${d.deps.length > 50 ? `, … (${d.deps.length} in all)` : ''}`);
    }
    if (requireParam && requireParam !== 'require') header.push(`// ${requireParam}(${mapParam ?? 'd'}[n]) loads the module listed at [n].`);
    modules.push({ id: d.id, name: fileOf.get(d.id), code: `${header.join('\n')}\n\n${text}\n`, entry: d.id === entry });
  }

  const named = defined.filter((d) => d.verboseName).length;
  const notes = [
    named > 0
      ? `${named} of ${defined.length} modules carry their file path (a development build).`
      : `The modules carry no file paths (a production build), so they are named by their Metro id.`,
  ];
  if (entry !== undefined) notes.push(`The bundle starts module ${entry} (${fileOf.get(entry) ?? 'not in this file'}).`);
  return { type: 'metro', label: 'Metro (React Native)', modules, notes };
}
