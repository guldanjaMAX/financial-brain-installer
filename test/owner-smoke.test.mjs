import assert from 'node:assert/strict';
import test from 'node:test';
import { runOwnerSmoke, createSmokeExecutor, OWNER_SMOKE_BUDGET_MS, OWNER_SMOKE_COMMANDS } from '../scripts/owner-smoke.mjs';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { killTree } from '../scripts/run-test-chain-parallel.mjs';

const pass = { code: 0, signal: null, outputSha256: 'a'.repeat(64) };
test('the full smoke executes every fixed owner journey and cannot authorize promotion', async () => {
  const seen = [];
  const result = await runOwnerSmoke({ now: () => 100, execute: async command => { seen.push(command); return pass; } });
  assert.deepEqual(seen, OWNER_SMOKE_COMMANDS);
  assert.equal(result.ok, true);
  assert.equal(result.certifies, false);
  assert.equal(result.promotionReady, false);
});

test('the shared ten minute budget includes retries and unrun journeys cannot go green', async () => {
  let clock = 100, calls = 0;
  const result = await runOwnerSmoke({ now: () => clock, execute: async (_command, { remaining }) => {
    calls++;
    assert.equal(remaining, OWNER_SMOKE_BUDGET_MS);
    clock += OWNER_SMOKE_BUDGET_MS;
    return pass;
  } });
  assert.equal(calls, 1, 'a real planned journey reached the deadline decision');
  assert.equal(result.complete, false);
  assert.equal(result.ok, false);
});

test('one retry records both outcomes and cannot be mistaken for a clean release', async () => {
  let calls = 0;
  const result = await runOwnerSmoke({ commands: [OWNER_SMOKE_COMMANDS[0]], now: () => 100,
    execute: async () => ({ ...pass, code: ++calls === 1 ? 1 : 0 }) });
  assert.equal(calls, 2);
  assert.equal(result.flakes.length, 1);
  assert.equal(result.releaseReady, false);
});

test('a credential tripwire stops immediately even if the child reports zero', async () => {
  let calls = 0;
  const result = await runOwnerSmoke({ now: () => 100, execute: async () => {
    calls++; return { ...pass, credentialAttempt: true };
  } });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
});

test('an empty smoke plan is a configuration error', async () => {
  await assert.rejects(runOwnerSmoke({ commands: [], execute: async () => assert.fail('no decision possible') }), /nonempty/);
});

test('a Windows timeout settles even when a descendant keeps the child pipes open', async () => {
  const base = fileURLToPath(new URL('../.lane-scratch/', import.meta.url));
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(base, 'smoke-timeout-'));
  let launched = 0, killed = 0, callback, destroyed = 0, treeKills = 0;
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter(),
    kill() { assert.fail('successful process-tree termination needs no parent-only fallback'); } });
  child.stdout.destroy = child.stderr.destroy = () => { destroyed++; };
  try {
    const execute = createSmokeExecutor(root, join(root, 'home'), root, {
      platform: 'win32', spawnImpl() { launched++; return child; },
      stopProcess(value, options) {
        killed++;
        killTree(value, { ...options, spawnSyncImpl(command, args, config) {
          treeKills++;
          assert.equal(command, 'taskkill');
          assert.deepEqual(args, ['/PID', '12345', '/T', '/F']);
          assert.equal(config.timeout, 5000);
          return { status: 0 };
        } });
      },
      setTimer(fn) { callback = fn; return 1; }, clearTimer() {},
    });
    const pending = execute(OWNER_SMOKE_COMMANDS[0], { remaining: OWNER_SMOKE_BUDGET_MS, attempt: 1 });
    callback();
    assert.equal(launched, 1, 'the real executor reached its child boundary');
    assert.equal(killed, 1, 'the timeout reached its termination decision');
    assert.equal(treeKills, 1, 'the Windows tree termination decision was reached');
    const result = await Promise.race([pending, Promise.resolve('still waiting for descendant pipes')]);
    assert.notEqual(result, 'still waiting for descendant pipes');
    assert.equal(result.timedOut, true);
    assert.equal(destroyed, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
