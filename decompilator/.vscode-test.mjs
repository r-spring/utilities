import { defineConfig } from '@vscode/test-cli';

// Extension-host tests: `npm run test:exthost` (CI runs it under xvfb on Linux).
// DECOMPILATOR_TOOLCHAIN_DIR lets the CI cache hold the downloaded tools.
export default defineConfig({
  files: 'out/exthost/**/*.test.js',
  version: 'stable',
  launchArgs: ['--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
  env: {
    DECOMPILATOR_TOOLCHAIN_DIR: process.env.DECOMPILATOR_IT_TOOLCHAIN ?? '',
    DECOMPILATOR_IT_FIXTURES: process.env.DECOMPILATOR_IT_FIXTURES ?? '',
  },
  mocha: { ui: 'bdd', timeout: 20 * 60 * 1000 },
});