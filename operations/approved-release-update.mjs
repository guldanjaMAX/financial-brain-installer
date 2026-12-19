import { randomBytes } from 'node:crypto';
import { lstatSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ENDPOINTS, validatePublicManifest, verifyPublishedMetadata } from '../scripts/check-install-page-version.mjs';
import { verifyRuntimeIdentityArtifact } from '../scripts/runtime-identity-receipt.mjs';
import { inspectNpmArchiveBytes, readStableRegularFile } from './package-bundle-verifier.mjs';
import { deriveUpdateRuntimePayloadSha256 } from './update-preview.mjs';
import { withManifestSettingsLock } from './manifest-settings-lock.mjs';
import { replaceFileWithRetrySync } from './rename-retry.mjs';
import {
  approvedReleaseError, publishActiveRuntimeState, readActiveRuntimeState, readApprovedUpdateOwner,
  releaseDigest, releaseVersion, revalidateStagedRelease, sha256, verifyStagedRelease,
} from './installed-active-runtime.mjs';

const tagEndpoint = 'https://api.github.com/repos/guldanjaMAX/financial-brain-installer/releases/tags/v';
export const WINDOWS_SETUP_UPDATE_CONTRACT = 1;
const limit = 200_000;
const phases = ['downloaded', 'staged', 'applying', 'verified'];
const requiredEntries = [
  'brain.mjs', 'components/brain-mcp.mjs', 'operations/daily-refresh-run.mjs', 'scripts/run-approved-release-update.mjs',
];

function versionOrder(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function requireRelease(condition, code) {
  if (!condition) throw approvedReleaseError('APPROVED_RELEASE_' + code);
}

async function atBoundary(code, action) {
  try { return await action(); }
  catch (error) {
    // execFile reports a failed child's exit code as a number.
    if (typeof error?.code === 'string' && error.code.startsWith('APPROVED_RELEASE_')) throw error;
    throw approvedReleaseError('APPROVED_RELEASE_' + code);
  }
}

function validateTarget(target, owner, from, expectedArchiveSha256) {
  requireRelease(target?.release_state === 'stable' && target.available === true, 'UNAPPROVED');
  try { validatePublicManifest(target); }
  catch { throw approvedReleaseError('APPROVED_RELEASE_METADATA'); }
  requireRelease(releaseVersion.test(target.release), 'METADATA');
  const eligibility = target.eligibility;
  requireRelease(eligibility?.target === target.release, 'METADATA');
  requireRelease(eligibility.windows_x64 === true && Array.isArray(eligibility.platforms) &&
    eligibility.platforms.includes('windows-x64'), 'PLATFORM');
  requireRelease(eligibility.windows_setup_update_contract === WINDOWS_SETUP_UPDATE_CONTRACT, 'CONTRACT');
  const pilot = eligibility.first_brain_hostname_sha256;
  if (expectedArchiveSha256 !== undefined) {
    requireRelease(target.installer.sha256 === expectedArchiveSha256 && Array.isArray(pilot), 'INELIGIBLE');
  }
  requireRelease(pilot === undefined || (Array.isArray(pilot) && pilot.every(hash => releaseDigest.test(hash)) &&
    pilot.includes(sha256(owner.domain))), 'INELIGIBLE');
  const allowed = eligibility.eligible_from?.windows;
  requireRelease(Array.isArray(allowed) && allowed.every(version => releaseVersion.test(version)) &&
    (target.release === from || (allowed.includes(from) && versionOrder(target.release, from) > 0)), 'INELIGIBLE');
  // Keep only the machine contract in private state. Release copy cannot
  // become code, a local path, or an instruction to an assistant.
  return Object.freeze({
    schema_version: target.schema_version, release_state: target.release_state, available: target.available,
    release: target.release, update_url: target.update_url, published_at: target.published_at, held_reason: null,
    changes: Object.freeze([]),
    proof: Object.freeze({ live_client_acceptance: target.proof.live_client_acceptance,
      archive_release_gate: target.proof.archive_release_gate, automated_release_suite: target.proof.automated_release_suite }),
    eligibility: Object.freeze({ target: eligibility.target, windows_x64: true,
      platforms: Object.freeze(['windows-x64']), windows_setup_update_contract: WINDOWS_SETUP_UPDATE_CONTRACT,
      eligible_from: Object.freeze({ windows: Object.freeze([from]) }),
      ...(pilot === undefined ? {} : { first_brain_hostname_sha256: Object.freeze([sha256(owner.domain)]) }) }),
    installer: Object.freeze({ url: target.installer.url, bytes: target.installer.bytes, sha256: target.installer.sha256 }),
    runtime_identity: Object.freeze({ ...target.runtime_identity }),
  });
}

async function proveImmutable(read, target) {
  await atBoundary('IMMUTABLE', async () => {
    verifyPublishedMetadata(target, JSON.parse(await read(tagEndpoint + target.release, limit)));
  });
}

async function verifyIdentity(read, target) {
  await atBoundary('IDENTITY', async () => {
    const identity = target.runtime_identity;
    verifyRuntimeIdentityArtifact({
      bytes: Buffer.from(await read(identity.url, identity.bytes)),
      artifactSha256: identity.sha256, artifactBytes: identity.bytes,
      expected: {
        sourceSha: identity.source_sha, packageFilename: 'brain-installer-' + target.release + '.tgz',
        packageVersion: target.release, packageBytes: target.installer.bytes, packageSha256: target.installer.sha256,
        packageFileCount: identity.package_file_count, identityScheme: identity.identity_scheme,
        runtimePayloadSha256: identity.runtime_payload_sha256,
      },
    });
  });
}

function verifyArchive(bytes, target) {
  requireRelease(bytes.length === target.installer.bytes, 'SIZE');
  requireRelease(sha256(bytes) === target.installer.sha256, 'HASH');
  let archive;
  try { archive = inspectNpmArchiveBytes(bytes); }
  catch { throw approvedReleaseError('APPROVED_RELEASE_ARCHIVE'); }
  requireRelease(archive.packageJson?.name === 'brain-installer' && archive.packageJson.version === target.release, 'VERSION');
  requireRelease(requiredEntries.every(path => archive.rows.some(row => row.path === path)) &&
    archive.rows.length === target.runtime_identity.package_file_count &&
    deriveUpdateRuntimePayloadSha256(archive.rows.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))) ===
      target.runtime_identity.runtime_payload_sha256, 'IDENTITY');
  return archive.rows;
}

async function readArchive(read, owner, target) {
  const room = dirname(owner.statePath);
  const path = join(room, 'approved-release-' + target.installer.sha256 + '.tgz');
  const exists = lstatSync(path, { throwIfNoEntry: false });
  const bytes = exists
    ? await atBoundary('ARCHIVE', () => readStableRegularFile(path, { root: room, maxBytes: target.installer.bytes }))
    : await atBoundary('DOWNLOAD', async () => Buffer.from(await read(target.installer.url, target.installer.bytes)));
  const rows = verifyArchive(bytes, target);
  return { path, rows, publish(revalidate) {
    if (exists) return;
    const temporary = path + '.' + randomBytes(12).toString('hex') + '.tmp';
    try {
      writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true });
      replaceFileWithRetrySync(temporary, path, { revalidate() {
        revalidate();
        requireRelease(!lstatSync(path, { throwIfNoEntry: false }), 'STATE');
      } });
    } finally {
      rmSync(temporary, { force: true });
    }
  } };
}

function observeWorker(health, allowPaused = false) {
  const active = health?.ok === true && health.status === 'ok' &&
    health.accepting_documents === true && health.vector_drain_mode === 'active';
  const recovering = allowPaused && health?.ok === false && health.status === 'paused-for-upgrade' &&
    health.accepting_documents === false && health.vector_drain_mode === 'paused-for-upgrade';
  requireRelease((active || recovering) && typeof health.version === 'string' && releaseVersion.test(health.version) &&
    health.rollback_write_fence === false &&
    (health.version_mismatch === undefined || health.version_mismatch === false) &&
    (health.configured_version === undefined || health.configured_version === health.version), 'HEALTH');
  return { version: health.version, active };
}

async function finishedResult(deps, request, target, status, boundary) {
  const { owner, runtime, requireCompletion, setupBeforeLoads } = request;
  const proof = await boundary('READBACK', () => deps.readback(request));
  if (proof?.completion === 'attention') throw approvedReleaseError('APPROVED_RELEASE_ATTENTION');
  const worker = observeWorker(await boundary('READBACK', () => deps.readHealth(owner))).version;
  const manifest = owner.version;
  const version = target.release;
  requireRelease(runtime.version === version && proof?.cliVersion === version &&
    (setupBeforeLoads ? proof.prepared === true : proof.finished === true) &&
    ['verified', 'unverified'].includes(proof.completion) &&
    (!requireCompletion || proof.completion === 'verified') &&
    manifest === version && worker === version, 'READBACK');
  return Object.freeze({ schemaVersion: 1, status, runtime,
    versions: Object.freeze({ package: version, cli: proof.cliVersion, manifest, worker }),
    readback: Object.freeze({ [setupBeforeLoads ? 'prepared' : 'finished']: true,
      lifecycleComplete: proof.completion === 'verified' }) });
}

/** Pin one HTTPS release across stage, apply and restart. The ordinary update
 * owns migration, its remote recovery, and all scheduler/assistant changes. */
export async function runApprovedReleaseUpdate(options, deps) {
  requireRelease(options.platform === 'win32' && options.arch === 'x64', 'PLATFORM');
  const initialOwner = readApprovedUpdateOwner(options);
  // Reject unsafe owner/runtime evidence before even creating the delivery lock.
  const { state, stored, runtime } = readActiveRuntimeState(options, initialOwner);
  if (options.setupWindowsOwner) requireRelease(stored, 'STATE');
  return withManifestSettingsLock(initialOwner.statePath, async () => {
    const pending = state.pending;
    let expectedState = state;
    let expectedStored = stored;
    let owner = initialOwner;
    let staged;
    const revalidate = (allowedVersions) => {
      const observed = readApprovedUpdateOwner(options);
      requireRelease(observed.identity === owner.identity && observed.setupProof === owner.setupProof, 'OWNER');
      requireRelease(allowedVersions ? allowedVersions.includes(observed.version) :
        observed.manifestSha256 === owner.manifestSha256, 'OWNER');
      const observedRuntime = readActiveRuntimeState(options, observed);
      requireRelease(observedRuntime.stored === expectedStored &&
        JSON.stringify(observedRuntime.state) === JSON.stringify(expectedState), 'STATE');
      if (staged) revalidateStagedRelease(observed, staged.selection);
      return observed;
    };
    const verifyDispatch = () => revalidate();
    const boundary = async (code, action) => {
      const value = await atBoundary(code, action);
      revalidate();
      return value;
    };
    const persist = next => {
      publishActiveRuntimeState(owner, next, verifyDispatch);
      expectedState = next;
      expectedStored = true;
      revalidate();
    };
    const finish = result => {
      revalidate();
      options.writeFinish?.(result);
      return result;
    };
    revalidate();
    let target;
    if (pending) {
      requireRelease(phases.includes(pending.phase), 'STATE');
      target = validateTarget(pending.target, owner, runtime.version, options.expectedArchiveSha256);
      requireRelease(target.release !== runtime.version &&
        (owner.version === runtime.version || owner.version === target.release), 'STATE');
    } else {
      const feed = await boundary('CHANNEL', async () => JSON.parse(await deps.read(ENDPOINTS.manifest, limit)));
      let offer = feed;
      if (options.setupWindowsOwner) {
        requireRelease(feed?.release_state === 'stable' && feed.available === true, 'UNAPPROVED');
        try { validatePublicManifest(feed); }
        catch { throw approvedReleaseError('APPROVED_RELEASE_METADATA'); }
        const win = feed?.platform_releases?.['windows-x64'];
        requireRelease(win?.update_url === 'https://financialbrain.ai/update/existing/agent.md', 'METADATA');
        // Keep the canonical URL used by the existing validator and pending records.
        offer = { ...win, update_url: 'https://financialbrain.ai/update' };
      }
      target = validateTarget(offer, owner, runtime.version, options.expectedArchiveSha256);
      const worker = observeWorker(await boundary('HEALTH', () => deps.readHealth(owner))).version;
      requireRelease(owner.version === runtime.version && worker === runtime.version, 'INELIGIBLE');
    }
    await proveImmutable(deps.read, target);
    revalidate();
    await verifyIdentity(deps.read, target);
    revalidate();

    if (target.release === runtime.version) {
      requireRelease(runtime.runtimeSha256 === target.runtime_identity.runtime_payload_sha256, 'IDENTITY');
      const result = await finishedResult(deps, { owner, runtime, verifyDispatch,
        setupBeforeLoads: options.setupBeforeLoads,
        requireCompletion: options.setupBeforeLoads && runtime.version !== state.base.version }, target, 'current', boundary);
      if (!stored) persist(state);
      return finish(result);
    }

    const archive = await readArchive(deps.read, owner, target);
    revalidate();
    staged = verifyStagedRelease(owner, target, archive.rows);
    let phase = pending?.phase;
    const checkpoint = async next => {
      persist({ ...state, pending: { phase: next, target } });
      phase = next;
      await deps.afterCheckpoint?.(next);
      revalidate();
    };
    archive.publish(verifyDispatch);
    if (!phase) await checkpoint('downloaded');
    if (phase === 'downloaded') {
      if (!staged) {
        verifyDispatch();
        await boundary('STAGE', () => deps.stage({ owner, target, archivePath: archive.path, verifyDispatch }));
        staged = verifyStagedRelease(owner, target, archive.rows);
        requireRelease(staged, 'RUNTIME');
      }
      await checkpoint('staged');
    }
    requireRelease(staged, 'RUNTIME');
    const request = () => ({ owner, runtime: staged.runtime, requireCompletion: true, verifyDispatch,
      setupBeforeLoads: options.setupBeforeLoads });
    const recovering = phase === 'applying' || phase === 'verified';
    let alreadyApplied = false;
    if (recovering && owner.version === target.release) {
      const proof = await boundary('READBACK', () => deps.readback(request()));
      if (proof?.completion === 'verified' && proof.cliVersion === target.release) {
        const worker = observeWorker(await boundary('HEALTH', () => deps.readHealth(owner)), true);
        alreadyApplied = worker.active && worker.version === target.release;
      }
    }
    if (!alreadyApplied) {
      await proveImmutable(deps.read, target);
      revalidate();
      const worker = observeWorker(await boundary('HEALTH', () => deps.readHealth(owner)), recovering).version;
      const allowed = recovering ? [runtime.version, target.release] : [runtime.version];
      requireRelease(allowed.includes(owner.version) && allowed.includes(worker), 'INELIGIBLE');
      if (phase !== 'applying') await checkpoint('applying');
      verifyDispatch();
      await atBoundary('APPLY', () => deps.apply({ ...request(), target, archivePath: archive.path }));
      // Only the ordinary updater may commit the target version and mutable
      // settings. The original Brain, Setup receipts and runtimes still bind.
      owner = revalidate([runtime.version, target.release]);
    }
    const result = await finishedResult(deps, request(), target, 'updated', boundary);
    revalidate();
    if (phase !== 'verified') await checkpoint('verified');
    persist({ ...state, active: staged.selection, pending: null });
    return finish(result);
  });
}
