import * as fs from 'node:fs/promises';
import type { Dirent, Stats } from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Attempt, ChildRequest, FormatMatch, Logger, NativeCounts, RelatedFile, ToolInfo } from './types.js';
import type { LayersRecord } from './layers.js';
import { nullLogger } from './types.js';
import { sha256File } from './util/hash.js';

/**
 * On-disk result cache.
 *
 *   <root>/<sha256 of input>/<handlerId>/result.json   what was run, on what, and the outcome
 *   <root>/<sha256 of input>/<handlerId>/output/...    the files the handler produced
 *   <root>/<sha256 of input>/<handlerId>/layers.json   a layered run that started here: the whole tree
 *   <root>/hash-index.json                             path+size+mtime -> sha256, to skip re-hashing
 *
 * A run writes into `<root>/<sha>/.partial-*` and is renamed into place only when it
 * succeeded, so a folder with a result.json is always complete. "Last used" is the
 * modification time of result.json; eviction removes the least recently used first.
 */

export const RESULT_SCHEMA = 1;

export interface ResultRecord {
  schema: 1;
  source: { path: string; name: string; size: number; sha256: string; mtimeMs: number };
  format: FormatMatch;
  handler: { id: string; displayName: string };
  tool: ToolInfo | null;
  /** Relative to output/, "/" separated. */
  primary: string | null;
  language: string | null;
  warnings: string[];
  attempts: Attempt[];
  timings: { startedAt: string; finishedAt: string; hashMs: number; detectMs: number; runMs: number };
  stats: { files: number; bytes: number };
  extensionVersion: string;
  /**
   * "child": made for a file found inside another one during a layered run; the results
   * list shows it inside that run's tree, not on its own. Missing in results of 0.3.0.
   */
  layer?: 'root' | 'child' | undefined;
  /** Files of the output worth decompiling in turn, as the handler named them. */
  children?: ChildRequest | undefined;
  /** The file that holds the real program, when this one only starts it. */
  related?: RelatedFile | undefined;
  /** Native programs: how much of the code is decompiled. */
  native?: NativeCounts | undefined;
}

export interface CacheEntry {
  sha256: string;
  handlerId: string;
  dir: string;
  outputDir: string;
  record: ResultRecord;
  lastUsedMs: number;
}

export interface CacheKey {
  sha256: string;
  handlerId: string;
}

const LAYERS_FILE = 'layers.json';

export interface PendingWrite {
  outputDir: string;
  commit(record: ResultRecord): Promise<CacheEntry>;
  discard(): Promise<void>;
}

interface HashIndexEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
  seen: number;
}

const SHA_RE = /^[0-9a-f]{64}$/;
const HANDLER_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_INDEX = 2000;
const STALE_PARTIAL_MS = 24 * 60 * 60 * 1000;

export class ResultCache {
  private index: Map<string, HashIndexEntry> | undefined;
  private readonly logger: Logger;

  constructor(
    readonly root: string,
    private readonly opts: { maxBytes: () => number; logger?: Logger | undefined },
  ) {
    this.logger = opts.logger ?? nullLogger;
  }

  entryDir(sha: string, handlerId: string): string {
    if (!SHA_RE.test(sha) || !HANDLER_RE.test(handlerId)) throw new Error('invalid cache key');
    return path.join(this.root, sha, handlerId);
  }

  outputDir(sha: string, handlerId: string): string {
    return path.join(this.entryDir(sha, handlerId), 'output');
  }

  // ----- hashing --------------------------------------------------------------

  /** SHA-256 of a file, reusing the stored value when path, size and mtime are unchanged. */
  async hashFile(filePath: string, stat: Stats, signal?: AbortSignal): Promise<{ sha256: string; reused: boolean }> {
    const index = await this.loadIndex();
    const key = path.resolve(filePath);
    const known = index.get(key);
    if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) {
      known.seen = Date.now();
      return { sha256: known.sha256, reused: true };
    }
    const sha256 = await sha256File(filePath, signal);
    index.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, sha256, seen: Date.now() });
    await this.saveIndex();
    return { sha256, reused: false };
  }

  private indexPath(): string {
    return path.join(this.root, 'hash-index.json');
  }

  private async loadIndex(): Promise<Map<string, HashIndexEntry>> {
    if (this.index) return this.index;
    const map = new Map<string, HashIndexEntry>();
    try {
      const data = JSON.parse(await fs.readFile(this.indexPath(), 'utf8')) as { entries?: Record<string, HashIndexEntry> };
      for (const [k, v] of Object.entries(data.entries ?? {})) {
        if (v && SHA_RE.test(v.sha256) && typeof v.size === 'number' && typeof v.mtimeMs === 'number') map.set(k, v);
      }
    } catch {
      // missing or unreadable: start empty
    }
    this.index = map;
    return map;
  }

  private async saveIndex(): Promise<void> {
    const index = await this.loadIndex();
    if (index.size > MAX_INDEX) {
      const oldest = [...index.entries()].sort((a, b) => a[1].seen - b[1].seen).slice(0, index.size - MAX_INDEX);
      for (const [k] of oldest) index.delete(k);
    }
    try {
      await fs.mkdir(this.root, { recursive: true });
      const tmp = `${this.indexPath()}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ version: 1, entries: Object.fromEntries(index) }));
      await renameWithRetry(tmp, this.indexPath());
    } catch (err) {
      this.logger.warn(`could not save the hash index: ${(err as Error).message}`);
    }
  }

  // ----- reading --------------------------------------------------------------

  async get(sha: string, handlerId: string): Promise<CacheEntry | undefined> {
    if (!SHA_RE.test(sha) || !HANDLER_RE.test(handlerId)) return undefined;
    const dir = this.entryDir(sha, handlerId);
    const file = path.join(dir, 'result.json');
    try {
      const [text, st] = await Promise.all([fs.readFile(file, 'utf8'), fs.stat(file)]);
      const record = JSON.parse(text) as ResultRecord;
      if (record.schema !== RESULT_SCHEMA || record.source?.sha256 !== sha || record.handler?.id !== handlerId) return undefined;
      if (!(await isDir(path.join(dir, 'output')))) return undefined;
      return { sha256: sha, handlerId, dir, outputDir: path.join(dir, 'output'), record, lastUsedMs: st.mtimeMs };
    } catch {
      return undefined;
    }
  }

  /** Mark an entry as just used (moves it to the back of the eviction queue). */
  async touch(entry: CacheEntry): Promise<void> {
    const now = new Date();
    await fs.utimes(path.join(entry.dir, 'result.json'), now, now).catch(() => undefined);
    entry.lastUsedMs = now.getTime();
  }

  /** Touch several entries at once (a layered result and everything in its tree). */
  async touchAll(keys: readonly CacheKey[]): Promise<void> {
    const now = new Date();
    await Promise.all(
      keys.map((k) => (SHA_RE.test(k.sha256) && HANDLER_RE.test(k.handlerId) ? fs.utimes(path.join(this.entryDir(k.sha256, k.handlerId), 'result.json'), now, now).catch(() => undefined) : undefined)),
    );
  }

  /** The layered run saved with an entry, if there is one. */
  async readLayers(entry: CacheEntry): Promise<LayersRecord | undefined> {
    try {
      const record = JSON.parse(await fs.readFile(path.join(entry.dir, LAYERS_FILE), 'utf8')) as LayersRecord;
      if (record.schema !== 1 || !Array.isArray(record.nodes) || record.nodes.length === 0) return undefined;
      return record;
    } catch {
      return undefined;
    }
  }

  async writeLayers(entry: CacheEntry, record: LayersRecord): Promise<void> {
    const file = path.join(entry.dir, LAYERS_FILE);
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record));
    await renameWithRetry(tmp, file);
  }

  /** True when a layered run started at this entry (the user asked for it directly). */
  async hasLayers(entry: CacheEntry): Promise<boolean> {
    return fs
      .stat(path.join(entry.dir, LAYERS_FILE))
      .then((st) => st.isFile())
      .catch(() => false);
  }

  /** Entries the results list shows: every run the user started (children appear inside their tree). */
  async listRoots(): Promise<CacheEntry[]> {
    const out: CacheEntry[] = [];
    for (const e of await this.list()) if (e.record.layer !== 'child' || (await this.hasLayers(e))) out.push(e);
    return out;
  }

  /** Every complete entry, most recently used first. */
  async list(): Promise<CacheEntry[]> {
    const out: CacheEntry[] = [];
    for (const sha of await readdirSafe(this.root)) {
      if (!SHA_RE.test(sha)) continue;
      for (const handlerId of await readdirSafe(path.join(this.root, sha))) {
        if (!HANDLER_RE.test(handlerId)) continue;
        const entry = await this.get(sha, handlerId);
        if (entry) out.push(entry);
      }
    }
    return out.sort((a, b) => b.lastUsedMs - a.lastUsedMs);
  }

  // ----- writing --------------------------------------------------------------

  async begin(sha: string, handlerId: string): Promise<PendingWrite> {
    const finalDir = this.entryDir(sha, handlerId);
    const partial = path.join(this.root, sha, `.partial-${handlerId}-${process.pid}-${randomBytes(4).toString('hex')}`);
    const outputDir = path.join(partial, 'output');
    await fs.mkdir(outputDir, { recursive: true });
    let finished = false;
    return {
      outputDir,
      commit: async (record: ResultRecord): Promise<CacheEntry> => {
        finished = true;
        await fs.writeFile(path.join(partial, 'result.json'), `${JSON.stringify(record, null, 2)}\n`);
        if (await isDir(finalDir)) await rmWithRetry(finalDir);
        try {
          await renameWithRetry(partial, finalDir);
        } catch (err) {
          // Another window may have finished the same run first; use theirs.
          const theirs = await this.get(sha, handlerId);
          await rmWithRetry(partial).catch(() => undefined);
          if (theirs) return theirs;
          throw err;
        }
        const entry = await this.get(sha, handlerId);
        if (!entry) throw new Error('The result was written but cannot be read back from the cache.');
        return entry;
      },
      discard: async (): Promise<void> => {
        if (finished) return;
        finished = true;
        await rmWithRetry(partial).catch((err: unknown) => this.logger.warn(`could not remove ${partial}: ${(err as Error).message}`));
      },
    };
  }

  /** Change facts about a saved result whose files were added to. Does nothing when it is gone. */
  async update(entry: CacheEntry, change: Pick<ResultRecord, 'stats' | 'native'>): Promise<void> {
    const now = await this.get(entry.sha256, entry.handlerId);
    if (!now) return;
    const file = path.join(now.dir, 'result.json');
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify({ ...now.record, ...change }, null, 2)}\n`);
    await renameWithRetry(tmp, file);
  }

  async remove(sha: string, handlerId: string): Promise<void> {
    await rmWithRetry(this.entryDir(sha, handlerId));
    const shaDir = path.join(this.root, sha);
    if ((await readdirSafe(shaDir)).length === 0) await fs.rmdir(shaDir).catch(() => undefined);
  }

  /** Delete everything. Returns the number of bytes the results took. */
  async clear(): Promise<number> {
    const entries = await this.list();
    const bytes = entries.reduce((n, e) => n + (e.record.stats?.bytes ?? 0), 0);
    for (const name of await readdirSafe(this.root)) {
      await rmWithRetry(path.join(this.root, name)).catch((err: unknown) =>
        this.logger.warn(`could not remove ${name}: ${(err as Error).message}`),
      );
    }
    this.index = new Map();
    return bytes;
  }

  /** Remove least recently used entries until the cache fits its size limit. */
  async evict(keep?: CacheKey | readonly CacheKey[]): Promise<{ removed: number; freedBytes: number }> {
    const kept = new Set((keep === undefined ? [] : Array.isArray(keep) ? keep : [keep as CacheKey]).map((k) => `${k.sha256}/${k.handlerId}`));
    let removed = 0;
    let freedBytes = 0;
    // Leftovers of runs that crashed or were killed.
    for (const sha of await readdirSafe(this.root)) {
      if (!SHA_RE.test(sha)) continue;
      for (const name of await readdirSafe(path.join(this.root, sha))) {
        if (!name.startsWith('.partial-')) continue;
        const p = path.join(this.root, sha, name);
        const st = await fs.stat(p).catch(() => undefined);
        if (st && Date.now() - st.mtimeMs > STALE_PARTIAL_MS) await rmWithRetry(p).catch(() => undefined);
      }
    }
    const max = this.opts.maxBytes();
    if (!(max > 0)) return { removed, freedBytes };
    const entries = await this.list();
    let total = entries.reduce((n, e) => n + (e.record.stats?.bytes ?? 0), 0);
    for (const e of entries.slice().sort((a, b) => a.lastUsedMs - b.lastUsedMs)) {
      if (total <= max) break;
      if (kept.has(`${e.sha256}/${e.handlerId}`)) continue;
      const bytes = e.record.stats?.bytes ?? 0;
      try {
        await this.remove(e.sha256, e.handlerId);
        total -= bytes;
        freedBytes += bytes;
        removed++;
      } catch (err) {
        this.logger.warn(`could not evict ${e.dir}: ${(err as Error).message}`);
      }
    }
    if (removed > 0) this.logger.info(`cache: removed ${removed} old result(s) to stay under the size limit`);
    return { removed, freedBytes };
  }
}

/** Count files and bytes under a folder without following links. */
export async function folderStats(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(current, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) {
        files++;
        bytes += (await fs.stat(p).catch(() => undefined))?.size ?? 0;
      }
    }
  }
  return { files, bytes };
}

async function readdirSafe(dir: string): Promise<string[]> {
  try {
    return await fs.readdir(dir);
  } catch {
    return [];
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Windows briefly locks files that a virus scanner or indexer is reading; retry. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw err;
      await sleep(100 * (i + 1));
    }
  }
}

async function rmWithRetry(p: string): Promise<void> {
  await fs.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
