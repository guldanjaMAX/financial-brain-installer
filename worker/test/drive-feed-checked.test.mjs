// Drive had read every new change a minute ago and 53 files came in. Old files still waited, so no
// whole load had finished for months, and the owner read "Google Drive stopped loading". What the
// owner reads must follow the last run that read Google's change list to its end. All data is invented.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ask, emptyBrain, health, NOW } from './owner-status-fixture.mjs';
import { coverageGapReport, freshnessReport } from '../src/lib/store-d1.js';
import { stoppedSourceLines } from '../src/lib/owner-source-status.js';
import { phoneGuide } from '../src/lib/phone-guide.js';

const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000, iso = ms => new Date(ms).toISOString();
const evidence = ({ caught = true, only = false, auth = false, reasons = only ? { removal_hold: 1 } : { removal_hold: 7, unknown: 2 } } = {}) => ({ version: 2,
  operation_class: 'drive_changes_check', error_class: only ? 'file_attention' : auth ? 'auth' : 'unknown',
  retry_state: only || auth ? 'owner_action' : 'unknown', reason_counts: reasons, feed_caught_up: caught, retained_old_count: 0 });
// The kinds of run a Drive leaves behind. A number is how long ago it ended.
const caughtUp = (ago, more) => ({ ago, ...evidenceRun(evidence(more)), failed: more?.only ? 0 : 2 });
const failedEarly = ago => ({ ago, ...evidenceRun(evidence({ caught: false })), added: 0 });
const savedPlace = (ago, added = 40) => ({ ago, added, failed: 0, error: null, proof: null });
const evidenceRun = proof => ({ added: 53, failed: 2, error: 'INGEST_FAILED', proof });

/** `good`: days since the last whole load, null for never. `runs`: newest last, as they happened. */
async function drive(t, { good, runs, status, stale, retired = false } = {}) {
  const f = await emptyBrain(t), last = runs.at(-1);
  f.source('drive', 'drive', good === null ? null : iso(NOW - good * DAY), { created: iso(NOW - 200 * DAY),
    status: status ?? (last?.error ? 'error' : 'ready'), stale: stale !== undefined ? stale : last?.error ?? 'DRIVE_CHECKPOINT_PENDING' });
  runs.forEach((run, i) => f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,metrics_version,files_seen,docs_added,docs_failed,error,failure_evidence)
    VALUES (?,'drive','incremental',?,?,0,1,80,?,?,?,?)`, 'run-' + i, NOW - run.ago - 5 * MINUTE, run.open ? null : NOW - run.ago, run.added, run.failed, run.error, run.proof && JSON.stringify(run.proof)));
  if (retired) f.raw("INSERT INTO source_events(source_name,event,at,detail) VALUES ('drive','retired',?,'x')", iso(NOW - DAY));
  const answer = await health(f), text = answer.owner_report?.text ?? JSON.stringify(answer);
  const coverage = await coverageGapReport(f.env, { includeSources: true, now: NOW });
  return { f, text, warning: stoppedSourceLines(coverage, { now: NOW, timeZone: 'America/Phoenix' }), coverage,
    phone: await phoneGuide(f.env, { about: 'load_now', name: 'Google Drive' }, { origin: 'https://brain.invalid', now: NOW, fetchImpl: async () => { throw Error('offline'); } }) };
}

for (const good of [123, 10, 2, null]) test(`caught up a minute ago, last whole load ${good ?? 'never'}`, async t => {
  const { text, warning, coverage, phone } = await drive(t, { good, runs: [caughtUp(MINUTE)] });
  assert.match(text, /Google Drive is still being checked\. The last check ran today at 12:04 PM\. The full check is not finished yet: 2 files could not be loaded in the last run\./);
  assert.match(text, /Last checked today at 12:04 PM\./);
  assert.match(text, /Nothing needs you\./);
  assert.match(text, /Not everything is in yet: Google Drive is not fully checked yet/);
  assert.doesNotMatch(text, /stopped loading|too long ago|nothing has loaded yet|Last check unknown/);
  assert.deepEqual(warning, []);
  assert.ok(coverage.gaps.some(gap => gap.source === 'drive' && gap.type === 'sync_broken'), 'a search still knows Drive is not whole');
  assert.match(phone, /Google Drive is still being checked\. The last check ran Tuesday, December 22 at 12:04 PM\. The full check is not finished yet: 2 files could not be loaded in the last run\./);
  assert.doesNotMatch(phone, /Newer records may be missing|August/);
});

test('one run that fails early does not bring the old date back', async t => {
  const { text, warning, phone } = await drive(t, { good: 123, runs: [failedEarly(3 * DAY), caughtUp(20 * HOUR), failedEarly(5 * HOUR), failedEarly(MINUTE)] });
  assert.match(text, /Google Drive: the last try did not finish\. What came in after yesterday at 4:05 PM may not be here yet\. It tries again by itself\./);
  assert.match(text, /Nothing needs you\./);
  assert.match(text, /Not everything is in yet: Google Drive did not finish its last try/);
  assert.doesNotMatch(text, /stopped loading|still loading|August/);
  assert.deepEqual(warning, []);
  assert.match(phone, /Google Drive: the last try did not finish\. What came in after Monday, December 21 at 4:05 PM may not be here yet\./);
  assert.doesNotMatch(phone, /August/);
});

test('failing for 25 hours warns a search, with the true time', async t => {
  const { text, warning } = await drive(t, { good: 123, runs: [caughtUp(25 * HOUR), failedEarly(MINUTE)] });
  assert.deepEqual(warning, ['Google Drive: the last try did not finish. What came in after Mon, Dec 21, 2026, 11:05 AM may not be here yet. It tries again by itself.']);
  assert.match(text, /Google Drive: the last try did not finish\. What came in after yesterday at 11:05 AM may not be here yet\. It tries again by itself\./);
});

test('failing for more than three days is a stopped Drive, with the true time', async t => {
  const { text, warning } = await drive(t, { good: 123, runs: [caughtUp(5 * DAY), failedEarly(4 * DAY), failedEarly(2 * DAY), failedEarly(MINUTE)] });
  assert.match(text, /One thing needs you: Google Drive stopped loading\. If the computer that loads your Brain was off, turn it on\./);
  assert.match(text, /Google Drive stopped loading\. Nothing that came in after Thursday, December 17 at 12:05 PM \(5 days ago\) is here\./);
  assert.deepEqual(warning, ['Google Drive stopped loading. Nothing that came in after Thu, Dec 17, 2026, 12:05 PM is here.']);
});

test('no run at all for five days is a stopped Drive, with the true time', async t => {
  const { text, warning } = await drive(t, { good: null, runs: [caughtUp(5 * DAY)] });
  assert.match(text, /One thing needs you: Google Drive stopped loading\./);
  assert.match(text, /December 17 at 12:05 PM/);
  assert.equal(warning.length, 1);
});

test('a Drive that never read the list to its end stays stopped', async t => {
  const { text, warning } = await drive(t, { good: 10, runs: [failedEarly(2 * DAY), failedEarly(MINUTE)] });
  assert.match(text, /Google Drive stopped loading\./);
  assert.match(warning[0], /Sat, Dec 12, 2026/);
});

test('a first load that stored files last night and fails once today is not stopped', async t => {
  const { text, warning } = await drive(t, { good: null, runs: [savedPlace(2 * DAY), savedPlace(16 * HOUR), failedEarly(MINUTE)] });
  assert.match(text, /Google Drive: the last try did not finish\. What came in after yesterday at 8:05 PM may not be here yet\. It tries again by itself\. The first full load is not finished\./);
  assert.doesNotMatch(text, /stopped loading|nothing has loaded yet|last checked for new files/);
  assert.deepEqual(warning, []);
  // A saved place without one stored file proves nothing.
  const empty = await drive(t, { good: 10, runs: [savedPlace(16 * HOUR, 0), failedEarly(MINUTE)] });
  assert.match(empty.text, /Google Drive stopped loading\./);
});

test('while a new run is open, searches do not call Drive stopped', async t => {
  const { text, warning } = await drive(t, { good: 123, status: 'indexing', stale: null, runs: [caughtUp(20 * HOUR), { ...failedEarly(0), open: true, error: null, proof: null }] });
  assert.deepEqual(warning, []);
  assert.match(text, /Google Drive is loading now\. What came in after yesterday at 4:05 PM may not be here yet\./);
});

test('a later whole load wins, and a retired Drive is not brought back', async t => {
  const { f, text } = await drive(t, { good: 0.5, runs: [caughtUp(2 * DAY), failedEarly(MINUTE)] });
  assert.match(text, /Google Drive: the last try did not finish\. What came in after today at 12:05 AM may not be here yet\./);
  assert.equal((await freshnessReport(f.env, { now: NOW })).sources.find(row => row.name === 'drive').feed_checked_at, undefined);
  const old = await drive(t, { good: 123, runs: [caughtUp(3 * DAY)], retired: true });
  assert.deepEqual(old.warning, []);
  assert.doesNotMatch(old.text, /stopped loading/);
});

test('what needs the owner is still said: a refused connection and a needed sign-in', async t => {
  const refused = await drive(t, { good: 10, runs: [caughtUp(MINUTE, { auth: true })] });
  assert.doesNotMatch(refused.text, /Nothing needs you/);
  assert.match(refused.text, /The full check is not finished yet: 2 files could not be loaded in the last run\. The rest needs a repair first\./);
  assert.match(refused.text, /One thing needs you: Google Drive needs a repair/);
  const signIn = await drive(t, { good: 10, stale: 'AUTH_EXPIRED', runs: [caughtUp(20 * HOUR), { ...failedEarly(MINUTE), error: 'AUTH_EXPIRED' }] });
  assert.match(signIn.text, /One thing needs you: sign in to Google again/);
});

test('files that could not be loaded are still counted while the rest is calm', async t => {
  const { text } = await drive(t, { good: 10, runs: [caughtUp(MINUTE)] });
  assert.match(text, /2 files could not be loaded in the last run\./);
  assert.match(text, /2 files could not be read/);
});

for (const good of [5, null]) test(`deleted files that wait to be settled ask nothing, last whole load ${good ?? 'never'}`, async t => {
  const { text, warning, phone } = await drive(t, { good, runs: [caughtUp(MINUTE, { only: true })] });
  const words = '1 file was deleted in Google Drive, or is no longer shared with you or chosen for your Brain. Your Brain keeps its copy. You do not have to do anything.';
  assert.ok(text.includes(`Google Drive is up to date. Last checked for new files today at 12:04 PM. ${words}`), text);
  assert.match(text, /Nothing needs you\./);
  assert.doesNotMatch(text, /stopped loading|needs a look/);
  assert.ok(phone.includes(`Google Drive is up to date. Last checked for new files Tuesday, December 22 at 12:04 PM. ${words}`), phone);
  assert.deepEqual(warning, []);
});

test('a run that ends early while a deleted file waits is an unfinished try, not a repair', async t => {
  const early = (ago, reasons = { removal_hold: 1 }) => ({ ...failedEarly(ago), error: 'SAFETY_REVIEW_REQUIRED', proof: evidence({ caught: false, reasons }) });
  const { text, warning, phone } = await drive(t, { good: 10, runs: [caughtUp(20 * HOUR), early(MINUTE)] });
  assert.match(text, /Google Drive: the last try did not finish\. What came in after yesterday at 4:05 PM may not be here yet\. It tries again by itself\./);
  assert.match(text, /Nothing needs you\./);
  assert.match(phone, /Google Drive: the last try did not finish\. What came in after Monday, December 21 at 4:05 PM may not be here yet\. It tries again by itself\./);
  assert.deepEqual(warning, []);
  const old = await drive(t, { good: 10, runs: [caughtUp(5 * DAY), early(MINUTE)] });
  assert.match(old.text, /One thing needs you: Google Drive stopped loading\./);
  const open = await drive(t, { good: 10, runs: [caughtUp(20 * HOUR), early(MINUTE, { removal_hold: 1, identity_review: 1 })] });
  assert.match(open.text, /One thing needs you: Google Drive needs a repair/);
});

test('a deleted file beside something that needs a look does not hide it', async t => {
  const { text } = await drive(t, { good: 5, runs: [caughtUp(MINUTE, { only: true, reasons: { removal_hold: 1, identity_review: 1 } })] });
  assert.match(text, /One thing needs you: Google Drive needs a look/);
});

test('the lookup finds the newest hit among the last 2,000 runs and survives a broken row', async t => {
  const f = await emptyBrain(t);
  f.source('drive', 'drive', null, { status: 'error', stale: 'INGEST_FAILED' });
  f.raw(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2500)
    INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,metrics_version,error,failure_evidence)
    SELECT 'early-'||i,'drive','incremental',?-i*60000,?-i*60000+1,1,'INGEST_FAILED',? FROM n`, NOW, NOW, JSON.stringify(evidence({ caught: false })));
  const read = async () => (await coverageGapReport(f.env, { includeSources: true, now: NOW })).sources.find(row => row.name === 'drive').feed_checked_at;
  const proof = JSON.stringify(evidence());
  f.raw("UPDATE sync_runs SET failure_evidence=? WHERE run_id='early-2400'", proof);
  assert.equal(await read(), undefined);
  f.raw("UPDATE sync_runs SET failure_evidence=? WHERE run_id IN ('early-1900','early-1950')", proof);
  assert.equal(await read(), iso(NOW - 1900 * MINUTE + 1));
  f.raw("UPDATE sync_runs SET failure_evidence='not json' WHERE run_id='early-1'");
  assert.equal(await read(), iso(NOW - 1900 * MINUTE + 1));
});

test('the search reply carries no false line, and the ask reply neither', async t => {
  const { f } = await drive(t, { good: 123, runs: [caughtUp(20 * HOUR), failedEarly(MINUTE)] });
  f.document('drive', 'lease', { title: 'Lease' });
  assert.doesNotMatch(JSON.stringify(await ask(f, 'what does the lease say')), /stopped loading/);
});
