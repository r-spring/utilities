'use strict';
// Run by native VS Code's --extensionTestsPath. No test framework required.
const vscode=require('vscode');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
exports.run=async()=>{
  const report={checks:[],platform:process.platform,node:process.version};
  const live=!vscode.workspace.getConfiguration('codexChats').get('codexHome');
  const pass=name=>{report.checks.push(name);console.log('PASS '+name);};
  const root=path.resolve(__dirname,'../..');
  try {
    const ext=vscode.extensions.getExtension('bottobot.codex-chat-organizer');assert.ok(ext);
    const api=await ext.activate();await api.ready;let state=api.snapshot();assert.equal(state.error,null);
    if(live){
      assert.ok(state.host.home.toLowerCase().includes('wsl'));assert.ok(state.groups.length>0);
      assert.equal(state.mode,'WSL thread database');assert.deepEqual(state.warnings,[]);
      pass('Windows extension host discovers the active WSL history');report.mode=state.mode;
      const row=state.groups.flatMap(g=>g.chats).find(c=>!c.archived);assert.ok(row);
      const uri=await api.open(row);
      const tab=vscode.window.tabGroups.all.flatMap(g=>g.tabs).find(t=>t.input instanceof vscode.TabInputCustom && t.input.uri.toString()===uri.toString());
      assert.ok(tab,'Official Codex conversation tab was not opened');
      assert.equal(tab.input.viewType,'chatgpt.conversationEditor');
      pass('Real saved conversation opens in the official Codex custom editor');
      // Give the official webview time to request the saved conversation before closing the test host.
      await sleep(8000);report.openedTabLabel=Boolean(tab.label && tab.label!=='New chat');
    } else {
      assert.equal(state.scope,'workspace');assert.deepEqual(state.groups.flatMap(g=>g.chats).map(c=>c.title),['Alpha chat']);
      pass('Workspace scope shows only Alpha and excludes child agents');
      await api.setScope('all');state=api.snapshot();assert.equal(state.groups.length,2);pass('All projects lists both projects');
      const beta=state.groups.find(g=>g.label==='Beta').chats[0];
      await api.updateMetadata(beta,{pinned:true,alias:'Pinned beta'});state=api.snapshot();
      assert.equal(state.groups.find(g=>g.label==='Beta').chats[0].title,'Pinned beta');
      assert.equal(api.getTreeItem(state.groups.find(g=>g.label==='Beta').chats[0]).contextValue,'pinnedChat');
      pass('Pins and local names render in the native tree');
      await api.setScope('workspace');
      const betaPath=path.join(root,'.test-artifacts','Beta');
      const changed=new Promise(resolve=>{const sub=vscode.workspace.onDidChangeWorkspaceFolders(()=>{sub.dispose();resolve();});});
      assert.ok(vscode.workspace.updateWorkspaceFolders(1,0,{uri:vscode.Uri.file(betaPath),name:'Beta'}));
      await Promise.race([changed,sleep(10000).then(()=>{throw new Error('Workspace folder change timed out');})]);
      assert.equal(api.snapshot().groups.length,2);pass('Adding a workspace root automatically updates the chat groups');
      const before=await fs.readFile(path.join(state.host.home,'session_index.jsonl'),'utf8');
      await api.refresh();assert.equal(await fs.readFile(path.join(state.host.home,'session_index.jsonl'),'utf8'),before);pass('Organizer changes do not modify Codex session titles');
    }
    await vscode.commands.executeCommand('codexChats.show');pass('Native sidebar view opens successfully');
    report.success=true;
  } catch(error){report.success=false;report.error=error.stack;throw error;}
  finally{await fs.writeFile(path.join(root,'.test-artifacts',live?'live-result.json':'integration-result.json'),JSON.stringify(report,null,2));}
};
