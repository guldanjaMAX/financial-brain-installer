import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { upgradeSelfcheckCheckpoint } from './upgrade-bookmark.mjs';

export const UPDATE_PHASES = Object.freeze([
  'schedulers_paused', 'bookmark_saved', 'paused_worker', 'schema_migrated',
  'active_worker', 'acceptance_checked', 'versions_committed', 'remote_complete', 'daily_complete',
  'assistants_complete', 'local_complete', 'complete',
]);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const outcomes = ['verified', 'attention', 'unverified'];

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
  const completion = () => {
    const current = pinManifest(pin.target);
    const identity = { schema_version: 1, binding, manifest_sha256: current.fingerprint };
    const receipt = storage(join(root, current.fingerprint, 'completion'), 'completion');
    const read = () => {
      const saved = receipt.read();
      if (saved === null) return null;
      if (!outcomes.includes(saved.outcome) ||
          JSON.stringify(saved) !== JSON.stringify({ ...identity, outcome: saved.outcome })) {
        throw new Error('Update completion did not read back exactly');
      }
      return saved;
    };
    return { receipt, identity, read };
  };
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
  return Object.freeze({
    has: read,
    readCompletion: () => completion().read()?.outcome ?? 'unverified',
    clearCompletion() {
      const { receipt, read } = completion();
      const saved = read();
      if (saved) receipt.clear(saved);
    },
    recordCompletion(outcome) {
      if (!outcomes.includes(outcome)) throw new Error('Invalid update completion');
      const { receipt, identity, read } = completion();
      receipt.replace({ ...identity, outcome });
      if (read()?.outcome !== outcome) throw new Error('Update completion was not published');
    },
    async mark(phase) {
      const { record, directory } = coordinates(phase);
      if (!read(phase)) {
        const staging = `${directory}.${randomBytes(12).toString('hex')}.pending`;
        storage(staging, phase).claim(record);
        renameSync(staging, directory);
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
