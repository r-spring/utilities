import * as vscode from 'vscode';
import * as path from 'node:path';
import { HandlerRegistry } from '../core/registry.js';
import { Dispatcher, type CandidateInfo } from '../core/dispatcher.js';
import type { LayeredOptions, LayeredOutcome } from '../core/pipeline.js';
import { ResultCache } from '../core/cache.js';
import { Toolbox } from '../core/toolchain/toolbox.js';
import { ToolchainManager } from '../core/toolchain/manager.js';
import { createDefaultHandlers } from '../core/handlers/index.js';
import { renderFailureReport, renderIdentifyReport, renderLayersReport, renderRunReport, summarizeLayers } from '../core/report.js';
import { errorMessage, type HandlerEnvironment, type ProgressUpdate } from '../core/types.js';
import { formatBytes } from '../core/util/bytes.js';
import { readConfig } from './config.js';
import { CacheFileSystemProvider, SCHEME, cachePathFor, outputUri } from './fsProvider.js';
import { REPORT_SCHEME, ReportProvider } from './reports.js';
import { LayerTreeNode, PathNode, ResultNode, ResultsTreeProvider, VIEW_ID } from './resultsView.js';
import { allowTools, createConfirm, createDownloadConfirm, forgetAllowedTools } from './confirm.js';
import { clearTools } from './tools.js';
import { ToolsPage } from './toolsPage.js';
import { registerAi } from './ai.js';
import { registerRustEngine } from './rustEngine.js';
import { GhidraProjectStore } from '../core/native/ghidraProject.js';
import { GhidraSessions } from '../core/native/ghidraSession.js';
import { nativePendingResolver } from './nativeFiles.js';
import { NativeRuns } from './nativeRuns.js';

/** Closed when the window closes (deactivate waits for it). */
let nativeSessionsToClose: GhidraSessions | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const logger = vscode.window.createOutputChannel('Decompilator', { log: true });
  context.subscriptions.push(logger);
  const version = String((context.extension.packageJSON as { version?: string }).version ?? 'dev');
  logger.info(`Decompilator ${version} starting`);

  const storage = context.globalStorageUri.fsPath;
  const cache = new ResultCache(path.join(storage, 'cache'), { maxBytes: () => readConfig().cacheMaxBytes, logger });
  // DECOMPILATOR_TOOLCHAIN_DIR lets tests and shared machines keep downloads elsewhere.
  const toolchainDir = process.env['DECOMPILATOR_TOOLCHAIN_DIR']?.trim() || path.join(storage, 'toolchain');
  const manager = new ToolchainManager(toolchainDir, { logger });
  const toolbox = new Toolbox({
    manager,
    settings: () => readConfig().tools,
    confirmDownload: createDownloadConfirm(toolchainDir),
    logger,
  });
  // Native programs: one Ghidra process per open program, analysed projects saved by SHA-256.
  const ghidraProjects = new GhidraProjectStore(path.join(storage, 'ghidra-projects'), { logger });
  const nativeSessions = new GhidraSessions({
    toolbox,
    resourcesDir: context.extensionPath,
    store: ghidraProjects,
    logger,
    processTimeoutMs: () => readConfig().processTimeoutMs,
  });
  nativeSessionsToClose = nativeSessions;
  const env: HandlerEnvironment = {
    logger,
    toolbox,
    resourcesDir: context.extensionPath,
    get processTimeoutMs() {
      return readConfig().processTimeoutMs;
    },
    nativeSessions,
    get quickLookBytes() {
      return readConfig().quickLookBytes;
    },
  };
  const registry = new HandlerRegistry();
  for (const h of createDefaultHandlers()) registry.register(h);
  const toolsPage = new ToolsPage({
    toolbox,
    manager,
    logger,
    media: vscode.Uri.joinPath(context.extensionUri, 'media'),
    allowTools: (ids) => allowTools(context, ids),
  });
  context.subscriptions.push(toolsPage);
  /** The downloads a run waited for when the user picked "Choose Tools…" instead; asking for them forgets them. */
  let chosenInstead: readonly string[] | undefined;
  const takeChosenInstead = (): readonly string[] | undefined => {
    const ids = chosenInstead;
    chosenInstead = undefined;
    return ids;
  };
  const confirmExternal = createConfirm(context, {
    storageDir: toolchainDir,
    chooseTools: (ids) => {
      chosenInstead = ids;
      void toolsPage.open(ids);
    },
  });
  const dispatcher = new Dispatcher({ registry, env, cache, confirmExternal, extensionVersion: version });

  const fsProvider = new CacheFileSystemProvider(cache.root, nativePendingResolver(nativeSessions, cache, logger));
  const reports = new ReportProvider();
  const tree: ResultsTreeProvider = new ResultsTreeProvider(cache, (entry) => nativeRuns.isFinishing(entry));
  const nativeRuns = new NativeRuns({
    sessions: nativeSessions,
    dispatcher,
    cache,
    files: fsProvider,
    logger,
    analysisTimeoutMs: () => readConfig().backgroundAnalysisMs,
    refresh: () => tree.refresh(),
  });
  const view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: tree, showCollapseAll: true });
  context.subscriptions.push(
    nativeRuns,
    vscode.workspace.registerFileSystemProvider(SCHEME, fsProvider, {
      isCaseSensitive: process.platform === 'linux',
      isReadonly: true,
    }),
    vscode.workspace.registerTextDocumentContentProvider(REPORT_SCHEME, reports),
    view,
  );

  // ----- helpers ---------------------------------------------------------------

  const requireTrust = (): boolean => {
    if (vscode.workspace.isTrusted) return true;
    void vscode.window.showWarningMessage(
      'Decompilator does not decompile in Restricted Mode, because it runs external tools. Trust this workspace to use it ("Manage Workspace Trust").',
    );
    return false;
  };

  /** Files to work on: the clicked/selected ones, or ask. Folders and non-disk items are skipped with a message. */
  /** A results-view item or a `decompilator:` URI as a file on disk (results live in the cache folder). */
  const asDiskUri = (item: unknown): vscode.Uri | undefined => {
    if (item instanceof ResultNode) return vscode.Uri.file(item.entry.record.source.path);
    if (item instanceof LayerTreeNode) return asDiskUri(item.sourceUri());
    if (item instanceof PathNode && !item.isDirectory) return asDiskUri(outputUri(item.result.entry.sha256, item.result.entry.handlerId, item.rel));
    if (item instanceof vscode.Uri) {
      if (item.scheme !== SCHEME) return item;
      const p = cachePathFor(cache.root, item);
      return p ? vscode.Uri.file(p) : undefined;
    }
    return undefined;
  };

  const resolveTargets = async (uri: unknown, uris: unknown, many: boolean): Promise<vscode.Uri[]> => {
    let list: vscode.Uri[];
    if (Array.isArray(uris) && uris.length > 0 && uris.every((u) => u instanceof vscode.Uri)) list = (uris as vscode.Uri[]).map((u) => asDiskUri(u) ?? u);
    else if (uri instanceof vscode.Uri || uri instanceof ResultNode || uri instanceof LayerTreeNode || uri instanceof PathNode) {
      const disk = asDiskUri(uri);
      list = disk ? [disk] : [];
    } else {
      const picked = await vscode.window.showOpenDialog({ canSelectMany: many, canSelectFiles: true, canSelectFolders: false, openLabel: 'Choose' });
      list = picked ?? [];
    }
    const files: vscode.Uri[] = [];
    for (const u of list) {
      if (u.scheme !== 'file') {
        void vscode.window.showWarningMessage(`Decompilator works on files on disk; "${path.basename(u.path)}" is not one.`);
        continue;
      }
      try {
        const st = await vscode.workspace.fs.stat(u);
        if (st.type & vscode.FileType.Directory) {
          void vscode.window.showInformationMessage(`"${path.basename(u.fsPath)}" is a folder. Decompilator works on single files; pick a file inside it.`);
          continue;
        }
      } catch {
        void vscode.window.showWarningMessage(`"${u.fsPath}" cannot be read.`);
        continue;
      }
      files.push(u);
    }
    return many ? files : files.slice(0, 1);
  };

  const toVsProgress = (p: vscode.Progress<{ message?: string; increment?: number }>) => ({
    report(u: ProgressUpdate): void {
      p.report({ ...(u.message !== undefined ? { message: u.message } : {}), ...(u.increment !== undefined ? { increment: u.increment } : {}) });
    },
  });

  const showOutcome = async (name: string, outcome: LayeredOutcome): Promise<void> => {
    if (outcome.status === 'cancelled') {
      vscode.window.setStatusBarMessage(`Decompilator: cancelled ${name}`, 5000);
      return;
    }
    if (outcome.status === 'failed') {
      const first = outcome.message.split('\n')[0] ?? outcome.message;
      // Not awaited: the command finishes while the message waits for the user.
      void vscode.window.showErrorMessage(first, 'Show Details', 'Show Log').then((choice) => {
        if (choice === 'Show Details') {
          void reports.show(`${name} (failed)`, renderFailureReport(name, outcome.message, outcome.attempts, outcome.report));
        } else if (choice === 'Show Log') {
          logger.show(true);
        }
      });
      return;
    }
    const { entry, fromCache, layers } = outcome;
    tree.refresh();
    const node = tree.nodeFor(entry);
    // The most interesting result of the run: the decompiled code at the end of the main chain.
    const open = outcome.open ?? (entry.record.primary ? { entry, file: entry.record.primary, language: entry.record.language } : undefined);
    const primary = open?.file;
    if (open) {
      try {
        const doc = await vscode.workspace.openTextDocument(outputUri(open.entry.sha256, open.entry.handlerId, open.file));
        const lang = open.language;
        const shown = lang && doc.languageId === 'plaintext' ? await vscode.languages.setTextDocumentLanguage(doc, lang) : doc;
        await vscode.window.showTextDocument(shown, { preview: false });
      } catch (err) {
        logger.warn(`could not open ${primary}: ${errorMessage(err)}`);
      }
    }
    if (!primary || view.visible) {
      try {
        await view.reveal(node, { select: true, focus: !primary, expand: true });
      } catch (err) {
        logger.debug(`reveal failed: ${errorMessage(err)}`);
      }
    }
    const layered = layers.nodes.length > 1 || layers.skipped.length > 0;
    const failedInside = layers.nodes.filter((n) => n.id > 0 && (n.status === 'failed' || n.status === 'timeout' || n.status === 'limit')).length;
    if (fromCache) {
      vscode.window.setStatusBarMessage(`Decompilator: opened the saved result for ${name}${layered ? ` (${summarizeLayers(layers)})` : ''}. Use "Decompile Again" to redo it.`, 8000);
    } else if (failedInside > 0) {
      void vscode.window.showWarningMessage(`${name}: ${summarizeLayers(layers)}. ${failedInside} file(s) inside could not be decompiled.`, 'Show Details').then((c) => {
        if (c === 'Show Details') void reports.show(`${name} (run details)`, renderLayersReport(layers, entry.record));
      });
    } else if (layered) {
      vscode.window.setStatusBarMessage(`Decompilator: ${name}: ${summarizeLayers(layers)}`, 10000);
    }
    const related = fromCache ? undefined : entry.record.related;
    if (related) {
      // Not awaited: the command finishes while the message waits for the user.
      const action = `Decompile ${related.name}`;
      void vscode.window.showInformationMessage(related.reason, action).then((c) => {
        if (c === action) return vscode.commands.executeCommand('decompilator.decompile', vscode.Uri.file(related.path));
        return undefined;
      });
    }
    nativeRuns.autoFinish(entry);
    if (fromCache || failedInside > 0) {
      // already said
    } else if (entry.record.warnings.length > 0) {
      const more = entry.record.warnings.length > 1 ? ` (+${entry.record.warnings.length - 1} more)` : '';
      void vscode.window.showWarningMessage(`${name}: ${entry.record.warnings[0] ?? ''}${more}`, 'Show Details').then((c) => {
        if (c === 'Show Details') void reports.show(`${name} (run details)`, renderRunReport(entry.record));
      });
    }
  };

  /** False when the user went to the tools page instead: files after this one are left alone. */
  const runDecompile = async (uri: vscode.Uri, opts: Pick<LayeredOptions, 'mode' | 'handlerId' | 'ignoreCache'>): Promise<boolean> => {
    const name = path.basename(uri.fsPath);
    const deep = readConfig().deep;
    takeChosenInstead();
    const outcome = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Decompilator${opts.mode === 'deep' ? ' (deeply)' : ''}: ${name}`, cancellable: true },
      async (progress, token) => {
        const ac = new AbortController();
        const sub = token.onCancellationRequested(() => ac.abort());
        try {
          return await dispatcher.decompileLayers(uri.fsPath, {
            ...opts,
            limits: deep.limits,
            decompileNativeCode: deep.decompileNativeCode,
            signal: ac.signal,
            progress: toVsProgress(progress),
          });
        } finally {
          sub.dispose();
        }
      },
    );
    const waitsFor = takeChosenInstead();
    if (outcome.status === 'cancelled' && waitsFor) {
      toolsPage.offer(name, waitsFor, () => runDecompile(uri, opts));
      return false;
    }
    await showOutcome(name, outcome);
    return true;
  };

  const runEach = async (targets: readonly vscode.Uri[], opts: Parameters<typeof runDecompile>[1]): Promise<void> => {
    for (const target of targets) if (!(await runDecompile(target, opts))) return;
  };

  const describeAvailability = (c: CandidateInfo): string =>
    c.availability.available
      ? `ready${c.availability.tool?.version ? ` (${c.availability.tool.name} ${c.availability.tool.version})` : ''}`
      : `not available: ${c.availability.reason}`;

  const register = (id: string, fn: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: unknown[]) => {
        try {
          return await fn(...args);
        } catch (err) {
          logger.error(`${id}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
          void vscode.window.showErrorMessage(`Decompilator: ${errorMessage(err)}`);
          return undefined;
        }
      }),
    );
  };

  // ----- commands --------------------------------------------------------------

  register('decompilator.decompile', async (uri, uris) => {
    if (!requireTrust()) return;
    await runEach(await resolveTargets(uri, uris, true), { mode: 'follow' });
  });

  register('decompilator.decompileDeeply', async (uri, uris) => {
    if (!requireTrust()) return;
    await runEach(await resolveTargets(uri, uris, true), { mode: 'deep' });
  });

  register('decompilator.decompileAgain', async (uri, uris) => {
    if (!requireTrust()) return;
    await runEach(await resolveTargets(uri, uris, true), { mode: 'follow', ignoreCache: true });
  });

  register('decompilator.decompileWithChoice', async (uri) => {
    if (!requireTrust()) return;
    const [target] = await resolveTargets(uri, undefined, false);
    if (!target) return;
    const info = await dispatcher.identify(target.fsPath);
    type Item = vscode.QuickPickItem & { handlerId?: string };
    const items: Item[] = [];
    if (info.candidates.length > 0) items.push({ label: 'For the detected format', kind: vscode.QuickPickItemKind.Separator });
    for (const c of info.candidates) {
      items.push({ label: c.handler.displayName, description: c.format.label, detail: describeAvailability(c), handlerId: c.handler.id });
    }
    if (info.others.length > 0) items.push({ label: 'Other handlers (run anyway)', kind: vscode.QuickPickItemKind.Separator });
    for (const c of info.others) {
      items.push({ label: c.handler.displayName, description: `takes ${c.handler.formats.slice(0, 4).join(', ')}`, detail: describeAvailability(c), handlerId: c.handler.id });
    }
    const pick = await vscode.window.showQuickPick(items, {
      title: `Decompile ${path.basename(target.fsPath)} with…`,
      placeHolder: info.report.matches[0] ? `Detected: ${info.report.matches[0].label}` : 'No format detected',
      matchOnDetail: true,
    });
    if (!pick?.handlerId) return;
    await runDecompile(target, { mode: 'follow', handlerId: pick.handlerId });
  });

  register('decompilator.detectFormat', async (uri) => {
    const [target] = await resolveTargets(uri, undefined, false);
    if (!target) return;
    const info = await dispatcher.identify(target.fsPath);
    await reports.show(`${path.basename(target.fsPath)} (format)`, renderIdentifyReport(info));
  });

  register('decompilator.clearCache', async () => {
    const entries = await cache.list();
    if (entries.length === 0) {
      void vscode.window.showInformationMessage('Decompilator: there are no saved results.');
      return;
    }
    const bytes = entries.reduce((n, e) => n + e.record.stats.bytes, 0);
    const ok = await vscode.window.showWarningMessage(
      `Delete all ${entries.length} saved Decompilator result(s) (${formatBytes(bytes)})?`,
      { modal: true, detail: 'Open result files will close or show as missing. Source files are not touched.' },
      'Delete',
    );
    if (ok !== 'Delete') return;
    const freed = await cache.clear();
    // The analysed Ghidra projects go too; their sessions close first.
    await nativeSessions.closeAll();
    await ghidraProjects.clear();
    fsProvider.notifyRemoved();
    tree.refresh();
    void vscode.window.showInformationMessage(`Decompilator: cleared ${formatBytes(freed)}.`);
  });

  register('decompilator.openOutputChannel', () => logger.show(true));

  register('decompilator.forgetAllowedTools', async () => {
    const n = await forgetAllowedTools(context);
    void vscode.window.showInformationMessage(
      n > 0 ? `Decompilator will ask again before running ${n} tool(s).` : 'No tools were set to "Always Allow".',
    );
  });

  register('decompilator.manageTools', () => toolsPage.open());

  register('decompilator.clearTools', async () => {
    if (await clearTools(manager)) toolsPage.refresh();
  });

  register('decompilator.results.refresh', () => tree.refresh());

  /** The result behind a results-view item: a run, or a layer inside one. */
  const asResult = (node: unknown): ResultNode | undefined => (node instanceof ResultNode ? node : node instanceof LayerTreeNode ? node.result : undefined);

  register('decompilator.results.openPrimary', async (node) => {
    const r = asResult(node);
    if (!r?.entry.record.primary) return;
    await vscode.window.showTextDocument(outputUri(r.entry.sha256, r.entry.handlerId, r.entry.record.primary), { preview: false });
  });

  register('decompilator.results.showDetails', async (node) => {
    const r = asResult(node);
    if (!r) return;
    const layers = node instanceof ResultNode ? await cache.readLayers(r.entry) : undefined;
    const text = layers && layers.nodes.length > 0 ? renderLayersReport(layers, r.entry.record) : renderRunReport(r.entry.record);
    await reports.show(`${r.entry.record.source.name} (run details)`, text);
  });

  register('decompilator.results.decompileAgain', async (node) => {
    const r = asResult(node);
    if (!r || !requireTrust()) return;
    const source = vscode.Uri.file(r.entry.record.source.path);
    try {
      await vscode.workspace.fs.stat(source);
    } catch {
      void vscode.window.showWarningMessage(`The source file is no longer at ${r.entry.record.source.path}.`);
      return;
    }
    const saved = await cache.readLayers(r.entry);
    await runDecompile(source, { mode: saved?.mode ?? 'follow', handlerId: r.entry.handlerId, ignoreCache: true });
  });

  register('decompilator.results.decompileAll', async (node) => {
    const r = asResult(node);
    if (r && requireTrust()) await nativeRuns.decompileAll(r.entry);
  });

  register('decompilator.results.finishAnalysis', async (node) => {
    const r = asResult(node);
    if (r && requireTrust()) await nativeRuns.finish(r.entry);
  });

  register('decompilator.results.stopAnalysis', (node) => {
    const r = asResult(node);
    if (r) nativeRuns.stop(r.entry);
  });

  register('decompilator.results.addToWorkspace', async (node) => {
    const r = asResult(node);
    if (!r) return;
    const folder = vscode.Uri.file(r.entry.outputDir);
    const existing = vscode.workspace.workspaceFolders ?? [];
    if (existing.some((f) => f.uri.fsPath === folder.fsPath)) {
      void vscode.window.showInformationMessage('This result is already in the workspace.');
      return;
    }
    if (!vscode.workspace.workspaceFile || existing.length === 0) {
      const go = await vscode.window.showWarningMessage(
        'Add this result to the workspace?',
        {
          modal: true,
          detail:
            'Search, Go to File and other workspace features will include the decompiled files. Adding a folder to this window makes it a multi-root workspace, and VS Code restarts its extensions to do that.',
        },
        'Add Folder',
      );
      if (go !== 'Add Folder') return;
    }
    vscode.workspace.updateWorkspaceFolders(existing.length, 0, { uri: folder, name: `${r.entry.record.source.name} (decompiled)` });
  });

  register('decompilator.results.remove', async (node) => {
    const r = asResult(node);
    if (!r) return;
    await nativeRuns.cancel(r.entry);
    // A run takes its inner layers along (unless another run uses them).
    const layers = node instanceof ResultNode ? await cache.readLayers(r.entry) : undefined;
    await cache.remove(r.entry.sha256, r.entry.handlerId);
    fsProvider.notifyRemoved(outputUri(r.entry.sha256, r.entry.handlerId));
    if (layers) {
      const used = new Set<string>();
      for (const other of await cache.listRoots()) {
        for (const n of (await cache.readLayers(other))?.nodes ?? []) if (n.result) used.add(`${n.result.sha256}/${n.result.handlerId}`);
      }
      for (const n of layers.nodes.slice(1)) {
        if (!n.result || used.has(`${n.result.sha256}/${n.result.handlerId}`)) continue;
        const child = await cache.get(n.result.sha256, n.result.handlerId);
        if (child && child.record.layer === 'child' && !(await cache.hasLayers(child))) await cache.remove(child.sha256, child.handlerId).catch(() => undefined);
      }
    }
    tree.refresh();
  });

  // Tools for AI agents: language model tools, the MCP server offered to VS Code, its setup command.
  registerAi(context, { dispatcher, registry, cache, toolbox, logger, toolchainDir, version, nativeSessions });
  // Thin wrapper delegating static inspection, deep open, diffing and doctor to Verified Rust Decompilator-RS.
  registerRustEngine(context, { toolbox, cache, reports, logger, requireTrust, resolveTargets });

  // ----- housekeeping ----------------------------------------------------------

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('decompilator.cache.maxSizeMB')) {
        void cache.evict().then(() => tree.refresh());
      }
      if (e.affectsConfiguration('decompilator')) toolsPage.refresh();
    }),
  );
  const startup = setTimeout(() => {
    void cache.evict().catch((err: unknown) => logger.warn(`cache cleanup failed: ${errorMessage(err)}`));
    void manager.cleanStaging().catch((err: unknown) => logger.warn(`toolchain cleanup failed: ${errorMessage(err)}`));
  }, 10_000);
  context.subscriptions.push({ dispose: () => clearTimeout(startup) });
}

export function deactivate(): Promise<void> | undefined {
  // Everything else is disposed through context.subscriptions. Ghidra sessions are
  // asked to stop (they save renamed functions) and killed if they do not.
  const sessions = nativeSessionsToClose;
  nativeSessionsToClose = undefined;
  return sessions?.dispose();
}
