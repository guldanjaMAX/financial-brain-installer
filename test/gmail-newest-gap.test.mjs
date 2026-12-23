import test from 'node:test';
import assert from 'node:assert/strict';
import { cmdLoad } from '../brain.mjs';
import { openGmailBatchWindow } from '../operations/gmail-batch-window.mjs';
import { createGmailQuota } from '../operations/gmail-quota.mjs';
import { forgetFamilies } from '../worker/src/lib/store-d1.js';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { csv, read } from './helpers/gmail-attachment-fixtures.mjs';

const NOW = Date.parse('2026-12-22T20:30:00Z');
const mail = (from, to) => Array.from({ length: to - from }, (_, i) => 'm-' + String(from + i).padStart(4, '0'));
const keys = ids => ids.map(id => 'gmail:' + id);
// Exactly what the hand command passes to cmdLoad.
const handRun = (now = NOW) => ({ dailyRecent: true, ingestDeadlineAt: now + 30 * 60000, allowPartialRefresh: true,
  deferGmailRemovals: true, gmailReadAttempts: new Set(), gmailQuota: createGmailQuota() });

/** The state an earlier version leaves on a busy mailbox, newest mail first:
 *  0-19 new since; 20-69 its one page of 50 (6 saved, 5 withheld, 39 waiting);
 *  70-109 the gap nobody listed; 110 and older saved long ago. */
function onePageState(f, { again = false } = {}) {
  const state = f.state(), policy = state.gmail_policy_fingerprint;
  const page = mail(20, 70), saved = mail(20, 26), withheld = mail(30, 35);
  const waiting = page.filter(id => !saved.includes(id) && !withheld.includes(id));
  for (const key of keys([...saved, ...mail(110, 260)])) state.done[key] = 'earlier';
  for (const key of keys(withheld)) state.skipped[key] = 'Gmail credential safety check refused this message';
  state.gmail_retry = { 'gmail:held-1': true };
  state.gmail_unreadable = { 'gmail:held-2': true };
  state.gmail_owner_removals = { 'gmail:gone-1': 'blank_or_quality' };
  state.gmail_recovery = { version: 1, policy_fingerprint: policy, anchor_history_id: 'anchor',
    page_token: 'saved-page', pages_completed: 3, complete: false };
  openGmailBatchWindow(state, { ids: ['older-1', 'older-2'], deletedIds: [], mode: 'bootstrap', historyId: 'anchor', hasMore: true,
    recovery: { ...state.gmail_recovery, page_token: 'next-page', pages_completed: 4 } }, policy);
  const recent = {};
  openGmailBatchWindow(Object.assign(recent, { history_id: state.history_id }), { ids: again ? [...mail(0, 20), ...waiting] : page,
    deletedIds: [], historyId: 'anchor', hasMore: true }, policy);
  state.gmail_recent_window = recent.gmail_batch_window;
  state.gmail_recent_window.remaining_ids = again ? [...mail(10, 20), ...waiting] : waiting;
  // A second daily of that version rewrote the window: its earlier saved mail is no longer listed in it.
  if (again) for (const key of keys(mail(0, 10))) state.done[key] = 'earlier';
  f.setState(state);
  return { waiting, saved, withheld };
}
function mailbox(f, inbox, { parts = () => [], body } = {}) {
  const tokens = [];
  f.options = { ...handRun(), ingestNowMs: () => NOW, gmail: {
    GMAIL_ATTACHMENT_POLICY_VERSION: 1,
    listHistory: async () => assert.fail('the newest-mail pass must not read the history feed'),
    listMessagePage: async (_, { query, pageToken, pageSize }) => {
      if (query.includes('has:attachment')) return { ids: [], nextPageToken: null };
      assert.equal(pageSize, 50);
      tokens.push(pageToken);
      const start = Number(pageToken);
      return { ids: inbox.slice(start, start + 50), nextPageToken: start + 50 < inbox.length ? String(start + 50) : null };
    },
    messagePolicy: async (_, id) => { f.policyReads.push(id); return f.policy(id); },
    toEnvelope: async (_, id, options) => { f.reads.push(id); return read(parts(id), { id, body, ...options }); },
  } };
  return tokens;
}

for (const again of [false, true]) test('the gap behind an older one-page window is listed and loaded' +
    (again ? ', also after that version ran once more' : ''), async () => fixture(async f => {
  const { waiting, saved, withheld } = onePageState(f, { again });
  const before = f.state();
  const arrivals = again ? ['n-1', 'n-2', 'n-3'] : [];
  const tokens = mailbox(f, [...arrivals, ...mail(0, 260)]);
  const run = await f.once({ only: 'gmail' }, handRun());
  assert.ifError(run.error);
  const expected = [...arrivals, ...(again ? mail(10, 20) : mail(0, 20)), ...waiting, ...mail(70, 110)];
  const missing = expected.filter(id => !run.state.done['gmail:' + id]);
  assert.equal(missing.length, 0, missing.length + ' newer mails were neither saved nor waiting');
  assert.deepEqual([...f.reads].sort(), [...expected].sort(), 'each missing mail was read once and nothing saved was read again');
  assert.deepEqual(tokens, [null, '50', '100'], 'the listing stopped at the first older saved mail');
  // The independent old-mail walk, its cursor and every other saved record stay as they were.
  for (const field of ['history_id', 'gmail_recovery', 'gmail_batch_window', 'gmail_retry', 'gmail_unreadable', 'gmail_owner_removals']) {
    assert.deepEqual(run.state[field], before[field], field);
  }
  for (const key of keys([...saved, ...mail(110, 260)])) assert.equal(run.state.done[key], 'earlier');
  for (const key of keys(withheld)) assert.equal(run.state.skipped[key], before.skipped[key]);
  assert.equal(run.state.gmail_recent_window, undefined);
  assert.equal(run.state.gmail_recent_page, undefined);
  assert.equal(f.forgotten, 0);
  assert.equal(f.previews, 0, 'no removal preview was opened');
}));

test('waiting mail that was deleted meanwhile does not send the listing through the whole mailbox', async () => fixture(async f => {
  const { waiting } = onePageState(f);
  const gone = new Set([waiting[3], waiting.at(-1)]);
  const older = Array.from({ length: 4000 }, (_, i) => 'o-' + i);
  const state = f.state();
  for (const key of keys(older)) state.done[key] = 'earlier';
  f.setState(state);
  const tokens = mailbox(f, [...mail(0, 260).filter(id => !gone.has(id)), ...older]);
  f.policy = id => gone.has(id)
    ? { allowed: false, skip: { path: id, id, reason: 'gone' }, source_deleted: true, removal_cause: 'explicit_deletion', cursor_blocking: false }
    : { allowed: true };
  const run = await f.once({ only: 'gmail' }, handRun());
  assert.ifError(run.error);
  assert.ok(tokens.length <= 4, tokens.length + ' pages were listed');
  assert.ok(mail(70, 110).every(id => run.state.done['gmail:' + id]));
  assert.equal(run.state.gmail_recent_page, undefined, 'no page mark is left behind');
  assert.equal(run.state.gmail_recent_window, undefined);
}));

test('a busy hand run that stops half way goes on with the same command and loses nothing', async () => fixture(async f => {
  const { waiting } = onePageState(f);
  const before = f.state();
  const inbox = mail(0, 260);
  mailbox(f, inbox);
  let time = NOW;
  f.options.ingestNowMs = () => time;
  const respond = f.respond;
  f.respond = docs => { time += 60000; return respond(docs); };
  const expected = [...mail(0, 20), ...waiting, ...mail(70, 110)];
  let turns = 0, run;
  do {
    f.options.ingestDeadlineAt = time + 30 * 60000;
    run = await f.once({ only: 'gmail' }, handRun(time));
    assert.ifError(run.error);
    for (const id of expected) assert.ok(run.state.done['gmail:' + id] ||
      run.state.gmail_recent_window?.remaining_ids.includes(id), id + ' is neither saved nor waiting');
    assert.equal(run.state.history_id, before.history_id);
    assert.deepEqual(run.state.gmail_batch_window, before.gmail_batch_window);
    inbox.unshift('late-' + turns);
    expected.unshift('late-' + turns);
    turns++;
  } while (turns < 12 && run.state.gmail_recent_window);
  assert.ok(turns > 1, 'the first turn really stopped half way');
  assert.equal(run.state.gmail_recent_window, undefined);
  // A stop may drop up to eight mails that were fetched ahead; they are read again, but never stored twice.
  const sent = f.calls.flat();
  assert.equal(new Set(sent).size, sent.length, 'no mail was stored twice');
}));

test('a very long mail with a file never puts that file on the removal list', async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  await fixture(async f => {
    f.ids = ['long-mail'];
    const body = Array.from({ length: 12000 }, (_, i) => `Synthetic long correspondence entry${i} mentions item${i * 7} and note${i * 13}.`).join('\r\n');
    mailbox(f, ['long-mail'], { parts: () => [csv], body });
    const run = await f.once({ only: 'gmail' }, handRun());
    assert.ifError(run.error);
    const stored = [...f.remoteParts.keys()];
    assert.ok(stored.some(id => /#part1of/.test(id)), 'the body was really split');
    assert.ok(stored.includes('long-mail#mime1.2'), 'the file was stored');
    const families = Object.values(run.state.ingest_pending_families || {}).map(entry => entry.family);
    // Ask the real Worker rule, on a real table with the rows this run stored.
    for (const [id, doc] of f.remoteParts) product.raw(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,text_reliable,meta)
      VALUES (?,'gmail',?,'Synthetic correspondence',?,?,1,?)`, 'gmail:' + id, id, NOW, 'a'.repeat(64), JSON.stringify(doc.metadata));
    const plan = await forgetFamilies(product.env, { families, dryRun: true });
    assert.deepEqual(plan.targets, [], 'nothing this run stored is offered for removal');
  });
});

test('the hand command reaches Gmail alone, with the options of the daily', async () => fixture(async f => {
  const seen = [];
  const refuse = () => assert.fail('another source was started');
  const options = handRun();
  await cmdLoad(f.manifestPath, { flags: { only: 'gmail' }, lifecycleLockHeld: true, probes: { gmail: () => ({ connected: true }) }, log() {},
    commands: { ingestLocal: refuse, ingestRemote: async (_m, _path, flags, given) => {
      seen.push([flags.from, given]);
      return { created: 0, updated: 0, unchanged: 0, complete: true };
    } }, ...options });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 'gmail');
  for (const field of ['dailyRecent', 'ingestDeadlineAt', 'deferGmailRemovals', 'gmailReadAttempts', 'gmailQuota']) {
    assert.equal(seen[0][1][field], options[field], field);
  }
}));
