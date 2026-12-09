/** Serialize settings replacement with native daily registration, including process loss. */
import { mkdirSync, writeFileSync, readdirSync, lstatSync, unlinkSync, rmdirSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { publishDirectoryWithRetrySync, removeFileWithRetrySync } from './rename-retry.mjs';

const stopped = (message, code = 'MANIFEST_DAILY_RECOVERY_REQUIRED') => Object.assign(new Error(message), { code });
export function withManifestSettingsLock(path, action) {
  const directory = `${resolve(path)}.daily-rebind.json.lock`;
  const owner = `${process.pid}-${randomBytes(16).toString('hex')}`;
  const claim = () => {
    const staged = `${directory}.tmp-${owner}`;
    mkdirSync(staged, { mode: 0o700 });
    try {
      writeFileSync(`${staged}/${owner}`, '', { flag: 'wx', mode: 0o600 });
      // Publish the nonempty lock atomically. Process loss cannot leave the
      // authoritative directory waiting for an owner file that will never come.
      publishDirectoryWithRetrySync(staged, directory);
    } catch (error) {
      try { unlinkSync(`${staged}/${owner}`); rmdirSync(staged); } catch { /* preserve original failure */ }
      throw error;
    }
  };
  try { claim(); } catch (error) {
    if (!existsSync(directory)) throw error;
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (process.platform !== 'win32' && stat.uid !== process.getuid())) throw stopped('The settings lock is unsafe.');
    const owners = readdirSync(directory);
    if (owners.length > 1 || (owners.length === 1 && !/^[1-9][0-9]*-[a-f0-9]{32}$/u.test(owners[0]))) throw stopped('Another settings change is unfinished.');
    let dead = owners.length === 0;
    if (!dead) { try { process.kill(Number(owners[0].split('-')[0]), 0); } catch (cause) { dead = cause.code === 'ESRCH'; } }
    if (!dead) throw stopped('Another settings change is running. Try again after it finishes.', 'MANIFEST_DAILY_BUSY');
    // Reclaim only that unique dead owner. A competing reclaimer cannot unlink
    // a replacement's differently named owner or remove its nonempty directory.
    try { if (owners.length) removeFileWithRetrySync(`${directory}/${owners[0]}`); rmdirSync(directory); } catch { /* another recovery won */ }
    try { claim(); } catch { throw stopped('Another settings recovery is running.', 'MANIFEST_DAILY_BUSY'); }
  }
  const release = () => {
    try { unlinkSync(`${directory}/${owner}`); rmdirSync(directory); } catch { /* keep changed ownership intact */ }
  };
  try {
    const result = action();
    if (result && typeof result.then === 'function') return result.finally(release);
    release();
    return result;
  } catch (error) { release(); throw error; }
}
