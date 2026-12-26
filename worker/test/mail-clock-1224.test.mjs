// "Mail was last fully loaded on December 3" stood in the mail list while the health
// answer said the last good load was this morning. The list only trusted a load
// without any remark, and only loads that the computer had reported. One email kept
// out on purpose, one attachment that cannot be read, older mail that still comes in
// or a mailbox that moved to the cloud, and the list stayed at an old day.
// One fact has one clock. All mail here is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { providerWithheldReason } from '../src/lib/source-receipt.js';
import { unreadInputsReason } from '../src/lib/unread-inputs.js';
import { ownerApp } from './helpers/owner-app.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import * as store from '../src/lib/store-d1.js';

const NOW = Date.parse('2026-12-24T19:30:00Z'); // Thursday, 12:30 PM in Phoenix.
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const iso = ms => new Date(ms).toISOString();
const MORNING = Date.parse('2026-12-24T14:05:00Z'); // 7:05 AM in Phoenix.
const OLD = MORNING - 21 * DAY; // Thursday, December 3.

/** One mailbox with one email from this morning. Its clocks are moved by the receipts of its loads. */
async function mailBrain(t, { kind = 'gmail', name = kind, newest = MORNING - HOUR } = {}) {
  const f = await ownerApp(t, { now: NOW });
  const outlook = kind === 'microsoft';
  f.source(name, kind, { last_ingest_at: null, last_complete_sweep_at: null });
  await f.save([{ source_type: name, source_id: outlook ? 'outlook:message:1' : 'm1', title: 'Harbor lease',
    content: 'From: Topaz Sample <topaz@example.invalid>\nTo: owner@example.invalid\nSubject: Harbor lease\n\nThe lease runs until June.',
    occurred_at: iso(newest), date_source: outlook ? 'provider' : kind === 'imap' ? 'imap_internaldate' : 'gmail_internal',
    metadata: outlook ? { workload: 'outlook' } : kind === 'imap' ? { extracted_as: 'imap', folder: 'INBOX' } : { extracted_as: 'gmail', labels: ['INBOX'] } }]);
  f.raw('UPDATE corpus_stats SET last_ingest_at=? WHERE source=?', newest + MINUTE, name);
  return { ...f, name,
    /** The receipt that the loader on the computer sends at the end of a load. */
    load: async (at, { older = false, ...rest } = {}) => {
      const body = { source: name, kind, status: 'ready', lane: 'incremental', run_id: `load-${name}-${at}`, started_at: iso(at - 2 * MINUTE), completed_at: iso(at),
        walk_complete: !older, provider_check_complete: !older, files_seen: 3, docs_added: 3, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0, ...rest };
      if (body.status === 'ready') Object.assign(body, body.docs_refused ? { refusal_reason: providerWithheldReason({ credential_detected: body.docs_refused }) } : {},
        { detail: `${kind} incremental ${older ? 'catching up' : 'sync completed'}; skipped=0; unreadable=0${older ? '; more_history=1' : ''}; withheld_for_secrets=${body.docs_refused}` });
      const saved = await f.post('/api/admin/brain/source-receipt', body, { 'X-Admin-Key': f.env.ADMIN_KEY });
      assert.equal(saved.status, 200, await saved.clone().text());
    },
    /** What a finished check in the cloud leaves behind. Outlook keeps no run of its own. */
    cloud: (at, { pending = 0, unread = 0 } = {}) => {
      f.raw('UPDATE sources SET status=?,stale_reason=?,last_ingest_at=CASE WHEN ? THEN last_ingest_at ELSE ? END WHERE name=?',
        pending ? 'pending' : 'ready', pending ? 'GOOGLE_CONTENT_PENDING' : null, pending, iso(at), name);
      if (!outlook) f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,files_seen,docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,provider_check_complete,error,refusal_reason)
        VALUES (?,?,'incremental',?,?,?,0,0,0,0,0,?,1,1,?,?)`, `gmail-v1:${name}-${at}`, name, at - MINUTE, at, pending ? 0 : 1, pending, pending ? 'GOOGLE_CONTENT_PENDING' : null,
        unread ? unreadInputsReason({ version: 1, count: unread, reasons: { attachment: unread }, retrying: 0, review: unread }) : null);
      // From here on only the cloud may write to this source.
      f.raw(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode,last_success_at,outcome) VALUES (?,?,'{}','v1','v1','{}','cloud',?,'complete')`, name, kind, at);
      for (let i = 0; i < pending; i++) f.raw(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES (?,?,0,'blocked','GMAIL_CLOUD_BODY_PENDING')`, name, 'waits-' + i);
    } };
}

const lineOf = (text, start) => { const line = text.split('\n').find(one => start.test(one)); assert.ok(line, `no line with ${start} in:\n${text}`); return line.slice(line.search(start)); };
const MORE = 'More mail is still being loaded, so some of it is not here yet.';
const loadOf = text => lineOf(text, /was last /) + (text.split('\n').includes(MORE) ? ' ' + MORE : '');
/** What every place says about the last load, in the owner's words. */
async function places(f) {
  const ask = async question => f.tool('ask', { question });
  const status = await ask('is my email up to date');
  return { newest: loadOf(await ask('whats my newest email')), today: loadOf(await ask('what mail did i get today')),
    search: loadOf(JSON.parse(await f.tool('search', { query: 'whats my newest email' })).answer),
    health: lineOf(status, /^- /).slice(2), checked: lineOf(status, /Last check/), guide: await f.tool('brain_status', { about: 'status' }) };
}
const LISTS = ['newest', 'today', 'search'];
async function sameClock(f, { list, health, checked = 'today at 7:05 AM' }) {
  const seen = await places(f);
  for (const place of LISTS) assert.equal(seen[place], list, place);
  assert.equal(seen.health, health);
  assert.ok(seen.checked.startsWith(`Last checked ${checked}.`), seen.checked);
  return seen;
}
const DONE = 'was last loaded today, Thursday, December 24, at 7:05 AM. Anything that came in after that is not here yet.';

test('an email that is kept out on purpose does not make every later load unfinished', async t => {
  const f = await mailBrain(t);
  await f.load(OLD);
  for (let day = 20; day >= 0; day--) await f.load(MORNING - day * DAY, { docs_refused: 1 });
  const { guide } = await sameClock(f, { list: DONE, health: 'Gmail is up to date. Last good load today at 7:05 AM.' });
  assert.match(guide, /Last loaded Thursday, December 24 at 7:05 AM|up to date/);
});

test('a load that found nothing new, only the email it keeps out, is still a load', async t => {
  const f = await mailBrain(t);
  await f.load(OLD);
  await f.load(MORNING, { files_seen: 1, docs_added: 0, docs_refused: 1 });
  await sameClock(f, { list: DONE, health: 'Gmail is up to date. Last good load today at 7:05 AM.' });
});

test('an attachment that cannot be read does not make every later load unfinished', async t => {
  const f = await mailBrain(t);
  await f.load(OLD);
  f.cloud(MORNING, { unread: 2 });
  await sameClock(f, { list: DONE, health: 'Gmail is up to date. Last good load today at 7:05 AM.' });
});

test('older mail that still comes in: the last load counts, and the list says that more is coming', async t => {
  const f = await mailBrain(t);
  await f.load(OLD);
  for (let day = 20; day >= 0; day--) await f.load(MORNING - day * DAY, { older: true });
  await sameClock(f, { list: DONE + ' ' + MORE,
    health: 'Gmail: mail does come in. The last one was saved today at 6:06 AM. The full check is not finished yet, so some emails may still be missing. The last good load was today at 7:05 AM.' });
});

test('a mailbox checked in the cloud with one email still waiting', async t => {
  const f = await mailBrain(t);
  await f.load(OLD);
  f.cloud(MORNING, { pending: 1 });
  await sameClock(f, { list: DONE + ' ' + MORE,
    health: 'Gmail: mail does come in. The last one was saved today at 6:06 AM. The full check is not finished yet: 1 email is still waiting. The last good load was today at 7:05 AM.' });
});

test('a mailbox that was first loaded on the computer and is now loaded in the cloud', async t => {
  const f = await mailBrain(t, { kind: 'microsoft', name: 'outlook' });
  await f.load(OLD);
  f.cloud(MORNING);
  await sameClock(f, { list: DONE, health: 'Outlook is up to date. Last good load today at 7:05 AM.' });
});

test('a load that failed never counts, and both places name the good one before it', async t => {
  const f = await mailBrain(t);
  await f.load(OLD);
  await f.load(MORNING - DAY, { docs_refused: 1 });
  await f.load(MORNING, { status: 'error', issue_code: 'NETWORK_UNREACHABLE', walk_complete: false, docs_added: 2 });
  await sameClock(f, { checked: 'yesterday at 7:05 AM',
    list: 'was last fully loaded yesterday, Wednesday, December 23, at 7:05 AM. Some newer mail is here too, but maybe not all of it.',
    health: 'Gmail: the last check could not confirm that everything came in. It checks again by itself. Last good load yesterday at 7:05 AM.' });
});

for (const [title, box, run] of [
  ['an Outlook run that found nothing and did not prove its end', { kind: 'microsoft', name: 'outlook' }, { files_seen: 0 }],
  ['a Gmail run that saw emails, took none of them and did not prove its end', {}, { files_seen: 4 }],
]) test(`${title}: no place calls it a load`, async t => {
  const f = await mailBrain(t, { ...box, newest: OLD - HOUR });
  await f.load(MORNING - DAY);
  await f.load(MORNING, { docs_added: 0, provider_check_complete: false, ...run });
  await sameClock(f, { checked: 'yesterday at 7:05 AM', list: 'was last loaded yesterday, Wednesday, December 23, at 7:05 AM. Anything that came in after that is not here yet.',
    health: `${box.name ? 'Outlook' : 'Gmail'}: the last check could not confirm that everything came in. It checks again by itself. Last good load yesterday at 7:05 AM.` });
});

test('a load that accepted nothing at all, without a finished check, never counts', async t => {
  const f = await mailBrain(t, { newest: OLD - HOUR });
  await f.load(MORNING - DAY);
  await f.load(MORNING, { files_seen: 4, docs_added: 0, docs_refused: 4, provider_check_complete: false });
  const seen = await places(f);
  assert.match(seen.newest, /^was last loaded yesterday, Wednesday, December 23, at 7:05 AM\./);
  assert.match(seen.health, / Last good load yesterday at 7:05 AM\.$/);
});

test('a save time that no load reported cannot move only one of the two', async t => {
  const f = await mailBrain(t);
  await f.load(MORNING - 2 * HOUR);
  f.raw('UPDATE sources SET last_ingest_at=? WHERE name=?', iso(MORNING), 'gmail');
  await sameClock(f, { checked: 'today at 5:05 AM', health: 'Gmail is up to date. Last good load today at 5:05 AM.',
    list: 'was last fully loaded today, Thursday, December 24, at 5:05 AM. Some newer mail is here too, but maybe not all of it.' });
});

test('part of the older mail came in and a later load broke off: nothing is called fully loaded', async t => {
  const f = await mailBrain(t, { newest: MORNING });
  await f.load(MORNING - DAY, { older: true });
  await f.load(MORNING, { status: 'error', issue_code: 'NETWORK_UNREACHABLE', walk_complete: false, docs_added: 1 });
  const { newest } = await places(f);
  assert.equal(newest, 'was last loaded yesterday, Wednesday, December 23, at 7:05 AM. Some newer mail is here too, but maybe not all of it. ' + MORE);
});

for (const [title, days, words, load] of [
  ['its last load had older mail left', 5, /^Gmail stopped loading\./, async (f, at) => f.load(at, { older: true })],
  ['a load broke off and never reported back', 41 / 24, /^Gmail is behind\./, async (f, at) => {
    await f.load(at - DAY);
    f.raw("INSERT INTO sync_runs(run_id,source,lane,started_at) VALUES ('open','gmail','incremental',?)", at);
  }],
]) test(`a mailbox that stopped (${title}): the list does not say that more is still being loaded`, async t => {
  const at = NOW - days * DAY, f = await mailBrain(t, { newest: at - HOUR });
  await load(f, at);
  assert.match(JSON.parse(await f.tool('search', { query: 'harbor lease' })).stopped_sources, words);
  const seen = await places(f);
  for (const place of LISTS) {
    assert.match(seen[place], /^was last (?:fully )?loaded /, place);
    assert.ok(!seen[place].includes(MORE), place + ': ' + seen[place]);
  }
});

/** What the mail list, the gaps, the freshness list and the inventory read from the database. The meaning index is not part of it. */
async function readAll(env, store, now) {
  const { meaning_search, ...page } = await store.search(env, { query: 'whats my newest email', embedding: null, now, boundThinkText: true });
  return JSON.parse(JSON.stringify({ page, gaps: await store.coverageGapReport(env, { now, includeSources: true }),
    fresh: (await store.freshnessReport(env, { now })).sources, inventory: await store.sourceInventorySlice(env, { now }) }));
}

test('the real D1 engine takes the changed statements and answers the same', async t => {
  const f = await mailBrain(t);
  await f.load(OLD);
  await f.load(MORNING, { docs_refused: 1 });
  const here = await readAll(f.env, store, NOW), text = JSON.stringify(here);
  assert.ok(text.includes(`"loaded":${MORNING},"whole":true`), 'the mail list reached its clock');
  assert.ok(text.includes('"last_load_at":"2026-12-24T14:05:00.000Z"'), 'the health answer reached the same clock');
  const run = nativeD1Fixture(t, f.sqlite, `
    import assert from 'node:assert/strict';
    import * as store from './worker/src/lib/store-d1.js';
    ${readAll}
    export default { async test(_, env) {
      Date.now = () => ${NOW}; await seedDatabase(env);
      assert.deepEqual(await readAll(env, store, ${NOW}), JSON.parse(${JSON.stringify(text)}));
    } };`, Object.fromEntries(Object.entries(f.env).filter(([, value]) => typeof value === 'string')));
  assert.equal(run.status, 0, run.output);
});
