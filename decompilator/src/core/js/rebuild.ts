import * as fs from 'node:fs/promises';
import { OutputTree } from '../archive/outputTree.js';
import { type ParsedSourceMap, pickPrimarySource } from './sourceMap.js';

/**
 * Writing the original files a set of source maps carries into one folder tree.
 * Paths are already cleaned by `parseSourceMap`; `OutputTree` checks each one again
 * (no "..", no absolute paths, no device names) and renames collisions.
 */

export interface RebuildOptions {
  maxFiles?: number | undefined;
  maxBytes?: number | undefined;
}

export interface WrittenSource {
  /** Relative to the rebuild root, "/" separated. */
  rel: string;
  raw: string;
  ignored: boolean;
}

export interface RebuildResult {
  written: WrittenSource[];
  /** Cleaned names of sources the maps list without their content. */
  missing: string[];
  /** Names that could not be written, with the reason. */
  skipped: string[];
  /** Index-map sections stored in other files. */
  externalSections: string[];
  bytes: number;
  /** True when a file or size limit stopped the rebuild early. */
  truncated: boolean;
  /** The file to open first, relative to the rebuild root. */
  primary: string | undefined;
}

const DEFAULTS = { maxFiles: 200_000, maxBytes: 4 * 1024 * 1024 * 1024 };

export async function rebuildSources(maps: readonly ParsedSourceMap[], root: string, options: RebuildOptions = {}): Promise<RebuildResult> {
  const maxFiles = options.maxFiles ?? DEFAULTS.maxFiles;
  const maxBytes = options.maxBytes ?? DEFAULTS.maxBytes;
  const tree = new OutputTree(root);
  const result: RebuildResult = { written: [], missing: [], skipped: [], externalSections: [], bytes: 0, truncated: false, primary: undefined };
  // The same file often appears in several maps (every chunk of a build lists its runtime).
  const seen = new Map<string, string>();
  const withContent = new Set<string>();
  const missing = new Set<string>();
  // OutputTree makes the folders below its root; the root itself only once there is a file.
  let rootMade = false;

  for (const map of maps) {
    result.externalSections.push(...map.externalSections);
    for (const s of map.sources) {
      if (s.content === undefined) {
        missing.add(s.path);
        continue;
      }
      withContent.add(s.path);
      const key = `${s.raw}\u0000${s.path}`;
      if (seen.get(key) === s.content) continue;
      if (result.written.length >= maxFiles || result.bytes + s.content.length > maxBytes) {
        result.truncated = true;
        continue;
      }
      const target = await tree.file(s.path);
      if (!target.ok) {
        result.skipped.push(`${s.raw}: ${target.reason}`);
        continue;
      }
      if (!rootMade) {
        await fs.mkdir(root, { recursive: true });
        rootMade = true;
      }
      await fs.writeFile(target.abs, s.content, { encoding: 'utf8', flag: 'wx' });
      seen.set(key, s.content);
      result.bytes += Buffer.byteLength(s.content, 'utf8');
      result.written.push({ rel: target.rel, raw: s.raw, ignored: s.ignored });
    }
  }
  // A name listed without content in one map may come with content in another.
  result.missing = [...missing].filter((p) => !withContent.has(p)).sort();
  result.primary = pickPrimarySource(result.written.map((w) => ({ path: w.rel, ignored: w.ignored })));
  return result;
}
