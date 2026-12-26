import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {drainOutbox} from '../worker/src/lib/store-d1.js';

const now=Date.UTC(2026,0,1);
function queue(t){
  t.mock.timers.enable({apis:['Date'],now});
  const db=new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/d1/0028_vector_retry_state.sql',import.meta.url),'utf8'));
  db.exec(`CREATE TABLE install_state(id INTEGER PRIMARY KEY,schema_version INT,vector_drain_lease_owner TEXT,
    vector_drain_lease_expires_at INT,vector_projection_mutation_id TEXT,vector_projection_submitted_at INT);
    INSERT INTO install_state VALUES(1,100,NULL,NULL,NULL,NULL);
    CREATE TABLE chunks(id INTEGER PRIMARY KEY,chunk_uid TEXT UNIQUE,vector_id TEXT,text TEXT,source TEXT,doc_uid TEXT,document_date INT,client TEXT,category TEXT,top_folder TEXT,platform TEXT);
    CREATE TABLE vector_outbox(chunk_uid TEXT PRIMARY KEY,vector_id TEXT,op TEXT,queued_at INT,generation INT,attempts INT,submitted_mutation_id TEXT,submitted_at INT,last_error TEXT);
    INSERT INTO chunks(chunk_uid,text) VALUES('a','bad'),('b','good');
    INSERT INTO vector_outbox(chunk_uid,op,queued_at,generation,attempts) VALUES('a','upsert',1,4,0),('b','upsert',2,4,0);`);
  const DB={prepare(sql){
    const s=db.prepare(sql);
    function bind(...args){
      if(/\?\d/.test(sql))args=[Object.fromEntries(args.map((v,i)=>[String(i+1),v]))];
      return {bind,first:async()=>s.get(...args),all:async()=>({results:s.all(...args)}),run:async()=>s.run(...args)};
    }
    return bind();
  },async batch(ss){return Promise.all(ss.map(s=>s.run()));}};
  const submitted=[];
  const env={DB,VECTORIZE:{describe:async()=>({processedUpToMutation:null}),upsert:async vectors=>{submitted.push(...vectors);return {mutationId:'fixture'};}}};
  return {db,env,submitted};
}
test('a durably deferred single index row releases the next batch under the same lease',async t=>{
  const {db,env,submitted}=queue(t),seen=[];
  const result=await drainOutbox(env,{now:()=>now,maxBatches:2,batchSize:1,embed:async text=>{
    seen.push(text);if(text==='bad')throw Error('unreadable');return [1,0];
  }});
  assert.deepEqual(seen,['bad','good']);
  assert.equal(result.failed,1);
  assert.equal(result.submitted,1);
  assert.equal(result.drained,0);
  assert.equal(submitted.length,1);
  assert.ok(db.prepare("SELECT next_attempt_at FROM vector_outbox_retry_state WHERE chunk_uid='a' AND generation=4").get().next_attempt_at>now);
  assert.equal(db.prepare("SELECT submitted_mutation_id FROM vector_outbox WHERE chunk_uid='a'").get().submitted_mutation_id,null);
});
test('embedding throttle never fans out into per-record requests',async t=>{
  const {db,env,submitted}=queue(t),calls=[];
  const result=await drainOutbox(env,{now:()=>now,maxBatches:2,batchSize:2,
    embedBatch:async()=>{calls.push('batch');throw Object.assign(Error('slow down'),{status:429});},
    embed:async text=>{calls.push(text);return [1];}});
  assert.deepEqual(calls,['batch']);
  assert.equal(submitted.length,0);
  assert.equal(result.has_remaining,true);
  assert.equal(db.prepare("SELECT count(*) n FROM vector_outbox WHERE attempts=0").get().n,2);
});
test('a rate-limited embedding group does not use the immediate cold-start retry',async()=>{
  const {embedTexts}=await import('../worker/src/lib/supabase.js');
  let calls=0;
  await assert.rejects(embedTexts({AI:{run:async()=>{calls++;throw Object.assign(Error('held'),{status:429});}}},['test']),{status:429});
  assert.equal(calls,1);
});
