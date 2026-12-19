import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { feature, fixture, LATER, N, NEXT, release, writeFiles } from './approved-release-update.test.mjs';

const runFeature = reason => feature('../operations/approved-release-update.mjs', 'runApprovedReleaseUpdate', reason);
const setupFeature = reason => feature('../scripts/run-approved-release-update.mjs', 'runSetupApprovedReleaseUpdate', reason);
const resolveFeature = reason => feature('../operations/installed-active-runtime.mjs', 'resolveInstalledActiveRuntime', reason);
const record = f => join(f.state, 'installed-active-runtime.json');
const save = (path, value) => writeFileSync(path, JSON.stringify(value));

if (process.argv[2] === 'interrupt') {
  const [, , , root, boundary] = process.argv;
  const f = fixture(null, root);
  const run = await setupFeature('C6 has no Setup Finish producer at ' + boundary);
  const interrupt = () => {
    process.stderr.write(JSON.stringify({ interruptedAt: boundary }) + '\n', () => process.exit(97));
  };
  if (boundary === 'migration') f.deps.apply = () => {
    save(f.remote, { version: N, paused: true, complete: false, migrations: 0,
      plan: ['relocate-installer-receipt', 'migrate'] });
    return new Promise(interrupt);
  };
  f.deps.afterCheckpoint = phase => {
    if (phase === boundary) return new Promise(interrupt);
  };
  await run({ ...f.options, writeFinish: result => console.log(JSON.stringify(result)) }, f.deps);
  process.exit(0);
}

test('the Setup adapter selects the same transaction consumed by the owner route', async t => {
  const f = fixture(t);
  const setup = await feature('../scripts/run-approved-release-update.mjs', 'runSetupApprovedReleaseUpdate',
    'C6 has no Setup adapter to drive the owner update transaction before Finish');
  const owner = await feature('../scripts/run-approved-release-update.mjs', 'runOwnerApprovedReleaseUpdate',
    'C6 owner update does not drive the selected transaction');
  const first = await setup(f.options, f.deps);
  assert.equal(first.status, 'updated');
  assert.equal(first.readback.finished, true);
  assert.equal(first.runtime.cli, join(f.versioned(NEXT), 'brain.mjs'));
  f.controls.channel = f.controls.releases[1];
  const second = await owner({ ...f.options, base: undefined }, f.deps);
  assert.equal(second.versions.worker, LATER);
  const repeated = await setup(f.options, f.deps);
  assert.equal(repeated.status, 'current');
  assert.equal(repeated.runtime.cli, second.runtime.cli);
  assert.deepEqual(f.calls.filter(([name]) => name === 'update').map(([, version]) => version), [NEXT, LATER]);
});

test('the runtime resolver uses the exact Setup root, then the owner-selected versioned root', async t => {
  const f = fixture(t);
  const next = f.controls.releases[0], later = f.controls.releases[1];
  writeFiles(f.versioned(LATER), later.files);
  writeFiles(join(f.options.environment.LOCALAPPDATA, 'something', 'FinancialBrainClient', '0436', 'package'), next.files);
  const resolveActive = await resolveFeature('C6 has no owner-bound runtime resolver for Setup and versioned roots');
  assert.equal(resolveActive(f.options).cli, join(f.baseRoot, 'brain.mjs'));
  const run = await runFeature('C6 cannot publish a verified active-runtime identity');
  const result = await run(f.options, f.deps);
  assert.equal(resolveActive(f.options).cli, result.runtime.cli);
  assert.equal(resolveActive(f.options).version, NEXT);
  assert.equal(resolveActive({ ...f.options, base: undefined }).cli, join(f.versioned(NEXT), 'brain.mjs'));
});

const invalidOwner = [
  ['altered marker', f => writeFileSync(f.marker, 'Financial Brain Setup 0.4.36 altered')],
  ['wrong manifest path', f => { f.options.manifestPath = join(f.root, 'brain.manifest.json'); }],
  ['wrong Setup creation identity', f => {
    const owner = f.readJson(f.manifestPath);
    owner.infrastructure.cloudflare.d1_database_id = 'another-db';
    save(f.manifestPath, owner);
  }],
  ['hardlinked Setup marker', f => linkSync(f.marker, join(f.setup, 'marker-copy'))],
  ['symlinked Setup package', f => {
    const decoy = join(f.root, 'package-decoy');
    renameSync(f.baseRoot, decoy);
    symlinkSync(decoy, f.baseRoot, 'junction');
  }],
  ['hardlinked base launcher', f => linkSync(join(f.baseRoot, 'brain.mjs'), join(f.root, 'hardlinked-launcher'))],
  ['forged base version', f => save(join(f.baseRoot, 'package.json'), { name: 'brain-installer', version: NEXT })],
];
for (const [name, invalidate] of invalidOwner) {
  test(name + ' cannot launch or write', async t => {
    const f = fixture(t);
    invalidate(f);
    const before = [readFileSync(f.manifestPath), readFileSync(f.remote)];
    const run = await runFeature('C6 has no Finish transaction that stops before writes for ' + name);
    await assert.rejects(run(f.options, f.deps), { code: 'APPROVED_RELEASE_OWNER' });
    assert.deepEqual(f.calls, []);
    assert.equal(lstatSync(record(f), { throwIfNoEntry: false }), undefined);
    assert.deepEqual([readFileSync(f.manifestPath), readFileSync(f.remote)], before);
  });
}

for (const name of ['another owner', 'link in active tree', 'forged active version', 'hardlinked state']) {
  test(name + ' cannot reuse or overwrite the authoritative versioned runtime', async t => {
    const f = fixture(t);
    const run = await runFeature('C6 has no bound versioned runtime receipt for ' + name);
    await run(f.options, f.deps);
    const state = readFileSync(record(f));
    if (name === 'another owner') {
      const owner = f.readJson(f.manifestPath);
      owner.infrastructure.cloudflare.d1_database_id = 'another-db';
      save(f.manifestPath, owner);
    }
    if (name === 'link in active tree') linkSync(join(f.versioned(NEXT), 'brain.mjs'), join(f.root, 'active-link'));
    if (name === 'forged active version') save(join(f.versioned(NEXT), 'package.json'), { name: 'brain-installer', version: LATER });
    if (name === 'hardlinked state') linkSync(record(f), join(f.root, 'state-link'));
    f.calls.length = 0;
    await assert.rejects(run(f.options, f.deps), { code: 'APPROVED_RELEASE_OWNER' });
    assert.deepEqual(f.calls, []);
    assert.deepEqual(readFileSync(record(f)), state);
    assert.equal(f.readJson(f.remote).migrations, 1);
  });
}

test('a forged target stamp cannot authorize an existing prefix', async t => {
  const f = fixture(t);
  const run = await runFeature('C6 has no verified target receipt check before the ordinary update');
  const fake = f.controls.releases[1];
  const target = f.controls.channel;
  writeFiles(f.versioned(NEXT), fake.files);
  writeFileSync(join(dirname(dirname(f.versioned(NEXT))), '.brain-package-sha256'), target.feed.installer.sha256);
  await assert.rejects(run(f.options, f.deps), { code: 'APPROVED_RELEASE_RUNTIME' });
  assert.ok(f.calls.some(([name]) => name === 'download'));
  assert.ok(!f.calls.some(([name]) => ['stage', 'update', 'readback'].includes(name)));
  assert.equal(f.readJson(f.remote).migrations, 0);
});

test('a target revocation after staging stops before mutation', async t => {
  const f = fixture(t);
  const run = await runFeature('C6 has no immutable target revalidation at the mutation boundary');
  const stage = f.deps.stage;
  f.deps.stage = async request => {
    await stage(request);
    f.controls.channel.tag.draft = true;
  };
  await assert.rejects(run(f.options, f.deps), { code: 'APPROVED_RELEASE_IMMUTABLE' });
  assert.ok(f.calls.some(([name]) => name === 'stage'));
  assert.ok(!f.calls.some(([name]) => name === 'update'));
  assert.equal(f.readJson(f.remote).migrations, 0);
});

test('Finish waits for exact readback even after the ordinary updater exits successfully', async t => {
  const f = fixture(t);
  const run = await runFeature('C6 has no Finish gate on structured exact readback');
  const readback = f.deps.readback;
  f.deps.readback = async request => ({ ...await readback(request), finished: false });
  await assert.rejects(run(f.options, f.deps), { code: 'APPROVED_RELEASE_READBACK' });
  const checkpoint = f.readJson(record(f));
  assert.equal(checkpoint.active.version, N);
  assert.equal(checkpoint.pending.phase, 'applying');
  assert.equal(f.readJson(f.remote).migrations, 1);
  f.deps.readback = readback;
  assert.equal((await run(f.options, f.deps)).status, 'updated');
  assert.equal(f.readJson(f.remote).migrations, 1);
});

for (const [boundary, checkpoint] of [
  ['downloaded', 'downloaded'], ['staged', 'staged'], ['applying', 'applying'], ['migration', 'applying'], ['verified', 'verified'],
]) {
  test('process death at ' + boundary + ' keeps Finish incomplete and recovers forward', async t => {
    const f = fixture(t);
    const run = await setupFeature('C6 has no persisted Finish recovery for process death at ' + boundary);
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'interrupt', f.root, boundary],
      { encoding: 'utf8', timeout: 45_000, windowsHide: true });
    assert.equal(child.status, 97, child.stderr + child.stdout);
    assert.deepEqual(JSON.parse(child.stderr), { interruptedAt: boundary });
    assert.equal(child.stdout, '', 'the Setup adapter must publish no Finish result before verification');
    const saved = f.readJson(record(f));
    assert.equal(saved.active.version, N);
    assert.equal(saved.pending.phase, checkpoint);
    assert.equal(saved.pending.target.release, NEXT);
    if (boundary === 'migration') assert.deepEqual(f.readJson(f.remote).plan, ['relocate-installer-receipt', 'migrate']);
    if (boundary === 'verified') assert.equal(f.readJson(f.remote).migrations, 1);
    f.controls.channel = f.controls.releases[1];
    const emitted = [];
    const result = await run({ ...f.options, writeFinish: proof => emitted.push(proof) }, f.deps);
    assert.equal(result.versions.worker, NEXT);
    assert.equal(result.readback.finished, true);
    assert.deepEqual(emitted, [result], 'the same adapter publishes one Finish result after recovery');
    assert.equal(f.readJson(f.remote).migrations, 1);
    assert.equal(f.readJson(record(f)).pending, null);
    assert.ok(!f.calls.some(([name]) => name === 'select'), 'recovery does not reselect the channel');
    if (boundary === 'verified') assert.ok(!f.calls.some(([name]) => name === 'update'));
  });
}

function embeddedSetup(t) {
  const f = fixture(t);
  const initial = release(LATER), target = release('0.4.72');
  writeFiles(f.baseRoot, initial.files);
  const manifest = f.readJson(f.manifestPath);
  manifest.brain.version = LATER;
  save(f.manifestPath, manifest);
  save(f.remote, { version: LATER, complete: true, migrations: 0 });
  const finish = join(f.setup, 'SETUP-FINISHED.json');
  save(finish, { schema: 1, hostname: manifest.brain.domain, identity: f.readJson(f.creation).identity });
  const { base, ...options } = f.options;
  const pin = { ...base, version: LATER, runtimeSha256: initial.feed.runtime_identity.runtime_payload_sha256 };
  target.feed.eligibility.eligible_from.windows = [LATER];
  const windows = { ...target.feed, update_url: 'https://financialbrain.ai/update/existing/agent.md' };
  const root = { ...release('0.4.51').feed, platform_releases: { 'windows-x64': windows } };
  delete root.eligibility.windows_setup_update_contract;
  f.controls.channel = { feed: root };
  f.controls.releases = [target];
  return { f, options, pin, root, windows, finish };
}

test('ordinary owner uses the finished embedded pin with no base argument and never falls back to root', async t => {
  const { f, options, pin, root, windows, finish } = embeddedSetup(t);
  const { runOwnerApprovedReleaseUpdate: update } = await import('../scripts/run-approved-release-update.mjs');
  const { readActiveRuntimeState, publishActiveRuntimeState, readApprovedUpdateOwner } =
    await import('../operations/installed-active-runtime.mjs');
  assert.equal(Object.hasOwn(options, 'base'), false);
  const run = () => update(options, f.deps);
  await assert.rejects(run, { code: 'APPROVED_RELEASE_OWNER' });
  const input = { ...options, base: pin };
  publishActiveRuntimeState(readApprovedUpdateOwner(input), readActiveRuntimeState(input).state, () => {});
  const bytes = readFileSync(record(f));
  renameSync(finish, finish + '.bak');
  await assert.rejects(run, { code: 'APPROVED_RELEASE_OWNER' });
  renameSync(finish + '.bak', finish);
  assert.deepEqual(f.calls, []);
  for (const [change, code] of [
    [{ available: false }, 'UNAPPROVED'], [{ schema_version: 0 }, 'METADATA'],
    [{ platform_releases: {} }, 'METADATA'],
    [{ platform_releases: { 'windows-x64': { ...windows, update_url: root.update_url } } }, 'METADATA'],
  ]) {
    f.controls.channel.feed = { ...root, ...change };
    await assert.rejects(run, { code: 'APPROVED_RELEASE_' + code });
    assert.deepEqual(f.calls.splice(0).map(([name]) => name), ['select']);
    assert.deepEqual(readFileSync(record(f)), bytes);
  }
  f.controls.channel.feed = root;
  assert.equal((await run()).status, 'updated');
  assert.equal((await run()).status, 'current');
  assert.deepEqual(f.calls.filter(([name]) => name === 'update'), [['update', windows.release]]);
});

test('verified Finish seeds once from the external pin and preserves interrupted delivery', async t => {
  const { f, options, pin, root, windows } = embeddedSetup(t);
  const { seedSetupActiveRuntime, runOwnerApprovedReleaseUpdate: update } =
    await import('../scripts/run-approved-release-update.mjs');
  const seed = base => seedSetupActiveRuntime({ ...options, base });
  assert.throws(() => seed({ ...pin, runtimeSha256: '0'.repeat(64) }), { code: 'APPROVED_RELEASE_OWNER' });
  assert.equal(lstatSync(record(f), { throwIfNoEntry: false }), undefined);
  seed(pin);
  const state = f.readJson(record(f));
  assert.deepEqual(state.base, { layout: 'setup', ...pin });
  assert.deepEqual(state.active, state.base);
  assert.equal(state.schemaVersion, 1);
  assert.equal(state.pending, null);
  const inode = lstatSync(record(f)).ino;
  seed(pin);
  assert.equal(lstatSync(record(f)).ino, inode);
  const run = () => update(options, f.deps);
  f.deps.afterCheckpoint = phase => { if (phase === 'staged') throw new Error('interrupt'); };
  await assert.rejects(run, /interrupt/u);
  const recovery = readFileSync(record(f));
  seed(pin);
  assert.deepEqual(readFileSync(record(f)), recovery);
  f.calls.length = 0;
  delete root.platform_releases;
  assert.equal((await run()).versions.cli, windows.release);
  assert.ok(!f.calls.some(([name]) => name === 'select'));
  assert.equal(f.readJson(record(f)).pending, null);
});
