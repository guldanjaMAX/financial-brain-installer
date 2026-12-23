// Google may refuse a page mark that an earlier run saved. Each Gmail list then
// starts over, passes what is settled and goes on. Made-up mail only, offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DriveError } from '../connectors/google-drive.mjs';
import * as gmailConnector from '../connectors/gmail.mjs';
import { runGmailAttachmentBackfill } from '../operations/gmail-attachments.mjs';
import { listRecentGmailWindow, openGmailBatchWindow } from '../operations/gmail-batch-window.mjs';
import { fixture } from './helpers/gmail-batch-fixture.mjs';
import { csv, read } from './helpers/gmail-attachment-fixtures.mjs';

const NOW = Date.parse('2026-12-22T20:30:00Z');
const MINUTE = 60000;
const mail = (name, count) => Array.from({ length: count }, (_, i) => name + '-' + String(i).padStart(4, '0'));
const refusal = (status, reason = status === 404 ? 'notFound' : 'invalidArgument') =>
  new DriveError('synthetic refusal', status, reason, { providerReason: reason, providerStatus: status });
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

/** Newest mail first. A mark names the last mail of its page, so arrivals never
 *  shift the pages behind it. Changing `era` makes every older mark refused. */
function mailbox(all, { size = null, status = 400 } = {}) {
  const box = { all, gone: new Set(), era: 'old', status, asked: [], refuseEvery: false, down: null, page(token, limit) {
    box.asked.push(token);
    if (box.down) throw box.down;
    let from = 0;
    if (token) {
      const [era, last] = token.split('|');
      if (box.refuseEvery || era !== box.era) throw refusal(box.status);
      from = box.all.indexOf(last) + 1;
    }
    const listed = box.all.slice(from).filter(id => !box.gone.has(id));
    const ids = listed.slice(0, size ?? limit);
    return { ids, nextPageToken: listed.length > ids.length ? box.era + '|' + ids.at(-1) : null };
  } };
  return box;
}

const once = (ids, message) => {
  const seen = new Set(), twice = ids.filter(id => seen.has(id) || !seen.add(id));
  assert.deepEqual(twice, [], message);
};

// ---------------------------------------------------------------- newest mail

/** 5 mails arrived since; 100 were listed by the last run, which stored all but
 *  the last 5; 80 stand behind its page mark; the rest was stored long ago. */
function interruptedNewest(f, { count = true } = {}) {
  const arrived = mail('new', 5), listed = mail('listed', 100), behind = mail('behind', 80), older = mail('older', 300);
  const waiting = listed.slice(95);
  const state = f.state(), policy = state.gmail_policy_fingerprint;
  for (const id of [...listed.slice(0, 95), ...older]) state.done['gmail:' + id] = 'earlier';
  const recent = { history_id: state.history_id };
  openGmailBatchWindow(recent, { ids: listed.slice(50), deletedIds: [], historyId: 'prior', hasMore: true }, policy);
  state.gmail_recent_window = { ...recent.gmail_batch_window, remaining_ids: waiting, ...(count ? { paged: true } : {}) };
  state.gmail_recent_page = { policy, anchor: 'prior', token: 'old|listed-0099', ...(count ? { listed: 100 } : {}) };
  f.setState(state);
  const box = mailbox([...arrived, ...listed, ...behind, ...older]);
  box.era = 'fresh';
  f.messagePage = (_, { pageToken, pageSize = 500 }) => box.page(pageToken, pageSize);
  f.history = () => assert.fail('the newest-mail list never reads the history feed');
  f.options = { dailyRecent: true, ingestDeadlineAt: NOW + 30 * MINUTE, ingestNowMs: () => NOW };
  return { box, arrived, listed, behind, older, waiting, expected: [...arrived, ...waiting, ...behind] };
}

for (const status of [400, 404]) for (const count of [true, false]) {
  test(`newest mail: a mark refused with ${status}${count ? '' : ', saved by an earlier version,'} starts the list over and loads the mail behind it once`,
    async () => fixture(async f => {
      const { box, arrived, older, expected } = interruptedNewest(f, { count });
      box.status = status;
      const run = await f.once();
      assert.ifError(run.error);
      assert.deepEqual([...f.reads].sort(), [...expected].sort(), 'every missing mail was read once, and nothing stored was read again');
      assert.deepEqual(f.reads.slice(0, 5), arrived, 'the newest mail came first');
      once(f.calls.flat(), 'no mail was stored twice');
      for (const id of expected) assert.ok(run.state.done['gmail:' + id], id + ' is stored');
      for (const id of older) assert.equal(run.state.done['gmail:' + id], 'earlier');
      assert.equal(run.state.gmail_recent_page, undefined, 'no mark is left');
      assert.equal(run.state.gmail_recent_window, undefined);
      assert.equal(run.state.history_id, 'prior', 'the history position did not move');
      assert.deepEqual(box.asked.slice(0, 2), [null, 'old|listed-0099']);
      assert.equal(box.asked.filter(mark => mark === null).length, 1);
      assert.ok(box.asked.length <= 41, box.asked.length + ' lists were asked');
      assert.equal(f.forgotten, 0);
    }));
}

test('newest mail: the mark stays when the start of the list is refused as well', async () => fixture(async f => {
  const { box } = interruptedNewest(f);
  const before = f.state();
  box.down = refusal(400, 'failedPrecondition');
  const run = await f.once();
  assert.ok(run.error, 'a mailbox that answers nothing is still a failure');
  assert.deepEqual(run.state.gmail_recent_page, before.gmail_recent_page);
  assert.deepEqual(run.state.gmail_recent_window, before.gmail_recent_window);
  assert.deepEqual(f.calls, []);
  // A denied head read must leave the saved mark alone.
  box.down = refusal(403, 'insufficientPermissions');
  box.asked.length = 0;
  assert.ok((await f.once()).error);
  assert.deepEqual(box.asked, [null], 'a failed head read stops before the parked mark');
  assert.deepEqual(f.state().gmail_recent_page, before.gmail_recent_page);
  box.asked.length = 0;
  const page = box.page.bind(box);
  box.page = (token, limit) => {
    if (token === null) box.down = null;
    else box.down = refusal(403, 'insufficientPermissions');
    return page(token, limit);
  };
  assert.ok((await f.once()).error);
  assert.deepEqual(box.asked, [null, 'old|listed-0099'], 'a denied mark must not start over');
  assert.deepEqual(f.state().gmail_recent_page, before.gmail_recent_page);
}));

test('newest mail: a mark refused in the run that received it keeps what was listed and ends nothing', async () => fixture(async f => {
  const { box, expected } = interruptedNewest(f);
  box.refuseEvery = true;
  const first = await f.once();
  assert.ifError(first.error);
  assert.ok(f.reads.includes('new-0000') && f.reads.includes('listed-0095'), 'the first page and the waiting mail were loaded');
  assert.equal(first.state.history_id, 'prior');
  // The gap is not forgotten: the next run lists on, although all newer mail is stored by now.
  box.refuseEvery = false;
  box.era = 'later';
  let run = first;
  for (let turn = 0; turn < 4 && run.state.gmail_recent_page; turn++) {
    run = await f.once();
    assert.ifError(run.error);
  }
  assert.deepEqual([...f.reads].sort(), [...expected].sort());
  once(f.calls.flat(), 'no mail was stored twice');
  assert.equal(run.state.gmail_recent_page, undefined);
}));

test('newest mail: the half-hour check starts a refused list over as well', async () => fixture(async f => {
  const { expected } = interruptedNewest(f);
  f.options = { ...f.options, recentOnly: true, ingestDeadlineAt: NOW + 5 * MINUTE };
  const run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual([...f.reads].sort(), [...expected].sort());
  assert.equal(run.state.gmail_recent_page, undefined);
}));

test('newest mail: short runs, deleted mail and marks that never last lose and double nothing', async () => fixture(async f => {
  // The first runs have room for a few lists and mails only, later ones for a
  // little more, and every saved mark is refused by the next run. Mail keeps
  // arriving, and some listed mail goes.
  const older = mail('older', 400), backlog = mail('backlog', 330);
  const state = f.state();
  for (const id of older) state.done['gmail:' + id] = 'earlier';
  f.setState(state);
  const box = mailbox([...backlog, ...older]);
  let time = NOW, turn = 0;
  f.messagePage = (_, { pageToken, pageSize = 500 }) => { time += 40000; return box.page(pageToken, pageSize); };
  f.history = () => ({ ids: [], deletedIds: [], historyId: 'prior', hasMore: false });
  const respond = f.respond;
  f.respond = docs => { time += 1000; return respond(docs); };
  const arrivals = [];
  let run;
  do {
    f.options = { dailyRecent: true, ingestDeadlineAt: time + (6 + turn) * MINUTE, ingestNowMs: () => time };
    run = await f.once();
    assert.ifError(run.error);
    turn++;
    box.era = 'era-' + turn;
    if (turn < 8) { arrivals.push('late-' + turn); box.all.unshift('late-' + turn); }
    if (turn === 2) for (const id of ['backlog-0003', 'backlog-0049', 'backlog-0099', 'older-0000']) box.gone.add(id);
    time += 60 * MINUTE;
  } while (turn < 40 && (turn < 9 || run.state.gmail_recent_page || run.state.gmail_recent_window));
  assert.ok(turn < 40, 'the list reached its end');
  assert.ok(box.asked.filter(token => token && token.startsWith('old|')).length > 0, 'marks really were refused');
  const wanted = [...arrivals, ...backlog].filter(id => !box.gone.has(id));
  const missing = wanted.filter(id => !f.stored.has('gmail:' + id));
  assert.deepEqual(missing, [], 'nothing was lost');
  once(f.calls.flat(), 'no mail was stored twice');
  assert.ok(!f.reads.some(id => id.startsWith('older')), 'mail stored long ago was not read again');
}));

test('newest mail: a computer with one run a day gets behind its known mail although no mark lasts until the next day', async () => {
  // 5,230 mails wait, one run lists 2,000 unknown ones, and 30 arrive every day.
  const policy = 'a'.repeat(64), stored = new Set(mail('older', 600)), loaded = [];
  const box = mailbox([...mail('gap', 5230), ...mail('older', 600)]);
  const state = { history_id: 'prior' };
  let days = 0, lists = 0;
  do {
    box.era = 'day-' + days;
    box.all.unshift(...mail('day-' + days, 30));
    const before = box.asked.length;
    const window = await listRecentGmailWindow({ state, policyFingerprint: policy, anchor: 'prior', daily: true,
      unseen: id => !stored.has(id), saved: id => stored.has(id), now: () => 0, deadlineAt: 1,
      list: token => box.page(token, 50), save() {}, refused: gmailConnector.isRefusedPageMark });
    lists = box.asked.length - before;
    for (const id of window?.remaining_ids || []) { loaded.push(id); stored.add(id); }
    delete state.gmail_recent_window;
    days++;
  } while (state.gmail_recent_page && days < 12);
  assert.equal(state.gmail_recent_page, undefined, 'the list came to its end');
  assert.ok(days <= 4, days + ' days');
  assert.ok(lists < 130, lists + ' lists on the last day');
  assert.equal(loaded.length, 5230 + days * 30, 'every waiting and every new mail was loaded');
  once(loaded, 'and none of them twice');
});

// --------------------------------------------------------------- mailbox walk

// One run takes whole pages until it has 500 mails: the first mailbox is longer than that.
for (const [status, total] of [[400, 620], [404, 150]]) test(`mailbox walk: a mark refused with ${status} starts over and passes the mail it has settled`,
  async () => fixture(async f => {
    const all = mail('walk', total);
    const box = mailbox(all, { size: 30, status });
    f.messagePage = (_, { pageToken }) => box.page(pageToken);
    const state = f.state();
    delete state.history_id;
    f.setState(state);
    for (let i = 0; i < 3; i++) assert.ifError((await f.once()).error);
    assert.equal(f.state().gmail_recovery.page_token, 'old|walk-0089');
    assert.equal(f.stored.size, 90);
    const proofs = f.partProofCalls.length;
    box.era = 'fresh';
    box.asked.length = 0;
    const run = await f.once();
    assert.ifError(run.error);
    const next = all.slice(90, 600);
    assert.deepEqual(f.reads.slice(90), next, 'the first run after it goes on where the walk was');
    assert.ok(f.partProofCalls.length - proofs < next.length + 40, 'settled mail costs no request');
    assert.deepEqual(box.asked.slice(0, 2), ['old|walk-0089', null]);
    assert.equal(run.state.gmail_recovery.anchor_history_id, 'next', 'the anchor of the walk is kept');
    let turns = 0, last = run;
    while (!last.state.history_id && turns++ < 12) assert.ifError((last = await f.once()).error);
    assert.equal(last.state.history_id, 'next', 'the walk finished');
    once(f.reads, 'no mail was read twice');
    once(f.calls.flat(), 'no mail was stored twice');
    assert.equal(f.stored.size, all.length);
    assert.equal(f.forgotten, 0);
  }));

test('mailbox walk: a stop while passing settled mail keeps its place, and other failures keep the mark', async () => fixture(async f => {
  const all = mail('walk', 180);
  const box = mailbox(all, { size: 20 });
  let time = NOW, perList = 0;
  f.messagePage = (_, { pageToken, pageSize }) => { if (!pageSize) time += perList; return box.page(pageToken); };
  const state = f.state();
  delete state.history_id;
  f.setState(state);
  for (let i = 0; i < 6; i++) assert.ifError((await f.once()).error);
  assert.equal(f.state().gmail_recovery.page_token, 'old|walk-0119');
  const parked = f.state().gmail_recovery;
  box.down = refusal(400, 'failedPrecondition');
  assert.ok((await f.once()).error);
  assert.deepEqual(f.state().gmail_recovery, parked, 'the mark stays while the mailbox answers nothing');
  box.down = null;
  box.era = 'fresh';
  perList = 20000;
  f.options = { ingestNowMs: () => time, ingestDeadlineAt: time + MINUTE };
  const cut = await f.once();
  assert.ifError(cut.error);
  assert.equal(f.reads.length, 120, 'there was no time for mail in this run');
  assert.match(cut.state.gmail_recovery.page_token, /^fresh\|walk-00[135]9$/, 'the settled pages stay passed');
  box.asked.length = 0;
  f.options = { ingestNowMs: () => time, ingestDeadlineAt: time + 60 * MINUTE };
  const next = await f.once();
  assert.ifError(next.error);
  assert.equal(box.asked[0], cut.state.gmail_recovery.page_token, 'the next run goes on there');
  assert.deepEqual(f.reads.slice(120), all.slice(120), 'and reaches the mail behind it');
  once(f.calls.flat(), 'no mail was stored twice');
}));

// --------------------------------------------------------------- history feed

/** Three history pages. `spoiled` marks are refused like Google refuses them.
 *  `most` is how many mails of one page a run may take (1,000 in the product). */
function historyFeed(f, { status, pages, most = 1000 }) {
  const feed = { asked: [], spoiled: new Set(), startGone: false, era: 'a' };
  f.setState({ ...f.state(), history_id: '100' });
  f.history = (_token, start, options) => gmailConnector.listHistory(async () => 'synthetic', start, { ...options, maxWindowMessages: most });
  f.providerFetch = async url => {
    const address = new URL(url);
    assert.ok(address.pathname.endsWith('/history'), 'only the history feed is asked');
    const mark = address.searchParams.get('pageToken');
    feed.asked.push(mark);
    assert.equal(address.searchParams.get('startHistoryId'), '100');
    if (!mark && feed.startGone) return json({ error: { code: 404, errors: [{ reason: 'notFound' }] } }, 404);
    if (mark && (feed.spoiled.has(mark) || mark[0] !== feed.era)) {
      return json({ error: { code: status, message: 'Invalid pageToken', errors: [{ reason: 'invalidArgument' }] } }, status);
    }
    const index = mark ? Number(mark.slice(1)) : 0;
    return json({ historyId: '900', history: [{ id: String(110 + index * 10), messagesAdded: pages[index].map(id => ({ message: { id } })) }],
      ...(index + 1 < pages.length ? { nextPageToken: feed.era + (index + 1) } : {}) });
  };
  f.messagePage = () => assert.fail('a refused mark is no reason to walk the whole mailbox');
  return feed;
}

for (const status of [400, 404]) test(`history feed: a mark refused with ${status} starts the feed over and goes on behind the settled pages`,
  async () => fixture(async f => {
    const pages = [mail('first', 30), mail('second', 30), mail('third', 30)];
    const feed = historyFeed(f, { status, pages });
    for (let i = 0; i < 2; i++) assert.ifError((await f.once()).error);
    assert.equal(f.state().gmail_history_continuation.page_token, 'a2');
    feed.era = 'b';
    feed.asked.length = 0;
    const run = await f.once();
    assert.ifError(run.error);
    assert.deepEqual(feed.asked, ['a2', null, 'b1', 'b2']);
    assert.equal(run.state.history_id, '900', 'the feed reached its end');
    assert.equal(run.state.gmail_recovery ?? null, null, 'no mailbox walk was started');
    assert.deepEqual(f.reads, pages.flat(), 'each mail was read once');
    once(f.calls.flat(), 'no mail was stored twice');
  }));

test('history feed: a mark saved by an earlier version starts over too, and an expired start still means a mailbox walk', async () => fixture(async f => {
  const pages = [mail('first', 30), mail('second', 30)];
  const feed = historyFeed(f, { status: 404, pages });
  assert.ifError((await f.once()).error);
  const state = f.state();
  delete state.gmail_history_continuation.settled_history_id;
  f.setState(state);
  feed.era = 'b';
  for (let i = 0; i < 2; i++) assert.ifError((await f.once()).error);
  assert.equal(f.state().history_id, '900');
  once(f.calls.flat(), 'mail listed again is recognised and not stored twice');
  assert.equal(f.stored.size, 60);

  f.setState({ ...f.state(), history_id: '100', gmail_history_continuation: { version: 1, start_history_id: '100', page_token: 'a1', offset: 0, digest: null } });
  feed.startGone = true;
  let walked = 0;
  f.messagePage = () => { walked++; return { ids: [], nextPageToken: null }; };
  const expired = await f.once();
  assert.ifError(expired.error);
  assert.equal(walked, 1, 'only a refused start means that the feed expired');
}));

test('history feed: a page that changed before its rest was read is read again from its first mail', async () => fixture(async f => {
  const many = mail('many', 52);
  const pages = [many];
  historyFeed(f, { status: 400, pages, most: 40 });
  const first = await f.once();
  assert.ifError(first.error);
  assert.equal(first.state.gmail_history_continuation.offset, 40);
  pages[0] = many.filter(id => id !== 'many-0007');
  for (let i = 0; i < 3 && f.state().history_id === '100'; i++) assert.ifError((await f.once()).error);
  assert.equal(f.state().history_id, '900');
  assert.equal(f.stored.size, 52);
  once(f.calls.flat(), 'no mail was stored twice');
}));

// ------------------------------------------------------------ old attachments

function backfill({ total = 14, size = 5 } = {}) {
  // Two mails end without one stored file: only their own record says so.
  const noFile = {
    'file-0002': result => ({ ...result, attachments: [{ mime_part_path: '1.2', status: 'unsupported' }] }),
    'file-0007': () => ({ skip: { reason: 'synthetic' }, unreadable_content: true }),
  };
  let disk = {};
  const calls = { read: [], write: [], owner: [], proofs: 0, saves: 0 }, store = new Map();
  const box = mailbox(mail('file', total), { size });
  const options = { state: {}, sourceName: 'gmail', policyFingerprint: 'a'.repeat(64), query: '-in:trash', now: () => NOW,
    maxMessages: 7, refused: gmailConnector.isRefusedPageMark,
    list: async ({ query, pageToken }) => { (calls.queries ||= new Set()).add(query); return box.page(pageToken); },
    read: async id => {
      calls.read.push(id);
      const result = await read([csv], { id });
      return noFile[id]?.(result) ?? result;
    },
    isOwnerRemoved: async id => { calls.owner.push(id); return false; },
    save: () => { calls.saves++; disk = structuredClone(options.state); },
    deliver: async envelopes => { for (const e of envelopes) { calls.write.push(e.source_id); store.set(e.source_id, e); } },
    readCurrentParts: async ({ envelopes, proof }) => { calls.proofs++;
      return { database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: 1 }, geometry: { size: 1500, overlap: 300 },
        parts: (envelopes || proof?.parts || []).filter(e => store.has(e.source_id))
          .map(e => ({ source_id: e.source_id, content_hash: 'b'.repeat(64), chunk_count: 1 })) }; } };
  return { options, calls, store, box, restart: () => { options.state = structuredClone(disk); } };
}

for (const status of [400, 404]) test(`old attachments: a mark refused with ${status} starts the same list over and passes the files it has settled`, async () => {
  const f = backfill();
  f.box.status = status;
  assert.deepEqual(await runGmailAttachmentBackfill(f.options), { complete: false, processed: 7 });
  f.options.maxMessages = 3;
  assert.deepEqual(await runGmailAttachmentBackfill(f.options), { complete: false, processed: 3 });
  assert.equal(f.options.state.gmail_attachment_backfill.page_token, 'old|file-0009');
  f.restart();
  f.box.era = 'fresh';
  f.box.asked.length = 0;
  const before = { ...f.calls, read: f.calls.read.length, owner: f.calls.owner.length };
  f.options.maxMessages = Infinity;
  assert.equal((await runGmailAttachmentBackfill(f.options)).complete, true);
  assert.deepEqual(f.box.asked, ['old|file-0009', null, 'fresh|file-0004', 'fresh|file-0009']);
  assert.deepEqual(f.calls.read.slice(before.read), mail('file', 14).slice(10), 'only files that were not settled are read');
  assert.equal(f.calls.owner.length - before.owner, 4, 'settled files cost no request');
  assert.equal(f.calls.queries.size, 1, 'the bounds of the list stay frozen');
  once(f.calls.write, 'no file was stored twice');
  assert.equal(f.store.size, 12);
});

test('old attachments: a list whose mark is refused every day still comes to its end', async () => {
  const f = backfill({ total: 40, size: 10 });
  f.options.maxMessages = 9;
  let days = 0, done;
  do {
    f.box.era = 'day-' + days++;
    done = (await runGmailAttachmentBackfill(f.options)).complete;
    f.restart();
  } while (!done && days < 10);
  assert.equal(days, 5, 'nine mails a day');
  assert.deepEqual(f.calls.read, mail('file', 40), 'each mail was read once');
  once(f.calls.write, 'no file was stored twice');
  assert.equal(f.store.size, 38);
});

test('old attachments: a mailbox that refuses every mark ends the pass and does not go round in circles', async () => {
  const f = backfill();
  f.options.maxMessages = Infinity;
  f.box.refuseEvery = true;
  for (let runs = 1; runs <= 2; runs++) {
    f.box.asked.length = 0;
    assert.equal((await runGmailAttachmentBackfill(f.options)).complete, false);
    assert.ok(f.box.asked.length <= 5, f.box.asked.length + ' lists were asked');
    assert.deepEqual(f.calls.read, mail('file', 5), 'the first page was read once');
    f.restart();
  }
  f.box.refuseEvery = false;
  assert.equal((await runGmailAttachmentBackfill(f.options)).complete, true);
  assert.deepEqual(f.calls.read, mail('file', 14));
  once(f.calls.write);
});

test('old attachments: the mark stays when the start of the list is refused as well', async () => {
  const f = backfill();
  await runGmailAttachmentBackfill({ ...f.options, maxMessages: 5 });
  f.box.down = refusal(400, 'failedPrecondition');
  await assert.rejects(runGmailAttachmentBackfill(f.options), /synthetic refusal/);
  f.restart();
  assert.equal(f.options.state.gmail_attachment_backfill.page_token, 'old|file-0004');
  f.box.down = null;
  f.options.maxMessages = Infinity;
  assert.equal((await runGmailAttachmentBackfill(f.options)).complete, true);
  assert.equal(f.store.size, 12);
  once(f.calls.write);
});
