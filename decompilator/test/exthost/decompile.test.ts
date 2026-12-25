/// <reference types="mocha" />
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { crx3 } from '../helpers/binaries';
import { zipOf } from '../helpers/zip';

/**
 * Runs inside a real VS Code (launched by @vscode/test-cli): activate the extension,
 * run "Decompile" on a CRX and on a JAR, and check that the result opens from the
 * read-only `decompilator:` file system and reads back.
 */

const FIXTURES = process.env['DECOMPILATOR_IT_FIXTURES'] ?? '';

async function decompileAndOpen(file: string): Promise<vscode.TextDocument> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('decompilator.decompile', vscode.Uri.file(file));
  const editor = vscode.window.activeTextEditor;
  assert.ok(editor, `no editor opened after decompiling ${path.basename(file)}`);
  assert.equal(editor.document.uri.scheme, 'decompilator');
  return editor.document;
}

async function readBack(uri: vscode.Uri): Promise<string> {
  return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
}

describe('Decompilator in VS Code', function () {
  this.timeout(20 * 60 * 1000);
  let dir: string;

  before(async () => {
    const ext = vscode.extensions.getExtension('r-spring.decompilator');
    assert.ok(ext, 'the extension is not installed in the test instance');
    await ext.activate();
    const config = vscode.workspace.getConfiguration('decompilator');
    await config.update('security.confirmExternalProcess', false, vscode.ConfigurationTarget.Global);
    await config.update('toolchain.autoDownload', true, vscode.ConfigurationTarget.Global);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-exthost-'));
  });

  it('unpacks a CRX and opens its manifest from the decompilator: file system', async () => {
    const crx = path.join(dir, 'extension.crx');
    await fs.writeFile(crx, crx3(zipOf(['manifest.json', 'background.js'], { relativeOffsets: true })));
    const doc = await decompileAndOpen(crx);
    assert.match(doc.uri.path, /manifest\.json$/);
    assert.equal(await readBack(doc.uri), doc.getText());
    const folder = doc.uri.with({ path: path.posix.dirname(doc.uri.path) });
    const names = (await vscode.workspace.fs.readDirectory(folder)).map(([name]) => name).sort();
    assert.deepEqual(names, ['background.js', 'manifest.json']);
  });

  it('decompiles a JAR with tools it downloads, and opens the Main-Class source', async () => {
    assert.ok(FIXTURES, 'DECOMPILATOR_IT_FIXTURES is not set');
    const doc = await decompileAndOpen(path.join(FIXTURES, 'fixture.jar'));
    assert.match(doc.uri.path, /demo\/Main\.java$/);
    assert.equal(doc.languageId, 'java');
    const text = await readBack(doc.uri);
    assert.match(text, /class Main/);
    assert.match(text, /class Counter/);
  });

  it('opens the saved result the second time without running a tool', async () => {
    const started = Date.now();
    const doc = await decompileAndOpen(path.join(FIXTURES, 'fixture.jar'));
    assert.match(doc.uri.path, /demo\/Main\.java$/);
    assert.ok(Date.now() - started < 30_000, 'the saved result took too long to open');
  });
});