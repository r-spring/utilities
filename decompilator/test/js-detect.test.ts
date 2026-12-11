import { describe, expect, it } from 'vitest';
import { detectBytes } from '../src/core/detect/index.js';
import type { DetectionReport, FormatMatch } from '../src/core/types.js';
import { METRO_DEV, METRO_PROD } from './helpers/jsSamples.js';

const text = (s: string): Uint8Array => Buffer.from(s, 'utf8');
const ids = (r: DetectionReport): string[] => r.matches.map((m) => m.id);
const match = (r: DetectionReport, id: string): FormatMatch => {
  const m = r.matches.find((x) => x.id === id);
  if (!m) throw new Error(`no ${id} match; got ${ids(r).join(', ') || 'nothing'}`);
  return m;
};

const sourceMap = JSON.stringify({
  version: 3,
  file: 'main.js',
  sources: ['webpack:///./src/index.js'],
  sourcesContent: ['console.log(1)'],
  names: [],
  mappings: 'AAAA',
});

describe('JavaScript detection: source maps', () => {
  it('knows a .map file by its content', async () => {
    const r = await detectBytes(text(sourceMap), 'main.js.map');
    expect(r.matches[0]?.id).toBe('javascript-sourcemap');
    expect(match(r, 'javascript-sourcemap').details).toMatchObject({ file: 'main.js', embeddedSources: true });
  });

  it('knows an index map saved as .json, and a map with the XSSI prefix', async () => {
    const index = JSON.stringify({ version: 3, sections: [{ offset: { line: 0, column: 0 }, map: JSON.parse(sourceMap) as unknown }] });
    expect(match(await detectBytes(text(index), 'bundle.json'), 'javascript-sourcemap').details['indexMap']).toBe(true);
    expect(ids(await detectBytes(text(`)]}'\n${sourceMap}`), 'x.map'))).toContain('javascript-sourcemap');
  });

  it('leaves other JSON alone', async () => {
    const r = await detectBytes(text(JSON.stringify({ name: 'pkg', version: '3.0.0', sources: [] })), 'package.json');
    expect(ids(r)).not.toContain('javascript-sourcemap');
    // A map's shape under another extension is not claimed either.
    expect(ids(await detectBytes(text(sourceMap), 'notes.txt'))).not.toContain('javascript-sourcemap');
  });

  it('sees an inline map that is longer than the part of the file it reads', async () => {
    const payload = Buffer.alloc(200 * 1024, 7).toString('base64');
    const r = await detectBytes(text(`function f(){return 1}\n//# sourceMappingURL=data:application/json;base64,${payload}\n`), 'app.js');
    expect(r.matches[0]?.details['sourceMap']).toBe('inline');
  });
});

describe('JavaScript detection: bundles', () => {
  it('knows a Metro (React Native) bundle by content, in .bundle, .jsbundle or .js', async () => {
    const dev = await detectBytes(text(METRO_DEV), 'index.android.bundle');
    expect(dev.matches[0]?.id).toBe('javascript-metro');
    expect(match(dev, 'javascript-metro').details).toMatchObject({ bundler: 'Metro', dev: true, modulePaths: true });
    expect(dev.matches[0]?.label).toMatch(/development build/);

    const prod = await detectBytes(text(METRO_PROD), 'main.jsbundle');
    expect(prod.matches[0]?.id).toBe('javascript-metro');
    expect(match(prod, 'javascript-metro').details['modulePaths']).toBeUndefined();
    expect(ids(await detectBytes(text(METRO_PROD), 'app.js'))).toContain('javascript-metro');
  });

  it('does not take Hermes bytecode (binary) for a Metro text bundle', async () => {
    const hermes = Buffer.concat([Buffer.from([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 0x60, 0, 0, 0]), Buffer.alloc(256, 0), Buffer.from('__d(function(')]);
    const r = await detectBytes(hermes, 'index.android.bundle');
    expect(ids(r).filter((id) => id.startsWith('javascript'))).toEqual([]);
  });

  it('knows unminified esbuild output by its path comments', async () => {
    const code = '(() => {\n  // src/util/math.js\n  function add(a, b) {\n    return a + b;\n  }\n\n  // src/main.js\n  globalThis.result = add(1, 2);\n})();\n';
    const r = await detectBytes(text(code), 'out.js');
    expect(r.matches[0]?.id).toBe('javascript-bundle');
    expect(match(r, 'javascript-bundle').details['bundler']).toBe('esbuild');
  });

  it('knows a minified webpack 4 runtime that kept no names', async () => {
    const code =
      '!function(e){var t={};function n(r){if(t[r])return t[r].exports;var o=t[r]={i:r,l:!1,exports:{}};return e[r].call(o.exports,o,o.exports,n),o.l=!0,o.exports}n.m=e,n.c=t,n(n.s=0)}([function(e,t){t.x=1}]);';
    const r = await detectBytes(text(code), 'main.js');
    expect(match(r, 'javascript-bundle').details['bundler']).toBe('webpack');
    const wp5 = '(()=>{var e={1:e=>{e.exports=1}},r={};function o(t){var n=r[t];if(void 0!==n)return n.exports;var s=r[t]={exports:{}};return e[t](s,s.exports,o),s.exports}o(1)})();';
    expect(match(await detectBytes(text(wp5), 'main.js'), 'javascript-bundle').details['bundler']).toBe('webpack');
  });
});
