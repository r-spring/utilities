/// <reference types="mocha" />
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { crx3 } from '../helpers/binaries';
import { zipOf } from '../helpers/zip';

/**
 * The language model tools in a real VS Code: every Decompilator tool is registered,
 * and calls that need no confirmation run through vscode.lm.invokeTool, as an agent
 * would call them. (Calls that read a file or run a program open a confirmation dialog
 * when called outside a chat, so they are covered by the unit and MCP tests instead.)
 */

const TOOLS = [
  'decompilator_identify',
  'decompilator_decompile',
  'decompilator_list_results',
  'decompilator_list_files',
  'decompilator_read_file',
  'decompilator_search',
  'decompilator_tool_status',
  // Native function tools over the window's Ghidra sessions.
  'decompilator_list_functions',
  'decompilator_decompile_function',
  'decompilator_decompile_all_functions',
  'decompilator_function_xrefs',
  'decompilator_list_strings',
  'decompilator_rename_function',
];

async function invoke(name: string, input: object): Promise<string> {
  const result = await vscode.lm.invokeTool(name, { input, toolInvocationToken: undefined }, new vscode.CancellationTokenSource().token);
  return result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('');
}

describe('Decompilator AI tools in VS Code', function () {
  this.timeout(10 * 60 * 1000);
  let dir: string;

  before(async () => {
    const ext = vscode.extensions.getExtension('r-spring.decompilator');
    assert.ok(ext, 'the extension is not installed in the test instance');
    await ext.activate();
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'decompilator-exthost-ai-'));
  });

  it('registers every tool with its schema', () => {
    const ours = vscode.lm.tools.filter((t) => t.name.startsWith('decompilator_'));
    assert.deepEqual(ours.map((t) => t.name).sort(), [...TOOLS].sort());
    const decompile = ours.find((t) => t.name === 'decompilator_decompile');
    assert.ok(decompile, 'decompile is not registered');
    assert.ok(decompile.inputSchema, 'decompile has no input schema');
    assert.match(decompile.description, /result id/);
  });

  it('runs tool_status through vscode.lm.invokeTool', async () => {
    const text = await invoke('decompilator_tool_status', {});
    assert.match(text, /Vineflower/);
    assert.match(text, /JADX/);
  });

  it('lists a result made by the Decompile command, with its id', async () => {
    const crx = path.join(dir, 'tools.crx');
    // Other files than decompile.test.ts's CRX, so the result is this file's, not a saved one.
    await fs.writeFile(crx, crx3(zipOf(['manifest.json', 'ai-tools.js'], { relativeOffsets: true })));
    await vscode.commands.executeCommand('decompilator.decompile', vscode.Uri.file(crx));
    const text = await invoke('decompilator_list_results', { limit: 10 });
    assert.match(text, /[0-9a-f]{16}:crx-extract/);
    assert.ok(text.includes('tools.crx'), text);
  });
});
