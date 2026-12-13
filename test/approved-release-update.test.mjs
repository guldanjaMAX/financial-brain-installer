import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { deriveUpdateRuntimePayloadSha256 } from '../operations/update-preview.mjs';
import { createRuntimeIdentityReceipt, runtimeIdentityReceiptBytes } from '../scripts/runtime-identity-receipt.mjs';
import { rememberInstalledManifest } from '../operations/installed-manifest.mjs';
import { installerDigest } from '../operations/installer-session.mjs';

import { CURRENT_VERSION, PREVIOUS_VERSION } from './helpers/package-version.mjs';

const scheme = 'brain.runtime-payload.sha256.v1';
export const N = '0.4.36', NEXT = PREVIOUS_VERSION, LATER = CURRENT_VERSION;
export const endpoint = 'https://financialbrain.ai/update/manifest.json';
const releaseRoot = 'https://github.com/guldanjaMAX/financial-brain-installer/releases/download';
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value));

export async function feature(path, name, reason) {
  const module = await import(path).catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes(path.split('/').at(-1))) throw error;
    assert.fail(reason);
  });
  assert.equal(typeof module[name], 'function', reason);
  return module[name];
}

function packageFiles(version) {
  return {
    'package.json': json({ name: 'brain-installer', version }),
    'brain.mjs': Buffer.from('throw new Error("fixture must not launch outside the process adapter");\n'),
    'components/brain-mcp.mjs': Buffer.from('export {};\n'),
    'operations/daily-refresh-run.mjs': Buffer.from('export {};\n'),
    'scripts/run-approved-release-update.mjs': Buffer.from('export {};\n'),
  };
}

function rows(files) {
  return Object.entries(files).map(([path, bytes]) => ({ path, bytes: bytes.length, sha256: sha(bytes) }));
}

function archive(files) {
  const blocks = [];
  for (const [path, content] of Object.entries(files)) {
    const header = Buffer.alloc(512);
    header.write('package/' + path);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(content.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('00000000000\0', 136);
    header.fill(32, 148, 156);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    const checksum = header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0');
    header.write(checksum + '\0 ', 148);
    blocks.push(header, content, Buffer.alloc((512 - content.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

export function release(version, packedVersion = version) {
  const files = packageFiles(packedVersion);
  const bytes = archive(files);
  const filename = 'brain-installer-' + version;
  const url = releaseRoot + '/v' + version + '/' + filename;
  const identityArgs = { sourceSha: 'a'.repeat(40), packageVersion: version, packageFilename: filename + '.tgz',
    packageBytes: bytes.length, packageFileCount: Object.keys(files).length,
    packageSha256: sha(bytes), identityScheme: scheme, runtimePayloadSha256: deriveUpdateRuntimePayloadSha256(rows(files)) };
  const identity = runtimeIdentityReceiptBytes(createRuntimeIdentityReceipt(identityArgs));
  const feed = {
    schema_version: 2, release_state: 'stable', available: true, release: version,
    update_url: 'https://financialbrain.ai/update', published_at: '2026-12-08', held_reason: null, changes: [],
    proof: { live_client_acceptance: 'required', archive_release_gate: 'passed', automated_release_suite: 'passed' },
    eligibility: { target: version, platforms: ['windows-x64'], windows_x64: true,
      eligible_from: { windows: [N, NEXT] }, windows_setup_update_contract: 1 },
    installer: { url: url + '.tgz', bytes: bytes.length, sha256: sha(bytes) },
    runtime_identity: { url: url + '-runtime-identity.json', bytes: identity.length, sha256: sha(identity),
      source_sha: identityArgs.sourceSha, package_file_count: identityArgs.packageFileCount,
      identity_scheme: scheme, runtime_payload_sha256: identityArgs.runtimePayloadSha256 },
  };
  const asset = (name, pin) => ({ name, state: 'uploaded', size: pin.bytes, digest: 'sha256:' + pin.sha256 });
  const tag = { tag_name: 'v' + version, draft: false, prerelease: false, immutable: true, assets: [
    asset(filename + '.tgz', feed.installer), asset('brain-installer.tgz', feed.installer),
    asset(filename + '-runtime-identity.json', feed.runtime_identity),
  ] };
  return { files, feed, tag, bytes, identity };
}

export function writeFiles(root, files) {
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  }
}

export function fixture(t, root = mkdtempSync(join(tmpdir(), 'approved-release-'))) {
  const local = join(root, 'Local');
  const setup = join(local, 'FinancialBrainClient', '0436');
  const manifestPath = join(setup, 'brain.manifest.json');
  const marker = join(setup, 'SETUP-OWNED.txt');
  const creation = join(setup, 'CREATE-STARTED.json');
  const baseRoot = join(setup, 'package');
  const baseFiles = packageFiles(N);
  const state = join(local, 'FinancialBrain', 'state');
  const owner = { brain: { version: N, domain: 'owner.example.invalid', worker_name: 'fixture' },
    client: { slug: 'fixture' }, infrastructure: { cloudflare: { account_id: '1'.repeat(32), d1_database_id: 'fixture-db' } } };
  const environment = { LOCALAPPDATA: local, USERPROFILE: root, HOME: root };
  const base = { runDirectory: '0436', version: N, runtimeSha256: deriveUpdateRuntimePayloadSha256(rows(baseFiles)) };
  const remote = join(root, 'worker.json');
  const options = { platform: 'win32', arch: 'x64', environment, manifestPath, base };
  const controls = { channel: release(NEXT), releases: [release(NEXT), release(LATER)], alter: (_url, body) => body };
  const calls = [];
  const readJson = path => JSON.parse(readFileSync(path));
  if (t) {
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFiles(baseRoot, baseFiles);
    writeFileSync(marker, 'Financial Brain Setup 0.4.36');
    writeFileSync(manifestPath, json(owner));
    const accountId = owner.infrastructure.cloudflare.account_id;
    const brainIdentity = installerDigest({ accountId, hostname: owner.brain.domain, worker: owner.brain.worker_name,
      database: owner.infrastructure.cloudflare.d1_database_id });
    writeFileSync(creation, json({ schema: 2, identity: {
      accountId, manifestIdentity: installerDigest({ brainIdentity, slug: owner.client.slug }),
    } }));
    rememberInstalledManifest(manifestPath, options);
    writeFileSync(remote, json({ version: N, complete: true, migrations: 0 }));
  }
  const versioned = version => join(local, 'FinancialBrain-v' + version, 'node_modules', 'brain-installer');
  const deps = {
    async read(url) {
      if (url === endpoint) {
        calls.push(['select', controls.channel.feed.release]);
        return controls.alter(url, json(controls.channel.feed));
      }
      for (const artifact of [controls.channel, ...controls.releases]) {
        const { feed } = artifact;
        if (url.endsWith('/releases/tags/v' + feed.release)) {
          calls.push(['immutable', feed.release]);
          return controls.alter(url, json(artifact.tag));
        }
        if (url === feed.runtime_identity.url) {
          calls.push(['identity', feed.release]);
          return controls.alter(url, artifact.identity);
        }
        if (url === feed.installer.url) {
          calls.push(['download', feed.release]);
          return controls.alter(url, artifact.bytes);
        }
      }
      assert.fail('unexpected request ' + url);
    },
    async readHealth() {
      const value = readJson(remote);
      calls.push(['health', value.version]);
      return { version: value.version, ok: !value.paused, accepting_documents: !value.paused,
        status: value.paused ? 'paused-for-upgrade' : 'ok',
        vector_drain_mode: value.paused ? 'paused-for-upgrade' : 'active', rollback_write_fence: false };
    },
    async stage({ target, archivePath }) {
      calls.push(['stage', target.release]);
      const artifact = controls.releases.find(value => value.feed.release === target.release);
      assert.deepEqual(readFileSync(archivePath), artifact.bytes);
      writeFiles(versioned(target.release), artifact.files);
      writeFileSync(join(dirname(dirname(versioned(target.release))), '.brain-package-sha256'), target.installer.sha256.toUpperCase());
    },
    async apply({ target, runtime }) {
      calls.push(['update', target.release]);
      assert.equal(runtime.cli, join(versioned(target.release), 'brain.mjs'));
      const worker = readJson(remote);
      writeFileSync(remote, json({ version: target.release, complete: true, migrations: worker.migrations + 1 }));
      const manifest = readJson(manifestPath);
      manifest.brain.version = target.release;
      writeFileSync(manifestPath, json(manifest));
    },
    async readback({ runtime, requireCompletion }) {
      calls.push(['readback', runtime.version]);
      const worker = readJson(remote);
      return { cliVersion: runtime.version, finished: worker.complete,
        completion: requireCompletion && worker.complete && worker.version === runtime.version ? 'verified' : 'unverified' };
    },
  };
  return { root, setup, baseRoot, manifestPath, marker, creation, state, remote, base, controls, options, deps, calls, versioned, readJson };
}

function count(calls, name) {
  return calls.filter(call => call[0] === name).length;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const update = reason => feature('../operations/approved-release-update.mjs', 'runApprovedReleaseUpdate', reason);
  test('finished 0436 wrapper can carry the externally pinned 0.4.48 source', async t => {
    const f = fixture(t);
    const source = '0.4.48';
    const files = packageFiles(source);
    writeFiles(f.baseRoot, files);
    const manifest = f.readJson(f.manifestPath);
    manifest.brain.version = source;
    writeFileSync(f.manifestPath, json(manifest));
    const base = {runDirectory: '0436', version: source,
      runtimeSha256: deriveUpdateRuntimePayloadSha256(rows(files))};
    const {resolveInstalledActiveRuntime} = await import('../operations/installed-active-runtime.mjs');
    assert.throws(() => resolveInstalledActiveRuntime(f.options), {code: 'APPROVED_RELEASE_OWNER'});
    assert.equal(resolveInstalledActiveRuntime({...f.options, base}).cli, join(f.baseRoot, 'brain.mjs'));
    const artifact = release('0.4.50');
    artifact.feed.eligibility.eligible_from.windows = [source];
    f.controls.channel = artifact;
    f.controls.releases = [artifact];
    const options = {...f.options, base, expectedArchiveSha256: artifact.feed.installer.sha256};
    const run = await update('the source must bind the pilot and archive before staging');
    await assert.rejects(run(options, f.deps), {code: 'APPROVED_RELEASE_OWNER'});
    const {identity} = f.readJson(f.creation);
    writeFileSync(join(f.setup, 'SETUP-FINISHED.json'), json({schema: 1, identity, hostname: manifest.brain.domain}));
    writeFileSync(f.remote, json({version: source, complete: true, migrations: 0}));
    await assert.rejects(run(options, f.deps), {code: 'APPROVED_RELEASE_INELIGIBLE'});
    artifact.feed.eligibility.first_brain_hostname_sha256 = [sha(manifest.brain.domain)];
    await assert.rejects(run({...options, expectedArchiveSha256: 'a'.repeat(64)}, f.deps), {code: 'APPROVED_RELEASE_INELIGIBLE'});
    assert.equal(count(f.calls, 'stage'), 0);
    const result = await run(options, f.deps);
    assert.equal(result.status, 'updated');
    assert.deepEqual(result.readback, {finished: true, lifecycleComplete: true});
    writeFileSync(join(f.baseRoot, 'brain.mjs'), 'changed');
    assert.throws(() => resolveInstalledActiveRuntime({...f.options, base}), {code: 'APPROVED_RELEASE_OWNER'});
  });
  test('unchanged Setup base reaches N+1 and N+2 with one selection and update each', async t => {
    const f = fixture(t);
    const run = await update('C6 has no approved-target transaction from the unchanged Setup base');
    const original = readFileSync(join(f.baseRoot, 'brain.mjs'));
    for (const version of [NEXT, LATER]) {
      f.controls.channel = f.controls.releases.find(value => value.feed.release === version);
      f.calls.length = 0;
      const result = await run(f.options, f.deps);
      assert.equal(result.status, 'updated');
      assert.deepEqual(result.versions, { package: version, cli: version, manifest: version, worker: version });
      assert.equal(count(f.calls, 'select'), 1);
      assert.equal(count(f.calls, 'update'), 1);
      assert.equal(result.runtime.cli, join(f.versioned(version), 'brain.mjs'));
      assert.equal(f.readJson(f.manifestPath).infrastructure.cloudflare.d1_database_id, 'fixture-db');
      assert.deepEqual(readFileSync(join(f.baseRoot, 'brain.mjs')), original);
    }
  });

  test('already current and repeated reopen leave updates and state untouched', async t => {
    const f = fixture(t);
    const run = await update('C6 has no approved-channel already-current and reopen decision');
    f.controls.channel = release(N);
    assert.equal((await run(f.options, f.deps)).status, 'current');
    assert.equal(count(f.calls, 'update') + count(f.calls, 'stage'), 0);
    assert.equal(count(f.calls, 'readback'), 1);
    f.controls.channel = f.controls.releases[0];
    await run(f.options, f.deps);
    const state = join(f.state, 'installed-active-runtime.json');
    const snap = () => [state, f.manifestPath, f.remote].map(path => [readFileSync(path), statSync(path).mtimeMs]);
    const before = snap();
    f.calls.length = 0;
    for (let index = 0; index < 2; index++) assert.equal((await run(f.options, f.deps)).status, 'current');
    assert.equal(count(f.calls, 'readback'), 2);
    assert.equal(count(f.calls, 'update') + count(f.calls, 'stage'), 0);
    assert.deepEqual(snap(), before);
  });

  const rejected = [
    ['held channel', f => { f.controls.channel.feed.release_state = 'held'; }, 'APPROVED_RELEASE_UNAPPROVED', 'select'],
    ['mutable URL', f => { f.controls.channel.feed.installer.url += '?latest=1'; }, 'APPROVED_RELEASE_METADATA', 'select'],
    ['missing Windows platform', f => { f.controls.channel.feed.eligibility.platforms = ['macos']; }, 'APPROVED_RELEASE_PLATFORM', 'select'],
    ['wrong architecture', f => { f.options.arch = 'arm64'; }, 'APPROVED_RELEASE_PLATFORM', null],
    ['unsupported shell contract', f => { f.controls.channel.feed.eligibility.windows_setup_update_contract = 2; }, 'APPROVED_RELEASE_CONTRACT', 'select'],
    ['ineligible source version', f => { f.controls.channel.feed.eligibility.eligible_from.windows = []; }, 'APPROVED_RELEASE_INELIGIBLE', 'select'],
    ['worker and manifest disagree', f => { writeFileSync(f.remote, json({ version: LATER })); }, 'APPROVED_RELEASE_INELIGIBLE', 'health'],
    ['pilot owner does not match', f => { f.controls.channel.feed.eligibility.first_brain_hostname_sha256 = ['b'.repeat(64)]; }, 'APPROVED_RELEASE_INELIGIBLE', 'select'],
    ['mutable tagged release', f => { f.controls.channel.tag.immutable = false; }, 'APPROVED_RELEASE_IMMUTABLE', 'immutable'],
    ['corrupt identity receipt', f => { f.controls.alter = (url, body) => url.endsWith('-identity.json') ? Buffer.alloc(body.length) : body; }, 'APPROVED_RELEASE_IDENTITY', 'identity'],
    ['short archive', f => { f.controls.alter = (url, body) => url.endsWith('.tgz') ? body.subarray(1) : body; }, 'APPROVED_RELEASE_SIZE', 'download'],
    ['corrupt archive', f => { f.controls.alter = (url, body) => url.endsWith('.tgz') ? Buffer.alloc(body.length) : body; }, 'APPROVED_RELEASE_HASH', 'download'],
    ['package version differs from target', f => { f.controls.channel = release(NEXT, LATER); }, 'APPROVED_RELEASE_VERSION', 'download'],
  ];
  for (const [name, change, code, decision] of rejected) {
    test('rejects ' + name + ' before target launch or remote mutation', async t => {
      const f = fixture(t);
      change(f);
      const before = readFileSync(f.remote);
      const run = await update('C6 has no approved-release decision for ' + name);
      await assert.rejects(run(f.options, f.deps), { code });
      if (decision) assert.ok(count(f.calls, decision) > 0);
      assert.equal(count(f.calls, 'stage') + count(f.calls, 'update') + count(f.calls, 'readback'), 0);
      assert.deepEqual(readFileSync(f.remote), before);
    });
  }

  for (const boundary of ['stage', 'apply']) {
    test('latest pointer changes during ' + boundary + ' without changing the selected target', async t => {
      const f = fixture(t);
      const run = await update('C6 has no pinned release across ' + boundary);
      const original = f.deps[boundary];
      f.deps[boundary] = request => {
        f.controls.channel = f.controls.releases[1];
        return original(request);
      };
      const result = await run(f.options, f.deps);
      assert.equal(result.versions.worker, NEXT);
      assert.equal(count(f.calls, 'select'), 1);
      assert.equal(count(f.calls, 'update'), 1);
      assert.ok(f.calls.every(([, version]) => version !== LATER));
    });
  }

  test('an interrupted download does not promote and a retry is safe', async t => {
    const f = fixture(t);
    const run = await update('C6 has no safe retry boundary between the approved download and promotion');
    f.controls.alter = (url, body) => {
      if (url.endsWith('.tgz')) throw new Error('connection interrupted');
      return body;
    };
    await assert.rejects(run(f.options, f.deps), { code: 'APPROVED_RELEASE_DOWNLOAD' });
    assert.equal(count(f.calls, 'download'), 1);
    assert.equal(count(f.calls, 'stage') + count(f.calls, 'update'), 0);
    assert.equal(f.readJson(f.manifestPath).brain.version, N);
    f.controls.alter = (_url, body) => body;
    assert.equal((await run(f.options, f.deps)).versions.worker, NEXT);
    assert.equal(f.readJson(f.remote).migrations, 1);
  });
}
