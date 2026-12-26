// A large mailbox has thousands of older mails with files. Reading several
// together, and writing the saved place less often, must give exactly the same
// result as reading them one by one. Made-up mail only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gmailAttachmentBudget, gmailAttachmentOwnerLine, gmailAttachmentSummary, gmailFileFailures, deferGmailChildren,
  runGmailAttachmentBackfill, runWaitingGmailAttachments } from '../operations/gmail-attachments.mjs';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { csv, read } from './helpers/gmail-attachment-fixtures.mjs';

const NOW = Date.parse('2026-12-22T20:30:00Z');
const names = count => Array.from({ length: count }, (_, i) => 'm' + String(i).padStart(3, '0'));
const file = id => id + '#mime1.2';
const zip = { ...csv, name: 'archive.zip', mime: 'application/zip' };

/** A mailbox and a Brain in memory. `special[id]` replaces the answer for one mail. */
function world({ ids, together, special = {}, removed = [], refused = [], saveMs = 0, readMs = 0 }) {
  const w = { clock: NOW, stored: new Map(), reads: [], writes: [], requests: 0, ownerChecks: 0, saves: 0, open: 0, most: 0, disk: {} };
  const failures = gmailFileFailures();
  const ownersRemoved = async list => { w.ownerChecks++; return new Set(list.filter(id => removed.includes(id))); };
  w.options = { state: {}, sourceName: 'gmail', policyFingerprint: 'a'.repeat(64), query: '-in:trash', since: '2026-01-01',
    now: () => w.clock, failures, deadlineAt: NOW + 100 * 3600000, budget: { expired: () => w.stop === true }, yielded: () => w.stop === true,
    justInvalidated: new Set(), assertOwned() {},
    list: async ({ pageToken }) => {
      const from = Number(pageToken || 0);
      return { ids: ids.slice(from, from + 25), nextPageToken: from + 25 < ids.length ? String(from + 25) : null };
    },
    read: async (id, attachmentBudget, attachmentPrefix) => {
      w.reads.push(id);
      w.most = Math.max(w.most, ++w.open);
      await new Promise(done => setImmediate(done));
      w.open--;
      w.clock += readMs;
      w.onRead?.(id);
      return special[id] ? special[id]({ attachmentBudget, attachmentPrefix }) : read([csv], { id, attachmentBudget, attachmentPrefix });
    },
    isOwnerRemoved: async id => (await ownersRemoved([id])).has(id),
    ...(together ? { ownersRemoved } : {}),
    save: () => { w.clock += saveMs; w.saves++; w.disk = structuredClone(w.options.state); },
    deliver: async envelopes => {
      w.requests++;
      const bad = envelopes.find(envelope => refused.some(id => envelope.source_id.startsWith(id + '#')));
      if (bad) throw new Error('Gmail attachment delivery remains incomplete');
      for (const envelope of envelopes) { w.writes.push(envelope.source_id); w.stored.set(envelope.source_id, envelope); }
    },
    readCurrentParts: async ({ envelopes, proof }) => {
      if (w.clock >= w.options.deadlineAt) throw Object.assign(new Error('synthetic deadline'), { reason: 'requestDeadline' });
      w.requests++;
      return { database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 }, geometry: { size: 1500, overlap: 300 },
        parts: (envelopes || proof.parts).filter(part => w.stored.has(part.source_id))
          .map(part => ({ source_id: part.source_id, content_hash: 'b'.repeat(64), chunk_count: 1 })) };
    },
  };
  w.older = () => runGmailAttachmentBackfill(w.options);
  w.waiting = () => runWaitingGmailAttachments(w.options);
  /** The computer stops: only what was saved is still known. */
  w.restart = () => { w.options.state = structuredClone(w.disk); w.stop = false; };
  return w;
}

const special = {
  m007: () => ({ allowed: false, skip: { reason: 'deleted' }, source_deleted: true }),
  m010: options => read([zip], { id: 'm010', ...options }),
  m013: options => read([csv, zip, { ...csv, name: 'second.csv' }], { id: 'm013', ...options }),
  m016: () => { throw new Error('Gmail attachment length changed'); },
  m022: async options => {
    const result = await read([csv], { id: 'm022', ...options });
    result.envelope.occurred_at = '2025-06-01T00:00:00.000Z';
    return result;
  },
  m025: () => ({ skip: { reason: 'synthetic' }, unreadable_content: true }),
};
const mixed = { ids: names(60), special, removed: ['m004'], refused: ['m019'] };
// The list of unread files notes the computer's own clock, which is not compared.
const timeless = state => JSON.parse(JSON.stringify(state, (key, value) => ['first_seen_at', 'last_attempt_at'].includes(key) ? 0 : value));

for (const pass of ['older', 'waiting']) test(`${pass} files read together end exactly as one by one, with fewer requests`, async () => {
  const [one, together] = [false, true].map(flag => world({ ...mixed, together: flag }));
  for (const w of [one, together]) {
    if (pass === 'waiting') for (const [i, id] of mixed.ids.entries()) deferGmailChildren(w.options.state, 'gmail:' + id, { version: 'fixture-revision',
      envelope: { source_id: id, occurred_at: new Date(NOW - i * 1000).toISOString() }, attachments: [{ mime_part_path: '1.2', status: 'waiting' }] });
    await w[pass]();
    assert.equal(new Set(w.writes).size, w.writes.length, 'no file was stored twice');
    assert.deepEqual(w.disk, w.options.state, 'everything is saved at the end');
  }
  assert.deepEqual(timeless(together.options.state), timeless(one.options.state));
  assert.deepEqual([...together.stored.keys()].sort(), [...one.stored.keys()].sort());
  for (const id of ['m004', 'm007', 'm016', 'm019']) assert.equal(together.stored.has(file(id)), false, id);
  assert.equal(together.stored.has(file('m022')), pass === 'waiting', 'the date bound belongs to the older list only');
  assert.ok(together.stored.has('m013#mime1.2') && together.stored.has('m013#mime1.4'));
  assert.equal(together.reads.includes('m004'), false, 'mail the owner removed is never read');
  assert.equal(together.options.state.gmail_attachment_messages['gmail:m019'].pending, true, 'the refused file is still owed');
  assert.ok(together.requests < one.requests * 0.7, `${together.requests} instead of ${one.requests} Brain requests`);
  assert.ok(together.ownerChecks < one.ownerChecks / 2, `${together.ownerChecks} instead of ${one.ownerChecks} owner checks`);
});

test('a group asks for one mail first, then for at most four at once', async () => {
  const w = world({ ids: names(40), together: true });
  await w.older();
  assert.equal(w.most, 4);
  assert.deepEqual(w.reads, names(40), 'in the order of the list, each once');
  assert.deepEqual([...w.stored.keys()], names(40).map(file));
  const down = world({ ids: names(40), together: true, special: { m000: () => { throw Object.assign(new Error('synthetic'), { reason: 'gmailQuotaWaitExhausted' }); } } });
  await assert.rejects(down.older(), { reason: 'gmailQuotaWaitExhausted' });
  assert.deepEqual(down.reads, ['m000'], 'a mailbox that wants a pause is asked once');
});

test('a run that must stop inside a group loses nothing and stores nothing twice', async () => {
  for (const at of ['m002', 'm009', 'm011']) {
    const w = world({ ids: names(20), together: true });
    w.onRead = id => { if (id === at) w.stop = true; };
    await w.older();
    const left = w.disk.gmail_attachment_backfill.remaining_ids;
    assert.ok(left.length > 0 && left.length < 21, 'it did stop');
    for (const id of names(20)) assert.equal(w.stored.has(file(id)), !left.includes(id), id);
    w.onRead = null;
    w.restart();
    assert.equal((await w.older()).complete, true);
    assert.deepEqual([...w.writes].sort(), names(20).map(file));
  }
});

/** Six mails with one file each, but the third one holds `count` files, and
 *  each of those takes five seconds to read. */
function longMail(pass, count, together) {
  const many = Array.from({ length: count }, (_, i) => ({ ...csv, name: 'report-' + i + '.csv' }));
  const w = world({ ids: names(6), together, special: { m002: ({ attachmentBudget, attachmentPrefix }) => read(many, { id: 'm002',
    attachmentPrefix, attachmentBudget: { ...attachmentBudget, expired: () => attachmentBudget.expired() || (w.files++, w.clock += 5000, false) } }) } });
  w.files = 0;
  if (pass === 'waiting') for (const [i, id] of names(6).entries()) deferGmailChildren(w.options.state, 'gmail:' + id, { version: 'fixture-revision',
    envelope: { source_id: id, occurred_at: new Date(NOW - i * 1000).toISOString() },
    attachments: (id === 'm002' ? many : [csv]).map((_, part) => ({ mime_part_path: '1.' + (part + 2), status: 'waiting' })) });
  return w;
}

for (const pass of ['older', 'waiting']) test(`${pass} files: a group whose time ends inside a mail keeps what it read of it`, async () => {
  // Fifteen files are too much for the 45 seconds of a group.
  const [one, together] = [false, true].map(flag => longMail(pass, 15, flag));
  for (const w of [one, together]) {
    await w[pass]();
    assert.equal(w.files, 15, 'each file of the long mail was read once');
    assert.equal(w.writes.length, 20);
    assert.equal(new Set(w.writes).size, 20, 'no file was stored twice');
  }
  for (const part of ['gmail_attachment_messages', 'gmail_attachment_accepted_parts']) {
    assert.deepEqual(timeless(together.options.state[part]), timeless(one.options.state[part]));
  }
});

for (const pass of ['older', 'waiting']) test(`${pass} files: a mail with more files than one run can read gets on in every run`, async () => {
  const w = longMail(pass, 40, true);
  let runs = 0;
  do {
    w.options.deadlineAt = w.clock + 70000;
    w.options.budget = gmailAttachmentBudget(w.options.now, w.options.deadlineAt);
    await w[pass]();
    w.restart();
    runs++;
  } while (w.writes.length < 45 && runs < 9);
  assert.ok(runs <= 5, runs + ' runs for 200 seconds of reading');
  assert.equal(w.files, 40, 'each file was read once');
  assert.equal(new Set(w.writes).size, 45, 'and stored once');
});

test('a large saved state is written rarely, a small one after every step', async () => {
  const small = world({ ids: names(60), together: false, readMs: 1000 });
  await small.older();
  assert.ok(small.saves > 60);
  const large = world({ ids: names(60), together: false, readMs: 1000, saveMs: 2000 });
  await large.older();
  const seconds = (large.clock - NOW) / 1000;
  assert.ok(large.saves * 2 <= seconds * 0.2, `${large.saves} saves of 2 s in ${seconds} s`);
  assert.deepEqual(large.disk, large.options.state, 'the last save holds everything');
  assert.equal(large.disk.gmail_attachment_backfill.complete, true);
  assert.deepEqual(large.disk.gmail_attachment_messages, small.disk.gmail_attachment_messages);
});

test('a computer that stops between two saves reads again and stores nothing twice', async () => {
  for (const together of [false, true]) {
    const w = world({ ids: names(60), together, readMs: 1000, saveMs: 2000 });
    const crash = Object.assign(new Error('synthetic power cut'), { transport: 'connection', retryable: true });
    const save = w.options.save;
    let dead = false;
    // Nothing after this moment reaches the disk, not even the closing save.
    w.options.save = () => { if (!dead) save(); };
    w.onRead = id => { if (id === 'm040') { dead = true; throw crash; } };
    await assert.rejects(w.older(), crash);
    const known = Object.keys(w.disk.gmail_attachment_messages || {}).length;
    assert.ok(known < w.stored.size, 'some stored files were not in the last save');
    dead = false;
    w.onRead = null;
    w.restart();
    assert.equal((await w.older()).complete, true);
    assert.deepEqual([...w.writes].sort(), names(60).map(file), 'the exact readback found them');
  }
});

test('a real run reads twenty older mails in a few requests and keeps every check', async () => fixture(async f => {
  const old = names(20);
  const checked = [];
  f.ids = ['today'];
  f.options = { ingestNowMs: () => NOW, listOwnerRemovedFamilies: async ({ uids }) => {
    checked.push(uids);
    return new Set(uids.filter(uid => uid === 'gmail:m005'));
  }, gmail: {
    GMAIL_ATTACHMENT_POLICY_VERSION: 1,
    listHistory: async () => ({ ids: f.ids, deletedIds: [], historyId: f.marker, hasMore: false }),
    listMessagePage: async () => ({ ids: old, nextPageToken: null }),
    messagePolicy: async () => ({ allowed: true }),
    toEnvelope: async (_token, id, options) => { f.reads.push(id); return read([csv], { id, ...options }); },
  } };
  const run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual(f.calls[0], ['today'], 'new mail first');
  assert.deepEqual(f.calls[1], [file('today')], 'then its files');
  const older = f.calls.slice(2);
  assert.deepEqual(older.flat(), old.filter(id => id !== 'm005').map(file));
  assert.ok(older.length <= 4, `${older.length} requests stored 19 files`);
  assert.ok(checked.length <= 6, `${checked.length} owner checks`);
  assert.deepEqual(new Set(checked.flat().map(uid => uid.slice(6))), new Set(['today', ...old]), 'each mail was checked against what the owner removed');
  assert.equal(f.reads.includes('m005'), false);
  assert.equal(run.state.gmail_attachment_backfill.complete, true);
  assert.equal(Object.keys(run.state.gmail_attachment_accepted_parts).length, 20);
  assert.equal(run.receipt.docs_failed, 0);
}));

test('the owner reads plain words: what is read, what waits and why some files are not read', () => {
  const state = { gmail_attachment_messages: { 'gmail:a': { version: 1, revision: 'r', pending: false, outcomes: [
    { path: '1.2', status: 'extracted' }, { path: '1.3', status: 'inline_excluded' }, { path: '1.4', status: 'unsupported' },
    { path: '1.5', status: 'file_limit' }, { path: '1.6', status: 'message_limit' }, { path: '1.7', status: 'encrypted' },
    { path: '1.8', status: 'scan_only' }, { path: '1.9', status: 'type_mismatch' }, { path: '1.10', status: 'credential_withheld' }] },
  'gmail:b': { version: 1, revision: 'r', pending: true, outcomes: [{ path: '1.2', status: 'waiting' }] } } };
  assert.equal(gmailAttachmentOwnerLine(gmailAttachmentSummary(state), true),
    'Gmail attachments: 1 read, 1 waiting. Older ones are still loading. Not read: 8 (1 with nothing to read, like a logo or a mail report; ' +
    '1 of a type your Brain does not read; 2 too big; 1 locked with a password; 1 scanned without readable text; ' +
    '1 could not be opened; 1 held back for safety).');
  assert.equal(gmailAttachmentOwnerLine({ read: 12345, waiting: 0, cannot_read: 0, reasons: {} }), 'Gmail attachments: 12,345 read, 0 waiting.');
});
