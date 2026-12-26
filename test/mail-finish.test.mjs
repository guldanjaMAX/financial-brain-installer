import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/gmail-batch-fixture.mjs';

const clock=Date.parse('2026-12-23T16:00:00Z');
const turn={recentOnly:true,dailyRecent:true,allowPartialRefresh:true,deferGmailRemovals:true,
  ingestNowMs:()=>clock,mailCheckStartedAt:clock,ingestDeadlineAt:clock+300_000};

test('the half-hour check adds new mail while a rule update leaves older mail to the daily',()=>fixture(async f=>{
  const old=f.state();
  old.gmail_policy_fingerprint='a'.repeat(64);
  old.done['gmail:old']='revision';
  old.gmail_retry={'gmail:old':true};
  f.setState(old);
  const listed=[];
  f.messagePage=(_,opts)=>{listed.push(opts.pageToken);return {ids:['arrival','old'],nextPageToken:null};};
  f.options=turn;
  const result=await f.once();
  assert.ifError(result.error);
  assert.deepEqual(listed,[null]);
  assert.deepEqual(f.calls.flat(),['arrival']);
  assert.equal(result.state.done['gmail:arrival'],'revision');
  assert.equal(result.state.history_id,old.history_id);
  assert.deepEqual(result.state.gmail_retry,old.gmail_retry);
  assert.equal(result.state.gmail_policy_fingerprint,old.gmail_policy_fingerprint);
}));

async function updated(f) {
  f.ids=['earlier'];
  const first=await f.once();
  assert.ifError(first.error);
  assert.ok(first.state.gmail_accepted_parts['gmail:earlier']);
  f.setSince('2026-12-01');
  f.ids=[];
  f.options={allowPartialRefresh:true,deferGmailRemovals:true};
  // Until the walk after a rule change ends, saved mail keeps its place unmarked.
  const walking=await f.once();
  assert.ifError(walking.error);
  assert.equal(walking.state.done['gmail:earlier'],'revision');
  assert.equal(walking.state.gmail_retry,undefined);
  // The walk ends without this mail. Now it waits for a fresh read.
  f.inventory=args=>args.singlePage?{families:new Set(),nextCursor:null}
    :new Set([...f.stored].filter(uid=>!args.uids||args.uids.includes(uid)));
  const after=await f.once();
  f.inventory=null;
  assert.ifError(after.error);
  assert.equal(after.state.gmail_retry?.['gmail:earlier'],true);
  return after;
}

test('a saved message whose reading rules changed waits for the daily without a failed read',()=>fixture(async f=>{
  const pending=await updated(f);
  assert.equal(pending.receipt.docs_failed,0);
  assert.equal(pending.receipt.status,'ready');
  assert.equal(pending.receipt.walk_complete,false);
  assert.equal(pending.receipt.complete_sweep,false);
  assert.equal(pending.receipt.provider_check_complete,false);
  assert.equal(pending.result.held_for_retry,0);
  assert.equal(pending.result.gmail_older_waiting,1);
  assert.match(pending.output,/still reading older mail, 1 left/i);
  f.options=turn;
  f.messagePage=()=>({ids:['newest','earlier'],nextPageToken:null});
  f.receipts.length=0;
  const recent=await f.once();
  assert.ifError(recent.error);
  assert.deepEqual(f.calls.flat(),['earlier','newest']);
  assert.equal(recent.receipt.docs_failed,0);
  assert.match(recent.receipt.detail,/older_waiting=1; newest_mail=1/);
  assert.equal(recent.state.gmail_retry['gmail:earlier'],true);
  f.options={allowPartialRefresh:true,deferGmailRemovals:true};
  const done=await f.once();
  assert.ifError(done.error);
  assert.equal(done.state.gmail_retry,undefined);
  assert.equal(done.result.gmail_older_waiting,0);
  assert.equal(done.receipt.docs_failed,0);
  assert.ok(f.reads.filter(id=>id==='earlier').length>=2);
}));

test('a real write failure during the re-read is still a failure',()=>fixture(async f=>{
  await updated(f);
  const before=f.calls.length;
  f.respond=docs=>Response.json({results:docs.map(doc=>({source_id:doc.source_id,status:'failed'}))});
  const failed=await f.once();
  assert.ok(f.calls.length>before);
  assert.equal(failed.receipt.status,'error');
  assert.equal(failed.receipt.docs_failed,1);
  assert.equal(failed.state.gmail_retry['gmail:earlier'],true);
  assert.doesNotMatch(failed.output,/still reading older mail/i);
}));
