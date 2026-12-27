import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import type { CacheEntry, ResultCache } from '../core/cache.js';
import type { Dispatcher } from '../core/dispatcher.js';
import { decompileAllFunctions } from '../core/native/fill.js';
import { finishQuickLook } from '../core/native/finish.js';
import type { GhidraSessions } from '../core/native/ghidraSession.js';
import { errorMessage, type Logger } from '../core/types.js';
import type { CacheFileSystemProvider } from './fsProvider.js';
import { SCHEME, cachePathFor, outputUri } from './fsProvider.js';
import { ResultNode } from './resultsView.js';

const keyOf = (e: CacheEntry): string => `${e.sha256}/${e.handlerId}`;

/**
 * Work on native results that goes on while the user reads: the full analysis after a
 * quick look (in the status bar), and "Decompile All Functions" (a notification with
 * Cancel). One of each per result.
 */
export class NativeRuns implements vscode.Disposable {
  private readonly finishing = new Map<string, AbortController>();
  private readonly filling = new Set<string>();
  /** Results whose full analysis the user stopped: not started again by itself. */
  private readonly stopped = new Set<string>();
  /** Results whose functions are all to be decompiled once the full analysis is finished. */
  private readonly thenAll = new Set<string>();

  constructor(
    private readonly deps: {
      sessions: GhidraSessions;
      dispatcher: Dispatcher;
      cache: ResultCache;
      files: CacheFileSystemProvider;
      logger: Logger;
      analysisTimeoutMs: () => number;
      refresh: () => void;
    },
  ) {}

  dispose(): void {
    for (const stop of this.finishing.values()) stop.abort();
  }

  isFinishing(entry: CacheEntry): boolean {
    return this.finishing.has(keyOf(entry));
  }

  /** After a quick look was shown: start its full analysis, unless the user stopped it before. */
  autoFinish(entry: CacheEntry): void {
    if (entry.record.native?.quick && !this.stopped.has(keyOf(entry))) void this.finish(entry);
  }

  /** Before a result is made anew: its running analysis would only be in the way. */
  async cancel(entry: CacheEntry): Promise<void> {
    this.finishing.get(keyOf(entry))?.abort();
    await this.deps.sessions.stopFinishing(entry.sha256);
  }

  stop(entry: CacheEntry): void {
    const key = keyOf(entry);
    this.stopped.add(key);
    this.thenAll.delete(key);
    this.finishing.get(key)?.abort();
  }

  async finish(entry: CacheEntry): Promise<void> {
    const key = keyOf(entry);
    if (this.finishing.has(key)) return;
    this.stopped.delete(key);
    const stop = new AbortController();
    this.finishing.set(key, stop);
    this.deps.refresh();
    const { name } = entry.record.source;
    let done: CacheEntry | undefined;
    try {
      done = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Decompilator, full analysis of ${name}` }, (progress) =>
        finishQuickLook(this.deps, entry, {
          timeoutMs: this.deps.analysisTimeoutMs(),
          signal: stop.signal,
          progress: { report: (u) => progress.report(u.message !== undefined ? { message: u.message } : {}) },
        }),
      );
    } catch (err) {
      if (!stop.signal.aborted) {
        this.stopped.add(key);
        this.deps.logger.warn(`full analysis of ${name}: ${errorMessage(err)}`);
        void vscode.window.showWarningMessage(`${name}: the full analysis did not finish, so the quick look stays. ${errorMessage(err)}`);
      }
    } finally {
      this.finishing.delete(key);
      this.deps.refresh();
    }
    if (!done) return;
    await this.reloadOpenFiles(done);
    if (this.thenAll.delete(key)) {
      await this.decompileAll(done);
      return;
    }
    const { primary, native } = done.record;
    const before = entry.record.native?.total ?? 0;
    const n = (x: number): string => x.toLocaleString('en-US');
    const choice = await vscode.window.showInformationMessage(
      `${name}: the full analysis is finished${native ? ` (${n(native.total)} functions; the quick look had ${n(before)})` : ''}.`,
      ...(primary ? ['Open Main File'] : []),
    );
    if (choice === 'Open Main File' && primary) {
      await vscode.window.showTextDocument(outputUri(done.sha256, done.handlerId, primary), { preview: false });
    }
  }

  async decompileAll(entry: CacheEntry): Promise<void> {
    const { cache, sessions, logger } = this.deps;
    const now = await cache.get(entry.sha256, entry.handlerId);
    if (!now) return;
    const key = keyOf(now);
    const { name, path: source } = now.record.source;
    if (now.record.native?.quick) {
      // The full analysis replaces every file: decompiling them all twice would be a waste.
      this.thenAll.add(key);
      void vscode.window.showInformationMessage(`${name}: all functions are decompiled as soon as the full analysis is finished.`);
      await this.finish(now);
      return;
    }
    if (this.filling.has(key)) return;
    this.filling.add(key);
    try {
      const done = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Decompilator: ${name}`, cancellable: true },
        async (progress, token) => {
          const stop = new AbortController();
          const sub = token.onCancellationRequested(() => {
            progress.report({ message: 'stopping…' });
            stop.abort();
          });
          try {
            progress.report({ message: 'opening the analysed program…' });
            const session = (await sessions.openSaved(now.sha256, { signal: stop.signal })) ?? (await sessions.open(source, { signal: stop.signal }));
            return await decompileAllFunctions(session, cache, now, { signal: stop.signal, progress: { report: (u) => progress.report(u.message !== undefined ? { message: u.message } : {}) } });
          } catch (err) {
            if (stop.signal.aborted) return undefined;
            throw err;
          } finally {
            sub.dispose();
          }
        },
      );
      if (done) {
        await this.reloadOpenFiles(done);
        const native = done.record.native;
        if (native && native.pending === 0) {
          void vscode.window
            .showInformationMessage(`${name}: ${native.decompiled.toLocaleString('en-US')} functions are decompiled${native.failed > 0 ? `, ${native.failed.toLocaleString('en-US')} failed` : ''}.`, 'Search Them…')
            .then((c) => (c ? vscode.commands.executeCommand('decompilator.results.addToWorkspace', new ResultNode(done)) : undefined));
        }
      }
    } catch (err) {
      logger.warn(`decompile all functions of ${name}: ${errorMessage(err)}`);
      void vscode.window.showErrorMessage(`${name}: ${errorMessage(err)}`);
    } finally {
      this.filling.delete(key);
      this.deps.refresh();
    }
  }

  /** Open editors on this result show the new text; those whose file has another name now close. */
  private async reloadOpenFiles(entry: CacheEntry): Promise<void> {
    const prefix = `/${entry.sha256}/${entry.handlerId}/`;
    const changed: vscode.Uri[] = [];
    const gone: vscode.Uri[] = [];
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme !== SCHEME || !doc.uri.path.startsWith(prefix)) continue;
      const file = cachePathFor(this.deps.cache.root, doc.uri);
      const there = file !== undefined && (await fs.stat(file).then((s) => s.isFile(), () => false));
      (there ? changed : gone).push(doc.uri);
    }
    this.deps.files.notifyChanged(changed);
    for (const uri of gone) this.deps.files.notifyRemoved(uri);
  }
}
