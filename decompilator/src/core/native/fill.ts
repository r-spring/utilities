import type { CacheEntry, ResultCache } from '../cache.js';
import { folderStats } from '../cache.js';
import { type NativeCounts, type ProgressReporter, UserError } from '../types.js';
import type { ExportSummary, FillOptions } from './ghidraSession.js';
import { decompileWorkers } from './resources.js';

/**
 * "Decompile All Functions": an export decompiles main and what it can in half a minute,
 * and leaves the rest until their file is opened. This does the rest at once, with
 * several decompilers side by side, so that the whole program can be read and searched.
 * It works in steps of a few seconds: functions opened meanwhile come in between, and it
 * can stop and go on later without losing anything.
 */

/** The part of a Ghidra session this needs. */
export interface Fillable {
  fill(outDir: string, o: FillOptions): Promise<ExportSummary>;
  fillSave(outDir: string): Promise<ExportSummary>;
  keep<T>(fn: () => Promise<T>): Promise<T>;
}

export interface FillAllOptions {
  /** Stop after about this long. Default: when everything is decompiled. */
  maxMs?: number | undefined;
  signal?: AbortSignal | undefined;
  progress?: ProgressReporter | undefined;
  workers?: number | undefined;
  /** How often to save the counts while it runs (default: every minute). */
  saveMs?: number | undefined;
}

const STEP_SECONDS = 5;
const FUNCTION_TIMEOUT_SECONDS = 60;

/** Returns the updated result; `record.native.pending` is 0 when nothing is left. */
export async function decompileAllFunctions(session: Fillable, cache: ResultCache, entry: CacheEntry, o: FillAllOptions = {}): Promise<CacheEntry> {
  const workers = o.workers ?? decompileWorkers();
  const startedAt = Date.now();
  let savedAt = startedAt;
  return session.keep(async () => {
    let first: number | undefined;
    try {
      for (;;) {
        const left = o.maxMs === undefined ? STEP_SECONDS : (o.maxMs - (Date.now() - startedAt)) / 1000;
        if (o.signal?.aborted || left <= 0) break;
        const s = await session.fill(entry.outputDir, { seconds: Math.max(1, Math.min(STEP_SECONDS, Math.round(left))), timeoutSeconds: FUNCTION_TIMEOUT_SECONDS, workers });
        const done = s.total - s.pending;
        first ??= done;
        const retrying = s.pending === 0 && s.retrying ? `, trying ${s.retrying} large one${s.retrying === 1 ? '' : 's'} again` : '';
        o.progress?.report({ message: `${done.toLocaleString('en-US')} of ${s.total.toLocaleString('en-US')} functions decompiled${timeLeft(done - first, s.pending, Date.now() - startedAt)}${retrying}` });
        if (s.pending === 0 && !s.retrying) break;
        if (Date.now() - savedAt >= (o.saveMs ?? 60_000)) {
          savedAt = Date.now();
          await cache.update(entry, { native: counts(entry, s), stats: entry.record.stats });
        }
      }
    } finally {
      // Also after a failure: what was decompiled until then is in the folder.
      const s = await session.fillSave(entry.outputDir).catch(() => undefined);
      if (s) await update(cache, entry, s);
    }
    const now = await cache.get(entry.sha256, entry.handlerId);
    if (!now) throw new UserError('The result was deleted while its functions were being decompiled.');
    return now;
  });
}

/** ", about 12 minutes left", once there is enough to go by. */
export function timeLeft(done: number, pending: number, elapsedMs: number): string {
  if (done < 50 || elapsedMs < 10_000 || pending === 0) return '';
  const minutes = ((elapsedMs / done) * pending) / 60_000;
  if (minutes < 1) return ', less than a minute left';
  if (minutes < 90) return `, about ${Math.round(minutes)} minute${Math.round(minutes) === 1 ? '' : 's'} left`;
  return `, about ${(minutes / 60).toFixed(1)} hours left`;
}

function counts(entry: CacheEntry, s: ExportSummary): NativeCounts {
  return { total: s.total, decompiled: s.decompiled, failed: s.failed, pending: s.pending, quick: entry.record.native?.quick === true };
}

async function update(cache: ResultCache, entry: CacheEntry, s: ExportSummary): Promise<void> {
  await cache.update(entry, { native: counts(entry, s), stats: await folderStats(entry.outputDir) });
}
