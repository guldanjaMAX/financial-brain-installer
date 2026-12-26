import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {csv,read} from './helpers/gmail-attachment-fixtures.mjs';
import {createProductFixture} from '../worker/test/product-contract-fixture.mjs';
import {coverageGapReport} from '../worker/src/lib/store-d1.js';
import {answerText} from '../worker/src/lib/answer-render.js';

const NOW=Date.parse('2026-12-02T12:00:00Z');
test('an unanswered Gmail lookup reports the last measured file progress until complete',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 const product=await createProductFixture();
 t.after(()=>product.close());
 const post=async (route,data)=>{
  const response=await product.post('/api/'+route,data,{'X-Admin-Key':product.env.ADMIN_KEY});
  assert.equal(response.status,200);
  return response.json();
 };
 await post('admin/brain/source-expectation',{source:'gmail',kind:'gmail',expected_refresh_seconds:86400});
 await fixture(async f=>{
   const files=['part-a','part-b'];
   f.options={ingestNowMs:Date.now,gmailAttachmentBackfillMaxMessages:1,gmail:{
     GMAIL_ATTACHMENT_POLICY_VERSION:1,
     listHistory:async()=>({ids:[],deletedIds:[],historyId:'next',hasMore:false}),
     listMessagePage:async()=>({ids:files,nextPageToken:null}),
     messagePolicy:async()=>({allowed:true}),
     toEnvelope:async(_,id)=>read([csv],{id}),
   }};
   const ask=async()=>{
    const body=await post('rag/think',{q:'What does the missing Gmail invoice for quasar say?',source:'gmail',read_plan:'bounded_keyword',limit:5});
    const text=answerText(body);
    assert.equal(body.results.length,0);
    assert.ok(/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s.test(text));
    assert.ok(!/confidence|\d+%/i.test(text));
    assert.ok(body.confidence.percent<100);
    return text;
   };
   const run=async()=>{
     const offset=f.receipts.length, result=await f.once();
     assert.ok(!result.error);
     for(const receipt of f.receipts.slice(offset))await post('admin/brain/source-receipt',receipt);
     return result;
   };
   const first=await run();
   assert.equal(f.remoteParts.size,1);
   assert.equal(first.state.gmail_attachment_backfill.complete,false);
   assert.match(first.receipt.detail,/attachment_backfill_pending=1/);
   const got=await ask();
   const gaps=await coverageGapReport(product.env,{allowedSources:['gmail']});
   assert.equal(gaps.unavailable,false);
   t.diagnostic(JSON.stringify({pending:first.receipt.detail.includes('backfill_pending'),progress:got.includes('1 read'),gapTypes:gaps.gaps.map(g=>g.type)}));
   assert.ok(/Gmail attachments.*1 read.*0 waiting.*older/i.test(got));
   assert.ok(gaps.gaps.some(g=>g.reason_code==='gmail_attachment_progress'));
   const other=await post('rag/think',{q:'What did I save in Google Drive about Gmail for quasar?',read_plan:'bounded_keyword',limit:5});
   assert.ok(answerText(other).length>0);
   assert.equal(other.results.length,0);
   assert.doesNotMatch(answerText(other),/Gmail attachments.*1 read/i);
   const excluded=await coverageGapReport(product.env,{allowedSources:['calendar']});
   assert.ok(!excluded.gaps.some(g=>g.reason_code==='gmail_attachment_progress'));
   const changed=product.raw("UPDATE source_events SET detail=detail||'-unmatched' WHERE event='ingest' AND source_name='gmail'");
   assert.ok(changed.changes>0);
   assert.ok(!/Gmail attachments.*1 read/i.test(await ask()));
   t.mock.timers.tick(60000);
   const last=await run();
   assert.equal(f.remoteParts.size,2);
   assert.ok(last.state.gmail_attachment_backfill.complete);
   assert.ok(!/Gmail attachments.*older/i.test(await ask()));
 });
});

test('an earlier sweep cannot hide queued files and malformed counters never reach the answer',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 const p=await createProductFixture();
 t.after(()=>p.close());
 const headers={'X-Admin-Key':p.env.ADMIN_KEY};
 const post=async (route,data)=>{
  const response=await p.post('/api/'+route,data,headers);
  assert.equal(response.status,200);
  return response.json();
 };
 await post('admin/brain/source-expectation',{source:'gmail',kind:'gmail',expected_refresh_seconds:86400});
 for(const [i,counts] of ['','; gmail_files=7,2,1','; gmail_files=7,bad,1'].entries()){
  const stamp=new Date(NOW-60000*(3-i)).toISOString();
  const base={source:'gmail',kind:'gmail',run_id:'offline-'+i,lane:'sweep',started_at:stamp};
  await post('admin/brain/source-receipt',{...base,status:'indexing'});
  await post('admin/brain/source-receipt',{...base,status:'ready',completed_at:stamp,complete_sweep:i===0,
    walk_complete:true,provider_check_complete:true,files_seen:1,docs_added:1,docs_updated:0,docs_unchanged:0,docs_failed:0,docs_refused:0,
    detail:'gmail sweep sync completed; skipped=0; policy_skipped=0; coverage_gaps=0; source_resolved=0; adjudicated_skips=0'+counts+'; unreadable=0; withheld_for_secrets=0'});
  const reply=await post('rag/think',{q:'Find the quasar attachment in Gmail',source:'gmail',read_plan:'bounded_keyword'});
  assert.ok(reply.answer_contract);
  const shown=answerText(reply);
  assert.ok(!shown.includes('gmail_files='));
  // The one number of what could not be read is the one of the status page, so a note says only that there is some.
  assert.equal(/Gmail attachments.*7 read.*2 waiting.*some were not read/i.test(shown),i===1);
  assert.doesNotMatch(shown,/\b1 (?:unread|not read)/i);
 }
});

test('a timed-out window reports measured waiting work without declaring a successful check',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 const p=await createProductFixture();
 t.after(()=>p.close());
 const headers={'X-Admin-Key':p.env.ADMIN_KEY};
 const post=async (route,data)=>{
  const response=await p.post('/api/'+route,data,headers);
  assert.equal(response.status,200);
  return response.json();
 };
 await post('admin/brain/source-expectation',{source:'gmail',kind:'gmail',expected_refresh_seconds:86400});
 await fixture(async f=>{
  f.options={dailyRecent:true,ingestNowMs:Date.now,ingestDeadlineAt:NOW+60000,deferGmailRemovals:true};
  f.messagePage=()=>({ids:['fresh','other'],nextPageToken:null});
  f.customEnvelope=(id,opts)=>read([csv],{id,...opts});
  const send=f.respond;
  f.respond=docs=>{t.mock.timers.setTime(NOW+60000);return send(docs)};
  const run=await f.once();
  assert.ok(!run.error&&f.remoteParts.has('fresh'));
  assert.equal(run.receipt.provider_check_complete,false);
  assert.equal(run.receipt.status,'error');
  assert.equal(run.state.gmail_attachment_messages['gmail:fresh'].pending,true);
  for(const row of f.receipts)await post('admin/brain/source-receipt',row);
  assert.ok(p.first('SELECT error FROM sync_runs WHERE run_id=?',run.receipt.run_id).error);
  const ask=async()=>answerText(await post('rag/think',{q:'What does my missing Gmail invoice say?',source:'gmail',read_plan:'bounded_keyword'}));
  const shown=await ask();
  assert.ok(/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s.test(shown));
  assert.ok(!/confidence|\d+%/i.test(shown));
  const pending=Object.values(run.state.gmail_attachment_messages).filter(record=>record.pending).length;
  assert.ok(pending>0&&shown.includes('Gmail attachments')&&shown.includes('0 read, '+pending+' waiting'));
  assert.ok(/check did not finish/i.test(shown));
  const invalid={...run.receipt,run_id:'invalid-counts',gmail_file_progress:[0,2,'private-text',1]};
  t.mock.timers.tick(60000);
  invalid.started_at=invalid.completed_at=new Date().toISOString();
  await post('admin/brain/source-receipt',invalid);
  assert.equal(p.first('SELECT COUNT(*) AS n FROM source_events WHERE detail LIKE ?', '%private-text%').n,0);
  assert.ok(!/Gmail attachments.*waiting/i.test(await ask()));
 });
});
