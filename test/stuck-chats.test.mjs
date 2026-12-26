import {mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {drainOnce,loadDrainState} from '../connectors/whatsapp.mjs';
const now=Date.UTC(2026,0,1);
function fixture(t){
  const folder=mkdtempSync(join(tmpdir(),'outbox-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const statePath=join(folder,'state'),stamps=[];
  const rows=[1,2].map(seq=>({seq,message_id:'row'+seq,chat_jid:'channel'+seq,ts:'2025-12-01T12:00:00Z',body:'Example conversation',direction:'out'}));
  const openDb=async()=>({close(){},db:{prepare:sql=>({all:(since=0)=>rows.filter(row=>row.seq>since),
    run:(_,through)=>{stamps.push(through);return {changes:2};},get:()=>({n:rows.length})})}});
  return {run:(at,sendEnvelopes)=>drainOnce({openDb,statePath,sendEnvelopes,now:()=>at}),stamps,statePath};
}
test('a failed outbox session stays private and retryable while the next one is delivered',async t=>{
  const f=fixture(t);
  const first=await f.run(now,async docs=>{assert.equal(docs.length,2);return {failedSourceIds:[docs[0].source_id],acceptedSourceIds:[docs[1].source_id]};});
  assert.equal(first.watermark,2);
  assert.equal(first.documents_sent,1);
  assert.equal(first.pending_deliveries,1);
  assert.deepEqual(f.stamps,[]);
  const [r]=loadDrainState(f.statePath).delivery_retries;
  assert.ok(r.retry_at>now);
  // Node on Windows reports emulated POSIX mode bits even on ACL-protected files.
  assert.ok(statSync(f.statePath).isFile());
  if (process.platform !== 'win32') assert.equal(statSync(f.statePath).mode & 0o077,0);
  const waiting=await f.run(now+1,async()=>assert.fail());
  assert.equal(waiting.pending_deliveries,1);
  const done=await f.run(r.retry_at,async docs=>{
    assert.deepEqual(docs.map(d=>d.source_id),[r.envelope.source_id]);
    return {acceptedSourceIds:[r.envelope.source_id]};
  });
  assert.equal(done.pending_deliveries,0);
  assert.deepEqual(f.stamps,[2]);
});
test('an unverified outbox receipt never clears outstanding work',async t=>{
  const f=fixture(t);
  let sends=0;
  await assert.rejects(f.run(now,async docs=>{sends+=docs.length;throw Error('unverified');}),/unverified/);
  assert.equal(sends,2);
  assert.deepEqual(f.stamps,[]);
  assert.equal(loadDrainState(f.statePath).sessionizer.length,2);
});
test('the outbox command isolates only an exactly matched failed receipt',async t=>{
  t.mock.timers.enable({apis:['Date'],now});
  const {cmdIngestWhatsapp}=await import('../brain.mjs');
  const f=fixture(t),receipts=[],calls=[];
  const whatsapp={probeOutbox:()=>({ok:true}),OUTBOX_ACCESS_REASONS:[],
    drainOnce:args=>f.run(now,args.sendEnvelopes)};
  const result=await cmdIngestWhatsapp({brain:{domain:'fixture.invalid'}},f.statePath,{outbox:'unused'},{
    whatsapp,resolveAdminKey:()=> 'fixture',resolveBaseUrl:()=> 'https://fixture.invalid',
    postSourceReceipt:async(_,key,receipt)=>receipts.push(receipt),
    requestIngestBatch:async({docs})=>{
      calls.push(docs.length);
      return {res:{ok:true},raw:JSON.stringify({results:docs.map((d,i)=>({source_id:d.source_id,status:i?'created':'failed'}))})};
    }});
  assert.deepEqual(calls,[2]);
  assert.equal(receipts.at(-1).status,'error');
  assert.equal(receipts.at(-1).docs_failed,1);
  assert.equal(receipts.at(-1).docs_added,1);
  assert.equal(receipts.at(-1).walk_complete,false);
  assert.equal(result.outcome.kind,'partial');
});
