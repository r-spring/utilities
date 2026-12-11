/// <reference types="mocha" />
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { buildZip } from '../helpers/zip';

/**
 * "Decompile Deeply" in a real VS Code: a zip holding a JAR is unpacked, the JAR
 * inside is decompiled, and the Java source two layers down opens in the editor.
 */

const FIXTURES = process.env['DECOMPILATOR_IT_FIXTURES'] ?? '';

describe('Decompile Deeply in VS Code', function () {
  this.timeout(20 * 60 * 1000);

  before(async () => {
    const ext = vscode.extensions.getExtension('r-spring.decompilator');
    assert.ok(ext, 'the extension is not installed in the test instance');
    await ext.activate();
    const config = vscode.workspace.getConfiguration('decompilator');
    await config.update('security.confirmExternalProcess', false, vscode.ConfigurationTarget.Global);
    await config.update('toolchain.autoDownload', true, vscode.ConfigurationTarget.Global);
  });

  it('opens the Java source from the JAR inside a zip', async () => {
    assert.ok(FIXTURES, 'DECOMPILATOR_IT_FIXTURES is not set');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-exthost-deep-'));
    const zip = path.join(dir, 'bundle.zip');
    await fs.writeFile(
      zip,
      buildZip([
        { name: 'lib/fixture.jar', data: await fs.readFile(path.join(FIXTURES, 'fixture.jar')) },
        { name: 'readme.txt', data: 'A zip with a JAR inside.\n' },
      ]),
    );
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('decompilator.decompileDeeply', vscode.Uri.file(zip));
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor, 'no editor opened after Decompile Deeply');
    assert.equal(editor.document.uri.scheme, 'decompilator');
    assert.match(editor.document.uri.path, /demo\/Main\.java$/);
    assert.equal(editor.document.languageId, 'java');
    assert.match(editor.document.getText(), /class Main/);
  });
});
