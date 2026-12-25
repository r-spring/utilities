'use strict';
// Runs inside the VS Code that scripts/preview.cjs starts: sets the scene, then photographs the virtual screen.
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');

const run = (...args) => vscode.commands.executeCommand(...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const xdotool = (...args) => execFileSync('xdotool', args.map(String), { encoding: 'utf8' });
/** The picture, in real pixels at a scale of 2: small enough that the text is readable in a README. */
const SIZE = [2040, 1240];

exports.run = async function () {
  // The fake gcloud hands out tokens that name their account; answer Google's identity check from them.
  globalThis.fetch = async (url, options) => {
    const token = options.headers.Authorization.replace('Bearer fake.', '');
    return { ok: true, json: async () => ({ email: Buffer.from(token, 'base64').toString() }) };
  };
  const api = await vscode.extensions.getExtension('r-spring.gcp-account-switcher').activate();
  await vscode.window.showTextDocument(vscode.Uri.file(process.env.PREVIEW_FILE), { preview: false });
  await run('workbench.action.closePanel');
  await run('workbench.action.closeAuxiliaryBar');
  await run('gcpAccountSwitcher.resources.focus');
  await run('gcpAccountSwitcher.resources.refresh');
  await api.checkAccounts({ force: true });
  await run('gcpAccountSwitcher.accounts.focus');
  await run('workbench.action.increaseViewSize');
  await run('notifications.clearAll');
  for (const id of xdotool('search', '--onlyvisible', '--name', 'storefront').trim().split('\n')) {
    xdotool('windowsize', id, ...SIZE);
    xdotool('windowmove', id, 0, 0);
  }
  await sleep(2000);
  // With the pointer on the first account, its buttons show: sign in again, sign out, remove.
  xdotool('mousemove', 380, 190);
  xdotool('mousemove', 375, 203);
  await sleep(1500);
  execFileSync('import', ['-window', 'root', '-crop', `${SIZE.join('x')}+0+0`, process.env.PREVIEW_OUT]);
};
