/** Local settings and the owner's existing daily task share one recovery record. */
import { withManifestSettingsLock } from "./manifest-settings-lock.mjs";
import { withBrainLifecycleLock } from './brain-lifecycle-lock.mjs';
import { assertNoUpdateRecovery } from './pending-update-recovery.mjs';
import { accessSync, closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import { dailyRefreshIdentity, dailyRefreshPrincipal } from './daily-refresh-plan.mjs';
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, installDailyRefreshSchedule, nodePathFromDefinition, reconcileDailyRefreshSchedule, statusDailyRefreshSchedule } from './daily-refresh-scheduler.mjs';
import { retiredLocalFolderOf, writeManifestAtomically as atomicManifest } from './folder-retirement.mjs';
import { prepareFeedAddition, prepareFeedRemoval } from './feed-folders.mjs';
import { restrictWindowsFileToCurrentUser } from './current-user-file.mjs';
import { GOOGLE_CORPORA, setupGoogleManifest } from './installer-google-sources.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const DAILY_OFF = 'Daily imports are off. Turn them on when you’re ready.';
const failure = (message, code = 'MANIFEST_DAILY_RECOVERY_REQUIRED') => Object.assign(new Error(message), { code });
const safeFile = path => {
  const s = lstatSync(path);
  if (!s.isFile() || s.isSymbolicLink() || s.nlink !== 1 ||
      (process.platform !== 'win32' && s.uid !== process.getuid())) throw failure('The settings recovery file is not safely owned.');
  return s;
};
function syncDirectory(path) {
  if (process.platform === 'win32') return;
  const fd = openSync(dirname(path), constants.O_RDONLY | (constants.O_DIRECTORY || 0));
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function manifestDailyTransactionPath(path) {
  return `${resolve(path)}.daily-rebind.json`;
}
function saveIntent(path, value, options) {
  const staged = `${path}.tmp-${randomBytes(12).toString('hex')}`;
  let fd;
  try {
    fd = openSync(staged, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(value)}\n`);
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    if (process.platform === 'win32') (options.protectFile ?? restrictWindowsFileToCurrentUser)(staged);
    if (existsSync(path)) safeFile(path);
    renameSync(staged, path);
    syncDirectory(path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(staged)) unlinkSync(staged);
  }
}
function readIntent(path) {
  if (!existsSync(path)) return null;
  const stat = safeFile(path);
  if (process.platform !== 'win32' && (stat.mode & 0o077)) throw failure('The settings recovery file is not private.');
  let value;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch { throw failure('The settings recovery record could not be read.'); }
  return value;
}

async function dependencies(options) {
  const config = { ...options, ...(options.dailyRefreshOptions || {}) };
  const platform = config.platform ?? process.platform;
  const scheduler = { platform, home: config.home ?? homedir(), ...(config.schedulerOptions || {}),
    ...(config.schedulerAdapter ? { adapter: config.schedulerAdapter } : {}) };
  const buildPlan = config.buildPlan ?? (async (m, path) => {
    const brain = await import('../brain.mjs');
    return brain.buildConfiguredDailyPlan(m, path, config);
  });
  return { config, platform, scheduler, buildPlan };
}
function sameTask(state, definition) {
  return state?.exists === true && state.owned === true && state.definition?.native_contract_valid !== false &&
    state.definition?.definition_hash === definition?.definition_hash &&
    state.definition?.native_definition_hash === definition?.native_definition_hash;
}

function approvedTask(state, plan, scheduler) {
  const native = state.definition?.native_contract;
  const windows = scheduler.platform === 'win32';
  const options = { ...scheduler, nodePath: nodePathFromDefinition(state.definition, scheduler.platform),
    includeOwnerLogon: Boolean(native?.logon_trigger) };
  return sameTask(state, buildDailyRefreshDefinition(plan, options)) ||
    (windows && (sameTask(state, buildDailyRefreshDefinition(plan, { ...options, windowsLegacyGuardedRunner: true })) ||
      sameTask(state, buildDailyRefreshDefinition(plan, { ...options, windowsLegacyDirectRunner: true }))));
}

function exactReadback(status, enabled) {
  return status.installed && status.enabled === enabled && status.verified && status.definition_matches_plan &&
    status.plan_matches_registered_definition && status.registered_node_usable;
}

// These connectors require the owner to edit the flag *before* running the
// command. Prove the prior native hashes by undoing only that command's toggle.
// An unrelated edit (including a hold or cadence change) still needs daily on.
function* priorSourceSettings(manifest, [key, ...rest], connecting) {
  if (!key) { yield manifest; return; }
  yield* priorSourceSettings(manifest, rest, connecting);
  const source = manifest.corpora?.[key];
  if ((source?.enabled === true) !== connecting) return;
  const previous = structuredClone(manifest);
  previous.corpora ??= {};
  previous.corpora[key] = { ...source, enabled: !connecting };
  yield* priorSourceSettings(previous, rest, connecting);
  if (connecting) {
    delete previous.corpora[key].enabled;
    yield* priorSourceSettings(previous, rest, connecting);
    delete previous.corpora[key];
    yield* priorSourceSettings(previous, rest, connecting);
  }
}

export async function rebindDailyAfterSourceToggle(path, manifest, key, connecting, options = {}) {
  const log = options.log ?? console.log;
  if (manifest.operations?.daily_refresh?.enabled !== true) return log(DAILY_OFF);
  const keys = Array.isArray(key) ? key : [key];
  const { config, scheduler, buildPlan } = await dependencies(options.dailyRefreshOptions ?? options);
  const action = ({ assertOwned = () => {} } = {}) => withManifestSettingsLock(path, async () => {
    if (existsSync(manifestDailyTransactionPath(path))) throw failure('An earlier daily settings change needs recovery.');
    safeFile(path);
    if (!isDeepStrictEqual(JSON.parse(readFileSync(path)), manifest)) throw failure('Settings changed during source setup.');
    if (!manifestHasDailyTask(path, config)) return log(DAILY_OFF);
    const plan = await buildPlan(manifest, path);
    const status = statusDailyRefreshSchedule(plan, scheduler);
    if (!status.installed) return log(DAILY_OFF);
    if (!status.enabled) return log('Daily imports are paused. They will stay paused.');
    if (exactReadback(status, true) && status.registered_runner_usable) return;
    const state = status.state;
    const others = plan => plan.sources.filter(row => !keys.includes(row.key));
    let approved = false;
    for (const previous of priorSourceSettings(manifest, keys, connecting)) {
      if (previous === manifest) continue;
      const before = await buildPlan(previous, path);
      if (approvedTask(state, before, scheduler) && isDeepStrictEqual(others(before), others(plan))) {
        approved = true;
        break;
      }
    }
    if (!approved || state.loaded === false || state.loaded_definition_matches === false || !plan.ready || !plan.enabled) {
      throw failure('Review the daily settings and turn daily imports back on.', 'MANIFEST_DAILY_APPROVAL_REQUIRED');
    }
    assertNoUpdateRecovery(plan, scheduler, assertOwned);
    const result = reconcileDailyRefreshSchedule(plan, { ...scheduler, expectedState: state, settingsLockHeld: true });
    const readback = statusDailyRefreshSchedule(plan, scheduler);
    assertOwned();
    if (!result.verified || !exactReadback(readback, true) || !readback.registered_runner_usable ||
        !isDeepStrictEqual(JSON.parse(readFileSync(path)), manifest)) {
      throw failure('The daily task did not match your settings after registration.');
    }
    log('Daily imports are on and match your settings.');
  });
  if (config.lifecycleLockHeld) return action(config);
  return (config.withBrainLifecycleLock ?? options.withBrainLifecycleLock ?? withBrainLifecycleLock)(
    { manifestPath: path, operation: 'daily-schedule', ...config.lifecycleLockOptions }, action);
}
/** Build only the numbered source-review edit. Refuse owner-held or differently bound folders. */
export function setupFolderManifest(manifest, folder) {
  const local = manifest.corpora?.local_folder;
  if (typeof folder !== 'string' || !isAbsolute(folder) || retiredLocalFolderOf(manifest) ||
      (local?.path && (local.path !== folder || local.enabled === false)) ||
      ((local?.path || local?.enabled === true) && local.source && local.source !== 'documents') ||
      manifest.operations?.daily_refresh?.sources?.local_folder?.state === 'held') {
    throw failure('Setup cannot replace this folder choice.', 'MANIFEST_DAILY_APPROVAL_REQUIRED');
  }
  const next = structuredClone(manifest);
  next.corpora ??= {};
  next.corpora.local_folder = { ...local, enabled: true, path: folder, source: 'documents' };
  if (next.operations?.daily_refresh?.sources) next.operations.daily_refresh.sources.local_folder = { state: 'selected' };
  return next;
}

function isSetupBankChange(before, after, beforeManifest, afterManifest, mode) {
  if (mode !== 'save' && mode !== 'rollback') return false;
  const [base, enabled, plan] = mode === 'save'
    ? [beforeManifest, afterManifest, after] : [afterManifest, beforeManifest, before];
  const prior = base.corpora?.bank_feed ?? {};
  const bank = enabled.corpora?.bank_feed;
  if (!bank || (prior.provider && prior.provider !== 'plaid') ||
      ['api_base', 'link_sdk_url', 'link_global'].some(key => Object.hasOwn(prior, key)) ||
      !['sandbox', 'production'].includes(bank.environment) ||
      (prior.enabled === true && (prior.environment ?? 'sandbox') !== bank.environment) ||
      (prior.registered_redirect_uris !== undefined && !Array.isArray(prior.registered_redirect_uris))) return false;
  const domain = String(base.brain?.domain || '');
  let address;
  try { address = new URL(domain.includes('://') ? domain : `https://${domain}`); }
  catch { return false; }
  if (address.protocol !== 'https:' || address.username || address.password || address.port ||
      address.pathname !== '/' || address.search || address.hash) return false;
  const redirect = new URL('/app/connect/bank', address).href;
  const expected = { ...base, corpora: { ...base.corpora, bank_feed: {
    ...prior, enabled: true, provider: 'plaid', environment: bank.environment,
    registered_redirect_uris: [...new Set([...(prior.registered_redirect_uris || []), redirect])],
  } } };
  const source = plan.sources.find(row => row.key === 'bank_feed');
  const nonBank = value => value.sources.filter(row => row.key !== 'bank_feed');
  return isDeepStrictEqual(expected, enabled) && isDeepStrictEqual(before.identity, after.identity) &&
    isDeepStrictEqual(nonBank(before), nonBank(after)) && source?.enabled === true &&
    ((source.class === 'server-managed' && source.owner === 'worker-cron') ||
     (source.class === 'held' && source.selection === 'held' && source.owner === 'none'));
}

// Replay only the reviewed operation, including on restart. A generic manifest
// save still cannot authorize new roots, filters, selections or a new cadence.
function matchesSourceCommand(before, after, previous, intended, edit) {
  let expected = structuredClone(previous);
  let affected;
  if (edit.kind === 'remove-feed') {
    expected = prepareFeedRemoval(previous, edit.source).manifest;
    affected = ['upload'];
  } else if (edit.kind === 'add-feeds') {
    for (const { path, source } of edit.feeds) expected = prepareFeedAddition(expected, path, source).manifest;
    affected = ['upload'];
  } else if (edit.kind === 'folder-off') {
    const local = expected.corpora.local_folder;
    local.enabled = false;
    if (!retiredLocalFolderOf(previous)) {
      Object.assign(local, { retired_at: edit.at, retired_path: local.path, retired_source: local.source || 'documents',
        retired_identity: edit.identity, retired_by: 'brain folder off' });
      if (expected.corpora.upload) Object.assign(expected.corpora.upload, { enabled: false, retired_at: edit.at });
    }
    affected = ['upload', 'local_folder'];
  } else if (edit.kind === 'quickbooks-desktop' && typeof edit.enabled === 'boolean') {
    expected.corpora ??= {};
    expected.corpora.quickbooks_desktop = { ...(!edit.enabled && expected.corpora.quickbooks_desktop),
      enabled: edit.enabled, source: 'quickbooks_desktop' };
    affected = ['quickbooks_desktop'];
  } else return false;
  const others = plan => plan.sources.filter(row => !affected.includes(row.key));
  return isDeepStrictEqual(expected, intended) && isDeepStrictEqual(before.identity, after.identity) &&
    isDeepStrictEqual(others(before), others(after));
}

function validateSourceScope(before, after, beforeManifest, afterManifest, { setupFolder, setupGoogleScopes, setupBank, sourceCommand } = {}) {
  if (sourceCommand && matchesSourceCommand(before, after, beforeManifest, afterManifest, sourceCommand)) return;
  if (setupBank !== undefined) {
    if (isSetupBankChange(before, after, beforeManifest, afterManifest, setupBank)) return;
    throw failure('Setup cannot change the approved daily source scope while saving bank settings.', 'MANIFEST_DAILY_APPROVAL_REQUIRED');
  }
  if (setupFolder !== undefined && before.identity.id === after.identity.id &&
      isDeepStrictEqual(setupFolderManifest(beforeManifest, setupFolder), afterManifest) &&
      isDeepStrictEqual(before.sources.filter(source => source.key !== 'local_folder'),
        after.sources.filter(source => source.key !== 'local_folder')) &&
      after.sources.some(source => source.key === 'local_folder' && source.owner === 'daily-task' && source.status === 'ready')) return;
  if (setupGoogleScopes !== undefined && before.identity.id === after.identity.id &&
      isDeepStrictEqual(setupGoogleManifest(beforeManifest, setupGoogleScopes), afterManifest)) {
    const affected = new Set(setupGoogleScopes.map(scope => GOOGLE_CORPORA[scope]));
    if (isDeepStrictEqual(before.sources.filter(source => !affected.has(source.key)),
      after.sources.filter(source => !affected.has(source.key)))) return;
  }
  // The source hash alone omits connector filters, roots and bank selectors.
  // Changing those requires the existing source/schedule approval route.
  if (before.identity.id !== after.identity.id || before.source_plan_hash !== after.source_plan_hash ||
      !isDeepStrictEqual(beforeManifest.corpora, afterManifest.corpora) ||
      !isDeepStrictEqual(beforeManifest.operations?.daily_refresh, afterManifest.operations?.daily_refresh)) {
    throw failure('This change alters the approved daily source scope or schedule. Use the existing source setup and daily approval route.', 'MANIFEST_DAILY_APPROVAL_REQUIRED');
  }
}
function usableNode(definition, options) {
  const path = definition.node_path;
  const present = (options.nodePathExists ?? existsSync)(path);
  try {
    if (!present || (options.nodePathStat ?? statSync)(path).isFile() !== true) throw new Error();
    (options.nodePathAccess ?? accessSync)(path, constants.X_OK);
  } catch { throw failure('A working Node executable is required before saving these settings.'); }
}
async function finish(path, intent, deps, options) {
  const { scheduler, buildPlan } = deps;
  if (intent.schema_version !== 1 || intent.path_hash !== digest(resolve(path)) || typeof intent.previous_bytes !== 'string' ||
      !intent.previous_definition || typeof intent.enabled !== 'boolean') throw failure('The settings recovery record does not match this file.');
  const previous = JSON.parse(intent.previous_bytes);
  const intended = intent.intended;
  const before = await buildPlan(previous, path);
  const after = await buildPlan(intended, path);
  validateSourceScope(before, after, previous, intended, {
    setupFolder: intent.setup_folder, setupGoogleScopes: intent.setup_google_scopes, setupBank: intent.setup_bank,
    sourceCommand: intent.source_command,
  });
  if (intent.enabled && (!after.enabled || !after.ready)) throw failure('The existing daily imports must remain ready before saving these settings.');
  const desired = buildDailyRefreshDefinition(after, { ...scheduler, includeOwnerLogon: intent.enabled });
  usableNode(desired, scheduler);
  const adapter = scheduler.adapter ?? createNativeDailyRefreshAdapter(scheduler);
  const state = adapter.read(after.identity);
  if (!sameTask(state, intent.previous_definition) && !sameTask(state, intent.intended_definition) && !sameTask(state, desired)) {
    throw failure('The existing daily task changed or is missing. Its recovery record was kept; no task was adopted.');
  }
  // An independent owner disable during recovery always wins over old intent.
  const enabled = intent.enabled && state.enabled === true;
  if (intent.enabled && !enabled) {
    intent.enabled = false;
    saveIntent(manifestDailyTransactionPath(path), intent, options);
  }
  const bytes = readFileSync(path);
  const intendedBytes = Buffer.from(`${JSON.stringify(intended, null, 2)}\n`);
  let result = {};
  if (bytes.equals(Buffer.from(intent.previous_bytes))) {
    result = await (options.writeManifest ?? atomicManifest)(path, intended, {
      ...options, expectedOriginalBytes: bytes, backupTag: `daily-settings-${intent.id}`,
    });
  } else if (!bytes.equals(intendedBytes)) {
    throw failure('The settings changed outside this transaction. The recovery record was kept; nothing was overwritten.');
  }
  await options.onBoundary?.('manifest-saved');
  const rebound = reconcileDailyRefreshSchedule(after, { ...scheduler, adapter, enabled, expectedState: state, settingsLockHeld: true });
  await options.onBoundary?.('task-rebound');
  const readback = statusDailyRefreshSchedule(after, { ...scheduler, adapter, includeOwnerLogon: enabled });
  if (!rebound.verified || !exactReadback(readback, enabled) ||
      !readFileSync(path).equals(intendedBytes)) throw failure('The settings and daily task did not read back exactly. The recovery record was kept.');
  await options.onBoundary?.('verified');
  unlinkSync(manifestDailyTransactionPath(path));
  syncDirectory(manifestDailyTransactionPath(path));
  await options.onBoundary?.('intent-cleared');
  return { ...result, previous_definition_hash: intent.previous_definition.definition_hash,
    definition_hash: rebound.definition.definition_hash,
    daily: { installed: true, enabled, verified: true, changed: rebound.changed } };
}

export async function recoverManifestDailyTransaction(path, options = {}) {
  const journal = manifestDailyTransactionPath(path);
  if (!existsSync(journal)) return { recovered: false };
  // launchd's RunAtLoad can start the new invocation before the writer's
  // final readback. Wait only for a proved live writer, never for unsafe state.
  for (let attempt = 0; ; attempt++) {
    try {
      return await withManifestSettingsLock(path, async () => {
        const intent = readIntent(journal);
        if (!intent) return { recovered: false };
        const result = await finish(path, intent, await dependencies(options), options);
        return { ...result, recovered: true };
      });
    } catch (error) {
      if (error?.code !== 'MANIFEST_DAILY_BUSY' || attempt >= 300) throw error;
      await (options.sleep ?? (ms => new Promise(done => setTimeout(done, ms))))(100);
    }
  }
}

/** Inspect only the local native task. Never probe source sign-in for a save. */
export function manifestHasDailyTask(path, options = {}) {
  if (existsSync(manifestDailyTransactionPath(path))) return true;
  safeFile(path);
  const previous = JSON.parse(readFileSync(path, 'utf8'));
  const config = options.dailyRefreshOptions ?? options;
  const platform = config.platform ?? process.platform;
  if (!['darwin', 'win32'].includes(platform) || !(previous.client?.slug || previous.brain?.domain ||
      previous.brain?.worker_name || previous.infrastructure?.cloudflare?.d1_database_id)) return false;
  const scheduler = { platform, home: config.home ?? homedir(), ...(config.schedulerOptions || {}),
    ...(config.schedulerAdapter ? { adapter: config.schedulerAdapter } : {}) };
  const identity = dailyRefreshIdentity(previous, config.principal ?? dailyRefreshPrincipal({ platform, home: scheduler.home }));
  const state = (scheduler.adapter ?? createNativeDailyRefreshAdapter(scheduler)).read(identity);
  if (state?.exists && state.owned !== true) throw failure('A foreign daily task was found. No settings were changed.');
  return state?.exists === true;
}

/** Read-only guard for commands that perform other work before persisting settings. */
export async function preflightManifestDailyTransaction(path, intended, options = {}) {
  return withManifestSettingsLock(path, async () => {
    if (existsSync(manifestDailyTransactionPath(path))) throw failure('An earlier settings change needs recovery before this operation.');
    if (!manifestHasDailyTask(path, options)) return;
    const bytes = readFileSync(path);
    if (options.expectedOriginalBytes && !bytes.equals(options.expectedOriginalBytes)) throw failure('The settings changed before this edit began.');
    const previous = JSON.parse(bytes);
    const { buildPlan, scheduler } = await dependencies(options);
    const before = await buildPlan(previous, path);
    const after = await buildPlan(intended, path);
    validateSourceScope(before, after, previous, intended, options);
    const status = statusDailyRefreshSchedule(before, scheduler);
    if (status.enabled && (!after.ready || !after.enabled)) throw failure('The existing daily imports must remain ready before saving these settings.');
    usableNode(buildDailyRefreshDefinition(after, scheduler), scheduler);
  });
}

export async function commitManifestDailyTransaction(path, intended, options = {}) {
  const journal = manifestDailyTransactionPath(path);
  const action = async () => {
    const deps = await dependencies(options);
    const pending = readIntent(journal);
    if (pending) {
      await finish(path, pending, deps, options);
      if (!isDeepStrictEqual(intended, pending.intended)) throw failure('The earlier settings change was recovered. Rerun this edit using the current settings.');
    }
    safeFile(path);
    const bytes = readFileSync(path);
    if (options.expectedOriginalBytes && !bytes.equals(options.expectedOriginalBytes)) throw failure('The settings changed before this edit began.');
    const previous = JSON.parse(bytes);
    if (isDeepStrictEqual(previous, intended)) return { changed: false };
    const { platform, config, scheduler, buildPlan } = deps;
    // No source/credential probes are needed when there is no existing task.
    let state = null;
    if (['darwin', 'win32'].includes(platform) && (previous.client?.slug || previous.brain?.domain ||
        previous.brain?.worker_name || previous.infrastructure?.cloudflare?.d1_database_id)) {
      const identity = dailyRefreshIdentity(previous, config.principal ?? dailyRefreshPrincipal({ platform, home: scheduler.home }));
      state = (scheduler.adapter ?? createNativeDailyRefreshAdapter(scheduler)).read(identity);
      if (state?.exists && state.owned !== true) throw failure('A foreign daily task was found. No settings were changed.');
    }
    if (!state?.exists) return (options.writeManifest ?? atomicManifest)(path, intended, options);
    const before = await buildPlan(previous, path);
    const after = await buildPlan(intended, path);
    validateSourceScope(before, after, previous, intended, options);
    if (!approvedTask(state, before, scheduler)) throw failure('The existing task is already out of date. Its approval must be checked before saving settings.');
    if (state.enabled === true && (!after.enabled || !after.ready)) throw failure('The existing daily imports must remain ready before saving these settings.');
    usableNode(buildDailyRefreshDefinition(after, scheduler), scheduler);
    const intent = { schema_version: 1, id: randomBytes(12).toString('hex'), path_hash: digest(resolve(path)),
      previous_bytes: bytes.toString('utf8'), intended: JSON.parse(JSON.stringify(intended)), previous_definition: state.definition,
      ...(options.setupFolder === undefined ? {} : { setup_folder: options.setupFolder }),
      ...(options.setupGoogleScopes === undefined ? {} : { setup_google_scopes: options.setupGoogleScopes }),
      ...(options.setupBank === undefined ? {} : { setup_bank: options.setupBank }),
      ...(options.sourceCommand === undefined ? {} : { source_command: options.sourceCommand }),
      intended_definition: buildDailyRefreshDefinition(after, { ...scheduler, includeOwnerLogon: state.enabled === true }), enabled: state.enabled === true };
    // Write ahead: a process loss after settings rename must never lose intent.
    saveIntent(journal, intent, options);
    await options.onBoundary?.('intent-saved');
    return finish(path, intent, deps, options);
  };
  return options.settingsLockHeld ? action() : withManifestSettingsLock(path, action);
}

export async function reconcileDailyDefinitionAfterManifestEdit(manifestPath, options = {}) {
  const buildConfiguredDailyPlan = options.buildPlan ?? (await dependencies(options)).buildPlan;
  const loadManifest = path => ({ m: JSON.parse(readFileSync(path, 'utf8')) });
  const previousManifest = options.previousManifest;
  if (!previousManifest || typeof previousManifest !== "object") {
    throw new Error("DAILY_RECONCILE_FAILED: the prior manifest is required");
  }
  const planOptions = options.dailyRefreshOptions || options;
  const schedulerOptions = {
    platform: planOptions.platform ?? process.platform,
    ...(planOptions.schedulerOptions || {}),
    ...(planOptions.schedulerAdapter ? { adapter: planOptions.schedulerAdapter } : {}),
  };
  const before = options.beforePlan ?? await buildConfiguredDailyPlan(previousManifest, manifestPath, planOptions);
  const status = options.beforeStatus ?? statusDailyRefreshSchedule(before, schedulerOptions);
  if (status.installed !== true) return Object.freeze({ installed: false, changed: false });

  const afterManifest = options.afterPlan
    ? null
    : options.afterManifest ?? (options.loadManifest ?? loadManifest)(manifestPath).m;
  const after = options.afterPlan ?? await buildConfiguredDailyPlan(afterManifest, manifestPath, planOptions);
  if (before.source_plan_hash !== after.source_plan_hash) {
    const error = new Error("DAILY_RECONCILE_FAILED: the source plan changed during an answer setup edit");
    error.code = "DAILY_RECONCILE_FAILED";
    throw error;
  }

  if (status.enabled === true && after.ready !== true) {
    const error = new Error(
      "DAILY_RECONCILE_FAILED: enabled daily imports would be paused by this answer setup edit",
    );
    error.code = "DAILY_RECONCILE_FAILED";
    throw error;
  }
  if (options.prepareOnly === true) {
    return Object.freeze({
      installed: true,
      enabled: status.enabled === true,
      changed: false,
      ready: after.ready === true,
    });
  }

  if (status.enabled === true) {
    const installed = (options.installDailyRefreshSchedule ?? installDailyRefreshSchedule)(after, schedulerOptions);
    if (installed?.verified !== true) {
      const error = new Error("DAILY_RECONCILE_FAILED: the daily definition did not pass exact readback");
      error.code = "DAILY_RECONCILE_FAILED";
      throw error;
    }
    return Object.freeze({ installed: true, enabled: true, changed: installed.changed !== false, verified: true });
  }

  const paused = (options.reconcileDailyRefreshSchedule ?? reconcileDailyRefreshSchedule)(after, {
    ...schedulerOptions,
    enabled: false,
    ...(status.state?.definition ? { authorizedDefinition: status.state.definition } : {}),
  });
  if (paused?.verified !== true || paused?.enabled !== false) {
    const error = new Error("DAILY_RECONCILE_FAILED: the daily definition could not remain safely paused");
    error.code = "DAILY_RECONCILE_FAILED";
    throw error;
  }
  return Object.freeze({ installed: true, enabled: false, changed: paused.changed !== false, verified: true });
}
