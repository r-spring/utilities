import * as fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import * as path from 'node:path';
import type { CacheEntry, CacheKey, ResultCache } from './cache.js';
import { detectFile } from './detect/index.js';
import type { Dispatcher, DispatcherDeps, RunSession } from './dispatcher.js';
import { DEFAULT_LAYER_LIMITS, hasOutput, type LayerLimits, type LayerMode, type LayerNode, type LayersRecord, type SkipCount } from './layers.js';
import { SKIP_LABELS, interestRank, judgeReport, skipByName } from './select.js';
import type { Attempt, ChildHint, DetectionReport, Handler, ProgressReporter } from './types.js';
import { errorMessage, nullProgress } from './types.js';
import { sha256File } from './util/hash.js';

/**
 * The layered pipeline: decompile a file, then the files its handler unpacked, and so
 * on, building one tree (source → layer → layer → code).
 *
 * - Breadth first, so every layer is filled before the next one starts.
 * - Each file is decompiled once per run, by SHA-256; a repeat is linked to the first.
 *   That also rules out cycles (a file containing itself, an archive bomb that repeats).
 * - Limits: depth, total bytes and files written, number of files, wall time, and time per
 *   file. What a limit stops is recorded, never dropped silently.
 * - Results stay in the cache one entry per file and layer; the tree is saved with the
 *   first layer's entry, so opening it again needs no work.
 */

export interface LayeredOptions {
  mode: LayerMode;
  /** Run this handler for the first layer. */
  handlerId?: string | undefined;
  ignoreCache?: boolean | undefined;
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
  limits?: Partial<LayerLimits> | undefined;
  /** Let native-code decompilers (Ghidra) take native files found inside other files. */
  decompileNativeCode?: boolean | undefined;
}

export type LayeredOutcome =
  | {
      status: 'ok';
      /** The first layer's result. */
      entry: CacheEntry;
      layers: LayersRecord;
      /** True when the whole tree came from the cache. */
      fromCache: boolean;
      attempts: Attempt[];
      report: DetectionReport | undefined;
      /** The most interesting result, to open first. */
      open: { entry: CacheEntry; file: string; language: string | null } | undefined;
      /** Cache entries by node id. */
      entries: Map<number, CacheEntry>;
    }
  | { status: 'failed'; message: string; attempts: Attempt[]; report?: DetectionReport | undefined }
  | { status: 'cancelled'; attempts: Attempt[] };

/** Files read from one output folder before giving up on the rest (counted as skipped). */
const MAX_SCAN_FILES = 50_000;

class Cancelled extends Error {}

export async function runLayers(dispatcher: Dispatcher, deps: DispatcherDeps, filePath: string, opts: LayeredOptions): Promise<LayeredOutcome> {
  const started = Date.now();
  const limits: LayerLimits = { ...DEFAULT_LAYER_LIMITS, ...definedOnly(opts.limits ?? {}) };
  const signal = opts.signal ?? new AbortController().signal;
  const progress = opts.progress ?? nullProgress;
  const logger = deps.env.logger;
  const cache = deps.cache;
  const session: RunSession = { allowedTools: new Set(), declinedTools: new Set(), declinedHandlers: new Set() };
  const rootName = path.basename(filePath);

  let first = await dispatcher.decompile(filePath, { handlerId: opts.handlerId, ignoreCache: opts.ignoreCache, signal, progress, session, layer: 'root' });
  // A result saved by 0.3.0 does not know which of its files are worth a look; make it again.
  if (first.status === 'ok' && first.fromCache && first.entry.record.layer === undefined && !opts.ignoreCache) {
    first = await dispatcher.decompile(filePath, { handlerId: first.entry.handlerId, ignoreCache: true, signal, progress, session, layer: 'root' });
  }
  if (first.status !== 'ok') return first;
  const root = first.entry;

  if (first.fromCache && !opts.ignoreCache) {
    const saved = await cache.readLayers(root);
    if (saved && (saved.mode === 'deep' || saved.mode === opts.mode)) {
      const entries = await loadEntries(cache, saved);
      if (entries && !(await hasSecondBest(dispatcher, saved, entries, opts))) {
        await cache.touchAll(keysOf(saved));
        return { status: 'ok', entry: root, layers: saved, fromCache: true, attempts: first.attempts, report: first.report, open: openOf(saved, entries), entries };
      }
    }
  }

  const nodes: LayerNode[] = [];
  const entries = new Map<number, CacheEntry>();
  const reports = new Map<number, DetectionReport>();
  const bySha = new Map<string, number>();
  const skipped = new Map<string, SkipCount>();
  const limitNotes = new Set<string>();
  let bytes = root.record.stats.bytes;
  let files = root.record.stats.files;
  let ran = 1;

  const skip = (reason: string, example: string, count = 1): void => {
    const s = skipped.get(reason) ?? { reason, label: SKIP_LABELS[reason] ?? reason, count: 0, examples: [] };
    s.count += count;
    if (s.examples.length < 5 && example) s.examples.push(example);
    skipped.set(reason, s);
  };

  const rootNode = nodeFromEntry({ id: 0, parent: null, rel: rootName, depth: 0 }, root, first.fromCache);
  rootNode.size = root.record.source.size;
  nodes.push(rootNode);
  entries.set(0, root);
  bySha.set(root.sha256, 0);

  const crumb = (n: LayerNode): string => {
    const names: string[] = [];
    for (let c: LayerNode | undefined = n; c && names.length < 3; c = c.parent === null ? undefined : nodes[c.parent]) names.unshift(c.name);
    return `layer ${n.depth + 1}: ${names.join(' › ')}`;
  };

  const limitReached = (): string | undefined => {
    if (ran >= limits.maxNodes) return `The run stopped after ${limits.maxNodes} files, its limit ("decompilator.deep.maxFiles").`;
    if (Date.now() - started > limits.maxWallMs) return `The run stopped after ${Math.round(limits.maxWallMs / 60000)} minutes, its time limit ("decompilator.deep.maxMinutes").`;
    if (bytes >= limits.maxTotalBytes) return `The run stopped after writing ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MB, its size limit ("decompilator.deep.maxSizeMB").`;
    if (files >= limits.maxTotalFiles) return `The run stopped after writing ${limits.maxTotalFiles.toLocaleString('en-US')} files, its limit.`;
    return undefined;
  };

  /** Pick, detect and hash the files of a node's output that deserve a layer of their own. */
  const expand = async (parent: LayerNode, entry: CacheEntry): Promise<number[]> => {
    const req = entry.record.children;
    if (!req) return [];
    const deep = opts.mode === 'deep';
    const outDir = entry.outputDir;
    const picked: { rel: string; size: number; hint?: ChildHint | undefined }[] = [];
    const seen = new Set<string>();
    for (const hint of req.files ?? []) {
      if (seen.has(hint.path)) continue;
      if (!deep && !hint.main) {
        parent.deeper = true;
        continue;
      }
      const st = await fs.lstat(path.join(outDir, ...hint.path.split('/'))).catch(() => undefined);
      if (!st?.isFile()) {
        if (st?.isSymbolicLink()) skip('link', hint.path);
        continue;
      }
      seen.add(hint.path);
      picked.push({ rel: hint.path, size: st.size, hint });
    }
    if (req.scan) {
      if (!deep) parent.deeper = true;
      else {
        const roots = req.scan === true ? [''] : req.scan;
        const found = await scanOutput(outDir, roots, signal, skip);
        const ranked = found.filter((f) => !seen.has(f.rel)).sort((a, b) => nameRank(a.rel) - nameRank(b.rel) || depthOf(a.rel) - depthOf(b.rel) || a.rel.localeCompare(b.rel));
        for (const f of ranked) {
          seen.add(f.rel);
          picked.push(f);
        }
      }
    }
    if (picked.length === 0) return [];
    // Main files first, then the handler's other picks, then what the scan found.
    picked.sort((a, b) => Number(b.hint?.main ?? false) - Number(a.hint?.main ?? false) || Number(b.hint !== undefined) - Number(a.hint !== undefined));

    const childDepth = parent.depth + 1;
    const ids: number[] = [];
    const realOut = await fs.realpath(outDir).catch(() => outDir);
    let followed = 0;
    for (let i = 0; i < picked.length; i++) {
      if (signal.aborted) throw new Cancelled();
      const p = picked[i] as (typeof picked)[number];
      const main = p.hint?.main === true;
      const abs = path.join(outDir, ...p.rel.split('/'));
      // Never leave the output folder, whatever links an unpacker left behind.
      const real = await fs.realpath(abs).catch(() => undefined);
      if (!real || !isInside(realOut, real)) {
        skip('link', p.rel);
        continue;
      }
      if (!p.hint) {
        const byName = skipByName(p.rel, p.size);
        if (byName) {
          skip(byName, p.rel);
          continue;
        }
      }
      if (followed >= limits.maxChildrenPerLayer) {
        skip('layer-limit', p.rel, picked.length - i);
        limitNotes.add(`At most ${limits.maxChildrenPerLayer} files were taken from one layer; the rest are counted as skipped.`);
        break;
      }
      const tDetect = Date.now();
      let report: DetectionReport;
      try {
        report = await detectFile(abs);
      } catch (err) {
        skip('unknown', p.rel);
        logger.debug(`${p.rel}: cannot be read: ${errorMessage(err)}`);
        continue;
      }
      const detectMs = Date.now() - tDetect;
      const verdict = judgeReport(report, dispatcher.candidates(report), { allowNative: opts.decompileNativeCode === true || main });
      if (!verdict.follow) {
        // Main files too: one nothing can open (an app's plain entry script) stays in
        // its parent's output, counted with the rest that was left alone.
        skip(verdict.reason, p.rel);
        continue;
      }
      if (childDepth > limits.maxDepth) {
        if (main) {
          ids.push(addNode(parent, p.rel, p.size, { status: 'limit', reason: `Not opened: it is ${childDepth} layers deep, below the depth limit of ${limits.maxDepth} ("decompilator.deep.maxDepth").`, report }, p.hint));
        } else skip('depth-limit', p.rel);
        limitNotes.add(`Files more than ${limits.maxDepth} layers deep were not opened ("decompilator.deep.maxDepth").`);
        continue;
      }
      let sha: string;
      try {
        sha = await sha256File(abs, signal);
      } catch (err) {
        if (signal.aborted) throw new Cancelled();
        skip('unknown', p.rel);
        logger.debug(`${p.rel}: cannot be read: ${errorMessage(err)}`);
        continue;
      }
      followed++;
      const twin = bySha.get(sha);
      if (twin !== undefined) {
        const id = addNode(parent, p.rel, p.size, { status: 'linked', reason: `The same file as "${nodes[twin]?.path ?? ''}", decompiled once.`, report, sha }, p.hint);
        (nodes[id] as LayerNode).linkedTo = twin;
        ids.push(id);
        continue;
      }
      const id = addNode(parent, p.rel, p.size, { status: 'pending', report, sha, detectMs }, p.hint);
      bySha.set(sha, id);
      reports.set(id, report);
      ids.push(id);
    }
    return ids;
  };

  const addNode = (
    parent: LayerNode,
    rel: string,
    size: number,
    o: { status: LayerNode['status']; reason?: string; report?: DetectionReport; sha?: string; detectMs?: number },
    hint: ChildHint | undefined,
  ): number => {
    const id = nodes.length;
    const top = o.report?.matches[0];
    const node: LayerNode = {
      id,
      parent: parent.id,
      path: rel,
      name: rel.slice(rel.lastIndexOf('/') + 1),
      sha256: o.sha ?? null,
      size,
      depth: parent.depth + 1,
      status: o.status,
      ...(o.reason ? { reason: o.reason } : {}),
      ...(top ? { format: { id: top.id, label: top.label } } : {}),
      warnings: [],
      timings: { detectMs: o.detectMs ?? 0, runMs: 0 },
      ...(hint?.main ? { main: true } : {}),
      ...(hint?.note ? { note: hint.note } : {}),
      children: [],
    };
    nodes.push(node);
    parent.children.push(id);
    return id;
  };

  /** Decompile one pending node. */
  const runNode = async (node: LayerNode, parentEntry: CacheEntry): Promise<void> => {
    const abs = path.join(parentEntry.outputDir, ...node.path.split('/'));
    const ctl = new AbortController();
    const onAbort = (): void => ctl.abort();
    signal.addEventListener('abort', onAbort);
    const left = limits.maxWallMs - (Date.now() - started);
    const nodeLimit = Math.max(1000, Math.min(limits.maxNodeMs, left));
    const timer = setTimeout(() => ctl.abort(), nodeLimit);
    const label = crumb(node);
    const tRun = Date.now();
    ran++;
    let out: Awaited<ReturnType<Dispatcher['decompile']>>;
    try {
      progress.report({ message: `${label}…` });
      out = await dispatcher.decompile(abs, {
        sha256: node.sha256 ?? undefined,
        report: reports.get(node.id),
        session,
        layer: 'child',
        excludeNative: !(opts.decompileNativeCode === true || node.main === true),
        ignoreCache: opts.ignoreCache,
        signal: ctl.signal,
        progress: { report: (u) => progress.report({ ...u, message: u.message ? `${label}: ${u.message}` : undefined }) },
        budget: { bytes: Math.max(0, limits.maxTotalBytes - bytes), files: Math.max(0, limits.maxTotalFiles - files) },
      });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
    node.timings.runMs = Date.now() - tRun;
    if (signal.aborted || session.stopped) throw new Cancelled();
    if (out.status === 'cancelled') {
      node.status = 'timeout';
      node.reason = `Stopped after ${Math.round(nodeLimit / 60000)} minute(s), the time limit for one file ("decompilator.deep.maxMinutesPerFile").`;
      return;
    }
    if (out.status === 'failed') {
      const a = out.attempts;
      node.status = a.length > 0 && a.every((x) => x.outcome === 'unavailable') ? 'unavailable' : a.some((x) => x.outcome === 'declined') && !a.some((x) => x.outcome === 'failed') ? 'declined' : 'failed';
      node.reason = out.message;
      return;
    }
    Object.assign(node, nodeFromEntry({ id: node.id, parent: node.parent, rel: node.path, depth: node.depth }, out.entry, out.fromCache), {
      main: node.main,
      note: node.note,
      children: node.children,
      sha256: node.sha256,
      size: node.size,
      timings: { detectMs: node.timings.detectMs, runMs: out.fromCache ? 0 : node.timings.runMs },
    });
    if (node.main === undefined) delete node.main;
    if (node.note === undefined) delete node.note;
    entries.set(node.id, out.entry);
    bytes += out.entry.record.stats.bytes;
    files += out.entry.record.stats.files;
  };

  try {
    const queue: number[] = [0];
    while (queue.length > 0) {
      if (signal.aborted) throw new Cancelled();
      const id = queue.shift() as number;
      const node = nodes[id] as LayerNode;
      const entry = entries.get(id);
      if (!entry) continue;
      for (const kidId of await expand(node, entry)) {
        const kid = nodes[kidId] as LayerNode;
        if (kid.status !== 'pending') continue;
        const stop = limitReached();
        if (stop) {
          kid.status = 'limit';
          kid.reason = stop;
          limitNotes.add(stop);
          continue;
        }
        await runNode(kid, entry);
        if (hasOutput(kid)) queue.push(kidId);
      }
    }
  } catch (err) {
    if (err instanceof Cancelled || signal.aborted) return { status: 'cancelled', attempts: first.attempts };
    throw err;
  }

  const record: LayersRecord = {
    schema: 1,
    mode: opts.mode,
    nodes,
    skipped: [...skipped.values()].sort((a, b) => b.count - a.count),
    limits: [...limitNotes],
    open: chooseOpen(nodes),
    totals: { nodes: nodes.length, files, bytes, ms: Date.now() - started },
    limitsUsed: limits,
    finishedAt: new Date().toISOString(),
    extensionVersion: deps.extensionVersion ?? 'dev',
  };
  try {
    await cache.writeLayers(root, record);
  } catch (err) {
    logger.warn(`the layer tree could not be saved: ${errorMessage(err)}`);
  }
  const keep = keysOf(record);
  await cache.touchAll(keep);
  void cache.evict(keep).catch((err: unknown) => logger.warn(`cache eviction failed: ${errorMessage(err)}`));
  const counts = nodes.length > 1 ? `${nodes.length} layers` : 'one layer';
  logger.info(`${rootName}: ${counts}, ${skipped.size > 0 ? `skipped ${[...skipped.values()].map((s) => `${s.count} ${s.reason}`).join(', ')}` : 'nothing skipped'}`);
  return { status: 'ok', entry: root, layers: record, fromCache: false, attempts: first.attempts, report: first.report, open: openOf(record, entries), entries };
}

function nodeFromEntry(base: { id: number; parent: number | null; rel: string; depth: number }, entry: CacheEntry, fromCache: boolean): LayerNode {
  const r = entry.record;
  return {
    id: base.id,
    parent: base.parent,
    path: base.rel,
    name: base.rel.slice(base.rel.lastIndexOf('/') + 1),
    sha256: entry.sha256,
    size: r.source.size,
    depth: base.depth,
    status: fromCache ? 'cached' : 'ok',
    format: { id: r.format.id, label: r.format.label },
    handler: { id: r.handler.id, displayName: r.handler.displayName },
    result: { sha256: entry.sha256, handlerId: entry.handlerId },
    primary: r.primary,
    language: r.language,
    warnings: r.warnings,
    timings: { detectMs: r.timings.detectMs, runMs: fromCache ? 0 : r.timings.runMs },
    stats: r.stats,
    children: [],
  };
}

/** Languages people read most easily come first. */
const LANGUAGE_SCORE: Readonly<Record<string, number>> = {
  java: 3,
  kotlin: 3,
  csharp: 3,
  python: 3,
  javascript: 3,
  typescript: 3,
  c: 2,
  cpp: 2,
  smali: 1,
};

/**
 * The result to open: readable source over listings, the chain of main files (what the
 * file really is) over side files, and deeper over shallower. A file that was opened
 * further, such as a minified script, is shown as what came out of it, never raw.
 */
export function chooseOpen(nodes: readonly LayerNode[]): { node: number; file: string } | null {
  const mainChain = (n: LayerNode): boolean => {
    for (let c: LayerNode | undefined = n; c && c.parent !== null; c = nodes[c.parent]) if (!c.main) return false;
    return true;
  };
  const openedFurther = (n: LayerNode): boolean =>
    n.children.some((id) => {
      const c = nodes[id];
      return c !== undefined && c.path === n.primary && hasOutput(c) && !!c.primary;
    });
  let best: { node: number; file: string; score: number } | undefined;
  for (const n of nodes) {
    if (!hasOutput(n) || !n.primary || openedFurther(n)) continue;
    const score = (LANGUAGE_SCORE[n.language ?? ''] ?? (n.language ? 1 : 0)) * 100 + (mainChain(n) ? 50 : 0) + n.depth * 10;
    if (!best || score > best.score) best = { node: n.id, file: n.primary, score };
  }
  return best ? { node: best.node, file: best.file } : null;
}

function openOf(record: LayersRecord, entries: Map<number, CacheEntry>): { entry: CacheEntry; file: string; language: string | null } | undefined {
  if (!record.open) return undefined;
  const entry = entries.get(record.open.node);
  if (!entry) return undefined;
  return { entry, file: record.open.file, language: record.nodes[record.open.node]?.language ?? null };
}

function keysOf(record: LayersRecord): CacheKey[] {
  const out: CacheKey[] = [];
  for (const n of record.nodes) if (n.result) out.push(n.result);
  return out;
}

/** Every node's cache entry, or undefined when one is gone (evicted or deleted). */
async function loadEntries(cache: ResultCache, record: LayersRecord): Promise<Map<number, CacheEntry> | undefined> {
  const out = new Map<number, CacheEntry>();
  for (const n of record.nodes) {
    if (!hasOutput(n) || !n.result) continue;
    const e = await cache.get(n.result.sha256, n.result.handlerId);
    if (!e) return undefined;
    out.set(n.id, e);
  }
  return out;
}

/**
 * Whether a saved tree has a file that was left closed, or opened second best, because the
 * user said no to a tool or it was missing, and that tool can run now. The tree is then
 * built again; everything else in it still comes from the cache.
 */
async function hasSecondBest(dispatcher: Dispatcher, record: LayersRecord, entries: ReadonlyMap<number, CacheEntry>, opts: LayeredOptions): Promise<boolean> {
  for (const n of record.nodes) {
    if (n.id === 0) continue; // the first layer was checked when it came from the cache
    const usable = (h: Handler): boolean => !h.nativeCode || opts.decompileNativeCode === true || n.main === true;
    const entry = entries.get(n.id);
    if (entry) {
      if (await dispatcher.isSecondBest(entry, usable)) return true;
    } else if ((n.status === 'declined' || n.status === 'unavailable') && n.format && (await dispatcher.canOpen(n.format.id, usable))) return true;
  }
  return false;
}

/** Files under the given folders of an output, without following links. Names are filtered later. */
async function scanOutput(
  outDir: string,
  roots: readonly string[],
  signal: AbortSignal,
  skip: (reason: string, example: string, count?: number) => void,
): Promise<{ rel: string; size: number }[]> {
  const out: { rel: string; size: number }[] = [];
  const stack = [...roots].reverse();
  let over = 0;
  while (stack.length > 0) {
    if (signal.aborted) throw new Cancelled();
    const rel = stack.pop() as string;
    let list: Dirent[];
    try {
      list = await fs.readdir(path.join(outDir, ...rel.split('/').filter(Boolean)), { withFileTypes: true });
    } catch {
      continue;
    }
    list.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    for (const d of list) {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      if (d.isSymbolicLink()) skip('link', childRel);
      else if (d.isDirectory()) stack.push(childRel);
      else if (d.isFile()) {
        if (out.length >= MAX_SCAN_FILES) {
          over++;
          continue;
        }
        const st = await fs.lstat(path.join(outDir, ...childRel.split('/'))).catch(() => undefined);
        if (st?.isFile()) out.push({ rel: childRel, size: st.size });
      }
    }
  }
  if (over > 0) skip('scan-limit', '', over);
  return out;
}

const LIKELY_CODE = new Set(
  '.dll .exe .jar .war .ear .apk .aab .xapk .apks .dex .class .asar .pyc .pyo .wasm .so .dylib .node .msi .cab .7z .zip .nupkg .vsix .crx .xpi .rar .tar .gz .tgz .bz2 .xz .zst .iso .deb .rpm .whl .egg .js .mjs .cjs .bin .dat .pyz .pkg .appx .msix'.split(' '),
);

/** Cheap order before reading anything: likely code first, then files without an extension. */
function nameRank(rel: string): number {
  const ext = path.posix.extname(rel.slice(rel.lastIndexOf('/') + 1)).toLowerCase();
  if (LIKELY_CODE.has(ext)) return 0;
  return ext === '' ? 1 : 2;
}

function depthOf(rel: string): number {
  return rel.split('/').length;
}

function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function definedOnly<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && !(typeof v === 'number' && !Number.isFinite(v)))) as Partial<T>;
}

/** Order children for display: by interest, then path. */
export function sortForDisplay(nodes: readonly LayerNode[], ids: readonly number[]): number[] {
  return ids.slice().sort((a, b) => {
    const na = nodes[a] as LayerNode;
    const nb = nodes[b] as LayerNode;
    return Number(nb.main ?? false) - Number(na.main ?? false) || interestRank(na.format?.id) - interestRank(nb.format?.id) || na.path.localeCompare(nb.path);
  });
}
