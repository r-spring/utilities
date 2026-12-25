'use strict';
// A stand-in for gcloud covering only the calls the extension makes. State lives in
// $FAKE_GCLOUD_DIR, laid out like a real gcloud config dir: active_config, configurations/,
// application_default_credentials.json. Every call is appended to calls.log as one JSON line.
const fs = require('node:fs');
const path = require('node:path');

const dir = process.env.FAKE_GCLOUD_DIR;
if (!dir) {
  process.stderr.write('FAKE_GCLOUD_DIR is not set\n');
  process.exit(2);
}
const args = process.argv.slice(2);
fs.appendFileSync(
  path.join(dir, 'calls.log'),
  `${JSON.stringify({ args, gac: process.env.GOOGLE_APPLICATION_CREDENTIALS ?? null, config: process.env.CLOUDSDK_ACTIVE_CONFIG_NAME ?? null, quota: process.env.GOOGLE_CLOUD_QUOTA_PROJECT ?? null })}\n`,
);

const cfgPath = (name) => path.join(dir, 'configurations', `config_${name}`);
const readCfg = (name) => JSON.parse(fs.readFileSync(cfgPath(name), 'utf8'));
const active = () => process.env.CLOUDSDK_ACTIVE_CONFIG_NAME || fs.readFileSync(path.join(dir, 'active_config'), 'utf8').trim();
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const is = (...words) => words.every((w, i) => args[i] === w);
const adc = path.join(dir, 'application_default_credentials.json');
const readJson = (name, fallback) => (fs.existsSync(path.join(dir, name)) ? JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) : fallback);
const writeJson = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
/** Accounts with a stored sign-in, and per account 'expired' or 'network' when its credentials do not work. */
const signedIn = () => readJson('accounts.json', ['a@example.com', 'b@example.com', 'c@example.com']);
const states = () => readJson('auth-state.json', {});
const fail = (text) => { process.stderr.write(`${text}\n`); process.exit(1); };

if (is('auth', 'list')) {
  process.stdout.write(JSON.stringify(signedIn().map(account => ({ account }))));
} else if (is('auth', 'revoke')) {
  // Measured on gcloud 592: the active configuration loses its account before Google is contacted, unless
  // core/account is overridden, and a connection error quotes the request with the refresh token in it.
  const account = args[2];
  const current = active();
  if (!process.env.CLOUDSDK_CORE_ACCOUNT && readCfg(current).account === account) fs.writeFileSync(cfgPath(current), JSON.stringify({ ...readCfg(current), account: undefined }));
  if (!signedIn().includes(account)) fail(`ERROR: (gcloud.auth.revoke) Invalid value for [accounts]: ${account}`);
  if (states()[account] === 'network') fail('ERROR: (gcloud.auth.revoke) Max retries exceeded with url: /revoke?token=secret-refresh-token (Caused by ProxyError)');
  writeJson('accounts.json', signedIn().filter(a => a !== account));
} else if (is('config', 'config-helper')) {
  const state = states()[flag('account')];
  if (state) fail(state === 'expired' ? 'invalid_grant: revoked' : 'network timeout');
  process.stdout.write(new Date(Date.now() + 3600000).toISOString());
} else if (is('auth', 'application-default', 'print-access-token')) {
  const file = process.env.GOOGLE_APPLICATION_CREDENTIALS || adc;
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (saved.expired) { process.stderr.write('invalid_grant: expired'); process.exit(1); }
  process.stdout.write('fake.' + Buffer.from(saved.account || 'b@example.com').toString('base64'));
} else if (is('auth', 'login')) {
  // Without an account on the command line, next-login.json says who is chosen in the browser; nobody means it was closed.
  const account = args[2]?.startsWith('--') ? readJson('next-login.json', null) : args[2];
  if (!account) fail('ERROR: (gcloud.auth.login) There was a problem with web authentication.');
  if (!args.includes('--no-activate')) fs.writeFileSync(cfgPath(active()), JSON.stringify({ ...readCfg(active()), account }));
  fs.writeFileSync(adc, JSON.stringify({ type: 'authorized_user', account, client_id: 'fake', refresh_token: `token-for-${account}` }));
  writeJson('auth-state.json', { ...states(), [account]: undefined });
  writeJson('accounts.json', [...new Set([...signedIn(), account])]);
  process.stdout.write('Credentials saved.\n');
} else if (is('config', 'configurations', 'list')) {
  const current = fs.readFileSync(path.join(dir, 'active_config'), 'utf8').trim();
  const names = fs.readdirSync(path.join(dir, 'configurations')).filter((f) => f.startsWith('config_')).map((f) => f.slice(7));
  const out = names.sort().map((name) => {
    const c = readCfg(name);
    return { name, is_active: name === current, properties: { core: { account: c.account, project: c.project } } };
  });
  process.stdout.write(JSON.stringify(out));
} else if (is('info')) {
  process.stdout.write(`${dir}\n`);
} else if (is('config', 'configurations', 'create')) {
  if (fs.existsSync(cfgPath(args[3]))) fail(`ERROR: (gcloud.config.configurations.create) Cannot create configuration [${args[3]}], it already exists.`);
  fs.writeFileSync(cfgPath(args[3]), '{}');
  if (!args.includes('--no-activate')) fs.writeFileSync(path.join(dir, 'active_config'), args[3]);
} else if (is('config', 'configurations', 'activate')) {
  fs.writeFileSync(path.join(dir, 'active_config'), args[3]);
} else if (is('config', 'configurations', 'delete')) {
  const names = args.slice(3).filter((a) => !a.startsWith('--'));
  if (names.includes(active())) fail(`ERROR: (gcloud.config.configurations.delete) Deleting named configuration failed because configuration [${active()}] is set as active.`);
  for (const name of names) fs.rmSync(cfgPath(name));
} else if (is('config', 'unset', 'account')) {
  const name = flag('configuration') || active();
  fs.writeFileSync(cfgPath(name), JSON.stringify({ ...readCfg(name), account: undefined }));
} else if (is('config', 'set', 'project')) {
  const name = flag('configuration') || active();
  fs.writeFileSync(cfgPath(name), JSON.stringify({ ...readCfg(name), project: args[3] }));
} else if (is('projects', 'list')) {
  // Like real gcloud: every authenticated call rewrites the token caches.
  fs.writeFileSync(path.join(dir, 'access_tokens.db'), String(Date.now()));
  fs.writeFileSync(path.join(dir, 'credentials.db'), String(Date.now()));
  process.stdout.write(JSON.stringify([{ projectId: 'alpha-1', name: 'Alpha' }, { projectId: 'beta-2', name: 'Beta' }]));
} else if (is('auth', 'application-default', 'login')) {
  fs.writeFileSync(adc, JSON.stringify({ type: 'authorized_user', client_id: 'fake', refresh_token: `token-for-${active()}` }));
  process.stdout.write('Credentials saved.\n');
} else if (is('auth', 'application-default', 'set-quota-project')) {
  // Like real gcloud: it edits the shared file of whatever directory CLOUDSDK_CONFIG names, after asking Google for permission.
  if (readJson('quota-refused.json', []).includes(args[3])) fail(`ERROR: Cannot add the project "${args[3]}" to application default credentials (ADC) as a quota project`);
  const own = path.join(process.env.CLOUDSDK_CONFIG || dir, 'application_default_credentials.json');
  fs.writeFileSync(own, JSON.stringify({ ...JSON.parse(fs.readFileSync(own, 'utf8')), quota_project_id: args[3] }));
} else if (is('asset', 'search-all-resources')) {
  process.stdout.write(JSON.stringify(readJson(`assets-${flag('scope')?.split('/')[1]}.json`, readJson('assets.json', []))));
} else if (is('services', 'enable')) {
  // nothing to do
} else {
  process.stderr.write(`fake gcloud: unsupported command: ${args.join(' ')}\n`);
  process.exit(2);
}
