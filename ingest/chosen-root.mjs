/** Persisted directory consent. Metadata only; never opens an original. */
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';

export const CHOSEN_ROOT_VERSION = 1;
export const CHOSEN_ROOT_HOLD = 'This folder could not be verified at its saved location. Its saved files are kept, and the other chosen folders can continue. Check this folder in settings to resume it.';
const fail = () => { throw Object.assign(new Error(CHOSEN_ROOT_HOLD), { code: 'CHOSEN_ROOT_IDENTITY_CHANGED' }); };
const physicalPath = realpathSync.native || realpathSync;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function chainOf(root) {
  const paths = [];
  for (let part = root; ; part = dirname(part)) {
    paths.unshift(part);
    if (part === dirname(part)) return paths;
  }
}

// Some Mac selections persist only paths and inodes across remounts. A
// partially stripped chain is never one of those selections.
function withoutDevices(binding) {
  return binding.platform === 'darwin' && binding.ancestors.every(row => row && !Object.hasOwn(row, 'dev'));
}

export function validateChosenRootBinding(binding) {
  if (binding?.version !== CHOSEN_ROOT_VERSION || binding.platform !== process.platform ||
      typeof binding.realpath !== 'string' || !isAbsolute(binding.realpath) ||
      resolve(binding.realpath) !== binding.realpath || !Array.isArray(binding.ancestors)) fail();
  const paths = chainOf(binding.realpath);
  const portable = withoutDevices(binding);
  if (paths.length !== binding.ancestors.length || paths.some((path, index) => {
    const row = binding.ancestors[index];
    return row?.path !== path || (!portable && !/^[0-9]+$/u.test(row.dev)) || !/^[1-9][0-9]*$/u.test(row.ino);
  })) fail();
  return binding;
}

/** Check ancestors from the volume root down. A redirected parent is rejected
 * before lstat/realpath can follow it into the replacement tree. Directory
 * mtimes are deliberately not identities: ordinary new files must keep working. */
export function assertChosenRootBinding(binding) {
  validateChosenRootBinding(binding);
  try {
    for (const row of binding.ancestors) {
      const stat = lstatSync(row.path, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || (Object.hasOwn(row, 'dev') && String(stat.dev) !== row.dev) || String(stat.ino) !== row.ino) fail();
    }
    if (physicalPath(binding.realpath) !== binding.realpath) fail();
  } catch { fail(); }
  return true;
}

/** A picker may return a logical special-folder alias. Resolve it once when
 * selected, then save and replay only the physical path and its entire chain. */
export function captureChosenRootBinding(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /[\u0000-\u001f]/u.test(path)) fail();
  let realpath;
  try { realpath = physicalPath(path); } catch { fail(); }
  const ancestors = [];
  try {
    for (const part of chainOf(realpath)) {
      const stat = lstatSync(part, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail();
      ancestors.push({ path: part, dev: String(stat.dev), ino: String(stat.ino) });
    }
  } catch { fail(); }
  const binding = { version: CHOSEN_ROOT_VERSION, platform: process.platform, realpath, ancestors };
  assertChosenRootBinding(binding);
  return binding;
}

export const chosenSourceForBinding = binding => {
  validateChosenRootBinding(binding);
  return `chosen-${digest([binding.version, binding.platform, binding.realpath, binding.ancestors.at(-1)]).slice(0, 24)}`;
};

/** Original files and envelope counts are different units. Fingerprint the
 * exact metadata inventory reviewed before Go, including waiting/skipped work.
 * No filename leaves this aggregate result. The per-file approvals stay in RAM. */
export function summarizeChosenWalk(result, binding) {
  const portable = withoutDevices(binding);
  const inventoryIdentity = identity => {
    if (!portable) return identity;
    const { dev, ...persistent } = identity;
    return persistent;
  };
  const waiting = result.skipped.filter(skip => skip.waiting);
  const cloudWaiting = waiting.filter(skip => skip.reason_code === 'cloud_file_waiting');
  const metadataWaiting = waiting.filter(skip => skip.reason_code !== 'cloud_file_waiting');
  const waitingFiles = cloudWaiting.filter(skip => !skip.subtree).length;
  const waitingFolders = cloudWaiting.filter(skip => skip.subtree).length;
  const metadataFiles = metadataWaiting.filter(skip => !skip.subtree).length;
  const metadataFolders = metadataWaiting.filter(skip => skip.subtree).length;
  const exact = result.complete === true && !result.bounded && waitingFolders === 0 && metadataWaiting.length === 0;
  return {
    files_now: result.files.length,
    waiting_files: waitingFiles,
    waiting_folders: waitingFolders,
    metadata_waiting_files: metadataFiles,
    metadata_waiting_folders: metadataFolders,
    skipped_files: result.skipped.filter(skip => skip.reason_code !== 'photos_off' && !skip.waiting && !skip.subtree && skip.scope === 'file').length,
    unsupported_files: result.skipped.filter(skip => skip.reason_code === 'unsupported_format').length,
    exact,
    lower_bound: !exact,
    scanned_entries: result.scannedEntries,
    fingerprint: digest({ binding,
      files: result.files.map(file => [file.rel, inventoryIdentity(file._localApproval.identity)]).sort((a, b) => a[0].localeCompare(b[0])),
      skipped: result.skipped.map(skip => [skip.path, skip.reason_code, !!skip.subtree]).sort((a, b) => a[0].localeCompare(b[0])),
      complete: result.complete, bounded: result.bounded }),
  };
}
