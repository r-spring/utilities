import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ResultCache, type ResultRecord } from '../src/core/cache.js';
import { tempDir, writeFile } from './helpers/tmp.js';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

function record(sha: string, handlerId: string, bytes: number): ResultRecord {
  return {
    schema: 1,
    source: { path: `/src/${sha.slice(0, 4)}`, name: 'x.bin', size: 1, sha256: sha, mtimeMs: 0 },
    format: { id: 'zip', label: 'ZIP archive', confidence: 1, details: {}, evidence: 'test' },
    handler: { id: handlerId, displayName: handlerId },
    tool: null,
    primary: 'out.txt',
    language: null,
    warnings: [],
    attempts: [],
    timings: { startedAt: '', finishedAt: '', hashMs: 0, detectMs: 0, runMs: 0 },
    stats: { files: 1, bytes },
    extensionVersion: 'test',
  };
}

async function put(cache: ResultCache, sha: string, handlerId: string, bytes: number, usedSecondsAgo: number) {
  const w = await cache.begin(sha, handlerId);
  await fs.writeFile(path.join(w.outputDir, 'out.txt'), 'x'.repeat(bytes));
  const entry = await w.commit(record(sha, handlerId, bytes));
  const t = new Date(Date.now() - usedSecondsAgo * 1000);
  await fs.utimes(path.join(entry.dir, 'result.json'), t, t);
  return entry;
}

describe('ResultCache keys', () => {
  it('lays results out as <sha256>/<handler>/result.json and output/', async () => {
    const root = await tempDir();
    const cache = new ResultCache(root, { maxBytes: () => 1e9 });
    const entry = await put(cache, SHA_A, 'zip-extract', 10, 0);
    expect(entry.dir).toBe(path.join(root, SHA_A, 'zip-extract'));
    expect(entry.outputDir).toBe(path.join(root, SHA_A, 'zip-extract', 'output'));
    const saved = JSON.parse(await fs.readFile(path.join(entry.dir, 'result.json'), 'utf8')) as ResultRecord;
    expect(saved.source.sha256).toBe(SHA_A);
    expect((await cache.get(SHA_A, 'zip-extract'))?.record.primary).toBe('out.txt');
    expect(await cache.get(SHA_A, 'other')).toBeUndefined();
  });

  it('refuses keys that are not a SHA-256 and a handler id', () => {
    const cache = new ResultCache('/tmp/x', { maxBytes: () => 1e9 });
    expect(() => cache.entryDir('../etc', 'zip-extract')).toThrow();
    expect(() => cache.entryDir(SHA_A, '../x')).toThrow();
    expect(() => cache.entryDir(SHA_A.toUpperCase(), 'zip-extract')).toThrow();
  });

  it('keys on content: the same bytes at two paths give the same hash', async () => {
    const root = await tempDir();
    const cache = new ResultCache(path.join(root, 'cache'), { maxBytes: () => 1e9 });
    const a = await writeFile(root, 'one/a.bin', 'same bytes');
    const b = await writeFile(root, 'two/b.bin', 'same bytes');
    const c = await writeFile(root, 'c.bin', 'other bytes');
    const ha = await cache.hashFile(a, await fs.stat(a));
    const hb = await cache.hashFile(b, await fs.stat(b));
    const hc = await cache.hashFile(c, await fs.stat(c));
    expect(ha.sha256).toBe(hb.sha256);
    expect(ha.sha256).not.toBe(hc.sha256);
    expect(ha.sha256).toBe(createHash('sha256').update('same bytes').digest('hex'));
  });

  it('reuses a stored hash until the file changes', async () => {
    const root = await tempDir();
    const cache = new ResultCache(path.join(root, 'cache'), { maxBytes: () => 1e9 });
    const f = await writeFile(root, 'a.bin', 'version 1');
    const first = await cache.hashFile(f, await fs.stat(f));
    expect(first.reused).toBe(false);
    expect((await cache.hashFile(f, await fs.stat(f))).reused).toBe(true);
    // A new cache object reads the index from disk.
    const reopened = new ResultCache(path.join(root, 'cache'), { maxBytes: () => 1e9 });
    expect((await reopened.hashFile(f, await fs.stat(f))).reused).toBe(true);

    await fs.writeFile(f, 'version 2, longer');
    const changed = await reopened.hashFile(f, await fs.stat(f));
    expect(changed.reused).toBe(false);
    expect(changed.sha256).not.toBe(first.sha256);
  });
});

describe('ResultCache writes', () => {
  it('only shows a result once it is committed, and discard leaves nothing', async () => {
    const root = await tempDir();
    const cache = new ResultCache(root, { maxBytes: () => 1e9 });
    const w = await cache.begin(SHA_A, 'zip-extract');
    await fs.writeFile(path.join(w.outputDir, 'out.txt'), 'x');
    expect(await cache.list()).toEqual([]);
    await w.discard();
    expect(await fs.readdir(path.join(root, SHA_A))).toEqual([]);
  });

  it('replaces an older result for the same key', async () => {
    const root = await tempDir();
    const cache = new ResultCache(root, { maxBytes: () => 1e9 });
    await put(cache, SHA_A, 'zip-extract', 10, 0);
    await put(cache, SHA_A, 'zip-extract', 20, 0);
    const list = await cache.list();
    expect(list.length).toBe(1);
    expect(list[0]?.record.stats.bytes).toBe(20);
  });

  it('lists newest first and clears everything', async () => {
    const root = await tempDir();
    const cache = new ResultCache(root, { maxBytes: () => 1e9 });
    await put(cache, SHA_A, 'h', 10, 300);
    await put(cache, SHA_B, 'h', 20, 100);
    await put(cache, SHA_C, 'h', 30, 200);
    expect((await cache.list()).map((e) => e.sha256)).toEqual([SHA_B, SHA_C, SHA_A]);
    expect(await cache.clear()).toBe(60);
    expect(await cache.list()).toEqual([]);
  });
});

describe('ResultCache eviction', () => {
  it('removes the least recently used results until it fits', async () => {
    const root = await tempDir();
    let max = 1e9;
    const cache = new ResultCache(root, { maxBytes: () => max });
    await put(cache, SHA_A, 'h', 100, 300); // oldest
    await put(cache, SHA_B, 'h', 100, 100); // newest
    await put(cache, SHA_C, 'h', 100, 200);
    max = 250;
    const r = await cache.evict();
    expect(r).toEqual({ removed: 1, freedBytes: 100 });
    expect((await cache.list()).map((e) => e.sha256).sort()).toEqual([SHA_B, SHA_C]);
  });

  it('never evicts the result just made', async () => {
    const root = await tempDir();
    let max = 1e9;
    const cache = new ResultCache(root, { maxBytes: () => max });
    await put(cache, SHA_A, 'h', 100, 300);
    await put(cache, SHA_B, 'h', 500, 100);
    max = 200;
    await cache.evict({ sha256: SHA_A, handlerId: 'h' });
    expect((await cache.list()).map((e) => e.sha256)).toEqual([SHA_A]);
  });

  it('touch moves an entry to the back of the queue', async () => {
    const root = await tempDir();
    let max = 1e9;
    const cache = new ResultCache(root, { maxBytes: () => max });
    const old = await put(cache, SHA_A, 'h', 100, 300);
    await put(cache, SHA_B, 'h', 100, 100);
    await cache.touch(old);
    max = 150;
    await cache.evict();
    expect((await cache.list()).map((e) => e.sha256)).toEqual([SHA_A]);
  });
});
