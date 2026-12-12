import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, N, NEXT } from './approved-release-update.test.mjs';
import { runSetupApprovedReleaseUpdate } from '../scripts/run-approved-release-update.mjs';
import { assertSetupUpdateApplication, verifySetupUpdateProof } from '../operations/installed-active-runtime.mjs';

const adapter = fileURLToPath(new URL('../scripts/run-approved-release-update.mjs', import.meta.url));
const preload = new URL('./fixtures/code24-evidence-preload.mjs', import.meta.url);
const code = 'APPROVED_RELEASE_INCOMPLETE';

function cli(f, args, extraEnvironment, expectedCode = code, stderr = '') {
  const result = spawnSync(process.execPath, ['--import', preload.href, adapter, ...args], {
    env: { ...f.options.environment, SystemRoot: process.env.SystemRoot, ...extraEnvironment },
    encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, stderr);
  assert.deepEqual(JSON.parse(result.stdout), { schemaVersion: 1, status: 'incomplete', code: expectedCode });
}

function receipt(f, expected) {
  const folder = join(f.options.environment.LOCALAPPDATA, 'FinancialBrainSetup');
  const journal = readFileSync(join(folder, 'approved-release-incomplete.jsonl'), 'utf8');
  const sidecar = readFileSync(join(folder, 'approved-release-incomplete.json'), 'utf8');
  const body = { schemaVersion: 1, code, diagnostic: 24, ...expected };
  assert.equal(journal, JSON.stringify(body) + '\n');
  assert.deepEqual(JSON.parse(sidecar), body);
}

test('the pending runtime resolver names its guard and preserves the CLI receipt', async t => {
  const f = fixture(t);
  f.deps.afterCheckpoint = phase => {
    if (phase !== 'applying') return;
    cli(f, ['--resolve', f.manifestPath, f.base.runDirectory, N, f.base.runtimeSha256], {
      BRAIN_SETUP_UPDATE_STEP: 'update-before-finish',
      BRAIN_SETUP_UPDATE_CHECKPOINT: 'staged',
    });
    receipt(f, { adapterMode: '--resolve', setupStep: 'update-before-finish', lastCheckpoint: 'staged',
      pendingPhase: 'applying', ownerVersion: N, activeRuntimeVersion: N, site: 'guarded-resolver' });
  };
  await runSetupApprovedReleaseUpdate(f.options, f.deps);
});

test('the apply check names its guard when the dispatcher requests the wrong CLI', async t => {
  const f = fixture(t);
  f.deps.apply = async () => assertSetupUpdateApplication(f.options, join(f.root, 'wrong.mjs'));
  await assert.rejects(runSetupApprovedReleaseUpdate(f.options, f.deps), { code });
  receipt(f, { adapterMode: 'apply', setupStep: 'update-before-finish', lastCheckpoint: 'applying',
    pendingPhase: 'applying', ownerVersion: N, activeRuntimeVersion: N, site: 'apply-check' });
});

test('the adapter receives the apply guard across the child boundary and writes one record', async t => {
  const f = fixture(t);
  f.deps.afterCheckpoint = phase => {
    if (phase !== 'applying') return;
    cli(f, ['--finish-before-first-load', f.manifestPath, f.base.runDirectory, N, f.base.runtimeSha256], {
      CODE24_TEST_APPLY: '1',
    }, 'APPROVED_RELEASE_APPLY', '{"schemaVersion":1,"phase":"applying"}\n');
    receipt(f, { adapterMode: 'apply', setupStep: 'update-before-finish', lastCheckpoint: 'applying',
      pendingPhase: 'applying', ownerVersion: N, activeRuntimeVersion: N, site: 'apply-check',
      causeCode: 'APPLY_GUARD', childExit: 1,
      stderrTail: [`Setup update apply check: {"pendingPhase":"applying","ownerVersion":"${N}","activeRuntimeVersion":"${N}"}`] });
  };
  await runSetupApprovedReleaseUpdate(f.options, f.deps);
});

test('the proof path names the resolver it shares with --resolve', async t => {
  const f = fixture(t);
  f.deps.afterCheckpoint = phase => {
    if (phase !== 'verified') return;
    assert.throws(() => verifySetupUpdateProof({ ...f.options, setupStep: 'finish-checks' }, null, join(f.root, 'unused.mjs')), { code });
    receipt(f, { adapterMode: 'proof', setupStep: 'finish-checks', lastCheckpoint: 'verified', pendingPhase: 'verified',
      ownerVersion: NEXT, activeRuntimeVersion: N, site: 'guarded-resolver' });
  };
  await runSetupApprovedReleaseUpdate(f.options, f.deps);
});

test('an unavailable evidence directory preserves the adapter failure receipt', async t => {
  const f = fixture(t);
  writeFileSync(join(f.options.environment.LOCALAPPDATA, 'FinancialBrainSetup'), 'unavailable');
  f.deps.afterCheckpoint = phase => {
    if (phase === 'applying') cli(f, ['--resolve', f.manifestPath, f.base.runDirectory, N, f.base.runtimeSha256]);
  };
  await runSetupApprovedReleaseUpdate(f.options, f.deps);
});

test('an untyped adapter failure names the CLI fallback and excludes raw inputs', async t => {
  const f = fixture(t);
  await runSetupApprovedReleaseUpdate(f.options, f.deps);
  cli(f, ['--target-readback', f.manifestPath, 'completed'], {
    BRAIN_SETUP_UPDATE_STEP: 'host.example.invalid',
    BRAIN_SETUP_UPDATE_CHECKPOINT: 'synthetic-secret',
  });
  receipt(f, { adapterMode: 'fallback', setupStep: null, lastCheckpoint: null, pendingPhase: null,
    ownerVersion: NEXT, activeRuntimeVersion: NEXT, site: 'cli-fallback' });
});
