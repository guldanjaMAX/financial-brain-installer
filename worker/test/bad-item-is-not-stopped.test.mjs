// One damaged file closes every load of a folder as an error, so the date of its last clean load
// stands still. The owner then read "stopped loading. If the computer was off, turn it on" and every
// search said that nothing new was here, although new files came in each day. All data is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyBrain, health, NOW } from './owner-status-fixture.mjs';
import { coverageGapReport } from '../src/lib/store-d1.js';
import { stoppedSourceLines } from '../src/lib/owner-source-status.js';
import { unreadInputsReason } from '../src/lib/unread-inputs.js';

const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000, iso = ms => new Date(ms).toISOString();
const unread = reasons => unreadInputsReason({ version: 1, count: 1, reasons, retrying: 0, review: 1 });
// The kinds of run a source leaves behind. A number is how long ago it ended.
const badFile = (ago, more) => ({ ago, docs_added: 0, docs_unchanged: 40, docs_failed: 1, walk_complete: 1, error: 'INGEST_FAILED', refusal_reason: unread({ extraction_failed: 1 }), ...more });
const brokeOff = (ago, more) => ({ ago, docs_added: 0, docs_failed: 0, walk_complete: 0, error: 'INGEST_FAILED', ...more });

/** `good`: days since the last clean load, null for never. `runs`: newest last, as they happened. */
async function owner(t, { name = 'contracts', kind = 'upload', good = 6, runs, ...more }) {
  const f = await emptyBrain(t), last = runs.at(-1);
  f.source(name, kind, good === null ? null : iso(NOW - good * DAY), { created: iso(NOW - 200 * DAY), status: last.error ? 'error' : 'ready', stale: last.error ?? null, ...more });
  runs.forEach(({ ago, ...run }, i) => {
    const row = { run_id: 'run-' + i, source: name, lane: 'daily', started_at: NOW - ago - 5 * MINUTE, finished_at: NOW - ago, metrics_version: 1, ...run }, keys = Object.keys(row);
    f.raw(`INSERT INTO sync_runs(${keys}) VALUES (${keys.map(() => '?')})`, ...Object.values(row));
  });
  const answer = await health(f), coverage = await coverageGapReport(f.env, { includeSources: true, now: NOW });
  return { f, coverage, text: answer.answer, warning: stoppedSourceLines(coverage, { now: NOW, timeZone: 'America/Phoenix' }) };
}

for (const good of [6, null]) test(`a folder read this morning with one damaged file, last clean load ${good ?? 'never'}`, async t => {
  for (const reasons of [{ extraction_failed: 1 }, { timeout: 1 }]) {
    const { text, warning, coverage } = await owner(t, { good, runs: [badFile(26 * HOUR), badFile(HOUR, { docs_added: 1, refusal_reason: unread(reasons) })] });
    assert.match(text, /Files from your computer \(contracts\): last checked for new files today at 11:05 AM\. 1 file could not be fully read: 1 /);
    assert.match(text, /Nothing needs you\.\nNot everything is in yet: 1 file could not be read\./);
    assert.doesNotMatch(text, /stopped loading|too long ago|nothing has loaded yet|turn it on/);
    assert.deepEqual(warning, []);
    assert.ok(coverage.gaps.some(gap => gap.source === 'contracts' && gap.type === 'sync_broken'), 'a search still knows the folder is not whole');
  }
});

test('a folder whose computer went off after the damaged file is still a stopped folder', async t => {
  const two = await owner(t, { runs: [badFile(26 * HOUR)] });
  assert.deepEqual(two.warning, ['Saved files stopped loading. Nothing that came in after Mon, Dec 21, 2026, 10:05 AM is here.']);
  const { text, warning } = await owner(t, { runs: [badFile(5 * DAY)] });
  assert.match(text, /One thing needs you: Files from your computer \(contracts\) stopped loading\. If the computer that loads your Brain was off, turn it on\./);
  assert.match(text, /last checked for new files Thursday, December 17 at 12:05 PM \(5 days ago\)\. That is too long ago/);
  assert.equal(warning.length, 1);
});

test('a run that proves nothing does not make a stopped folder look read', async t => {
  for (const run of [
    brokeOff(HOUR), // It never got through the folder.
    badFile(HOUR, { docs_failed: 3 }), // Two new files could not be saved, which is not a damaged file.
    badFile(HOUR, { docs_unchanged: 0 }), // Not one file could be read.
  ]) {
    const { text, warning } = await owner(t, { runs: [run] });
    assert.match(text, /\(contracts\) stopped loading\./);
    assert.match(warning[0], /after Wed, Dec 16, 2026/);
  }
});

test('a load that stored files and then broke off says only that it is not sure', async t => {
  const { text, warning } = await owner(t, { runs: [brokeOff(HOUR, { docs_added: 3 })] });
  assert.match(text, /last accepted records today at 11:05 AM\. The last check could not confirm that everything came in\. It checks again by itself\./);
  assert.match(text, /Not everything is in yet: Files from your computer \(contracts\) could not be fully checked/);
  assert.deepEqual(warning, []);
});

test('a folder that was loaded once has nothing to stop', async t => {
  const { text, warning } = await owner(t, { good: null, every: null, runs: [badFile(40 * DAY, { docs_added: 9 })] });
  assert.match(text, /last added Thursday, November 12 at 12:05 PM \(40 days ago\)\. New files come in when you add them\. 1 file could not be fully read/);
  assert.match(text, /Nothing needs you\./);
  assert.deepEqual(warning, []);
});
