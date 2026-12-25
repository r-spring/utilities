'use strict';
// Takes the README pictures: the extension in a real VS Code, against the fake gcloud from the integration tests.
// Every account, project and resource in them is made up. Linux only, inside a virtual screen:
//   xvfb-run -a -s "-screen 0 2400x1600x24" npm run preview
// It writes preview/: preview.png and demo.gif for media/, and the single frames. .github/workflows/gcp-account-switcher-preview.yml runs it.
const { execFileSync } = require('node:child_process');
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
/** Two real pixels for each VS Code pixel, and small enough that the text is readable in a README. The title bar is cut off. */
const SIZE = { width: 2040, height: 1240, titleBar: 58 };
/** Where the mouse is in two of the pictures. The camera does not see it, so it is drawn in. */
const POINTER = { '1-work': [195, 1140], '2-menu': [880, 196] };
/** What the switch changed, outlined in the last picture: left, top, right, bottom. */
const CHANGED = [[88, 1126, 446, 1174], [158, 648, 806, 692]];
/** For each project: service, type, collection, names */
const RESOURCES = { 'storefront-prod': [
  ['run', 'Service', 'services', ['checkout', 'catalog', 'search', 'image-resizer']],
  ['storage', 'Bucket', '', ['storefront-images', 'storefront-exports', 'storefront-backups']],
  ['secretmanager', 'Secret', 'secrets', ['stripe-key', 'smtp-password', 'session-key', 'maps-key']],
  ['pubsub', 'Topic', 'topics', ['orders', 'refunds', 'stock-changes']],
  ['cloudscheduler', 'Job', 'jobs', ['nightly-export', 'weekly-report']],
  ['artifactregistry', 'Repository', 'repositories', ['containers']],
  ['iam', 'ServiceAccount', 'serviceAccounts', ['deployer', 'checkout', 'catalog']],
  ['firestore', 'Database', 'databases', ['(default)']],
], 'recipe-box': [
  ['run', 'Service', 'services', ['recipes-api']],
  ['storage', 'Bucket', '', ['recipe-photos', 'grandmas-notebook']],
  ['cloudscheduler', 'Job', 'jobs', ['sunday-meal-plan']],
  ['firestore', 'Database', 'databases', ['(default)']],
] };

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
  for (const [project, resources] of Object.entries(RESOURCES)) {
    write(at('gcloud', `assets-${project}.json`), resources.flatMap(([service, type, collection, names]) => names.map((name) => ({
      assetType: `${service}.googleapis.com/${type}`,
      name: `//${service}.googleapis.com/projects/${project}/${collection ? `${collection}/` : ''}${name}`,
      displayName: name,
      location: 'us-west1',
    }))));
  }
  write(at('storefront', 'buckets.py'), [
    'from google.cloud import storage', '', '# Uses the account shown in the status bar.', 'client = storage.Client()', '',
    'for bucket in client.list_buckets():', '    print(bucket.name)', '',
  ].join('\n'));
  write(at('ud', 'User', 'settings.json'), {
    'gcpAccountSwitcher.gcloudPath': path.join(root, 'test', 'integration', 'fake-gcloud', 'gcloud'),
    'chat.disableAIFeatures': true,
    'editor.minimap.enabled': false,
    'editor.scrollBeyondLastLine': false,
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

  const out = path.resolve('preview');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out);
  try {
    await runTests({
      extensionDevelopmentPath: root,
      extensionTestsPath: path.join(__dirname, 'preview-suite.cjs'),
      launchArgs: [at('storefront'), '--user-data-dir', at('ud'), '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--disable-gpu', '--force-device-scale-factor=2'],
      extensionTestsEnv: { FAKE_GCLOUD_DIR: at('gcloud'), XDG_CONFIG_HOME: at('xdg'), PREVIEW_FILE: at('storefront', 'buckets.py'), PREVIEW_OUT: out, PREVIEW_SIZE: JSON.stringify({ ...SIZE, pointer: POINTER }) },
    });
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
  }

  // The animation: click the cloud, pick the other account, and see what changed.
  const convert = (...args) => execFileSync('convert', args.map(String), { stdio: 'inherit' });
  const frame = (name) => path.join(out, `${name}.png`);
  for (const [name, [x, y]] of Object.entries(POINTER)) {
    convert(frame(name), '-fill', 'white', '-stroke', 'black', '-strokewidth', 2.5, '-draw', `translate ${x},${y} path 'M 0,0 L 0,45 L 10,36 L 17,53 L 26,49 L 19,33 L 33,33 Z'`, frame(name));
  }
  convert(frame('3-personal'), '-fill', 'none', '-stroke', '#f2c152', '-strokewidth', 4, ...CHANGED.flatMap(([l, t, r, b]) => ['-draw', `roundrectangle ${l},${t} ${r},${b} 10,10`]), frame('3-personal'));
  convert('-delay', 200, frame('1-work'), '-delay', 260, frame('2-menu'), '-delay', 420, frame('3-personal'), '-resize', '1360x', '-dither', 'None', '-treedepth', 8, '-colors', 255, '-layers', 'Optimize', '-loop', 0, path.join(out, 'demo.gif'));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
