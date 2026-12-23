import assert from 'node:assert/strict';
import test from 'node:test';
import {runWaitingGmailAttachments,gmailFileFailures,gmailAttachmentSummary,gmailAttachmentBudget,runGmailAttachmentBackfill} from '../operations/gmail-attachments.mjs';
import {csv,read} from './helpers/gmail-attachment-fixtures.mjs';
const NOW=Date.parse('2026-12-01T12:00:00Z'), policy='c'.repeat(64);
function setup(count){
 const state={gmail_attachment_messages:{},history_id:'prior'},ids=[],clock={now:NOW};
 const calls={read:[],owner:[],saved:0,delivered:[]};
 const store=new Set();
 for(let i=0;i<count;i++){
  const id='m'+i;ids.push(id);
  state.gmail_attachment_messages['gmail:'+id]={version:1,revision:'fixture-revision',pending:true,received_ms:NOW-i,
   outcomes:[{path:'1.2',status:'waiting'}]};
 }
 const now=()=>clock.now;
 const opts={state,sourceName:'gmail',policyFingerprint:policy,now,deadlineAt:NOW+86400000,
  budget:gmailAttachmentBudget(now,NOW+86400000),justInvalidated:new Set(),assertOwned:()=>{},yielded:()=>false,
  failures:gmailFileFailures(policy),isOwnerRemoved:async id=>{calls.owner.push(id);return false},
  save:()=>calls.saved++,read:async id=>{calls.read.push(id);throw Error('isolated failure')},
  list:async()=>({ids,nextPageToken:null}),query:'-in:trash',
  deliver:async batch=>{for(const item of batch){store.add(item.source_id);calls.delivered.push(item.source_id)}},
  readCurrentParts:async({envelopes,proof})=>({parts:(envelopes||proof.parts).filter(p=>store.has(p.source_id)).map(({source_id})=>({source_id}))})};
 return {state,calls,opts,clock};
}
test('five consecutive failures pause waiting files without blaming the entire queue',async()=>{
 const {opts,calls,state}=setup(50);
 const run=await runWaitingGmailAttachments(opts);
 assert.ok(calls.saved&&calls.owner.length);
 assert.equal(calls.read.length,5);
 assert.equal(run.paused,true);
 assert.equal(opts.failures.charge(state,NOW),false);
 assert.equal(gmailAttachmentSummary(state).waiting,50);
 assert.equal(state.history_id,'prior');
});
test('a single broken message steps aside for healthy siblings, with one hour between retries',async()=>{
 const {opts,calls,state,clock}=setup(3);
 const failure=opts.read;
 opts.read=async id=>id==='m0'?failure(id):read([csv],{id});
 await runWaitingGmailAttachments(opts);
 assert.equal(calls.delivered.length,2);
 assert.equal(opts.failures.charge(state,NOW),true);
 assert.equal(state.gmail_attachment_messages['gmail:m0'].tries,1);
 clock.now+=1800000;
 opts.failures=gmailFileFailures(policy);
 await runWaitingGmailAttachments(opts);
 assert.equal(calls.read.length,1,'a half-hourly pass must not try the bad mail again yet');
 clock.now+=1800000;
 await runWaitingGmailAttachments(opts);
 assert.equal(calls.read.length,2);
});
test('four isolated failures do not authorize a fifth, final attempt five minutes later',async()=>{
 const {state,opts,clock,calls}=setup(1);
 const record=state.gmail_attachment_messages['gmail:m0'];
 record.tries=4;
 record.tried_ms=NOW-300000;
 opts.read=async(id,budget)=>{
  calls.read.push(id);
  if(!budget.giveUp)throw Error('retry');
  const item=await read([csv],{id});
  return {...item,attachments:[{mime_part_path:'1.2',status:'unreadable'}],unread:{reason:'attachment',attachments:1}};
 };
 const pass=await runGmailAttachmentBackfill(opts);
 assert.ok(calls.saved>0&&state.gmail_attachment_backfill.pages>0);
 assert.ok(pass.processed===1||!pass.complete);
 assert.equal(calls.read.length,0);
 assert.equal(gmailAttachmentSummary(state).waiting,1);
 clock.now+=3600000;
 await runWaitingGmailAttachments(opts);
 assert.equal(calls.read.length,1);
 assert.equal(gmailAttachmentSummary(state).cannot_read,1);
});
test('both queues share the same failure decision in one run',async()=>{
 const {state,opts,calls}=setup(1);
 await runWaitingGmailAttachments(opts);
 assert.equal(calls.read.length,1);
 await runGmailAttachmentBackfill(opts);
 assert.equal(state.gmail_attachment_backfill.pages,1);
 assert.equal(calls.read.length,1);
 assert.ok(opts.failures.charge(state,NOW));
 assert.equal(state.gmail_attachment_messages['gmail:m0'].tries,1);
});
test('an unavailable store is not a reason to try every file',async()=>{
 const {opts,calls,state}=setup(12);
 opts.isOwnerRemoved=async id=>{calls.owner.push(id);throw Object.assign(new Error('store unavailable'),{status:503,name:'HttpError'})};
 const pass=await runWaitingGmailAttachments(opts);
 assert.equal(calls.owner.length,1);
 assert.equal(calls.read.length,0);
 assert.equal(pass.paused,true);
 assert.equal(gmailAttachmentSummary(state).waiting,12);
});
test('cooling entries cannot hide the overflow and a new revision cancels the delay',async()=>{
 const {state,opts,calls}=setup(513);
 for(let i=0;i<512;i++)Object.assign(state.gmail_attachment_messages['gmail:m'+i],{tries:1,tried_ms:NOW-1000});
 opts.read=async id=>{calls.read.push(id);return read([csv],{id})};
 await runWaitingGmailAttachments(opts);
 assert.equal(calls.read.length,1);
 assert.equal(calls.read[0],'m512');
 assert.equal(gmailAttachmentSummary(state).waiting,512);
 const {deferGmailChildren}=await import('../operations/gmail-attachments.mjs');
 const result=await read([csv],{id:'m0'});
 deferGmailChildren(state,'gmail:m0',{...result,version:'changed'});
 await runWaitingGmailAttachments(opts);
 assert.deepEqual(calls.read,['m512','m0']);
});
