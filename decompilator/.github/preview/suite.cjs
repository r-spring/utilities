'use strict';
// Runs inside the VS Code that run.cjs starts: sets each scene, then photographs the virtual screen.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const { width, height, tall, titleBar } = JSON.parse(process.env.PREVIEW_SIZE);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (...args) => vscode.commands.executeCommand(...args);
const xdotool = (...args) => execFileSync('xdotool', args.map(String), { encoding: 'utf8' });

/** Commands that only tidy the window: a VS Code that no longer has one still gives a picture. */
async function tidy(...ids) {
  for (const id of ids) {
    try {
      await run(id);
    } catch (err) {
      console.log(`tidy: ${id}: ${err}`);
    }
  }
}

async function shot(name, h = height) {
  await sleep(1500);
  await tidy('notifications.clearAll');
  await sleep(400);
  execFileSync('import', ['-window', 'root', '-crop', `${width}x${h - titleBar}+0+${titleBar}`, '+repage', path.join(process.env.PREVIEW_OUT, `${name}.png`)]);
}

/** The mouse, at a point of the finished picture. */
const mouse = (x, y, ...then) => xdotool('mousemove', x, y + titleBar, ...then);

async function until(what, test, seconds) {
  for (let i = 0; i < seconds * 4; i++) {
    if (await test()) return;
    await sleep(250);
  }
  throw new Error(`waited ${seconds} s for ${what}`);
}

const decompiled = () => vscode.window.activeTextEditor?.document.uri.scheme === 'decompilator';

/** The downloaded tools: the folders with the marker of a finished install. */
function installed() {
  const inside = (dir) => {
    try {
      return fs.readdirSync(dir).map((f) => path.join(dir, f));
    } catch {
      return [];
    }
  };
  return inside(process.env.PREVIEW_TOOLS).filter((tool) => inside(tool).some((version) => fs.existsSync(path.join(version, '.decompilator-tool.json')))).map((tool) => path.basename(tool));
}

exports.run = async function () {
  const folder = vscode.workspace.workspaceFolders[0].uri;
  const file = (name) => vscode.Uri.joinPath(folder, name);
  await vscode.extensions.getExtension('r-spring.decompilator').activate();

  const windows = xdotool('search', '--onlyvisible', '--name', 'downloads').trim().split('\n');
  const resize = (h) => {
    for (const id of windows) {
      xdotool('windowsize', id, width, h);
      xdotool('windowmove', id, 0, 0);
    }
  };
  resize(tall);
  await tidy('workbench.action.closePanel', 'workbench.action.closeAuxiliaryBar', 'outline.removeView', 'timeline.removeView');

  // 0. The tools page, before anything is downloaded.
  await tidy('workbench.action.closeSidebar');
  if (!(await run('decompilator.manageTools'))) throw new Error('the tools page did not show the tools');
  await shot('0-tools', tall);

  // Its Install button, pressed with the mouse, as a new user does. The later scenes run with Decompilator's own
  // default settings, so a question that should not come up any more stops this run. Not in the README; to look at.
  mouse(1750, 1583, 'click', 1);
  mouse(1400, 1250);
  await sleep(1000);
  await shot('0a-installing', tall);
  await until('the ten tools', () => installed().length >= 10, 300);
  console.log(`installed from the page: ${installed().join(', ')}`);
  await sleep(1500);
  await shot('0b-installed', tall);
  resize(height);
  await run('workbench.action.closeAllEditors');
  await run('workbench.view.explorer');

  // 1. What VS Code shows for a Java app.
  await run('vscode.open', file('recipe-box.jar'));
  await shot('1-before');

  // 2. The right-click menu on the second file, with Decompile chosen: it is the first of the last five entries.
  await run('revealInExplorer', file('recipe-box.jar'));
  xdotool('windowfocus', windows[windows.length - 1]);
  await sleep(500);
  mouse(300, 177);
  await sleep(300);
  xdotool('click', 3);
  await sleep(900);
  for (let i = 0; i < 5; i++) xdotool('key', 'Up');
  await sleep(300);
  execFileSync('import', ['-window', 'root', '-crop', `${width}x${height - titleBar}+0+${titleBar}`, '+repage', path.join(process.env.PREVIEW_OUT, '2-menu.png')]);

  // 3. Its source. The menu entry does it; when the virtual keyboard did not reach the menu, the command does.
  xdotool('key', 'Return');
  await until('the menu entry', decompiled, 90).catch((err) => console.log(String(err)));
  if (!decompiled()) {
    xdotool('key', 'Escape');
    await run('decompilator.decompile', file('recipe-box.jar'));
  }
  mouse(1400, 900);
  await until('the Java source', decompiled, 5);
  await run('workbench.action.closeOtherEditors');
  await run('decompilator.results.focus');
  await run('workbench.action.focusActiveEditorGroup');
  await shot('3-source');

  // 4. One archive, layer by layer: the results get the whole sidebar, made wider, and the first program is unfolded.
  await run('workbench.action.closeAllEditors');
  await run('decompilator.results.focus');
  await run('decompilator.decompileDeeply', file('weekend-apps.zip'));
  await until('the source inside the archive', decompiled, 10);
  mouse(210, 84, 'click', 1);
  await sleep(500);
  mouse(699, 700, 'mousedown', 1);
  for (const x of [720, 800, 900]) mouse(x, 700);
  xdotool('mouseup', 1);
  mouse(1400, 900);
  await run('decompilator.results.focus');
  await tidy('list.focusFirst', 'list.focusDown', 'list.focusDown', 'list.expand');
  await sleep(500);
  await run('workbench.action.focusActiveEditorGroup');
  await shot('4-deep');

  // 5. The page that VS Code opens after an install. Not in the README; to look at.
  await run('workbench.action.closeAllEditors');
  await tidy('workbench.action.closeSidebar');
  resize(tall);
  await run('workbench.action.openWalkthrough', 'r-spring.decompilator#start', false);
  await sleep(2000);
  await shot('5-get-started', tall);
};
