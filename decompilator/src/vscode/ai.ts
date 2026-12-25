import * as vscode from 'vscode';
import * as path from 'node:path';
import type { ResultCache } from '../core/cache.js';
import type { Dispatcher } from '../core/dispatcher.js';
import type { HandlerRegistry } from '../core/registry.js';
import type { Toolbox } from '../core/toolchain/toolbox.js';
import { errorMessage, type Logger } from '../core/types.js';
import { PromptPolicy, createAiService, describeCall, renderOutput, sessionProvider, type AiService, type AiToolDefinition } from '../core/ai/index.js';
import { validateInput } from '../core/ai/schema.js';
import { ghidraAvailable } from '../core/native/ghidraAvailable.js';
import { NATIVE_FORMATS, type GhidraSessions } from '../core/native/ghidraSession.js';
import { serverArgs, setupCommand, type SetupTarget } from '../mcp/cli.js';
import { readConfig } from './config.js';

/**
 * Decompilator's tools for AI agents in VS Code:
 * - language model tools (`decompilator_<tool>`, declared in package.json), which an
 *   agent calls with the user's confirmation for every call that reads a file or runs
 *   a program; decompiling also goes through the usual run and download prompts;
 * - the MCP server (dist/mcp.js) offered to VS Code, off by default because the
 *   language model tools already give VS Code agents the same tools;
 * - a command that copies the line that adds the MCP server to Claude Code or Codex.
 */

export const LM_TOOL_PREFIX = 'decompilator_';
export const MCP_PROVIDER_ID = 'decompilator';

export interface AiDeps {
  dispatcher: Dispatcher;
  registry: HandlerRegistry;
  cache: ResultCache;
  toolbox: Toolbox;
  logger: Logger;
  toolchainDir: string;
  version: string;
  /** The window's Ghidra sessions; with them the native function tools are offered. */
  nativeSessions?: GhidraSessions | undefined;
}

const RESTRICTED =
  'Decompilator does not run decompilers in Restricted Mode. Ask the user to trust this workspace ("Manage Workspace Trust"), or use identify, list_results and the read tools, which work without it.';

function workspaceFolders(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
}

export function registerAi(context: vscode.ExtensionContext, deps: AiDeps): void {
  const svc = createAiService({
    dispatcher: deps.dispatcher,
    registry: deps.registry,
    cache: deps.cache,
    toolbox: deps.toolbox,
    access: new PromptPolicy(workspaceFolders),
    downloads: 'ask',
    logger: deps.logger,
    // Shares the editor's sessions: a function an agent asks for uses the same analysis.
    native: deps.nativeSessions ? sessionProvider(deps.nativeSessions, { formats: [...NATIVE_FORMATS], available: ghidraAvailable(deps.toolbox, true) }) : undefined,
  });
  context.subscriptions.push({ dispose: () => void svc.dispose() });

  for (const def of svc.definitions()) {
    try {
      context.subscriptions.push(vscode.lm.registerTool(LM_TOOL_PREFIX + def.name, languageModelTool(svc, def, deps.logger)));
    } catch (err) {
      deps.logger.warn(`could not register the AI tool ${def.name}: ${errorMessage(err)}`);
    }
  }

  registerMcpProvider(context, deps);

  context.subscriptions.push(
    vscode.commands.registerCommand('decompilator.copyMcpCommand', async () => {
      try {
        await copyMcpCommand(context, deps);
      } catch (err) {
        void vscode.window.showErrorMessage(`Decompilator: ${errorMessage(err)}`);
      }
    }),
  );
}

function textResult(text: string): vscode.LanguageModelToolResult {
  return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
}

function languageModelTool(svc: AiService, def: AiToolDefinition, logger: Logger): vscode.LanguageModelTool<Record<string, unknown>> {
  return {
    async prepareInvocation(options) {
      // A call with bad arguments is not asked about: invoke answers it with the reason.
      const input = validateInput(def.inputSchema, options.input);
      if (!input.ok) return { invocationMessage: `Decompilator: ${def.title.toLowerCase()}` };
      const d = await describeCall(svc, def.name, input.value);
      if (!d.confirm) return { invocationMessage: d.invocation };
      const message = new vscode.MarkdownString();
      d.confirm.paragraphs.forEach((p, i) => {
        if (i > 0) message.appendMarkdown('\n\n');
        message.appendText(p);
      });
      return { invocationMessage: d.invocation, confirmationMessages: { title: d.confirm.title, message } };
    },

    async invoke(options, token) {
      if (def.runsPrograms && !vscode.workspace.isTrusted) return textResult(RESTRICTED);
      const ac = new AbortController();
      const sub = token.onCancellationRequested(() => ac.abort());
      try {
        const budget = options.tokenizationOptions?.tokenBudget;
        const run = (progress?: vscode.Progress<{ message?: string }>) =>
          svc.call(def.name, options.input ?? {}, {
            signal: ac.signal,
            tokenBudget: budget,
            progress: progress ? { report: (u) => progress.report(u.message !== undefined ? { message: u.message } : {}) } : undefined,
          });
        // Programs can take minutes: show it in the status bar.
        const out = def.runsPrograms
          ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Decompilator: ${def.title}` }, (p) => run(p))
          : await run();
        if (def.runsPrograms && !out.isError) void vscode.commands.executeCommand('decompilator.results.refresh');
        return textResult(renderOutput(out));
      } catch (err) {
        logger.error(`AI tool ${def.name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        return textResult(`Decompilator could not complete ${def.name}: ${errorMessage(err)}`);
      } finally {
        sub.dispose();
      }
    },
  };
}

/** The server's command line for this window: its workspace folders, the extension's tools and results, the path settings. */
function mcpArgs(context: vscode.ExtensionContext, deps: AiDeps, allow: readonly string[]): string[] {
  const cfg = readConfig();
  return serverArgs({
    script: context.asAbsolutePath(path.join('dist', 'mcp.js')),
    allow,
    toolchain: deps.toolchainDir,
    cache: deps.cache.root,
    tools: cfg.tools,
    timeoutMinutes: Math.round(cfg.processTimeoutMs / 60000),
    cacheMaxMb: Math.round(cfg.cacheMaxBytes / (1024 * 1024)),
  });
}

function registerMcpProvider(context: vscode.ExtensionContext, deps: AiDeps): void {
  if (typeof vscode.lm.registerMcpServerDefinitionProvider !== 'function') return;
  const changed = new vscode.EventEmitter<void>();
  const fire = (): void => changed.fire();
  try {
    context.subscriptions.push(
      changed,
      vscode.workspace.onDidChangeWorkspaceFolders(fire),
      vscode.workspace.onDidGrantWorkspaceTrust(fire),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('decompilator')) fire();
      }),
      vscode.lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID, {
        onDidChangeMcpServerDefinitions: changed.event,
        provideMcpServerDefinitions: () => {
          const on = vscode.workspace.getConfiguration('decompilator').get<boolean>('ai.mcpServer', false);
          const allow = workspaceFolders();
          // The server runs decompilers, so never in Restricted Mode; and it reads only the open folders.
          if (!on || !vscode.workspace.isTrusted || allow.length === 0) return [];
          // VS Code's own runtime runs the script as Node: no separate Node.js needed.
          return [new vscode.McpStdioServerDefinition('Decompilator', process.execPath, mcpArgs(context, deps, allow), { ELECTRON_RUN_AS_NODE: '1' }, deps.version)];
        },
      }),
    );
  } catch (err) {
    deps.logger.warn(`could not offer the MCP server to VS Code: ${errorMessage(err)}`);
  }
}

async function copyMcpCommand(context: vscode.ExtensionContext, deps: AiDeps): Promise<void> {
  type Item = vscode.QuickPickItem & { target: SetupTarget };
  const pick = await vscode.window.showQuickPick<Item>(
    [
      { label: 'Claude Code', description: 'claude mcp add …', target: 'claude' },
      { label: 'Codex', description: 'codex mcp add …', target: 'codex' },
      { label: 'JSON', description: '"mcpServers" entry for other MCP clients', target: 'json' },
    ],
    { title: 'Copy the command that adds Decompilator\'s MCP server to…' },
  );
  if (!pick) return;
  let allow = workspaceFolders();
  if (allow.length === 0) {
    const chosen = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: true, openLabel: 'Allow', title: 'Folders the agent may read' });
    allow = (chosen ?? []).map((u) => u.fsPath);
    if (allow.length === 0) return;
  }
  const text = setupCommand(pick.target, mcpArgs(context, deps, allow));
  await vscode.env.clipboard.writeText(text);
  void vscode.window.showInformationMessage(
    `Copied the ${pick.label} setup for Decompilator's MCP server. It may read ${allow.length === 1 ? 'this folder' : `these ${allow.length} folders`} and nothing else. It needs Node.js 20 or later, and the path changes when the extension updates: copy it again then.`,
  );
}
