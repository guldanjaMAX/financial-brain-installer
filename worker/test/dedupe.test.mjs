import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
import {readOwnerDocumentPage} from '../src/lib/mcp-endpoint.js';
import {queryMoney} from '../src/lib/money-query.js';
import {cmdDedupe} from '../../brain.mjs';
import {storeFor} from '../src/lib/store.js';
import {drainOutbox,forget,searchKeyword,vectorIdFor} from '../src/lib/store-d1.js';
import {cleanupDuplicates} from '../src/lib/dedupe-cleanup.js';

const admin={'X-Admin-Key':'fixture-admin-key'};
const body='Gardenfield synthetic record. '.repeat(65);
const doc=(id,content=body)=>({source_type:'drive',source_id:id,title:'Garden '+id,content,
  uri:'https://example.invalid/'+id,metadata:{top_folder:'shelf '+id,duplicate_of:'drive:spoof'}});
const path='/api/admin/brain/dedupe';
const alias=(f,id)=>f.first("SELECT json_extract(meta,'$.duplicate_of') ref FROM documents WHERE doc_uid=?",id)?.ref;
const counter=(f,n,c)=>{
  const row=f.first("SELECT documents,chunks FROM corpus_stats WHERE source='drive'");
  assert.equal(row.documents,n);
  assert.equal(row.chunks,c);
  assert.equal(f.first("SELECT count(*) n FROM chunks WHERE source='drive'").n,c);
};
test('three copies in a batch, retry, canonical removal, change and search',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  const docs=['a','b','c','d'].map(id=>doc(id));
  const send=async()=> (await f.post('/api/admin/brain/ingest/batch',{docs},admin)).json();
  const receipt=await send();
  assert.equal(receipt.created,4,JSON.stringify(receipt));
  assert.deepEqual(receipt.results.map(x=>x.chunks),[2,0,0,0]);
  assert.equal((await send()).unchanged,4);
  assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,2);
  counter(f,4,2);
  assert.equal(alias(f,'drive:a'),null);
  for (const id of ['b','c','d']) assert.equal(alias(f,'drive:'+id),'drive:a');
  const read=await readOwnerDocumentPage(f.env,{id:'drive:d'},'https://brain.invalid');
  const record=JSON.parse(read.content[0].text);
  assert.equal(record.title,'Garden d');
  assert.match(record.text,/Gardenfield/);
  await forget(f.env,{docUids:['drive:a'],dryRun:false});
  counter(f,3,2);
  assert.equal(alias(f,'drive:b'),null);
  assert.equal(alias(f,'drive:d'),'drive:b');
  const hit=()=>f.rows("SELECT DISTINCT doc_uid FROM chunks_fts JOIN chunks ON chunks.id=chunks_fts.rowid WHERE chunks_fts MATCH 'Gardenfield'").map(x=>x.doc_uid);
  assert.deepEqual(hit(),['drive:b']);
  assert.equal(f.first("SELECT count(*) n FROM vector_outbox WHERE op='delete'").n,2);
  assert.equal(f.first("SELECT top_folder FROM chunks WHERE doc_uid='drive:b'").top_folder,'shelf b');
  await storeFor(f.env).ingest(f.env,doc('b','Revised material'));
  assert.deepEqual(hit(),['drive:c']);
  assert.equal(alias(f,'drive:d'),'drive:c');
  counter(f,3,3);
  await storeFor(f.env).ingest(f.env,doc('b'));
  assert.equal(alias(f,'drive:b'),'drive:c');
  counter(f,3,2);
  await storeFor(f.env).ingest(f.env,{...doc('c'),title:'Renamed'});
  assert.equal(alias(f,'drive:c'),'drive:d');
  assert.deepEqual(hit(),['drive:d']);
  counter(f,3,2);
});

async function seed(f,source,id,hash,n=2,zone=null) {
  const uid=source+':'+id;
  f.raw("INSERT INTO documents(doc_uid,source,source_id,title,content_hash,ingested_at,meta) VALUES(?,?,?,'Fixture',?,?,'{}')",
    uid,source,id,hash,++f.sequence);
  if (zone) f.raw("UPDATE documents SET zone=? WHERE doc_uid=?",zone,uid);
  for(let i=0;i<n;i++) {
    const chunk=uid+'#'+i;
    f.raw('INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,source,text,vector_id) VALUES(?,?,?,?,?,?)',
      chunk,uid,i,source,'Synthetic Gardenfield '+hash+' '+i,await vectorIdFor(chunk));
  }
}

test('replaying a cross-date alias without a new timestamp restores its dated search result',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  const store=storeFor(f.env);
  const early='2026-10-01T12:00:00Z',late='2026-10-20T12:00:00Z';
  for(const id of ['a','b']) await store.ingest(f.env,{...doc(id),occurred_at:early,date_source:'fixture:recorded_at',date_reliable:true});
  assert.equal(alias(f,'drive:b'),'drive:a');
  // Reproduce a legacy alias whose document has its own date but no chunks.
  assert.equal(f.raw("UPDATE documents SET document_date=? WHERE doc_uid='drive:b'",Date.parse(late)).changes,1);
  assert.equal((await store.ingest(f.env,doc('b'))).action,'updated');
  assert.equal(alias(f,'drive:b'),null);
  assert.equal(f.first("SELECT document_date FROM documents WHERE doc_uid='drive:b'").document_date,Date.parse(late));
  const hits=await searchKeyword(f.env,'Gardenfield',{limit:10,filters:{from:late,to:late}});
  assert.deepEqual([...new Set(hits.map(h=>h.doc_uid))],['drive:b']);
  assert.equal((await store.ingest(f.env,doc('b'))).action,'unchanged');
});

test('cleanup keeps separate retrieval dates even when all stored text matches',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  f.sequence=0;
  for(const id of ['a','b','c','d','e','f','g']) await seed(f,'drive',id,'dated');
  for(const table of ['documents','chunks']) {
    f.raw(`UPDATE ${table} SET document_date=CASE WHEN doc_uid='drive:a' THEN ? ELSE ? END`,
      Date.parse('2026-10-01'),Date.parse('2026-10-20'));
  }
  const result=await cleanupDuplicates(f.env,{confirm:true});
  assert.equal(result.chunks,2,'one full duplicate was actually collapsed');
  assert.equal(result.verified,10,'only five same-date copies qualify');
  assert.equal(alias(f,'drive:c'),'drive:b');
  assert.equal(f.first('SELECT count(DISTINCT document_date) n FROM chunks').n,2);
});

test('duplicate lookup, promotion and cleanup work without the optional content hash index',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  f.raw('DROP INDEX idx_documents_live_content_hash');
  const store=storeFor(f.env);
  for(const id of ['a','b']) await store.ingest(f.env,doc(id));
  assert.equal(alias(f,'drive:b'),'drive:a');
  counter(f,2,2);
  const removed=await forget(f.env,{docUids:['drive:a'],dryRun:false});
  assert.equal(removed.documents,1);
  assert.equal(alias(f,'drive:b'),null);
  counter(f,1,2);
  f.sequence=0;
  for(const id of ['c','d','e','f','g','h']) await seed(f,'drive',id,'legacy');
  const preview=await cleanupDuplicates(f.env);
  assert.equal(preview.verified,10);
  assert.equal(preview.copies,1);
});

test('a copy added after the removal read aborts the delete transaction',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  f.sequence=0;
  await seed(f,'drive','a','same');
  await seed(f,'drive','b','same',0);
  const db=f.env.DB;
  let batches=0;
  const env={...f.env,DB:{...db,batch(entries){
    batches++;
    f.raw(`UPDATE documents SET meta='{"duplicate_of":"drive:a"}' WHERE doc_uid='drive:b'`);
    return db.batch(entries);
  }}};
  await assert.rejects(forget(env,{docUids:['drive:a'],dryRun:false}),/dedupe-stale/);
  assert.equal(batches,1);
  assert.equal(alias(f,'drive:b'),'drive:a');
  counter(f,2,2);
});

test('leased legacy sweep, exact preview, protected rows, counter rollback and real outbox drain',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  f.sequence=0;
  const long='b'.repeat(82);
  for(const id of ['a',long,'c','d']) await seed(f,'drive',id,'main');
  // Two independent extras bring the safe whole-copy budget to 2/10.
  for(const id of ['e','f','g']) await seed(f,'drive',id,'other');
  await seed(f,'drive','wrong-count','main',1);
  await seed(f,'drive','wrong-text','main');
  f.raw("UPDATE chunks SET text='different' WHERE doc_uid='drive:wrong-text' AND chunk_ix=1");
  await seed(f,'drive','zone','main',2,'private');
  await seed(f,'different','peer','main');
  for (const source of ['bank_activity','owner-notes','owner_saved_images'])
    for (const id of ['a','b']) await seed(f,source,id,'main');
  await seed(f,'upload','a','image');
  await seed(f,'upload','b','image');
  f.raw("INSERT INTO owner_saved_images VALUES('upload:b','image/png',?,'AA==','2026-01-01')",'a'.repeat(64));
  const money=()=>f.rows("SELECT * FROM chunks WHERE source='bank_activity'");
  f.raw(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at)
    VALUES ('owner','Synthetic owner','household','owner_stated','confirmed','2026-01-01')`);
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,mask,account_kind,balance_role,currency,feed_mode,status,provenance,basis_state,recorded_at)
    VALUES ('fixture','owner','Synthetic checking','1234','checking','asset','USD','manual','open','owner_stated','confirmed','2026-01-01')`);
  f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,pending,description,provenance,basis_state,recorded_at)
    VALUES ('synthetic','fixture','2026-01-02',12345,'inflow','USD',0,'Fixture','owner_stated','confirmed','2026-01-02')`);
  const amounts=async()=> (await queryMoney(f.env,{sql:"SELECT sum(amount_minor) AS cents FROM fin_transactions WHERE posted_on='2026-01-02'"})).rows;
  const witness=await amounts();
  assert.equal(witness[0].cents,12345);
  const before=money();
  f.raw("INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode) VALUES('drive','drive','b','v','v','first','cloud')");
  counter(f,10,19);
  assert.equal((await f.post(path,{confirm:true})).status,401);
  const preview=await (await f.post(path,{confirm:false},admin)).json();
  assert.equal(preview.verified,10,JSON.stringify(preview));
  assert.equal(preview.chunks,2);assert.equal(preview.copies,1);
  counter(f,10,19);
  f.raw("UPDATE refresh_sources SET expires_at=9999999999999");
  assert.equal((await cleanupDuplicates(f.env,{confirm:true})).yielded,true);
  f.raw('UPDATE refresh_sources SET expires_at=0');
  f.control.failOn=/DELETE FROM chunks/;
  await assert.rejects(cleanupDuplicates(f.env,{confirm:true}));
  f.control.failOn=null;
  assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,0);
  const calls=[],lines=[];
  const real=await cmdDedupe('fixture',{confirm:true,lock:(_,task)=>task(),
    read:()=>({m:{brain:{domain:'brain.invalid'}}}),resolveKey:()=>admin['X-Admin-Key'],
    log:line=>lines.push(line),request:async(url,options)=>{
      const body=JSON.parse(options.body);
      calls.push(body.confirm);
      return f.post(new URL(url).pathname,body,options.headers);
    }});
  assert.deepEqual(calls,[false,true]);
  assert.equal(lines[0],'would free 2 chunks from 1 copies');
  assert.deepEqual(real,{...preview,dry_run:false});
  counter(f,10,17);
  assert.equal(alias(f,'drive:'+long),'drive:a');
  assert.equal(f.first("SELECT count(*) n FROM refresh_commit_guard").n,0);
  assert.equal(f.first("SELECT cursor FROM refresh_sources").cursor,'first');
  assert.deepEqual(money(),before);
  assert.deepEqual(await amounts(),witness);
  const deleted=[];
  f.env.VECTORIZE.deleteByIds=async ids=>{deleted.push(...ids);return {mutationId:'fixture-delete'};};
  f.env.VECTORIZE.getByIds=async()=>[];
  f.env.VECTORIZE.describe=async()=>({vectorCount:0,processedUpToMutation:'fixture-delete'});
  await drainOutbox(f.env,{embed:async()=>[1,0],maxBatches:2});
  await drainOutbox(f.env,{embed:async()=>[1,0],maxBatches:2});
  assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,0);
  assert.deepEqual(deleted.sort(),(await Promise.all([0,1].map(i=>vectorIdFor('drive:'+long+'#'+i)))).sort());
  assert.equal((await cleanupDuplicates(f.env,{confirm:true})).chunks,0);
  assert.equal((await cleanupDuplicates(f.env,{confirm:true,shouldYield:()=>true})).yielded,true);
  f.raw("UPDATE install_state SET last_upgraded_at=datetime('now')");
  assert.equal((await cleanupDuplicates(f.env,{confirm:true})).yielded,true);
  // Once unenrolled, removing this head should reuse the oldest remaining
  // full copy if it predates the placeholder, without submitting an upsert.
  f.raw("DELETE FROM refresh_sources WHERE source='drive'");
  f.raw("UPDATE documents SET ingested_at=100 WHERE doc_uid=?",'drive:'+long);
  await forget(f.env,{docUids:['drive:a'],dryRun:false});
  assert.equal(alias(f,'drive:'+long),'drive:c');
  counter(f,9,15);
  console.log('legacy fixture freed '+real.chunks+'/'+real.verified+' duplicate chunks');
});

test('a page of unverifiable hashes cannot starve later exact copies',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  // The first 320 pairs have different physical text despite matching hashes.
  f.raw(`WITH RECURSIVE seq(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM seq WHERE i<639)
    INSERT INTO documents(doc_uid,source,source_id,title,content_hash,ingested_at,meta)
    SELECT 'drive:old-'||i,'drive','old-'||i,'Fixture','pair-'||(i/2),i,'{}' FROM seq`);
  f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,source,text,vector_id)
    SELECT doc_uid||'#0',doc_uid,0,source,doc_uid,doc_uid||'#0' FROM documents WHERE source='drive'`);
  f.sequence=640;
  for (const id of ['a','b','c','d','e','f']) await seed(f,'drive',id,'later');
  const checkpoint=()=>f.first("SELECT detail FROM source_events WHERE source_name='@dedupe' ORDER BY id DESC LIMIT 1")?.detail;
  const run=()=>cleanupDuplicates(f.env,{confirm:true});
  assert.equal((await cleanupDuplicates(f.env)).verified,0);
  assert.equal(checkpoint(),undefined);
  assert.equal((await run()).chunks,0);
  assert.ok(Number(checkpoint())>0);
  counter(f,646,652);
  const next=await run();
  assert.equal(next.verified,10);
  assert.equal(next.chunks,2);
  assert.equal(Number(checkpoint()),0);
  assert.equal(alias(f,'drive:b'),'drive:a');
  counter(f,646,650);
});

test('batch preflight finds copies by live hash even in an unassigned zone',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  const store=storeFor(f.env);
  f.sequence=0;
  await seed(f,'drive','head','same');
  await seed(f,'drive','copy','same',2,'private');
  await seed(f,'other','copy','same');
  f.raw("UPDATE documents SET meta=json_object('duplicate_of','drive:head') WHERE source_id='copy'");
  const read=()=>store.preflightIngestBatch(f.env,[doc('new'),doc('head')]);
  const [fresh,head]=await read();
  assert.equal(fresh.prepared.prior,null);
  assert.equal(head.prepared.prior.has_copies,0);
  f.raw("UPDATE documents SET zone=NULL WHERE doc_uid='drive:copy'");
  assert.equal((await read())[1].prepared.prior.has_copies,1);
  f.raw("UPDATE documents SET deleted_at=1 WHERE doc_uid='drive:copy'");
  assert.equal((await read())[1].prepared.prior.has_copies,0);
  const i=f.seen.sql.findIndex(sql=>sql.includes('AS has_copies'));
  assert.ok(i>=0);
  const plan=f.rows('EXPLAIN QUERY PLAN '+f.seen.sql[i],...f.seen.binds[i]).map(r=>r.detail);
  assert.ok(plan.some(step=>/SEARCH a USING INDEX idx_documents_live_content_hash/.test(step)),plan.join('\n'));
});

test('daily cleanup seeks by hash for undated, unzoned documents',async t=>{
  const f=await createProductFixture();t.after(()=>f.close());
  f.sequence=0;
  for(const id of ['a','b','c','d','e','f']) await seed(f,'drive',id,'shared');
  const preview=await cleanupDuplicates(f.env);
  assert.equal(preview.verified,10);
  assert.equal(preview.copies,1);
  const i=f.seen.sql.findIndex(sql=>sql.includes('candidates AS MATERIALIZED'));
  assert.ok(i>=0);
  const plan=f.rows('EXPLAIN QUERY PLAN '+f.seen.sql[i],...f.seen.binds[i]).map(r=>r.detail);
  for(const table of ['peer','h']) {
    assert.ok(plan.some(step=>step.startsWith('SEARCH '+table+' ') &&
      step.includes('idx_documents_live_content_hash')),plan.join('\n'));
  }
});
