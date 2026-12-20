import './fixtures/cli-side-effect-tripwire.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { readSourceCheckpoint } from '../operations/source-progress-checkpoint.mjs';

const start = Date.parse('2026-01-10T16:20:00Z');
async function interrupted(f, count = 6) {
  f.ids = Array.from({length:count+1}, (_,i) => 'mail-'+i);
  let clock = start;
  f.options = {ingestNowMs:()=>clock, ingestDeadlineAt:start+6000};
  const send = f.respond;
  f.respond = docs => {
    const result = send(docs);
    if (f.stored.size === count) clock += 6000;
    return result;
  };
  const initial = await f.once({}, null);
  assert.ifError(initial.error);
  assert.equal(f.stored.size, count);
  assert.deepEqual(initial.state.gmail_batch_window.remaining_ids, [f.ids.at(-1)]);
  assert.equal(initial.state.history_id, 'prior');
  assert.equal(initial.receipt.walk_complete, false);
  f.respond = send;
  f.reads.length = 0;
}
test('a repeated time budget reaches pending mail behind a fully intact prefix', () => fixture(async f => {
  await interrupted(f);
  let clock, requests, result;
  const read = () => readSourceCheckpoint({manifest_path:f.manifestPath}, {key:'gmail'});
  const first = read();
  assert.equal(first.queued_work, 1);
  f.partProof = () => { requests++; clock += 1000; };
  for (let day = 1; day <= 3; day++) {
    requests = 0;
    clock = start + day*86400000;
    f.options = {ingestNowMs:()=>clock, ingestDeadlineAt:clock+6000};
    result = await f.once({only:'gmail'}, {deferGmailRemovals:true, allowPartialRefresh:true});
    assert.ifError(result.error);
    assert.ok(requests > 0 && f.inventoryCalls.length > 1);
    const stalled = result.result.gmail_window_stalled === true;
    const same = read().checkpoint_revision === first.checkpoint_revision;
    process.stdout.write(JSON.stringify({day, requests, same, stalled, stored:f.stored.size, remaining:read().queued_work,
      failed:result.receipt.status === 'error', walk:result.receipt.walk_complete, docsFailed:result.receipt.docs_failed})+'\n');
    if (result.receipt.walk_complete) break;
    assert.equal(result.state.history_id,'prior');
    assert.equal(result.receipt.provider_check_complete,false);
  }
  assert.equal(f.stored.size,7,'pending mail must get a turn');
  assert.deepEqual(f.reads,[f.ids.at(-1)]);
  assert.equal(result.state.history_id,'next');
  assert.equal(result.receipt.walk_complete,true);
  assert.equal(result.receipt.provider_check_complete,true);
  assert.equal(f.forgotten,0);
}));
test('a lost prefix part with the family still present must be repaired', () => fixture(async f => {
  await interrupted(f);
  const lost = f.ids[2];
  assert.ok(f.remoteParts.delete(lost));
  const sends = f.calls.length;
  f.options = {ingestNowMs:()=>start+86400000, ingestDeadlineAt:start+86460000};
  const result = await f.once();
  assert.ifError(result.error);
  assert.ok(f.calls.length > sends && f.reads.includes(lost));
  assert.ok(f.remoteParts.has(lost));
  assert.equal(f.remoteParts.size,7);
  assert.equal(result.state.history_id,'next');
  assert.equal(result.receipt.walk_complete,true);
  assert.equal(f.forgotten,0);
}));
test('a prefix crossing the 50-part limit still makes progress', () => fixture(async f => {
  await interrupted(f, 55);
  let elapsed = 0;
  const sizes = [];
  f.options = {ingestNowMs:()=>start+elapsed,ingestDeadlineAt:start+6000};
  f.partProof = (_url,options)=>{elapsed+=1000; sizes.push(JSON.parse(options.body).source_ids.length);};
  const run=await f.once();
  assert.ifError(run.error);
  assert.ok(sizes.length>0 && sizes.every(n=>n>0 && n<=50));
  assert.equal(f.stored.size,56);
  assert.equal(run.receipt.walk_complete,true);
  assert.deepEqual(f.reads,[f.ids.at(-1)]);
  assert.equal(f.forgotten,0);
}));
test('a thrown transport error during readback must fail and preserve the cursor', () => fixture(async f => {
  await interrupted(f);
  let requests=0;
  f.options={ingestNowMs:()=>start,ingestDeadlineAt:start+6000};
  f.partProof=()=>{requests++;throw new Error('synthetic transport failure');};
  const run=await f.once();
  assert.match(run.error.message,/INGEST_FAILED/);
  assert.equal(run.receipt.status,'error');
  assert.ok(requests>0);
  assert.equal(run.state.history_id,'prior');
  assert.equal(run.receipt.walk_complete,false);
  // The exception receipt omits this field. The Worker persists false.
  assert.equal(Object.hasOwn(run.receipt,'provider_check_complete'),false);
  assert.equal(run.receipt.failure_evidence.cursor_preservation,'present_preserved');
  assert.equal(run.receipt.failure_evidence.checkpoint_done,6);
  assert.ok(run.state.gmail_batch_window.remaining_ids.includes(f.ids.at(-1)));
  assert.equal(f.reads.length,0);
  assert.equal(f.forgotten,0);
}));
test('a read consuming the full budget leaves the unsent tail and cursor intact', () => fixture(async f => {
  await interrupted(f);
  let requests=0, clock=start;
  f.options={ingestNowMs:()=>clock,ingestDeadlineAt:start+6000};
  f.partProof=()=>{requests++;clock=start+6000;};
  const run=await f.once();
  assert.ifError(run.error);
  assert.equal(requests,1);
  assert.equal(run.state.history_id,'prior');
  assert.equal(run.receipt.walk_complete,false);
  assert.equal(run.receipt.provider_check_complete,false);
  assert.ok(run.state.gmail_batch_window.remaining_ids.includes(f.ids.at(-1)));
  assert.equal(f.reads.length,0);
  assert.equal(f.forgotten,0);
}));
test('an isolated load can resume the same queue without the daily deadline', () => fixture(async f => {
  await interrupted(f);
  let requests=0, clock=start+86400000;
  f.options={ingestNowMs:()=>clock};
  f.partProof=()=>{requests++;clock+=1000;};
  const run=await f.once({only:'gmail'},{});
  assert.ifError(run.error);
  assert.ok(requests>0 && f.calls.length === 7);
  assert.deepEqual(f.reads,[f.ids.at(-1)]);
  assert.equal(run.state.history_id,'next');
  assert.equal(run.receipt.walk_complete,true);
  assert.equal(run.receipt.provider_check_complete,true);
  assert.equal(f.forgotten,0);
}));
