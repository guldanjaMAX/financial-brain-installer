import assert from 'node:assert/strict';
import test from 'node:test';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { acquireBrainLifecycleLock } from '../operations/brain-lifecycle-lock.mjs';
import { runDailyRefresh } from '../operations/daily-refresh-run.mjs';

// The pinned updater already retains its real lease through finish checks.
// Exercise that boundary rather than adding a second scheduling delay.
for (const failedAnswer of [false, true]) test(`daily waits for all update finish checks, including ${failedAnswer ? 'an incomplete' : 'a passing'} answer`, async t => {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
  const lockOptions = { ...f.options.lifecycleLockOptions, manifestPath: f.manifestPath, operation: 'daily-refresh' };
  const boundaries = [], starts = [];
  let wakeDaily, daily;
  const waitForFinish = new Promise(resolve => { wakeDaily = resolve; });
  const assertHeld = boundary => {
    assert.equal(f.state().enabled, true, 'the restored native job is enabled');
    assert.equal(f.transaction(), null, 'exact schedule readback has cleared the recovery fence');
    assert.throws(() => acquireBrainLifecycleLock(lockOptions), { code: 'brain_lifecycle_busy' });
    boundaries.push(boundary);
  };
  f.options.readOwnerFreshness = async () => {
    assertHeld('sources');
    if (!daily) {
      const plan = await f.options.dailyRefreshOptions.planDailyRefresh();
      daily = runDailyRefresh({ plan, platform: 'darwin', home: f.root,
        acquireLock: () => acquireBrainLifecycleLock(lockOptions),
        runSource: async () => { starts.push([...boundaries]); return { status: 'complete' }; },
        readFreshness: async () => ({}), writeReceipt: async () => {},
        now: () => new Date('2026-12-05T19:00:00Z'), lockNow: () => 0,
        sleep: async () => { assert.equal(starts.length, 0); await waitForFinish; },
      });
    }
    return [];
  };
  f.options.selfcheckReaders = { bank: async () => [], sources: async () => [],
    secrets: async () => ['ADMIN_KEY'], claude: async () => ({ present: false }) };
  f.options.selfcheckCheckpointOptions = { directory: f.root + '/selfcheck', macAcl() {}, windowsAcl() {} };
  f.options.answerSelfcheckOptions = { resolveKey: () => crypto.randomUUID(), request: async (_url, init) => {
    const { question } = JSON.parse(init.body);
    assertHeld('answer:' + question);
    assert.equal(starts.length, 0);
    return Response.json({ protocol: 2, checked_at: '2026-12-05T19:00:00.000Z',
      document: question === 1 ? true : null,
      money: [{ question, pass: !failedAnswer, difference: failedAnswer ? 'large' : 'none',
        confidence: 'High', coverage: 'verified' }] });
  } };
  const finishedRead = () => { assertHeld('finished'); return {}; };
  f.options.finishedBrainReaders = { daily: finishedRead, sources: finishedRead, bank: finishedRead, claude: finishedRead };
  f.options.reportUpdateFinish = () => { assertHeld('closing'); assert.equal(starts.length, 0); };
  t.mock.method(console, 'log', () => {});
  try { await f.run(); } finally { wakeDaily(); }
  await daily;
  assert.deepEqual(boundaries.filter(row => row.startsWith('answer:')), Array.from({ length: 10 }, (_, i) => 'answer:' + (i + 1)));
  assert.equal(boundaries.filter(row => row === 'finished').length, 4);
  assert.equal(boundaries.at(-1), 'closing');
  assert.equal(starts.length, 1, 'the real daily runner starts after lease release');
  assert.equal(starts[0].at(-1), 'closing');
});
