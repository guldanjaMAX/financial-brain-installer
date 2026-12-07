import assert from 'node:assert/strict';
import test from 'node:test';
import { runTestCommands } from '../scripts/run-test-chain.mjs';
import { gateEnvironment, outputDigest } from '../scripts/gate-policy.mjs';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordHelpCheckup, runSupportSend } from '../support-send.mjs';
import { CURRENT_VERSION } from './helpers/package-version.mjs';

const command = 'node test/fixtures/test-chain-runner/fail-seven.mjs';
const output = 'synthetic standing failure\n';
const digest = outputDigest(output);
const entry = { command, reason: 'Synthetic reproducible fixture defect; never an owner-answer exception.',
  outputSha256: digest, code: 7 };
const logger = { error() {} };

test('gate homes and environments never inherit desktop credential configuration', () => {
  const source = { HOME: '/desktop', USERPROFILE: '/desktop', NODE_OPTIONS: '--unsafe-desktop-preload',
    CLOUDFLARE_API_TOKEN: 'synthetic', GOOGLE_APPLICATION_CREDENTIALS: '/desktop/credential-file',
    PATH: '/usr/bin:/bin', npm_config_cache: '/private/verified-cache' };
  const base = fileURLToPath(new URL('../.lane-scratch/', import.meta.url));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(base, 'gate-env-'));
  try {
    const env = gateEnvironment(home, source);
    assert.equal(env.HOME, realpathSync(home));
    assert.equal(env.USERPROFILE, realpathSync(home));
    assert.equal(env.TMPDIR, realpathSync(env.TMPDIR), 'temp is canonical, never the macOS /tmp alias');
    const fromHome = relative(realpathSync(home), env.TMPDIR);
    assert.ok(fromHome.startsWith('..' + sep) || isAbsolute(fromHome), 'private temp stays outside the Git-owned home');
    assert.equal(env.TMP, env.TMPDIR);
    assert.equal(env.TEMP, env.TMPDIR);
    assert.equal(env.BRAIN_NO_WRANGLER_LOGIN, '1');
    assert.equal(env.npm_config_cache, source.npm_config_cache);
    for (const key of ['NODE_OPTIONS', 'CLOUDFLARE_API_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS']) assert.equal(key in env, false);
    assert.equal(source.HOME, '/desktop');
    rmSync(env.TMPDIR, { recursive: true, force: true });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('a reason is mandatory and owner safety suites cannot be quarantined', () => {
  let calls = 0;
  const spawnSyncImpl = () => { calls++; return { status: 7, stdout: output }; };
  assert.throws(() => runTestCommands({ commands: [command], quarantine: [{ ...entry, reason: '' }], spawnSyncImpl }), /quarantine/);
  const unsafe = 'node worker/test/money-query.test.mjs';
  assert.throws(() => runTestCommands({ commands: [unsafe], quarantine: [{ ...entry, command: unsafe }], spawnSyncImpl }), /quarantine/);
  assert.equal(calls, 0, 'configuration was rejected before any test could be hidden');
});

test('the gate temp environment reaches a real Help preview without storing it in Git', async () => {
  const base = fileURLToPath(new URL('../.lane-scratch/', import.meta.url));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(base, 'help-env-'));
  let env, requests = 0;
  const now = () => Date.parse('2026-12-04T12:00:00Z');
  try {
    env = gateEnvironment(home);
    const options = { temp: env.TMPDIR, now, productVersion: CURRENT_VERSION, platform: 'darwin',
      readJournal: () => '', write() {}, fetch() { requests++; assert.fail('preview must not send'); } };
    assert.ok(recordHelpCheckup({ productVersion: CURRENT_VERSION, completed: true,
      checks: [{ name: 'Node', status: 'ok' }], sources: [] }, options), 'the real checkup write decision was reached');
    const note = await runSupportSend({ prepare: true, reply_to: 'owner@example.invalid' }, options);
    assert.equal(note.status, 'prepared', 'the real Help preview decision was reached');
    assert.match(note.review, /Nothing has been sent/);
    assert.equal(requests, 0);
  } finally {
    if (env) rmSync(env.TMPDIR, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('an exact quarantined failure is classified, executed and never becomes release ready', () => {
  let calls = 0;
  const result = runTestCommands({ commands: [command], quarantine: [entry], logger,
    spawnSyncImpl() { calls++; return { status: 7, stdout: output, stderr: '' }; } });
  assert.equal(calls, 1, 'the failure decision was reached');
  assert.equal(result.ok, true);
  assert.equal(result.quarantined.length, 1);
  assert.equal(result.passed, 0);
  assert.equal(result.releaseReady, false);
});

test('a new failure in the same quarantined command still blocks', () => {
  let calls = 0;
  const result = runTestCommands({ commands: [command], quarantine: [entry], logger,
    spawnSyncImpl() { calls++; return { status: 7, stdout: output + 'new assertion\n' }; } });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.quarantined.length, 0);
});

test('one failed attempt gets exactly one retry and both results are retained', () => {
  let calls = 0;
  const result = runTestCommands({ commands: [command], retryOnce: true, logger,
    spawnSyncImpl() { calls++; return { status: calls === 1 ? 7 : 0, stdout: output }; } });
  assert.equal(calls, 2);
  assert.equal(result.ok, true);
  assert.equal(result.flakes.length, 1);
  assert.deepEqual(result.results[0].attempts.map(a => a.code), [7, 0]);
});

test('a persistent failure is retried once, never indefinitely', () => {
  let calls = 0;
  const result = runTestCommands({ commands: [command], retryOnce: true, logger,
    spawnSyncImpl() { calls++; return { status: 7, stdout: output }; } });
  assert.equal(calls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
});

for (const mode of ['quarantined', 'unlisted', 'flake']) test(`parallel CLI executes and logs ${mode} through real children`, () => {
  const base = fileURLToPath(new URL('../.lane-scratch/', import.meta.url));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(base, 'parallel-gate-'));
  try {
    for (const name of ['scripts', 'ci', 'test', 'scratch', 'home']) mkdirSync(join(root, name));
    const command = 'node test/a.test.mjs';
    writeFileSync(join(root, 'scripts/run-test-chain.mjs'), `
      export {parseTestCommand, isolatedTestEnvironment, CREDENTIAL_GUARD_PATH} from ${JSON.stringify(new URL('../scripts/run-test-chain.mjs', import.meta.url).href)};
      export const TEST_COMMANDS = [${JSON.stringify(command)}];\n`);
    const counter = join(root, 'calls');
    writeFileSync(join(root, 'test/a.test.mjs'), `
      import {appendFileSync,readFileSync} from 'node:fs';
      appendFileSync(${JSON.stringify(counter)},'x');
      const n=readFileSync(${JSON.stringify(counter)},'utf8').length;
      if (${mode === 'flake' ? 'n===1' : 'true'}) { process.stderr.write('standing synthetic failure\\n'); process.exitCode=7; }\n`);
    writeFileSync(join(root, 'ci/test-quarantine.json'), JSON.stringify({ schema: 'test-quarantine-v1', entries: mode === 'quarantined'
      ? [{ command, code: 7, outputSha256: outputDigest('', 'standing synthetic failure\n'),
        reason: 'Synthetic deterministic runner fixture, reviewed only for this probe.' }] : [] }));
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/run-test-chain-parallel.mjs', import.meta.url)),
      '--root', root, '--workers', '1', '--scratch', join(root, 'scratch'), '--out', join(root, 'out')], {
      env: { ...process.env, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), BRAIN_NO_WRANGLER_LOGIN: '1' },
      encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(readFileSync(counter, 'utf8'), 'xx', 'both real decision points were reached');
    assert.equal(child.status, mode === 'unlisted' ? 1 : 0, child.stderr);
    const receipt = JSON.parse(readFileSync(join(root, 'out/results.json'), 'utf8'));
    assert.equal(receipt.results[0].attempts.length, 2);
    assert.equal(receipt.results[0].outcome, mode === 'quarantined' ? 'quarantined' : mode === 'unlisted' ? 'fail' : 'pass');
    assert.equal(receipt.releaseReady, false);
    for (const attempt of receipt.results[0].attempts) assert.ok(readFileSync(attempt.log, 'utf8').length || mode === 'flake');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
