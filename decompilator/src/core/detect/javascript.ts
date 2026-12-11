import type { DetailValue } from '../types.js';

export const JS_EXTENSIONS: readonly string[] = ['.js', '.mjs', '.cjs'];
export const JS_FORMATS: readonly string[] = ['javascript', 'javascript-minified', 'javascript-bundle', 'javascript-obfuscated'];

export interface JsKind {
  id: string;
  label: string;
  evidence: string;
  details: Record<string, DetailValue>;
}

const BUNDLERS: { name: string; re: RegExp }[] = [
  { name: 'webpack', re: /__webpack_require__|__webpack_modules__|webpackChunk|webpackJsonp/ },
  { name: 'browserify', re: /"function"\s*==\s*typeof require\s*&&\s*require|typeof require\s*==\s*"function"\s*&&\s*require/ },
  { name: 'esbuild', re: /\b__commonJS\(|\b__toESM\(/ },
  { name: 'Parcel', re: /\bparcelRequire\b/ },
  { name: 'SystemJS', re: /\bSystem\.register\(/ },
];

/**
 * Cheap classification of a JavaScript file from its first and last 64 KiB.
 * Order of precedence: obfuscated, bundle, minified, plain.
 */
export function classifyJavaScript(head: string, tail: string, size: number): JsKind {
  const details: Record<string, DetailValue> = {};
  const sourceMap = /\/\/[#@] sourceMappingURL=(\S+)\s*$/.exec(tail.trimEnd());
  if (sourceMap?.[1]) {
    details['sourceMap'] = sourceMap[1].startsWith('data:') ? 'inline' : sourceMap[1].slice(0, 200);
  }

  const bundler = BUNDLERS.find((b) => b.re.test(head));
  if (bundler) details['bundler'] = bundler.name;

  const hexNames = head.match(/\b_0x[0-9a-f]{4,6}\b/g)?.length ?? 0;
  const rotation = /while\s*\(\s*!!\[\]\s*\)/.test(head) || /\['push'\]\(_0x[0-9a-f]+\['shift'\]\(\)\)/.test(head);
  if (hexNames >= 30 || (hexNames >= 5 && rotation)) {
    details['hexIdentifiers'] = hexNames;
    return {
      id: 'javascript-obfuscated',
      label: 'Obfuscated JavaScript (obfuscator.io style)',
      evidence: `${hexNames} identifiers like _0x1a2b${rotation ? ' and a string-array rotation loop' : ''} in the first 64 KiB`,
      details,
    };
  }

  if (bundler) {
    return {
      id: 'javascript-bundle',
      label: `JavaScript bundle (${bundler.name})`,
      evidence: `${bundler.name} runtime code found`,
      details,
    };
  }

  const sample = head.length >= tail.length ? head : tail;
  const lines = sample.split('\n');
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
  const average = sample.length / Math.max(1, lines.length);
  if (average > 250 || (longest > 2000 && size > 4096)) {
    details['averageLineLength'] = Math.round(average);
    return {
      id: 'javascript-minified',
      label: 'Minified JavaScript',
      evidence: `average line length ${Math.round(average)} characters, longest ${longest}`,
      details,
    };
  }

  return { id: 'javascript', label: 'JavaScript source', evidence: 'readable JavaScript (by extension and content)', details };
}
