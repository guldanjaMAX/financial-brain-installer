import { createHash } from 'node:crypto';
import { chunkText } from '../worker/src/lib/store.js';

const sameDatabase = (a,b) => a?.instance === b?.instance && a?.nonce === b?.nonce && a?.generation === b?.generation;
const validDatabase = value => /^[a-f0-9]{32}$/.test(value?.instance) && /^[a-f0-9]{32}$/.test(value?.nonce) &&
  Number.isSafeInteger(value?.generation) && value.generation >= 0;

/** A saved offset is acceptance too. Audit the whole accepted map before a
 * source can claim coverage, including entries behind a saved page/window.
 * The bounded continuation is useful only at the exact current database cut.
 * An ordinary write may restart it conservatively, just as a restore does.
 * Separate attachment-only receipts supply their own observed revision without
 * creating a body done marker; all existing callers keep the body revision.
 */
export async function revalidateIngestProgress({ state, source, proofs, checkpointKey, policyFingerprint,
  read, invalidate, save, maxEntries = 97, expired = () => false, batchGmail = false, together = false, onProgress, revisionOf = key => state.done?.[key] }) {
  const keys = Object.keys(proofs || {}).filter(key => key.startsWith(`${source}:`)).sort();
  if (!keys.length) {
    if (state[checkpointKey]) { delete state[checkpointKey]; save(); }
    return true;
  }
  const fingerprint = () => createHash('sha256').update(JSON.stringify([policyFingerprint,keys.filter(key => proofs[key]).map(key => {
    const {revision,policy_fingerprint,geometry,parts} = proofs[key];
    return [key,revisionOf(key),revision,policy_fingerprint,geometry,parts];
  })])).digest('hex');
  if (expired()) return false;
  if (batchGmail) return revalidateGmailProgress({ state, proofs, checkpointKey, keys,
    policyFingerprint, read, invalidate, save, maxEntries, expired, onProgress, revisionOf });
  // This bounded exact-identity read also observes the marker when its part is
  // absent. Never infer a database cut from the saved marker or family presence.
  const sample = proofs[keys[0]];
  const observed = await read({proof:{...sample,parts:Array.isArray(sample?.parts) && sample.parts.length
    ? sample.parts.slice(0,1) : [{source_id:keys[0].slice(source.length+1)}]}});
  if (!observed) return false;
  if (!validDatabase(observed.database)) throw new Error('Current database progress proof is invalid.');
  let check = state[checkpointKey];
  const initialFingerprint = fingerprint();
  if (!sameDatabase(check?.database,observed.database) || check.fingerprint !== initialFingerprint) {
    check = state[checkpointKey] = {database:observed.database,fingerprint:initialFingerprint,after:null,complete:false};
    save();
  }
  if (check.complete === true) return true;
  let count = 0;
  let invalidated = false;
  const isReusable = key => Array.isArray(proofs[key]?.parts) && proofs[key].parts.length > 0 &&
    proofs[key].revision === revisionOf(key) && proofs[key].policy_fingerprint === policyFingerprint;
  // The same exact readback for up to 50 parts at once. Each file is still
  // judged alone, in the same order, on its own parts.
  const answered = new Map();
  const readKey = async key => {
    if (!together) return read({proof:proofs[key]});
    if (!answered.has(key)) {
      const { geometry } = proofs[key], group = [];
      let parts = 0;
      for (let i = keys.indexOf(key); i < keys.length && group.length < maxEntries - count + 1; i++) {
        const next = proofs[keys[i]];
        if (group.length && (!isReusable(keys[i]) || parts + next.parts.length > 50 ||
            next.geometry?.size !== geometry?.size || next.geometry?.overlap !== geometry?.overlap)) break;
        group.push(keys[i]); parts += next.parts.length;
      }
      const reply = await read({proof:{...proofs[key],parts:group.flatMap(next => proofs[next].parts)}});
      if (!reply) return null;
      for (const next of group) {
        const own = new Set(proofs[next].parts.map(part => part.source_id));
        answered.set(next, {...reply,parts:reply.parts.filter(part => own.has(part.source_id))});
      }
    }
    return answered.get(key);
  };
  const finish = complete => {
    // Hash once per slice, rather than once per accepted entry. A crash before
    // this save conservatively restarts the scan if invalidation changed its set.
    if (invalidated) check.fingerprint = fingerprint();
    check.complete = complete; save(); return complete;
  };
  for (const key of keys) {
    if (check.after !== null && key <= check.after) continue;
    if (count++ >= maxEntries || expired()) return finish(false);
    const saved = proofs[key];
    const reusable = isReusable(key);
    const proof = reusable ? await readKey(key) : null;
    if (reusable && !proof) return finish(false);
    if (proof && !sameDatabase(check.database,proof.database)) {
      // Preserve every unvisited identity; a suffix at a different cut cannot
      // certify the earlier prefix. The next invocation starts at the beginning.
      delete state[checkpointKey]; save(); return false;
    }
    if (!reusable || proof.parts.length !== saved.parts.length) {
      invalidate(key);
      delete proofs[key];
      invalidated = true;
    } else proofs[key] = {...saved,...proof};
    check.after = key;
    // Save invalidation and its exact retry obligation together, before the
    // next request or a source cursor can cross this identity.
    save();
  }
  return finish(true);
}

function canResumeGmailCheck(check, observed, policyFingerprint) {
  return check?.policyFingerprint === policyFingerprint &&
    check.geometry?.size === observed.geometry.size && check.geometry?.overlap === observed.geometry.overlap &&
    (sameDatabase(check.database, observed.database) ||
      (observed.previousCutPreserved === true && check.database?.instance === observed.database.instance &&
        check.database.generation < observed.database.generation));
}

const GMAIL_UNREAD_SAVE_ENTRIES = 5000;

async function revalidateGmailProgress({ state, proofs, checkpointKey, keys,
  policyFingerprint, read, invalidate, save, maxEntries, expired, onProgress, revisionOf }) {
  let check = state[checkpointKey];
  const signature = key => {
    const { revision, policy_fingerprint, geometry, parts } = proofs[key];
    return createHash("sha256").update(JSON.stringify([revisionOf(key), revision, policy_fingerprint, geometry, parts])).digest("hex");
  };
  const reusable = key => {
    const saved = proofs[key];
    return saved.parts?.length && saved.revision === revisionOf(key) && saved.policy_fingerprint === policyFingerprint;
  };
  // A stale receipt needs no database reply. Finish this work before sampling:
  // even a successful sample can spend the entire slice. Alternating old and
  // current receipts must not split every database batch into singletons.
  const readable = [];
  let unsaved = 0;
  for (const key of keys) {
    if (reusable(key)) { readable.push(key); continue; }
    if (maxEntries <= 0 || expired()) {
      if (unsaved) save();
      return false;
    }
    invalidate(key);
    delete proofs[key];
    if (check) {
      check.complete = false;
      if (check.verified) delete check.verified[key];
    }
    maxEntries--;
    if (++unsaved === GMAIL_UNREAD_SAVE_ENTRIES) { save(); unsaved = 0; }
    onProgress?.();
  }
  if (!readable.length) {
    if (check) delete state[checkpointKey];
    if (unsaved || check) save();
    return true;
  }
  if (unsaved) save();
  if (maxEntries <= 0 || expired()) return false;
  keys = readable;
  const digests = new Map(keys.map(key => [key, signature(key)]));
  const pendingAtSavedCut = keys.filter(key => check?.verified?.[key] !== digests.get(key));
  const sampleKey = pendingAtSavedCut[0] ?? keys[0];
  const first = proofs[sampleKey];
  const sample = [];
  // The first pending batch also observes the cut. A run with time for one
  // request can then commit new proofs instead of rereading a verified prefix.
  for (const key of pendingAtSavedCut.slice(0, maxEntries)) {
    const saved = proofs[key];
    if (sample.length + saved.parts.length > 50 ||
        saved.geometry?.size !== first.geometry?.size || saved.geometry?.overlap !== first.geometry?.overlap) break;
    sample.push(...saved.parts);
  }
  if (expired()) return false;
  const observed = await read({ proof: { ...first, parts: sample.length ? sample : first.parts.slice(0, 1) },
    gmailPreviousCut: validDatabase(check?.database) ? check.database.nonce : null });
  if (!observed || !validDatabase(observed.database)) return false;
  if (!canResumeGmailCheck(check, observed, policyFingerprint) || typeof check.verified !== "object" || check.verified === null) {
    check = { policyFingerprint, geometry: observed.geometry, after: null, complete: false, verified: {} };
  }
  check.database = observed.database;
  state[checkpointKey] = check;
  // Each verified family has its own signature. A new identity can sort on
  // either side of the last batch, and still enters the pending set.
  const pending = [];
  const verified = {};
  for (const key of keys) {
    const digest = digests.get(key);
    if (check.verified[key] === digest) verified[key] = digest;
    else pending.push(key);
  }
  check.verified = verified;
  check.complete = false;
  save();

  let count = 0;
  let batch = [];
  const flush = async () => {
    if (!batch.length) return true;
    const [firstKey] = batch;
    const parts = batch.flatMap(key => proofs[key].parts);
    const proof = parts.length === sample.length && parts.every((part, i) => part === sample[i])
      ? observed : expired() ? null : await read({ proof: { ...proofs[firstKey], parts }, gmailPreviousCut: check.database.nonce });
    if (!proof || !validDatabase(proof.database)) return false;
    if (!canResumeGmailCheck(check, proof, policyFingerprint)) {
      delete state[checkpointKey];
      save();
      return false;
    }
    check.database = proof.database;
    const confirmed = new Set(proof.parts.map(part => part.source_id));
    for (const key of batch) {
      if (proofs[key].parts.some(part => !confirmed.has(part.source_id))) {
        invalidate(key);
        delete proofs[key];
      } else {
        check.verified[key] = signature(key);
      }
      check.after = key;
    }
    save();
    onProgress?.();
    batch = [];
    return true;
  };
  let partsInBatch = 0;
  for (const key of pending) {
    // Apply the sampled reply even at the deadline. flush alone gates new reads.
    if (count++ >= maxEntries) { await flush(); return false; }
    const saved = proofs[key];
    const firstQueued = proofs[batch[0]];
    if (firstQueued && (partsInBatch + saved.parts?.length > 50 ||
        firstQueued.geometry?.size !== saved.geometry?.size ||
        firstQueued.geometry?.overlap !== saved.geometry?.overlap)) {
      if (!await flush()) return false;
      partsInBatch = 0;
    }
    batch.push(key);
    partsInBatch += saved.parts.length;
  }
  if (!await flush()) return false;
  check.complete = true;
  save();
  return true;
}

// Waits between read-only retries when the database is briefly busy.
export const PART_READBACK_RETRY_DELAYS_MS = Object.freeze([2000, 5000, 10000]);
const TRANSIENT_D1_READBACK = /D1 DB is overloaded|exceeded its CPU time limit|Database reset because/i;
let sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Test seam: replace the wait between readback retries. */
export function setPartReadbackSleepForTest(fn) { sleepMs = fn; }

/** Every reuse reads current D1, even if a saved database marker still matches.
 * A backup imported into another database, time travel, and missing chunks all
 * invalidate the affected part without replaying an intact sibling.
 */
export async function readCurrentIngestParts({ base, adminKey, source, envelopes, proof, request = fetch,
  assertOwned, deadlineAt = Infinity, now = Date.now, matchCalendarRevision = false, deferProofTimeout = false, gmailPreviousCut, keptSourceIds, pictureId }) {
  const candidates = envelopes || proof?.parts || (pictureId ? [{source_id:pictureId}] : []);
  if (!candidates.length) return null;
  const ids = candidates.map(part => part.source_id);
  if (new Set(ids).size !== ids.length) throw new Error('Part readback needs unique identities.');
  const confirmed = [];
  let database, geometry, previousCutPreserved, picturePages;
  for (let offset = 0; offset < ids.length; offset += 50) {
    assertOwned?.();
    const selected = ids.slice(offset,offset+50);
    let response;
    for (let attempt = 0; ; attempt += 1) {
      const remaining = deadlineAt - now();
      if (remaining <= 0) throw Object.assign(new Error('Part readback deadline reached.'), {reason:'requestDeadline'});
      response = await request(`${base}/api/admin/brain/ingest-part-proof`, {
        method:'POST', redirect:'error', headers:{'Content-Type':'application/json','X-Admin-Key':adminKey,
          ...(pictureId ? {'X-Brain-Picture-Check':'1'} : {})},
        body:JSON.stringify({source,source_ids:selected,...(matchCalendarRevision ? {calendar_revision:true} : {}),
          ...(gmailPreviousCut !== undefined ? { gmail_previous_cut: gmailPreviousCut } : {})}), signal:AbortSignal.timeout(Math.min(30000,Math.ceil(remaining))),
      });
      assertOwned?.();
      // This readback only reads. A large Brain's database can refuse it for a
      // few seconds right after a write batch ("D1 DB is overloaded", or a CPU
      // reset); wait and read again rather than failing the whole source.
      if (response.ok || attempt >= PART_READBACK_RETRY_DELAYS_MS.length || ![429,500,503].includes(response.status)) break;
      const detail = await response.clone().text().catch(() => '');
      if (response.status !== 429 && !TRANSIENT_D1_READBACK.test(detail)) break;
      const wait = PART_READBACK_RETRY_DELAYS_MS[attempt];
      if (now() + wait >= deadlineAt) break;
      await sleepMs(wait);
    }
    if (!response.ok) throw Object.assign(new Error('Current database part readback failed; source work remains pending.'), {status:response.status});
    let body;
    try { body = await response.json(); }
    catch (error) {
      if (deferProofTimeout && ["AbortError", "TimeoutError"].includes(error?.name) && now() >= deadlineAt) {
        assertOwned?.();
        throw Object.assign(new Error('Part readback deadline reached.', {cause:error}), {reason:'requestDeadline'});
      }
      throw error;
    }
    const g = body?.geometry;
    if (body?.source !== source || !validDatabase(body.database) || !Array.isArray(body.parts) ||
        !Number.isInteger(g?.size) || g.size < 256 || g.size > 1800 || !Number.isInteger(g.overlap) || g.overlap < 0 || g.overlap >= g.size ||
        new Set(body.parts.map(p=>p.source_id)).size !== body.parts.length ||
        body.parts.some(p=>!selected.includes(p.source_id) || !/^[a-f0-9]{64}$/.test(p.content_hash) || !Number.isInteger(p.chunk_count) || p.chunk_count < 1 || p.chunk_count > 512) ||
        (database && (!sameDatabase(database,body.database) || geometry.size !== g.size || geometry.overlap !== g.overlap))) {
      throw new Error('Current database part readback changed or was invalid; source work remains pending.');
    }
    // Folder checkpoints have the original byte hash, not a part receipt.
    // Requesting only the prior counts never manufactures acceptance proof.
    if (pictureId) {
      // Keep the regular proof and its audit fingerprint stable on every part.
      for (const part of body.parts) {
        if (part.source_id === pictureId) picturePages = part.picture_pages;
        delete part.picture_pages;
      }
      if (!proof && !envelopes) return { picturePages };
    }
    if (offset === 0) previousCutPreserved = body.previous_cut_preserved === true;
    database = body.database; geometry = g;
    for (const part of body.parts) {
      // A confirmed Gmail downgrade refusal keeps the current readable part.
      // Persist its actual hash and chunk count for subsequent exact readback.
      if (envelopes && keptSourceIds?.has(part.source_id)) {
        confirmed.push(part);
        continue;
      }
      const candidate = candidates.find(p=>p.source_id===part.source_id);
      const expectedHash = envelopes ? createHash('sha256').update(`chunk-v1:${g.size}:${g.overlap}\0${candidate.content}`).digest('hex') : candidate.content_hash;
      const count = envelopes ? chunkText(candidate.content,g).length : candidate.chunk_count;
      const revision = candidate.metadata?.calendar_revision;
      const exactCalendarRevision = !matchCalendarRevision ||
        (typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) &&
          part.calendar_revision === revision && part.document_date === Date.parse(candidate.occurred_at));
      if (exactCalendarRevision && part.content_hash === expectedHash && part.chunk_count === count &&
          (envelopes || (proof.geometry?.size === g.size && proof.geometry?.overlap === g.overlap))) confirmed.push(part);
    }
  }
  return { database, geometry, parts:confirmed, ...(pictureId ? { picturePages } : {}), ...(gmailPreviousCut !== undefined ? { previousCutPreserved } : {}) };
}
