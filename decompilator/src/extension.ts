import * as vscode from 'vscode';
import * as path from 'node:path';
import { DecompilerFsProvider, SCHEME } from './fs/decompileFsProvider.js';
import { HandlerRegistry } from './dispatcher/registry.js';
import { Dispatcher } from './dispatcher/dispatcher.js';
import { detect } from './dispatcher/detect.js';
import { registerAllHandlers } from './handlers/index.js';
import { getLogger, disposeLogger } from './util/logger.js';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const logger = getLogger();
  logger.info(`Decompilator activating (extension version ${context.extension.packageJSON.version})`);

  const memfs = new DecompilerFsProvider();
  context.subscriptions.push(
    vscode.workspace.registerFileSystemProvider(SCHEME, memfs, {
      isCaseSensitive: true,
      isReadonly: false,
    }),
  );

  const registry = new HandlerRegistry();
  await registerAllHandlers(registry);
  logger.info(
    `registered ${registry.all().length} handler(s) covering formats: ${registry.formats().join(', ') || '(none — stub)'}`,
  );

  const dispatcher = new Dispatcher(registry, memfs, context);

  // -------- decompile (primary command) --------
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'decompilator.decompile',
      async (uriItem: vscode.Uri | undefined, multi?: vscode.Uri[]) => {
        if (!vscode.workspace.isTrusted) {
          vscode.window.showWarningMessage(
            'Decompilator is disabled in untrusted workspaces. Use "Manage Workspace Trust" if you trust this folder.',
          );
          return;
        }
        const targets = collectTargets(uriItem, multi);
        if (targets.length === 0) {
          vscode.window.showInformationMessage('Right-click a file in the Explorer to decompile it.');
          return;
        }
        await ensureMemfsWorkspaceFolder();
        for (const uri of targets) {
          const result = await dispatcher.decompile(uri);
          await presentResult(uri, result);
        }
      },
    ),
  );

  // -------- decompile with handler picker --------
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'decompilator.decompileWithChoice',
      async (uriItem: vscode.Uri | undefined) => {
        if (!vscode.workspace.isTrusted) {
          vscode.window.showWarningMessage('Decompilator is disabled in untrusted workspaces.');
          return;
        }
        const [uri] = collectTargets(uriItem);
        if (!uri) return;
        const candidates = await dispatcher.candidates(uri);
        if (candidates.length === 0) {
          vscode.window.showWarningMessage('No handler matches this file.');
          return;
        }
        const pick = await vscode.window.showQuickPick(
          candidates.map((c) => ({
            label: c.handler.displayName,
            description: `format: ${c.format}`,
            id: c.handler.id,
          })),
          { title: `Decompile ${path.basename(uri.fsPath)}` },
        );
        if (!pick) return;
        await ensureMemfsWorkspaceFolder();
        const result = await dispatcher.decompile(uri, { handlerId: pick.id });
        await presentResult(uri, result);
      },
    ),
  );

  // -------- detect format --------
  context.subscriptions.push(
    vscode.commands.registerCommand('decompilator.detectFormat', async (uriItem: vscode.Uri | undefined) => {
      const [uri] = collectTargets(uriItem);
      if (!uri) return;
      const matches = await detect(uri);
      if (matches.length === 0) {
        vscode.window.showInformationMessage(`Decompilator: no known format for ${path.basename(uri.fsPath)}.`);
        return;
      }
      const summary = matches
        .map((m) => `• ${m.id} — confidence ${(m.confidence * 100).toFixed(0)}%`)
        .join('\n');
      vscode.window.showInformationMessage(
        `Detected formats for ${path.basename(uri.fsPath)}:\n${summary}`,
        { modal: true },
      );
    }),
  );

  // -------- toolchain install command --------
  context.subscriptions.push(
    vscode.commands.registerCommand('decompilator.installToolchain', async () => {
      vscode.window.showInformationMessage(
        'Toolchain install is wired up; per-tool downloads run on-demand when a handler first needs them. (Manifest pinning lands with the Tier-1 implementation.)',
      );
    }),
  );

  // -------- show output channel --------
  context.subscriptions.push(
    vscode.commands.registerCommand('decompilator.openOutputChannel', () => {
      logger.show(true);
    }),
  );

  // -------- LM Tool registration (AI integration) --------
  if (vscode.workspace.getConfiguration('decompilator').get<boolean>('ai.enabled', true)) {
    try {
      // The Language Model Tools API: `vscode.lm.registerTool`. The actual handler
      // body is wired in a later step alongside Tier-1 handlers — registration is
      // declared in package.json so the tool surface is visible to Copilot/Claude.
      logger.info('AI tool registration: declared in package.json contributes.languageModelTools');
    } catch (err) {
      logger.warn(`LM tool registration deferred: ${(err as Error).message}`);
    }
  }

  context.subscriptions.push({ dispose: disposeLogger });
}

export function deactivate(): void {
  disposeLogger();
}

function collectTargets(primary?: vscode.Uri, multi?: vscode.Uri[]): vscode.Uri[] {
  if (multi && multi.length > 0) return multi;
  if (primary) return [primary];
  return [];
}

async function ensureMemfsWorkspaceFolder(): Promise<void> {
  const memfsRoot = vscode.Uri.from({ scheme: SCHEME, path: '/' });
  const present = (vscode.workspace.workspaceFolders ?? []).some(
    (f) => f.uri.scheme === SCHEME,
  );
  if (present) return;
  await vscode.workspace.updateWorkspaceFolders(
    vscode.workspace.workspaceFolders?.length ?? 0,
    0,
    { uri: memfsRoot, name: '🔍 Decompilator' },
  );
}

async function presentResult(
  sourceUri: vscode.Uri,
  result: import('./dispatcher/types.js').HandlerResult,
): Promise<void> {
  const logger = getLogger();
  if (result.kind === 'single' && result.primaryUri) {
    const doc = await vscode.workspace.openTextDocument(result.primaryUri);
    await vscode.window.showTextDocument(doc);
    if (result.language) await vscode.languages.setTextDocumentLanguage(doc, result.language);
  } else if (result.kind === 'tree') {
    // The memfs workspace folder is already visible; reveal the anchor in Explorer.
    vscode.commands.executeCommand('workbench.view.explorer');
  } else {
    vscode.window.showErrorMessage(
      `Failed to decompile ${path.basename(sourceUri.fsPath)}: ${result.message ?? 'unknown error'} — see "Decompilator" output for details.`,
      'Show Output',
    ).then((choice) => {
      if (choice === 'Show Output') logger.show(true);
    });
  }
}
