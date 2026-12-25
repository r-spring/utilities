'use strict';
// Runs inside the VS Code that scripts/preview.cjs starts: sets the scene, then photographs the virtual screen.
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');

const run = (...args) => vscode.commands.executeCommand(...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function () {
  // The fake gcloud hands out tokens that name their account; answer Google's identity check from them.
  globalThis.fetch = async (url, options) => {
    const token = options.headers.Authorization.replace('Bearer fake.', '');
    return { ok: true, json: async () => ({ email: Buffer.from(token, 'base64').toString() }) };
  };
  const api = await vscode.extensions.getExtension('r-spring.gcp-account-switcher').activate();
  await vscode.window.showTextDocument(vscode.Uri.file(process.env.PREVIEW_FILE));
  await run('workbench.action.closePanel');
  await run('workbench.action.closeAuxiliaryBar');
  await run('gcpAccountSwitcher.resources.focus');
  await run('gcpAccountSwitcher.resources.refresh');
  await api.checkAccounts({ force: true });
  // With the first account's row in focus, its buttons show: sign in again, sign out, remove.
  await run('gcpAccountSwitcher.accounts.focus');
  await run('list.focusFirst');
  await run('notifications.clearAll');
  await sleep(3000);
  execFileSync('import', ['-window', 'root', process.env.PREVIEW_OUT]);
};
