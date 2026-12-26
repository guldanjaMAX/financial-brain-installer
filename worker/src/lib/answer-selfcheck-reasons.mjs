// Closed diagnostic vocabulary. Provider errors, SQL, questions and amounts
// never belong in a public receipt or a local support event.
// The CLI shares this .mjs module so private-update recovery copies its static
// dependency closure, including these reasons, without a Worker package scope.
export const ANSWER_SELFCHECK_REASONS = Object.freeze({
  query_timeout: 'The money check timed out.',
  query_limit: 'The money check reached its safe reading limit.',
  query_unavailable: 'The money check could not read its supporting records.',
  oracle_unavailable: 'The independent comparison could not read its supporting records.',
  oracle_limit: 'The independent comparison reached its safe reading limit.',
  balance_observation_missing: 'A dated balance observation needed for this check is missing.',
  input_incomplete: 'The money check returned an incomplete snapshot.',
  result_truncated: 'The money check returned only part of its result.',
  movement_unsettled: 'The independent comparison could not settle how a movement between accounts is counted.',
  own_transfer_unproved: 'The income figure includes a deposit that may be money moved between your own accounts. It stays counted until a bank record proves the move.',
  figure_unavailable: 'A figure needed for the comparison is unavailable.',
  confidence_unavailable: 'The check could not read the confidence evidence.',
  no_records: 'There are no records for this check in the selected period.',
  authentication: 'The answer check could not verify the saved Brain access key.',
  transport: 'The answer check could not reach the Brain.',
  service_unavailable: 'The Brain\'s answer-check service is unavailable.',
  receipt_invalid: 'The Brain did not return a complete answer-check receipt.',
  citation_unavailable: 'The newest document citation could not be verified.',
  time_budget: 'The daily refresh saved this answer check for its next run because its time budget ended.',
});

export function answerSelfcheckErrorReason(error) {
  if (error?.code === 'MONEY_QUERY_TIMEOUT' || ['TimeoutError', 'AbortError'].includes(error?.name)) return 'query_timeout';
  if (['MONEY_QUERY_SCAN_LIMIT', 'MONEY_QUERY_HISTORY_LIMIT', 'MONEY_QUERY_TOO_HEAVY'].includes(error?.code)) return 'query_limit';
  return 'query_unavailable';
}
