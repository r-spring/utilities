import { execFile } from 'node:child_process';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ResultCache } from '../core/cache.js';
import { DownloadDeclinedError, type Toolbox } from '../core/toolchain/toolbox.js';
import { errorMessage, type Logger } from '../core/types.js';
import type { ReportProvider } from './reports.js';

/** Thin VS Code wrapper delegating static inspection, deep open, diffing and doctor to Verified Rust `decompilator-rs`. */

export type RustInspectKind = 'native' | 'model' | 'fuses' | 'standalone' | 'js-graph' | 'sqlite' | 'crx' | 'asar' | 'pck';

interface InspectOption extends vscode.QuickPickItem {
  inspectKind: RustInspectKind;
}

const INSPECT_OPTIONS: readonly InspectOption[] = [
  { inspectKind: 'native', label: 'Native binary hardening & metadata', description: 'PE / ELF / Mach-O ASLR, DEP, CFG, RELRO, Go BuildInfo, FairPlay' },
  { inspectKind: 'model', label: 'AI model safety scan', description: 'GGUF, safetensors, safe static Python pickle opcode check' },
  { inspectKind: 'fuses', label: 'Electron fuses', description: 'Read Electron fuse bits (RunAsNode, AsarIntegrity, NodeCliInspect…)' },
  { inspectKind: 'standalone', label: 'Standalone JS runtime', description: 'Detect Bun --compile, Deno compile, or Node SEA markers' },
  { inspectKind: 'js-graph', label: 'JavaScript / Electron architecture graph', description: 'Extract BrowserWindow, preload, contextBridge, IPC, endpoints, child_process' },
  { inspectKind: 'sqlite', label: 'SQLite database header', description: 'Page size, encoding, schema format and page count' },
  { inspectKind: 'crx', label: 'Chrome extension header (.crx)', description: 'CRX2 / CRX3 header and ZIP offset' },
  { inspectKind: 'asar', label: 'Electron ASAR header (.asar)', description: 'Entry inventory, sizes and unpacked companions' },
  { inspectKind: 'pck', label: 'Godot resource pack (.pck)', description: 'PCK format v1–4, engine version and entries' },
];

export interface RustEngineDeps {
  toolbox: Toolbox;
  cache: ResultCache;
  reports: ReportProvider;
  logger: Logger;
  requireTrust: () => boolean;
  resolveTargets: (uri: unknown, uris: unknown, many: boolean) => Promise<vscode.Uri[]>;
}

interface ExecResult {
  stdout: string;
  stderr: string;
}

function runRustCli(binary: string, args: readonly string[], signal: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      {
        shell: false,
        windowsHide: true,
        timeout: 5 * 60 * 1000,
        maxBuffer: 16 * 1024 * 1024,
        signal,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.trim() || err.message;
          reject(new Error(`Decompilator-RS failed: ${detail}`));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

function cancelToAbort(token: vscode.CancellationToken): AbortController {
  const ac = new AbortController();
  if (token.isCancellationRequested) ac.abort();
  token.onCancellationRequested(() => ac.abort());
  return ac;
}

export function registerRustEngine(context: vscode.ExtensionContext, deps: RustEngineDeps): void {
  const ensureBinary = async (purpose: string, token: vscode.CancellationToken): Promise<string | undefined> => {
    const ac = cancelToAbort(token);
    try {
      const lookup = await deps.toolbox.lookupProgram('decompilator-rs');
      const [tool] = await deps.toolbox.ensure([lookup], { purpose, signal: ac.signal });
      return tool?.path;
    } catch (err) {
      if (err instanceof DownloadDeclinedError) {
        void vscode.window.showInformationMessage(err.message);
        return undefined;
      }
      deps.logger.error(`Decompilator-RS lookup failed: ${errorMessage(err)}`);
      void vscode.window.showErrorMessage(`Decompilator-RS is not available: ${errorMessage(err)}`);
      return undefined;
    }
  };

  const register = (id: string, fn: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  };

  register('decompilator.rust.open', async (uri?: unknown, uris?: unknown) => {
    if (!deps.requireTrust()) return;
    const targets = await deps.resolveTargets(uri, uris, false);
    const target = targets[0];
    if (!target) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Decompilator-RS: opening ${path.basename(target.fsPath)}`, cancellable: true },
      async (_progress, token) => {
        const bin = await ensureBinary(`open "${path.basename(target.fsPath)}" with Decompilator-RS`, token);
        if (!bin) return;
        const rustCache = path.join(deps.cache.root, 'rust');
        const ac = cancelToAbort(token);
        try {
          const { stdout } = await runRustCli(bin, ['--json', '--max-bytes', '262144', 'open', '--deep', '--cache-dir', rustCache, '--', target.fsPath], ac.signal);
          const outcome = JSON.parse(stdout) as { index_md?: string; architecture_md?: string; cache_dir?: string; files_extracted?: number; layers_opened?: number };
          if (outcome.index_md) {
            await vscode.window.showTextDocument(vscode.Uri.file(outcome.index_md), { preview: false });
          } else {
            await deps.reports.show(`${path.basename(target.fsPath)} (Decompilator-RS)`, stdout);
          }
          if (outcome.architecture_md) {
            const openArch = await vscode.window.showInformationMessage(
              `Extracted ${outcome.files_extracted ?? 0} files across ${outcome.layers_opened ?? 0} layer(s) and built ARCHITECTURE.md.`,
              'Open ARCHITECTURE.md',
            );
            if (openArch === 'Open ARCHITECTURE.md') {
              await vscode.window.showTextDocument(vscode.Uri.file(outcome.architecture_md), { preview: false });
            }
          }
        } catch (err) {
          deps.logger.error(`Decompilator-RS open failed: ${errorMessage(err)}`);
          void vscode.window.showErrorMessage(errorMessage(err));
        }
      },
    );
  });

  register('decompilator.rust.inspect', async (uri?: unknown, uris?: unknown) => {
    if (!deps.requireTrust()) return;
    const targets = await deps.resolveTargets(uri, uris, false);
    const target = targets[0];
    if (!target) return;
    const picked = await vscode.window.showQuickPick(INSPECT_OPTIONS, {
      placeHolder: `Choose a Verified Rust static inspector for ${path.basename(target.fsPath)}`,
    });
    if (!picked) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Decompilator-RS: inspecting ${path.basename(target.fsPath)} (${picked.inspectKind})`, cancellable: true },
      async (_progress, token) => {
        const bin = await ensureBinary(`inspect "${path.basename(target.fsPath)}" with Decompilator-RS`, token);
        if (!bin) return;
        const ac = cancelToAbort(token);
        try {
          const args = picked.inspectKind === 'js-graph'
            ? ['--max-bytes', '262144', 'inspect', 'js-graph', '--', target.fsPath]
            : ['--json', '--max-bytes', '262144', 'inspect', picked.inspectKind, '--', target.fsPath];
          const { stdout } = await runRustCli(bin, args, ac.signal);
          await deps.reports.show(`${path.basename(target.fsPath)} (${picked.inspectKind})`, stdout);
        } catch (err) {
          deps.logger.error(`Decompilator-RS inspect failed: ${errorMessage(err)}`);
          void vscode.window.showErrorMessage(errorMessage(err));
        }
      },
    );
  });

  register('decompilator.rust.diff', async (uri?: unknown, uris?: unknown) => {
    if (!deps.requireTrust()) return;
    let selected: vscode.Uri[] = [];
    if (Array.isArray(uris) && uris.length === 2 && uris.every((u) => u instanceof vscode.Uri && u.scheme === 'file')) {
      selected = uris as vscode.Uri[];
    } else {
      const first = uri instanceof vscode.Uri && uri.scheme === 'file'
        ? uri
        : (await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: true, canSelectFolders: true, openLabel: 'Choose Left Target' }))?.[0];
      if (!first) return;
      const second = (await vscode.window.showOpenDialog({ canSelectMany: false, canSelectFiles: true, canSelectFolders: true, openLabel: 'Choose Right Target' }))?.[0];
      if (!second) return;
      selected = [first, second];
    }
    const left = selected[0];
    const right = selected[1];
    if (!left || !right) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Decompilator-RS: comparing ${path.basename(left.fsPath)} vs ${path.basename(right.fsPath)}`, cancellable: true },
      async (_progress, token) => {
        const bin = await ensureBinary('compare files with Decompilator-RS', token);
        if (!bin) return;
        const ac = cancelToAbort(token);
        try {
          const { stdout } = await runRustCli(bin, ['--json', '--max-bytes', '262144', 'diff', '--', left.fsPath, right.fsPath], ac.signal);
          await deps.reports.show(`diff: ${path.basename(left.fsPath)} vs ${path.basename(right.fsPath)}`, stdout);
        } catch (err) {
          deps.logger.error(`Decompilator-RS diff failed: ${errorMessage(err)}`);
          void vscode.window.showErrorMessage(errorMessage(err));
        }
      },
    );
  });

  register('decompilator.rust.doctor', async () => {
    if (!deps.requireTrust()) return;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Decompilator-RS: checking Verified Rust engine and tools', cancellable: true },
      async (_progress, token) => {
        const bin = await ensureBinary('check tool status with Decompilator-RS', token);
        if (!bin) return;
        const ac = cancelToAbort(token);
        try {
          const ver = await runRustCli(bin, ['--version'], ac.signal);
          const doc = await runRustCli(bin, ['--json', 'doctor'], ac.signal);
          await deps.reports.show('Decompilator-RS Doctor', `# ${ver.stdout.trim()}\nBinary: ${bin}\n\n\`\`\`json\n${doc.stdout.trim()}\n\`\`\`\n`);
        } catch (err) {
          deps.logger.error(`Decompilator-RS doctor failed: ${errorMessage(err)}`);
          void vscode.window.showErrorMessage(errorMessage(err));
        }
      },
    );
  });
}
