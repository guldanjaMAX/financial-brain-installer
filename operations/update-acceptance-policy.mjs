// Update-only policy. The standalone acceptance gate and every answer-contract
// decision retain their original severity. Only measured retrieval limitations
// can be warnings, after independent reach, data and document-answer proof.
const reasons = new Set([
  "bounded-keyword-recovery-failed", "projection-catching-up", "projection-incomplete", "vector-query-failed",
]);
const retrievalRow = row => row.name.startsWith("probe: ") ||
  ["semantic retrieval is active", "think uses semantic retrieval"].includes(row.name);

/** Return a summary projection; never mutate measured rows or retry outcomes. */
export function updateRetrievalWarnings(results, { enabled, answerHttpStatus, documentAnswerVerified } = {}) {
  if (!enabled || answerHttpStatus !== 200 || documentAnswerVerified !== true) return results;
  const passed = name => results.some(row => row.name === name && row.status === "pass");
  if (!["health responds", "correct key is accepted", "corpus is not empty",
    "storage backend matches manifest", "think returns an answer", "gap analysis present"].every(passed) ||
      !["answer carries inline citations", "answer citation discipline"].some(passed)) return results;
  const failures = results.filter(row => row.status === "fail");
  if (!failures.length || failures.some(row => !retrievalRow(row))) return results;
  // No reason is inferred from an empty result or free-form error detail.
  // `retrieval` explicitly means both attempted paths failed and stays hard.
  if (failures.some(row => row.diagnostic?.http_ok !== true ||
      row.diagnostic?.both_search_paths_failed !== false ||
      !row.diagnostic?.reason_codes?.length ||
      row.diagnostic.reason_codes.some(reason => !reasons.has(reason)))) return results;
  return results.map(row => row.status === "fail" && retrievalRow(row)
    ? { ...row, status: "warn", downgraded: true, downgrade_kind: "transient-retrieval" } : row);
}
