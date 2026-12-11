import * as vscode from 'vscode';
import { folderStats } from '../core/cache.js';
import type { ToolchainManager } from '../core/toolchain/manager.js';
import { forgetJavaInfo } from '../core/toolchain/runtimes.js';
import { describeRow, toolRows, type ToolRow } from '../core/toolchain/status.js';
import { LARGE_DOWNLOAD_BYTES, type Toolbox } from '../core/toolchain/toolbox.js';
import { errorMessage, type Logger } from '../core/types.js';
import { formatBytes } from '../core/util/bytes.js';

const SETTING_FOR: Record<string, string> = {
  java: 'decompilator.java.path',
  jdk: 'decompilator.java.path',
  jadx: 'decompilator.jadx.path',
  vineflower: 'decompilator.vineflower.path',
  cfr: 'decompilator.cfr.path',
  ilspycmd: 'decompilator.ilspycmd.path',
  dotnet: 'decompilator.dotnet.path',
  wabt: 'decompilator.wabt.path',
  ghidra: 'decompilator.ghidra.path',
  '7zip': 'decompilator.sevenZip.path',
  upx: 'decompilator.upx.path',
  innoextract: 'decompilator.innoextract.path',
  lessmsi: 'decompilator.lessmsi.path',
  pycdc: 'decompilator.pycdc.path',
};

type Action = vscode.QuickPickItem & { run: () => Promise<void> };

/** "Decompilator: Manage Tools": every tool, where it was found, and install, update or remove for downloads. */
export async function manageTools(toolbox: Toolbox, manager: ToolchainManager, logger: Logger): Promise<void> {
  for (;;) {
    forgetJavaInfo();
    const rows = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: 'Decompilator: checking tools…' },
      () => toolRows(toolbox),
    );
    type Item = vscode.QuickPickItem & { row: ToolRow };
    const items: Item[] = rows.map((row) => {
      const d = describeRow(row);
      const icon = row.lookup.found ? '$(check)' : row.lookup.download ? '$(cloud-download)' : '$(circle-slash)';
      return { label: `${icon} ${row.label}`, description: d.status, detail: d.detail, row };
    });
    const pick = await vscode.window.showQuickPick(items, {
      title: 'Decompilator: Manage Tools',
      placeHolder: `Choose a tool to install, update or remove. Downloads are kept in ${manager.root}`,
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!pick) return;
    const action = await vscode.window.showQuickPick(actionsFor(pick.row, manager, logger), { title: pick.row.label });
    if (!action) continue;
    try {
      await action.run();
    } catch (err) {
      logger.error(`manage tools: ${errorMessage(err)}`);
      void vscode.window.showErrorMessage(`Decompilator: ${errorMessage(err)}`);
    }
  }
}

function actionsFor(row: ToolRow, manager: ToolchainManager, logger: Logger): Action[] {
  const actions: Action[] = [];
  const dl = row.download;
  if (dl && row.managedId && !row.current) {
    const verb = row.installed ? `Update to ${dl.version}` : `Download ${dl.name} ${dl.version}`;
    actions.push({
      label: `$(cloud-download) ${verb}`,
      description: `${formatBytes(dl.size)} from ${dl.host}, ${dl.license}`,
      run: async () => {
        if (dl.size >= LARGE_DOWNLOAD_BYTES) {
          const ok = await vscode.window.showWarningMessage(
            `Download ${dl.name} ${dl.version} (${formatBytes(dl.size)}) from ${dl.host}?`,
            {
              modal: true,
              detail: `${dl.url}\n${dl.license}\n\nIt takes about twice that on disk once unpacked, in:\n${manager.root}\n\nThe file is checked against the size and SHA-256 recorded in Decompilator before it is unpacked.`,
            },
            'Download',
          );
          if (ok !== 'Download') return;
        }
        await install(manager, row.managedId ?? '', `${dl.name} ${dl.version}`, logger);
      },
    });
  }
  if (row.installed && row.managedId) {
    const id = row.managedId;
    actions.push({
      label: '$(trash) Remove the downloaded copy',
      description: formatBytes(row.sizeOnDisk),
      run: async () => {
        const ok = await vscode.window.showWarningMessage(
          `Remove the downloaded ${row.label} (${formatBytes(row.sizeOnDisk)})?`,
          { modal: true, detail: 'Decompilator downloads it again the next time it is needed, after asking.' },
          'Remove',
        );
        if (ok !== 'Remove') return;
        await manager.remove(id);
        forgetJavaInfo();
        void vscode.window.showInformationMessage(`Decompilator: removed ${row.label}.`);
      },
    });
  }
  if (row.lookup.found) {
    const file = row.lookup.tool.path;
    actions.push({
      label: '$(folder-opened) Show in the file manager',
      description: file,
      run: async () => {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
      },
    });
  }
  if (row.key === 'ghidra') {
    actions.push({
      label: '$(link-external) Get Ghidra',
      description: 'github.com/NationalSecurityAgency/ghidra/releases',
      run: async () => {
        await vscode.env.openExternal(vscode.Uri.parse('https://github.com/NationalSecurityAgency/ghidra/releases'));
      },
    });
  }
  const setting = SETTING_FOR[row.key];
  if (setting) {
    actions.push({
      label: '$(gear) Use a copy installed elsewhere…',
      description: `sets ${setting}`,
      run: async () => {
        const picked = await vscode.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: true,
          canSelectMany: false,
          openLabel: 'Use This',
          title: `Where is ${row.label}? (a program, a JAR or its folder)`,
        });
        const target = picked?.[0];
        if (!target) return;
        await vscode.workspace.getConfiguration().update(setting, target.fsPath, vscode.ConfigurationTarget.Global);
        forgetJavaInfo();
      },
    });
  }
  return actions;
}

async function install(manager: ToolchainManager, id: string, name: string, logger: Logger): Promise<void> {
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Decompilator: ${name}`, cancellable: true },
    async (progress, token) => {
      const ac = new AbortController();
      const sub = token.onCancellationRequested(() => ac.abort());
      try {
        await manager.install(id, { signal: ac.signal, onProgress: (message) => progress.report({ message }) });
      } finally {
        sub.dispose();
      }
    },
  );
  forgetJavaInfo();
  logger.info(`installed ${name}`);
  void vscode.window.showInformationMessage(`Decompilator: ${name} is installed.`);
}

/** "Decompilator: Clear Downloaded Tools". */
export async function clearTools(manager: ToolchainManager): Promise<void> {
  const { bytes } = await folderStats(manager.root);
  if (bytes === 0) {
    void vscode.window.showInformationMessage('Decompilator: no tools have been downloaded.');
    return;
  }
  const ok = await vscode.window.showWarningMessage(
    `Delete all tools Decompilator downloaded (${formatBytes(bytes)})?`,
    { modal: true, detail: `Folder: ${manager.root}\nTools you installed yourself are not touched. Downloaded tools come back, after asking, the next time they are needed.` },
    'Delete',
  );
  if (ok !== 'Delete') return;
  const freed = await manager.clear();
  forgetJavaInfo();
  void vscode.window.showInformationMessage(`Decompilator: removed the downloaded tools (${formatBytes(freed)}).`);
}
