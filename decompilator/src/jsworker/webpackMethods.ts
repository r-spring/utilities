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
 */

export interface WebpackMethodStats {
  tables: number;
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

interface PluginApi {
  types: typeof t;
}

export type WebpackMethodsPlugin = (api: PluginApi) => { name: string; visitor: { ObjectExpression(path: ObjectPath): void } };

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
    },
  });
}
