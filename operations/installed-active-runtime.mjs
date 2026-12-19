import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { installedManifestStateDirectory, readInstalledManifest } from './installed-manifest.mjs';
import { installerManifestIdentities } from './installer-session.mjs';
import { readStableRegularFile } from './package-bundle-verifier.mjs';
import { privateRuntimeInventory } from './private-update-runtime.mjs';
import { replaceFileWithRetrySync } from './rename-retry.mjs';
import { deriveUpdateRuntimePayloadSha256, inventoryUpdateRuntimePayload } from './update-preview.mjs';
import { stableEntries } from './stable-launcher.mjs';
import { codes as diagnosticCodes } from '../help-intake-contract.mjs';

export const releaseVersion = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/u;
export const releaseDigest = /^[a-f0-9]{64}$/u;
const runDirectory = /^\d{4}$/u;
export const sha256 = value => createHash('sha256').update(value).digest('hex');
const key = path => resolve(path).toLowerCase();
const json = value => JSON.stringify(value);
const textValue = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  !/[\s\u0000-\u001f\u007f]/u.test(value);

export function approvedReleaseError(code) {
  return Object.assign(new Error(code), { code });
}

export function activeRuntimeStatePath(options) {
  return join(installedManifestStateDirectory(options), 'installed-active-runtime.json');
}

// Check every path component, including ancestors outside LocalAppData.
function checkPath(path, optional = false) {
  const parent = dirname(path);
  if (parent !== path) {
    const directory = checkPath(parent, optional);
    if (!directory && optional) return undefined;
    if (!directory?.isDirectory()) throw new Error('unsafe parent');
  }
  const info = lstatSync(path, { throwIfNoEntry: !optional });
  if (info && (info.isSymbolicLink() || key(realpathSync.native(path)) !== key(path))) throw new Error('redirected path');
  return info;
}

function safeRead(path, maxBytes) {
  if (!checkPath(path)?.isFile()) throw new Error('not a regular file');
  return readStableRegularFile(path, { root: dirname(path), maxBytes });
}

const setupReceipts = [['CREATE-STARTED.json', 2], ['SETUP-FINISHED.json', 1]];

function setupManifestRoot(local, manifestPath) {
  if (!local || !isAbsolute(local) || !isAbsolute(manifestPath)) return null;
  const root = dirname(manifestPath);
  return key(dirname(root)) === key(join(local, 'FinancialBrainClient')) &&
    runDirectory.test(basename(root)) && basename(manifestPath).toLowerCase() === 'brain.manifest.json' ? root : null;
}

function inspectSetupManifest(manifestPath) {
  const bytes = safeRead(manifestPath, 2 * 1024 * 1024);
  const { brain, client, infrastructure } = JSON.parse(bytes);
  const { account_id: accountId, d1_database_id: database } = infrastructure.cloudflare;
  const hostname = brain.domain;
  if (!releaseVersion.test(brain.version) || !/^[a-f0-9]{32}$/u.test(accountId) ||
      ![database, brain.worker_name, client.slug].every(textValue) ||
      typeof hostname !== 'string' || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/iu.test(hostname) ||
      new URL('https://' + hostname).hostname !== hostname.toLowerCase()) throw new Error('incomplete Brain identity');
  const { manifestIdentity } = installerManifestIdentities({
    accountId, hostname, worker: brain.worker_name, database, slug: client.slug,
  });
  return { accountId, hostname, manifestIdentity, version: brain.version,
    identity: sha256(json([key(manifestPath), manifestIdentity])), manifestSha256: sha256(bytes) };
}

function readSetupReceipt(root, [file, schema]) {
  const path = join(root, file);
  if (!checkPath(path, true)) return null;
  const bytes = safeRead(path, 32 * 1024);
  const receipt = JSON.parse(bytes);
  const { accountId, manifestIdentity } = receipt.identity ?? {};
  if (receipt.schema !== schema || !/^[a-f0-9]{32}$/u.test(accountId) ||
      !releaseDigest.test(manifestIdentity) || (schema === 1 && typeof receipt.hostname !== 'string')) {
    throw new Error('invalid Setup receipt');
  }
  return { accountId, manifestIdentity, hostname: schema === 1 ? receipt.hostname : undefined, digest: sha256(bytes) };
}

// Classification can use surviving provenance. The transaction still requires
// the exact marker, saved Brain identity and pinned runtime to agree.
export function isSetupOwnedManifest(options) {
  const root = setupManifestRoot(options.environment.LOCALAPPDATA, options.manifestPath);
  if (!root) return false;
  try {
    const marker = safeRead(join(root, 'SETUP-OWNED.txt'), 128).toString('latin1');
    if (marker.startsWith('Financial Brain Setup ') && releaseVersion.test(marker.slice('Financial Brain Setup '.length))) {
      return true;
    }
  } catch { /* a saved identity may still prove Setup ownership */ }
  for (const receipt of setupReceipts) {
    try { if (readSetupReceipt(root, receipt)) return true; }
    catch { /* check the other provenance records */ }
  }
  try {
    const manifest = inspectSetupManifest(options.manifestPath);
    const state = JSON.parse(safeRead(activeRuntimeStatePath(options), 32 * 1024));
    return state.schemaVersion === 1 && state.owner === manifest.identity &&
      state.base?.layout === 'setup' && state.base.runDirectory === basename(root);
  } catch { return false; }
}

export function readApprovedUpdateOwner(options) {
  try {
    const local = options.environment.LOCALAPPDATA;
    if (!isAbsolute(local) || !checkPath(local)?.isDirectory()) throw new Error('unsafe profile');
    const statePath = activeRuntimeStatePath(options);
    if (!checkPath(dirname(statePath))?.isDirectory()) throw new Error('unsafe state directory');
    const manifestPath = readInstalledManifest(options);
    if (!manifestPath || !isAbsolute(options.manifestPath) || key(manifestPath) !== key(options.manifestPath)) {
      throw new Error('the remembered Brain differs');
    }
    const root = setupManifestRoot(local, manifestPath);
    if (!root) throw new Error('not a numbered Setup Brain');
    const manifest = inspectSetupManifest(manifestPath);
    const receipts = setupReceipts.map(file => {
      const receipt = readSetupReceipt(root, file);
      if (!receipt) return null;
      if (receipt.accountId !== manifest.accountId || receipt.manifestIdentity !== manifest.manifestIdentity ||
          (receipt.hostname !== undefined && receipt.hostname !== manifest.hostname)) throw new Error('Setup saved a different Brain');
      return receipt.digest;
    });
    if (!receipts.some(Boolean) || ((options.expectedArchiveSha256 || options.setupWindowsOwner) && !receipts[1])) {
      throw new Error('Setup has no required saved Brain identity');
    }
    return Object.freeze({ local, manifestPath, domain: manifest.hostname.toLowerCase(), version: manifest.version,
      statePath, identity: manifest.identity, manifestSha256: manifest.manifestSha256, setupProof: sha256(json(receipts)) });
  } catch {
    throw approvedReleaseError('APPROVED_RELEASE_OWNER');
  }
}

function setupRoot(owner, selection) {
  if (!runDirectory.test(selection.runDirectory)) throw new Error('invalid Setup directory');
  const root = join(owner.local, 'FinancialBrainClient', selection.runDirectory);
  if (key(join(root, 'brain.manifest.json')) !== key(owner.manifestPath)) throw new Error('not this Setup owner');
  // The embedded 0.4.48 owner kit retained its 0436 wrapper and marker.
  // resolveSelection still verifies the package version and the entire externally pinned payload.
  let markerVersion = selection.version;
  if (selection.runDirectory === '0445' && selection.version === '0.4.46') markerVersion = '0.4.45';
  if (selection.runDirectory === '0436' && selection.version === '0.4.48') markerVersion = '0.4.36';
  if (!safeRead(join(root, 'SETUP-OWNED.txt'), 128).equals(Buffer.from('Financial Brain Setup ' + markerVersion))) {
    throw new Error('invalid Setup ownership marker');
  }
  return join(root, 'package');
}

function versionedPrefix(owner, version) {
  if (!releaseVersion.test(version)) throw new Error('invalid runtime version');
  return join(owner.local, 'FinancialBrain-v' + version);
}

function verifyArchiveStamp(prefix, expected) {
  const stamp = safeRead(join(prefix, '.brain-package-sha256'), 64);
  if (stamp.toString('latin1').toLowerCase() !== expected) throw new Error('runtime archive stamp differs');
}

function inspectRuntime(root, version) {
  if (!checkPath(root)?.isDirectory()) throw new Error('unsafe runtime directory');
  const pkg = JSON.parse(safeRead(join(root, 'package.json'), 64 * 1024));
  if (pkg.name !== 'brain-installer' || pkg.version !== version) throw new Error('runtime package does not match');
  const files = JSON.parse(privateRuntimeInventory(root));
  if (files.some(row => row.link)) throw new Error('runtime contains a link');
  for (const entry of Object.values(stableEntries)) {
    if (!files.some(row => row.path === entry && row.sha256)) throw new Error('runtime entry is missing');
  }
  return { files, treeSha256: sha256(json(files)) };
}

function runtimeResult(root, selection) {
  return Object.freeze({ version: selection.version, runtimeSha256: selection.runtimeSha256,
    packageRoot: root, ...Object.fromEntries(Object.entries(stableEntries).map(([name, path]) => [name, join(root, path)])) });
}

function resolveSelection(owner, selection) {
  if (!releaseVersion.test(selection?.version) || !releaseDigest.test(selection?.runtimeSha256)) {
    throw new Error('invalid runtime receipt');
  }
  if (selection.layout === 'setup') {
    const root = setupRoot(owner, selection);
    const { files } = inspectRuntime(root, selection.version);
    if (deriveUpdateRuntimePayloadSha256(files.filter(row => !row.directory)) !== selection.runtimeSha256) {
      throw new Error('Setup package differs');
    }
    return runtimeResult(root, selection);
  }
  if (selection.layout !== 'versioned' || !releaseDigest.test(selection.treeSha256) ||
      !releaseDigest.test(selection.archiveSha256)) throw new Error('invalid versioned runtime receipt');
  const prefix = versionedPrefix(owner, selection.version);
  verifyArchiveStamp(prefix, selection.archiveSha256);
  const root = join(prefix, 'node_modules', 'brain-installer');
  if (inspectRuntime(root, selection.version).treeSha256 !== selection.treeSha256) throw new Error('runtime bytes differ');
  return runtimeResult(root, selection);
}

export function verifyStagedRelease(owner, target, archiveRows) {
  try {
    const version = target.release;
    const prefix = versionedPrefix(owner, version);
    if (!checkPath(prefix, true)) return null;
    verifyArchiveStamp(prefix, target.installer.sha256);
    const root = join(prefix, 'node_modules', 'brain-installer');
    const { treeSha256 } = inspectRuntime(root, version);
    const verified = inventoryUpdateRuntimePayload({ root, allowlist: archiveRows.map(row => row.path), platform: 'win32' });
    if (verified.runtime_payload_sha256 !== target.runtime_identity.runtime_payload_sha256) throw new Error('runtime content differs');
    const selection = { layout: 'versioned', version, runtimeSha256: verified.runtime_payload_sha256,
      archiveSha256: target.installer.sha256, treeSha256 };
    return { selection, runtime: runtimeResult(root, selection) };
  } catch {
    throw approvedReleaseError('APPROVED_RELEASE_RUNTIME');
  }
}

export function revalidateStagedRelease(owner, selection) {
  try { resolveSelection(owner, selection); }
  catch { throw approvedReleaseError('APPROVED_RELEASE_RUNTIME'); }
}

export function readActiveRuntimeState(options, owner = readApprovedUpdateOwner(options)) {
  try {
    let state;
    const stored = Boolean(checkPath(owner.statePath, true));
    if (stored) {
      state = JSON.parse(safeRead(owner.statePath, 32 * 1024));
      if (state.schemaVersion !== 1 || state.owner !== owner.identity ||
          !Object.hasOwn(state, 'pending')) throw new Error('active state belongs to another Brain');
    } else {
      if (!options.base) throw new Error('the immutable Setup pin is required');
      const { runDirectory, version, runtimeSha256 } = options.base;
      const base = { layout: 'setup', runDirectory, version, runtimeSha256 };
      state = { schemaVersion: 1, owner: owner.identity, base, active: base, pending: null };
    }
    if (state.base?.layout !== 'setup' || (options.base &&
        ['runDirectory', 'version', 'runtimeSha256'].some(field => state.base[field] !== options.base[field]))) {
      throw new Error('Setup pin differs');
    }
    const base = resolveSelection(owner, state.base);
    const runtime = json(state.base) === json(state.active) ? base : resolveSelection(owner, state.active);
    return { state, stored, runtime };
  } catch {
    throw approvedReleaseError('APPROVED_RELEASE_OWNER');
  }
}

const checkpoints = ['downloaded', 'staged', 'applying', 'verified'];
const checkpointValue = value => checkpoints.includes(value) ? value : null;
const versionValue = value => typeof value === 'string' && releaseVersion.test(value) ? value : null;
export const applyEvidencePrefix = 'Setup update apply check: ';
const supportEvidencePrefix = 'Setup update support code: ';
export const refusalEvidencePrefix = 'Setup update refusal: ';
const approvedChildCodes = new Set([
  'APPROVED_RELEASE_APPLY', 'APPROVED_RELEASE_ARCHIVE', 'APPROVED_RELEASE_ARGUMENTS',
  'APPROVED_RELEASE_ATTENTION', 'APPROVED_RELEASE_CHANNEL', 'APPROVED_RELEASE_CONTRACT',
  'APPROVED_RELEASE_DOWNLOAD', 'APPROVED_RELEASE_HASH', 'APPROVED_RELEASE_HEALTH',
  'APPROVED_RELEASE_IDENTITY', 'APPROVED_RELEASE_IMMUTABLE', 'APPROVED_RELEASE_INCOMPLETE',
  'APPROVED_RELEASE_INELIGIBLE', 'APPROVED_RELEASE_METADATA', 'APPROVED_RELEASE_OWNER',
  'APPROVED_RELEASE_PLATFORM', 'APPROVED_RELEASE_READBACK', 'APPROVED_RELEASE_REDIRECT',
  'APPROVED_RELEASE_RUNTIME', 'APPROVED_RELEASE_SIZE', 'APPROVED_RELEASE_STAGE',
  'APPROVED_RELEASE_STATE', 'APPROVED_RELEASE_UNAPPROVED', 'APPROVED_RELEASE_VERSION',
  'APPROVED_RELEASE_WINDOWS_CONTEXT',
]);
const updateChildCodes = new Set([
  'AUTH_REQUIRED', 'BRAIN_LOCK_FOLDER_UNUSABLE', 'LOCAL_FILE_LOCKED',
  'MIGRATION_STILL_APPLYING', 'NETWORK_UNREACHABLE', 'UPDATE_BRAIN_BUSY',
  'UPDATE_WAITING_FOR_INDEXING', 'UPGRADE_FAILED',
]);

export function setupUpdateSupportEvidence(code) {
  return approvedChildCodes.has(code) || updateChildCodes.has(code) ? supportEvidencePrefix + code : null;
}

const additionalRefusalCodes = new Set([
  'PRIVATE_OFFER_BINDING', 'PRIVATE_OFFER_CHANGED', 'PRIVATE_OFFER_EXPIRED', 'PRIVATE_OFFER_FILE',
  'PRIVATE_OFFER_IDENTITY', 'PRIVATE_OFFER_INSTALL', 'PRIVATE_OFFER_INVALID', 'PRIVATE_OFFER_KEY',
  'PRIVATE_OFFER_MISSING', 'PRIVATE_OFFER_PACKAGE', 'PRIVATE_OFFER_RECOVERY', 'PRIVATE_OFFER_SIGNATURE',
  'PRIVATE_OFFER_TARGET', 'PRIVATE_OFFER_UNAVAILABLE', 'PRIVATE_OFFER_UNSIGNED', 'PRIVATE_OFFER_UPDATE',
  'PRIVATE_OFFER_USAGE', 'PRIVATE_OFFER_VERSION',
  'brain_lifecycle_busy', 'brain_lifecycle_lost', 'brain_lifecycle_unsafe',
  'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'EIO', 'EMFILE', 'ENFILE', 'EBUSY', 'ETXTBSY',
  'EEXIST', 'ENOTDIR', 'EISDIR', 'EINVAL', 'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN',
]);
const refusalTypes = new Set(['Error', 'Fatal', 'TypeError', 'RangeError', 'SyntaxError',
  'PrivateOfferError', 'BrainLifecycleLockError', 'UpdateBacklogQueuedRefusal']);
const refusalCode = code => diagnosticCodes.has(code) || approvedChildCodes.has(code) ||
  additionalRefusalCodes.has(code) ? code : null;
const supportCodeValue = code => approvedChildCodes.has(code) || updateChildCodes.has(code) ? code : null;
const sourceLineValue = line => Number.isSafeInteger(line) && line > 0 && line <= 1_000_000 ? line : null;
const refusalValue = value => ({ code: refusalCode(value?.code), supportCode: supportCodeValue(value?.supportCode),
  type: refusalTypes.has(value?.type) ? value.type : null, sourceLine: sourceLineValue(value?.sourceLine) });

// A typed refusal is separate from its broad owner support category. Never
// serialize an error, message, raw stack or arbitrary code into Setup evidence.
// Untyped Fatal paths are identified by a line in this exact packaged CLI.
export function setupUpdateRefusalEvidence(error, supportCode) {
  let sourceLine = null;
  for (const frame of (typeof error?.stack === 'string' ? error.stack.split(/\r?\n/u).slice(1, 33) : [])) {
    if (/\bat (?:die|dieWithSupportCode)\s/u.test(frame)) continue;
    const match = /[/\\]brain\.mjs:(\d{1,7}):\d+\)?$/u.exec(frame);
    if (match) { sourceLine = sourceLineValue(Number(match[1])); break; }
  }
  return refusalEvidencePrefix + json(refusalValue({ code: error?.code, supportCode, type: error?.name, sourceLine }));
}

function readRefusalEvidence(line) {
  if (!line.startsWith(refusalEvidencePrefix) || line.length > 512) return null;
  try {
    const value = JSON.parse(line.slice(refusalEvidencePrefix.length));
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== 4 || !['code', 'supportCode', 'type', 'sourceLine'].every(key => Object.hasOwn(value, key))) return null;
    return refusalValue(value);
  } catch { return null; }
}

function childFailureFields(child, observation) {
  if (!child || !['apply', 'readback'].includes(child.mode)) return {};
  const { error, mode } = child;
  const childExit = Number.isSafeInteger(error?.code) ? error.code : null;
  const lines = typeof error?.stderr === 'string' ? error.stderr.split(/\r\n|[\r\n]/u) : [];
  if (lines.at(-1) === '') lines.pop();
  // Find the bounded structured frame before trimming the display tail.
  const refusal = lines.map(readRefusalEvidence).filter(Boolean).at(-1);
  const stdout = typeof error?.stdout === 'string' ? error.stdout.split(/\r\n|[\r\n]/u) : [];
  if (stdout.at(-1) === '') stdout.pop();
  const stdoutTail = stdout.slice(-20).map(line => diagnosticCodes.has(line) || additionalRefusalCodes.has(line) ||
    approvedChildCodes.has(line) ? line : '[redacted]');
  let supportCode;
  let childSupportCode;
  const stderrTail = lines.slice(-20).map(line => {
    const typed = readRefusalEvidence(line);
    if (typed) return refusalEvidencePrefix + json(typed);
    const code = line.startsWith(supportEvidencePrefix) ? line.slice(supportEvidencePrefix.length) : line;
    const support = setupUpdateSupportEvidence(code);
    if (support) {
      childSupportCode = code;
      if (approvedChildCodes.has(code)) supportCode = code;
      return support;
    }
    if (observation && line.startsWith(applyEvidencePrefix)) {
      return applyEvidencePrefix + json({ pendingPhase: checkpointValue(observation.pendingPhase),
        ownerVersion: versionValue(observation.ownerVersion), activeRuntimeVersion: versionValue(observation.activeRuntimeVersion) });
    }
    return '[redacted]';
  });
  const approvedCode = approvedChildCodes.has(error?.code) ? error.code : supportCode;
  const exited = childExit !== null || error?.signal || error?.killed || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  const causeCode = mode === 'readback' ? approvedCode ?? 'READBACK_CHILD_EXIT'
    : observation ? 'APPLY_GUARD' : approvedCode ?? (exited ? 'APPLY_CHILD_EXIT' : 'APPLY_SPAWN');
  return { causeCode, childExit, stderrTail, stdoutTail,
    refusalCode: refusal?.code ?? null, supportCode: refusal?.supportCode ?? childSupportCode ?? null,
    refusalType: refusal?.type ?? null, refusalSourceLine: refusal?.sourceLine ?? null };
}

function observedUpdateState(owner, state, runtime) {
  return { pendingPhase: checkpointValue(state.pending?.phase),
    ownerVersion: versionValue(owner.version), activeRuntimeVersion: versionValue(runtime.version) };
}

// Keep the journal and sidecar local to Setup. The failure receipt must still
// reach its caller even when diagnostics cannot be written.
export function writeApprovedReleaseIncomplete(options, adapterMode, site, observation, child) {
  try {
    if (!['--resolve', 'apply', 'proof', 'fallback'].includes(adapterMode) ||
        !['guarded-resolver', 'apply-check', 'cli-fallback', null].includes(site)) return;
    const local = options.environment?.LOCALAPPDATA;
    if (!local || !isAbsolute(local) || !checkPath(local)?.isDirectory()) return;
    const childFields = childFailureFields(child, observation);
    if (!observation) {
      try {
        const owner = readApprovedUpdateOwner(options);
        observation = { ownerVersion: owner.version };
        const { state, runtime } = readActiveRuntimeState(options, owner);
        observation = observedUpdateState(owner, state, runtime);
      } catch { /* Record the fields that could be independently validated. */ }
    }
    const pendingPhase = checkpointValue(observation?.pendingPhase);
    const setupStep = ['update-before-finish', 'finish-checks', 'journey'].includes(options.setupStep) ? options.setupStep : null;
    const line = JSON.stringify({ schemaVersion: 1, code: 'APPROVED_RELEASE_INCOMPLETE', diagnostic: 24,
      adapterMode, setupStep, lastCheckpoint: checkpointValue(options.lastCheckpoint) ?? pendingPhase, pendingPhase,
      ownerVersion: versionValue(observation?.ownerVersion), activeRuntimeVersion: versionValue(observation?.activeRuntimeVersion),
      site, ...childFields }) + '\n';
    const directory = join(local, 'FinancialBrainSetup');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!checkPath(directory)?.isDirectory()) return;
    const sidecar = join(directory, 'approved-release-incomplete.json');
    const journal = join(directory, 'approved-release-incomplete.jsonl');
    for (const file of [sidecar, journal]) {
      const info = checkPath(file, true);
      if (info && (!info.isFile() || info.nlink !== 1)) return;
    }
    const temporary = sidecar + '.' + randomBytes(12).toString('hex') + '.tmp';
    try {
      writeFileSync(temporary, line, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temporary, sidecar);
      appendFileSync(journal, line, { mode: 0o600, flush: true });
    } finally {
      rmSync(temporary, { force: true });
    }
  } catch { /* Preserve the existing failure, even if the disk is unavailable. */ }
}

function incompleteGuard(options, adapterMode, site, owner, state, runtime) {
  const observation = observedUpdateState(owner, state, runtime);
  if (adapterMode === 'apply' && options.environment?.BRAIN_SETUP_UPDATE_APPLY_RECEIPT === '1') {
    // The parent adapter writes the only journal line for the failed dispatch.
    try { process.stderr.write(applyEvidencePrefix + JSON.stringify(observation) + '\n'); }
    catch { /* The apply guard must still return its original failure. */ }
  } else {
    writeApprovedReleaseIncomplete(options, adapterMode, site, observation);
  }
  return Object.defineProperty(approvedReleaseError('APPROVED_RELEASE_INCOMPLETE'), 'releaseIncompleteSite', { value: site });
}

function resolveRuntimeState(options, adapterMode) {
  const owner = readApprovedUpdateOwner(options);
  const { state, runtime } = readActiveRuntimeState(options, owner);
  // Native children must wait while the current Worker is being migrated.
  if (state.pending || owner.version !== runtime.version) {
    throw incompleteGuard(options, adapterMode, 'guarded-resolver', owner, state, runtime);
  }
  return { state, runtime };
}

export function resolveInstalledActiveRuntime(options) {
  return resolveRuntimeState(options, '--resolve').runtime;
}

export function assertSetupUpdateApplication(options, targetCli) {
  const owner = readApprovedUpdateOwner(options);
  const { state, runtime } = readActiveRuntimeState(options, owner);
  const target = state.pending?.target;
  if (state.pending?.phase !== 'applying' || target?.eligibility?.windows_setup_update_contract !== 1 ||
      !releaseVersion.test(target.release) ||
      key(targetCli) !== key(join(versionedPrefix(owner, target.release), 'node_modules', 'brain-installer', stableEntries.cli))) {
    throw incompleteGuard({ ...options, setupStep: 'update-before-finish' }, 'apply', 'apply-check', owner, state, runtime);
  }
}

export function verifySetupUpdateProof(options, proof, targetCli) {
  const { state, runtime: { version, runtimeSha256, cli } } = resolveRuntimeState(options, 'proof');
  const matches = proof?.schemaVersion === 1 && ['current', 'updated'].includes(proof.status) &&
    proof.readback?.prepared === true && typeof proof.readback.lifecycleComplete === 'boolean' &&
    (proof.status === 'current' || proof.readback.lifecycleComplete) &&
    Object.keys(proof.versions ?? {}).length === 4 &&
    ['package', 'cli', 'manifest', 'worker'].every(field => proof.versions[field] === version) &&
    proof.runtime?.runtimeSha256 === runtimeSha256 && proof.runtime.version === version &&
    proof.runtime.cli === cli && key(targetCli) === key(cli);
  if (!matches) throw approvedReleaseError('APPROVED_RELEASE_READBACK');
  return { version, baseVersion: state.base.version };
}

export function publishActiveRuntimeState(owner, state, revalidate) {
  revalidate();
  const bytes = Buffer.from(json(state) + '\n');
  const pending = owner.statePath + '.' + randomBytes(12).toString('hex') + '.tmp';
  try {
    writeFileSync(pending, bytes, { flag: 'wx', mode: 0o600, flush: true });
    replaceFileWithRetrySync(pending, owner.statePath, { revalidate });
    if (!safeRead(owner.statePath, 32 * 1024).equals(bytes)) throw approvedReleaseError('APPROVED_RELEASE_STATE');
  } finally {
    rmSync(pending, { force: true });
  }
}
