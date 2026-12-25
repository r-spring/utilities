import { defineConfig } from '@vscode/test-cli';

// The JavaScript workflow (.github/workflows/decompilator-js.yml): the packaged extension, unpacked
// from the .vsix into DECOMPILATOR_IT_JS_EXTENSION, in a real VS Code.
export default defineConfig({
  files: 'out/exthost-js/**/*.test.js',
  version: 'stable',
  extensionDevelopmentPath: process.env.DECOMPILATOR_IT_JS_EXTENSION ?? '',
  launchArgs: ['--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
  env: {
    DECOMPILATOR_IT_JS_EXTENSION: process.env.DECOMPILATOR_IT_JS_EXTENSION ?? '',
    DECOMPILATOR_IT_JS_FIXTURES: process.env.DECOMPILATOR_IT_JS_FIXTURES ?? '',
  },
  mocha: { ui: 'bdd', timeout: 10 * 60 * 1000 },
});
