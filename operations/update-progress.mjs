import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { publishDirectoryWithRetrySync } from './rename-retry.mjs';
import { upgradeSelfcheckCheckpoint } from './upgrade-bookmark.mjs';

export { startFinalChecks } from './update-heartbeat.mjs';

export const UPDATE_PHASES = Object.freeze([
  'schedulers_paused', 'bookmark_saved', 'paused_worker', 'schema_migrated',
  'active_worker', 'acceptance_checked', 'versions_committed', 'remote_complete', 'daily_complete',
  'assistants_complete', 'local_complete', 'complete',
]);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Metadata only. A checkpoint is a hint to re-prove state, never permission
 * to resume writers or skip an answer check. Existing custody receipts remain
 * authoritative. Publish a fully flushed private directory by rename so a kill
 * during a write leaves only ignored staging, never a broken live checkpoint. */
export function openUpdateProgress({ manifestPath, version, runtimeSha256, pinManifest,
  home = homedir(), afterCheckpoint, ...fileOptions }) {
  if (!/^[a-f0-9]{64}$/u.test(runtimeSha256)) throw new Error('Invalid update engine identity');
  const pin = pinManifest(manifestPath);
  const binding = hash([pin.target, version, runtimeSha256]);
  const root = join(home, '.brain', 'update-progress', binding);
  const storage = (directory, phase) => upgradeSelfcheckCheckpoint(hash(phase), { ...fileOptions, directory });
  const coordinates = phase => {
    if (!UPDATE_PHASES.includes(phase)) throw new Error('Invalid update phase');
    const current = pinManifest(pin.target);
    const record = { schema_version: 1, binding, manifest_sha256: current.fingerprint, phase };
    return { record, directory: join(root, current.fingerprint, phase) };
  };
  const read = phase => {
    const { record, directory } = coordinates(phase);
    const saved = storage(directory, phase).read();
    if (saved === null) return false;
    if (JSON.stringify(saved) !== JSON.stringify(record)) throw new Error('Update phase did not read back exactly');
    return true;
  };
  // A retry takes a new slot under the lifecycle lock. A delayed writer from
  // the previous attempt can publish only to its own slot.
  const attempts = storage(root, 'setup-attempt');
  const currentAttempt = () => {
    const saved = attempts.read();
    if (saved !== null && (Object.keys(saved).length !== 1 || !/^[a-f0-9]{32}$/u.test(saved.id))) {
      throw new Error('Invalid Setup attempt');
    }
    return saved;
  };
  const outcome = id => storage(root, 'setup-outcome-' + id);
  return Object.freeze({
    has: read,
    beginSetupAttempt() {
      const previous = currentAttempt();
      if (previous) attempts.clear(previous);
      const id = randomBytes(16).toString('hex');
      attempts.claim({ id });
      return { finish(status, fingerprint) {
        if (!['verified', 'attention'].includes(status)) throw new Error('Invalid Setup outcome');
        if (pinManifest(pin.target).fingerprint !== fingerprint) throw new Error('Setup manifest changed after finish checks');
        outcome(id).claim({ status, manifest_sha256: fingerprint });
      } };
    },
    setupCompletion() {
      const attempt = currentAttempt();
      if (!attempt) return { completion: 'unverified', attempt: null };
      const saved = outcome(attempt.id).read();
      if (saved && (!['verified', 'attention'].includes(saved.status) || Object.keys(saved).length !== 2 ||
          !/^[a-f0-9]{64}$/u.test(saved.manifest_sha256))) throw new Error('Invalid Setup outcome receipt');
      const matches = saved && saved.manifest_sha256 === pinManifest(pin.target).fingerprint;
      return { completion: matches ? saved.status : 'unverified', attempt: attempt.id };
    },
    async mark(phase) {
      const { record, directory } = coordinates(phase);
      if (!read(phase)) {
        const staging = `${directory}.${randomBytes(12).toString('hex')}.pending`;
        storage(staging, phase).claim(record);
        publishDirectoryWithRetrySync(staging, directory, { platform: fileOptions.platform });
        if ((fileOptions.platform ?? process.platform) !== 'win32') {
          const fd = openSync(join(root, record.manifest_sha256), constants.O_RDONLY | constants.O_NOFOLLOW);
          try { fsyncSync(fd); } finally { closeSync(fd); }
        }
        if (!read(phase)) throw new Error('Update phase was not published');
      }
      await afterCheckpoint?.(phase);
    },
  });
}
