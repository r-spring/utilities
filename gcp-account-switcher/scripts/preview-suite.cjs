'use strict';
// Runs inside the VS Code that scripts/preview.cjs starts: sets each scene, then photographs the virtual screen.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const vscode = require('vscode');

const { width, height, titleBar, pointer } = JSON.parse(process.env.PREVIEW_SIZE);
const run = (...args) => vscode.commands.executeCommand(...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const xdotool = (...args) => execFileSync('xdotool', args.map(String), { encoding: 'utf8' });
/** The mouse, at a point of the finished picture. */
const mouse = ([x, y], ...then) => xdotool('mousemove', x, y + titleBar, ...then);

async function shot(name) {
  await sleep(1500);
  execFileSync('import', ['-window', 'root', '-crop', `${width}x${height - titleBar}+0+${titleBar}`, '+repage', path.join(process.env.PREVIEW_OUT, `${name}.png`)]);
}

exports.run = async function () {
  // The fake gcloud hands out tokens that name their account; answer Google's identity check from them.
  globalThis.fetch = async (url, options) => {
    const token = options.headers.Authorization.replace('Bearer fake.', '');
    return { ok: true, json: async () => ({ email: Buffer.from(token, 'base64').toString() }) };
  };
  const api = await vscode.extensions.getExtension('r-spring.gcp-account-switcher').activate();
  await vscode.window.showTextDocument(vscode.Uri.file(process.env.PREVIEW_FILE), { preview: false, selection: new vscode.Range(1, 0, 1, 0) });
  await run('workbench.action.closePanel');
  await run('workbench.action.closeAuxiliaryBar');
  await run('gcpAccountSwitcher.resources.focus');
  await run('gcpAccountSwitcher.resources.refresh');
  await api.checkAccounts({ force: true });
  await run('gcpAccountSwitcher.accounts.focus');
  for (let i = 0; i < 2; i++) await run('workbench.action.increaseViewSize');
  for (const id of xdotool('search', '--onlyvisible', '--name', 'storefront').trim().split('\n')) {
    xdotool('windowsize', id, width, height);
    xdotool('windowmove', id, 0, 0);
  }
  await sleep(2000);
  await run('notifications.clearAll');

  // The still picture. With the pointer on the first account, its buttons show: sign in again, sign out, remove.
  mouse([380, 132]);
  mouse([375, 145]);
  await shot('preview');

  // The animation: a click on the cloud in the status bar, the other account in the menu, and what changed.
  await run('workbench.action.focusActiveEditorGroup');
  mouse(pointer['1-work']);
  await shot('1-work');
  xdotool('click', 1);
  await sleep(1500);
  await run('workbench.action.quickOpenSelectNext');
  mouse(pointer['2-menu']);
  await shot('2-menu');
  xdotool('click', 1);
  for (let i = 0; api.current()?.name !== 'personal'; i++) {
    if (i === 40) throw new Error(`the click did not switch the account: it is ${api.current()?.name}`);
    await sleep(250);
  }
  mouse([1400, 800]);
  await run('gcpAccountSwitcher.resources.refresh');
  await sleep(2500);
  await run('notifications.clearAll');
  await shot('3-personal');
};
