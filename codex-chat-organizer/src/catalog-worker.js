'use strict';
const { parentPort } = require('node:worker_threads');
const { readCatalog } = require('./catalog');
const cache = new Map();
parentPort.on('message', async ({ requestId, home }) => {
  try { parentPort.postMessage({ requestId, result: await readCatalog(home, { cache }) }); }
  catch (error) { parentPort.postMessage({ requestId, error: error.message }); }
});
