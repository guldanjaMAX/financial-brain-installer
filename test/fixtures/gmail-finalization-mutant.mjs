import { registerHooks } from "node:module";

// Each mutation changes one guard in memory, leaving reviewed source intact.
export const mutations = {
  cpu_classification: ["retry", "transientD1Failure(JSON.parse(raw)?.error)", "false"],
  http_status: ["retry", "if (res.status !== 400) return false;", "if (false) return false;"],
  member_status: ["retry", 'result.status === "failed" && (', "true && ("],
  finalization: ["retry", 'result.error === "ingest finalization failed; retry this document"', "false"],
  revision: ["retry", 'result.error === "ingest revision could not be verified; retry this document"', "false"],
  budget: ["retry", "const attempts = 5;", "const attempts = 1;"],
  lease: ["retry", "assertOwned?.();", "void 0;"],
  terminal_transport: ["retry", "if (error?.retryable !== true) throw error;", "if (false) throw error;"],
  receipt: ["retry", "results = validate(JSON.parse(raw), pending);", "results = JSON.parse(raw).results;"],
  accepted_subset: ["retry", "pending = pending.filter((doc) => retryIds.has(String(doc.source_id)));", "pending = pending;"],
  backoff: ["retry", "await sleep(2000 * (2 ** (attempt - 1)));", "await sleep(0);"],
  exhausted_failure: ["retry", 'source_id: doc.source_id, status: "failed",', 'source_id: doc.source_id, status: "unchanged",'],
  run_budget_guard: ["retry", "if (retryBudget.remaining <= 0) break;", "if (false) break;"],
  run_budget_spend: ["retry", "retryBudget.remaining--;", "void 0;"],
  run_budget_size: ["retry", "() => ({ remaining: 4 });", "() => ({ remaining: 0 });"],
  run_budget_scope: ["brain", "retryBudget: finalizationRetryBudget,\n      ...(which === \"gmail\"", "retryBudget: createIngestFinalizationRetryBudget(),\n      ...(which === \"gmail\""],
  run_budget_forward: ["brain", "sleep: retrySleep, retryBudget,", "sleep: retrySleep,"],
  load_complete_flag: ["brain", "result.complete === false || heldForRetry > 0", "false || heldForRetry > 0"],
  load_held_count: ["brain", "result.complete === false || heldForRetry > 0", "result.complete === false || false"],
  load_partial: ["brain", "first_load_started: firstLoadStarted,\n        partial,", "first_load_started: firstLoadStarted,\n        partial: !!((refused && !driveChecked && !gmailChecked) || excluded),"],
  load_refresh: ["brain", "refreshSucceeded: !incomplete || Boolean(result.local_check),", "refreshSucceeded: true,"],
  load_outcome: ["brain", 'refreshSucceeded: !incomplete || Boolean(result.local_check),\n        outcome: outcomeOf(partial ? "partial" : "completed")', 'refreshSucceeded: !incomplete || Boolean(result.local_check),\n        outcome: outcomeOf((refused && !driveChecked && !gmailChecked) || excluded ? "partial" : "completed")'],
  load_held_summary: ["brain", "if (heldForRetry) extra.push(", "if (false) extra.push("],
  cursor: ["brain", "Number(tally?.failed || 0) === Number(durableRetryFailures || 0) &&", "Number(tally?.failed || 0) === 0 &&"],
  durable_identity: ["brain", "state.gmail_retry[plan.stateKey] = true;", "void 0;"],
  durable_before_cursor: ["brain", "if (outcome.completed.length || outcome.incomplete.length || gmailSaveOwed) persistGroup();\n    } catch (error) {", "if (outcome.completed.length && !outcome.incomplete.length) persistGroup();\n    } catch (error) {"],
  retry_clear: ["brain", "clearGmailRetry(state, plan.stateKey, sourceName);\n      }\n      if (scannerPolicyChanged)", "void 0;\n      }\n      if (scannerPolicyChanged)"],
  held_count: ["brain", "gmailPreviouslyHeldFailures += failedParts;", "gmailPreviouslyHeldFailures += 0;"],
  split_count: ["brain", "(rejectedFamilyParts.get(plan.stateKey) || statuses)", "statuses"],
  held_exit: ["brain", "failed: tally.failed - gmailPreviouslyHeldFailures,", "failed: tally.failed,"],
  held_receipt: ["brain", 'const finalStatus = gmailProofCause || (hasRemoteGap && !gmailHealthyContinuation && !gmailYieldedCalmly &&\n    !(gmailOnlyProofDeferred && gmailBudgetState === "progress")) ? "error" : "ready";', 'const finalStatus = "ready";'],
  held_summary: ["brain", "if (gmailRetryBacklog) info(", "if (false) info("],
  completion: ["brain", "complete: !hasRemoteGap && !gmailMoreHistory", "complete: true"],
  retry_first: ["window", "[...new Set([...retryIds, ...history.ids])]", "[...new Set([...history.ids, ...retryIds])]"],
  sweep_retry: ["brain", "const retryIds = [...new Set([...dueGmailSetAsides, ...gmailRetryMessageIds(state, sourceName)])]", "const retryIds = []"],
  sweep_dedup: ["window", "[...new Set([...retryIds, ...history.ids])]", "[...new Set([...retryIds, ...history.ids]), ...history.ids]"],
  // Policy gaps hold only their own identities; mutating that filter must
  // expose an unsafe send without restoring the former all-window veto.
  sweep_policy: ["brain", "if (policy && !policy.allowed) return { id, policyResult: policy, fetched: policy };", "void 0;"],
  sweep_resume: ["brain", "if (gmailRetriesAtStart.has(id)) return null;", "void 0;"],
  incremental_resume: ["brain", "if (!gmailRetriesAtStart.has(id) && storedFamilyConfirmed &&", "if (storedFamilyConfirmed &&"],
  coverage: ["brain", "gmailCredentialRefusalSkips - (which === \"gmail\" ? gmailDurableRetryFailures + gmailRetainedRetrySkips + gmailUnreadableSkips + gmailReviewSkips : 0)", "gmailCredentialRefusalSkips"],
};

const chosen = process.env.BRAIN_GMAIL_FINALIZATION_MUTANT;
if (chosen) {
  if (!Object.hasOwn(mutations, chosen)) throw new Error("Unknown finalization mutation");
  const [kind, target, replacement] = mutations[chosen];
  const suffix = kind === "brain" ? "/brain.mjs" : kind === "window"
    ? "/operations/gmail-batch-window.mjs" : "/operations/ingest-finalization-retry.mjs";
  registerHooks({ load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!url.endsWith(suffix)) return result;
    const source = String(result.source);
    if (source.split(target).length !== 2) throw new Error("Finalization mutation target missing or ambiguous");
    process.stderr.write(`MUTATION_APPLIED ${chosen}\n`);
    return { ...result, source: source.replace(target, replacement) };
  } });
}
