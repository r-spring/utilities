'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { credentialFiles } = require('../out/signout.js');

const SHARED = '/gcloud/application_default_credentials.json';
const profile = (configuration, account, adcFile = `/gcloud/adc-${configuration}.json`) => ({
  name: configuration, configuration, account, adcFile, adcExists: true, isActive: false,
});
const user = (refresh_token) => ({ type: 'authorized_user', refresh_token });
/** The files that go when me@example.com signs out, given what is on disk. */
const gone = (profiles, disk) => credentialFiles('me@example.com', profiles, SHARED, (f) => disk[f]);

test("sign-out deletes the account's own saved sign-ins and nobody else's", () => {
  const profiles = [profile('a', 'me@example.com'), profile('b', 'me@example.com'), profile('c', 'you@example.com')];
  const disk = { '/gcloud/adc-a.json': user('1'), '/gcloud/adc-c.json': user('2') };
  assert.deepEqual(gone(profiles, disk), ['/gcloud/adc-a.json'], 'b was never saved, c is another account');
});

test('sign-out keeps a service account key and a file another account also uses', () => {
  const profiles = [
    profile('robot', 'me@example.com', '/keys/robot.json'),
    profile('mine', 'me@example.com', '/keys/both.json'),
    profile('yours', 'you@example.com', '/keys/both.json'),
  ];
  assert.deepEqual(gone(profiles, { '/keys/robot.json': { type: 'service_account' }, '/keys/both.json': user('1') }), []);
});

test("sign-out deletes gcloud's shared credentials only when they hold the same sign-in", () => {
  const profiles = [profile('a', 'me@example.com')];
  const own = '/gcloud/adc-a.json';
  assert.deepEqual(gone(profiles, { [own]: user('1'), [SHARED]: user('1') }), [own, SHARED]);
  assert.deepEqual(gone(profiles, { [own]: user('1'), [SHARED]: user('2') }), [own]);
  assert.deepEqual(gone([], { [SHARED]: user('1') }), [], 'nothing says whose it is');
  assert.deepEqual(gone([profile('a', 'me@example.com', SHARED)], { [SHARED]: user('1') }), [], 'a profile that points at it proves nothing');
});
