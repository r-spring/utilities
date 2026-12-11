// Packs a folder into an Electron asar archive, with no dependencies, for the layer
// fixtures (test/fixtures/layers/build.sh).
//
//   node make-asar.mjs <folder> <out.asar>
/* global process, console */
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs';
import * as path from 'node:path';

const [src, out] = process.argv.slice(2);
if (!src || !out) {
  console.error('usage: node make-asar.mjs <folder> <out.asar>');
  process.exit(2);
}

const chunks = [];
let offset = 0;

/** The asar header for one folder: { files: { name: { size, offset } | { files } } }. */
function pack(dir) {
  const files = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) {
      files[name] = pack(full);
    } else {
      const data = fs.readFileSync(full);
      files[name] = { size: data.length, offset: String(offset) };
      chunks.push(data);
      offset += data.length;
    }
  }
  return { files };
}

// Layout: a pickle holding the header size, then a pickle holding the JSON header
// (padded to 4 bytes), then the file contents in header order.
const json = Buffer.from(JSON.stringify(pack(src)), 'utf8');
const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4);
json.copy(padded);
const pre = Buffer.alloc(16);
pre.writeUInt32LE(4, 0);
pre.writeUInt32LE(8 + padded.length, 4);
pre.writeUInt32LE(4 + padded.length, 8);
pre.writeUInt32LE(json.length, 12);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, Buffer.concat([pre, padded, ...chunks]));
