import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_LIMITS } from '../archive/limits.js';
import { folderStats } from '../cache.js';
import type { ChildHint, HandlerContext } from '../types.js';
import { formatBytes } from '../util/bytes.js';

/**
 * Shared by the handlers that unpack with an external program (7-Zip, innounp,
 * innoextract, lessmsi, UPX): link removal, a disk watchdog, and the child files worth following.
 */

/**
 * Remove symbolic links an unpacker created (tar and RAR archives can hold them). A link
 * could point outside the output folder; nothing in Decompilator follows them anyway.
 */
export async function removeLinks(root: string): Promise<number> {
  let removed = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let list: Dirent[];
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isSymbolicLink()) {
        await fs.unlink(p).catch(() => undefined);
        removed++;
      } else if (d.isDirectory()) stack.push(p);
    }
  }
  return removed;
}

/** Every file under `root`, relative and "/" separated, up to `max`. */
export async function listOutput(root: string, max = 50_000): Promise<string[]> {
  const out: string[] = [];
  const stack = [''];
  while (stack.length > 0 && out.length < max) {
    const rel = stack.pop() as string;
    let list: Dirent[];
    try {
      list = await fs.readdir(path.join(root, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of list) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) stack.push(r);
      else if (d.isFile()) out.push(r);
    }
  }
  return out.sort();
}

/** The most an unpacker may write in this run. */
export function unpackBudget(ctx: HandlerContext): { bytes: number; files: number } {
  return {
    bytes: Math.min(DEFAULT_LIMITS.maxTotalBytes, ctx.budget?.bytes ?? Infinity),
    files: Math.min(DEFAULT_LIMITS.maxEntries, ctx.budget?.files ?? Infinity),
  };
}

/**
 * Watch an output folder while an external unpacker writes to it, and call `stop` when
 * it grows past the limit: archive headers can lie about sizes (zip bombs). The folder is
 * measured less often when measuring takes long, so a large tree costs little.
 */
export function watchOutput(dir: string, limit: { bytes: number; files: number }, stop: (why: string) => void): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async (): Promise<void> => {
    const t = Date.now();
    const s = await folderStats(dir);
    if (stopped) return;
    if (s.bytes > limit.bytes) {
      stopped = true;
      stop(`It unpacks to more than ${formatBytes(limit.bytes)}, the limit.`);
      return;
    }
    if (s.files > limit.files) {
      stopped = true;
      stop(`It holds more than ${limit.files.toLocaleString('en-US')} files, the limit.`);
      return;
    }
    timer = setTimeout(() => void tick(), Math.max(1000, (Date.now() - t) * 5));
  };
  timer = setTimeout(() => void tick(), 1000);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}

/**
 * Files in an unpacked installer or archive that are plainly its main content:
 * an Electron app's code (resources/app.asar), the app package electron-builder puts in
 * its NSIS installers, and the only file of a single-file archive.
 */
export function mainFiles(written: readonly string[]): ChildHint[] {
  const out: ChildHint[] = [];
  const asar = written.filter((w) => /(^|\/)resources\/app\.asar$/i.test(w)).sort((a, b) => a.length - b.length)[0];
  if (asar) out.push({ path: asar, main: true, note: "the Electron app's code" });
  const builder = written.filter((w) => /(^|\/)\$PLUGINSDIR\/app-(64|32|arm64)\.7z$/i.test(w)).sort((a, b) => (a.includes('app-64') ? -1 : b.includes('app-64') ? 1 : 0))[0];
  if (builder && !asar) out.push({ path: builder, main: true, note: 'the app packed by electron-builder' });
  if (written.length === 1 && written[0] && out.length === 0) out.push({ path: written[0], main: true, note: 'the only file inside' });
  return out;
}

/** A plain file name for a tool's output, from the original name. */
export function outputName(original: string, fallback: string): string {
  const base = Array.from(original, (c) => (c.charCodeAt(0) < 0x20 ? '_' : c)).join('');
  const cleaned = base.replace(/[\\/<>:"|?*]+/g, '_').replace(/^[.\s]+/, '').slice(0, 150);
  return cleaned.length > 0 ? cleaned : fallback;
}
