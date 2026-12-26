import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { revalidateIngestProgress } from '../operations/ingest-part-proof.mjs';
import { gmailPolicyFingerprint, gmailQuery, DEFAULT_EXCLUDED_LABEL_IDS, GMAIL_EXTRACTION_POLICY_VERSION } from '../connectors/gmail.mjs';
import { fixture } from './helpers/gmail-batch-fixture.mjs';

const database = {instance:'1'.repeat(32),nonce:'2'.repeat(32),generation:1}, geometry = {size:1500,overlap:300};
const old = 'a'.repeat(64), current = 'b'.repeat(64);
function mailbox(n, currentEvery = 0) {
  const state = {done:{},gmail_accepted_parts:{}};
  for (let i = 0; i < n; i++) {
    const key = 'gmail:m' + String(i).padStart(6,'0');
    state.done[key] = 'r';
    state.gmail_accepted_parts[key] = {revision:'r',policy_fingerprint:currentEvery && i % currentEvery === 0 ? current : old,
      geometry,database,parts:[{source_id:key.slice(6),chunk_count:1,content_hash:'c'.repeat(64)}]};
  }
  return state;
}
function audit(state, extra = {}) {
  const calls = {saves:0,marked:[],unsaved:0,early:0};
  return [calls, revalidateIngestProgress({state,source:'gmail',proofs:{...state.gmail_accepted_parts},checkpointKey:'check',
    policyFingerprint:current,batchGmail:true,maxEntries:Infinity,
    read:async ({proof}) => { if (calls.unsaved) calls.early++; return {database,geometry,parts:proof.parts}; },
    invalidate:key => { calls.marked.push(key); calls.unsaved++; delete state.done[key]; delete state.gmail_accepted_parts[key]; },
    save:() => { calls.saves++; calls.unsaved = 0; }, ...extra})];
}

test('mail saved under older rules is marked with a handful of saves', async () => {
  const [calls, run] = audit(mailbox(20_000));
  assert.equal(await run, true);
  assert.equal(calls.marked.length, 20_000);
  assert.ok(calls.saves <= 8, 'saves: ' + calls.saves);
  assert.equal(calls.unsaved, 0);
});

test('marking stops when its time is up and keeps what it did', async () => {
  let asked = 0;
  const [calls, run] = audit(mailbox(5_000), {expired:() => ++asked > 100});
  assert.equal(await run, false);
  assert.ok(calls.marked.length > 0 && calls.marked.length < 200, 'marked: ' + calls.marked.length);
  assert.equal(calls.unsaved, 0, 'every mark is on disk');
});

test('marks reach the disk before the next database request', async () => {
  const [calls, run] = audit(mailbox(300, 7));
  assert.equal(await run, true);
  assert.equal(calls.early, 0);
  assert.equal(calls.marked.length, 300 - Math.ceil(300 / 7));
});

const rules = (version, credentialScannerFingerprint) => createHash('sha256').update(JSON.stringify({version:1,
  query:gmailQuery({since:null}),excludedLabelIds:[...DEFAULT_EXCLUDED_LABEL_IDS].sort(),
  extractionPolicyVersion:version,credentialScannerFingerprint})).digest('hex');

test('an update from 0.4.80 keeps every saved mail accepted', () => {
  assert.equal(gmailPolicyFingerprint({credentialScannerFingerprint:'fixture'}), rules(2,'fixture'));
});

test('while the mailbox walk after a rule change runs, mail it has not reached stays saved', async () => {
  await fixture(async f => {
    f.ids = ['new1'];
    f.content = id => 'Quarterly invoice ' + id;
    f.pages = undefined;
    const state = f.state(), scanner = state.credential_scanner_fingerprint;
    state.gmail_policy_fingerprint = rules(1,scanner);
    state.gmail_accepted_parts = {};
    const far = Array.from({length:40}, (_, i) => 'gmail:far' + i);
    for (const key of far) {
      state.done[key] = 'r'; f.stored.add(key);
      state.gmail_accepted_parts[key] = {revision:'r',policy_fingerprint:rules(1,scanner),geometry,database,
        parts:[{source_id:key.slice(6),chunk_count:1,content_hash:'c'.repeat(64)}]};
    }
    f.setState(state);
    const run = await f.once({only:'gmail'}, {deferGmailRemovals:true, allowPartialRefresh:true});
    assert.ifError(run.error);
    const pending = !run.state.gmail_policy_fingerprint || run.state.gmail_policy_fingerprint !== rules(2,scanner);
    assert.ok(pending, 'the walk must still be running for this case');
    assert.deepEqual(far.filter(key => !run.state.done[key]), []);
    assert.deepEqual(Object.keys(run.state.gmail_retry || {}).filter(key => far.includes(key)), []);
  });
});

test('a stale first key cannot waste the only successful proof reply', async () => {
  const state = mailbox(2);
  state.gmail_accepted_parts['gmail:m000001'].policy_fingerprint = current;
  let reads = 0, saves = 0;
  const [calls, run] = audit(state, {
    save: () => { saves++; },
    read: async ({ proof }) => {
      reads++;
      assert.ok(saves > 0);
      assert.ok(!state.done['gmail:m000000']);
      return { database, geometry, parts: proof.parts };
    },
    expired: () => reads > 0,
  });
  assert.equal(await run, true);
  assert.equal(reads, 1);
  assert.deepEqual(calls.marked, ['gmail:m000000']);
  assert.deepEqual(Object.keys(state.check.verified), ['gmail:m000001']);
});

test('interleaved rules share both proof reads and checkpoints', async () => {
  const [calls, run] = audit(mailbox(5000, 2));
  assert.equal(await run, true);
  assert.equal(calls.marked.length, 2500);
  assert.equal(calls.early, 0);
  assert.ok(calls.saves <= 55);
});

test('a superseded recovery cannot donate a complete sweep to an old cursor', () => fixture(async f => {
  const state = f.state();
  state.gmail_recovery = { version: 1, policy_fingerprint: old, anchor_history_id: 'parked',
    pages_completed: 1, page_token: 'old-page', review_stored: true };
  state.gmail_sweep_pending = { blocked: false };
  f.setState(state);
  f.ids = [];
  f.messagePage = () => ({ ids: ['unseen'], nextPageToken: null });
  const run = await f.once();
  assert.ifError(run.error);
  assert.equal(f.profileReads, 1);
  assert.ok(f.stored.has('gmail:unseen'));
  assert.equal(run.receipt.complete_sweep, false);
}));

test('a paused last window is still part of the active rule walk', () => fixture(async f => {
  const { openGmailBatchWindow } = await import('../operations/gmail-batch-window.mjs');
  const state = f.state(), policy = state.gmail_policy_fingerprint;
  state.gmail_policy_fingerprint = old;
  state.gmail_recovery = { version: 1, policy_fingerprint: policy, anchor_history_id: 'anchor',
    pages_completed: 1, page_token: null, stage: 'stored', page_cursor: '', review_stored: true };
  Object.assign(state, mailbox(1));
  f.stored.add('gmail:m000000');
  openGmailBatchWindow(state, { mode: 'bootstrap', ids: ['m000000'], deletedIds: [],
    hasMore: true, historyId: 'anchor', policy_all: true,
    recovery: { ...state.gmail_recovery, complete: true, pages_completed: 2 } }, policy);
  f.setState(state);
  f.inventory = () => { throw Object.assign(new Error('cut'), { reason: 'requestDeadline' }); };
  const run = await f.once();
  assert.ifError(run.error);
  assert.equal(f.inventoryCalls.length, 1);
  assert.deepEqual(run.state.gmail_batch_window.remaining_ids, ['m000000']);
  assert.equal(run.state.done['gmail:m000000'], 'r');
  assert.ok(!run.state.gmail_retry);
  assert.equal(run.receipt.walk_complete, false);
}));

test('a mail saved after an older refusal is read again and kept', () => fixture(async f => {
  const state = f.state(), key = 'gmail:m000000', policy = state.gmail_policy_fingerprint;
  Object.assign(state, mailbox(1));
  state.gmail_refusals = { [key]: { version: 1, reason_code: 'credential_detected', policy_fingerprint: policy } };
  f.setState(state);
  f.ids = [];
  for (let n = 0; n < 3; n++) assert.ifError((await f.once()).error);
  assert.deepEqual(f.reads, ['m000000']);
  assert.ok(f.stored.has(key));
  assert.equal(f.state().gmail_refusals?.[key], undefined);
}));

test('a refused mail with no saved copy still stays refused without a download', () => fixture(async f => {
  const state = f.state(), key = 'gmail:held', policy = state.gmail_policy_fingerprint;
  state.skipped[key] = 'refused';
  state.gmail_refusals = { [key]: { version: 2, reason_code: 'credential_detected', policy_fingerprint: policy } };
  f.setState(state);
  f.ids = ['held'];
  assert.ifError((await f.once()).error);
  assert.deepEqual(f.reads, []);
  assert.ok(!f.stored.has(key));
}));

test('the owner note promises no Gmail re-check while the rules are the published ones', () => {
  // Saved mail is read again only when a rule number moves. With the numbers of 0.4.80 no
  // such check runs, so the note for owners must not announce one.
  assert.equal(GMAIL_EXTRACTION_POLICY_VERSION, 2);
  assert.doesNotMatch(readFileSync(new URL('../OWNER-CHANGES.md', import.meta.url), 'utf8'), /checks Gmail again/i);
});
