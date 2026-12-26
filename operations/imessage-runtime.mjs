/** A write-once interpreter identity for macOS Full Disk Access. Package
 * updates may rebind JS entry points, but must never replace this executable.
 * This is a real file, not a symlink to a version-managed Node installation. */
import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readStableRegularFile } from './package-bundle-verifier.mjs';

export const imessageRuntimePath = home => join(home, '.brain', 'imessage-runtime', 'Financial Brain Messages');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
// Official universal macOS Node binaries can exceed 200 MiB.
const MAX_NODE_BYTES = 512 * 1024 * 1024;
const fail = () => { throw new Error('Messages runtime identity could not be verified; existing files were kept.'); };

function directory(path, create = false) {
  if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o022)) fail();
}

function smoke(executable, home) {
  // No owner configuration, credentials, Node preload or browser is needed.
  const result = runLocalCheck(spawnSync, executable, ['--no-warnings', '--input-type=module', '--eval',
    'import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(":memory:"); db.close(); console.log(JSON.stringify({version:process.versions.node,arch:process.arch,platform:process.platform}));'], {
    encoding: 'utf8', timeout: LOCAL_CHECK_MS, maxBuffer: 4096,
    env: { HOME: home, PATH: '/usr/bin:/bin', BRAIN_NO_WRANGLER_LOGIN: '1' },
  });
  let identity;
  try { identity = JSON.parse(result.stdout); } catch { fail(); }
  if (result.status !== 0 || !/^\d+\.\d+\.\d+$/u.test(identity?.version) ||
      Number(identity.version.split('.')[0]) < 22 || identity.platform !== process.platform) fail();
  return identity;
}

// The processor type is recorded, never compared. Node for the Mac is one file for Intel and Apple processors,
// so the same saved program reports the other type after the owner moves to a new Mac. Its bytes are checked by
// hash, and running it above proves that this Mac can start it.
export const sameMessagesNode = (saved, running) =>
  running.version === saved?.version && running.platform === saved?.platform;

function verify(executable, home) {
  const root = dirname(executable), receipt = join(root, 'identity.json');
  directory(root);
  for (const file of [executable, receipt]) {
    const st = lstatSync(file);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || (st.mode & 0o077)) fail();
  }
  const identity = JSON.parse(readStableRegularFile(receipt, { root, maxBytes: 4096 }).toString('utf8'));
  if (identity.version !== 1 || sha(readStableRegularFile(executable, { root, maxBytes: MAX_NODE_BYTES })) !== identity.sha256 ||
      !sameMessagesNode(identity.node, smoke(executable, home))) fail();
}

export function ensureImessageRuntime(plan, options = {}) {
  const executable = imessageRuntimePath(plan.home);
  // An explicit native interpreter override remains available to controlled
  // embeddings and synthetic scheduler tests. Owner CLI paths use the default.
  if (plan.nodePath !== executable) return;
  directory(plan.home);
  const parent = dirname(dirname(executable));
  directory(parent, true);
  if (lstatSync(dirname(executable), { throwIfNoEntry: false })) {
    verify(executable, plan.home);
    return;
  }
  const staging = mkdtempSync(join(parent, '.imessage-runtime-'));
  try {
    const target = join(staging, 'Financial Brain Messages');
    const source = realpathSync(options.imessageRuntimeSourcePath || process.execPath);
    const bytes = readStableRegularFile(source, { root: dirname(source), maxBytes: MAX_NODE_BYTES });
    writeFileSync(target, bytes, { flag: 'wx', mode: 0o500, flush: true });
    const node = smoke(target, plan.home);
    writeFileSync(join(staging, 'identity.json'), JSON.stringify({ version: 1, sha256: sha(bytes), node }),
      { flag: 'wx', mode: 0o600, flush: true });
    // rename never replaces a populated identity directory. Recheck before
    // publishing so an interrupted or competing install is never adopted.
    if (lstatSync(dirname(executable), { throwIfNoEntry: false })) fail();
    renameSync(staging, dirname(executable));
    chmodSync(dirname(executable), 0o700);
    verify(executable, plan.home);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}
