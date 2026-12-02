import { isD1TransientFaultBody as transientD1Failure } from "./d1-transient-fault.mjs";

const transientMember = (result) => result.status === "failed" && (
  transientD1Failure(result.error) ||
  result.error === "ingest finalization failed; retry this document" ||
  result.error === "ingest revision could not be verified; retry this document"
);

const transientResponse = (res, raw) => {
  if ([408, 425, 429].includes(res.status) || res.status >= 500) return true;
  if (res.status !== 400) return false;
  try { return transientD1Failure(JSON.parse(raw)?.error); } catch { return false; }
};

// Share this allowance across all batches in one source run. Each batch still
// gets its first attempt, so a held prefix cannot spend a fresh backoff window
// per group before new mail gets a turn. Four retries add at most 30s of sleep.
export const createIngestFinalizationRetryBudget = () => ({ remaining: 4 });

/**
 * Retry only unresolved members, preserving every exact accepted receipt.
 * The caller supplies a single-attempt idempotent POST and its normal receipt
 * validator and the run's shared HTTP, transport and finalization retry budget.
 * Exhaustion is a failed receipt, never invented acceptance: the Gmail runner
 * must durably retain the logical identities before advancing its cursor.
 */
export async function retryIngestFinalization({
  docs, send, validate, assertOwned = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onRetry = () => {},
  onAccepted = null,
  retryBudget = createIngestFinalizationRetryBudget(),
}) {
  let pending = docs;
  const settled = new Map();
  const attempts = 5;
  const failureStatuses = new Map();
  let pendingHttpStatus = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    assertOwned?.();
    let response;
    try { response = await send(pending); }
    catch (error) {
      if (error?.retryable !== true) throw error;
      pendingHttpStatus = null;
    }
    if (response) {
      const { res, raw } = response;
      pendingHttpStatus = res.status;
      if (res.ok) {
        // Validate the complete subset before trusting any one member. Missing,
        // duplicated or foreign acknowledgements must keep the cursor pinned.
        let results;
        try {
          results = validate(JSON.parse(raw), pending);
        } catch (error) {
          if (error && typeof error === "object" && Object.isExtensible(error)) error.status = res.status;
          throw error;
        }
        const retryIds = new Set();
        for (const result of results) {
          // An accepted subset must survive a deadline during the following
          // member retry. The complete subset was validated before this hook.
          if (["created", "updated", "unchanged"].includes(result.status)) {
            await onAccepted?.(pending.find(doc => String(doc.source_id) === String(result.source_id)), result);
          }
          if (transientMember(result)) retryIds.add(String(result.source_id));
          else {
            settled.set(String(result.source_id), result);
            if (result.status === "failed") failureStatuses.set(String(result.source_id), res.status);
          }
        }
        pending = pending.filter((doc) => retryIds.has(String(doc.source_id)));
      } else if (!transientResponse(res, raw)) {
        return response;
      }
    }
    if (pending.length === 0) break;
    if (attempt < attempts) {
      if (retryBudget.remaining <= 0) break;
      retryBudget.remaining--;
      onRetry(attempt, attempts - 1);
      await sleep(2000 * (2 ** (attempt - 1)));
    }
  }
  // Do not retain provider error bodies, document text, or partial receipts in
  // retry state. The normal family settlement stores only the logical ids.
  for (const doc of pending) {
    const id = String(doc.source_id);
    failureStatuses.set(id, pendingHttpStatus);
    settled.set(id, { source_id: doc.source_id, status: "failed",
      error: "ingest finalization remains unconfirmed after bounded retries" });
  }
  const results = docs.map((doc) => settled.get(String(doc.source_id)));
  const tally = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0 };
  for (const result of results) tally[result.status]++;
  const raw = JSON.stringify({ ...tally, total: results.length, results });
  return { res: new Response(raw, { status: 200 }), raw, failureStatuses };
}
