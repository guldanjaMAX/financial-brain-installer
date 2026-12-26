// One damaged file or email closes every load of a folder or mailbox as an error, so the date of its
// last clean load stands still. The owner then read "stopped loading. If the computer was off, turn it on" and every
// search said that nothing new was here, although new ones came in each day. All data is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyBrain, health, NOW } from './owner-status-fixture.mjs';
import { coverageGapReport } from '../src/lib/store-d1.js';
import { lateSourceLines, stoppedSourceLines } from '../src/lib/owner-source-status.js';
import { localCloudWaitingReason } from '../src/lib/local-cloud-waiting.js';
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
  return { f, coverage, text: answer.answer, warning: stoppedSourceLines(coverage, { now: NOW, timeZone: 'America/Phoenix' }), open: lateSourceLines(coverage, { now: NOW, timeZone: 'America/Phoenix' }).open };
}

for (const good of [6, null]) test(`a folder read this morning with one damaged file, last clean load ${good ?? 'never'}`, async t => {
  for (const reasons of [{ extraction_failed: 1 }, { timeout: 1 }]) {
    const { text, warning, coverage } = await owner(t, { good, runs: [badFile(26 * HOUR), badFile(HOUR, { docs_added: 1, refusal_reason: unread(reasons) })] });
    assert.match(text, /Files from your computer \(contracts\) is up to date\. Last checked for new files today at 11:05 AM\. 1 file could not be fully read: 1 /);
    assert.match(text, /Nothing needs you\.\nNot everything is in yet: 1 file could not be read\./);
    assert.doesNotMatch(text, /stopped loading|too long ago|nothing has loaded yet|turn it on/);
    assert.deepEqual(warning, []);
    assert.ok(coverage.gaps.some(gap => gap.source === 'contracts' && gap.type === 'sync_broken'), 'a search still knows the folder is not whole');
  }
});

// OneDrive and iCloud keep some files online only. The loader then never calls its walk complete.
const partlyOnline = (ago, { bounded = false, ...more } = {}) => badFile(ago, { walk_complete: 0,
  refusal_reason: unreadInputsReason({ version: 1, count: 1, reasons: { extraction_failed: 1 }, retrying: 0, review: 1 }, localCloudWaitingReason({ files: 2, bounded })), ...more });

test('a folder read this morning with one damaged file and two files that are only online', async t => {
  const { text, warning } = await owner(t, { runs: [partlyOnline(26 * HOUR), partlyOnline(HOUR)] });
  assert.match(text, /Files from your computer \(contracts\) is up to date\. Last checked for new files today at 11:05 AM\. 1 file could not be fully read: 1 .*2 files are only online and not on your computer yet\./);
  assert.match(text, /Nothing needs you\./);
  assert.doesNotMatch(text, /stopped loading|too long ago|turn it on/);
  assert.deepEqual(warning, []);
});

test('files that are only online do not hide a folder that really stopped', async t => {
  for (const run of [
    partlyOnline(5 * DAY), // The computer went off after that.
    partlyOnline(HOUR, { bounded: true }), // It gave up partway through the folder.
    partlyOnline(HOUR, { docs_unchanged: 0 }), // Not one file could be read.
  ]) {
    const { text, warning } = await owner(t, { runs: [run] });
    assert.match(text, /\(contracts\) stopped loading\./);
    assert.equal(warning.length, 1);
  }
});

test('a folder whose computer went off after the damaged file is still a stopped folder', async t => {
  const one = await owner(t, { runs: [badFile(26 * HOUR)] });
  assert.deepEqual(one.warning, []);
  assert.match(one.text, /\(contracts\) is up to date\. Last checked for new files yesterday at 10:05 AM\./);
  const two = await owner(t, { runs: [badFile(38 * HOUR)] });
  assert.deepEqual(two.warning, ['Saved files is behind. Nothing that came in after Sun, Dec 20, 2026, 10:05 PM is here.']);
  assert.match(two.text, /\(contracts\) is behind\. Nothing that came in after Sunday, December 20 at 10:05 PM \(2 days ago\) is here\./);
  const { text, warning } = await owner(t, { runs: [badFile(5 * DAY)] });
  assert.match(text, /One thing needs you: Files from your computer \(contracts\) stopped loading\. If the computer that loads your Brain was off, turn it on\./);
  assert.match(text, /\(contracts\) stopped loading\. Nothing that came in after Thursday, December 17 at 12:05 PM \(5 days ago\) is here\./);
  assert.match(warning[0], /^Saved files stopped loading\. Nothing that came in after Thu, Dec 17, 2026, 12:05 PM is here\.$/);
  assert.equal(warning.length, 1);
});

test('a run that proves nothing does not make a stopped folder look read', async t => {
  for (const run of [
    brokeOff(HOUR), // It never got through the folder.
    badFile(HOUR, { docs_unchanged: 0 }), // Not one file could be read.
  ]) {
    const { text, warning } = await owner(t, { runs: [run] });
    assert.match(text, /\(contracts\) stopped loading\./);
    assert.match(warning[0], /after Wed, Dec 16, 2026/);
  }
});

// The same with files that are only online: the walk stays open, and the folder was read to its end all the same.
for (const run of [badFile(HOUR, { docs_failed: 3 }), partlyOnline(HOUR, { docs_failed: 3 })]) test(`a run to the end that could not save two new files is no whole check, and the folder did not stop, walk ${run.walk_complete}`, async t => {
  const { text, warning, open } = await owner(t, { runs: [run] });
  assert.match(text, /\(contracts\) is still being checked\. The last check ran today at 11:05 AM\. The full check is not finished yet: 3 files could not be loaded in the last run\./);
  assert.match(text, /The last full check, from beginning to end, was Wednesday, December 16 at 12:05 PM \(6 days ago\)\./);
  assert.doesNotMatch(text, /stopped loading|up to date|turn it on/);
  assert.deepEqual(warning, []);
  assert.match(open[0], /^Saved files is still being checked\. .* 3 files could not be loaded in the last run\.$/);
});

test('a load that stored files and then broke off says only that it is not sure', async t => {
  const { text, warning } = await owner(t, { runs: [brokeOff(HOUR, { docs_added: 3 })] });
  assert.match(text, /\(contracts\) is still being checked\. The last check ran today at 11:05 AM\. The full check is not finished yet, so some files may still be missing\./);
  assert.match(text, /Not everything is in yet: Files from your computer \(contracts\) is not fully checked yet/);
  assert.deepEqual(warning, []);
});

test('a folder that was loaded once has nothing to stop', async t => {
  const { text, warning } = await owner(t, { good: null, every: null, runs: [badFile(40 * DAY, { docs_added: 9 })] });
  assert.match(text, /last added Thursday, November 12 at 12:05 PM \(40 days ago\)\. New files come in when you add them\. 1 file could not be fully read/);
  assert.match(text, /Nothing needs you\./);
  assert.deepEqual(warning, []);
});

// What the Gmail loader leaves behind: five tries of the bad email, then it is set aside for good.
const retrying = (ago, more) => brokeOff(ago, { docs_added: 1, docs_failed: 1, ...more });
const setAside = (ago, more) => brokeOff(ago, { walk_complete: 1, docs_unchanged: 1, ...more });

for (const [name, kind, label, runs] of [
  ['gmail', 'gmail', 'Gmail', [retrying(26 * HOUR), retrying(HOUR)]],
  ['gmail', 'gmail', 'Gmail', [setAside(26 * HOUR), brokeOff(2 * HOUR, { docs_added: 4 }), setAside(HOUR)]],
  ['imap', 'imap', 'Email', [setAside(HOUR, { docs_added: 12, docs_failed: 1 })]],
]) test(`${label} with one email that cannot be read, ${runs.at(-1).walk_complete ? 'read to the end' : 'still trying'}`, async t => {
  const { text, warning, coverage } = await owner(t, { name, kind, good: 9, runs });
  assert.match(text, runs.at(-1).walk_complete ? new RegExp(`${label}: the last check could not confirm that everything came in\\. It checks again by itself\\. Last checked for new emails today at 11:05 AM\\.`)
    : /Gmail is still being checked\. The last check ran today at 11:05 AM\. The full check is not finished yet: 1 email could not be loaded in the last run\./);
  assert.match(text, new RegExp(`Nothing needs you\\.\nNot everything is in yet: ${label} ${runs.at(-1).walk_complete ? 'could not be fully checked' : 'is not fully checked yet'}\\.`));
  assert.doesNotMatch(text, /stopped loading|too long ago|up to date/);
  assert.deepEqual(warning, []);
  assert.ok(coverage.gaps.some(gap => gap.source === name && gap.type === 'sync_broken'), 'a search still knows the mailbox is not whole');
});

test('a mailbox that takes no mail in is still a stopped mailbox', async t => {
  for (const run of [
    brokeOff(HOUR, { error: 'NETWORK_UNREACHABLE' }),
    setAside(HOUR, { docs_failed: 12, docs_unchanged: 0 }), // Every email is refused.
    setAside(5 * DAY), // Read to the end once, and then the computer went off.
  ]) {
    const { text, warning } = await owner(t, { name: 'gmail', kind: 'gmail', good: 9, runs: [run] });
    assert.match(text, /Gmail stopped loading\./);
    assert.match(warning[0], run.ago === HOUR ? /after Sun, Dec 13, 2026/ : /after Thu, Dec 17, 2026/);
  }
  const signIn = await owner(t, { name: 'gmail', kind: 'gmail', good: 9, runs: [setAside(26 * HOUR), brokeOff(HOUR, { error: 'AUTH_EXPIRED' })] });
  assert.match(signIn.text, /One thing needs you: sign in to Google again/);
  assert.equal(signIn.warning.length, 1);
});
