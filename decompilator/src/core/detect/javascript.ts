import type { DetailValue } from '../types.js';

/** .bundle and .jsbundle: React Native's index.android.bundle and main.jsbundle (binary ones are skipped). */
export const JS_EXTENSIONS: readonly string[] = ['.js', '.mjs', '.cjs', '.jsbundle', '.bundle'];
export const JS_FORMATS: readonly string[] = ['javascript', 'javascript-minified', 'javascript-bundle', 'javascript-obfuscated'];

export interface JsKind {
  id: string;
  label: string;
  evidence: string;
  details: Record<string, DetailValue>;
}

const ESBUILD_PATH_COMMENT = /^\s*\/\/ (?:node_modules|src|lib|app|packages|\.\.)\/[\w@~.$+\/-]+\.[cm]?[jt]sx?\s*$/gm;

const BUNDLERS: { name: string; re: RegExp | { test(text: string): boolean } }[] = [
  { name: 'webpack', re: /__webpack_require__|__webpack_modules__|webpackChunk|webpackJsonp/ },
  // A minified webpack runtime keeps no names, only the shape of its require function.
  {
    name: 'webpack',
    re: /=\{(?:i:\w+,l:!1,)?exports:\{\}\};?(?:return )?\w+\[\w+\]\.call\(\w+\.exports,\s*\w+,\s*\w+\.exports,\s*\w+\)|=\{(?:id:\w+,loaded:!1,)?exports:\{\}\};?return \w+\[\w+\](?:\.call\(\w+\.exports,)?\(?\w+,\s*\w+\.exports,\s*\w+\)/,
  },
  { name: 'Metro (React Native)', re: /(?:^|[\s;,(!])__d\(\s*\(?\s*function\s*\(\s*\w+\s*,\s*\w+\s*,/ },
  { name: 'browserify', re: /"function"\s*==\s*typeof require\s*&&\s*require|typeof require\s*==\s*"function"\s*&&\s*require/ },
  { name: 'esbuild', re: /\b__commonJS\(|\b__toESM\(/ },
  // Unminified esbuild and Bun output: a path comment before each module.
  { name: 'esbuild', re: { test: (text) => (text.match(ESBUILD_PATH_COMMENT)?.length ?? 0) >= 2 } },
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
  } else if (base64RunAtEnd(tail) >= 4096) {
    // An inline map longer than the 64 KiB tail: only its base64 end is visible.
    details['sourceMap'] = 'inline';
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

/** Length of the run of base64 characters the text ends with (after trailing whitespace). */
function base64RunAtEnd(text: string): number {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1] ?? '')) end--;
  let i = end;
  while (i > 0 && end - i <= 2 && text[i - 1] === '=') i--;
  while (i > 0 && /[A-Za-z0-9+\/]/.test(text[i - 1] ?? '')) i--;
  return end - i;
}
