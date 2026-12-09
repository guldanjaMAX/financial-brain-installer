import assert from 'node:assert/strict';
import test from 'node:test';
import { updateFixture } from './fixtures/update-completion-1202.mjs';
import { readApprovedReleaseUpdateCompletion } from '../brain.mjs';
import { openUpdateProgress } from '../operations/update-progress.mjs';
import { runApprovedReleaseUpdate } from '../operations/approved-release-update.mjs';
import { fixture } from './approved-release-update.test.mjs';
import { join } from 'node:path';

test('B4: the new completion reader must not promote an ordinary attention result to passed checks', async t => {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true, answerEdit: payload => ({
    ...payload, evidence_gate: { ...payload.evidence_gate,
      reason: 'The documents do not provide direct evidence of the synthetic payment.' },
  }) } });
  const options = { home: f.root, platform: process.platform, windowsAcl() {}, macAcl() {} };
  f.options.updateProgressOptions = options;
  let completion;
  f.options.reportUpdateCompletion = result => { completion = result; };
  t.mock.method(console, 'log', () => {});
  await f.run();
  assert.ok(f.events.includes('acceptance'), 'real migration, deployment and acceptance orchestration reached');
  assert.ok(f.reports.at(-1).results.some(row => row.name === 'think response contract' && row.status === 'warn'));
  assert.equal(completion.status, 'attention', 'ordinary completion correctly retained its attention result');
  const outcome = readApprovedReleaseUpdateCompletion(f.manifestPath, options);
  t.diagnostic(JSON.stringify({ probe: 'B4', ordinaryCompletion: completion.status, outcome,
    acceptanceReached: true, migrationReached: f.events.includes('migration') }));
  assert.equal(outcome, 'attention', 'the bridge must preserve the ordinary completion outcome');
  const route = fixture(t);
  const readback = route.deps.readback;
  route.deps.readback = async request => ({ ...await readback(request), completion: outcome });
  const emitted = [];
  await assert.rejects(runApprovedReleaseUpdate({ ...route.options, writeFinish: proof => emitted.push(proof) }, route.deps),
    { code: 'APPROVED_RELEASE_ATTENTION' });
  assert.deepEqual(emitted, []);
  assert.equal(route.readJson(join(route.state, 'installed-active-runtime.json')).pending.phase, 'applying');
  route.deps.readback = readback;
  assert.equal((await runApprovedReleaseUpdate(route.options, route.deps)).readback.finished, true);
});

test('an ordinary phase marker cannot stand in for a completion receipt', async t => {
  const f = updateFixture(t);
  const { version } = await import('../package.json', { with: { type: 'json' } }).then(file => file.default);
  const options = { home: f.root, platform: process.platform, windowsAcl() {}, macAcl() {},
    runtimeSha256: '1'.repeat(64), pinManifest: () => ({ target: f.manifestPath, fingerprint: '2'.repeat(64) }) };
  const progress = openUpdateProgress({ ...options, manifestPath: f.manifestPath, version });
  await progress.mark('complete');
  assert.equal(progress.has('complete'), true, 'the inherited phase marker really exists');
  assert.equal(readApprovedReleaseUpdateCompletion(f.manifestPath, options), 'unverified');
  progress.recordCompletion('attention');
  assert.equal(readApprovedReleaseUpdateCompletion(f.manifestPath, options), 'attention');
  progress.recordCompletion('verified');
  assert.equal(readApprovedReleaseUpdateCompletion(f.manifestPath, options), 'verified');
  progress.clearCompletion();
  assert.equal(readApprovedReleaseUpdateCompletion(f.manifestPath, options), 'unverified');
});
