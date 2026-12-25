'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { profileStateFingerprint } = require('../out/state.js');

// A gcloud config dir as the extension sees it: two configurations, one saved ADC, token caches, logs.
function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-fp-'));
  fs.mkdirSync(path.join(dir, 'configurations'));
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'active_config'), 'home');
  fs.writeFileSync(path.join(dir, 'configurations', 'config_home'), '[core]\naccount = a@example.com\n');
  fs.writeFileSync(path.join(dir, 'configurations', 'config_work'), '[core]\naccount = b@example.com\n');
  fs.writeFileSync(path.join(dir, 'adc-home.json'), '{}');
  fs.writeFileSync(path.join(dir, 'access_tokens.db'), 'x');
  return dir;
}

// A rewrite inside the same millisecond would keep size and mtime; give it a time that cannot collide.
function bump(file) {
  const t = new Date(fs.statSync(file).mtimeMs + 5000);
  fs.utimesSync(file, t, t);
}

test('fingerprint ignores token caches, logs, reads and access-time-only changes', () => {
  const dir = sandbox();
  try {
    const before = profileStateFingerprint(dir);
    fs.writeFileSync(path.join(dir, 'access_tokens.db'), 'y');
    fs.writeFileSync(path.join(dir, 'credentials.db'), 'y');
    fs.writeFileSync(path.join(dir, 'default_configs.db'), 'y');
    fs.writeFileSync(path.join(dir, 'logs', 'today.log'), 'y');
    fs.writeFileSync(path.join(dir, 'adc-work.json.123.tmp'), '{}');
    fs.readFileSync(path.join(dir, 'active_config'));
    fs.readFileSync(path.join(dir, 'configurations', 'config_home'));
    // What reading a file does on NTFS: the access time moves, nothing else.
    for (const f of ['active_config', path.join('configurations', 'config_home'), 'adc-home.json']) {
      const p = path.join(dir, f);
      fs.utimesSync(p, new Date(), fs.statSync(p).mtime);
    }
    assert.equal(profileStateFingerprint(dir), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fingerprint changes when a profile-defining file changes', () => {
  const dir = sandbox();
  try {
    let last = profileStateFingerprint(dir);
    const expectChange = (what, act) => {
      act();
      const now = profileStateFingerprint(dir);
      assert.notEqual(now, last, `${what} was not noticed`);
      last = now;
    };
    expectChange('active configuration switched', () => {
      fs.writeFileSync(path.join(dir, 'active_config'), 'work');
      bump(path.join(dir, 'active_config'));
    });
    expectChange('configuration edited', () => {
      const f = path.join(dir, 'configurations', 'config_work');
      fs.writeFileSync(f, '[core]\naccount = b@example.com\nproject = p\n');
      bump(f);
    });
    expectChange('configuration added', () => fs.writeFileSync(path.join(dir, 'configurations', 'config_new'), ''));
    expectChange('configuration removed', () => fs.rmSync(path.join(dir, 'configurations', 'config_new')));
    expectChange('ADC saved', () => fs.writeFileSync(path.join(dir, 'adc-work.json'), '{}'));
    expectChange('ADC removed', () => fs.rmSync(path.join(dir, 'adc-home.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('fingerprint of a missing directory does not throw', () => {
  const fp = profileStateFingerprint(path.join(os.tmpdir(), `gas-does-not-exist-${process.pid}`));
  assert.equal(typeof fp, 'string');
  assert.match(fp, /active_config=missing/);
});

// --- machine-wide account health cache and claim ---
const { stateDir, readHealthCache, writeHealthCache, claimHealthCheck, healthLockPath, HEALTH_LOCK_STALE_MS } = require('../out/state.js');

function withStateDir(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gas-state-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = base;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test('a published account check is reused only while fresh and plausible', () =>
  withStateDir(() => {
    assert.equal(readHealthCache(), undefined, 'nothing published yet');
    writeHealthCache({ checkedAt: Date.now() - 60_000, results: [{ account: 'a@example.com' }] });
    assert.equal(readHealthCache().results[0].account, 'a@example.com');
    assert.equal(readHealthCache(30_000), undefined, 'older than the window');
    writeHealthCache({ checkedAt: Date.now() + 3_600_000, results: [] });
    assert.equal(readHealthCache(), undefined, 'a timestamp from the future is not trusted');
    fs.writeFileSync(path.join(stateDir(), 'account-health.json'), 'not json');
    assert.equal(readHealthCache(), undefined, 'garbage is ignored');
    assert.deepEqual(fs.readdirSync(stateDir()).filter((f) => f.endsWith('.tmp')), [], 'publishing is atomic');
  }));

test('one window at a time runs the check; a claim nobody released is taken over', () =>
  withStateDir(() => {
    const release = claimHealthCheck();
    assert.equal(typeof release, 'function');
    assert.equal(claimHealthCheck(), undefined, 'a second claim while the first is live');
    release();
    assert.ok(!fs.existsSync(healthLockPath()), 'release removes the claim');
    const again = claimHealthCheck();
    assert.ok(again, 'claim after release');
    const old = new Date(Date.now() - HEALTH_LOCK_STALE_MS - 5_000);
    fs.utimesSync(healthLockPath(), old, old);
    const takeover = claimHealthCheck();
    assert.ok(takeover, 'a stale claim was not taken over');
    takeover();
    again(); // releasing a claim that was already taken over is harmless
    assert.ok(!fs.existsSync(healthLockPath()));
  }));
