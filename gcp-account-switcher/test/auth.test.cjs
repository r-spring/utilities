'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gcloud = require('../out/gcloud.js');
const { checkCli, checkAdc, credentialFailure } = require('../out/auth.js');

test('expired credentials require sign-in; connectivity and permission errors remain unknown', () => {
  for (const message of ['invalid_grant', 'Reauthentication failed', 'refresh token expired']) {
    assert.equal(credentialFailure(new Error(message)).state, 'sign-in-required');
  }
  for (const message of ['ETIMEDOUT', 'PERMISSION_DENIED', 'DNS unavailable', 'Could not refresh credentials: network timeout']) {
    assert.equal(credentialFailure(new Error(message)).state, 'unknown');
  }
});

test('CLI probe forces a real refresh for the named account without selecting it', async t => {
  const original = gcloud.run;
  t.after(() => { gcloud.run = original; });
  gcloud.run = async (binary, args) => {
    assert.equal(binary, 'gcloud');
    assert.ok(args.includes('--force-auth-refresh'));
    assert.ok(args.includes('--account=person@example.com'));
    assert.ok(args.includes('--format=value(credential.token_expiry)'));
    assert.ok(!args.includes('activate'));
    return new Date(Date.now() + 3600000).toISOString();
  };
  assert.equal((await checkCli('gcloud', 'person@example.com')).state, 'valid');
});

test('a missing or already expired expiry is never called valid', async t => {
  const original = gcloud.run;
  t.after(() => { gcloud.run = original; });
  for (const expiry of ['', 'not a date', '2000-01-01T00:00:00Z']) {
    gcloud.run = async () => expiry;
    assert.equal((await checkCli('gcloud', 'person@example.com')).state, 'unknown');
  }
});

test('ADC probes the exact file, checks account identity, and never returns the token', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcp-auth-'));
  const file = path.join(dir, 'adc.json');
  fs.writeFileSync(file, '{}');
  const original = gcloud.run, originalFetch = global.fetch;
  t.after(() => { gcloud.run = original; global.fetch = originalFetch; fs.rmSync(dir, { recursive: true }); });
  gcloud.run = async (_binary, args, options) => {
    assert.equal(options.adcFile, file);
    assert.ok(options.sensitive);
    assert.deepEqual(args.slice(0, 3), ['auth', 'application-default', 'print-access-token']);
    return 'secret-test-token';
  };
  global.fetch = async (url, options) => {
    assert.equal(url, 'https://www.googleapis.com/oauth2/v2/userinfo');
    assert.equal(options.headers.Authorization, 'Bearer secret-test-token');
    return { ok: true, json: async () => ({ email: 'person@example.com' }) };
  };
  assert.equal((await checkAdc('gcloud', 'person@example.com', file)).state, 'valid');
  const mismatch = await checkAdc('gcloud', 'other@example.com', file);
  assert.equal(mismatch.state, 'sign-in-required');
  assert.ok(!JSON.stringify(mismatch).includes('secret-test-token'));
  global.fetch = async () => { throw new Error('network failure'); };
  assert.equal((await checkAdc('gcloud', 'person@example.com', file)).state, 'unknown');
  assert.equal((await checkAdc('gcloud', 'person@example.com', path.join(dir, 'absent'))).state, 'sign-in-required');
});
