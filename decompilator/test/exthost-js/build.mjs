// Bundles the JavaScript extension-host test for .vscode-test-js.mjs (see .github/workflows/js.yml).
// It lives apart from test/exthost, whose tests run in ci.yml against the source build.
import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['test/exthost-js/js.test.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'mocha'],
  outfile: 'out/exthost-js/js.test.js',
  sourcemap: 'inline',
  logLevel: 'info',
});
