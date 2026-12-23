import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gmailPolicyFingerprint, gmailQuery, DEFAULT_EXCLUDED_LABEL_IDS } from '../connectors/gmail.mjs';
import { recordGmailRefusal, hasGmailRefusal } from '../operations/gmail-refusal.mjs';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { read } from './helpers/gmail-attachment-fixtures.mjs';

const texts = {
  meeting: 'The budget is approved. Join Zoom Meeting\nMeeting ID: 123 456\nPasscode: 482913',
  door: 'Hotel arrival instructions. Your front door access code is 4412.',
  wifi: 'Rental check-in instructions. Wi-Fi password: Beach2026',
  newmail: 'Invoice for the meeting. Conference bridge\nAccess code: 482913',
  bank: 'Join Zoom meeting\nYour bank account one-time passcode is 482913',
};

test('an upgrade rereads previously refused mail and resolves only accepted removal decisions', async t => {
  t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-12-23T12:00:00Z')});
  await fixture(async f => {
    f.ids = Object.keys(texts);
    f.content = id => texts[id];
    const state = f.state();
    const credentialScannerFingerprint = state.credential_scanner_fingerprint;
    const policy = mailAuthenticationPolicy => createHash('sha256').update(JSON.stringify({
      version:2, query:gmailQuery({since:null}), excludedLabelIds:[...DEFAULT_EXCLUDED_LABEL_IDS].sort(),
      extractionPolicyVersion:3, mailAuthenticationPolicy, credentialScannerFingerprint,
    })).digest('hex');
    state.gmail_policy_fingerprint = policy(1);
    state.gmail_owner_removals = {};
    for (const id of f.ids) {
      const key = 'gmail:' + id;
      recordGmailRefusal(state, key, policy(1));
      if (id === 'newmail') continue;
      f.stored.add(key);
      state.done[key] = 'revision';
      state.gmail_owner_removals[key] = 'blank_or_quality';
    }
    f.setState(state);
    assert.equal(Object.keys(f.state().gmail_owner_removals).length,4);
    const run = await f.once({only:'gmail'}, {deferGmailRemovals:true, allowPartialRefresh:true});
    assert.ifError(run.error);
    assert.ok(f.listPages || f.fullLists, 'the new policy starts a mailbox walk');
    assert.deepEqual([...new Set(f.reads)].sort(),Object.keys(texts).sort());
    assert.equal(gmailPolicyFingerprint({credentialScannerFingerprint}), policy(2));
    assert.deepEqual([...f.remoteParts.keys()].sort(),['door','meeting','newmail','wifi']);
    assert.deepEqual(run.state.gmail_owner_removals,{'gmail:bank':'blank_or_quality'});
    assert.ok(hasGmailRefusal(run.state,'gmail:bank',policy(2)));
    assert.equal(run.receipt.docs_refused,1);
    assert.equal(f.forgotten,0);
  });
});

test('attachment screening keeps a meeting notice and withholds the attached sign-in notice', async () => {
  const result = await read(['meeting','bank'].map(id => ({name:id+'.txt',mime:'text/plain',bytes:Buffer.from(texts[id])})));
  assert.equal(result.attachments.length,2);
  assert.equal(result.attachments[0].status,'extracted');
  assert.match(result.attachments[0].envelope.content,/budget is approved/);
  assert.equal(result.attachments[1].status,'credential_withheld');
  assert.ok(!result.attachments[1].envelope.content.includes('482913'));
});
