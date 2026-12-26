// Private source state, never a receipt: retain identities only, not mail bodies.
// The mailbox marker covers the whole window. Pending removals are owner
// decisions; only a durable decision queue lets daily advance past them.
export const GMAIL_BATCH_WINDOW_MAX_IDS = 2_000;

const identity = value => typeof value === "string" && value.length > 0 &&
  value.length <= 256 && !/[\s\x00-\x1f\x7f]/.test(value);
const ids = value => Array.isArray(value) && value.length <= GMAIL_BATCH_WINDOW_MAX_IDS &&
  value.every(identity) && new Set(value).size === value.length;
const invalid = () => { throw new Error("saved Gmail batch window is invalid; the history cursor was kept"); };

export function readGmailBatchWindow(state, policyFingerprint) {
  const window = state.gmail_batch_window;
  if (window === undefined) return null;
  if (!window || window.version !== 1 || (window.from_history_id !== null && !identity(window.from_history_id)) ||
      !identity(window.to_history_id) || !/^[a-f0-9]{64}$/.test(window.policy_fingerprint) ||
      !ids(window.ids) || !ids(window.deleted_ids) || !ids(window.remaining_ids) ||
      window.ids.length + window.deleted_ids.length > GMAIL_BATCH_WINDOW_MAX_IDS ||
      typeof window.has_more !== "boolean" ||
      !Number.isSafeInteger(window.completed_batches) || window.completed_batches < 0 ||
      (window.last_processed_at !== null &&
        (typeof window.last_processed_at !== "string" || !Number.isFinite(Date.parse(window.last_processed_at)))) ||
      !window.removal_causes || typeof window.removal_causes !== "object" || Array.isArray(window.removal_causes)) invalid();
  if (window.mode !== undefined && !["history", "bootstrap"].includes(window.mode)) invalid();
  if (window.continuation != null) {
    const c = window.continuation;
    if (c.version !== 1 || c.start_history_id !== window.to_history_id ||
        !Number.isSafeInteger(c.offset) || c.offset < 0 ||
        (c.page_token !== null && (typeof c.page_token !== "string" || !c.page_token || c.page_token.length > 8192)) ||
        (c.digest !== null && !/^[a-f0-9]{64}$/.test(c.digest))) invalid();
  }
  if (window.mode === "bootstrap") {
    const r = window.recovery;
    if (!r || r.version !== 1 || r.policy_fingerprint !== window.policy_fingerprint ||
        r.anchor_history_id !== window.to_history_id || typeof r.complete !== "boolean" ||
        !Number.isSafeInteger(r.pages_completed) || r.pages_completed < 1 ||
        (r.page_token !== null && (typeof r.page_token !== "string" || !r.page_token || r.page_token.length > 8192)) ||
        (r.stage !== undefined && r.stage !== "stored")) invalid();
  }
  const all = new Set(window.ids);
  if (window.inventory !== undefined) {
    const inventory = window.inventory;
    if (!inventory || !Array.isArray(inventory.ids) || inventory.ids.length > 3_000 ||
        !inventory.ids.every(identity) || new Set(inventory.ids).size !== inventory.ids.length ||
        ![...window.ids, ...window.deleted_ids].every(id => inventory.ids.includes(id)) ||
        !Number.isSafeInteger(inventory.next) || inventory.next < 0 ||
        inventory.next >= Math.max(1, inventory.ids.length)) invalid();
  }
  if (window.skip_outcomes !== undefined &&
      (!window.skip_outcomes || typeof window.skip_outcomes !== "object" || Array.isArray(window.skip_outcomes) ||
        Object.entries(window.skip_outcomes).some(([id, kind]) => !all.has(id) ||
          !["credential", "policy", "deleted", "quality", "retained", "unreadable", "retry_review", "set_aside"].includes(kind)))) invalid();
  if (window.refusal_counts !== undefined &&
      (!window.refusal_counts || typeof window.refusal_counts !== "object" || Array.isArray(window.refusal_counts) ||
        Object.entries(window.refusal_counts).some(([id, count]) => !all.has(id) ||
          window.skip_outcomes?.[id] !== "credential" || !Number.isSafeInteger(count) || count < 1))) invalid();
  if (window.policy_results !== undefined) {
    const results = window.policy_results;
    if (!results || typeof results !== "object" || Array.isArray(results) ||
        Object.keys(results).length > window.ids.length || Object.entries(results).some(([id, result]) =>
          !all.has(id) || !result || typeof result.allowed !== "boolean" ||
          (!result.allowed && (typeof result.skip?.reason !== "string" || result.skip.reason.length > 2048)))) invalid();
  }
  if (window.remaining_ids.some(id => !all.has(id)) || window.deleted_ids.some(id => all.has(id)) ||
      Object.entries(window.removal_causes).some(([id, cause]) =>
        !window.deleted_ids.includes(id) || cause !== "explicit_deletion")) invalid();
  // A policy change requires a fresh authoritative sweep. A stale window can
  // never override the saved cursor or reinstate a prior corpus policy.
  if (window.policy_fingerprint !== policyFingerprint || window.from_history_id !== (state.history_id ?? null)) return null;
  return window;
}

// Operation annotations identify the read, not the blast radius. An item parse
// or a known item permission error must not acquire account-wide stop semantics
// merely because the connector attached its operation class.
export function isGmailItemFailure(error) {
  if (!error || typeof error !== "object" || error.fatal || error.needsReauth || error.ingestStateWriteFailed ||
      ["Fatal", "SourceIngestLockError", "GoogleAuthError"].includes(error.name) ||
      String(error.code || "").startsWith("source_ingest_lock_")) return false;
  if (error.name === "DriveError") {
    const status = error.providerStatus ?? error.status;
    return status === 200 || status === 404 ||
      (status === 403 && ["insufficientFilePermissions", "appNotAuthorizedToFile"].includes(error.providerReason));
  }
  if (error.transport || error.retryable || Number.isInteger(error.providerStatus) ||
      ["AbortError", "TimeoutError", "HttpError"].includes(error.name) ||
      /^(?:EACCES|EPERM|EIO|ENOSPC|EROFS|ECONN.*|ENET.*|ENOTFOUND|EPIPE|ETIMEDOUT)$/.test(String(error.code || ""))) return false;
  return !error.cause || error.cause === error || isGmailItemFailure(error.cause);
}

export function openGmailBatchWindow(state, history, policyFingerprint, retryIds = []) {
  const window = {
    version: 1, from_history_id: state.history_id ?? null, to_history_id: history.historyId,
    policy_fingerprint: policyFingerprint,
    mode: history.mode || "history", policy_all: history.policy_all === true, continuation: history.continuation || null,
    recovery: history.recovery || null,
    ids: [...new Set([...retryIds, ...history.ids])], deleted_ids: [...history.deletedIds],
    removal_causes: { ...(history.removal_causes || {}) }, has_more: history.hasMore === true,
    remaining_ids: [], completed_batches: 0, last_processed_at: null,
  };
  window.remaining_ids = [...window.ids];
  // Validate before mutating durable state, including injected provider seams.
  readGmailBatchWindow({ ...state, gmail_batch_window: window }, policyFingerprint);
  state.gmail_batch_window = window;
  return window;
}

// The independent additions page never commits a provider cursor. Re-admit
// unfinished identities under current policy, even if newer arrivals have
// pushed them off the first page. The separate page token covers overflow.
export function openRecentGmailWindow(state, newest, policyFingerprint, anchor, unseen) {
  const prior = readGmailBatchWindow({ history_id: state.history_id,
    gmail_batch_window: state.gmail_recent_window }, policyFingerprint);
  const pending = (prior?.remaining_ids || []).filter(unseen);
  const room = GMAIL_BATCH_WINDOW_MAX_IDS - pending.length;
  const additions = newest.filter(unseen).slice(0, room);
  const ids = [...new Set([...additions, ...pending])];
  if (!ids.length) {
    delete state.gmail_recent_window;
    return null;
  }
  const window = openGmailBatchWindow({ history_id: state.history_id }, {
    ids, deletedIds: [], historyId: anchor, hasMore: true,
  }, policyFingerprint);
  state.gmail_recent_window = window;
  return window;
}

export function checkpointGmailBatch(state, stateKeys, source, now = () => new Date().toISOString(), window = state.gmail_batch_window) {
  if (!stateKeys.length) return;
  const timestamp = now();
  if (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp))) invalid();
  state.gmail_last_batch_at = timestamp;
  if (!window) return;
  // A mail saved now no longer carries an older refusal.
  for (const key of stateKeys) {
    if (state.gmail_refusals?.[key] && !Object.hasOwn(state.skipped || {}, key)) delete state.gmail_refusals[key];
  }
  const accepted = new Set(stateKeys.map(key => key.slice(source.length + 1)));
  for (const key of stateKeys) if (!Object.hasOwn(state.skipped || {}, key) && window.skip_outcomes) {
    delete window.skip_outcomes[key.slice(source.length + 1)];
    if (window.refusal_counts) delete window.refusal_counts[key.slice(source.length + 1)];
  }
  window.remaining_ids = window.remaining_ids.filter(id => !accepted.has(id));
  window.completed_batches++;
  window.last_processed_at = timestamp;
}

export function gmailNeedsFamilyReconciliation(plan) {
  return !(plan.family_kind === "structural" && plan.keep_doc_uids?.length === 1 &&
    plan.keep_doc_uids[0] === plan.base_doc_uid);
}

export function pruneGmailSinglePartPlans(state, source) {
  for (const [base, entry] of Object.entries(state.ingest_pending_families || {})) {
    if (base.startsWith(`${source}:`) && entry.family?.base_doc_uid === base &&
        state.done?.[entry.stateKey] === entry.hash && !state.skipped?.[entry.stateKey] &&
        !gmailNeedsFamilyReconciliation(entry.family)) delete state.ingest_pending_families[base];
  }
}

// One run lists at most this many pages of newest mail that it does not know.
const RECENT_PAGES = 40;
const RECENT_PAGE_SIZE = 50;
const count = (value, missing) => Number.isSafeInteger(value) && value >= 0 ? value : missing;

// A page and its unread IDs must become durable together. Never advance a
// provider token past a partial page. The history window remains independent.
//
// Google can refuse a saved page mark. The list then starts over once, and the
// mark says how much mail it had shown (`listed`; an earlier version did not
// count, and one of its runs never listed more than 40 pages). Saved mail ends
// a list only after that much known mail went by (`passing`). Otherwise the
// last run's saved mail would hide the unsaved mail behind it. Pages of known
// mail do not use up the run's pages: a mark may never last until the next day,
// and a computer with one run a day still has to get behind its known mail.
export async function listRecentGmailWindow({ state, policyFingerprint, anchor, daily, unseen,
  saved, now, deadlineAt, list, save, refused = () => false, verifyHead = false, listing = {} }) {
  listing.ended = false;
  const prior = readGmailBatchWindow({ history_id: state.history_id,
    gmail_batch_window: state.gmail_recent_window }, policyFingerprint);
  const page = state.gmail_recent_page;
  let token = page?.policy === policyFingerprint && page.anchor === anchor ? page.token : null;
  if (token !== null && (typeof token !== 'string' || !token.length || token.length > 8192)) invalid();
  let listed = token === null ? 0 : count(page.listed, RECENT_PAGES * RECENT_PAGE_SIZE);
  // A new policy or history anchor invalidates the mark just like a refused
  // token. Walk past its settled prefix, even if we stop on the first page.
  let passing = count(page?.passing, 0);
  if (page && token === null) passing += count(page.listed, RECENT_PAGES * RECENT_PAGE_SIZE);
  // readGmailBatchWindow validated the identities even when the policy no
  // longer matched. Rebuild as an incremental window without old decisions.
  const pending = (state.gmail_recent_window?.remaining_ids || []).filter(unseen);
  const held = new Set(pending);
  const additions = new Set();
  const known = id => held.has(id) || additions.has(id) || !unseen(id);
  const tokens = new Set();
  let pages = 0;
  let window = prior;
  if (!prior && pending.length) {
    window = openRecentGmailWindow({ history_id: state.history_id }, pending, policyFingerprint, anchor, unseen);
    window.paged = true;
    state.gmail_recent_window = window;
  }
  let resuming = token !== null, startedOver = false;
  // A window without the paged mark came from a version that listed one page
  // only. Saved mail in front of its waiting mail is not the far edge: walk on
  // until a page holds none of that waiting mail. This happens once.
  // A time slice can end before the previous release's one page is reached.
  // Keep its remaining boundary IDs with the page, even if the mail is saved meanwhile.
  const legacy = resuming ? page.legacy_waiting ?? [] : prior && !prior.paged ? pending : [];
  if (!ids(legacy)) invalid();
  const waiting = new Set(legacy);
  let met = resuming && page.legacy_met === true;
  let head;
  // A saved token points behind today's arrivals. Probe the head once per
  // daily turn, without letting that probe advance or finish the parked walk.
  // Keep the mark even if this request uses up the remaining time.
  if (daily && resuming && pending.length < GMAIL_BATCH_WINDOW_MAX_IDS && now() < deadlineAt) {
    head = await list(null);
    if (head) {
      if (!Array.isArray(head.ids) || head.ids.length > RECENT_PAGE_SIZE || !head.ids.every(identity)) invalid();
      pages++;
      const fresh = [...new Set(head.ids)].filter(id => !held.has(id) && unseen(id))
        .slice(0, GMAIL_BATCH_WINDOW_MAX_IDS - pending.length);
      // A whole new page can hide still more arrivals ahead of the mark.
      // Walk from the head through the known prefix as for an expired mark.
      if (verifyHead && head.nextPageToken && fresh.length === head.ids.length && fresh.length) {
        startedOver = true; resuming = false; token = null;
        passing += listed; listed = 0; pages = 0;
      } else if (fresh.length) {
        // If the parked read fails and its mark later expires, the next
        // restart must pass these arrivals as well as the old saved prefix.
        if (verifyHead) {
          for (const id of fresh) held.add(id);
          listed += fresh.length;
          state.gmail_recent_page = { ...page, listed };
        }
        pending.unshift(...fresh);
        window = openRecentGmailWindow({ history_id: state.history_id }, pending, policyFingerprint, anchor, unseen);
        window.paged = true;
        state.gmail_recent_window = window;
        save();
      }
    }
  }
  while ((daily || token || startedOver) && now() < deadlineAt && pages < RECENT_PAGES &&
      additions.size + pending.length <= GMAIL_BATCH_WINDOW_MAX_IDS - RECENT_PAGE_SIZE) {
    if (tokens.has(token)) invalid();
    tokens.add(token);
    let next;
    // A refused token restarts this same walk. Reuse the head so one
    // restart does not make two head requests or see two different lists.
    try { next = startedOver && token === null && head ? head : await list(token); }
    catch (error) {
      if (token === null || !refused(error)) throw error;
      // A second refusal in one run ends the list, not the run: load what was
      // listed. The saved mark makes the next run start over again.
      if (startedOver) break;
      startedOver = true; resuming = false; met = false; token = null;
      passing += listed; listed = 0; pages = 0;
      tokens.clear();
      continue;
    }
    if (!next) break;
    if (!Array.isArray(next.ids) || next.ids.length > RECENT_PAGE_SIZE || !next.ids.every(identity)) invalid();
    if (token === null) head = next;
    let reached = false;
    if (!passing || !next.ids.length || !next.ids.every(known)) pages++;
    const here = next.ids.some(id => waiting.has(id));
    if (met && !here) waiting.clear();
    met ||= here;
    for (const id of next.ids) {
      const boundary = waiting.delete(id);
      if (!boundary && saved(id) && !waiting.size && !passing) { reached = true; break; }
      if (passing && known(id)) passing--;
      if (unseen(id)) additions.add(id);
    }
    listed += next.ids.length;
    token = reached ? null : next.nextPageToken ?? null;
    if (token !== null && (typeof token !== 'string' || !token.length || token.length > 8192)) invalid();
    if (token) state.gmail_recent_page = { policy: policyFingerprint, anchor, token, listed, ...(passing ? { passing } : {}),
      ...(waiting.size ? { legacy_waiting: [...waiting], legacy_met: met } : {}) };
    else delete state.gmail_recent_page;
    const admitted = resuming ? [...pending, ...additions] : [...additions, ...pending];
    window = openRecentGmailWindow({ history_id: state.history_id }, [...new Set(admitted)], policyFingerprint, anchor, unseen);
    if (window) { window.paged = true; state.gmail_recent_window = window; }
    else delete state.gmail_recent_window;
    save();
    if (!token) { listing.ended = true; break; }
  }
  // An offset may move under a multi-page list. Before any admitted body
  // becomes a stopping point, check the head again. Keep the pending IDs
  // (including any that disappeared) and merge one fresh walk on change.
  if (verifyHead && head && !token && pages > 1 && now() < deadlineAt) {
    const again = await list(null);
    if (again && JSON.stringify(again.ids) !== JSON.stringify(head.ids)) {
      return listRecentGmailWindow({ state, policyFingerprint, anchor, daily, unseen, saved, now, deadlineAt,
        list: mark => mark === null ? again : list(mark), save, refused, listing });
    }
  }
  return window;
}

// One mailbox walk page. When Google refuses the saved mark, the walk starts
// over and passes mail this policy has already settled by its saved proof: one
// list call for each 500 mails instead of reading them all again. The place
// moves on durably only behind pages that hold no unsettled mail. Pages with a
// few such mails are gathered until the window is worth opening.
export async function listGmailRecoveryPage({ recovery, list, refused, settled, save, now, until }) {
  let page;
  try { page = await list(recovery.page_token); }
  catch (error) {
    if (recovery.page_token === null || !refused(error)) throw error;
    page = await list(null);
    if (page) recovery = { ...recovery, page_token: null, started_over: true };
  }
  if (!page || !recovery.started_over) return { page, recovery };
  const ids = new Set();
  while (true) {
    for (const id of page.ids) if (!settled(id)) ids.add(id);
    const found = { page: { ids: [...ids], nextPageToken: page.nextPageToken }, recovery };
    if (page.nextPageToken === null || ids.size >= 500 || (ids.size && now() >= until)) return found;
    if (!ids.size) {
      recovery = { ...recovery, page_token: page.nextPageToken, pages_completed: recovery.pages_completed + 1 };
      save(recovery);
    }
    try { page = await list(page.nextPageToken); }
    catch (error) {
      if (!ids.size || !refused(error)) throw error;
      return found;
    }
    if (!page) return { page: null, recovery };
  }
}
