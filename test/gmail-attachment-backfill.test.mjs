import assert from 'node:assert/strict';
import test from 'node:test';
import { TEST_COMMANDS } from '../scripts/run-test-chain.mjs';
import { recordUnreadInput } from '../ingest/unread-inputs.mjs';
import { runGmailAttachmentBackfill } from '../operations/gmail-attachments.mjs';
import { csv, read } from './helpers/gmail-attachment-fixtures.mjs';
import { fixture as gmailFixture } from './helpers/gmail-batch-fixture.mjs';

const NOW=Date.parse('2026-12-03T12:00:00.000Z');
const policy='a'.repeat(64);
function fixture() {
  let disk={done:{'gmail:old-body':'unchanged'},history_id:'body-cursor',gmail_batch_window:{sentinel:true}};
  const calls={list:[],read:[],write:[],save:0,owner:[]};
  const store=new Map();
  const options={state:structuredClone(disk),sourceName:'gmail',policyFingerprint:policy,query:'-in:trash',
    now:()=>NOW,maxMessages:1,
    list:async args=>{calls.list.push(args);return {ids:['first','second'],nextPageToken:null};},
    read:async id=>{calls.read.push(id);return read([csv],{id});},
    isOwnerRemoved:async id=>{calls.owner.push(id);return false;},
    save:()=>{calls.save++;disk=structuredClone(options.state);},
    deliver:async envelopes=>{for(const e of envelopes){calls.write.push(e.source_id);store.set(e.source_id,e);}},
    readCurrentParts:async ({envelopes,proof})=>({database:{instance:'1'.repeat(32),nonce:'2'.repeat(32),generation:1},geometry:{size:1500,overlap:300},
      parts:(envelopes || proof?.parts || []).filter(e=>store.has(e.source_id)).map(e=>({source_id:e.source_id,content_hash:'b'.repeat(64),chunk_count:1}))}),
  };
  return {options,calls,store,disk:()=>disk,restart:()=>{options.state=structuredClone(disk);}};
}

test('90-day backfill resumes its bounded page without changing normal body state',async()=>{
  const f=fixture();
  const before=structuredClone(f.options.state);
  const a=await runGmailAttachmentBackfill(f.options);
  assert.equal(a.complete,false);
  assert.equal(f.calls.list.length,1,'the real backfill enumeration was reached');
  assert.equal(f.calls.read.length,1);
  assert.equal(f.calls.write.length,1);
  const checkpoint=f.disk().gmail_attachment_backfill;
  assert.equal(checkpoint.upper_ms,NOW);
  assert.equal(checkpoint.lower_ms,NOW-90*86400000);
  assert.match(f.calls.list[0].query,/has:attachment after:\d+ before:\d+/);
  f.restart();
  f.options.now=()=>NOW+86400000;
  const b=await runGmailAttachmentBackfill(f.options);
  assert.equal(b.complete,true);
  assert.equal(f.calls.list.length,1,'the saved page is not re-enumerated');
  assert.deepEqual(f.calls.write,['first#mime1.2','second#mime1.2']);
  assert.equal(f.disk().gmail_attachment_backfill.upper_ms,NOW,'bounds stay frozen on restart');
  for(const key of Object.keys(before)) assert.deepEqual(f.disk()[key],before[key],`body ${key} is untouched`);
  f.restart();
  await runGmailAttachmentBackfill(f.options);
  assert.equal(f.calls.write.length,2,'completed reruns do not duplicate documents');
});

test('a failed child delivery cannot checkpoint its message, while successful siblings stay durable',async()=>{
  const f=fixture(); f.options.maxMessages=2;
  const deliver=f.options.deliver;
  f.options.deliver=async docs=>{if(docs[0].source_id.startsWith('second')){f.calls.write.push('failed-decision');throw new Error('synthetic write failure');}await deliver(docs);};
  await assert.rejects(runGmailAttachmentBackfill(f.options),/synthetic write failure/);
  assert.ok(f.calls.write.includes('failed-decision'),'the failing writer decision was reached');
  assert.equal(f.disk().gmail_attachment_backfill.remaining_ids[0],'second');
  assert.equal(f.disk().gmail_attachment_messages['gmail:second'].pending,true);
  f.options.deliver=deliver;f.restart();
  assert.equal((await runGmailAttachmentBackfill(f.options)).complete,true);
  assert.equal(f.calls.write.filter(x=>x==='first#mime1.2').length,1);
});

test('owner removals and out-of-bound provider results cannot admit attachment content',async()=>{
  const f=fixture();f.options.maxMessages=2;
  f.options.isOwnerRemoved=async id=>{f.calls.owner.push(id);return id==='first';};
  const readFixture=f.options.read;
  f.options.read=async id=>{const r=await readFixture(id);r.envelope.occurred_at='2025-01-01T00:00:00.000Z';return r;};
  assert.equal((await runGmailAttachmentBackfill(f.options)).complete,true);
  assert.equal(f.calls.owner.length,2,'both owner-removal decisions were reached');
  assert.equal(f.calls.read.length,1,'owner-removed mail is never downloaded');
  assert.equal(f.calls.write.length,0);
  assert.equal(f.disk().gmail_attachment_backfill.excluded,2);
});

test('real Gmail refresh runs a distinct attachment-only historical pass after body settlement',async()=>gmailFixture(async f=>{
  f.ids=['new-message'];
  let historicalPages=0;
  f.options={ingestNowMs:()=>NOW,gmail:{
    GMAIL_ATTACHMENT_POLICY_VERSION:1,
    currentHistoryId:async()=>f.marker,
    listHistory:async()=>({ids:f.ids,deletedIds:[],historyId:f.marker,hasMore:false}),
    listMessagePage:async(_token,{query})=>{assert.match(query,/has:attachment/);historicalPages++;return {ids:['old-message'],nextPageToken:null};},
    messagePolicy:async()=>({allowed:true}),
    toEnvelope:async(_token,id)=>{f.reads.push(id);return read([csv],{id});},
  }};
  f.respond=docs=>Response.json({results:docs.map(doc=>{
    f.stored.add(doc.metadata?.family_of || `gmail:${doc.source_id}`);
    return {source_id:doc.source_id,status:'created',chunks:1};
  })});
  const run=await f.once();
  assert.ifError(run.error);
  assert.equal(historicalPages,1,'the automatic backfill dispatch was reached');
  assert.equal(run.state.gmail_attachment_backfill.complete,true);
  assert.equal(run.state.history_id,'next');
  assert.equal(run.state.done['gmail:new-message'],'fixture-revision');
  assert.equal(run.state.done['gmail:old-message'],undefined,'backfill does not mark an old body ingested');
  assert.equal(f.remoteParts.has('old-message'),false,'backfill never delivers the old body');
  assert.equal(f.remoteParts.has('old-message#mime1.2'),true);
  assert.equal(run.receipt.docs_added,3);
  f.ids=[];
  const sends=f.calls.flat().length;
  assert.ifError((await f.once()).error);
  assert.equal(historicalPages,1);
  assert.equal(f.calls.flat().length,sends);
}));


test('the default offline command graph actually executes both attachment suites',()=>{
  assert.ok(TEST_COMMANDS.length>0,'the real default runner graph was loaded');
  for(const suite of ['test/gmail-attachments.test.mjs','test/gmail-attachment-backfill.test.mjs']) {
    assert.ok(TEST_COMMANDS.some(command=>command.split(' ').includes(suite)),`default runner must execute ${suite}`);
  }
});

test('a restored database cannot certify a historical MIME child that had no accepted body',async()=>gmailFixture(async f=>{
  f.ids=['new-message'];
  let checks=0;
  f.options={ingestNowMs:()=>NOW,gmail:{
    GMAIL_ATTACHMENT_POLICY_VERSION:1,
    currentHistoryId:async()=>f.marker,
    listHistory:async()=>{checks++;return {ids:f.ids,deletedIds:[],historyId:f.marker,hasMore:false};},
    listMessagePage:async()=>({ids:['old-message'],nextPageToken:null}),
    messagePolicy:async()=>({allowed:true}),
    toEnvelope:async(_token,id)=>{f.reads.push(id);return read([csv],{id});},
  }};
  f.respond=docs=>Response.json({results:docs.map(doc=>{
    f.stored.add(doc.metadata?.family_of || `gmail:${doc.source_id}`);
    return {source_id:doc.source_id,status:'created',chunks:1};
  })});
  const first=await f.once();
  assert.ifError(first.error);
  assert.ok(f.remoteParts.has('old-message#mime1.2'),'historical child reached the actual writer');
  assert.equal(first.state.done['gmail:old-message'],undefined);
  assert.equal(first.state.gmail_attachment_backfill.complete,true);
  const proofOffset=f.partProofCalls.length;
  f.remoteParts.delete('old-message#mime1.2');
  f.stored.delete('gmail:old-message');
  f.ids=[];
  const next=await f.once();
  assert.ok(checks>=2,'the real quiet-refresh decision was reached after database loss');
  assert.ok(f.partProofCalls.slice(proofOffset).flat().includes('old-message#mime1.2') || f.remoteParts.has('old-message#mime1.2'),
    'the historical child itself must reach current-database verification or repair');
  assert.ok(f.remoteParts.has('old-message#mime1.2') || next.error || next.receipt?.complete_sweep===false,
    'lost child must be repaired or keep coverage explicitly incomplete');
  assert.ifError(next.error);
  assert.equal(next.state.history_id,first.state.history_id,'restore audit does not rewind the body cursor');
  assert.equal(next.state.done['gmail:old-message'],undefined,'a child proof never invents body acceptance');
  assert.equal(next.state.gmail_retry['gmail:old-message'],true,'missing child leaves its exact parent retry');
  assert.equal(next.state.gmail_attachment_messages['gmail:old-message'].pending,true);
  const offset=f.calls.length;
  const repaired=await f.once();
  assert.ifError(repaired.error);
  assert.ok(f.remoteParts.has('old-message#mime1.2'),'the ordinary bounded retry restores the missing child');
  assert.equal(repaired.state.history_id,first.state.history_id);
  assert.equal(f.calls.slice(offset).flat().filter(id=>id.startsWith('new-message')).length,0,
    'intact body and attachment siblings are not replayed');

}));

test('a run shares twelve files across deliveries and resumes without replaying the prefix', async () => gmailFixture(async f => {
  f.ids = ['first','second'];
  const parts = Array.from({length: 8}, (_,i) => ({...csv, name:'report-'+i+'.csv'}));
  f.options = { ingestNowMs: () => NOW, gmail: {
    GMAIL_ATTACHMENT_POLICY_VERSION: 1,
    currentHistoryId: async () => f.marker,
    listHistory: async () => ({ ids:f.ids, deletedIds:[], historyId:f.marker, hasMore:false }),
    listMessagePage: async () => ({ids:[], nextPageToken:null}),
    messagePolicy: async () => ({allowed:true}),
    toEnvelope: async (_token,id,options) => read(parts,{id,...options}),
  }};
  f.respond = docs => Response.json({results:docs.map(doc=>{
    f.stored.add(doc.metadata?.family_of || 'gmail:'+doc.source_id);
    return {source_id:doc.source_id,status:'created',chunks:1};
  })});
  const first = await f.once();
  assert.ifError(first.error);
  assert.equal(f.calls.flat().filter(x=>x.includes('#mime')).length,12);
  assert.equal(first.state.history_id,'prior');
  assert.equal(first.state.gmail_attachment_prefix['gmail:second'].outcomes.length,4);
  assert.equal(first.receipt.status,'ready');
  const second = await f.once();
  assert.ifError(second.error);
  assert.equal(second.state.history_id,'next');
  assert.equal(second.state.gmail_accepted_parts['gmail:second'].parts.length,9);
  const ids = f.calls.flat().filter(x=>x.includes('#mime'));
  assert.equal(ids.length,16);
  assert.equal(new Set(ids).size,16);
}));

test('historical file proof clears only the matching former attachment omission', async () => {
  const f=fixture();
  const {state}=f.options;
  for (const key of ['gmail:first','gmail:second']) {
    recordUnreadInput(state,key,'old',{unread:{reason:'attachment',attachments:1}},NOW);
  }
  const send=f.options.deliver;
  f.options.deliver=async () => { throw Error('unconfirmed delivery'); };
  await assert.rejects(runGmailAttachmentBackfill(f.options), /unconfirmed delivery/);
  assert.ok(f.disk().unread_inputs.items['gmail:first']);
  f.options.deliver=send;
  f.restart();
  await runGmailAttachmentBackfill(f.options);
  assert.deepEqual(Object.keys(f.disk().unread_inputs.items),['gmail:second']);
  f.options.read=id=>read([{...csv,name:'old.zip',mime:'application/zip'}],{id});
  await runGmailAttachmentBackfill(f.options);
  assert.equal(f.disk().unread_inputs.items['gmail:second'].reason,'attachment');
});
