import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import type { CacheEntry, ResultCache } from '../cache.js';
import { AiError, isInside } from './access.js';

/**
 * Results are named by a short id: the first 16 hex digits of the input's SHA-256 and
 * the handler, e.g. `3f2a9c1b7d4e8a01:java-vineflower`. The full 64-digit hash works too.
 */

const ID_RE = /^([0-9a-f]{8,64}):([a-z0-9][a-z0-9-]*)$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export function resultId(entry: { sha256: string; handlerId: string }): string {
  return `${entry.sha256.slice(0, 16)}:${entry.handlerId}`;
}

export function resultKey(entry: { sha256: string; handlerId: string }): string {
  return `${entry.sha256}:${entry.handlerId}`;
}

/** Find a saved result by id. Throws an AiError with what to do next when there is none. */
export async function findResult(cache: ResultCache, id: string): Promise<CacheEntry> {
  const m = ID_RE.exec(id.trim().toLowerCase());
  if (!m) {
    throw new AiError(`${JSON.stringify(id)} is not a result id. Result ids look like "3f2a9c1b7d4e8a01:java-vineflower"; decompile and list_results return them.`);
  }
  const [, prefix = '', handlerId = ''] = m;
  let names: string[];
  try {
    names = await fs.readdir(cache.root);
  } catch {
    names = [];
  }
  const shas = names.filter((n) => SHA_RE.test(n) && n.startsWith(prefix));
  const found: CacheEntry[] = [];
  for (const sha of shas) {
    const e = await cache.get(sha, handlerId);
    if (e) found.push(e);
  }
  if (found.length === 0) {
    throw new AiError(`There is no saved result ${JSON.stringify(id)}. It may have been deleted to keep the cache small; decompile the file again, or call list_results.`);
  }
  if (found.length > 1) throw new AiError(`The id ${JSON.stringify(id)} matches ${found.length} results; give more digits of the hash.`);
  return found[0] as CacheEntry;
}

/**
 * Turn a path inside a result (as the model wrote it) into a path on disk, refusing
 * anything that would leave the result's output folder.
 */
export async function resolveInside(outputDir: string, rel: string | undefined): Promise<{ abs: string; rel: string }> {
  const text = (rel ?? '').replace(/\\/g, '/').trim();
  if (text.includes('\0')) throw new AiError('The path contains a NUL character.');
  // A single leading "/" ("/com/x/A.java") is read as relative to the result: models often add one.
  if (/^[a-zA-Z]:/.test(text) || text.startsWith('//')) {
    throw new AiError(`${JSON.stringify(rel)} is an absolute path. Give a path inside the result, as list_files shows it.`);
  }
  const segments = text.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..')) throw new AiError(`${JSON.stringify(rel)} goes outside the result ("..").`);
  const abs = segments.length > 0 ? path.join(outputDir, ...segments) : outputDir;
  let real: string;
  try {
    real = await fs.realpath(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new AiError(`The result has no ${JSON.stringify(segments.join('/'))}. Call list_files to see what it holds.`);
    }
    throw err;
  }
  const realRoot = await fs.realpath(outputDir);
  if (!isInside(realRoot, real)) throw new AiError(`${JSON.stringify(rel)} leads outside the result.`);
  return { abs: real, rel: segments.join('/') };
}

export interface TreeEntry {
  /** "/" separated, relative to the result's output folder. */
  path: string;
  dir: boolean;
  size: number;
}

export interface TreeWalk {
  entries: TreeEntry[];
  /** Entries that matched, including the ones not returned. */
  total: number;
  /** The walk stopped before the end (too many entries). */
  incomplete: boolean;
}

/**
 * Walk a folder in a stable order (folders and files sorted by name, depth first),
 * without following links. `match` filters files; folders are listed only when no
 * filter is given.
 */
export async function walkTree(
  root: string,
  opts: { depth: number; offset: number; limit: number; match?: RegExp | undefined; maxVisit?: number | undefined; prefix?: string | undefined },
): Promise<TreeWalk> {
  const maxVisit = opts.maxVisit ?? 250_000;
  const entries: TreeEntry[] = [];
  let total = 0;
  let visited = 0;
  let incomplete = false;
  const prefix = opts.prefix ? `${opts.prefix}/` : '';

  const visit = async (dir: string, rel: string, depth: number): Promise<void> => {
    let list: Dirent[];
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of list) {
      if (incomplete) return;
      if (++visited > maxVisit) {
        incomplete = true;
        return;
      }
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!opts.match) {
          if (total >= opts.offset && entries.length < opts.limit) entries.push({ path: prefix + childRel, dir: true, size: 0 });
          total++;
        }
        if (depth < opts.depth) await visit(full, childRel, depth + 1);
      } else if (e.isFile()) {
        if (opts.match && !opts.match.test(prefix + childRel)) continue;
        if (total >= opts.offset && entries.length < opts.limit) {
          const st = await fs.stat(full).catch(() => undefined);
          entries.push({ path: prefix + childRel, dir: false, size: st?.size ?? 0 });
        }
        total++;
      }
    }
  };
  await visit(root, '', 1);
  return { entries, total, incomplete };
}

/**
 * A glob as a RegExp over "/" separated paths: `*` and `?` stay inside one folder,
 * `**` crosses folders, `{a,b}` is either. A pattern without "/" matches the file
 * name in any folder ("*.java" finds every Java file).
 */
export function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\//, '');
  if (g.length > 500) throw new AiError('The pattern is too long (500 characters at most).');
  let re = '';
  let inBrace = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i] as string;
    if (c === '*') {
      if (g[i + 1] === '*') {
        // "**/" matches zero or more folders; a trailing "**" matches everything.
        if (g[i + 2] === '/') {
          re += '(?:[^/]*/)*';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      inBrace++;
      re += '(?:';
    } else if (c === '}' && inBrace > 0) {
      inBrace--;
      re += ')';
    } else if (c === ',' && inBrace > 0) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  if (inBrace > 0) throw new AiError(`The pattern ${JSON.stringify(glob)} has an unclosed "{".`);
  const anchored = g.includes('/') ? `^${re}$` : `(?:^|/)${re}$`;
  return new RegExp(anchored, 'i');
}
