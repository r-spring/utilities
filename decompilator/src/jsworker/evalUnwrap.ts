import type { parse } from '@babel/parser';
import type * as t from '@babel/types';

/**
 * A webcrack plugin (stage `afterParse`) that turns `eval("<code>")` statements back
 * into the code they hold. webpack's development builds (`devtool: 'eval'` and
 * `'eval-source-map'`, webpack 5's default in development mode) put every module's
 * code in such a string, which leaves nothing for the unpacker to read.
 *
 * Nothing is run: the string is parsed, and the statement is replaced by the parsed
 * statements. Only a direct `eval` of a plain string, used as a statement, is touched.
 */

export interface EvalUnwrapStats {
  unwrapped: number;
}

/** The parts of Babel's NodePath this plugin uses (Babel's traverse types are not installed). */
interface StatementPath {
  node: t.ExpressionStatement;
  parentPath: { isBlockStatement(): boolean; isProgram(): boolean } | null;
  scope: { hasBinding(name: string, noGlobals?: boolean): boolean };
  replaceWithMultiple(nodes: t.Statement[]): unknown;
  remove(): void;
}

/** What webcrack hands a plugin (its PluginAPI), as far as this plugin uses it. */
interface PluginApi {
  parse: typeof parse;
  types: typeof t;
}

export type EvalUnwrapPlugin = (api: PluginApi) => { name: string; visitor: { ExpressionStatement(path: StatementPath): void } };

const MAX_UNWRAPPED = 200_000;

export function evalUnwrapPlugin(stats: EvalUnwrapStats): EvalUnwrapPlugin {
  return ({ parse, types }) => ({
    name: 'decompilator-eval-unwrap',
    visitor: {
      ExpressionStatement(path: StatementPath) {
        if (stats.unwrapped >= MAX_UNWRAPPED) return;
        const expr = path.node.expression;
        if (!types.isCallExpression(expr) || !types.isIdentifier(expr.callee, { name: 'eval' }) || expr.arguments.length !== 1) return;
        const arg = expr.arguments[0];
        let text: string | undefined;
        if (types.isStringLiteral(arg)) text = arg.value;
        else if (types.isTemplateLiteral(arg) && arg.expressions.length === 0) text = arg.quasis[0]?.value.cooked ?? undefined;
        if (!text || !text.trim()) return;
        if (!path.parentPath || !(path.parentPath.isBlockStatement() || path.parentPath.isProgram())) return;
        // A local function called eval is not the global one.
        if (path.scope.hasBinding('eval', true)) return;
        let file: t.File;
        try {
          file = parse(text, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, plugins: ['jsx'] });
        } catch {
          return;
        }
        const body: t.Statement[] = [
          ...file.program.directives.map((d) => types.expressionStatement(types.stringLiteral(d.value.value))),
          ...file.program.body,
        ];
        stats.unwrapped++;
        if (body.length === 0) {
          path.remove();
          return;
        }
        types.addComment(body[0] as t.Statement, 'leading', ' Decompilator: the code below was a string run by eval in the bundle', true);
        path.replaceWithMultiple(body);
      },
    },
  });
}
