// Bundles the AI tools' extension-host test for @vscode/test-cli (see .vscode-test.mjs
// and the exthost job of .github/workflows/ai.yml).
import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['test/exthost/ai.test.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'mocha'],
  outfile: 'out/exthost/ai.test.js',
  sourcemap: 'inline',
  logLevel: 'info',
});
