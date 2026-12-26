import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {saveRefreshState} from '../worker/src/lib/refresh-store.js';
import {prepare} from '../worker/src/lib/commit-boundary.js';

test('item obligation survives a failed cursor batch and is cleared only under a successful commit',async t=>{
  const {holdRead,dueReads,clearRead,retryCounts,appendDueReads,hasRetry}=await import('../worker/src/lib/refresh-item-retry.js');
  const db=new DatabaseSync(':memory:');
  const start=Date.UTC(2026,0,1);
  t.mock.timers.enable({apis:['Date'],now:start});
  db.function('unixepoch', {varargs:true},()=>start/1000);
  db.exec("CREATE TABLE owner_removals(family_uid TEXT,restored_at TEXT);CREATE TABLE refresh_sources (source TEXT PRIMARY KEY); INSERT INTO refresh_sources VALUES('outlook')");
  for (const file of ['0073_commit_boundary','0101_history_load']) db.exec(readFileSync(new URL('../migrations/d1/'+file+'.sql',import.meta.url),'utf8'));
  const env={DB:{prepare(sql) {
    const s=db.prepare(sql);
    function bind(...args) {return {bind,first:async()=>s.get(...args),all:async()=>({results:s.all(...args)})};}
    return bind();
  },async batch(stmts){
    db.exec('BEGIN');
    try{const out=[];for(const s of stmts)out.push(await s.all());db.exec('COMMIT');return out;}
    catch(e){db.exec('ROLLBACK');throw e;}
  }}};
  const source='outlook',id='x';
  await saveRefreshState(env,[await holdRead(env,source,id,'message',start,1)]);
  assert.equal((await retryCounts(env)).get(source),1);
  assert.deepEqual(await dueReads(env,source,start,1),[]);
  const first=JSON.parse(db.prepare('SELECT obligation FROM refresh_history_items').get().obligation);
  assert.deepEqual(await dueReads(env,source,first.retry_at,0),[]);
  assert.deepEqual(await dueReads(env,source,first.retry_at,1),[id]);
  const next={pending:{items:[{id:'y'}]}};
  await appendDueReads(env,source,next,first.retry_at,1);
  assert.deepEqual(next.pending.items.map(x=>x.id),['y','x']);
  await saveRefreshState(env,[await holdRead(env,source,id,'message',first.retry_at,1)]);
  const second=JSON.parse(db.prepare('SELECT obligation FROM refresh_history_items').get().obligation);
  assert.ok(second.retry_at-first.retry_at>first.retry_at-start);
  await assert.rejects(saveRefreshState(env,[clearRead(source,id),prepare("INSERT INTO refresh_sources VALUES('outlook')")]),/UNIQUE/);
  assert.equal((await retryCounts(env)).get(source),1);
  const pending=()=>db.prepare('SELECT '+hasRetry(source)+' AS pending').get().pending;
  assert.equal(pending(),1);
  db.exec("INSERT INTO owner_removals VALUES('outlook:x',NULL)");
  assert.equal(pending(),0);
  assert.equal((await retryCounts(env)).size,0);
  db.exec("DELETE FROM owner_removals");
  assert.equal(pending(),1);
  await saveRefreshState(env,[clearRead(source,id)]);
  assert.equal(pending(),0);
  assert.equal((await retryCounts(env)).size,0);
});
test('a saved Gmail removal is never put back into recovery and a repeated fault keeps its original age',async()=>{
  const {holdRead,dueReads}=await import('../worker/src/lib/refresh-item-retry.js');
  const {preparedPayloadDigest}=await import('../worker/src/lib/commit-boundary.js');
  const db=new DatabaseSync(':memory:');
  const now=Date.UTC(2026,0,2);
  db.exec("CREATE TABLE refresh_history_items(source TEXT,item_id TEXT,state TEXT,obligation TEXT);CREATE TABLE owner_removals(family_uid TEXT,restored_at TEXT);INSERT INTO owner_removals VALUES('gmail:x',NULL)");
  const record={kind:'ITEM_CLOUD_RETRY',folder:null,waiting_since:now-1000,attempts:1,retry_at:now,reason:'message'};
  for(const id of ['x','y'])db.prepare("INSERT INTO refresh_history_items VALUES('gmail',?,'blocked',?)").run(id,JSON.stringify(record));
  const env={DB:{prepare(sql){const stmt=db.prepare(sql);return {bind:(...args)=>({all:async()=>({results:stmt.all(...args)}),first:async()=>stmt.get(...args)})};}}};
  const ids=await dueReads(env,'gmail',now);
  assert.deepEqual(ids,['y']);
  const prior=await holdRead(env,'gmail','y','message',now);
  assert.equal(await preparedPayloadDigest([prior]),await preparedPayloadDigest([prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation)
    VALUES(?,?,0,'blocked',?) ON CONFLICT(source,item_id) DO UPDATE SET
    state='blocked',obligation=excluded.obligation`).bind('gmail','y',JSON.stringify({...record,attempts:2,retry_at:now+1800000}))]));
});
