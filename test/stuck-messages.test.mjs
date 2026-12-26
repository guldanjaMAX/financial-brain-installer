import {mkdtempSync,rmSync,readFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {captureOnce,saveCaptureState} from '../connectors/imessage.mjs';
const start=Date.UTC(2026,0,1);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'capture-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const statePath=join(dir,'state');
  const rows=[1,2].map(rowid=>({rowid,guid:'event'+rowid,text:'Some text',date_raw:750000000+rowid*86400,
    chat_guids:'[]',handle_identifier:'user'+rowid,handle_service:'SMS'}));
  const reads=[];
  const openDb=async()=>({close(){},db:{prepare:()=>({all:(since,n)=>{
    reads.push(since);return rows.filter(row=>row.rowid>since).slice(0,n);
  }})}});
  const run=(now,sendEnvelopes,other)=>captureOnce({chatDbPath:'fixture',now:()=>now,statePath,sendEnvelopes,openDb,...other});
  return {rows,reads,run,statePath,read:()=>JSON.parse(readFileSync(statePath))};
}
test('one failed delivery does not strand the Messages watermark or count as delivered',async t=>{
  const f=fixture(t),sent=[];
  const send=async docs=>{
    const ids=docs.map(d=>d.source_id);
    sent.push(...ids);
    return {failedSourceIds:ids.filter(x=>x===sent[0]),acceptedSourceIds:ids.filter(x=>x!==sent[0])};
  };
  const result=await f.run(start,send);
  assert.equal(sent.length,2);
  assert.equal(result.watermark,2);
  assert.equal(result.documents_sent,1);
  assert.equal(result.delivered_through,null);
  assert.equal(result.history_held,true);
  const due=f.read().delivery_retries[0].retry_at;
  // Node on Windows reports emulated POSIX mode bits even on ACL-protected files.
  assert.ok(statSync(f.statePath).isFile());
  if (process.platform !== 'win32') assert.equal(statSync(f.statePath).mode & 0o077,0);
  await f.run(due-1,send);
  assert.equal(sent.length,2);
  await f.run(due,send);
  assert.equal(sent[2],sent[0]);
  const later=f.read().delivery_retries[0].retry_at;
  assert.ok(later-due>due-start);
  const done=await f.run(later,async docs=>({acceptedSourceIds:docs.map(d=>d.source_id)}));
  assert.equal(done.documents_sent,1);
  assert.equal(done.history_held,false);
});
test('a permanent first pending row cannot monopolize the retry slice',async t=>{
  const f=fixture(t);
  f.rows[0].guid=null;
  saveCaptureState(f.statePath,{version:1,last_rowid:2,sessionizer:[],row_checks:{},pending_rows:{1:'no_guid',2:'no_guid'}});
  const seen=[];
  const send=async docs=>seen.push(...docs);
  await f.run(start,send,{auditPageSize:1});
  assert.ok(f.reads.includes(0));
  const r=await f.run(start+1,send,{auditPageSize:1});
  assert.equal(seen.length,1);
  assert.equal(r.pending_rows,1);
});
test('the command result cannot report complete when a session is queued',async()=>{
  const {messageIngestionResult}=await import('../brain.mjs');
  const result=messageIngestionResult({pending_deliveries:1},{created:1,failed:1});
  assert.equal(result.created,1);
  assert.equal(result.outcome.kind,'partial');
});

test('a lost batch response keeps the prior private queue through restart', async t => {
  const f = fixture(t);
  const first = await f.run(start, async docs => ({ failedSourceIds: docs.map(d => d.source_id) }));
  assert.equal(first.pending_deliveries, 2);
  const before = f.read();
  let attempted = 0;
  const due = before.delivery_retries[0].retry_at;
  await assert.rejects(f.run(due, async docs => {
    attempted += docs.length;
    throw new Error('interrupted');
  }), /interrupted/);
  assert.equal(attempted, 2);
  assert.deepEqual(f.read().delivery_retries, before.delivery_retries);
  const after = await f.run(due, async docs => ({ acceptedSourceIds: docs.map(d => d.source_id) }));
  assert.equal(after.documents_sent, 2);
  assert.equal(after.pending_deliveries, 0);
});
