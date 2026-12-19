import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { endpoint, fixture, release, N, NEXT } from './approved-release-update.test.mjs';
import { runApprovedReleaseUpdate } from '../operations/approved-release-update.mjs';
import * as runtime from '../operations/installed-active-runtime.mjs';
import { localToolEnvironment } from '../doctor.mjs';
import { publicBytes } from '../scripts/check-install-page-version.mjs';
import { evaluateFinishedBrain } from '../operations/finished-brain.mjs';
import { isSetupApprovedReleasePath, runOwnerApprovedReleaseUpdate } from '../scripts/run-approved-release-update.mjs';

const active = { version: N, ok: true, status: 'ok', accepting_documents: true,
  vector_drain_mode: 'active', rollback_write_fence: false };

async function productionAdapter(f, health, onDispatch = () => {}) {
  const subprocesses = [];
  const context = vm.createContext({
    Buffer, URL, console, process: { platform: 'win32', arch: 'x64', execPath: process.execPath,
      env: f.options.environment, argv: [] },
    fetch: async url => {
      const address = String(url);
      if (address === 'https://owner.example.invalid/health') {
        f.calls.push(['production-health', health.status]);
        return new Response(JSON.stringify(health));
      }
      return new Response(await f.deps.read(address));
    },
  });
  const execFile = (file, args, options, done) => {
    subprocesses.push({ file, args, linkedRuntime: lstatSync(f.baseRoot).isSymbolicLink() });
    onDispatch(args);
    if (args.at(-1) === '--version') return done(null, N + '\n', '');
    assert.equal(args[1], '--target-readback');
    // The real evaluator can pass all its checks on previously loaded records
    // while /health says writes are paused; health is absent from its inputs.
    const observed = evaluateFinishedBrain({ corpora: { bank_feed: { not_wanted: true } } }, {
      daily: { plan: { enabled: true, ready: true }, schedule: { installed: true, enabled: true,
        plan_matches_registered_definition: true, registered_runner_usable: true, registered_node_usable: true } },
      sources: { complete: true, sources: [] }, claude: { reachable: true },
    });
    assert.equal(observed.finished, true);
    done(null, JSON.stringify({ finished: observed.finished, completion: 'unverified' }), '');
  };
  const modules = {
    'node:child_process': { execFile },
    'node:fs': { lstatSync },
    'node:path': await import('node:path'),
    'node:url': await import('node:url'),
    // Preserve execFile's special promisify result shape without launching it.
    'node:util': { promisify: fn => (...args) => new Promise((resolve, reject) =>
      fn(...args, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }))) },
    '../doctor.mjs': { localToolEnvironment },
    '../operations/approved-release-update.mjs': { runApprovedReleaseUpdate },
    '../operations/installed-active-runtime.mjs': runtime,
    '../operations/manifest-settings-lock.mjs': await import('../operations/manifest-settings-lock.mjs'),
    '../operations/npm-cli-runtime.mjs': { resolveWindowsPowerShellPath: () => 'fixture-powershell' },
    '../operations/windows-runtime-context.mjs': { verifyWindowsRuntime: () => 'verified' },
    './check-install-page-version.mjs': { publicBytes },
  };
  const path = new URL('../scripts/run-approved-release-update.mjs', import.meta.url);
  const module = new vm.SourceTextModule(readFileSync(path, 'utf8'), { context,
    initializeImportMeta(meta) { meta.url = path.href; } });
  await module.link(async specifier => {
    assert.ok(modules[specifier], 'only explicit local/host boundaries may be linked');
    const names = Object.keys(modules[specifier]);
    return new vm.SyntheticModule(names, function () {
      for (const name of names) this.setExport(name, modules[specifier][name]);
    }, { context });
  });
  await module.evaluate();
  return { run: () => module.namespace.runSetupApprovedReleaseUpdate(f.options), subprocesses };
}

test('B1: current reopen must not finish while the real health adapter observes a paused Worker', async t => {
  const f = fixture(t);
  f.controls.channel = release(N);
  const adapter = await productionAdapter(f, { ...active, ok: false,
    status: 'paused-for-upgrade', accepting_documents: false, vector_drain_mode: 'paused-for-upgrade' });
  await assert.rejects(adapter.run(), { code: 'APPROVED_RELEASE_HEALTH' });
  assert.ok(f.calls.some(([kind]) => kind === 'production-health'), 'production health parsing reached');
  assert.equal(adapter.subprocesses.length, 0, 'paused health must keep Setup incomplete');
  const healthy = await productionAdapter(f, active);
  const outcome = await healthy.run();
  assert.equal(healthy.subprocesses.length, 2, 'healthy control reaches both executable readbacks');
  assert.equal(outcome.status, 'current');
  assert.equal(outcome.readback.finished, true);
});

test('B2: changing the Setup marker after download must stop before archive publication and target launch', async t => {
  const f = fixture(t);
  const read = f.deps.read;
  f.deps.read = async (url, limit) => {
    const bytes = await read(url, limit);
    if (url.endsWith('.tgz')) writeFileSync(f.marker, 'Financial Brain Setup altered');
    return bytes;
  };
  let outcome;
  try { outcome = await runApprovedReleaseUpdate(f.options, f.deps); }
  catch (error) { outcome = { code: error.code }; }
  let resolverCode;
  try { runtime.resolveInstalledActiveRuntime(f.options); } catch (error) { resolverCode = error.code; }
  assert.ok(f.calls.some(([name]) => name === 'download'), 'download decision and marker change reached');
  console.log(JSON.stringify({ probe: 'B2', status: outcome.status,
    stages: f.calls.filter(([name]) => name === 'stage').length,
    updates: f.calls.filter(([name]) => name === 'update').length, resolverCode,
    remoteMigrations: f.readJson(f.remote).migrations }));
  assert.equal(f.calls.filter(([name]) => ['stage', 'update'].includes(name)).length, 0,
    'owner proof must still be valid before mutation');
  assert.equal(outcome.code, 'APPROVED_RELEASE_OWNER');
  assert.equal(resolverCode, 'APPROVED_RELEASE_OWNER');
  assert.ok(readdirSync(f.state).every(name => !name.endsWith('.tgz')), 'the archive was not published');
});

test('B2b: a Setup runtime changed into a symlink during channel selection must not reach executable readback', async t => {
  const f = fixture(t);
  f.controls.channel = release(N);
  const read = f.deps.read;
  f.deps.read = async (url, limit) => {
    const bytes = await read(url, limit);
    if (url === endpoint) {
      renameSync(f.baseRoot, f.baseRoot + '-saved');
      symlinkSync(f.baseRoot + '-saved', f.baseRoot, 'junction');
    }
    return bytes;
  };
  const adapter = await productionAdapter(f, active);
  await assert.rejects(adapter.run(), { code: 'APPROVED_RELEASE_OWNER' });
  assert.ok(f.calls.some(([kind]) => kind === 'select'), 'selection and filesystem change reached');
  const unsafeLaunches = adapter.subprocesses.filter(call => call.linkedRuntime).length;
  console.log(JSON.stringify({ probe: 'B2b', unsafeExecutableDispatches: unsafeLaunches,
    nativeCommandsExecuted: 0 }));
  assert.equal(unsafeLaunches, 0, 'fresh runtime path proof is required before executable dispatch');
});

test('B3: a non-Setup Brain in a numbered directory must keep the ordinary owner update route', async t => {
  const f = fixture(t);
  rmSync(f.marker);
  rmSync(f.creation);
  const selected = isSetupApprovedReleasePath(f.manifestPath, f.options.environment);
  let ownerCode;
  try { await runOwnerApprovedReleaseUpdate(f.options, f.deps); } catch (error) { ownerCode = error.code; }
  assert.equal(ownerCode, 'APPROVED_RELEASE_OWNER', 'wrong route reaches the real owner rejection');
  console.log(JSON.stringify({ probe: 'B3', setupRouteSelected: selected, ownerCode,
    channelRequests: f.calls.filter(([kind]) => kind === 'select').length }));
  assert.equal(selected, false, 'a directory name alone is not Setup provenance');
  assert.ok(f.calls.every(([kind]) => kind !== 'select'));
});

test('missing or conflicting health fields do not pass current readback', async t => {
  for (const health of [
    ...Object.keys(active).map(key => ({ ...active, [key]: undefined })),
    { ...active, version_mismatch: true },
    { ...active, configured_version: '0.4.35' },
    { ...active, vector_drain_mode: 'paused-for-upgrade' },
    { ...active, rollback_write_fence: true },
  ]) {
    const f = fixture(t);
    f.controls.channel = release(N);
    const adapter = await productionAdapter(f, health);
    await assert.rejects(adapter.run(), { code: 'APPROVED_RELEASE_HEALTH' });
    assert.equal(adapter.subprocesses.length, 0);
  }
});

test('the adapter renews proof between its two executable readbacks', async t => {
  const f = fixture(t);
  f.controls.channel = release(N);
  const adapter = await productionAdapter(f, active, args => {
    assert.equal(args.at(-1), '--version');
    writeFileSync(f.marker, 'Financial Brain Setup altered');
  });
  await assert.rejects(adapter.run(), { code: 'APPROVED_RELEASE_OWNER' });
  assert.equal(adapter.subprocesses.length, 1, 'the first readback ran before the marker changed');
});

test('a changed staged tree cannot be launched after the applying checkpoint', async t => {
  const f = fixture(t);
  f.deps.afterCheckpoint = async phase => {
    if (phase === 'applying') writeFileSync(join(f.versioned(NEXT), 'brain.mjs'), '// changed after staging');
  };
  await assert.rejects(runApprovedReleaseUpdate(f.options, f.deps), { code: 'APPROVED_RELEASE_RUNTIME' });
  assert.ok(f.calls.some(([kind]) => kind === 'stage'));
  assert.ok(f.calls.every(([kind]) => kind !== 'update'));
});

test('Finish and promotion require the same staged runtime after the verified checkpoint', async t => {
  const f = fixture(t);
  const emitted = [];
  f.deps.afterCheckpoint = async phase => {
    if (phase === 'verified') writeFileSync(join(f.versioned(NEXT), 'brain.mjs'), '// changed after readback');
  };
  await assert.rejects(runApprovedReleaseUpdate({ ...f.options, writeFinish: proof => emitted.push(proof) }, f.deps),
    { code: 'APPROVED_RELEASE_RUNTIME' });
  assert.equal(f.readJson(f.remote).migrations, 1);
  assert.equal(f.readJson(join(f.state, 'installed-active-runtime.json')).active.version, N);
  assert.deepEqual(emitted, []);
});

test('a previously verified Setup owner with damaged local provenance stays fail-closed', async t => {
  const f = fixture(t);
  writeFileSync(f.marker, 'Financial Brain Setup altered');
  assert.equal(isSetupApprovedReleasePath(f.manifestPath, f.options.environment), true, 'creation receipt still binds');
  await assert.rejects(runOwnerApprovedReleaseUpdate(f.options, f.deps), { code: 'APPROVED_RELEASE_OWNER' });
  writeFileSync(f.marker, 'Financial Brain Setup ' + N);
  await runApprovedReleaseUpdate(f.options, f.deps);
  rmSync(f.marker);
  rmSync(f.creation);
  assert.equal(isSetupApprovedReleasePath(f.manifestPath, f.options.environment), true, 'active state still binds');
  f.calls.length = 0;
  await assert.rejects(runOwnerApprovedReleaseUpdate(f.options, f.deps), { code: 'APPROVED_RELEASE_OWNER' });
  assert.deepEqual(f.calls, []);
});

test('saved Setup provenance still selects the guarded path when the manifest identity changed', async t => {
  const f = fixture(t);
  rmSync(f.marker);
  const owner = f.readJson(f.manifestPath);
  owner.infrastructure.cloudflare.d1_database_id = 'changed-owner';
  writeFileSync(f.manifestPath, JSON.stringify(owner));
  assert.equal(isSetupApprovedReleasePath(f.manifestPath, f.options.environment), true);
  await assert.rejects(runOwnerApprovedReleaseUpdate(f.options, f.deps), { code: 'APPROVED_RELEASE_OWNER' });
  assert.deepEqual(f.calls, []);
});
