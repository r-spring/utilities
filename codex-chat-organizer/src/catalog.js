'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { cleanTitle, storageKey } = require('./model');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

function wslPath(home) {
  const match = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(\\.*)$/i.exec(home);
  return match ? { distro: match[1], home: match[2].replace(/\\/g, '/') } : null;
}

function normalize(row, home, index = new Map()) {
  if (typeof row.id !== 'string' || typeof row.cwd !== 'string') return null;
  return { id: row.id, key: storageKey(home, row.id), cwd: row.cwd,
    title: cleanTitle(row.name || index.get(row.id)?.thread_name || row.title),
    updatedAt: Number(row.updated_at_ms) || Number(row.updated_at) * 1000 || Date.parse(row.timestamp) || 0,
    source: row.source, originator: row.originator, agentPath: row.agent_path,
    archived: Boolean(row.archived), branch: row.git_branch || '', rolloutPath: row.rollout_path || '' };
}
async function readIndex(home) {
  const index = new Map();
  try {
    for (const line of (await fs.readFile(path.join(home, 'session_index.jsonl'), 'utf8')).split('\n')) {
      try { const row = JSON.parse(line); if (row.id) index.set(row.id, row); } catch { /* A writer may still be appending the final line. */ }
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return index;
}
const columns = ['id','cwd','name','title','updated_at','updated_at_ms','source','originator','agent_path','archived','git_branch','rollout_path'];
async function readDatabase(home) {
  const wsl = process.platform === 'win32' && wslPath(home);
  if (wsl) {
    // SQLite WAL locking must happen in Linux, not over Windows' WSL UNC filesystem.
    const script = await fs.readFile(path.join(__dirname, 'read-wsl-database.py'), 'utf8');
    const { stdout } = await run('wsl.exe', ['--distribution', wsl.distro, '--exec', 'python3', '-c', script, wsl.home],
      { timeout: 15000, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    const rows = JSON.parse(stdout);
    if (!Array.isArray(rows)) throw new Error('Unexpected WSL thread metadata response.');
    return rows;
  }
  const names = (await fs.readdir(home)).filter(n => /^state_\d+\.sqlite$/.test(n)).sort((a,b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]));
  if (!names.length) throw new Error('No Codex thread database found.');
  // Loaded inside a worker, never on the editor's extension-host event loop.
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, names[0]), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1500;');
    const available = new Set(db.prepare('PRAGMA table_info(threads)').all().map(r => r.name));
    if (!available.has('id') || !available.has('cwd')) throw new Error('Unsupported Codex thread database schema.');
    return db.prepare(`SELECT ${columns.filter(c => available.has(c)).join(',')} FROM threads`).all();
  } finally { db.close(); }
}
async function listRollouts(dir, archived, output, warnings) {
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code !== 'ENOENT') warnings.push(`Cannot read session folder: ${error.code || error.message}`); return; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await listRollouts(file, archived, output, warnings);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) output.push({ file, archived });
  }
}
async function readHeader(file) {
  const handle = await fs.open(file, 'r');
  try {
    // The session metadata is the first JSONL row; do not load whole transcripts.
    const chunks = []; let size = 0;
    while (size < 2 * 1024 * 1024) {
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, size);
      if (!bytesRead) break;
      const part = buffer.subarray(0, bytesRead), end = part.indexOf(10);
      chunks.push(end < 0 ? part : part.subarray(0, end)); size += bytesRead;
      if (end >= 0) break;
    }
    const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (event.type !== 'session_meta') throw new Error('Missing session metadata');
    return event.payload;
  } finally { await handle.close(); }
}
async function readRollouts(home, index, cache = new Map()) {
  const files = [], warnings = [], rows = [];
  await listRollouts(path.join(home, 'sessions'), false, files, warnings);
  await listRollouts(path.join(home, 'archived_sessions'), true, files, warnings);
  const seen = new Set(); let cursor = 0, skipped = 0;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (;;) {
      const item = files[cursor++]; if (!item) return;
      seen.add(item.file);
      try {
        const stat = await fs.stat(item.file); let record = cache.get(item.file);
        if (!record || record.size !== stat.size || record.mtime !== stat.mtimeMs) {
          record = { size: stat.size, mtime: stat.mtimeMs, row: await readHeader(item.file) }; cache.set(item.file, record);
        }
        const row = normalize({ ...record.row, id: record.row.id || record.row.session_id, archived: item.archived,
          updated_at_ms: Date.parse(index.get(record.row.id)?.updated_at) || stat.mtimeMs, rollout_path: item.file,
          git_branch: record.row.git?.branch }, home, index);
        if (row) rows.push(row); else skipped++;
      } catch { skipped++; }
    }
  }));
  for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
  if (skipped) warnings.push(`${skipped} unreadable or incomplete session metadata record(s).`);
  return { chats: rows, warnings, mode: 'session headers' };
}
async function readCatalog(home, { forceFallback = false, cache } = {}) {
  await fs.access(home);
  const index = await readIndex(home);
  if (!forceFallback) {
    try { return { chats: (await readDatabase(home)).map(row => normalize(row, home, index)).filter(Boolean), warnings: [], mode: process.platform === 'win32' && wslPath(home) ? 'WSL thread database' : 'thread database' }; }
    catch (error) {
      const result = await readRollouts(home, index, cache);
      result.warnings.unshift(`Using session headers; database unavailable (${error.code || error.message}). Some titles may be unavailable.`);
      return result;
    }
  }
  return readRollouts(home, index, cache);
}
module.exports = { readCatalog, readDatabase, readHeader, normalize, columns, wslPath };
