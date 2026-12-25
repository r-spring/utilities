'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAssets, groupAssets, consoleUrl, segments, classifyError, friendlyService, parseDeletedNames } = require('../out/assets.js');

const SAMPLE = JSON.stringify([
  { assetType: 'run.googleapis.com/Service', displayName: 'my-service', location: 'us-west1', createTime: '2026-06-05T07:00:00Z', state: 'ACTIVE',
    name: '//run.googleapis.com/projects/my-project/locations/us-west1/services/my-service' },
  { assetType: 'run.googleapis.com/Revision', displayName: 'my-service-00098-s85', location: 'us-west1',
    name: '//run.googleapis.com/projects/my-project/locations/us-west1/services/my-service/revisions/my-service-00098-s85' },
  { assetType: 'storage.googleapis.com/Bucket', displayName: 'my-bucket', location: 'us-west1', name: '//storage.googleapis.com/my-bucket' },
  { assetType: 'serviceusage.googleapis.com/Service', displayName: 'run.googleapis.com', location: 'global',
    name: '//serviceusage.googleapis.com/projects/353768659939/services/run.googleapis.com' },
  { assetType: 'firestore.googleapis.com/Database', displayName: '', location: 'nam5',
    name: '//firestore.googleapis.com/projects/my-project/databases/(default)' },
  { assetType: 'cloudtasks.googleapis.com/Queue', displayName: 'my-queue', location: 'us-west1',
    name: '//cloudtasks.googleapis.com/projects/my-project/locations/us-west1/queues/my-queue' },
  { assetType: 'whatever.googleapis.com/Thing', displayName: 'x', name: '//whatever.googleapis.com/projects/p/things/x' },
  { assetType: '', name: '//broken' },
  null,
]);

test('parseAssets splits service/type, derives a display name when empty, skips junk', () => {
  const a = parseAssets(SAMPLE);
  assert.equal(a.length, 7);
  assert.equal(a[0].service, 'run.googleapis.com');
  assert.equal(a[0].type, 'Service');
  assert.equal(a[0].createTime, '2026-06-05T07:00:00Z');
  const fs = a.find((x) => x.service === 'firestore.googleapis.com');
  assert.equal(fs.displayName, '(default)');
  assert.throws(() => parseAssets('ERROR: boom'), /non-JSON/);
  assert.throws(() => parseAssets('{}'), /expected a JSON array/);
});

test('groupAssets nests service → type → assets, counts, and puts Enabled APIs last', () => {
  const g = groupAssets(parseAssets(SAMPLE));
  const labels = g.map((x) => x.label);
  assert.equal(labels[labels.length - 1], 'Enabled APIs');
  const run = g.find((x) => x.service === 'run.googleapis.com');
  assert.equal(run.count, 2);
  assert.deepEqual(run.types.map((t) => t.type), ['Revision', 'Service']);
  assert.equal(friendlyService('whatever.googleapis.com'), 'whatever');
  assert.ok(labels.indexOf('Cloud Run') < labels.indexOf('Cloud Storage'));
});

test('segments parses a full resource name into key/value pairs', () => {
  assert.deepEqual(segments('//run.googleapis.com/projects/p/locations/l/services/s'), { projects: 'p', locations: 'l', services: 's' });
  assert.deepEqual(segments('//storage.googleapis.com/bucketname'), {});
});

test('consoleUrl produces detail links for known types and a project-scoped fallback otherwise', () => {
  const a = parseAssets(SAMPLE);
  const by = (t) => a.find((x) => x.assetType === t);
  assert.equal(consoleUrl(by('run.googleapis.com/Service'), 'my-project'),
    'https://console.cloud.google.com/run/detail/us-west1/my-service/metrics?project=my-project');
  assert.equal(consoleUrl(by('run.googleapis.com/Revision'), 'my-project'),
    'https://console.cloud.google.com/run/detail/us-west1/my-service/revisions?project=my-project');
  assert.equal(consoleUrl(by('storage.googleapis.com/Bucket'), 'my-project'),
    'https://console.cloud.google.com/storage/browser/my-bucket?project=my-project');
  assert.equal(consoleUrl(by('firestore.googleapis.com/Database'), 'my-project'),
    'https://console.cloud.google.com/firestore/databases/-default-/data/panel?project=my-project');
  assert.equal(consoleUrl(by('cloudtasks.googleapis.com/Queue'), 'my-project'),
    'https://console.cloud.google.com/cloudtasks/queue/us-west1/my-queue/tasks?project=my-project');
  assert.equal(consoleUrl(by('serviceusage.googleapis.com/Service'), 'my-project'),
    'https://console.cloud.google.com/apis/api/run.googleapis.com/overview?project=my-project');
  assert.equal(consoleUrl(by('whatever.googleapis.com/Thing'), 'my project'),
    'https://console.cloud.google.com/iam-admin/asset-inventory/dashboard?project=my%20project');
});

test('classifyError recognises the gcloud failure modes that get their own UI', () => {
  assert.equal(classifyError('Cloud Asset API has not been used in project x before or it is disabled. reason: SERVICE_DISABLED'), 'api-disabled');
  assert.equal(classifyError('[a@example.com] does not have permission to access projects instance'), 'permission');
  assert.equal(classifyError('project was not found'), 'not-found');
  assert.equal(classifyError('connection reset'), 'other');
});

test('parseDeletedNames finds soft-deleted resources by deleteTime', () => {
  const json = JSON.stringify([
    { name: '//apikeys.googleapis.com/projects/1/locations/global/keys/gone', versionedResources: [{ version: 'v2', resource: { deleteTime: '2026-10-03T16:23:07Z' } }] },
    { name: '//apikeys.googleapis.com/projects/1/locations/global/keys/live', versionedResources: [{ version: 'v2', resource: { displayName: 'k' } }] },
    { name: '//apikeys.googleapis.com/projects/1/locations/global/keys/bare' },
  ]);
  assert.deepEqual([...parseDeletedNames(json)], ['//apikeys.googleapis.com/projects/1/locations/global/keys/gone']);
  assert.equal(parseDeletedNames('not json').size, 0);
});
