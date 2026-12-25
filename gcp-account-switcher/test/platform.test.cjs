'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, winCommandLine } = require('../out/gcloud.js');
const { copyPrivate, saveSignIn } = require('../out/state.js');

test('winCommandLine quotes every argument for cmd.exe /s /c, and the command only when it needs it', () => {
  assert.equal(
    winCommandLine('C:\\Program Files\\gcloud.cmd', ['info', '--format=value(config.paths.global_config_dir)']),
    '/d /v:off /s /c ""C:\\Program Files\\gcloud.cmd" "info" "--format=value(config.paths.global_config_dir)""',
  );
  assert.equal(winCommandLine('C:\\tools\\gcloud.cmd', ['x']), '/d /v:off /s /c "C:\\tools\\gcloud.cmd "x""');
  // A quoted bare name breaks %~dp0 in the batch file it resolves to; see the real cmd.exe test below.
  assert.equal(winCommandLine('gcloud', ['a&b']), '/d /v:off /s /c "gcloud "a&b""');
  assert.equal(winCommandLine('gcloud', ['x'], (c) => `${c} || pause`), '/d /v:off /s /c "gcloud "x" || pause"');
});

test('winCommandLine refuses characters cmd.exe expands inside quotes', () => {
  for (const bad of ['a"b', '%PATH%', 'a!b', 'a\nb']) assert.throws(() => winCommandLine('gcloud', [bad]), /refusing/);
  assert.throws(() => winCommandLine('gcl%oud', ['x']), /refusing/);
});

test('a bare command found on PATH keeps %~dp0 pointing at its own directory', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-switcher-path-'));
  const { PATH } = process.env;
  const cwd = process.cwd();
  try {
    fs.writeFileSync(path.join(dir, 'echo-dp0.cmd'), '@echo %~dp0\r\n');
    process.env.PATH = `${dir};${PATH}`;
    process.chdir(os.homedir());
    assert.equal((await run('echo-dp0', [])).trim(), `${dir}\\`);
  } finally {
    process.env.PATH = PATH;
    process.chdir(cwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('copyPrivate writes the copy with mode 0600 and replaces an existing file', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-switcher-'));
  try {
    const src = path.join(dir, 'src.json');
    const dest = path.join(dir, 'nested', 'adc-x.json');
    fs.writeFileSync(src, '{"a":1}', { mode: 0o644 });
    copyPrivate(src, dest);
    assert.equal(fs.readFileSync(dest, 'utf8'), '{"a":1}');
    assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
    fs.writeFileSync(src, '{"a":2}');
    copyPrivate(src, dest);
    assert.equal(fs.readFileSync(dest, 'utf8'), '{"a":2}');
    assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['adc-x.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveSignIn changes who pays and nothing else, also in place', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-switcher-'));
  try {
    const file = path.join(dir, 'adc-x.json');
    const signIn = { type: 'authorized_user', account: '', client_id: 'x', refresh_token: 'r', universe_domain: 'googleapis.com' };
    fs.writeFileSync(file, JSON.stringify({ ...signIn, quota_project_id: 'old' }));
    saveSignIn(file, file, 'new');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...signIn, quota_project_id: 'new' });
    saveSignIn(file, file);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), signIn);
    assert.deepEqual(fs.readdirSync(dir), ['adc-x.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
