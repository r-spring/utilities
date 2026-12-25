import * as vscode from 'vscode';
import { folderStats } from '../core/cache.js';
import type { ToolchainManager } from '../core/toolchain/manager.js';
import { forgetJavaInfo } from '../core/toolchain/runtimes.js';
import { formatBytes } from '../core/util/bytes.js';

/** "Decompilator: Clear Downloaded Tools". True when they were deleted. */
export async function clearTools(manager: ToolchainManager): Promise<boolean> {
  const { bytes } = await folderStats(manager.root);
  if (bytes === 0) {
    void vscode.window.showInformationMessage('Decompilator: no tools have been downloaded.');
    return false;
  }
  const ok = await vscode.window.showWarningMessage(
    `Delete all tools Decompilator downloaded (${formatBytes(bytes)})?`,
    { modal: true, detail: `Folder: ${manager.root}\nTools you installed yourself are not touched. Downloaded tools come back, after asking, the next time they are needed.` },
    'Delete',
  );
  if (ok !== 'Delete') return false;
  const freed = await manager.clear();
  forgetJavaInfo();
  void vscode.window.showInformationMessage(`Decompilator: removed the downloaded tools (${formatBytes(freed)}).`);
  return true;
}
