'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  parseConfigurations, resolveProfiles, envFor, expandHome, defaultAdcPath, isProfileStateFile, toConfigurationName, moveOverride, nameForCopy,
} = require('../out/profiles.js');

const SAMPLE = JSON.stringify([
  { is_active: false, name: 'work', properties: { core: { account: 'user@example.com', project: 'work-project-1' }, compute: { region: 'us-west1' } } },
  { is_active: true, name: 'home', properties: { core: { account: 'me@example.com', project: 'my-project' } } },
  { is_active: false, name: 'bare', properties: {} },
  { name: 'ignored-no-props' },
  'garbage',
]);

test('parseConfigurations reads name, active flag, account and project', () => {
  const c = parseConfigurations(SAMPLE);
  assert.deepEqual(c.map((x) => x.name), ['work', 'home', 'bare', 'ignored-no-props']);
  assert.equal(c[1].isActive, true);
  assert.equal(c[0].isActive, false);
  assert.equal(c[0].account, 'user@example.com');
  assert.equal(c[0].project, 'work-project-1');
  assert.equal(c[2].account, undefined);
});

test('parseConfigurations rejects non-JSON and non-array output', () => {
  assert.throws(() => parseConfigurations('ERROR: gcloud crashed'), /non-JSON/);
  assert.throws(() => parseConfigurations('{"name":"x"}'), /expected a JSON array/);
});

test('toConfigurationName turns what was typed into a name gcloud accepts', () => {
  const names = { work: 'work', 'client-2': 'client-2', 'My Client': 'my-client', '  Café #1 ': 'cafe-1', '2024 audit': 'audit', '--x--': 'x', '42': '', ' ': '', 日本: '' };
  for (const [typed, name] of Object.entries(names)) {
    assert.equal(toConfigurationName(typed), name, JSON.stringify(typed));
    if (name) assert.match(name, /^[a-z][-a-z0-9]*$/); // gcloud's own rule
  }
});

test('nameForCopy counts on to a free name', () => {
  assert.equal(nameForCopy('work', ['work']), 'work-2');
  assert.equal(nameForCopy('work-2', ['work', 'work-2']), 'work-3');
  assert.equal(nameForCopy('audit-2024', ['audit-2024']), 'audit-2024-2');
});

test('moveOverride drops the label and keeps the credentials file, under the new name', () => {
  const other = { configuration: 'home', name: 'me' };
  const key = { configuration: 'work', name: 'client', adcFile: '/keys/a.json' };
  assert.deepEqual(moveOverride([other, key], 'work', 'acme'), [other, { configuration: 'acme', adcFile: '/keys/a.json' }]);
  assert.deepEqual(moveOverride([other, key], 'work', 'work'), [other, { configuration: 'work', adcFile: '/keys/a.json' }], 'only the label went');
  assert.deepEqual(moveOverride([{ configuration: 'work', name: 'client' }], 'work', 'acme'), []);
  assert.deepEqual(moveOverride([other, key], 'work'), [other], 'deleted');
  assert.deepEqual(moveOverride([{ configuration: 'acme', name: 'old' }, other], 'work', 'acme'), [other], 'left over from another profile');
});

test('expandHome and defaultAdcPath', () => {
  assert.equal(expandHome('~/x/y.json', '/home/r'), path.join('/home/r', 'x/y.json'));
  assert.equal(expandHome('~', '/home/r'), '/home/r');
  assert.equal(expandHome('~\\x.json', '/home/r'), path.join('/home/r', 'x.json'));
  assert.equal(expandHome('/abs/p.json', '/home/r'), '/abs/p.json');
  assert.equal(defaultAdcPath('/home/r/.config/gcloud', 'home'), path.join('/home/r/.config/gcloud', 'adc-home.json'));
});

test('resolveProfiles applies overrides, defaults ADC paths, and checks existence', () => {
  const discovered = parseConfigurations(SAMPLE);
  const overrides = [
    { configuration: 'home', name: 'personal', adcFile: '~/adc/personal.json' },
    { configuration: 'nope', name: 'ghost' },
  ];
  const existing = new Set([path.join('/home/r', 'adc/personal.json')]);
  const { profiles, warnings } = resolveProfiles(discovered, overrides, '/home/r/.config/gcloud', '/home/r', (p) => existing.has(p));

  const personal = profiles.find((p) => p.configuration === 'home');
  assert.equal(personal.name, 'personal');
  assert.equal(personal.adcFile, path.join('/home/r', 'adc/personal.json'));
  assert.equal(personal.adcExists, true);
  assert.equal(personal.isActive, true);

  const bt = profiles.find((p) => p.configuration === 'work');
  assert.equal(bt.name, 'work');
  assert.equal(bt.adcFile, path.join('/home/r/.config/gcloud', 'adc-work.json'));
  assert.equal(bt.adcExists, false);

  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /"nope", which does not exist/);
});

test('resolveProfiles warns on duplicate labels', () => {
  const discovered = parseConfigurations(SAMPLE);
  const overrides = [{ configuration: 'bare', name: 'home' }];
  const { warnings } = resolveProfiles(discovered, overrides, '/d', '/h', () => false);
  assert.ok(warnings.some((w) => /Two profiles are named "home"/.test(w)));
});

test('envFor always points ADC at the profile file and pins configuration/project only in workspace mode', () => {
  const base = { name: 'p', configuration: 'cfg', isActive: true, adcFile: '/x/adc.json' };
  assert.deepEqual(envFor({ ...base, adcExists: true }, { pinConfiguration: false }), {
    GOOGLE_APPLICATION_CREDENTIALS: '/x/adc.json',
  });
  assert.deepEqual(envFor({ ...base, adcExists: true }, { pinConfiguration: true, project: 'other-project', quotaProject: 'other-project' }), {
    CLOUDSDK_ACTIVE_CONFIG_NAME: 'cfg',
    CLOUDSDK_CORE_PROJECT: 'other-project',
    GOOGLE_CLOUD_QUOTA_PROJECT: 'other-project',
    GOOGLE_APPLICATION_CREDENTIALS: '/x/adc.json',
  });
  // Missing ADC: still the profile's own path, so libraries fail loudly instead of using another account's default ADC.
  assert.deepEqual(envFor({ ...base, adcExists: false }, { pinConfiguration: false }), {
    GOOGLE_APPLICATION_CREDENTIALS: '/x/adc.json',
  });
});

test('isProfileStateFile ignores gcloud token caches', () => {
  for (const name of ['active_config', 'configurations', 'adc-work.json', null]) assert.equal(isProfileStateFile(name), true, String(name));
  for (const name of ['access_tokens.db', 'credentials.db', 'default_configs.db', 'application_default_credentials.json', 'logs', 'adc-work.json.123.tmp']) {
    assert.equal(isProfileStateFile(name), false, name);
  }
});
