import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { revalidateIngestProgress } from '../operations/ingest-part-proof.mjs';
import { gmailPolicyFingerprint, gmailQuery, DEFAULT_EXCLUDED_LABEL_IDS } from '../connectors/gmail.mjs';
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
