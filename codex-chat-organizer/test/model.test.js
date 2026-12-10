'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pathKey, isWithin, groupsFor, conversationRoute, hasConversationEditor } = require('../src/model');
test('matches Windows, mounted drive and WSL UNC representations without prefix collisions', () => {
  assert.equal(pathKey('C:\\Users\\Sam\\Repo\\'), pathKey('/mnt/c/Users/Sam/Repo'));
  assert.equal(pathKey('\\\\wsl.localhost\\Ubuntu\\home\\sam\\Repo'), pathKey('/home/sam/Repo', 'Ubuntu'));
  assert.equal(isWithin('/mnt/c/Repo/sub', 'C:\\Repo'), true);
  assert.equal(isWithin('C:\\Repository', 'C:\\Repo'), false);
  assert.notEqual(pathKey('/home/Repo'), pathKey('/home/repo'));
  assert.notEqual(pathKey('/home/a\\b'), pathKey('/home/a/b'));
  assert.notEqual(pathKey('\\\\wsl$\\Ubuntu\\home\\repo'), pathKey('\\\\wsl$\\Debian\\home\\repo'));
  assert.equal(isWithin('/home/a', '/'), true);
});
const chat = (id, cwd, extra = {}) => ({ id, key: id, cwd, source: 'vscode', title: id, updatedAt: 10, ...extra });
test('workspace scoping hides other projects, automation, archived chats and subagents', () => {
  const chats = [chat('main','C:\\Repo'),chat('sub','/mnt/c/Repo/src'),chat('other','C:\\Repo2'),chat('cli','C:\\Repo',{source:'cli'}),chat('archive','C:\\Repo',{archived:true}),chat('child','C:\\Repo',{source:'{"subagent":{}}'})];
  const groups = groupsFor(chats, { roots:[{path:'C:\\Repo',name:'Repo'}] });
  assert.deepEqual(groups.flatMap(g=>g.chats.map(c=>c.id)), ['main','sub']);
  assert.deepEqual(groupsFor(chats,{scope:'all',otherSources:true,archived:true}).flatMap(g=>g.chats).map(c=>c.id).sort(),['archive','cli','main','other','sub']);
});
test('pins stay inside their project, aliases are searchable, longest workspace root wins', () => {
  const chats=[chat('old','/work/app',{updatedAt:1}),chat('new','/work/app',{updatedAt:20}),chat('nested','/work/app/docs')];
  const options={ roots:[{path:'/work/app',name:'App'},{path:'/work/app/docs',name:'Docs'}],metadata:{old:{pinned:true,alias:'Release plan'}} };
  const groups=groupsFor(chats,options);
  assert.deepEqual(groups.map(g=>g.label),['App','Docs']);
  assert.equal(groups[0].chats[0].title,'Release plan');
  assert.equal(groupsFor(chats,{...options,query:'release'}).flatMap(g=>g.chats).length,1);
  assert.equal(groupsFor(chats,{...options,roots:[]}).length,0);
});
test('route accepts UUIDs and rejects arbitrary paths', () => {
  assert.equal(conversationRoute('12345678-1234-5678-9012-123456789abc'),'/local/12345678-1234-5678-9012-123456789abc');
  assert.throws(()=>conversationRoute('../settings?command=x'));
});
test('navigation needs the conversation editor the official extension declares', () => {
  // Shape of the customEditors entry in OpenAI Codex 26.1204.
  const manifest = { contributes: { customEditors: [{ viewType: 'chatgpt.conversationEditor', displayName: 'Codex Chat', priority: 'default', selector: [{ filenamePattern: 'openai-codex:/**/*' }] }] } };
  assert.equal(hasConversationEditor(manifest), true);
  assert.equal(hasConversationEditor({ contributes: { customEditors: [{ viewType: 'chatgpt.otherEditor', selector: [{ filenamePattern: 'openai-codex:/**/*' }] }] } }), false);
  assert.equal(hasConversationEditor({ contributes: { customEditors: [{ viewType: 'chatgpt.conversationEditor', selector: [{ filenamePattern: 'other-scheme:/**/*' }] }] } }), false);
  assert.equal(hasConversationEditor({ contributes: {} }), false);
  assert.equal(hasConversationEditor(undefined), false);
});
