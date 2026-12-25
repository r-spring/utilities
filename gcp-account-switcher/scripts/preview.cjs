'use strict';
// Takes the README picture: the extension in a real VS Code, against the fake gcloud from the integration tests.
// Every account, project and resource in it is made up. Linux only, inside a virtual screen:
//   xvfb-run -a -s "-screen 0 2400x1600x24" npm run preview
// It writes preview-full.png here; .github/workflows/preview.yml runs it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runTests } = require('@vscode/test-electron');

const root = path.resolve(__dirname, '..');
const PROFILES = [
  { name: 'work', account: 'dana.reed@example.org', project: 'storefront-prod', signedIn: true },
  { name: 'personal', account: 'dana@example.com', project: 'recipe-box', signedIn: true },
  { name: 'client', account: 'dreed@example.net', project: 'client-portal', signedIn: false },
];
/** service, type, collection, names */
const RESOURCES = [
  ['run', 'Service', 'services', ['checkout', 'catalog', 'search', 'image-resizer']],
  ['storage', 'Bucket', '', ['storefront-images', 'storefront-exports', 'storefront-backups']],
  ['secretmanager', 'Secret', 'secrets', ['stripe-key', 'smtp-password', 'session-key', 'maps-key']],
  ['pubsub', 'Topic', 'topics', ['orders', 'refunds', 'stock-changes']],
  ['cloudscheduler', 'Job', 'jobs', ['nightly-export', 'weekly-report']],
  ['artifactregistry', 'Repository', 'repositories', ['containers']],
  ['iam', 'ServiceAccount', 'serviceAccounts', ['deployer', 'checkout', 'catalog']],
  ['firestore', 'Database', 'databases', ['(default)']],
];

async function main() {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-preview-'));
  const at = (...names) => path.join(sandbox, ...names);
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };

  write(at('gcloud', 'active_config'), 'work');
  write(at('gcloud', 'accounts.json'), PROFILES.filter((p) => p.signedIn).map((p) => p.account));
  for (const { name, account, project, signedIn } of PROFILES) {
    write(at('gcloud', 'configurations', `config_${name}`), { account, project });
    if (signedIn) write(at('gcloud', `adc-${name}.json`), { type: 'authorized_user', account, refresh_token: `token-for-${account}` });
  }
  write(at('gcloud', 'assets.json'), RESOURCES.flatMap(([service, type, collection, names]) => names.map((name) => ({
    assetType: `${service}.googleapis.com/${type}`,
    name: `//${service}.googleapis.com/projects/storefront-prod/${collection ? `${collection}/` : ''}${name}`,
    displayName: name,
    location: 'us-west1',
  }))));
  write(at('storefront', 'buckets.py'), [
    'from google.cloud import storage', '', '# Uses the account shown in the status bar.', 'client = storage.Client()', '',
    'for bucket in client.list_buckets():', '    print(bucket.name)', '',
  ].join('\n'));
  write(at('ud', 'User', 'settings.json'), {
    'gcpAccountSwitcher.gcloudPath': path.join(root, 'test', 'integration', 'fake-gcloud', 'gcloud'),
    'chat.disableAIFeatures': true,
    'editor.minimap.enabled': false,
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'window.commandCenter': false,
    'workbench.colorTheme': 'Default Dark Modern',
    'workbench.hover.delay': 60000,
    'workbench.layoutControl.enabled': false,
    'workbench.secondarySideBar.defaultVisibility': 'hidden',
    'workbench.startupEditor': 'none',
    'workbench.tips.enabled': false,
  });

  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'preview-suite.cjs'),
      launchArgs: [at('storefront'), '--user-data-dir', at('ud'), '--disable-extensions', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--disable-gpu', '--force-device-scale-factor=2'],
      extensionTestsEnv: { FAKE_GCLOUD_DIR: at('gcloud'), XDG_CONFIG_HOME: at('xdg'), PREVIEW_FILE: at('storefront', 'buckets.py'), PREVIEW_OUT: path.resolve('preview-full.png') },
    });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
