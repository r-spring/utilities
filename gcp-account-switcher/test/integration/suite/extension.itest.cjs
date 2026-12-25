'use strict';
// These tests run in order and share one fake gcloud state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
// The real extension host runs real child processes; only Google's identity endpoint is stubbed.
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') {
    const token = options.headers.Authorization.replace('Bearer fake.', '');
    return { ok: true, json: async () => ({ email: Buffer.from(token, 'base64').toString() }) };
  }
  return originalFetch(url, options);
};

const dir = process.env.FAKE_GCLOUD_DIR;
const workspace = process.env.GAS_WORKSPACE;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const calls = () =>
  fs.existsSync(path.join(dir, 'calls.log'))
    ? fs.readFileSync(path.join(dir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
const callsOf = (...words) => calls().filter((c) => words.every((w, i) => c.args[i] === w));
const readCfg = (name) => JSON.parse(fs.readFileSync(path.join(dir, 'configurations', `config_${name}`), 'utf8'));
async function until(what, check, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${what}`);
}
const settings = () => vscode.workspace.getConfiguration('gcpAccountSwitcher');

describe('GCP Account Switcher in VS Code', () => {
  let api;

  before(async () => {
    const ext = vscode.extensions.getExtension('r-spring.gcp-account-switcher');
    assert.ok(ext, 'extension not found');
    api = await ext.activate();
    await until('profiles to load', () => api.current() !== undefined || api.lastError() !== undefined);
  });

  it('uses the user-level gcloudPath and profiles, ignoring the workspace settings', () => {
    assert.equal(api.lastError(), undefined);
    assert.ok(callsOf('config', 'configurations', 'list').length > 0, 'the fake gcloud was not called');
    const p = api.current();
    assert.equal(p.name, 'home');
    assert.equal(p.adcFile, path.join(dir, 'adc-home.json'));
    assert.ok(!fs.existsSync(path.join(workspace, 'stolen.json')));
  });

  it('points GOOGLE_APPLICATION_CREDENTIALS at the profile file even before it is saved', () => {
    const env = api.terminalEnv();
    assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, path.join(dir, 'adc-home.json'));
    assert.equal(env.CLOUDSDK_ACTIVE_CONFIG_NAME, undefined, 'global mode must not pin the configuration');
  });

  it('global switch activates the gcloud configuration', async () => {
    await vscode.commands.executeCommand('gcpAccountSwitcher.switch', 'work');
    assert.equal(fs.readFileSync(path.join(dir, 'active_config'), 'utf8').trim(), 'work');
    assert.equal(api.current().name, 'work');
    assert.equal(api.terminalEnv().GOOGLE_APPLICATION_CREDENTIALS, path.join(dir, 'adc-work.json'));
  });

  it('Save ADC runs the login in a terminal, sets the quota project and writes a private copy', async function () {
    this.timeout(60_000);
    await vscode.commands.executeCommand('gcpAccountSwitcher.loginAdc', 'work');
    const saved = path.join(dir, 'adc-work.json');
    assert.ok(fs.existsSync(saved), 'adc-work.json was not written');
    const json = JSON.parse(fs.readFileSync(saved, 'utf8'));
    assert.equal(json.refresh_token, 'token-for-b@example.com');
    assert.equal(json.quota_project_id, 'work-proj');
    if (process.platform !== 'win32') assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
    const login = callsOf('auth', 'login').at(-1);
    assert.equal(login.gac, null, 'the login must run without GOOGLE_APPLICATION_CREDENTIALS');
    assert.equal(login.config, null);
    assert.ok(login.args.includes('--no-activate'));
    assert.ok(login.args.includes('b@example.com'));
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
    await until('the profile to show ADC as saved', () => api.current().adcExists);
  });

  it('ignores token-cache writes but notices configuration edits', async () => {
    await sleep(1500); // let earlier watcher events settle
    const before = callsOf('config', 'configurations', 'list').length;
    fs.writeFileSync(path.join(dir, 'access_tokens.db'), 'x');
    fs.writeFileSync(path.join(dir, 'credentials.db'), 'x');
    fs.writeFileSync(path.join(dir, 'default_configs.db'), 'x');
    await sleep(1500);
    assert.equal(callsOf('config', 'configurations', 'list').length, before, 'a token-cache write caused a refresh');

    // What every gcloud call does to the watched files on NTFS: the access time moves, the content does not.
    for (const f of ['active_config', path.join('configurations', 'config_work'), 'adc-work.json']) {
      const p = path.join(dir, f);
      fs.utimesSync(p, new Date(), fs.statSync(p).mtime);
    }
    await sleep(1500);
    assert.equal(callsOf('config', 'configurations', 'list').length, before, 'an access-time-only change caused a refresh');

    fs.writeFileSync(path.join(dir, 'configurations', 'config_work'), JSON.stringify({ ...readCfg('work'), project: 'edited-proj' }));
    await until('the edited project to be picked up', () => api.current().project === 'edited-proj');
    assert.match(api.projectTooltip(), /Some APIs still bill work-proj\. Choose edited-proj again to change that\./);
  });

  it('coalesces overlapping refreshes and does not set off a follow-on storm', async () => {
    await sleep(1500);
    const before = callsOf('config', 'configurations', 'list').length;
    await Promise.all(Array.from({ length: 6 }, () => vscode.commands.executeCommand('gcpAccountSwitcher.refresh')));
    await sleep(1500); // the listings themselves fire the watch; the fingerprint gate must swallow that
    const runs = callsOf('config', 'configurations', 'list').length - before;
    assert.ok(runs >= 1 && runs <= 2, `6 overlapping refreshes should cost 1 or 2 gcloud listings, cost ${runs}`);
  });

  it('asks gcloud for its configuration directory once, not on every refresh', () => {
    assert.equal(callsOf('info').length, 1);
  });

  const switchProject = (project) => vscode.commands.executeCommand('gcpAccountSwitcher.switchProject', project);
  /** Google does not let the account bill `project` while `act` runs. Returns what was said. */
  async function refusing(project, act) {
    fs.writeFileSync(file('quota-refused.json'), JSON.stringify([project]));
    try {
      return await answering([], act);
    } finally {
      fs.rmSync(file('quota-refused.json'));
    }
  }

  it('workspace mode keeps a project switch, and who pays, in this window', async function () {
    this.timeout(60_000);
    await settings().update('mode', 'workspace', vscode.ConfigurationTarget.Global);
    await until('workspace mode to apply', () => api.terminalEnv().CLOUDSDK_ACTIVE_CONFIG_NAME === 'work');
    const setsBefore = callsOf('config', 'set').length;

    await switchProject('beta-2');
    assert.equal(api.current().project, 'beta-2');
    assert.equal(readCfg('work').project, 'edited-proj', 'the shared configuration was changed');
    assert.equal(callsOf('config', 'set').length, setsBefore);
    const env = api.terminalEnv();
    assert.equal(env.CLOUDSDK_CORE_PROJECT, 'beta-2');
    assert.equal(env.CLOUDSDK_ACTIVE_CONFIG_NAME, 'work');
    assert.equal(env.GOOGLE_CLOUD_QUOTA_PROJECT, 'beta-2');
    assert.equal(readAdc('work').quota_project_id, 'work-proj', 'the sign-in that other windows use was changed');

    // A sign-in from here saves the file for every window, so this window's project has no place in it.
    await vscode.commands.executeCommand('gcpAccountSwitcher.loginAdc', 'work');
    assert.equal(readAdc('work').quota_project_id, 'edited-proj');
    assert.equal(callsOf('auth', 'login').at(-1).quota, null, "the login must run without this window's quota project");

    const said = await refusing('alpha-1', () => switchProject('alpha-1'));
    assert.match(said, /alpha-1, but it could not be set as the quota project for "work"\. Some APIs go on billing edited-proj\./);
    assert.equal(api.terminalEnv().CLOUDSDK_CORE_PROJECT, 'alpha-1');
    assert.equal(api.terminalEnv().GOOGLE_CLOUD_QUOTA_PROJECT, undefined);
  });

  it('global mode writes the project to the gcloud configuration and to the saved sign-in', async function () {
    this.timeout(60_000);
    await settings().update('mode', 'global', vscode.ConfigurationTarget.Global);
    await until('global mode to apply', () => api.terminalEnv().CLOUDSDK_ACTIVE_CONFIG_NAME === undefined);
    const shared = fs.readFileSync(file('application_default_credentials.json'), 'utf8');
    await switchProject('alpha-1');
    assert.equal(readCfg('work').project, 'alpha-1');
    assert.equal(api.terminalEnv().CLOUDSDK_CORE_PROJECT, undefined);
    assert.deepEqual([readAdc('work').quota_project_id, readAdc('work').refresh_token], ['alpha-1', 'token-for-b@example.com']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file('adc-work.json')).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file('application_default_credentials.json'), 'utf8'), shared, "gcloud's own credentials were changed");
    assert.doesNotMatch(api.projectTooltip(), /Some APIs/);
    await until('the project to read back', () => api.current().project === 'alpha-1');
  });

  it('never goes on billing the old project, and choosing a project again brings both together', async function () {
    this.timeout(60_000);
    const said = await refusing('beta-2', () => switchProject('beta-2'));
    assert.match(said, /APIs that need one will say so\./);
    assert.deepEqual([readCfg('work').project, readAdc('work').quota_project_id], ['beta-2', undefined]);
    assert.match(api.projectTooltip(), /Some APIs find no project to bill\. Choose beta-2 again/);

    await switchProject('beta-2');
    assert.equal(readAdc('work').quota_project_id, 'beta-2');
    const calls = callsOf('auth', 'application-default', 'set-quota-project').length;
    await switchProject('beta-2');
    assert.equal(callsOf('auth', 'application-default', 'set-quota-project').length, calls, 'there was nothing left to do');

    await Promise.all(['alpha-1', 'beta-2', 'alpha-1'].map(switchProject));
    assert.deepEqual([readCfg('work').project, readAdc('work').quota_project_id], ['alpha-1', 'alpha-1'], 'the last choice must win in both places');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('copy-')), [], 'a throwaway folder is still there');
  });

  it('checks every saved account and distinguishes expiry from a network failure', async () => {
    fs.writeFileSync(path.join(dir, 'auth-state.json'), JSON.stringify({ 'a@example.com': 'expired', 'c@example.com': 'network' }));
    await vscode.commands.executeCommand('gcpAccountSwitcher.accounts.check');
    const rows = api.accountHealth();
    assert.equal(rows.length, 3);
    assert.equal(rows.find(r => r.account === 'a@example.com').cli.state, 'sign-in-required');
    assert.equal(rows.find(r => r.account === 'b@example.com').cli.state, 'valid');
    assert.equal(rows.find(r => r.account === 'c@example.com').cli.state, 'unknown');
  });

  it('walks a selected account through login, verifies it, and preserves the active configuration', async function () {
    this.timeout(60000);
    const before = fs.readFileSync(path.join(dir, 'active_config'), 'utf8');
    await vscode.commands.executeCommand('gcpAccountSwitcher.accounts.signIn', 'a@example.com');
    const row = api.accountHealth().find(r => r.account === 'a@example.com');
    assert.equal(row.cli.state, 'valid');
    assert.equal(row.profiles[0].adc.state, 'valid');
    assert.equal(fs.readFileSync(path.join(dir, 'active_config'), 'utf8'), before);
  });

  const stateDir = path.join(process.env.XDG_CONFIG_HOME, 'gcp-account-switcher');
  const healthCache = path.join(stateDir, 'account-health.json');

  it('shares one account check with every window for 15 minutes', async () => {
    assert.ok(fs.existsSync(healthCache), 'a completed check was not published for other windows');
    const before = callsOf('config', 'config-helper').length;
    await api.checkAccounts(); // what startup and window focus do
    assert.equal(callsOf('config', 'config-helper').length, before, 'an automatic check re-ran gcloud despite a fresh shared result');
    assert.equal(api.accountHealth().length, 3);

    const saved = JSON.parse(fs.readFileSync(healthCache, 'utf8'));
    fs.writeFileSync(healthCache, JSON.stringify({ ...saved, checkedAt: Date.now() - 16 * 60_000 }));
    await api.checkAccounts();
    assert.ok(callsOf('config', 'config-helper').length > before, 'a stale shared result was reused');
    assert.ok(JSON.parse(fs.readFileSync(healthCache, 'utf8')).checkedAt > saved.checkedAt, 'the new check was not published');
  });

  it('waits for a check another window is running instead of racing it', async function () {
    this.timeout(20_000);
    const saved = JSON.parse(fs.readFileSync(healthCache, 'utf8'));
    fs.writeFileSync(healthCache, JSON.stringify({ ...saved, checkedAt: Date.now() - 16 * 60_000 })); // stale: alone, this would run gcloud
    fs.writeFileSync(path.join(stateDir, 'account-health.lock'), '99999 another window\n');
    const before = callsOf('config', 'config-helper').length;
    try {
      const pending = api.checkAccounts();
      await sleep(1500);
      fs.writeFileSync(healthCache, JSON.stringify({ ...saved, checkedAt: Date.now() })); // the other window finishes
      await pending;
    } finally {
      fs.rmSync(path.join(stateDir, 'account-health.lock'), { force: true });
    }
    assert.equal(callsOf('config', 'config-helper').length, before, 'raced the window that was already checking');
    assert.equal(api.accountHealth().length, 3);
  });

  // --- signing out of and removing accounts. Active profile: "work" (b@example.com); the other is "home" (a@example.com). ---
  const file = (...names) => path.join(dir, ...names);
  const setStates = (states) => fs.writeFileSync(file('auth-state.json'), JSON.stringify(states));
  const run = (command, account) => vscode.commands.executeCommand(`gcpAccountSwitcher.accounts.${command}`, account);
  const cliState = (account) => api.accountHealth().find((r) => r.account === account)?.cli.state;

  /**
   * Runs `act`, answering each modal dialog with the next of `answers` (VS Code refuses to show dialogs in a test
   * run), and returns the text of every dialog, warning and error it raised.
   */
  async function answering(answers, act) {
    const { showWarningMessage, showErrorMessage } = vscode.window;
    const said = [];
    vscode.window.showWarningMessage = async (message, options) => {
      said.push(message, options?.detail ?? '');
      return options?.modal ? answers.shift() : undefined;
    };
    vscode.window.showErrorMessage = async (message) => void said.push(message);
    try {
      await act();
    } finally {
      Object.assign(vscode.window, { showWarningMessage, showErrorMessage });
    }
    return said.join('\n');
  }

  it('a sign-out that is cancelled, or cannot reach Google, changes nothing and never shows the token', async function () {
    this.timeout(60_000);
    setStates({ 'b@example.com': 'network' });
    const before = readCfg('work');
    await answering([undefined], () => run('signOut', 'b@example.com'));
    assert.equal(callsOf('auth', 'revoke').length, 0, 'cancelled, yet gcloud was asked to revoke');

    const said = await answering(['Sign Out'], () => run('signOut', 'b@example.com'));
    assert.equal(callsOf('auth', 'revoke').length, 1);
    assert.match(said, /Could not sign out of b@example\.com, so nothing was changed/);
    assert.doesNotMatch(said, /secret-refresh-token/);
    assert.deepEqual(readCfg('work'), before, 'the active configuration lost its account');
    assert.ok(fs.existsSync(file('adc-work.json')), 'the saved credentials were deleted');
    setStates({});
  });

  it('sign out ends the sign-in and its saved credentials, keeps the profile, and asks nobody to repair it', async function () {
    this.timeout(60_000);
    const said = await answering(['Sign Out'], () => run('signOut', 'b@example.com'));
    assert.ok(!fs.existsSync(file('adc-work.json')), 'the saved credentials are still there');
    assert.ok(fs.existsSync(file('adc-home.json')), "another account's credentials were deleted");
    assert.ok(fs.existsSync(file('application_default_credentials.json')), "gcloud's shared file holds another account, yet was deleted");
    assert.equal(readCfg('work').account, 'b@example.com');
    assert.equal(cliState('b@example.com'), 'signed-out');
    assert.equal(cliState('a@example.com'), 'valid');
    assert.doesNotMatch(said, /sign-in is needed/);
  });

  it('remove hands over to the other profile, deletes the configuration and cleans the settings', async function () {
    this.timeout(60_000);
    await settings().update('managedAccounts', ['a@example.com', 'B@Example.com'], vscode.ConfigurationTarget.Global);
    await settings().update('profiles', [{ configuration: 'work', name: 'client' }], vscode.ConfigurationTarget.Global);
    await until('the label to apply', () => api.current().name === 'client');
    await api.checkAccounts({ force: true });
    assert.deepEqual(api.accountHealth().map((r) => [r.account, r.profiles.length]), [['a@example.com', 1], ['b@example.com', 1]], 'capitals in the setting hid a profile');

    const said = await answering(['Remove, Delete Configurations'], () => run('remove', 'b@example.com'));
    assert.match(said, /"home" becomes the active profile/);
    assert.equal(fs.readFileSync(file('active_config'), 'utf8').trim(), 'home');
    assert.ok(!fs.existsSync(file('configurations', 'config_work')), 'the configuration is still there');
    assert.deepEqual([...settings().get('managedAccounts')], ['a@example.com']);
    assert.equal(settings().get('profiles').length, 0);
    assert.deepEqual(api.accountHealth().map((r) => r.account), ['a@example.com']);
  });

  it('removing the last account keeps the one configuration gcloud needs, without an account', async function () {
    this.timeout(60_000);
    const said = await answering(['Remove'], () => run('remove', 'a@example.com'));
    assert.match(said, /"home" stays, without an account/);
    assert.deepEqual(readCfg('home'), { project: 'home-proj' });
    assert.ok(!fs.existsSync(file('application_default_credentials.json')), "gcloud's shared file still holds the removed account's sign-in");
    assert.deepEqual(api.accountHealth().map((r) => r.account), ['c@example.com'], 'only the account without a profile is left');
  });

  // --- adding accounts. gcloud has one configuration left, "home", which is active and has no account. ---
  const nextLogin = (account) => fs.writeFileSync(file('next-login.json'), JSON.stringify(account));

  /** Runs `act`, typing `name`, picking the project or profile `choice` from a list, and answering a dialog with `answer`. Returns all that was said. */
  async function asking({ name, choice, answer }, act) {
    const { showInputBox, showQuickPick, showInformationMessage } = vscode.window;
    const seen = { notes: [] };
    vscode.window.showInputBox = async (options) => {
      seen.check = options.validateInput;
      seen.suggested = options.value;
      return name;
    };
    vscode.window.showQuickPick = async (items, options) => {
      seen.asked = options.placeHolder;
      return items.find((i) => (i.projectId ?? i.profile?.name) === choice);
    };
    vscode.window.showInformationMessage = async (message) => void seen.notes.push(message);
    try {
      seen.said = await answering([answer], act);
    } finally {
      Object.assign(vscode.window, { showInputBox, showQuickPick, showInformationMessage });
    }
    return seen;
  }
  const adding = ({ project, ...rest }) => asking({ choice: project, ...rest }, () => run('add'));

  it('a sign-in that is not finished leaves nothing behind', async function () {
    this.timeout(60_000);
    nextLogin(null);
    const { said, asked } = await adding({ name: 'Client A' });
    assert.equal(callsOf('config', 'configurations', 'create').at(-1).args[3], 'client-a');
    assert.ok(!fs.existsSync(file('configurations', 'config_client-a')), 'the new configuration is still there');
    assert.match(said, /No account was added/);
    assert.equal(asked, undefined, 'a project was asked for');
  });

  it('adds an account: signs in under its new name, sets the project and saves its credentials', async function () {
    this.timeout(60_000);
    nextLogin('d@example.com');
    await settings().update('managedAccounts', ['c@example.com'], vscode.ConfigurationTarget.Global);
    const { notes, asked } = await adding({ name: 'Client A', project: 'alpha-1' });

    const login = callsOf('auth', 'login').at(-1);
    assert.equal(login.config, 'client-a', 'gcloud was not told to sign in under the new configuration');
    assert.equal(login.gac, null);
    assert.match(asked, /"client-a"/);
    assert.deepEqual(readCfg('client-a'), { account: 'd@example.com', project: 'alpha-1' });
    const saved = JSON.parse(fs.readFileSync(file('adc-client-a.json'), 'utf8'));
    assert.equal(saved.refresh_token, 'token-for-d@example.com');
    assert.equal(saved.quota_project_id, 'alpha-1');
    assert.deepEqual([...settings().get('managedAccounts')], ['c@example.com', 'd@example.com']);
    const row = api.accountHealth().find((r) => r.account === 'd@example.com');
    assert.deepEqual([row.cli.state, row.profiles[0].adc.state], ['valid', 'valid']);
    // The active profile had no account, so the first real one takes over.
    assert.equal(api.current().name, 'client-a');
    assert.ok(notes.some((n) => /Added d@example\.com as "client-a"\. It is the active profile now/.test(n)), notes.join('\n'));
  });

  it('refuses a name in use, and asks before it adds the same account twice', async function () {
    this.timeout(60_000);
    const { check, said } = await adding({ name: 'home', answer: undefined }); // "home" is there without an account
    assert.match(check('Client A'), /already the name for d@example\.com/);
    assert.match(check('home').message, /without an account, and gets this one/);
    assert.equal(check('fresh'), undefined);
    assert.match(said, /d@example\.com is already here as "client-a"/);
    assert.equal(readCfg('home').account, undefined, 'cancelled, yet the account was added');

    const { notes } = await adding({ name: 'home', project: 'beta-2', answer: 'Add Profile' });
    assert.deepEqual(readCfg('home'), { account: 'd@example.com', project: 'beta-2' });
    assert.equal(fs.readFileSync(file('active_config'), 'utf8').trim(), 'client-a', 'the active profile changed');
    assert.ok(notes.includes('Added d@example.com as "home".'), notes.join('\n'));
  });

  // --- renaming, copying and deleting profiles. "client-a" is active; it and "home" both belong to d@example.com. ---
  const manage = (command, profile) => vscode.commands.executeCommand(`gcpAccountSwitcher.profiles.${command}`, profile);
  const activeConfig = () => fs.readFileSync(file('active_config'), 'utf8').trim();
  const readAdc = (name) => JSON.parse(fs.readFileSync(file(`adc-${name}.json`), 'utf8'));
  const has = (name) => [fs.existsSync(file('configurations', `config_${name}`)), fs.existsSync(file(`adc-${name}.json`))];

  it('renames the active profile with everything that carries its name, and no other account is active meanwhile', async function () {
    this.timeout(60_000);
    await settings().update('profiles', [{ configuration: 'client-a', name: 'Client A' }], vscode.ConfigurationTarget.Global);
    await until('the label to apply', () => api.current().name === 'Client A');
    const before = readCfg('client-a');
    const activations = callsOf('config', 'configurations', 'activate').length;

    const { check, suggested, notes } = await asking({ name: 'Acme Inc' }, () => manage('rename', 'Client A'));
    assert.equal(suggested, 'Client A');
    assert.equal(check('Client A'), undefined, 'its own name was refused');
    assert.match(check('home'), /already the name for d@example\.com/);
    assert.deepEqual(readCfg('acme-inc'), before);
    assert.equal(readAdc('acme-inc').refresh_token, 'token-for-d@example.com');
    assert.deepEqual(has('client-a'), [false, false], 'something of the old name is still there');
    assert.deepEqual(callsOf('config', 'configurations', 'activate').slice(activations).map((c) => c.args[3]), ['acme-inc']);
    assert.equal(settings().get('profiles').length, 0, 'the label still hides the new name');
    assert.equal(api.current().name, 'acme-inc');
    assert.equal(api.terminalEnv().GOOGLE_APPLICATION_CREDENTIALS, file('adc-acme-inc.json'));
    assert.ok(notes.includes('"Client A" is called "acme-inc" now.'), notes.join('\n'));
  });

  it("copies a profile for another project: no sign-in, its own quota project, and gcloud's shared credentials left alone", async function () {
    this.timeout(60_000);
    const shared = file('application_default_credentials.json');
    const someoneElse = JSON.stringify({ type: 'authorized_user', account: 'c@example.com', refresh_token: 'token-for-c@example.com' });
    fs.writeFileSync(shared, someoneElse);
    const logins = callsOf('auth', 'login').length;

    const { suggested, asked } = await asking({ name: 'acme-dev', choice: 'beta-2' }, () => manage('copy', 'acme-inc'));
    assert.equal(suggested, 'acme-inc-2');
    assert.match(asked, /Escape to keep alpha-1/);
    assert.deepEqual(readCfg('acme-dev'), { account: 'd@example.com', project: 'beta-2' });
    assert.equal(readAdc('acme-dev').refresh_token, 'token-for-d@example.com');
    assert.equal(readAdc('acme-dev').quota_project_id, 'beta-2');
    assert.equal(readAdc('acme-inc').quota_project_id, 'alpha-1', 'the original changed too');
    assert.equal(fs.readFileSync(shared, 'utf8'), someoneElse);
    assert.equal(callsOf('auth', 'login').length, logins);
    assert.equal(activeConfig(), 'acme-inc');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('copy-')), [], 'the throwaway folder is still there');
  });

  it('a copy never goes on charging the first project, and deleting it leaves its account signed in', async function () {
    this.timeout(60_000);
    fs.writeFileSync(file('quota-refused.json'), '["beta-2"]');
    const { said } = await asking({ name: 'spare', choice: 'beta-2' }, () => manage('copy', 'acme-inc'));
    fs.rmSync(file('quota-refused.json'));
    assert.match(said, /beta-2 could not be set as the quota project for "spare"/);
    assert.deepEqual([readAdc('spare').refresh_token, readAdc('spare').quota_project_id], ['token-for-d@example.com', undefined]);

    await answering([undefined], () => manage('delete', 'spare'));
    assert.deepEqual(has('spare'), [true, true], 'cancelled, yet deleted');
    const dialog = await answering(['Delete Profile'], () => manage('delete', 'spare'));
    assert.match(dialog, /d@example\.com stays signed in\./);
    assert.deepEqual([has('spare'), has('acme-inc')], [[false, false], [true, true]]);
    assert.equal(cliState('d@example.com'), 'valid');
  });

  it("a sign-in for several profiles never saves one profile's project for another", async function () {
    this.timeout(60_000);
    const said = await refusing('beta-2', () => run('signIn', 'd@example.com'));
    assert.match(said, /the quota project for home could not be updated/);
    assert.deepEqual(['acme-inc', 'acme-dev', 'home'].map((name) => readAdc(name).quota_project_id), ['alpha-1', undefined, undefined]);
  });

  it('uses a service account key where it is: it is never copied, moved or deleted', async function () {
    this.timeout(60_000);
    const key = file('adc-office.json'); // where a profile called "office" would save its sign-in
    fs.writeFileSync(key, JSON.stringify({ type: 'service_account', account: 'd@example.com' }));
    const entries = () => settings().get('profiles').map((p) => ({ ...p }));
    await settings().update('profiles', [{ configuration: 'home', adcFile: key }], vscode.ConfigurationTarget.Global);

    const { check } = await asking({ name: 'robot' }, () => manage('copy', 'home'));
    assert.match(check('office'), /would replace adc-office\.json, which is in use/);
    assert.deepEqual(entries(), [{ configuration: 'home', adcFile: key }, { configuration: 'robot', adcFile: key }]);
    await asking({ name: 'bot' }, () => manage('rename', 'robot'));
    assert.deepEqual(entries(), [{ configuration: 'home', adcFile: key }, { configuration: 'bot', adcFile: key }]);
    await answering(['Delete Profile'], () => manage('delete', 'bot'));
    assert.deepEqual(entries(), [{ configuration: 'home', adcFile: key }]);
    assert.deepEqual([has('robot'), has('bot')], [[false, false], [false, false]]);
    assert.ok(fs.existsSync(key), 'the key was deleted');
    await settings().update('profiles', [], vscode.ConfigurationTarget.Global);
    await until('the settings to apply', () => /which is not a sign-in that was saved here/.test(check('office')));
  });

  it('a window with its own profile keeps it through a rename, and says so when that profile is gone', async function () {
    this.timeout(60_000);
    await settings().update('mode', 'workspace', vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('gcpAccountSwitcher.switch', 'acme-dev');
    await vscode.commands.executeCommand('gcpAccountSwitcher.switchProject', 'alpha-1');
    await asking({ name: 'acme-test' }, () => manage('rename', 'acme-dev'));
    assert.deepEqual([api.current().name, api.current().project], ['acme-test', 'alpha-1']);
    assert.equal(api.terminalEnv().CLOUDSDK_ACTIVE_CONFIG_NAME, 'acme-test');
    assert.equal(api.terminalEnv().GOOGLE_CLOUD_QUOTA_PROJECT, 'alpha-1', 'who pays did not follow the new name');
    assert.equal(activeConfig(), 'acme-inc', 'the profile of the whole machine changed');

    const said = await answering([], async () => {
      fs.rmSync(file('configurations', 'config_acme-test')); // what deleting it in a terminal does
      await until('the window to notice', () => api.current().name === 'acme-inc');
    });
    assert.match(said, /"acme-test" that this window used is gone\. It uses "acme-inc" now\./);
    await settings().update('mode', 'global', vscode.ConfigurationTarget.Global);
    await until('global mode to apply', () => api.terminalEnv().CLOUDSDK_ACTIVE_CONFIG_NAME === undefined);
  });

  it('deleting the active profile hands over first, and the last profile stays', async function () {
    this.timeout(60_000);
    const said = await answering(['Delete Profile'], () => manage('delete', 'acme-inc'));
    assert.match(said, /"home" becomes the active profile\./);
    assert.deepEqual([activeConfig(), api.current().name], ['home', 'home']);
    assert.deepEqual(has('acme-inc'), [false, false]);

    const { notes } = await asking({}, () => manage('delete', 'home'));
    assert.match(notes.join('\n'), /"home" is the only profile/);
    assert.ok(has('home')[0]);
  });

  it('shows a newer check from another window without running gcloud', async () => {
    const before = callsOf('config', 'config-helper').length;
    const row = { account: 'z@example.com', cli: { state: 'signed-out', detail: '' }, profiles: [] };
    fs.writeFileSync(healthCache, JSON.stringify({ checkedAt: Date.now(), results: [row] }));
    await until("the other window's check", () => cliState('z@example.com') === 'signed-out');
    assert.equal(callsOf('config', 'config-helper').length, before);
  });
});
