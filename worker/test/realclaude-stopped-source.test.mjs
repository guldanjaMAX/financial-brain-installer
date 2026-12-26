// Gmail had stopped two days before. Search showed an old email as the newest one, and only a
// long list of internal checks said so. The owner was never told. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const line = (state, date) => `Gmail ${state}. Nothing that came in after ${date} is here.`;
const mail = { source_type: 'gmail', source_id: 'kick', title: 'Kickoff', occurred_at: '2026-12-21T16:15:00.000Z', date_source: 'gmail_internal',
  content: 'From: Owen Park <owen@foods.invalid>\nDate: 2026-12-21T16:15:00.000Z\nSubject: Kickoff\n\nCan we move the kickoff to January 12? Please send the new scope too.', metadata: { extracted_as: 'gmail' } };

async function brain(t, gmail) {
  const f = await ownerApp(t, { now: NOW });
  f.source('gmail', 'gmail', gmail); f.source('files', 'drive');
  await f.save([mail]);
  // Saving counts as a load. Put the last load back to where this test needs it,
  // and the newest saved mail with it: a mail saved just now would prove that Gmail did not stop.
  f.raw('UPDATE corpus_stats SET last_ingest_at=? WHERE source=?', NOW - gmail.hours * 3_600_000, 'gmail');
  f.raw('UPDATE sources SET last_ingest_at=?, last_complete_sweep_at=? WHERE name=?', new Date(NOW - gmail.hours * 3_600_000).toISOString(), new Date(NOW - gmail.hours * 3_600_000).toISOString(), 'gmail');
  return f;
}

// Late for a day: behind. Silent for three days: it stopped. Both are said first, with the date.
for (const [hours, state, date] of [[38 + 1 / 3, 'is behind', 'Mon, Dec 21, 2026, 8:10 PM'], [80, 'stopped loading', 'Sun, Dec 20, 2026, 2:30 AM']])
test(`search and ask say first that a source ${state}, and since when`, async t => {
  const f = await brain(t, { hours }), LINE = line(state, date);
  for (const query of ['email from Owen Park', 'kickoff scope']) {
    const reply = await f.tool('search', { query });
    assert.equal(JSON.parse(reply).stopped_sources, LINE + ' Tell the owner this with your answer.', query);
    assert.ok(reply.indexOf('stopped_sources') < 5, 'it stands in front of the results');
  }
  assert.ok((await f.tool('ask', { question: 'what scope does owen park want' })).startsWith(LINE));
});

test('a source that is a few hours old says nothing', async t => {
  const f = await brain(t, { hours: 5 });
  assert.equal(JSON.parse(await f.tool('search', { query: 'kickoff scope' })).stopped_sources, undefined);
  assert.doesNotMatch(await f.tool('ask', { question: 'what scope does owen park want' }), /stopped loading/);
});

test('a missing or invalid owner clock cannot suppress the stopped-source warning', async () => {
  const { stoppedSourceLines } = await import('../src/lib/owner-source-status.js');
  const coverage = { sources: [{ name: 'mail', kind: 'gmail', last_ingest_at: '2026-09-20T01:00:00Z' }],
    gaps: [{ type: 'sync_broken', source: 'mail' }] };
  for (const timeZone of [undefined, 'invalid/zone']) {
    const lines = stoppedSourceLines(coverage, { timeZone, now: NOW });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /Sep 20, 2026.*UTC/);
  }
});

test('two folders and two parts of Microsoft are told apart, and one alone keeps its short name', async () => {
  const { stoppedSourceLines } = await import('../src/lib/owner-source-status.js');
  const row = (name, kind, days) => ({ name, kind, last_ingest_at: new Date(NOW - days * 86_400_000).toISOString() });
  const lines = (sources, ...late) => stoppedSourceLines({ sources, gaps: late.map(source => ({ type: 'coverage_stale', source, expected_every_days: 1 })) },
    { timeZone: 'America/Phoenix', now: NOW });
  const since = 'stopped loading. Nothing that came in after Fri, Dec 18, 2026, 10:30 AM is here.';
  assert.deepEqual(lines([row('usb-archive', 'upload', 5), row('work-files', 'upload', 0.1), row('outlook', 'microsoft', 0.1), row('outlook-calendar', 'microsoft', 5)],
    'usb-archive', 'outlook-calendar'), [`Saved files (usb archive) ${since}`, `Microsoft 365 (outlook calendar) ${since}`]);
  assert.deepEqual(lines([row('usb-archive', 'upload', 5), row('mail', 'gmail', 0.1)], 'usb-archive'), [`Saved files ${since}`]);
});

test('a computer that is back on and loading is not called stopped', async t => {
  const f = await brain(t, { hours: 72 });
  f.raw("UPDATE sources SET status='indexing' WHERE name='gmail'");
  f.raw("INSERT INTO sync_runs(run_id,source,lane,started_at) VALUES ('now','gmail','daily',?)", NOW - 120_000);
  const line = 'Gmail is loading now. What came in after Sun, Dec 20, 2026, 10:30 AM may not be here yet.';
  assert.equal(JSON.parse(await f.tool('search', { query: 'kickoff scope' })).stopped_sources, line + ' Tell the owner this with your answer.');
  assert.ok((await f.tool('ask', { question: 'what scope does owen park want' })).startsWith(line));
  // A load that never came back is no load.
  f.raw("UPDATE sync_runs SET started_at=? WHERE run_id='now'", NOW - 7 * 3_600_000);
  assert.match(JSON.parse(await f.tool('search', { query: 'kickoff scope' })).stopped_sources, /^Gmail stopped loading\. Nothing that came in after Sun, Dec 20, 2026/);
});
