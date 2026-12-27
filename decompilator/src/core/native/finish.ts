import type { CacheEntry, ResultCache } from '../cache.js';
import type { Dispatcher } from '../dispatcher.js';
import { newSession } from '../dispatcher.js';
import { extensionForFormat } from '../handlers/common.js';
import { type ProgressReporter, UserError } from '../types.js';
import { sha256File } from '../util/hash.js';
import type { GhidraSessions } from './ghidraSession.js';

/** Run the full analysis behind a quick look, and replace the result with what it finds. */
export async function finishQuickLook(
  deps: { sessions: GhidraSessions; dispatcher: Dispatcher; cache: ResultCache },
  entry: CacheEntry,
  o: { timeoutMs: number; signal?: AbortSignal | undefined; progress?: ProgressReporter | undefined },
): Promise<CacheEntry> {
  const { source, format } = entry.record;
  if ((await sha256File(source.path, o.signal).catch(() => '')) !== entry.sha256) {
    throw new UserError(`${source.name} is gone or was changed, so its full analysis cannot run.`);
  }
  await deps.sessions.finishAnalysis(entry.sha256, { path: source.path, name: source.name, extension: extensionForFormat(format.id, source.name) }, o);

  const layers = await deps.cache.readLayers(entry);
  // The user allowed Ghidra for this file when the quick look was made.
  const session = newSession();
  session.allowedTools.add('ghidra');
  const r = await deps.dispatcher.decompile(source.path, {
    handlerId: entry.handlerId,
    ignoreCache: true,
    keepAnalysis: true,
    sha256: entry.sha256,
    layer: entry.record.layer,
    session,
    signal: o.signal,
    progress: o.progress,
  });
  if (r.status === 'cancelled') throw new UserError('Cancelled.');
  if (r.status === 'failed') throw new UserError(r.message);
  if (layers) await deps.cache.writeLayers(r.entry, layers);
  return r.entry;
}
