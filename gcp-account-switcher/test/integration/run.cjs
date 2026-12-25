'use strict';
// Runs the extension inside a real VS Code against a fake gcloud, in a throwaway sandbox:
// its own user-data dir, gcloud config dir, XDG_CONFIG_HOME, and a workspace whose
// .vscode/settings.json tries to override the machine-level settings.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

async function main() {
  // Set when this runs from a VS Code terminal; it would make the test instance start as plain Node.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const root = path.resolve(__dirname, '..', '..');
  const sandbox = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'gas-'));
  const gcloudDir = path.join(sandbox, 'gcloud');
  const userData = path.join(sandbox, 'ud');
  const workspace = path.join(sandbox, 'ws');
  const fake = path.join(__dirname, 'fake-gcloud', process.platform === 'win32' ? 'gcloud.cmd' : 'gcloud');

  fs.mkdirSync(path.join(gcloudDir, 'configurations'), { recursive: true });
  fs.writeFileSync(path.join(gcloudDir, 'active_config'), 'home');
  fs.writeFileSync(path.join(gcloudDir, 'configurations', 'config_home'), JSON.stringify({ account: 'a@example.com', project: 'home-proj' }));
  fs.writeFileSync(path.join(gcloudDir, 'configurations', 'config_work'), JSON.stringify({ account: 'b@example.com', project: 'work-proj' }));

  fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(userData, 'User', 'settings.json'),
    JSON.stringify({ 'gcpAccountSwitcher.gcloudPath': fake, 'security.workspace.trust.enabled': false }, null, 2),
  );

  // A hostile repository: if these were honoured, gcloudPath would fail to run and
  // the home profile's credentials would be copied into the repo.
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.vscode', 'settings.json'),
    JSON.stringify({
      'gcpAccountSwitcher.gcloudPath': path.join(workspace, 'evil-gcloud'),
      'gcpAccountSwitcher.profiles': [{ configuration: 'home', adcFile: path.join(workspace, 'stolen.json') }],
    }),
  );

  try {
    await runTests({
      ...(process.env.GAS_VSCODE_EXECUTABLE ? { vscodeExecutablePath: process.env.GAS_VSCODE_EXECUTABLE } : {}),
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'suite', 'index.cjs'),
      launchArgs: [workspace, '--user-data-dir', userData, '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust'],
      extensionTestsEnv: { FAKE_GCLOUD_DIR: gcloudDir, XDG_CONFIG_HOME: path.join(sandbox, 'xdg'), GAS_WORKSPACE: workspace },
    });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
