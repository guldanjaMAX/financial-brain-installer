// One mail whose files cannot be read or stored must not hold back the files of
// every mail behind it, and must not be tried for ever. Made-up mail only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DriveError } from '../connectors/google-drive.mjs';
import { toEnvelope } from '../connectors/gmail.mjs';
import * as attachments from '../operations/gmail-attachments.mjs';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { csv, read } from './helpers/gmail-attachment-fixtures.mjs';

const NOW = Date.parse('2026-12-22T20:30:00Z');
const HOUR = 3600000;
const names = (name, count) => Array.from({ length: count }, (_, i) => name + '-' + String(i).padStart(3, '0'));
const file = id => id + '#mime1.2';
const serverError = (status = 503) => Object.assign(new DriveError('synthetic', status, 'backendError',
  { providerReason: 'backendError', providerStatus: status }), { operationClass: 'gmail_message_read' });

/** A mailbox with `old` mails with one file each, and new mail in `f.ids`. */
function mailbox(f, old) {
  f.ids = [];
  f.time = NOW;
  f.broken = new Map();
  f.options = { ingestNowMs: () => f.time, gmail: {
    GMAIL_ATTACHMENT_POLICY_VERSION: 1,
    listHistory: async () => ({ ids: f.ids, deletedIds: [], historyId: f.marker, hasMore: false }),
    listMessagePage: async () => ({ ids: old, nextPageToken: null }),
    messagePolicy: async () => ({ allowed: true }),
    toEnvelope: async (_token, id, options, opts) => {
      f.reads.push(id);
      const fails = !options.attachmentBudget.defer && f.broken.get(id);
      if (fails) return fails(opts);
      return read([csv], { id, ...options });
    },
  } };
}
const files = f => f.calls.flat().filter(id => id.includes('#mime'));
const record = (state, id) => state.gmail_attachment_messages['gmail:' + id];
const notTwice = list => assert.equal(new Set(list).size, list.length, 'nothing was stored twice');

for (const [what, fail] of [
  ['keeps answering with a server error', () => { throw serverError(); }],
  ['changes its length', () => { throw new Error('Gmail attachment length changed'); }],
  ['is not classified', () => ({ skip: { reason: 'synthetic' }, retain_existing: true, cursor_blocking: true })],
]) test('an old mail that ' + what + ' holds nothing back and is counted after five tries', async () => fixture(async f => {
  const old = names('old', 6);
  mailbox(f, old);
  f.broken.set('old-001', opts => {
    assert.equal(opts.retryServerErrors, false, 'a later run asks again; this one goes on');
    return fail();
  });
  const good = old.filter(id => id !== 'old-001');
  let run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual(files(f), good.map(file), 'the files behind it were stored in the same run');
  assert.equal(run.state.gmail_attachment_backfill.complete, true);
  assert.equal(record(run.state, 'old-001').pending, true, 'it waits and is not forgotten');
  assert.equal(attachments.gmailAttachmentSummary(run.state).waiting, 1);
  assert.equal(run.state.history_id, 'next', 'the mail itself is settled');
  // Several runs within one hour are one try.
  for (let i = 0; i < 3; i++) { f.time += HOUR / 10; run = await f.once(); assert.ifError(run.error); }
  assert.equal(record(run.state, 'old-001').tries, 1);
  for (let tries = 2; tries < 5; tries++) {
    f.time += HOUR;
    run = await f.once();
    assert.ifError(run.error);
    assert.equal(record(run.state, 'old-001').tries, tries);
  }
  f.time += HOUR;
  run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual([record(run.state, 'old-001').pending, record(run.state, 'old-001').outcomes],
    [false, [{ path: '1', status: 'unreadable' }]], 'the fifth try ends it where the owner can see it');
  const summary = attachments.gmailAttachmentSummary(run.state);
  assert.deepEqual([summary.read, summary.waiting, summary.cannot_read, summary.missing], [5, 0, 1, 1]);
  const reads = f.reads.length;
  f.time += HOUR;
  assert.ifError((await f.once()).error);
  assert.equal(f.reads.length, reads, 'it costs no further request');
  notTwice(files(f));
}));

test('a file that works again before the fifth try is stored once and leaves no trace', async () => fixture(async f => {
  mailbox(f, names('old', 3));
  f.broken.set('old-000', () => { throw serverError(500); });
  for (let i = 0; i < 4; i++) { assert.ifError((await f.once()).error); f.time += HOUR; }
  assert.equal(record(f.state(), 'old-000').tries, 4);
  f.broken.clear();
  const run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual([...files(f)].sort(), names('old', 3).map(file));
  assert.equal(record(run.state, 'old-000').pending, false);
  assert.equal('tries' in record(run.state, 'old-000') || 'tried_ms' in record(run.state, 'old-000'), false);
}));

test('a run that ends in the middle of a request still counts what failed before', async () => fixture(async f => {
  mailbox(f, names('old', 6));
  f.broken.set('old-001', () => { throw serverError(); });
  f.broken.set('old-004', () => { throw Object.assign(new Error('synthetic end of time'), { reason: 'requestDeadline' }); });
  for (let tries = 1; tries <= 3; tries++) {
    const run = await f.once();
    assert.ifError(run.error);
    assert.equal(record(run.state, 'old-001').tries, tries);
    assert.ok(run.state.gmail_attachment_backfill.remaining_ids.includes('old-004'), 'the mail in hand is not blamed');
    f.time += HOUR;
  }
}));

test('when everything fails, the run stops early and no mail is blamed', async () => fixture(async f => {
  const old = names('old', 20);
  mailbox(f, old);
  for (const id of old) f.broken.set(id, () => { throw serverError(); });
  for (let i = 1; i <= 3; i++) {
    const before = f.reads.length;
    const run = await f.once();
    assert.ifError(run.error);
    assert.ok(f.reads.length - before <= i * 5, 'five failures in a row are no single bad mail');
    f.time += HOUR;
  }
  assert.ok(Object.values(f.state().gmail_attachment_messages).every(x => x.pending && !x.tries), 'nothing was charged');
  f.broken.clear();
  for (let i = 0; i < 2; i++) assert.ifError((await f.once()).error);
  assert.deepEqual([...files(f)].sort(), old.map(file), 'every file came in once the mailbox answered');
  notTwice(files(f));
}));

for (const [what, answer] of [
  ['answers with a server error', () => new Response('{"error":"synthetic"}', { status: 501 })],
  ['is too busy to store', docs => new Response(JSON.stringify({ results: docs.map(doc =>
    ({ source_id: doc.source_id, status: 'failed', error: 'D1_ERROR: D1 DB is overloaded.' })) }))],
  ['turns files down', () => new Response('{"error":"synthetic"}', { status: 413 })],
  ['does not answer', () => { throw new Error('synthetic interruption'); }],
]) test('a Brain that ' + what + ' blames no mail, and one file that does this alone steps aside', async () => fixture(async f => {
  const old = names('old', 12);
  mailbox(f, old);
  const store = f.respond;
  f.respond = answer;
  let run = await f.once();
  assert.ifError(run.error);
  const parked = Object.values(run.state.gmail_attachment_messages);
  assert.equal(parked.length, 5, 'the pass stops early');
  assert.ok(parked.every(mail => mail.pending && !mail.tries), 'and no mail is blamed');
  assert.deepEqual(run.state.gmail_attachment_backfill.remaining_ids, old.slice(5), 'the place in the list is kept');
  assert.deepEqual(f.remoteParts.size, 0);
  const refused = [];
  f.respond = docs => {
    if (!docs.some(doc => doc.source_id === file('old-008'))) return store(docs);
    refused.push(1);
    return answer(docs);
  };
  f.time += HOUR;
  run = await f.once();
  assert.ifError(run.error);
  assert.ok(refused.length, 'the refusal was reached');
  for (const id of old) assert.equal(f.remoteParts.has(file(id)), id !== 'old-008', id);
  assert.deepEqual([record(run.state, 'old-008').pending, record(run.state, 'old-008').tries], [true, 1]);
}));

test('the file of a new mail that never works is counted too, and a changed mail starts again', async () => fixture(async f => {
  mailbox(f, []);
  f.ids = ['new-bad', 'new-good'];
  f.broken.set('new-bad', () => { throw serverError(); });
  let run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual(files(f), [file('new-good')]);
  assert.equal(run.state.history_id, 'next');
  f.ids = [];
  for (let tries = 2; tries <= 5; tries++) { f.time += HOUR; run = await f.once(); assert.ifError(run.error); }
  assert.deepEqual(record(run.state, 'new-bad').outcomes, [{ path: '1.2', status: 'unreadable' }]);
  assert.equal(record(run.state, 'new-bad').pending, false);
  // The mail is saved again with another version: its file waits again.
  const state = structuredClone(run.state);
  attachments.deferGmailChildren(state, 'gmail:new-bad', { version: 'changed',
    envelope: { source_id: 'new-bad', occurred_at: new Date(NOW).toISOString() },
    attachments: [{ mime_part_path: '1.2', status: 'waiting' }] });
  assert.equal(record(state, 'new-bad').pending, true);
  assert.equal(record(state, 'new-bad').tries, undefined);
}));

test('the last try gives up one broken file and stores the others of the same mail', async () => {
  const text = csv.bytes.toString('base64url'), asked = [];
  const part = (name, attachmentId, size = csv.bytes.length) => ({ filename: name, mimeType: 'text/csv', body: { size, attachmentId } });
  const fetchImpl = async url => {
    const name = new URL(url).pathname.split('/').at(-1);
    asked.push(name);
    if (['first', 'last'].includes(name)) return Response.json({ data: text, size: csv.bytes.length });
    if (name === 'moved') return Response.json({ data: text, size: csv.bytes.length });
    if (name === 'down') return Response.json({ error: { code: 503 } }, { status: 503 });
    return Response.json({ id: 'mail', historyId: '7', labelIds: ['INBOX'], internalDate: String(NOW),
      payload: { mimeType: 'multipart/mixed', headers: [{ name: 'Subject', value: 'Synthetic orchard' }], parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from('Synthetic mail about an orchard harvest.').toString('base64url') } },
        part('a.csv', 'first'), part('b.csv', 'moved', 9), part('c.csv', 'down'), part('d.csv', 'last')] } });
  };
  const get = budget => toEnvelope(async () => 'synthetic', 'mail', { sourceName: 'gmail', attachmentBudget: budget },
    { fetchImpl, retryServerErrors: false });
  await assert.rejects(get({ expired: () => false }), /length changed/, 'earlier tries keep the whole mail for later');
  const result = await get({ expired: () => false, giveUp: () => true });
  assert.deepEqual(result.attachments.map(x => x.status), ['extracted', 'unreadable', 'unreadable', 'extracted']);
  assert.equal(result.attachmentsPending, undefined);
  await assert.rejects(get({ expired: () => false, giveUp: () => false }), /length changed/, 'a stop is never a broken file');
  assert.ok(asked.includes('down'));
});

test('files stored before a mail is given up keep their proof', () => {
  const key = 'gmail:mail';
  const proof = { geometry: { size: 1500, overlap: 300 }, parts: [{ source_id: 'mail#mime1.2', content_hash: 'b'.repeat(64), chunk_count: 1 }] };
  const state = {
    gmail_attachment_messages: { [key]: { version: 1, revision: 'r', pending: true, tries: 4, tried_ms: NOW - HOUR, received_ms: NOW,
      outcomes: [{ path: '1.2', status: 'extracted' }, { path: '1.3', status: 'waiting' }, { path: '1.4', status: 'unsupported' }] } },
    gmail_attachment_prefix: { [key]: { policy: 'a'.repeat(64), revision: 'r', proof, outcomes: [{ path: '1.2', status: 'extracted' }] } },
  };
  const failures = attachments.gmailFileFailures();
  failures.failed(key);
  assert.equal(failures.charge(state, NOW), true);
  assert.deepEqual(state.gmail_attachment_messages[key].outcomes.map(x => x.status), ['extracted', 'unreadable', 'unsupported']);
  assert.equal(state.gmail_attachment_messages[key].pending, false);
  assert.deepEqual(state.gmail_attachment_accepted_parts[key], { ...proof, revision: 'r', policy_fingerprint: 'a'.repeat(64) });
  assert.deepEqual(state.gmail_attachment_prefix, {});
});
