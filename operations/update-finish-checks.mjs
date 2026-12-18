import {createHash} from 'node:crypto';
import {homedir} from 'node:os';
import {join, resolve} from 'node:path';
import {upgradeSelfcheckCheckpoint} from './upgrade-bookmark.mjs';
import {isTransientUpdateRead, UPDATE_READ_BUDGET_MS} from './update-read-retry.mjs';
import {fetchBrainWithAdminKey} from '../components/brain-http.mjs';
import {HELP_NOTE_ROUTE, validateHelpNote} from '../worker/src/lib/help-note.js';
import {HELP_REFERENCE} from '../help-intake-contract.mjs';

const states = new Set(['passed', 'not_finished', 'mismatch']);
export const UPDATE_FINISH_PENDING = 'Some checks did not finish. They will run again after the next daily refresh.';
export const UPDATE_FINISH_MISMATCH = 'One check needs a review.';
export const UPDATE_MISMATCH_HELP_NOTE = 'A check after the Brain update needs a review. The updated Brain is active, daily refresh is restored and the assistant connection is current.';

export async function boundedUpdateFinishRead(read, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {controller.abort(); reject(Object.assign(new Error('Finish check timed out'), {name: 'TimeoutError'}));}, Math.max(1, timeoutMs));
  });
  try {return await Promise.race([Promise.resolve().then(() => read(controller.signal)), expired]);}
  finally {clearTimeout(timer); controller.abort();}
}

/** Only this fixed notice may be sent automatically. No answers, figures,
 * source names, errors or diagnostic text enter the ordinary help-note route.
 * A saved reply preference is required; never guess or discover an address.
 * An uncertain attempt is retained and never automatically resent.
 */
export async function sendUpdateMismatchHelp({manifest, baseUrl, request, resolveKey}) {
  const payload = {note: UPDATE_MISMATCH_HELP_NOTE, reply_to: manifest.operations?.help_reply_to};
  if (validateHelpNote(payload)) return {status: 'not_sent'};
  try {
    return await boundedUpdateFinishRead(async signal => {
      const response = await fetchBrainWithAdminKey(request, new URL(HELP_NOTE_ROUTE, baseUrl), {
        method: 'POST', signal, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload),
      }, resolveKey);
      if (!response.ok) return {status: 'unconfirmed'};
      const result = await response.json();
      return result.status === 'sent' && HELP_REFERENCE.test(result.reference_id ?? '')
        ? {status: 'sent', reference_id: result.reference_id} : {status: 'unconfirmed'};
    }, 15_000);
  } catch {return {status: 'unconfirmed'};}
}

/** Bound the entire observation, not just its HTTP headers. The caller must
 * keep writes outside read(), and ignore late callbacks after signal aborts.
 * Each invocation starts a fresh budget; one slow check cannot starve another.
 */
export async function observeUpdateFinishCheck(read, {budgetMs = UPDATE_READ_BUDGET_MS,
  now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  classify = () => 'passed', retryTransient = true, setTimer = setTimeout, clearTimer = clearTimeout} = {}) {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new TypeError('Invalid finish check budget');
  const deadline = now() + budgetMs;
  const controller = new AbortController();
  let timer;
  const expired = new Promise(resolve => {
    timer = setTimer(() => {controller.abort(); resolve({state: 'not_finished'});}, budgetMs);
  });
  const attempt = (async () => {
    for (let index = 0; !controller.signal.aborted && now() < deadline; index++) {
      try {
        const value = await read({signal: controller.signal, deadlineAt: deadline,
          timeoutMs: Math.max(1, deadline - now())});
        if (controller.signal.aborted || now() >= deadline) return {state: 'not_finished'};
        const state = classify(value);
        return {state: states.has(state) ? state : 'not_finished', value};
      } catch (error) {
        const delay = [10_000, 20_000, 30_000, 40_000][index];
        if (!retryTransient || !isTransientUpdateRead(error) || delay === undefined || now() + delay >= deadline) break;
        await sleep(delay);
      }
    }
    return {state: 'not_finished'};
  })();
  try {return await Promise.race([expired, attempt]);}
  finally {clearTimer(timer); controller.abort();}
}

/** A private, exact-manifest hint to repeat observations, never permission to
 * migrate, deploy, switch tools, enable a task or change an assistant entry.
 * A single immutable marker survives crashes and repeated unfinished checks.
 */
export function openUpdateFinishRecheck(manifestPath, manifest, version, {home = homedir(), ...options} = {}) {
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const binding = digest([resolve(manifestPath), manifest.infrastructure?.cloudflare?.account_id,
    manifest.infrastructure?.cloudflare?.d1_database_id, version]);
  const record = {schema_version: 1, version, manifest_sha256: digest(manifest)};
  const store = upgradeSelfcheckCheckpoint(binding, {home, directory: join(home, '.brain', 'update-finish'), ...options});
  const help = upgradeSelfcheckCheckpoint(digest([binding, record.manifest_sha256, 'help-attempt']),
    {home, directory: join(home, '.brain', 'update-finish'), ...options});
  const helpReceipt = upgradeSelfcheckCheckpoint(digest([binding, record.manifest_sha256, 'help-receipt']),
    {home, directory: join(home, '.brain', 'update-finish'), ...options});
  const connections = upgradeSelfcheckCheckpoint(digest([binding, record.manifest_sha256, 'connection-proof-required']),
    {home, directory: join(home, '.brain', 'update-finish'), ...options});
  const requiresConnections = () => {
    const previous = connections.read();
    if (previous === null) return false;
    if (JSON.stringify(previous) !== JSON.stringify(record)) throw new Error('Finish connection proof changed');
    return true;
  };
  return {
    reconcile() {
      const previous = store.read();
      if (previous === null || JSON.stringify(previous) === JSON.stringify(record)) return;
      if (previous.schema_version !== 1 || previous.version !== version ||
          !/^[a-f0-9]{64}$/u.test(previous.manifest_sha256 ?? '') || Object.keys(previous).length !== 3) {
        throw new Error('Invalid previous finish recheck');
      }
      // Only a newly completed update may supersede the prior manifest hint.
      // Preserve its exact metadata first; a daily reader never calls this.
      const archive = upgradeSelfcheckCheckpoint(digest([binding, previous, 'superseded']),
        {home, directory: join(home, '.brain', 'update-finish'), ...options});
      if (archive.read() === null) archive.claim(previous);
      store.clear(previous);
    },
    pending() {
      const previous = store.read();
      if (previous === null) return requiresConnections();
      if (JSON.stringify(previous) !== JSON.stringify(record)) throw new Error('Finish recheck identity changed');
      return true;
    },
    save() {
      const previous = store.read();
      if (previous !== null) {
        if (JSON.stringify(previous) !== JSON.stringify(record)) throw new Error('Finish recheck identity changed');
        return;
      }
      store.claim(record);
    },
    requireConnections() {if (!requiresConnections()) connections.claim(record);},
    requiresConnections,
    connectionsComplete() {if (requiresConnections()) connections.clear(record);},
    clear() {
      if (requiresConnections()) connections.clear(record);
      if (store.read() !== null) store.clear(record);
    },
    claimHelp() {
      if (help.read() !== null) return false;
      help.claim(record);
      return true;
    },
    recordHelp(result) {
      const status = result?.status === 'sent' && HELP_REFERENCE.test(result.reference_id ?? '') ? 'sent'
        : result?.status === 'not_sent' ? 'not_sent' : 'unconfirmed';
      helpReceipt.claim({schema_version: 1, status, ...(status === 'sent' ? {reference_id: result.reference_id} : {})});
    },
    helpResult() {
      const result = helpReceipt.read();
      if (!result || result.schema_version !== 1 || !['sent', 'not_sent', 'unconfirmed'].includes(result.status) ||
          result.status === 'sent' && !HELP_REFERENCE.test(result.reference_id ?? '')) return {status: 'unconfirmed'};
      return result;
    },
  };
}

export function finishCheckState(checks) {
  return checks.some(check => check.state === 'mismatch') ? 'mismatch'
    : checks.some(check => check.state !== 'passed') ? 'not_finished' : 'passed';
}

export function acceptanceFinishState(summary) {
  if (!summary || !Array.isArray(summary.results)) return 'not_finished';
  if (summary.results.some(row => row.status === 'fail' &&
      ['think response contract', 'answer carries inline citations', 'gap analysis present', 'corpus is not empty'].includes(row.name))) return 'mismatch';
  return summary.passed === true && !summary.results.some(row => row.name === 'think response contract' && row.status === 'warn')
    ? 'passed' : 'not_finished';
}

export function freshnessFinishState(sources) {
  if (!Array.isArray(sources)) return 'not_finished';
  if (sources.some(source => source.state === 'broken')) return 'mismatch';
  return sources.every(source => ['ok', 'manual', 'unscheduled'].includes(source.state)) ? 'passed' : 'not_finished';
}

/** Best effort evidence belongs to a finished runtime. Its storage or help
 * delivery can change the note, never the update's completion or exit code.
 */
export async function persistUpdateFinishResult({state, openRecheck, connectionsPending, sendMismatch, answers}) {
  let queued = false, help;
  try {
    const recheck = openRecheck();
    recheck.reconcile();
    if (state === 'passed') recheck.clear();
    else {
      if (connectionsPending) recheck.requireConnections();
      else recheck.connectionsComplete();
      recheck.save(); queued = true;
    }
    if (state === 'mismatch') {
      if (recheck.claimHelp()) recheck.recordHelp(await sendMismatch());
      help = recheck.helpResult();
    }
  } catch { /* Keep the available evidence and report the missing proof below. */ }
  // The journal, recheck and delivery receipt are independent proofs.
  let note = '';
  if (state === 'mismatch') {
    note = answers?.state === 'mismatch'
      ? `Please ask your installer to review a ${answers.moneyMismatch ? 'money' : 'document'} check.`
      : UPDATE_FINISH_MISMATCH;
    note += help?.status === 'sent' ? ' A help note was sent.'
      : help?.status === 'not_sent' ? ' No help note was sent.'
      : ' We could not confirm delivery of the help note.';
    if (!queued) note += ' The review could not be saved.';
  } else if (state === 'not_finished') {
    note = queued ? UPDATE_FINISH_PENDING : 'Some checks did not finish. Their automatic recheck could not be saved.';
  }
  if (answers?.noteSaved === false) note += ' The local support note could not be saved.';
  return {note, recheckScheduled: queued};
}
