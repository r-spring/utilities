import * as vscode from 'vscode';
import * as path from 'node:path';
import type { ConfirmRequest } from '../core/dispatcher.js';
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
