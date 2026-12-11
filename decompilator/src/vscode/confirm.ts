import * as vscode from 'vscode';
import * as path from 'node:path';
import type { ConfirmRequest } from '../core/dispatcher.js';
import { Toolbox, hasLargeDownload, type DownloadRequest } from '../core/toolchain/toolbox.js';
import { formatBytes } from '../core/util/bytes.js';
import { readConfig } from './config.js';

const ALLOWED_KEY = 'decompilator.alwaysAllowedTools';

/**
 * `decompilator.security.confirmExternalProcess`: before an external program runs,
 * ask with a modal that names the tool and the file. "Always Allow" is remembered
 * per tool in global state until "Forget Always-Allowed Tools" is run.
 */
export function createConfirm(context: vscode.ExtensionContext): (req: ConfirmRequest) => Promise<boolean> {
  return async ({ tool, filePath }) => {
    if (!readConfig().confirmExternalProcess) return true;
    const allowed = context.globalState.get<string[]>(ALLOWED_KEY, []);
    if (allowed.includes(tool.id)) return true;
    const runOnce = 'Run Once';
    const always = `Always Allow ${tool.name}`;
    const choice = await vscode.window.showWarningMessage(
      `Run ${tool.name} on "${path.basename(filePath)}"?`,
      {
        modal: true,
        detail:
          `Decompilator wants to start an external program, ${tool.name}, to read this file:\n${filePath}\n\n` +
          'It runs with your user rights. Continue only if you trust the copy of the tool installed on this machine. ' +
          'You can turn this prompt off with the setting "decompilator.security.confirmExternalProcess".',
      },
      runOnce,
      always,
    );
    if (choice === always) {
      await context.globalState.update(ALLOWED_KEY, [...allowed, tool.id]);
      return true;
    }
    return choice === runOnce;
  };
}

export async function forgetAllowedTools(context: vscode.ExtensionContext): Promise<number> {
  const allowed = context.globalState.get<string[]>(ALLOWED_KEY, []);
  await context.globalState.update(ALLOWED_KEY, undefined);
  return allowed.length;
}

/**
 * Before a tool is downloaded: a modal naming each tool, its version, size, licence
 * and host. `decompilator.toolchain.autoDownload` skips the question, except for a
 * large download (Ghidra), which is always asked about; the size and SHA-256 check
 * that follows the download is never skipped.
 */
export function createDownloadConfirm(storageDir: string): (req: DownloadRequest) => Promise<boolean> {
  return async ({ downloads, purpose }) => {
    const large = hasLargeDownload(downloads);
    if (readConfig().autoDownload && !large) return true;
    const hosts = [...new Set(downloads.map((d) => d.host))].join(' and ');
    const total = downloads.reduce((n, d) => n + d.size, 0);
    const lines = downloads.map((d) => `• ${d.name} ${d.version}, ${formatBytes(d.size)}, ${d.license}\n  ${d.url}`);
    const download = 'Download';
    const always = 'Download, and Do Not Ask Again';
    const largeNote = large
      ? `${formatBytes(total)} is a large download; it takes about twice that on disk once unpacked. Decompilator asks before every large download, even with "Do Not Ask Again".\n\n`
      : '';
    const choice = await vscode.window.showWarningMessage(
      `Download ${Toolbox.describeDownloads(downloads)} from ${hosts}?`,
      {
        modal: true,
        detail:
          `To ${purpose}, Decompilator needs ${downloads.length === 1 ? 'this tool' : 'these tools'} (${formatBytes(total)} in all):\n\n${lines.join('\n')}\n\n` +
          largeNote +
          `Each file is checked against the size and SHA-256 recorded in Decompilator before it is unpacked into:\n${storageDir}\n\n` +
          'It is downloaded once and reused. "Decompilator: Manage Tools" lists, updates and removes downloaded tools.',
      },
      ...(large ? [download] : [download, always]),
    );
    if (choice === always) {
      await vscode.workspace.getConfiguration('decompilator').update('toolchain.autoDownload', true, vscode.ConfigurationTarget.Global);
      return true;
    }
    return choice === download;
  };
}