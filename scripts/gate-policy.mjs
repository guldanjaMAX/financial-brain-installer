import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const sha = value => createHash('sha256').update(value ?? '').digest('hex');
export const outputDigestFromHashes = (stdout, stderr) => sha(JSON.stringify([stdout, stderr]));
export const outputDigest = (stdout = '', stderr = '') => outputDigestFromHashes(sha(stdout), sha(stderr));

export function gateEnvironment(home, source = process.env) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  home = realpathSync(home);
  const tempBase = realpathSync(source.TMPDIR || source.TEMP || source.TMP || tmpdir());
  for (let folder = tempBase; ; folder = dirname(folder)) {
    if (lstatSync(join(folder, '.git'), { throwIfNoEntry: false })) throw new Error('test temp root must be outside a Git checkout');
    if (folder === dirname(folder)) break;
  }
  // Help's real privacy guard forbids snapshots anywhere beneath .git. Keep
  // HOME in the worktree, but create canonical private OS temp outside it.
  const temp = mkdtempSync(join(tempBase, 'brain-gate-'));
  const env = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'TZ',
    'npm_config_cache', 'NPM_CONFIG_CACHE', 'npm_config_offline', 'NPM_CONFIG_OFFLINE', 'npm_execpath', 'npm_node_execpath', 'npm_command']) {
    if (typeof source[key] === 'string') env[key] = source[key];
  }
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData/Roaming'),
    LOCALAPPDATA: join(home, 'AppData/Local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'),
    TMPDIR: temp, TMP: temp, TEMP: temp,
    BRAIN_LIFECYCLE_LOCK_ROOT: join(home, 'locks'), BRAIN_NO_WRANGLER_LOGIN: '1', BRAIN_TEST_CHAIN: '1' };
}

export function checkoutIdentity(root) {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true });
  const state = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', windowsHide: true });
  return { head: head.status === 0 ? head.stdout.trim() : null, clean: state.status === 0 && !state.stdout.trim() };
}

// Only exact, reviewed infrastructure failures can be classified. These are
// still executed; neither a quarantine nor a retry authorizes an owner release.
const OWNER_SAFETY = /(?:money|answer|highwrong|conf-hide|scope|separation|source-status|update-selfcheck|release-promotion)/i;
export function validateQuarantine(entries, commands) {
  if (!Array.isArray(entries)) throw new Error('quarantine must be an array');
  const seen = new Set();
  for (const entry of entries) {
    if (!entry || Object.keys(entry).some(key => !['command', 'reason', 'outputSha256', 'code'].includes(key)) ||
        !commands.includes(entry.command) || seen.has(entry.command) || OWNER_SAFETY.test(entry.command) ||
        typeof entry.reason !== 'string' || entry.reason.trim().length < 30 ||
        !/^[a-f0-9]{64}$/.test(entry.outputSha256) || !Number.isInteger(entry.code) || entry.code < 1) {
      throw new Error('invalid, duplicate, unsafe or unscheduled quarantine entry');
    }
    seen.add(entry.command);
  }
  return entries;
}

export function loadQuarantine(root, commands) {
  const data = JSON.parse(readFileSync(join(root, 'ci/test-quarantine.json'), 'utf8'));
  if (data.schema !== 'test-quarantine-v1') throw new Error('unsupported quarantine schema');
  return validateQuarantine(data.entries, commands);
}

export function classifyCommand(command, attempts, quarantine) {
  const last = attempts.at(-1);
  const passed = last.code === 0 && !last.signal && !last.spawnError && !last.timedOut;
  const unsafe = attempts.some(a => a.credentialAttempt);
  const entry = !passed && !unsafe && !last.signal && !last.spawnError && !last.timedOut &&
    quarantine.find(q => q.command === command && q.code === last.code && q.outputSha256 === last.outputSha256 &&
      attempts.every(a => a.outputSha256 === q.outputSha256));
  return { outcome: unsafe ? 'fail' : passed ? 'pass' : entry ? 'quarantined' : 'fail',
    flaky: !unsafe && passed && attempts.length === 2, quarantineReason: entry ? entry.reason : null };
}

export function mayRetry(attempt) {
  return attempt.code > 0 && !attempt.signal && !attempt.spawnError && !attempt.timedOut && !attempt.credentialAttempt;
}

export function gateSummary(results, total) {
  const passed = results.filter(r => r.outcome === 'pass').length;
  const quarantined = results.filter(r => r.outcome === 'quarantined');
  const failures = results.filter(r => r.outcome === 'fail');
  const flakes = results.filter(r => r.flaky);
  const complete = results.length === total;
  return { ok: complete && failures.length === 0, complete, total, attempted: results.length, passed,
    failed: failures.length, quarantined, failures, flakes,
    releaseReady: complete && passed === total && flakes.length === 0 };
}
