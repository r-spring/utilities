'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { readCatalog, wslPath } = require('../src/catalog');
test('WSL database paths preserve distribution and Linux case without shell interpolation', () => {
  assert.deepEqual(wslPath('\\\\wsl.localhost\\Ubuntu\\home\\sam\\My Codex'), { distro:'Ubuntu', home:'/home/sam/My Codex' });
  assert.deepEqual(wslPath('\\\\wsl$\\Debian\\home\\User'), { distro:'Debian', home:'/home/User' });
  assert.equal(wslPath('C:\\Users\\Sam\\.codex'),null);
});
test('database reads live WAL rows, newer schema, archive flag and names without modifying data', async t => {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'codex-organizer-db-'));t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT,cwd TEXT,name TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER);");
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)').run('one','/repo',null,'original','vscode',0,123);
  await fs.writeFile(path.join(home,'session_index.jsonl'),JSON.stringify({id:'one',thread_name:'Renamed in Codex'})+'\n{');
  let result=await readCatalog(home);assert.equal(result.mode,'thread database');assert.equal(result.chats[0].title,'Renamed in Codex');assert.equal(result.chats[0].updatedAt,123000);
  db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?)').run('two','/repo','Database name','old title','vscode',1,124);
  result=await readCatalog(home);assert.equal(result.chats.length,2);assert.equal(result.chats[1].archived,true);assert.equal(result.chats[1].title,'Database name');
  assert.equal(db.prepare('SELECT title FROM threads WHERE id=?').get('one').title,'original');db.close();
});
test('fallback handles long metadata, incomplete files, archive moves and updated titles', async t => {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'codex-organizer-json-'));t.after(()=>fs.rm(home,{recursive:true,force:true}));
  const dir=path.join(home,'sessions','2026','10','13');await fs.mkdir(dir,{recursive:true});
  const file=path.join(dir,'rollout.jsonl');
  const content=JSON.stringify({type:'session_meta',payload:{id:'one',cwd:'/repo',source:'vscode',base_instructions:'x'.repeat(100000)}})+'\n'+JSON.stringify({type:'response_item',payload:{secret:'never needed'}})+'\n';
  await fs.writeFile(file,content);await fs.writeFile(path.join(dir,'partial.jsonl'),'{');
  await fs.writeFile(path.join(home,'session_index.jsonl'),JSON.stringify({id:'one',thread_name:'First name'})+'\n');
  const cache=new Map();let result=await readCatalog(home,{forceFallback:true,cache});
  assert.equal(result.chats[0].title,'First name');assert.equal(result.chats[0].secret,undefined);assert.equal(result.warnings.length,1);
  await fs.writeFile(path.join(home,'session_index.jsonl'),JSON.stringify({id:'one',thread_name:'New name'})+'\n');
  await fs.mkdir(path.join(home,'archived_sessions'));await fs.rename(file,path.join(home,'archived_sessions','rollout.jsonl'));
  result=await readCatalog(home,{forceFallback:true,cache});assert.equal(result.chats.length,1);assert.equal(result.chats[0].title,'New name');assert.equal(result.chats[0].archived,true);
  assert.equal(await fs.readFile(path.join(home,'archived_sessions','rollout.jsonl'),'utf8'),content);
});
