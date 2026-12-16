export const GMAIL_REVIEW_ACTION = "Ask your assistant to reset and rescan this entire Gmail source " +
  "with brain ingest <manifest> --from gmail --source <name> --reset to retry the messages that could not be read.";

// Exception text and provider reasons can contain mail or credentials.
// Only fixed labels and a validated HTTP error status may reach the report.
const stages = new Map([
  ["gmail_profile_read", "checking the Gmail account"],
  ["gmail_history_list", "checking for mailbox changes"],
  ["gmail_message_list", "listing messages"],
  ["gmail_policy_read", "checking message eligibility"],
  ["gmail_message_read", "reading a message"],
  ["gmail_ingest_batch", "sending a batch to the Brain"],
  ["gmail_saved_mail_check", "checking saved mail"],
  ["gmail_coverage_check", "checking mailbox coverage"],
]);

export function gmailFailureMessage(error) {
  // Match fixed local diagnostics exactly; never interpolate an exception.
  // A bad saved window needs repair, not an indefinite reconnect/retry loop.
  if (error?.message === "saved Gmail batch window is invalid; the history cursor was kept") {
    return "Gmail refresh did not finish: the saved Gmail batch window is invalid; the history cursor was kept. " +
      "Ask your installer to repair the saved work, then retry. " +
      "Code: INGEST_FAILED. Help: https://financialbrain.ai/help/INGEST_FAILED";
  }
  const stage = error?.ingestStateWriteFailed === true ? "saving local progress" : stages.get(error?.operationClass);
  const status = error?.providerStatus ?? error?.status;
  const http = Number.isInteger(status) && status >= 400 && status <= 599 ? ` (HTTP ${status})` : "";
  const timeout = error?.transport === "timeout" ? " The request timed out." : "";
  if (stage || http || timeout) {
    return `Gmail refresh did not finish${stage ? " while " + stage : ""}${http}.${timeout} ` +
      "Stored email was kept. Retry the refresh. " +
      "Code: INGEST_FAILED. Help: https://financialbrain.ai/help/INGEST_FAILED";
  }
  return "Gmail refresh did not finish. Accepted work is saved and stored email was kept. " +
    "Check the sync settings and Google connection, then retry the refresh. " +
    "Code: INGEST_FAILED. Help: https://financialbrain.ai/help/INGEST_FAILED";
}
