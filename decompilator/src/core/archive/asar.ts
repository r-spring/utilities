import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { openFileSource } from '../detect/source.js';
import { u32le, utf8 } from '../util/bytes.js';
import { DEFAULT_LIMITS, LimitError, LimitTracker, type ExtractLimits } from './limits.js';
import { OutputTree, type Target } from './outputTree.js';
import { resolveInside, sanitizeEntryPath } from './safePath.js';
import { UserError, errorMessage } from '../types.js';
import type { ExtractOptions, ExtractResult } from './zipExtract.js';

/**
 * Electron asar archives: a Chromium "pickle" holding a JSON file table, followed by
 * the file data. Files marked `unpacked` live next to the archive in `<name>.asar.unpacked/`.
 */

export class AsarError extends UserError {}

interface AsarNode {
  files?: Record<string, AsarNode>;
  size?: number;
  offset?: string | number;
  unpacked?: boolean;
  link?: string;
}

const MAX_HEADER = 256 * 1024 * 1024;

export interface AsarHeader {
  root: AsarNode;
  dataOffset: number;
}

export async function readAsarHeader(file: string): Promise<AsarHeader> {
  const src = await openFileSource(file);
  try {
    const pre = await src.read(0, 16);
    if (pre.length < 16 || u32le(pre, 0) !== 4) throw new AsarError('This is not an asar archive (bad header).');
    const headerSize = u32le(pre, 4);
    const jsonLength = u32le(pre, 12);
    if (jsonLength > MAX_HEADER || jsonLength + 8 > headerSize || 8 + headerSize > src.size) {
      throw new AsarError('The asar header is damaged or truncated.');
    }
    const json = await src.read(16, jsonLength);
    let root: AsarNode;
    try {
      root = JSON.parse(utf8(json)) as AsarNode;
    } catch (err) {
      throw new AsarError(`The asar file table is not valid JSON: ${errorMessage(err)}`);
    }
    if (!root || typeof root !== 'object' || !root.files) throw new AsarError('The asar file table has no "files".');
    return { root, dataOffset: 8 + headerSize };
  } finally {
    await src.close();
  }
}

export async function extractAsar(file: string, outDir: string, opts: ExtractOptions = {}): Promise<ExtractResult> {
  const limits: ExtractLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  const tracker = new LimitTracker(limits);
  const { root, dataOffset } = await readAsarHeader(file);
  const size = (await fsp.stat(file)).size;
  const unpackedRoot = `${file}.unpacked`;
  const result: ExtractResult = { files: 0, directories: 0, bytes: 0, skipped: 0, warnings: [], written: [] };
  const warn = (text: string): void => {
    if (result.warnings.length < 200) result.warnings.push(text);
  };

  // Flatten the tree first so limits can be checked before anything is written.
  const files: { name: string; node: AsarNode }[] = [];
  const dirs: string[] = [];
  const walk = (node: AsarNode, prefix: string, depth: number): void => {
    if (depth > 64) throw new AsarError('The asar file table is nested too deeply.');
    for (const [key, child] of Object.entries(node.files ?? {})) {
      const name = prefix ? `${prefix}/${key}` : key;
      if (child && typeof child === 'object' && child.files) {
        dirs.push(name);
        walk(child, name, depth + 1);
      } else if (child && typeof child === 'object') {
        files.push({ name, node: child });
      }
      if (files.length + dirs.length > limits.maxEntries) {
        throw new LimitError(`The archive has more than ${limits.maxEntries.toLocaleString('en-US')} entries.`);
      }
    }
  };
  walk(root, '', 0);
  const declared = files.reduce((n, f) => n + (typeof f.node.size === 'number' ? f.node.size : 0), 0);
  const largest = files.reduce<{ name: string; size: number } | undefined>(
    (m, f) => (typeof f.node.size === 'number' && (!m || f.node.size > m.size) ? { name: f.name, size: f.node.size } : m),
    undefined,
  );
  tracker.checkDeclared(declared, files.length + dirs.length, largest);

  await fsp.mkdir(outDir, { recursive: true });
  const tree = new OutputTree(outDir);
  for (const d of dirs) {
    const t = await tree.directory(d).catch((err: unknown) => ({ ok: false as const, reason: errorMessage(err) }));
    if (t.ok) result.directories++;
  }

  let done = 0;
  for (const { name, node } of files) {
    if (opts.signal?.aborted) {
      const err = new Error('cancelled');
      err.name = 'AbortError';
      throw err;
    }
    tracker.countEntry();
    if (++done % 200 === 0) opts.onProgress?.(done, files.length);
    if (node.link !== undefined) {
      result.skipped++;
      warn(`Skipped "${name}": it is a link, which is never created when unpacking.`);
      continue;
    }
    let target: Target;
    try {
      target = await tree.file(name);
    } catch (err) {
      result.skipped++;
      warn(`Skipped "${name}": ${errorMessage(err)}.`);
      continue;
    }
    if (!target.ok) {
      result.skipped++;
      warn(`Skipped "${name}": ${target.reason}.`);
      continue;
    }
    const fileSize = typeof node.size === 'number' && node.size >= 0 ? node.size : 0;
    try {
      if (node.unpacked) {
        const clean = sanitizeEntryPath(name);
        if (!clean.ok || clean.changed) throw new Error('its name is not safe to look up outside the archive');
        const from = resolveInside(unpackedRoot, clean.path);
        const meter = tracker.meter(name, fileSize, undefined);
        await pipeline(fs.createReadStream(from), meter, fs.createWriteStream(target.abs, { flags: 'wx' }), opts.signal ? { signal: opts.signal } : {});
      } else {
        const offset = dataOffset + Number(node.offset ?? NaN);
        if (!Number.isFinite(offset) || offset + fileSize > size) throw new Error('its data lies outside the archive');
        if (fileSize === 0) {
          await fsp.writeFile(target.abs, new Uint8Array(0), { flag: 'wx' });
        } else {
          const meter = tracker.meter(name, fileSize, fileSize);
          await pipeline(
            fs.createReadStream(file, { start: offset, end: offset + fileSize - 1 }),
            meter,
            fs.createWriteStream(target.abs, { flags: 'wx' }),
            opts.signal ? { signal: opts.signal } : {},
          );
        }
      }
    } catch (err) {
      if (err instanceof LimitError || opts.signal?.aborted) throw err;
      result.skipped++;
      const where = node.unpacked ? ' (stored outside the archive in app.asar.unpacked, which was not found next to it)' : '';
      warn(`Could not unpack "${name}"${where}: ${errorMessage(err)}.`);
      await fsp.rm(target.abs, { force: true }).catch(() => undefined);
      continue;
    }
    result.files++;
    if (result.written.length < 50_000) result.written.push(target.rel);
  }
  if (tree.renamed > 0) warn(`${tree.renamed} name(s) were changed to be safe on this system.`);
  result.bytes = tracker.totalBytes;
  return result;
}
