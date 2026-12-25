// Bundles the extension-host tests for @vscode/test-cli (see .vscode-test.mjs):
// every test/exthost/*.test.ts becomes out/exthost/<name>.test.js.
import * as fs from 'node:fs';
import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: fs
    .readdirSync('test/exthost')
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => `test/exthost/${f}`),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'mocha'],
  outdir: 'out/exthost',
  sourcemap: 'inline',
  logLevel: 'info',
});