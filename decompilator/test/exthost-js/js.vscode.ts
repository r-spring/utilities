/// <reference types="mocha" />
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';

/**
 * Runs inside a real VS Code with the extension unpacked from the .vsix (see
 * .vscode-test-js.mjs): the JavaScript worker starts on VS Code's own runtime, from the
 * packaged files only.
 */

const EXTENSION = process.env['DECOMPILATOR_IT_JS_EXTENSION'] ?? '';
const FIXTURES = process.env['DECOMPILATOR_IT_JS_FIXTURES'] ?? '';

async function decompileAndOpen(file: string): Promise<vscode.TextDocument> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await vscode.commands.executeCommand('decompilator.decompile', vscode.Uri.file(file));
  const editor = vscode.window.activeTextEditor;
  assert.ok(editor, `no editor opened after decompiling ${path.basename(file)}`);
  assert.equal(editor.document.uri.scheme, 'decompilator');
  return editor.document;
}

describe('JavaScript in VS Code, from the packaged extension', function () {
  this.timeout(10 * 60 * 1000);

  before(async () => {
    assert.ok(EXTENSION && FIXTURES, 'DECOMPILATOR_IT_JS_EXTENSION and DECOMPILATOR_IT_JS_FIXTURES must be set');
    const ext = vscode.extensions.getExtension('r-spring.decompilator');
    assert.ok(ext, 'the extension is not installed in the test instance');
    assert.equal(await fs.realpath(ext.extensionPath), await fs.realpath(EXTENSION), 'the extension did not load from the unpacked .vsix');
    await ext.activate();
    await vscode.workspace.getConfiguration('decompilator').update('security.confirmExternalProcess', false, vscode.ConfigurationTarget.Global);
  });

  it('deobfuscates with the bundled webcrack, its strings decoded in the QuickJS sandbox', async () => {
    const doc = await decompileAndOpen(path.join(FIXTURES, 'obfuscated', 'secret-base64.js'));
    assert.match(doc.uri.path, /deobfuscated\.js$/);
    const text = doc.getText();
    assert.match(text, /DECOMPILATOR-FIXTURE-KEY/);
    assert.match(text, /License accepted for the fixture/);
  });

  it('rebuilds the original files from a webpack source map and opens the entry', async () => {
    const doc = await decompileAndOpen(path.join(FIXTURES, 'webpack-map', 'main.js'));
    assert.match(doc.uri.path, /sources\/src\/main\.js$/);
    assert.match(doc.getText(), /computeTotal/);
  });
});
