import type * as t from '@babel/types';

/**
 * A webcrack plugin (stage `afterParse`) for webpack's newer module tables.
 *
 * Recent webpack 5 releases (5.113 in CI) write the table with method shorthand:
 *
 *   var __webpack_modules__ = { "./src/a.js"(module, exports, require) { ... } };
 *   (self.webpackChunk = self.webpackChunk || []).push([[42], { 17(e, t, n) { ... } }]);
 *
 * webcrack 2.16.0 recognises only `"./src/a.js": function (...) { ... }` and arrow
 * functions, so it finds no bundle in that output. This plugin rewrites such tables into
 * the form webcrack reads. A method and a function expression run a webpack module the
 * same way (modules never use `super`, and webpack never calls them with `new`).
 *
 * Only objects that look like a module table are touched: every key a string or number
 * literal (a module path or id), every value a method or function with at most three
 * parameters (module, exports, require), and at least one method. Ordinary objects with
 * named methods (`{ save() {} }`) are left as they are.
 *
 * The same releases also start a chunk with a different guard:
 *
 *   (Array.isArray(self.webpackChunk) ? self.webpackChunk : self.webpackChunk = []).push([[42], {...}]);
 *
 * where webcrack expects `(self.webpackChunk = self.webpackChunk || []).push(...)`. Only that
 * guard, and only directly before `.push(`, is rewritten to the older form.
 */

export interface WebpackMethodStats {
  tables: number;
  chunkGuards?: number;
}

/** The parts of Babel's NodePath this plugin uses (Babel's traverse types are not installed). */
interface PropertyPath {
  node: t.ObjectExpression['properties'][number];
  replaceWith(node: t.Node): unknown;
}

interface ObjectPath {
  node: t.ObjectExpression;
  get(key: 'properties'): PropertyPath[];
}

interface ConditionalPath {
  node: t.ConditionalExpression;
  parent: t.Node;
  replaceWith(node: t.Node): unknown;
}

interface PluginApi {
  types: typeof t;
}

export type WebpackMethodsPlugin = (api: PluginApi) => {
  name: string;
  visitor: { ObjectExpression(path: ObjectPath): void; ConditionalExpression(path: ConditionalPath): void };
};

function literalKey(key: t.Node): boolean {
  return key.type === 'StringLiteral' || key.type === 'NumericLiteral';
}

function looksLikeModuleTable(node: t.ObjectExpression): boolean {
  let methods = 0;
  for (const p of node.properties) {
    if (p.type === 'ObjectMethod') {
      if (p.kind !== 'method' || p.async || p.generator || p.computed || p.params.length > 3 || !literalKey(p.key)) return false;
      methods++;
    } else if (p.type === 'ObjectProperty') {
      if (p.computed || !literalKey(p.key)) return false;
      if (p.value.type !== 'FunctionExpression' && p.value.type !== 'ArrowFunctionExpression') return false;
    } else {
      return false;
    }
  }
  return methods > 0;
}

/** The `G` of `Array.isArray(G) ? G : (G = [])` when it is the object of `.push`, else undefined. */
function chunkGuardTarget(node: t.ConditionalExpression, parent: t.Node, types: typeof t): t.MemberExpression | t.Identifier | undefined {
  if (parent.type !== 'MemberExpression' || parent.object !== node || parent.computed) return undefined;
  if (parent.property.type !== 'Identifier' || parent.property.name !== 'push') return undefined;
  const test = node.test;
  if (test.type !== 'CallExpression' || test.arguments.length !== 1) return undefined;
  const callee = test.callee;
  if (callee.type !== 'MemberExpression' || callee.computed) return undefined;
  if (callee.object.type !== 'Identifier' || callee.object.name !== 'Array') return undefined;
  if (callee.property.type !== 'Identifier' || callee.property.name !== 'isArray') return undefined;
  const target = test.arguments[0];
  if (!target || (target.type !== 'MemberExpression' && target.type !== 'Identifier')) return undefined;
  const alt = node.alternate;
  if (alt.type !== 'AssignmentExpression' || alt.operator !== '=') return undefined;
  if (alt.right.type !== 'ArrayExpression' || alt.right.elements.length !== 0) return undefined;
  if (!types.isNodesEquivalent(node.consequent, target) || !types.isNodesEquivalent(alt.left, target)) return undefined;
  return target;
}

export function webpackMethodTablesPlugin(stats: WebpackMethodStats): WebpackMethodsPlugin {
  return ({ types }) => ({
    name: 'decompilator-webpack-method-tables',
    visitor: {
      ObjectExpression(path: ObjectPath) {
        if (!looksLikeModuleTable(path.node)) return;
        for (const prop of path.get('properties')) {
          const m = prop.node;
          if (m.type !== 'ObjectMethod') continue;
          const fn = types.functionExpression(null, m.params as t.FunctionExpression['params'], m.body, false, false);
          prop.replaceWith(types.objectProperty(m.key, fn));
        }
        stats.tables++;
      },
      ConditionalExpression(path: ConditionalPath) {
        const target = chunkGuardTarget(path.node, path.parent, types);
        if (!target) return;
        const fallback = types.logicalExpression('||', types.cloneNode(target), types.arrayExpression([]));
        path.replaceWith(types.assignmentExpression('=', types.cloneNode(target), fallback));
        stats.chunkGuards = (stats.chunkGuards ?? 0) + 1;
      },
    },
  });
}
