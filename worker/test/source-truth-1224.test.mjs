// A Drive that saved files every day was called stopped since the day of its last
// full check, four months back, in front of every answer. The full check could not
// finish, because a few files waited. "Stopped" is only true when nothing came in
// and no run got anything done. Every place has to say the same. All data is made up.
import { computeAnswerConfidence, documentConfidence } from '../src/lib/confidence.js';
import { driveLoadingNote } from '../src/lib/document-answer-reading.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-24T19:30:00Z'); // Thursday, 12:30 PM in Phoenix.
const HOUR = 3_600_000, DAY = 24 * HOUR;
const iso = hoursAgo => new Date(NOW - hoursAgo * HOUR).toISOString();
const FULL = '2026-08-24T16:00:00.000Z';
const file = (id, content, occurred_at = iso(3)) => ({ source_type: 'drive', source_id: id, title: id, occurred_at, date_source: 'drive_modified', content, metadata: { extracted_as: 'text' } });

/** One Drive with files in it. `saved`: hours since the newest file was saved. */
async function driveBrain(t, { status, reason, saved = 2, run = {}, waiting = 0, last = FULL, kind = 'drive', name = kind, runs = null } = {}) {
  const f = await ownerApp(t, { now: NOW, scope: 'structured-contributor' });
  f.source(name, kind, { status, stale_reason: reason, last_ingest_at: last, last_complete_sweep_at: last });
  await f.save([{ ...file('Harbor lease', 'The harbor lease of the sample shop runs until June.'), source_type: name }]);
  // Saving a file moves these clocks. Put them where this test needs them.
  f.raw('UPDATE sources SET status=?,stale_reason=?,last_ingest_at=?,last_complete_sweep_at=? WHERE name=?', status, reason, last, last, name);
  f.raw('UPDATE corpus_stats SET last_ingest_at=? WHERE source=?', saved === null ? null : NOW - saved * HOUR, name);
  for (const one of runs ?? [run]) {
    const { ago = 2, finished = true, added = 54, unchanged = 0, seen = added, failed = 0, error = null, walk = 0 } = one;
    f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,files_seen,docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,error)
      VALUES (?,?,'incremental',?,?,?,?,?,0,?,0,?,1,?)`, `run-${name}-${ago}`, name, NOW - ago * HOUR - 60_000, finished ? NOW - ago * HOUR : null, walk, seen, added, unchanged, failed, error);
  }
  if (waiting) {
    f.raw(`INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode,last_success_at,outcome) VALUES (?,?,'{}','v1','v1','{}','laptop',NULL,'enrolled')`, name, kind);
    for (let i = 0; i < waiting; i++) f.raw(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES (?,?,1,'blocked','DRIVE_CLOUD_EXTRACTION_PENDING')`, name, `item-${i}`);
  }
  return f;
}
const get = async (f, path) => (await f.worker.fetch(new Request('https://brain.invalid' + path, { headers: { 'X-Admin-Key': f.env.ADMIN_KEY } }), f.env, { waitUntil() {} })).json();
const search = async f => JSON.parse(await f.tool('search', { query: 'harbor lease' }));
const freshness = async (f, name = 'drive') => (await get(f, '/api/admin/brain/freshness')).sources.find(row => row.name === name);
const healthOf = f => get(f, '/health');
const UNTRUE = /stopped loading|stopped updating|Nothing that came in after|Material added since then is not in the brain|Anything added since is not in the brain|1[12]\d day\(s\) ago and is expected|turn it on|too long ago|reconnect/i;

/** The same truth in every place an owner or an assistant can read it. */
async function everyPlace(f, name = 'drive') {
  const found = await search(f), row = await freshness(f, name);
  assert.ok(found.results?.length, 'search returned saved evidence');
  assert.ok(Array.isArray(found.gaps), 'search retains the coverage gaps when it shortens the evidence');
  return { found, row, health: await healthOf(f), gaps: found.gaps.filter(gap => gap.source === name),
    ask: await f.tool('ask', { question: 'what does the harbor lease say' }),
    status: await f.tool('ask', { question: 'is everything loaded' }),
    guide: await f.tool('brain_status', { about: 'status' }) };
}

for (const [title, setup, waiting] of [
  ['the cloud load, three files wait', { status: 'pending', reason: 'GOOGLE_CONTENT_PENDING', waiting: 3, run: { error: 'GOOGLE_CONTENT_PENDING', failed: 3 } }, /3 files/],
  ['the load on the computer, two files could not be loaded', { status: 'error', reason: 'INGEST_FAILED', run: { error: 'INGEST_FAILED', failed: 2, walk: 1 } }, /2 files/],
  ['a load that saved its place', { status: 'indexing', reason: 'DRIVE_CHECKPOINT_PENDING', run: { finished: false } }, null],
]) test(`files come in every day while the full check waits (${title}): nothing says it stopped`, async t => {
  const f = await driveBrain(t, setup), seen = await everyPlace(f);
  assert.equal(seen.found.stopped_sources, undefined);
  assert.match(seen.found.still_loading, /^Google Drive: new files do come in\. The last one was saved Thu, Dec 24, 2026, 10:30 AM\. The full check is not finished yet/);
  if (waiting) assert.match(seen.found.still_loading, waiting);
  for (const [place, text] of [['gaps', JSON.stringify(seen.gaps)], ['ask', seen.ask], ['status', seen.status], ['guide', seen.guide], ['freshness', JSON.stringify(seen.row)]]) {
    assert.doesNotMatch(text, UNTRUE, place);
  }
  assert.ok(seen.gaps.length, 'the unfinished full check is still named');
  assert.match(seen.status, /Google Drive: new files do come in\. The last one was saved today at 10:30 AM\. The full check is not finished yet/);
  assert.match(seen.status, /Google Drive is not fully checked yet/);
  assert.match(seen.status, /The last full check, from beginning to end, was Monday, August 24 at 9:00 AM/);
  assert.equal(seen.status.match(/could not be loaded in the last run/g)?.length ?? 0, setup.run.failed === 2 ? 1 : 0, 'one count, said once');
  assert.doesNotMatch(seen.guide, /Last loaded Monday, August 24/);
  assert.equal(seen.row.owner_status.tier, 'catching_up', JSON.stringify(seen.row.owner_status));
  assert.equal(seen.row.days_since_ingest, 0);
  assert.equal(Date.parse(seen.row.coverage.last_progress_at), NOW - 2 * HOUR);
  assert.equal(seen.health.sources_needs_you, 0, 'nobody has to do anything');
  assert.ok(seen.health.sources_oldest_stale_days <= 1, String(seen.health.sources_oldest_stale_days));
  assert.doesNotMatch(seen.health.sources_worst_reason, /overdue|refresh_failed/);
  assert.equal(seen.health.sources_stale, 1, 'the full check stays open');
});

test('the open check still lowers the score of a search, and the reason does not say stopped', async t => {
  const f = await driveBrain(t, { status: 'error', reason: 'INGEST_FAILED', run: { error: 'INGEST_FAILED', failed: 2, walk: 1 } });
  const { gaps } = await everyPlace(f), open = documentConfidence({ gaps });
  assert.ok(open.percent < documentConfidence({ gaps: [] }).percent);
  assert.doesNotMatch(open.basis.join(' '), /stopped/);
});

test('a folder that nobody loads by itself keeps the advice to load it again', async t => {
  const f = await driveBrain(t, { kind: 'upload', name: 'papers', status: 'error', reason: 'INGEST_FAILED', run: { error: 'INGEST_FAILED', failed: 1 } });
  f.raw("UPDATE sources SET expected_refresh_seconds=NULL WHERE name='papers'");
  const { gaps, found, status, guide } = await everyPlace(f, 'papers'), broken = gaps.find(gap => gap.type === 'sync_broken');
  assert.match(broken.remedy, /^Re-run the whole folder/);
  assert.equal(broken.still_arriving, undefined);
  assert.equal(found.stopped_sources, undefined, 'a file came in two hours ago');
  assert.equal(found.still_loading, undefined, 'nobody waits for a folder that is loaded by hand');
  assert.match(broken.detail, /^Saved files: last added Thu, Dec 24, 2026, 10:30 AM\. New files come in when you add them\. The last try, Thu, Dec 24, 2026, 10:29 AM, did not finish, so newer files may be missing\. The latest update did not finish\. Your installer can safely retry it\. Records that wait or could not be read may be missing\./);
  assert.match(status, /\(papers\): last added today at 10:30 AM\. New files come in when you add them\. The last try, today at 10:29 AM, did not finish, so newer files may be missing\./);
  for (const [place, text] of [['gaps', JSON.stringify(gaps)], ['status', status], ['guide', guide]]) assert.doesNotMatch(text, /stopped updating \d|is not in the brain|last (?:added|loaded) Monday, August 24/i, place);
  assert.ok(computeAnswerConfidence({ approvedDocs: [{ ref: 'one' }], gaps }).percent < computeAnswerConfidence({ approvedDocs: [{ ref: 'one' }] }).percent, 'the open rest still counts');
});

test('a folder that nobody loads by itself, and nothing came in for days: every place names the same last day', async t => {
  const f = await driveBrain(t, { kind: 'upload', name: 'papers', status: 'error', reason: 'INGEST_FAILED', saved: 6 * 24, run: { added: 0, seen: 0, error: 'INGEST_FAILED', failed: 1 } });
  f.raw("UPDATE sources SET expected_refresh_seconds=NULL WHERE name='papers'");
  const { gaps, found, status } = await everyPlace(f, 'papers'), broken = gaps.find(gap => gap.type === 'sync_broken');
  assert.match(found.stopped_sources, /^Saved files: last added Fri, Dec 18, 2026, 12:30 PM\. New files come in when you add them\. The last try, Thu, Dec 24, 2026, 10:29 AM, did not finish, so newer files may be missing\./);
  assert.match(broken.detail, /^Saved files: last added Fri, Dec 18, 2026, 12:30 PM\. New files come in when you add them\. The last try, Thu, Dec 24, 2026, 10:29 AM, did not finish, so newer files may be missing\. The latest update did not finish\./);
  assert.match(status, /\(papers\): last added Friday, December 18 at 12:30 PM \(6 days ago\)\. New files come in when you add them\. The last try, today at 10:29 AM, did not finish/);
});

test('a check that ran and found nothing new also shows that the source is alive', async t => {
  const f = await driveBrain(t, { status: 'pending', reason: 'GOOGLE_CONTENT_PENDING', waiting: 1, saved: 5 * 24, run: { added: 0, seen: 0, failed: 1, error: 'GOOGLE_CONTENT_PENDING' } });
  const { found, status } = await everyPlace(f);
  assert.equal(found.stopped_sources, undefined);
  assert.match(found.still_loading, /^Google Drive is still being checked\. The last check ran Thu, Dec 24, 2026, 10:30 AM\. The last new file was saved Sat, Dec 19, 2026, 12:30 PM\. The full check is not finished yet: 1 file is still waiting\.$/);
  assert.doesNotMatch(status, UNTRUE);
});

test('nothing came in and no run got anything done: it stopped, since the last file that was really saved', async t => {
  const f = await driveBrain(t, { status: 'error', reason: 'INGEST_FAILED', saved: 6 * 24, runs: [
    { ago: 6 * 24, added: 12, failed: 2, error: 'INGEST_FAILED' }, { ago: 30, added: 0, seen: 0, error: 'INGEST_FAILED' }, { ago: 6, added: 0, unchanged: 200, seen: 200, error: 'INGEST_FAILED' }] });
  const { found, ask, status, guide, row, health } = await everyPlace(f);
  assert.equal(found.stopped_sources, 'Google Drive stopped loading. Nothing that came in after Fri, Dec 18, 2026, 12:30 PM is here. Tell the owner this with your answer.');
  assert.equal(found.still_loading, undefined);
  assert.match(ask, /^Google Drive stopped loading\. Nothing that came in after Fri, Dec 18, 2026, 12:30 PM is here\./);
  assert.match(status, /Google Drive stopped loading\. If the computer that loads your Brain was off, turn it on\./);
  assert.match(JSON.stringify(found.gaps), /Google Drive stopped loading\. Nothing that came in after Fri, Dec 18, 2026, 12:30 PM is here\. The latest update did not finish\./);
  assert.equal(row.days_since_ingest, 6);
  assert.equal(health.sources_worst_reason, 'refresh_failed');
  // The status answer and the guide name the same day, not only the last full check in August.
  assert.match(status, /Google Drive stopped loading\. Nothing that came in after Friday, December 18 at 12:30 PM \(6 days ago\) is here\. The last full check, from beginning to end, was Monday, August 24 at 9:00 AM \(122 days ago\)\./);
  assert.match(guide, /Google Drive stopped loading\. Nothing that came in after Friday, December 18 at 12:30 PM is here\./);
  assert.match(row.owner_status.sentence, /^Google Drive stopped loading\. Nothing that came in after Fri, Dec 18, 2026, 12:30 PM is here\. If the computer that loads your Brain was off, turn it on\./);
});

test('a first load that broke off for good: it stopped, but nobody says that nothing was loaded', async t => {
  const f = await driveBrain(t, { status: 'error', reason: 'INGEST_FAILED', last: null, saved: 6 * 24, run: { ago: 6 * 24, added: 12, failed: 2, error: 'INGEST_FAILED' } });
  const { found, status, guide } = await everyPlace(f);
  assert.match(found.stopped_sources, /^Google Drive stopped loading\. Nothing that came in after Fri, Dec 18, 2026, 12:30 PM is here\./);
  assert.match(status, /Google Drive stopped loading\. Nothing that came in after Friday, December 18 at 12:30 PM \(6 days ago\) is here\. The first full load is not finished\./);
  assert.match(guide, /stopped loading\. Nothing that came in after Friday, December 18 at 12:30 PM is here\./);
  assert.doesNotMatch(status + guide, /nothing (?:has )?loaded yet|has nothing loaded/);
});

test('a mailbox that stopped after a while of parts names both days too', async t => {
  const f = await driveBrain(t, { kind: 'gmail', status: 'error', reason: 'GMAIL_REFRESH_PENDING', saved: 6 * 24, run: { ago: 6 * 24, added: 12, error: 'GMAIL_REFRESH_PENDING' } });
  const { found, status, guide } = await everyPlace(f, 'gmail');
  assert.match(found.stopped_sources, /^Gmail stopped loading\. Nothing that came in after Fri, Dec 18, 2026, 12:30 PM is here\./);
  assert.match(status, /Gmail stopped loading\. Nothing that came in after Friday, December 18 at 12:30 PM \(6 days ago\) is here\. The last good load was Monday, August 24 at 9:00 AM \(122 days ago\)\./);
  assert.match(guide, /Gmail stopped loading\. Nothing that came in after Friday, December 18 at 12:30 PM is here\./);
});

test('a Drive that stopped in the middle of its check is nowhere called still loading', async t => {
  const f = await driveBrain(t, { status: 'indexing', reason: 'DRIVE_CHECKPOINT_PENDING', saved: 5 * 24, run: { ago: 5 * 24, finished: false } });
  const { found, gaps, status, guide } = await everyPlace(f);
  assert.match(found.stopped_sources, /^Google Drive stopped loading\. Nothing that came in after Sat, Dec 19, 2026, 12:30 PM is here\./);
  assert.match(status, /Google Drive stopped loading\. Nothing that came in after Saturday, December 19 at 12:30 PM \(5 days ago\) is here\./);
  assert.match(guide, /Google Drive stopped loading\. Nothing that came in after Saturday, December 19 at 12:30 PM is here\./);
  assert.equal(found.still_loading, undefined);
  for (const list of [found.gaps, gaps]) assert.equal(driveLoadingNote([list].flat(2).filter(gap => gap?.source === 'drive')), null);
});

// "Stopped", "behind" and "still loading" must not stand side by side in the first days after the last sign of life.
for (const [title, setup, run] of [
  ['it saved its place', { status: 'indexing', reason: 'DRIVE_CHECKPOINT_PENDING' }, { finished: false }],
  ['files wait in the cloud', { status: 'pending', reason: 'GOOGLE_CONTENT_PENDING', waiting: 3 }, { error: 'GOOGLE_CONTENT_PENDING', failed: 3 }],
  ['mail came in parts', { kind: 'gmail', status: 'error', reason: 'GMAIL_REFRESH_PENDING' }, { finished: false }],
]) for (const hours of [38, 60]) test(`quiet for ${hours} hours (${title}): no place says that it still loads`, async t => {
  const f = await driveBrain(t, { ...setup, saved: hours, run: { ...run, ago: hours } });
  const { found, ask, status, guide, row } = await everyPlace(f, setup.kind);
  assert.match(found.stopped_sources, /^(?:Google Drive|Gmail) is behind\. Nothing that came in after Tue, Dec 22, 2026, /);
  assert.equal(found.still_loading, undefined);
  for (const [place, text] of Object.entries({ ask, status, guide, row: row.owner_status.sentence })) {
    assert.doesNotMatch(text, /still loading|catching up|comes in by itself|do(?:es)? come in/i, place);
  }
  assert.match(status, /Nothing needs you\./);
  assert.match(status, /(?:Google Drive|Gmail) is behind\./);
  assert.equal(row.owner_status.delayed, true, JSON.stringify(row.owner_status));
  const since = `is behind. Nothing that came in after Tue, Dec 22, 2026, ${hours === 38 ? '10:30 PM' : '12:30 AM'} is here.`;
  for (const [place, text] of Object.entries({ row: row.owner_status.sentence, search: found.stopped_sources })) assert.ok(text.includes(since), `${place}: ${text}`);
  assert.match(guide, /(?:Google Drive|Gmail) is behind\. Nothing that came in after Tuesday, December 22 at /);
});

const openRun = ago => ({ status: 'indexing', reason: null, saved: 50, runs: [{ ago: 50, added: 12, error: 'INGEST_FAILED' }, { ago, added: 0, finished: false }] });
test('a check that runs right now after a pause is not called stopped', async t => {
  const { found, ask, status, guide, row, gaps, health } = await everyPlace(await driveBrain(t, openRun(0.2)));
  assert.equal(found.still_loading, undefined);
  assert.match(found.stopped_sources, /^Google Drive is loading now\. What came in after Tue, Dec 22, 2026, 10:30 AM may not be here yet\./);
  for (const [place, text] of Object.entries({ ask, status, guide, gaps: JSON.stringify(gaps), row: JSON.stringify(row) })) assert.doesNotMatch(text, UNTRUE, place);
  assert.match(status, /Google Drive is loading now\. What came in after Tuesday, December 22 at 10:30 AM \(2 days ago\) may not be here yet\./);
  assert.doesNotMatch(status, /still loaded until/);
  assert.equal(row.owner_status.sentence, 'Google Drive is loading now. What came in after Tue, Dec 22, 2026, 10:30 AM may not be here yet.');
  assert.equal(row.days_since_ingest, 2, 'a check that only began has not brought anything in');
  assert.equal(health.sources_worst_reason, 'updating');
});

test('a check that hangs does not keep a source alive', async t => {
  const { found, status, guide } = await everyPlace(await driveBrain(t, openRun(9)));
  assert.match(found.stopped_sources, /Nothing that came in after Tue, Dec 22, 2026, 10:30 AM is here/);
  assert.equal(found.still_loading, undefined);
  assert.doesNotMatch(status + guide, /still being checked|still loading|catching up/);
});

test('an expired sign-in is not covered up by a file saved some other way', async t => {
  const f = await driveBrain(t, { status: 'error', reason: 'AUTH_EXPIRED', saved: 1, runs: [
    { ago: 4 * 24, added: 3, error: 'GOOGLE_CONTENT_PENDING' }, { ago: 2, added: 0, seen: 0, error: 'AUTH_EXPIRED' }] });
  const { found, status, guide, row, health } = await everyPlace(f);
  assert.match(found.stopped_sources, /^Google Drive needs you to sign in again\. Nothing that came in after Sun, Dec 20, 2026, 12:30 PM is here\./);
  assert.match(status, /Google Drive needs you to sign in again\. Nothing that came in after Sunday, December 20 at 12:30 PM \(4 days ago\) is here\./);
  assert.match(guide, /Google Drive needs you to sign in again\. Nothing that came in after Sunday, December 20 at 12:30 PM is here\./);
  assert.equal(found.still_loading, undefined);
  assert.match(status, /sign in to Google again/);
  assert.equal(row.owner_status.tier, 'needs_you');
  assert.equal(health.sources_needs_you, 1);
});

test('a first load that never finished says what comes in, not that nothing is there', async t => {
  const f = await driveBrain(t, { status: 'error', reason: 'INGEST_FAILED', last: null, run: { error: 'INGEST_FAILED', failed: 4 } });
  const { found, status, guide, gaps, row } = await everyPlace(f);
  assert.equal(found.stopped_sources, undefined);
  assert.match(found.still_loading, /^Google Drive: new files do come in\. .*The full check is not finished yet: 4 files could not be loaded in the last run\.$/);
  assert.doesNotMatch(JSON.stringify(gaps), /has never completed one, so its contents may be missing entirely/);
  assert.doesNotMatch(status + guide, /nothing (?:has )?loaded yet|stopped loading/);
  assert.notEqual(row.state, 'never_synced');
});

for (const [kind, name, words] of [['gmail', 'gmail', /^Gmail: mail does come in\. The last one was saved /], ['dropbox', 'dropbox', /^Dropbox: new files do come in\. /],
  ['microsoft', 'outlook', /^Microsoft 365: new records do come in\. /], ['whatsapp', 'whatsapp', /^WhatsApp: new messages do come in\. /]]) {
  test(`the same rule holds for ${name}`, async t => {
    const reason = kind === 'dropbox' ? 'DROPBOX_CHECKPOINT_PENDING' : kind === 'gmail' ? 'GMAIL_REFRESH_PENDING' : kind === 'microsoft' ? 'OUTLOOK_REFRESH_PENDING' : 'INGEST_FAILED';
    const f = await driveBrain(t, { kind, name, status: kind === 'microsoft' ? 'pending' : 'error', reason, run: { finished: false } });
    const { found, gaps, ask, status } = await everyPlace(f, name);
    assert.equal(found.stopped_sources, undefined);
    assert.match(found.still_loading, words);
    for (const text of [JSON.stringify(gaps), ask, status]) assert.doesNotMatch(text, /stopped loading|stopped updating|Nothing that came in|is not in the brain|turn it on|too long ago/);
  });
}

test('a source that is on time has no line at all, and a silent bank is not covered up', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('drive', 'drive', { hours: 3 });
  f.source('bank_activity', 'bank_activity', { hours: 9 * 24 });
  await f.save([file('Harbor lease', 'The harbor lease of the sample shop runs until June.')]);
  f.raw('UPDATE sources SET last_ingest_at=? WHERE name=?', iso(3), 'drive');
  f.raw(`INSERT INTO corpus_stats(source,last_ingest_at) VALUES ('bank_activity',?) ON CONFLICT(source) DO UPDATE SET last_ingest_at=excluded.last_ingest_at`, NOW - HOUR);
  const found = await search(f);
  assert.equal(found.stopped_sources, undefined);
  assert.equal(found.still_loading, undefined);
  // The bank list is as old as its slowest bank. One bank that loads proves nothing for the other.
  assert.match(JSON.stringify(found.gaps.filter(gap => gap.source === 'bank_activity')), /last read 9 day\(s\) ago/);
  assert.equal((await freshness(f, 'bank_activity')).days_since_ingest, 9);
});

test('a clock in the future proves nothing', async t => {
  const f = await driveBrain(t, { status: 'error', reason: 'INGEST_FAILED', saved: -48, run: { ago: 5 * 24, error: 'INGEST_FAILED' } });
  assert.match((await search(f)).stopped_sources, /after Sat, Dec 19, 2026, 12:30 PM is here/);
});
