/** Owner-selected physical folders, shared by installation and settings. */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { captureChosenRootBinding, assertChosenRootBinding, chosenSourceForBinding, summarizeChosenWalk, validateChosenRootBinding } from '../ingest/chosen-root.mjs';
import { prepareFeedAddition, uploadFolderEntriesOf } from "./feed-folders.mjs";
import { withManifestSettingsLock } from './manifest-settings-lock.mjs';
import { writeManifestAtomically } from './folder-retirement.mjs';

export const CHOSEN_FOLDERS_CONTRACT = 'chosen-folders-v1';
export const CHOSEN_RETAINED_COPY = 'Folders removed from this selection stop refreshing. Files already brought into your Brain are kept. Nothing on your computer is deleted.';
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fingerprint = value => hash(JSON.stringify(value));
const inside = (parent, child) => {
  const path = relative(parent, child);
  return path === '' || path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};
const sourcePattern = /^chosen-[a-f0-9]{24}$/u;
const requireInitialRun = result => {
  const originals = result?.original_files;
  const accountedOmissions = Array.isArray(originals) && originals.length > 0 &&
    originals.every(row => row.accepted === row.candidates && row.not_accepted === 0) &&
    originals.some(row => row.count?.waiting_files > 0 || row.count?.waiting_folders > 0 || row.count?.skipped_files > 0);
  // A zero-resident folder has no accepted-work timestamp for the normal
  // runner to certify. Its measured waiting count still permits daily setup;
  // keep the runner's failed evidence and report the omissions as incomplete.
  if (!['complete', 'partial'].includes(result?.status) && !(result?.status === 'failed' && accountedOmissions)) {
    fail('CHOSEN_INITIAL_RUN_INCOMPLETE', 'The first scheduled folder check did not finish.');
  }
  return result;
};

export function chosenFolderEntries(manifest) {
  const config = manifest?.corpora?.chosen_folders;
  if (!config) return [];
  if (config.version !== 1 || !Array.isArray(config.roots) || config.roots.length > 128) {
    fail('CHOSEN_SELECTION_INVALID', 'The saved folder selection needs to be chosen again in settings.');
  }
  const sources = new Set();
  return config.roots.map(root => {
    if (!sourcePattern.test(root?.source) || typeof root.path !== 'string' || !isAbsolute(root.path) || sources.has(root.source)) {
      fail('CHOSEN_SELECTION_INVALID', 'The saved folder selection needs to be chosen again in settings.');
    }
    sources.add(root.source);
    return root;
  });
}

export function assertCurrentChosenRoot(manifest, root) {
  const current = manifest?.corpora?.chosen_folders?.enabled === true && chosenFolderEntries(manifest)
    .find(row => row.source === root.source);
  if (!current || !isDeepStrictEqual(current, root) || root.path !== root.binding?.realpath ||
      root.source !== chosenSourceForBinding(root.binding)) {
    fail('CHOSEN_ROOT_IDENTITY_CHANGED', 'This folder is no longer in the saved selection. Its existing Brain files are kept.');
  }
  assertChosenRootBinding(root.binding);
  return current;
}

function validateRequest(request) {
  if (request?.contract !== CHOSEN_FOLDERS_CONTRACT || !['replace', 'add', 'remove'].includes(request.operation) ||
      !['pick', 'all'].includes(request.mode) ||
      Object.keys(request).some(key => !['contract', 'operation', 'mode', 'paths', 'sources', 'count_budget_ms'].includes(key))) {
    fail('CHOSEN_REQUEST_INVALID', 'The folder selection request needs to be prepared again.');
  }
  const paths = request.paths ?? [];
  const sources = request.sources ?? [];
  if (!Array.isArray(paths) || paths.length > 128 || paths.some(path => typeof path !== 'string' || !isAbsolute(path)) ||
      !Array.isArray(sources) || sources.some(source => typeof source !== 'string' || !sourcePattern.test(source)) ||
      request.operation === 'remove' && (paths.length || request.mode !== 'pick') ||
      request.operation !== 'remove' && sources.length || request.mode === 'all' && paths.length) {
    fail('CHOSEN_REQUEST_INVALID', 'The folder selection request needs to be prepared again.');
  }
  const budget = request.count_budget_ms ?? 30_000;
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > 300_000) fail('CHOSEN_REQUEST_INVALID', 'The folder count time limit is invalid.');
  return { ...request, paths, sources, count_budget_ms: budget };
}

function selectedRoots(manifest, request, options) {
  const prior = chosenFolderEntries(manifest);
  if (request.operation === 'remove') {
    if (request.sources.some(source => !prior.some(root => root.source === source))) {
      fail('CHOSEN_REQUEST_INVALID', 'One of these folders is no longer in the saved selection.');
    }
    return prior.filter(root => !request.sources.includes(root.source));
  }
  const paths = request.mode === 'all'
    ? [join(options.home ?? homedir(), 'Desktop'), join(options.home ?? homedir(), 'Documents')]
    : request.paths;
  const physicalHome = request.mode === 'all' ? captureChosenRootBinding(options.home ?? homedir()).realpath : null;
  const requested = paths.map(path => {
    const binding = captureChosenRootBinding(path);
    if (request.mode === 'all') {
      const parts = binding.realpath.split(sep);
      const leaf = parts.at(-1);
      // A special-folder alias is not consent to its account, provider or
      // home ancestor. This guard applies only to All; explicit Pick remains
      // provider-neutral, including an intentionally selected sync root.
      const broadProvider = /^(?:dropbox(?:[ (\-].*)?|onedrive(?:[ \-].*)?|googledrive(?:[ \-].*)?|google drive|my drive|shared drives|box(?:[ \-].*)?)$/iu.test(leaf);
      const cloudStorage = parts.lastIndexOf('CloudStorage');
      const broadCloudStorage = cloudStorage >= 1 && parts[cloudStorage - 1] === 'Library' && parts.length - cloudStorage <= 2;
      const sharePoint = parts.some(part => /^sharepoint(?:$|[ _\-])/iu.test(part));
      if (inside(binding.realpath, physicalHome) || broadProvider || broadCloudStorage || sharePoint) {
        fail('CHOSEN_ALL_ROOT_UNSAFE', 'Desktop or Documents points to a broader location. Use Pick to choose the intended folders. Your current settings are kept.');
      }
    }
    return { path: binding.realpath, source: chosenSourceForBinding(binding), binding };
  });
  const combined = [...(request.operation === 'add' ? prior : []), ...requested];
  // An explicitly selected parent already authorizes its descendants. Remove
  // redundant nested legs so a file is counted and loaded only once.
  const sorted = combined.sort((a, b) => a.path.length - b.path.length || a.path.localeCompare(b.path));
  return sorted.reduce((roots, root) => {
    if (!roots.some(parent => inside(parent.path, root.path))) roots.push(root);
    return roots;
  }, []).sort((a, b) => a.source.localeCompare(b.source));
}

function assertNoOtherLocalReader(manifest, roots, prior) {
  const uploads = manifest.corpora?.upload;
  const other = uploads?.enabled === true ? (uploads.folders ?? []).map(row => typeof row === 'string' ? { path: row } : row) : [];
  const watched = manifest.corpora?.local_folder;
  if (watched?.enabled === true && watched.path) other.push(watched);
  // Also protect removed selections: another broad active reader would make
  // "stops refreshing" untrue. Preserve its settings and ask for one review.
  for (const row of other) {
    if (typeof row.path !== 'string' || !isAbsolute(row.path)) fail('CHOSEN_READER_OVERLAP', 'Another saved folder reader needs review before this selection can change.');
    let physical;
    try { physical = (captureChosenRootBinding(row.path)).realpath; } catch { physical = resolve(row.path); }
    if ([...roots, ...prior].some(root => row.source === root.source || inside(physical, root.path) || inside(root.path, physical))) {
      fail('CHOSEN_READER_OVERLAP', 'Another saved folder reader covers this selection. Review that reader in settings first. Your current settings are kept.');
    }
  }
}

export function manifestWithChosenFolders(manifest, roots) {
  const next = structuredClone(manifest);
  next.corpora ??= {};
  next.corpora.chosen_folders = { version: 1, enabled: roots.length > 0, roots: structuredClone(roots) };
  // Absence means the owner's existing automatic all-source policy. Creating
  // a partial explicit map here would strand every other enabled source.
  const selections = next.operations?.daily_refresh?.sources;
  if (selections) {
    if (roots.length) selections.chosen_folders = { state: 'selected' };
    else delete selections.chosen_folders;
  }
  return next;
}

export function folderLoadLocalTarget(manifest, path) {
  if (!isAbsolute(path)) throw new Error("Choose an absolute folder path.");
  const binding = captureChosenRootBinding(path);
  const canonical = binding.realpath;
  const prefixes = manifest.safety?.private_path_prefixes ?? [];
  if (canonical.split(sep).some(part => prefixes.some(p => p && part.toLowerCase().startsWith(p.toLowerCase())))) {
    throw new Error("This folder is excluded by the Brain's private path settings.");
  }
  const existing = uploadFolderEntriesOf(manifest.corpora?.upload).find(entry => entry.path && resolve(entry.path) === canonical);
  if (existing && manifest.corpora.upload.enabled) {
    const source = existing.source || "upload";
    prepareFeedAddition(manifest, path, source, {chosenLocationOnly:true});
    return {manifest:structuredClone(manifest), key:"upload", source, path:canonical};
  }
  const source = chosenSourceForBinding(binding);
  prepareFeedAddition(manifest, path, source, {chosenLocationOnly:true});
  const prior = chosenFolderEntries(manifest);
  const exact = prior.find(row => row.path === canonical);
  if (exact) {
    assertCurrentChosenRoot(manifest, exact);
    return {manifest:structuredClone(manifest),key:"chosen_folders",source:exact.source,path:canonical};
  }
  if (prior.length >= 128 || prior.some(row => inside(row.path,canonical) || inside(canonical,row.path))) {
    throw new Error("The selection overlaps another chosen folder or exceeds the saved folder limit.");
  }
  const roots = [...prior,{source,path:canonical,binding}];
  assertNoOtherLocalReader(manifest,roots,prior);
  const next = manifestWithChosenFolders(manifest,roots);
  const choice = manifest.operations?.daily_refresh?.sources?.chosen_folders;
  if (choice) next.operations.daily_refresh.sources.chosen_folders = choice;
  return {manifest:next,key:"chosen_folders",source,path:canonical};
}

export async function previewChosenFolders(manifestPath, rawRequest, options = {}) {
  if ((options.platform ?? process.platform) !== 'darwin') fail('CHOSEN_PLATFORM_UNSUPPORTED', 'Choose synced folders on a Mac for this version.');
  const request = validateRequest(rawRequest);
  const bytes = readFileSync(manifestPath);
  const manifest = JSON.parse(bytes);
  const roots = selectedRoots(manifest, request, options);
  if (roots.length > 128) fail('CHOSEN_REQUEST_INVALID', 'Choose no more than 128 separate folders. Your current settings are kept.');
  const prior = chosenFolderEntries(manifest);
  assertNoOtherLocalReader(manifest, roots, prior);
  const { walk } = roots.length ? options.ingest ?? await import('../ingest/run.mjs') : { walk: null };
  const now = options.now ?? Date.now;
  const deadlineAt = now() + request.count_budget_ms;
  const counts = [];
  for (const root of roots) {
    validateChosenRootBinding(root.binding);
    const result = now() >= deadlineAt
      ? { files: [], skipped: [{ path: '.', subtree: true, bounded: true, reason_code: 'local_walk_bounded', scope: 'subtree' }],
        complete: true, bounded: true, scannedEntries: 0 }
      : walk(root.path, { photos: manifest.safety?.ocr?.photos !== false, privatePrefixes: manifest.safety?.private_path_prefixes ?? [],
        chosenRootBinding: root.binding, deadlineAt, now, ...(options.cloudMetadata ? { cloudMetadata: options.cloudMetadata } : {}) });
    counts.push({ source: root.source, ...summarizeChosenWalk(result, root.binding), bounded: result.bounded,
      held: result.complete !== true && !result.bounded });
  }
  const total = key => counts.reduce((sum, count) => sum + count[key], 0);
  const count = {
    unit: 'original_files', files_now: total('files_now'), waiting_files: total('waiting_files'),
    waiting_folders: total('waiting_folders'), skipped_files: total('skipped_files'), unsupported_files: total('unsupported_files'),
    metadata_waiting_files: total('metadata_waiting_files'), metadata_waiting_folders: total('metadata_waiting_folders'),
    exact: counts.every(count => count.exact), time_cap_hit: counts.some(count => count.bounded),
    held_roots: counts.filter(count => count.held).length,
  };
  count.display = `${count.exact ? '' : 'at least '}${count.files_now}`;
  const plan = { contract: CHOSEN_FOLDERS_CONTRACT, manifest_sha256: hash(bytes), request, roots, counts, count,
    removed_sources: prior.filter(root => !roots.some(next => next.source === root.source)).map(root => root.source) };
  return { ...plan, approval: fingerprint(plan), ready: !count.time_cap_hit && count.held_roots === 0 &&
      count.metadata_waiting_files === 0 && count.metadata_waiting_folders === 0,
    retained: CHOSEN_RETAINED_COPY };
}

export const chosenFoldersTransactionPath = manifestPath => `${resolve(manifestPath)}.chosen-folders-transaction.json`;

function privateJson(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.platform !== 'win32' &&
      (stat.uid !== process.getuid() || (stat.mode & 0o077)))) fail('CHOSEN_RECOVERY_REQUIRED', 'The saved folder recovery record needs review.');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  const same = (left, right) => left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && right.nlink === 1 && right.isFile();
  try {
    const opened = fstatSync(fd);
    if (!same(stat, opened)) fail('CHOSEN_RECOVERY_REQUIRED', 'The saved folder recovery record changed.');
    const bytes = readFileSync(fd);
    if (!same(opened, fstatSync(fd)) || !same(opened, lstatSync(path)) || bytes.length !== opened.size) {
      fail('CHOSEN_RECOVERY_REQUIRED', 'The saved folder recovery record changed.');
    }
    return JSON.parse(bytes);
  } finally { closeSync(fd); }
}

function removeRecoveryRecord(path) {
  unlinkSync(path);
  const directory = openSync(dirname(path), constants.O_RDONLY);
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function savePrivateJson(path, value) {
  const temporary = `${path}.tmp-${randomBytes(12).toString('hex')}`;
  let fd;
  try {
    fd = openSync(temporary, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); closeSync(fd); fd = undefined;
    if (existsSync(path)) privateJson(path);
    renameSync(temporary, path);
    const directory = openSync(dirname(path), constants.O_RDONLY);
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function checkedDaily(status, enabled) {
  const schedule = status?.schedule;
  if (!schedule || (enabled ? schedule.installed !== true || schedule.enabled !== true ||
      schedule.plan_matches_registered_definition !== true || schedule.registered_runner_usable !== true ||
      schedule.registered_node_usable !== true : schedule.installed !== false)) {
    fail('CHOSEN_DAILY_NOT_VERIFIED', 'Daily refresh could not be verified for the saved folder selection.');
  }
}

/** Off/edit/wait/on/run/status uses only the ordinary daily runner. The private
 * recovery journal survives process loss; accepted Brain documents are never
 * deleted during rollback. All writes occur under the Brain lifecycle lease. */
export async function applyChosenFolders(manifestPath, input, options = {}) {
  if (!input?.plan || input.approve !== input.plan.approval) fail('CHOSEN_APPROVAL_REQUIRED', 'The folder selection needs its Go approval.');
  if (!options.daily || !options.withLifecycle) throw new TypeError('chosen folders need the normal daily and lifecycle adapters');
  return options.withLifecycle({ manifestPath, operation: 'chosen-folders', ...(options.lifecycleLockOptions ?? {}) }, lease =>
    withManifestSettingsLock(manifestPath, async () => {
      const assertOwned = () => lease.assertOwned();
      assertOwned();
      const journalPath = chosenFoldersTransactionPath(manifestPath);
      if (existsSync(journalPath)) fail('CHOSEN_RECOVERY_REQUIRED', 'The previous folder settings change needs to finish recovering first.');
      const current = await previewChosenFolders(manifestPath, input.plan.request, options);
      if (!current.ready || current.approval !== input.approve) fail('CHOSEN_PREVIEW_CHANGED', 'The folder count or settings changed. Count the chosen folders again before Go.');
      const beforeBytes = readFileSync(manifestPath);
      const before = JSON.parse(beforeBytes);
      const next = manifestWithChosenFolders(before, current.roots);
      const dailyOptions = { quiet: true, silent: true, lifecycleLockHeld: true, assertOwned };
      const daily = (action, extra = {}) => { assertOwned(); return options.daily(action, manifestPath, { ...dailyOptions,
        ...(['off', 'on'].includes(action) ? { dailyIntentWriteOptions: { expectedOriginalBytes: readFileSync(manifestPath) } } : {}), ...extra }); };
      const prior = await daily('status', { localOnly: true });
      if (prior.schedule?.installed && (prior.plan?.enabled !== prior.schedule.enabled ||
          prior.schedule.plan_matches_registered_definition !== true || prior.schedule.registered_runner_usable !== true ||
          prior.schedule.registered_node_usable !== true)) {
        fail('CHOSEN_DAILY_NOT_VERIFIED', 'The previous daily schedule needs review before this folder selection changes.');
      }
      const wait = options.wait ?? (milliseconds => new Promise(done => setTimeout(done, milliseconds)));
      const writer = options.writeManifest ?? writeManifestAtomically;
      const changed = !isDeepStrictEqual(before, next);
      if (!readFileSync(manifestPath).equals(beforeBytes)) fail('CHOSEN_PREVIEW_CHANGED', 'The settings changed before this selection could be saved. Count the folders again.');
      if (!changed && prior.schedule?.installed && prior.schedule?.enabled) {
        checkedDaily(prior, true);
        const run = requireInitialRun(await daily('run', { chosenFolderPreviews: Object.fromEntries(current.counts.map(count => [count.source, count.fingerprint])) }));
        const status = await daily('status'); checkedDaily(status, true);
        return { contract: CHOSEN_FOLDERS_CONTRACT, status: 'saved', changed: false, count: current.count, run, daily: status, retained: CHOSEN_RETAINED_COPY };
      }
      const backupPath = `${resolve(manifestPath)}.before-chosen-folders-${randomBytes(12).toString('hex')}.json`;
      const backup = openSync(backupPath, 'wx', 0o600);
      try { writeFileSync(backup, beforeBytes); fsyncSync(backup); } finally { closeSync(backup); }
      if (!readFileSync(backupPath).equals(beforeBytes)) fail('CHOSEN_RECOVERY_REQUIRED', 'The previous settings backup could not be verified.');
      const journal = { contract: CHOSEN_FOLDERS_CONTRACT, stage: 'prepared', backup: backupPath,
        before_sha256: hash(beforeBytes), owned_sha256: hash(beforeBytes),
        roots: current.roots,
        prior_installed: prior.schedule?.installed === true, prior_enabled: prior.schedule?.enabled === true,
        prior_state: { identity: prior.plan?.identity, exists: prior.schedule?.installed === true,
          enabled: prior.schedule?.enabled === true, definition: prior.schedule?.state?.definition } };
      savePrivateJson(journalPath, journal);
      const record = stage => {
        journal.stage = stage; journal.owned_sha256 = hash(readFileSync(manifestPath)); savePrivateJson(journalPath, journal);
      };
      try {
        const off = await daily('off'); checkedDaily(off, false); record('paused');
        assertOwned();
        const paused = JSON.parse(readFileSync(manifestPath));
        const expectedPaused = structuredClone(before);
        expectedPaused.operations ??= {}; expectedPaused.operations.daily_refresh ??= {};
        expectedPaused.operations.daily_refresh.enabled = false;
        if (!isDeepStrictEqual(paused, expectedPaused)) fail('CHOSEN_RECOVERY_REQUIRED', 'Another settings change was preserved. Folder recovery needs review.');
        const intended = manifestWithChosenFolders(paused, current.roots);
        writer(manifestPath, intended, { backupLabel: 'chosen-folders', includeMilliseconds: true,
          expectedOriginalBytes: readFileSync(manifestPath) });
        record('saved');
        await wait(1100); assertOwned();
        if (hash(readFileSync(manifestPath)) !== journal.owned_sha256) fail('CHOSEN_RECOVERY_REQUIRED', 'Another settings change was preserved. Folder recovery needs review.');
        // Removing the last local source leaves the task off if nothing else
        // is runnable. Unrelated selected and held sources retain their state.
        const canSchedule = current.roots.length > 0 || (off.plan?.sources ?? []).some(source =>
          source.key !== 'chosen_folders' && source.class === 'machine-pull' && source.owner === 'daily-task' && source.status === 'ready');
        let run = null;
        if (canSchedule) {
          const enabled = await daily('on'); checkedDaily(enabled, true); record('enabled');
          run = requireInitialRun(await daily('run', { chosenFolderPreviews: Object.fromEntries(current.counts.map(count => [count.source, count.fingerprint])) }));
          record('ran');
        }
        const status = await daily('status'); checkedDaily(status, canSchedule); record('verified');
        removeRecoveryRecord(journalPath);
        return { contract: CHOSEN_FOLDERS_CONTRACT, status: 'saved', changed, count: current.count,
          removed_sources: current.removed_sources, run, daily: status, retained: CHOSEN_RETAINED_COPY };
      } catch (error) {
        // The daily command may have restored its own intent on failure. Its
        // only permitted delta is the daily enabled bit; keep all other edits.
        const currentBytes = readFileSync(manifestPath);
        const actual = JSON.parse(currentBytes);
        const owned = manifestWithChosenFolders(before, current.roots);
        const withoutIntent = value => {
          const copy = structuredClone(value);
          if (copy.operations?.daily_refresh) delete copy.operations.daily_refresh.enabled;
          return copy;
        };
        if (hash(currentBytes) !== journal.owned_sha256 && !isDeepStrictEqual(withoutIntent(actual), withoutIntent(owned)) &&
            !isDeepStrictEqual(withoutIntent(actual), withoutIntent(before))) {
          fail('CHOSEN_RECOVERY_REQUIRED', 'Another settings change was preserved. Folder recovery needs review before retrying.');
        }
        record('rollback');
        try {
          await wait(1100);
          const off = await daily('off'); checkedDaily(off, false); record('rollback-paused');
          writer(manifestPath, before, { backupLabel: 'chosen-folders-rollback', includeMilliseconds: true,
            expectedOriginalBytes: readFileSync(manifestPath) });
          record('rollback-saved');
          await wait(1100);
          if (journal.prior_installed) {
            if (journal.prior_enabled) checkedDaily(await daily('on'), true);
            else if (options.restoreSchedule) await options.restoreSchedule(journal.prior_state);
            else fail('CHOSEN_RECOVERY_REQUIRED', 'The previous paused daily schedule needs review.');
          }
          record('rolled-back');
          removeRecoveryRecord(journalPath);
        } catch { fail('CHOSEN_RECOVERY_REQUIRED', 'Your saved files are kept. The previous folder settings need recovery before trying again.'); }
        fail('CHOSEN_APPLY_ROLLED_BACK', 'Your previous folder settings are restored. Files already brought in are kept. Try choosing the folders again.');
      }
    }));
}

/** A resumed helper first offers its same local operation a recovery pass.
 * Never overwrite an unrelated edit or adopt a foreign recovery artifact. */
export async function recoverChosenFolders(manifestPath, options = {}) {
  const journalPath = chosenFoldersTransactionPath(manifestPath);
  if (!existsSync(journalPath)) return { contract: CHOSEN_FOLDERS_CONTRACT, status: 'unchanged', recovered: false };
  return options.withLifecycle({ manifestPath, operation: 'chosen-folders-recovery', ...(options.lifecycleLockOptions ?? {}) }, lease =>
    withManifestSettingsLock(manifestPath, async () => {
      const journal = privateJson(journalPath);
      const prefix = `${resolve(manifestPath)}.before-chosen-folders-`;
      if (journal.contract !== CHOSEN_FOLDERS_CONTRACT || typeof journal.backup !== 'string' ||
          !journal.backup.startsWith(prefix) || !/^[a-f0-9]{24}\.json$/u.test(journal.backup.slice(prefix.length)) ||
          !Array.isArray(journal.roots)) fail('CHOSEN_RECOVERY_REQUIRED', 'The saved folder recovery record needs review.');
      const before = privateJson(journal.backup);
      if (hash(readFileSync(journal.backup)) !== journal.before_sha256) fail('CHOSEN_RECOVERY_REQUIRED', 'The saved folder recovery backup needs review.');
      const actual = JSON.parse(readFileSync(manifestPath));
      const withoutIntent = value => {
        const copy = structuredClone(value);
        if (copy.operations?.daily_refresh) delete copy.operations.daily_refresh.enabled;
        return copy;
      };
      const approved = manifestWithChosenFolders(before, journal.roots);
      if (!isDeepStrictEqual(withoutIntent(actual), withoutIntent(before)) &&
          !isDeepStrictEqual(withoutIntent(actual), withoutIntent(approved))) {
        fail('CHOSEN_RECOVERY_REQUIRED', 'Another settings change was preserved. Folder recovery needs review.');
      }
      const wait = options.wait ?? (milliseconds => new Promise(done => setTimeout(done, milliseconds)));
      const daily = (action, extra = {}) => {
        lease.assertOwned(); return options.daily(action, manifestPath, { quiet: true, silent: true,
          lifecycleLockHeld: true, assertOwned: () => lease.assertOwned(), ...extra });
      };
      await wait(1100);
      checkedDaily(await daily('off'), false);
      lease.assertOwned();
      (options.writeManifest ?? writeManifestAtomically)(manifestPath, before, {
        backupLabel: 'chosen-folders-recovery', includeMilliseconds: true, expectedOriginalBytes: readFileSync(manifestPath) });
      await wait(1100);
      if (journal.prior_installed) {
        if (journal.prior_enabled) checkedDaily(await daily('on'), true);
        else if (options.restoreSchedule) await options.restoreSchedule(journal.prior_state);
        else fail('CHOSEN_RECOVERY_REQUIRED', 'The previous paused daily schedule needs review.');
      }
      lease.assertOwned();
      removeRecoveryRecord(journalPath);
      return { contract: CHOSEN_FOLDERS_CONTRACT, status: 'recovered', recovered: true, retained: CHOSEN_RETAINED_COPY };
    }));
}

export async function runChosenFoldersCommand(argv, options = {}) {
  const [action, manifestPath, ...rest] = argv;
  if (!['preview', 'apply', 'status', 'recover'].includes(action) || !manifestPath) {
    fail('CHOSEN_REQUEST_INVALID', 'Use chosen-folders preview, apply, status, or recover with a manifest.');
  }
  let inputPath = null, json = false;
  for (let index = 0; index < rest.length; index++) {
    if (rest[index] === '--json' && !json) json = true;
    else if (rest[index] === '--input' && inputPath === null && typeof rest[index + 1] === 'string') inputPath = rest[++index];
    else fail('CHOSEN_REQUEST_INVALID', 'The folder helper arguments need to be prepared again.');
  }
  if (!json || (['preview', 'apply'].includes(action) ? inputPath === null : inputPath !== null)) {
    fail('CHOSEN_REQUEST_INVALID', 'The folder helper needs JSON and its prepared input.');
  }
  if (action === 'recover') return recoverChosenFolders(manifestPath, options);
  if (action === 'status') return { contract: CHOSEN_FOLDERS_CONTRACT, status: 'observed',
    roots: chosenFolderEntries(JSON.parse(readFileSync(manifestPath))),
    recovery_required: existsSync(chosenFoldersTransactionPath(manifestPath)),
    daily: await options.daily('status', manifestPath, { quiet: true, localOnly: true }), retained: CHOSEN_RETAINED_COPY };
  const bytes = options.readInput ? await options.readInput(inputPath) : readFileSync(inputPath === '-' ? 0 : inputPath);
  if (Buffer.byteLength(bytes) > 4 * 1024 * 1024) fail('CHOSEN_REQUEST_INVALID', 'The folder helper input is too large.');
  let input;
  try { input = JSON.parse(bytes); } catch { fail('CHOSEN_REQUEST_INVALID', 'The folder helper input needs to be prepared again.'); }
  return action === 'preview' ? previewChosenFolders(manifestPath, input, options) : applyChosenFolders(manifestPath, input, options);
}
