// Bundles the extension-host tests for @vscode/test-cli (see .vscode-test.mjs).
import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['test/exthost/decompile.test.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'mocha'],
  outfile: 'out/exthost/decompile.test.js',
  sourcemap: 'inline',
  logLevel: 'info',
});