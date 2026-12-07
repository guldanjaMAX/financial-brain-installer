/** A waiting removal can only resolve to KEEP. This policy has no delete capability. */
export const REMOVAL_KEEP_DELAY_MS = 7 * 86400_000;
const REMOVAL_REASONS = new Set(['removed_or_access_lost', 'trashed', 'left_configured_roots',
  'source_policy', 'legacy_owner_review']);
const validTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export const removalKept = decision => decision?.resolution === 'keep' && REMOVAL_REASONS.has(decision.reason);

/** Repeated misses must not restart a waiting period or reopen a settled KEEP. */
export function removalObservation(previous, observed) {
  if (previous?.id !== observed.id || previous?.reason !== observed.reason) return observed;
  return { ...previous, ...observed,
    first_observed_at: previous.first_observed_at || previous.observed_at || observed.observed_at };
}

export function settleWaitingRemovals({ decisions, sourceName, now, save }) {
  const before = {};
  let changed = false;
  for (const [uid, decision] of Object.entries(decisions)) {
    if (!decision || uid !== `${sourceName}:${decision.id}` || !REMOVAL_REASONS.has(decision.reason) ||
        removalKept(decision)) continue;
    const first = decision.first_observed_at || decision.observed_at;
    if (!validTime(first) || Date.parse(first) > now) {
      // An unknown or future observation earns no elapsed-time credit.
      before[uid] = decision;
      decisions[uid] = { ...decision, first_observed_at: new Date(now).toISOString() };
      changed = true;
    } else if (now - Date.parse(first) >= REMOVAL_KEEP_DELAY_MS) {
      before[uid] = decision;
      decisions[uid] = { ...decision, first_observed_at: first, resolution: 'keep', resolved_at: new Date(now).toISOString() };
      changed = true;
    }
  }
  if (changed) {
    try { save(); }
    catch (error) { Object.assign(decisions, before); throw error; }
  }
}
