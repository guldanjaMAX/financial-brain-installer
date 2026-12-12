import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { runApprovedReleaseUpdate } from '../operations/approved-release-update.mjs';
import { fixture, N } from './approved-release-update.test.mjs';

const exec = promisify(execFile);

for (const exitCode of [1, 24]) {
  test('a real apply child exit ' + exitCode + ' keeps the typed apply failure', async t => {
    const f = fixture(t);
    const marker = join(f.root, 'child-reached.json');
    let observed;
    let applications = 0;
    f.deps.apply = async () => {
      applications++;
      try {
        await exec(process.execPath, ['-e',
          'require("node:fs").writeFileSync(process.argv[1], "reached"); process.exit(Number(process.argv[2]));',
          marker, String(exitCode)], {
          env: { HOME: f.root, BRAIN_NO_WRANGLER_LOGIN: '1' }, timeout: 10_000,
        });
      } catch (error) {
        observed = error;
        throw error;
      }
    };
    let failure;
    try { await runApprovedReleaseUpdate(f.options, f.deps); }
    catch (error) { failure = error; }
    assert.equal(applications, 1);
    assert.equal(readFileSync(marker, 'utf8'), 'reached');
    assert.equal(observed.code, exitCode);
    assert.equal(f.calls.filter(([name]) => name === 'stage').length, 1);
    const state = JSON.parse(readFileSync(join(f.state, 'installed-active-runtime.json')));
    assert.equal(state.pending.phase, 'applying');
    assert.equal(state.active.version, N);
    assert.equal(f.readJson(f.manifestPath).brain.version, N);
    assert.equal(f.calls.filter(([name]) => name === 'readback').length, 0);
    assert.equal(failure?.code, 'APPROVED_RELEASE_APPLY', failure?.name + ': ' + failure?.message);
  });
}

test('typed apply failures keep their existing identity', async t => {
  const f = fixture(t);
  let applications = 0;
  const expected = Object.assign(new Error('synthetic typed failure'), { code: 'APPROVED_RELEASE_RUNTIME' });
  f.deps.apply = async () => { applications++; throw expected; };
  await assert.rejects(runApprovedReleaseUpdate(f.options, f.deps), error => error === expected);
  assert.equal(applications, 1);
});

test('a string spawn failure still maps to the apply boundary', async t => {
  const f = fixture(t);
  let applications = 0;
  f.deps.apply = async () => { applications++; throw Object.assign(new Error('synthetic spawn failure'), { code: 'ENOENT' }); };
  await assert.rejects(runApprovedReleaseUpdate(f.options, f.deps), { code: 'APPROVED_RELEASE_APPLY' });
  assert.equal(applications, 1);
});
