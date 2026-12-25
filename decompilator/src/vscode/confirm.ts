import * as vscode from 'vscode';
import * as path from 'node:path';
import type { ConfirmAnswer, ConfirmRequest } from '../core/dispatcher.js';
import type { DownloadInfo } from '../core/toolchain/manager.js';
import { FACTS } from '../core/toolchain/setup.js';
import { Toolbox, hasLargeDownload, type DownloadRequest } from '../core/toolchain/toolbox.js';
import { formatBytes } from '../core/util/bytes.js';
import { readConfig } from './config.js';

const ALLOWED_KEY = 'decompilator.alwaysAllowedTools';

export interface ConfirmDeps {
  /** Where downloads go. */
  storageDir: string;
  /** Opens the tools page with the tools for these downloads (manifest ids) ticked. */
  chooseTools: (downloads: readonly string[]) => void;
}

/**
 * `decompilator.security.confirmExternalProcess`: before an external program runs,
 * ask with a modal that names the tool and the file. "Always Allow" is remembered
 * per tool in global state until "Forget Always-Allowed Tools" is run.
 *
 * When the tool is not on this computer, one question covers both the download and the
 * run, with a way to the tools page. Its yes is good for that run's downloads only.
 */
export function createConfirm(context: vscode.ExtensionContext, deps: ConfirmDeps): (req: ConfirmRequest) => Promise<ConfirmAnswer> {
  return async ({ tool, filePath, downloads }) => {
    const { confirmExternalProcess, autoDownload } = readConfig();
    if (!confirmExternalProcess) return true;
    if (context.globalState.get<string[]>(ALLOWED_KEY, []).includes(tool.id)) return true;
    if (downloads.length > 0 && (!autoDownload || hasLargeDownload(downloads))) {
      const once = 'Download and Run Once';
      const always = 'Download and Always Allow';
      const choose = 'Choose Tools…';
      const total = formatBytes(downloads.reduce((n, d) => n + d.size, 0));
      const choice = await vscode.window.showInformationMessage(
        `"${path.basename(filePath)}" needs ${tool.name}. Download it (${total})?`,
        {
          modal: true,
          detail:
            `${FACTS[tool.id]?.does ?? `${tool.name} opens this file.`} There is no copy on this computer.\n\n` +
            `${downloadLines(downloads)}\n\n` +
            (hasLargeDownload(downloads) ? 'Unpacked, it takes about twice that.\n\n' : '') +
            `Each file is checked against the size and SHA-256 recorded in Decompilator before it is unpacked into:\n${deps.storageDir}\n\n` +
            'It needs no administrator rights and changes nothing else on this computer. The tool runs with your user rights, only when you open a file with it.\n\n' +
            '"Choose Tools…" shows every tool and what it is for, so that you can install several at once.',
        },
        once,
        always,
        choose,
      );
      if (choice === choose) {
        deps.chooseTools(downloads.map((d) => d.id));
        return 'stop';
      }
      if (choice === always) await allowTools(context, [tool.id]);
      return choice === once || choice === always ? 'download' : false;
    }
    const runOnce = 'Run Once';
    const always = `Always Allow ${tool.name}`;
    const choice = await vscode.window.showWarningMessage(
      `Run ${tool.name} on "${path.basename(filePath)}"?`,
      {
        modal: true,
        detail:
          `Decompilator wants to start an external program, ${tool.name}, to read this file:\n${filePath}\n\n` +
          (downloads.length > 0 ? `It is downloaded first:\n${downloadLines(downloads)}\n\n` : '') +
          'It runs with your user rights. Continue only if you trust the copy of the tool installed on this machine. ' +
          'You can turn this prompt off with the setting "decompilator.security.confirmExternalProcess".',
      },
      runOnce,
      always,
    );
    if (choice === always) await allowTools(context, [tool.id]);
    return choice === runOnce || choice === always;
  };
}

/** "• JADX 1.5.7, 71 MB, Apache-2.0" and its address, for each download. */
function downloadLines(downloads: readonly DownloadInfo[]): string {
  return downloads.map((d) => `• ${d.name} ${d.version}, ${formatBytes(d.size)}, ${d.license}\n  ${d.url}`).join('\n');
}

/** Lets tools run without the question before each run. */
export async function allowTools(context: vscode.ExtensionContext, ids: readonly string[]): Promise<void> {
  await context.globalState.update(ALLOWED_KEY, [...new Set([...context.globalState.get<string[]>(ALLOWED_KEY, []), ...ids])]);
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
          `To ${purpose}, Decompilator needs ${downloads.length === 1 ? 'this tool' : 'these tools'} (${formatBytes(total)} in all):\n\n${downloadLines(downloads)}\n\n` +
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