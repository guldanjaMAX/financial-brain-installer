#!/usr/bin/env node
// Offline owner journeys. Exit zero means this smoke passed, never permission
// to ship. Promotion additionally needs the full chain and bound owner proof.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { CREDENTIAL_GUARD_PATH, parseTestCommand, TEST_COMMANDS } from './run-test-chain.mjs';
import { checkoutIdentity, classifyCommand, gateEnvironment, gateSummary, mayRetry, outputDigest } from './gate-policy.mjs';
import { assessReleasePromotion } from '../operations/release-promotion.mjs';
import { killTree } from './run-test-chain-parallel.mjs';

export const OWNER_SMOKE_COMMANDS = Object.freeze([
  'node --test test/owner-smoke-core.test.mjs',
  'node --test test/update-selfcheck.test.mjs',
  'node --test test/mcp-search-contract.test.mjs',
  'node --test test/daily-refresh-selection.test.mjs',
  'node --test test/conf-hide-1117.test.mjs',
]);
export const OWNER_SMOKE_BUDGET_MS = 600_000;
const CLEANUP_RESERVE_MS = 5_000;

export async function runOwnerSmoke({ execute, now = () => performance.now(), commands = OWNER_SMOKE_COMMANDS } = {}) {
  if (!Array.isArray(commands) || !commands.length) throw new Error('smoke commands must be nonempty');
  const started = now();
  const results = [];
  for (const command of commands) {
    const attempts = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      const remaining = OWNER_SMOKE_BUDGET_MS - (now() - started);
      if (remaining <= CLEANUP_RESERVE_MS) break;
      attempts.push(await execute(command, { remaining, attempt }));
      if (!mayRetry(attempts.at(-1))) break;
    }
    if (!attempts.length) break;
    results.push({ command, attempts, ...classifyCommand(command, attempts, []) });
    if (attempts.some(a => a.credentialAttempt) || now() - started >= OWNER_SMOKE_BUDGET_MS) break;
  }
  const gate = gateSummary(results, commands.length);
  const withinBudget = now() - started < OWNER_SMOKE_BUDGET_MS;
  return { schema: 'owner-smoke-v1', certifies: false, promotionReady: false, ...gate,
    ok: gate.ok && withinBudget, withinBudget, budgetMs: OWNER_SMOKE_BUDGET_MS, elapsedMs: now() - started, results };
}

export function createSmokeExecutor(root, home, logs, {
  spawnImpl = spawn, setTimer = setTimeout, clearTimer = clearTimeout, platform = process.platform, stopProcess = killTree,
} = {}) {
  let sequence = 0;
  return (command, { remaining, attempt }) => new Promise(resolveAttempt => {
    const parsed = parseTestCommand(command);
    const log = join(logs, `${++sequence}.attempt-${attempt}.log`);
    const chunks = [];
    let timedOut = false;
    let settled = false;
    const env = gateEnvironment(home);
    const child = spawnImpl(process.execPath, ['--require', CREDENTIAL_GUARD_PATH, ...parsed.args], {
      cwd: root, env,
      stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true, detached: platform !== 'win32',
    });
    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true; clearTimer(timer);
      const output = Buffer.concat(chunks);
      writeFileSync(log, output, { mode: 0o600 });
      resolveAttempt({ code, signal, spawnError: Boolean(error), timedOut, outputSha256: outputDigest(output), log,
        temporaryDirectory: env.TMPDIR,
        credentialAttempt: output.includes(Buffer.from('TEST_CREDENTIAL_HELPER_ATTEMPT')) });
    };
    const timer = setTimer(() => {
      timedOut = true;
      stopProcess(child, { platform });
      // Descendants may retain inherited pipes after the parent exits. A
      // timeout must settle independently of their close event on both OSes.
      child.stdout.destroy(); child.stderr.destroy();
      finish(null, 'SIGKILL');
    }, Math.max(1, remaining - CLEANUP_RESERVE_MS));
    child.stdout.on('data', data => chunks.push(data));
    child.stderr.on('data', data => chunks.push(data));
    child.once('error', error => finish(null, null, error));
    child.once('close', (code, signal) => finish(code, signal));
  });
}

async function main(args) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  if (args.length === 1 && args[0] === '--plan') {
    console.log(JSON.stringify({ certifies: false, budgetMs: OWNER_SMOKE_BUDGET_MS, commands: OWNER_SMOKE_COMMANDS }, null, 2)); return;
  }
  if (args.length && !(args.length === 6 && args[0] === '--promotion' && args[2] === '--control' && args[4] === '--artifact'))
    throw new Error('usage: owner-smoke.mjs [--plan | --promotion private-proof.json --control shipped-control.json --artifact candidate.tgz]');
  const base = join(root, '.lane-scratch'); mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, 'owner-smoke-'));
  const home = join(dir, 'home'); mkdirSync(home, { mode: 0o700 });
  const before = checkoutIdentity(root);
  const smoke = { ...await runOwnerSmoke({ execute: createSmokeExecutor(root, home, dir) }), checkout: checkoutIdentity(root) };
  smoke.checkout.clean = before.clean && smoke.checkout.clean && before.head === smoke.checkout.head;
  let promotion = null;
  if (args.length) {
    const { compareRuns } = await import('../eval/fast-loop/money-compare.mjs');
    const proof = JSON.parse(readFileSync(resolve(args[1]), 'utf8'));
    const identity = JSON.parse(readFileSync(resolve(args[3]), 'utf8'));
    const actualArtifactSha256 = createHash('sha256').update(readFileSync(resolve(args[5]))).digest('hex');
    promotion = assessReleasePromotion({ ...proof, identity, expectedCommands: TEST_COMMANDS, actualArtifactSha256 }, { compareRuns });
    if (!smoke.checkout.clean || smoke.checkout.head !== identity.candidateCommitSha) {
      promotion.ready = false; promotion.blockers.push('SMOKE_CANDIDATE_MISMATCH');
    }
    if (!smoke.ok) { promotion.ready = false; promotion.blockers.push('OWNER_SMOKE_FAILED'); }
  }
  writeFileSync(join(dir, 'receipt.json'), `${JSON.stringify({ smoke, promotion }, null, 2)}\n`, { mode: 0o600 });
  console.log(`owner smoke: ${smoke.ok ? 'PASS' : 'FAIL'} ${smoke.passed}/${smoke.total}; promotion ${promotion?.ready ? 'READY' : 'NOT READY'}; receipt ${join(dir, 'receipt.json')}`);
  if (promotion) console.log(JSON.stringify({ ready: promotion.ready, blockers: promotion.blockers }));
  process.exitCode = smoke.ok && (!promotion || promotion.ready) ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).catch(() => {
  console.error('owner smoke: FAIL (invalid configuration or unreadable proof)'); process.exitCode = 2;
});
