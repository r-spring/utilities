// Bundles the JavaScript extension-host test for .vscode-test-js.mjs (see .github/workflows/decompilator-js.yml).
// It lives apart from test/exthost, whose tests run in ci.yml against the source build, and is not
// named *.test.ts, so vitest leaves it alone; the bundle is out/exthost-js/js.test.js.
import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['test/exthost-js/js.vscode.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'mocha'],
  outfile: 'out/exthost-js/js.test.js',
  sourcemap: 'inline',
  logLevel: 'info',
});
