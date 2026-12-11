import type { DetailValue } from '../types.js';

/**
 * JavaScript formats found by content rather than by the `.js` extension:
 *
 * - source maps (`.map`, or JSON that is clearly one): their original files can be rebuilt;
 * - React Native bundles made by Metro as plain JavaScript (`index.android.bundle`,
 *   `main.jsbundle`, or any name). Hermes bytecode bundles are binary and detected
 *   elsewhere by their magic number.
 */

export interface JsExtraMatch {
  id: string;
  label: string;
  confidence: number;
  evidence: string;
  details: Record<string, DetailValue>;
}

/** No NUL bytes and mostly printable: text, not a binary format. */
function looksLikeText(head: string): boolean {
  const probe = head.slice(0, 8192);
  if (probe.includes('\u0000')) return false;
  let control = 0;
  for (let i = 0; i < probe.length; i++) {
    const c = probe.charCodeAt(i);
    if (c < 9 || (c > 13 && c < 32)) control++;
  }
  return control <= probe.length / 100;
}

function sourceMap(head: string, tail: string, ext: string): JsExtraMatch | undefined {
  let text = head.replace(/^\uFEFF|^\xEF\xBB\xBF/, '');
  if (text.startsWith(")]}'")) text = text.slice(text.indexOf('\n') + 1);
  text = text.trimStart();
  if (!text.startsWith('{')) return undefined;
  const window = text.slice(0, 4096);
  const version = /"version"\s*:\s*"?3"?/.test(window);
  const shape = /"(mappings|sections)"\s*:/.test(text) && /"(sources|sections)"\s*:/.test(text);
  if (!version || !shape) return undefined;
  if (ext !== '.map' && ext !== '.json') return undefined;
  const details: Record<string, DetailValue> = {};
  const file = /"file"\s*:\s*"([^"\\]{1,200})"/.exec(window)?.[1];
  if (file) details['file'] = file;
  const index = /"sections"\s*:/.test(window);
  if (index) details['indexMap'] = true;
  details['embeddedSources'] = /"sourcesContent"\s*:/.test(head) || /"sourcesContent"\s*:/.test(tail);
  return {
    id: 'javascript-sourcemap',
    label: `Source map${index ? ' (index map)' : ''}${file ? ` for ${file}` : ''}`,
    confidence: ext === '.map' ? 0.95 : 0.9,
    evidence: `JSON with "version": 3 and ${index ? '"sections"' : '"sources" and "mappings"'}`,
    details,
  };
}

const METRO_DEFINE = /(?:^|[\s;,(!])(?:\w*__d)\(\s*\(?\s*function\s*\(/g;
const METRO_PRELUDE = /__BUNDLE_START_TIME__|__METRO_GLOBAL_PREFIX__|__fbBatchedBridgeConfig|__r\.importDefault/;

function metro(head: string, tail: string): JsExtraMatch | undefined {
  const defines = head.match(METRO_DEFINE)?.length ?? 0;
  const prelude = METRO_PRELUDE.test(head);
  const runs = /(?:^|[\s;,(!])\w*__r\(\s*\d+\s*\)/.test(tail);
  if (defines === 0 || (!prelude && !(runs && defines >= 2))) return undefined;
  const details: Record<string, DetailValue> = { bundler: 'Metro' };
  if (/__DEV__\s*=\s*true/.test(head)) details['dev'] = true;
  else if (/__DEV__\s*=\s*(?:false|!1)/.test(head)) details['dev'] = false;
  if (/\],\s*"[^"]+\.(?:[jt]sx?|json)"\s*\)/.test(head)) details['modulePaths'] = true;
  return {
    id: 'javascript-metro',
    label: `React Native bundle (Metro, plain JavaScript${details['dev'] === true ? ', development build' : ''})`,
    confidence: 0.9,
    evidence: `${defines} __d(function …) module definition(s) in the first 64 KiB${prelude ? ' and the Metro prelude' : ''}${runs ? ', __r(<id>) at the end' : ''}`,
    details,
  };
}

/** `head` and `tail` are the first and last 64 KiB as latin1 text. */
export function detectJsExtra(head: string, tail: string, ext: string): JsExtraMatch[] {
  if (!looksLikeText(head)) return [];
  const out: JsExtraMatch[] = [];
  const map = sourceMap(head, tail, ext);
  if (map) out.push(map);
  else {
    const rn = metro(head, tail);
    if (rn) out.push(rn);
  }
  return out;
}
