/// <reference types="mocha" />
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

/**
 * "Manage Tools" in a real VS Code: the page opens, its script runs under the page's own
 * content rules, and it answers once it shows the tools. Nothing is downloaded here.
 */
describe('The tools page in VS Code', function () {
  this.timeout(2 * 60 * 1000);

  it('opens and shows the tools', async () => {
    const ext = vscode.extensions.getExtension('r-spring.decompilator');
    assert.ok(ext, 'the extension is not installed in the test instance');
    await ext.activate();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    assert.equal(await vscode.commands.executeCommand('decompilator.manageTools'), true, 'the page did not show the tools');
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof vscode.TabInputWebview, 'no page is open');
    assert.match(input.viewType, /decompilator\.tools$/);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });
});
