import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dailyFreshnessRows } from "../brain.mjs";
import { ownerSourceRows } from "../operations/owner-checklist.mjs";
import { inventoryOwnerSourceStatus, ownerSourceStatus } from "../worker/src/lib/owner-source-status.js";
import { ownerSystemStatus } from "../worker/src/lib/system-status.js";
import { finalizeDocumentAnswer } from "../worker/src/lib/document-answer.js";
import { evidenceNoteText } from "../worker/src/lib/answer-render.js";
import { handleMcp } from "../worker/src/lib/mcp-endpoint.js";
import { sourceModuleHarness } from "./helpers/source-module-harness.mjs";
import { projectionCatchupGap } from "../worker/src/lib/retrieval-status.js";
import { sourceProgress } from "../worker/src/lib/source-progress-policy.js";
import { unreadInputsOwnerCopy } from "../worker/src/lib/unread-inputs.js";

const stamp = "2026-12-18T17:30:00.000Z";
const now = Date.parse(stamp);
const yesterday = "2026-12-17T16:54:46Z";
const recent = "2026-12-18T16:55:28.000Z";
const options = { now, scheduled: true };
const fresh = { state: "ok", source_status: "ready", last_good_run_at: recent, expected_every_days: 1 };
const drive = { ...fresh, name: "drive", kind: "drive", documents: 7331 };
const files = { version: 2, error_class: "file_attention", operation_class: "drive_changes_check",
  retry_state: "owner_action", feed_caught_up: true, reason_counts: { oversize: 6, parse: 4 }, retained_old_count: 10 };
const latest = { started_at: "2026-12-18T16:21:12Z", finished_at: "2026-12-18T16:23:11Z",
  lane: "incremental", metrics_version: 1, outcome: "failed", docs_failed: 10, docs_refused: 7323,
  provider_check_complete: false, walk_complete: false };
const row = { name: "drive", kind: "drive", freshness: { state: "broken", reason_code: "INGEST_FAILED" },
  receipt: { status: "error", last_successful_run_at: yesterday, latest_run: latest } };
const schedule = { installed: true, enabled: true, verified: true, last_run_at: "2026-12-18T16:20:19Z",
  source_issues: [{ source: "gmail", issue_code: "GMAIL_CONTINUATION" }] };
function daily(source, task = schedule) {
  const plan = { enabled: true, ready: true, sources: [{ key: source.kind === "drive" ? "google_drive" : source.kind,
    source_names: [source.name], class: "machine-pull", owner: "daily-task", status: "ready" }] };
  const [result] = dailyFreshnessRows(plan, { as_of: stamp, sources: [source] }, task);
  assert.equal(result.source, plan.sources[0].key);
  return result;
}

test("current Drive gives the stored count, never a count from a refused or unknown total", () => {
  const result = ownerSourceStatus(drive, options);
  assert.equal(result.tier, "ok");
  assert.equal(result.sentence, "Google Drive is up to date (7,331 files).");
  assert.equal(ownerSourceStatus({ ...drive, documents: null, docs_refused: 7323 }, options).sentence, "Google Drive is up to date.");
});

test("a checked feed with ten held replacements states the split and retention exactly once", () => {
  const result = inventoryOwnerSourceStatus({ ...row, last_failure: files }, options);
  assert.equal(result.tier, "ok");
  assert.match(result.sentence, /up to date.*10 files could not be read \(6 too large, 4 unreadable\).*older copies/i);
  assert.doesNotMatch(result.sentence, /installer|7,?323|complete history/i);
  const fewer = inventoryOwnerSourceStatus({ ...row, last_failure: { ...files, retained_old_count: 3 } }, options);
  assert.match(fewer.sentence, /3 older copies/);
});

test("an incomplete Drive check preserves the failed receipt and separates ten unresolved files from refresh age", () => {
  const result = daily(row);
  assert.equal(result.current_state, "broken");
  assert.equal(result.docs_failed, 10);
  assert.equal(result.last_run_outcome, "failed");
  assert.match(result.owner_status.sentence, /Dec 17.*10 files.*next scheduled update/i);
  assert.doesNotMatch(result.owner_status.sentence, /up to date|installer|older copies|7,?323|too large|tonight/i);
  const typed = daily({ ...row, last_failure: { ...files, error_class: "unknown", feed_caught_up: false,
    reason_counts: { oversize: 6, parse: 2, unknown: 2 } } });
  assert.match(typed.owner_status.sentence, /6 too large.*2 unreadable.*2 other.*older copies/i);
  assert.doesNotMatch(typed.owner_status.sentence, /up to date/);
  const off = daily(row, { ...schedule, enabled: false });
  assert.equal(off.owner, "none");
  assert.doesNotMatch(off.owner_status.sentence, /scheduled update|up to date/i);
});

test("a daily Gmail queue is a remaining batch count, distinct from unread attachments", () => {
  const progress = sourceProgress(null, { phase: "history", advanced: true, queued_work: 402 }, now);
  const source = { kind: "gmail", reason_code: "gmail_continuation_budget", status: "deferred", progress };
  assert.equal(progress.queued_work, 402);
  const result = ownerSourceStatus(source, options);
  assert.equal(result.tier, "catching_up");
  assert.match(result.sentence, /Gmail is catching up.*402 messages left.*next scheduled update/);
  const unknown = ownerSourceStatus({ ...source, gmail_run_id: "synthetic", progress: { ...progress, queued_work: null } }, options);
  assert.match(unknown.sentence, /some mail/i);
  assert.doesNotMatch(unknown.sentence, /\d+ messages left/);
});

test("a journal without a matching Gmail run ID cannot turn a recent success into a progress claim", () => {
  const gmail = { ...row, name: "gmail", kind: "gmail", receipt: { status: "error", last_successful_run_at: recent,
    latest_run: { ...latest, started_at: "2026-12-18T16:56:00Z", finished_at: "2026-12-18T17:00:22Z",
      run_id: "synthetic", docs_failed: 0, docs_refused: 6,
      unread_inputs: { version: 1, count: 7987, reasons: { attachment: 7987 }, retrying: 0, review: 7987 } } } };
  const result = daily(gmail);
  assert.equal(result.last_run_outcome, "failed");
  assert.equal(result.owner_status.tier, "needs_you");
  assert.match(result.owner_status.sentence, /Dec 18.*newer mail.*next scheduled update/i);
  assert.doesNotMatch(result.owner_status.sentence, /installer|up to date|catching up|saved progress|402|7,?987 messages left/i);
});

const behind = [
  ["gmail", "Gmail", 3, { state: "broken", reason_code: "INGEST_FAILED" }],
  ["drive", "Google Drive", 5, { reason_code: "DRIVE_CHECKPOINT_PENDING" }],
  ["calendar", "Calendar", 4, {}],
  ["upload", "Saved files", 4, {}],
  ["imessage", "iMessage", 4, {}],
];
for (const [kind, label, days, patch] of behind) test(label + " reports the actual age without assuming a sign-in or a stopped schedule", () => {
  const source = { name: kind, kind, state: "stale", source_status: "ready", days_since_ingest: days,
    expected_every_days: 1, coverage: { history: { state: "unknown" } }, ...patch };
  const lines = ownerSourceRows([source], { now, daily: { runnable: true, sourceNames: [kind] } });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(label) && lines[0].includes(days + " days ago"), lines[0]);
  assert.match(lines[0], /next scheduled update/);
  if (kind === "drive") assert.match(lines[0], /saved its place/);
  assert.doesNotMatch(lines[0], /installer|stopped|history|Full Disk|up to date|Needs you|tonight/i);
});

test("a scheduled source stays delayed for at most seven days after its last success", () => {
  const source = { kind: "gmail", state: "broken", reason_code: "INGEST_FAILED", expected_every_days: 1 };
  for (const days of [6, 7, 8]) {
    for (const age of [{ last_good_run_at: new Date(now - days * 86400000).toISOString() }, { days_since_ingest: days }]) {
      const status = ownerSourceStatus({ ...source, ...age }, options);
      if (days <= 7) {
        assert.equal(status.delayed, true);
        assert.match(status.sentence, /until the next scheduled update/);
      } else {
        assert.equal(status.tier, "needs_you");
        assert.match(status.sentence, /Ask your installer to check the refresh/);
        assert.equal(status.delayed, undefined);
      }
    }
  }
});

test("a verified recent bank refresh is independent of a missing history sweep", () => {
  const [line] = ownerSourceRows([{ ...fresh, kind: "bank_activity", coverage: { history: { state: "unknown" } } }], { now });
  assert.match(line, /Bank activity is up to date/);
  assert.doesNotMatch(line, /history|complete/i);
});

test("a real sign-in loss wins over a pending checkpoint and a file count", () => {
  const status = ownerSourceStatus({ ...drive, state: "stale", reason_code: "DRIVE_CHECKPOINT_PENDING",
    repair_action: "reconnect_google", failed_documents: 10 }, options);
  assert.equal(status.tier, "needs_you");
  assert.match(status.sentence, /Reconnect your Google account/);
  assert.doesNotMatch(status.sentence, /up to date|next scheduled/);
});

test("owner system status gives one mixed summary while keeping technician evidence", async () => {
  let reads = 0;
  const sources = [drive, { ...fresh, kind: "calendar" }, { ...fresh, kind: "gmail", state: "indexing" }];
  const result = await ownerSystemStatus({}, { health: async () => ({ status: "ok" }), diagnose: async () => null,
    freshness: async () => { reads++; return { sources }; }, vectorReadiness: async () => null }, { now });
  assert.equal(reads, 1);
  assert.equal(result.sources.length, 3);
  assert.match(result.source_status_summary, /2 sources.*current.*1.*catching up/i);
  assert.doesNotMatch(result.source_status_summary, /history|installer/i);
});

test("MCP health omits blanket history warnings without losing the status evidence", async () => {
  const harness = await sourceModuleHarness(new URL("../components/brain-mcp.mjs", import.meta.url));
  let reads = 0;
  const { result: runTool } = harness({ PROFILE: "owner-assistant", call: async path => {
    reads++;
    return path.includes("freshness") ? { sources: [{ owner_status: ownerSourceStatus(drive, options) }] } : { rows: [] };
  } }, "runTool");
  const result = await runTool("brain_health", {});
  assert.equal(reads, 2);
  assert.equal(result.source_statuses[0].tier, "ok");
  assert.match(result.source_status_summary, /1 source.*current/);
  assert.doesNotMatch(result.source_status_summary, /history|need a check/);
});

function reading(question = "What does the saved service document say?") {
  const docs = [1, 2, 3].map(n => ({ n, source: "drive", title: "Service terms " + n,
    snippet: "The quoted fee was $125.50.", ts: yesterday, date_reliable: true, text_reliable: true, read_complete: false }));
  const gaps = [ { scan: 4, too_large: 463, unsupported: 6731, extraction_failed: 75, partial: 6, unavailable: 4 },
    { attachment: 7987 } ].map((reasons, i) => {
    const count = Object.values(reasons).reduce((a, b) => a + b);
    const detail = unreadInputsOwnerCopy({ version: 1, count, reasons, retrying: 0, review: count });
    return { type: "history_unproven", reason_code: "unread_inputs", source: i ? "gmail" : "drive",
      detail, missing: detail + " The unread contents may contain additional facts or corrections; their effect on this answer is unknown." };
  });
  return finalizeDocumentAnswer({ question, docs, gaps: [...gaps, projectionCatchupGap()], searchComplete: true, asOf: stamp });
}
test("one short missing line keeps the five parts, cited figures, every deduction and a detailed reading on request", () => {
  const brief = reading();
  const detail = reading("What does the saved service document say? Show full gap details.");
  assert.equal(brief.usedDocs.length, 3);
  assert.match(detail.answer, /7283 files.*7987 files.*remaining readable text of cited record 2/i);
  assert.deepEqual(brief.confidence, detail.confidence);
  assert.deepEqual(brief.usedDocs, detail.usedDocs);
  assert.deepEqual(brief.answer.match(/\$[\d.]+|\[\d+\]/g), detail.answer.match(/\$[\d.]+|\[\d+\]/g));
  assert.match(brief.answer, /\$125\.50.*\[1\]/s);
  assert.match(brief.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  const line = brief.answer.split("\n").find(s => s.startsWith("Missing or counted twice:"));
  assert.ok(line.length < 155, line);
  assert.match(line, /could not|couldn't|unread/i);
  assert.doesNotMatch(brief.answer, /remaining readable text|7[29]\d\d files|counting chunks|confidence|\d+%/i);
  assert.equal(evidenceNoteText(brief), "");
});

test("hosted MCP does not re-expand the list after the short answer", async () => {
  const body = reading();
  const url = new URL("https://fixture.invalid/mcp");
  let calls = 0;
  const reply = await handleMcp({}, new Request(url, { method: "POST", body: JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask", arguments: { question: "What does the saved service document say?" } },
  }) }), url, { grant: { profile: "librarian" }, think: async () => { calls++; return body; } });
  const result = (await reply.json()).result;
  assert.equal(calls, 1);
  assert.equal(result.structuredContent.confidence.percent, body.confidence.percent);
  assert.match(result.content[0].text, /\$125\.50/);
  assert.doesNotMatch(result.content[0].text, /remaining readable text|7283 files|counting chunks/i);
});

test("the installed technician guidance separates source grades from answer-specific history", () => {
  const skill = readFileSync(new URL("../skills/financial-brain-technician/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /## Updates and checkups/);
  assert.match(skill, /owner_status\.sentence/);
  assert.match(skill, /only when it changes the answer/i);
});

test("an isolated file gap stays short even when no particular record was partly quoted", () => {
  const doc = { n: 1, source: "drive", title: "Review", snippet: "The review is on Friday.",
    ts: yesterday, date_reliable: true, text_reliable: true, read_complete: true };
  const detail = "3 files could not be fully read: 3 too large.";
  const result = finalizeDocumentAnswer({ question: "When is the review?", docs: [doc], searchComplete: true,
    gaps: [{ type: "history_unproven", reason_code: "unread_inputs", detail, missing: detail }] });
  assert.equal(result.usedDocs.length, 1);
  assert.ok(result.confidence.missing.includes(detail));
  assert.match(result.answer, /Missing or counted twice: [^\n]{1,125}\nEstimates:/);
  assert.doesNotMatch(result.answer, /too large|remaining readable text/);
});

test("several partial citations share one caveat even without a source-wide file count", () => {
  const docs = [1, 2, 3].map(n => ({ n, source: "gmail", title: "Update " + n, snippet: "The review is on Friday.",
    ts: yesterday, text_reliable: true, date_reliable: true, read_complete: false }));
  const result = finalizeDocumentAnswer({ question: "When is the review?", docs, gaps: [], searchComplete: true });
  assert.equal(result.usedDocs.length, 3);
  assert.ok(result.confidence.missing.some(item => item.includes("remaining readable text")));
  assert.match(result.answer, /Missing or counted twice: [^\n]{1,125}\nEstimates:/);
  assert.doesNotMatch(result.answer, /remaining readable text/);
});

test("acceptance binds the short line to the measured gaps and checks the quoted amount", async () => {
  const { answerResponseContractDiagnostic } = await import("../acceptance.mjs");
  const body = reading();
  const results = body.usedDocs.map(doc => ({ ...doc, chunk_uid: "drive:term:" + doc.n }));
  const gaps = body.confidence.deductions.slice(0, 3).map(({ reason, missing }, index) => ({
    type: index === 2 ? "keyword_only_indexing" : "history_unproven",
    ...(index === 2 ? {} : { reason_code: "unread_inputs" }), detail: reason, missing,
  }));
  const payload = { mode: "think", ...body, results, gaps,
    citations: results.map(({ n, source, title }) => ({ n, source, title })) };
  assert.equal(body.answer_contract.rung, 3);
  assert.equal(answerResponseContractDiagnostic(payload), null);
  assert.ok(body.answer.split("Missing or counted twice: ")[1].split("\n")[0].length < 130);
  for (const answer of [body.answer.replace("125.50", "125.51"),
    body.answer.replace(/Missing or counted twice: [^\n]*/, "Missing or counted twice: Everything is complete.")]) {
    assert.notEqual(answer, body.answer);
    assert.ok(answerResponseContractDiagnostic({ ...payload, answer }));
  }
});

test("an up-to-date mail check names unread attachments once without asking for a repair", () => {
  const gmail = { ...fresh, name: "gmail", kind: "gmail", documents: 500, failed_documents: 0,
    unread_inputs: { version: 1, count: 3, reasons: { attachment: 3 }, retrying: 0, review: 3 },
    coverage: { live_updates: { state: "current" }, history: { state: "needs_attention" } } };
  const lines = ownerSourceRows([gmail], { now, daily: { runnable: true, sourceNames: ["gmail"] } });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Gmail is up to date.*3 emails have unread attachments/);
  assert.doesNotMatch(lines[0], /installer|complete|messages left/i);
  const missing = ownerSourceStatus({ ...gmail, state: "broken", issue_code: "AUTH_REQUIRED" }, options);
  assert.match(missing.sentence, /Reconnect/);
});

test("ten unread replacements remain visible in the top line alongside current sources", async () => {
  const statuses = [inventoryOwnerSourceStatus({ ...row, last_failure: files }, options), ownerSourceStatus({ ...fresh, kind: "calendar" }, options)];
  const status = await ownerSystemStatus({}, { health: async () => ({ status: "ok" }), diagnose: async () => null,
    freshness: async () => ({ sources: statuses.map((owner_status, i) => ({ kind: i ? "calendar" : "drive", owner_status })) }),
    vectorReadiness: async () => null }, { now });
  assert.equal(status.sources.length, 2);
  assert.match(status.source_status_summary, /2 sources.*current.*10 files/);
});

test("an unclassified daily attempt leaves action for a proven access or progress stop", async () => {
  const { dailyOwnerAttention } = await import("../operations/daily-refresh-observation.mjs");
  const messages = dailyOwnerAttention([{ source: "drive", issue_code: "UNKNOWN" }, { source: "gmail", issue_code: "AUTH_REQUIRED" }]);
  assert.equal(messages.length, 2);
  assert.match(messages[0], /drive.*newer records may be missing/i);
  assert.doesNotMatch(messages[0], /try|installer/i);
  assert.match(messages[1], /reconnect/);
});

test("a partial Drive run names the files without asking the owner to retry them", () => {
  const [line] = ownerSourceRows([{ kind: "drive", state: "review", source_status: "error", drive_partial_failed_count: 2 }], { now });
  assert.match(line, /saved some files.*2 files/);
  assert.doesNotMatch(line, /Needs you|installer|up to date/i);
});

test("a stopped Gmail checkpoint stays actionable even with queued work and a recent success", () => {
  const revision = "sha256:" + "1".repeat(64);
  let progress;
  for (let i = 0; i < 3; i++) progress = sourceProgress(progress, { phase: "history", checkpoint_revision: revision, queued_work: 402 }, now);
  assert.equal(progress.reason_code, "stalled");
  const status = ownerSourceStatus({ ...fresh, kind: "gmail", progress, status: "deferred",
    reason_code: "gmail_continuation_budget", gmail_run_id: "synthetic" }, options);
  assert.equal(status.tier, "needs_you");
  assert.match(status.sentence, /check the saved Gmail checkpoint/);
  assert.doesNotMatch(status.sentence, /next scheduled|up to date|catching up/);
});

test("owner inventory gives the grade once and reserves raw check times for diagnostics", async t => {
  const { cmdSources } = await import("../brain.mjs");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "source-grade-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, "fixture.json");
  writeFileSync(manifest, JSON.stringify({ brain: { domain: "fixture.invalid" } }));
  const reason_counts = Object.fromEntries(["no_stored_chunks", "blank_only_chunks", "ocr_partial_review",
    "provenance_receipt_unassessed", "extraction_method_missing", "text_reliability_missing",
    "source_record_id_missing", "derivation_lineage_missing", "lineage_contract_unrecognized"].map(key => [key, 0]));
  const source = { source_id: "drive", name: "drive", kind: "drive", registered: true, zone: null,
    connector: { kind: "drive", provider: "google", provider_identity_status: "supported" },
    configuration: { status: "partial", missing_subfields: ["scope_receipt"] },
    storage: { physical_documents: 7331, logical_documents: 7331, chunks: 7331, readable_documents: 7331, unreadable_documents: 0 },
    readability: { status: "complete" }, provenance: { status: "complete", missing_subfields: [] },
    recovery_plan: { status: "no_candidates", candidate_documents: 0 }, last_failure: null,
    receipt: { status: "ready", last_successful_run_at: recent }, freshness: { state: "ok" } };
  const page = { contract_version: 3, kind: "source_inventory", complete: true, total: 1, returned: 1, truncated: false,
    cursor: null, as_of: stamp, snapshot: { id: "sha256:" + "b".repeat(64), as_of: stamp, stable: true, total: 1 },
    sources: [source], recovery_plan_summary: { status: "no_candidates", read_only: true, candidate_documents: 0,
      candidate_source_groups: 0, candidate_pages_at_max_size: 0, maximum_page_size: 250, priority: "none",
      blocking_signals: [], reason_counts, source_groups: [] }, limitations: { entity_year_coverage: "not_available" } };
  const lines = [];
  t.mock.method(console, "log", line => lines.push(String(line)));
  let calls = 0;
  const result = await cmdSources(manifest, { flags: {}, resolveAdminKey: () => crypto.randomUUID(),
    fetchImpl: async () => { calls++; return Response.json(page); } });
  assert.equal(calls, 1);
  assert.equal(result.sources[0].receipt.last_successful_run_at, recent);
  assert.equal(lines.filter(line => line.includes("Google Drive is up to date (7,331 files).")).length, 1);
  assert.doesNotMatch(lines.join(" "), /last ingest|T16:55|complete history/i);
});

test("a partial answer keeps the named record and a specific amount when a separate payment check matters", () => {
  const docs = [1, 2].map(n => ({ n, source: "drive", title: "Receipt " + n, snippet: "The fee is 128 dollars.",
    ts: yesterday, date_reliable: true, text_reliable: true, read_complete: false }));
  const detail = "2 files could not be fully read: 2 too large.";
  const missing = "Check whether 48 dollars was counted twice.";
  const gaps = [{ type: "history_unproven", reason_code: "unread_inputs", detail, missing: detail },
    { type: "duplicate", detail: "A duplicate is possible.", missing }];
  const result = finalizeDocumentAnswer({ question: "What was the fee?", docs, gaps, searchComplete: true });
  assert.equal(result.usedDocs.length, 2);
  assert.ok(result.confidence.missing.includes(missing));
  assert.match(result.answer, /128 dollars.*\[1\].*\[2\]/s);
  assert.match(result.answer, /48 dollars was counted twice/);
});

test("a reading summary cannot hide a separate date or duplicate evidence gap", () => {
  const doc = { n: 1, source: "drive", title: "Review", snippet: "The review is on Friday.",
    ts: yesterday, date_reliable: true, text_reliable: true, read_complete: true };
  const unread = "3 files could not be fully read.";
  for (const [type, missing] of [["date_uncertain", "The effective date remains unverified."],
    ["derived_evidence", "Some matches repeat information from other records."]]) {
    const answer = finalizeDocumentAnswer({ question: "When is the review?", docs: [doc], asOf: stamp,
      searchComplete: true, gaps: [{ type: "history_unproven", reason_code: "unread_inputs",
        detail: unread, missing: unread }, { type, detail: missing, missing }] });
    assert.equal(answer.usedDocs.length, 1);
    assert.ok(answer.confidence.missing.includes(missing));
    assert.ok(answer.answer.includes(missing));
  }
});

test("the prior inventory of excluded media never inflates the checked Drive replacement count", () => {
  const source = { ...drive, state: "review", failed_documents: 10, checked_at: recent,
    docs_withheld: 7323, withheld_reasons: { drive_file_too_large: 6, drive_file_no_text: 7317 },
    last_failure: { ...files, reason_counts: { oversize: 6, parse: 4, removal_kept: 4 } } };
  const result = ownerSourceStatus(source, options);
  assert.equal(result.tier, "ok");
  assert.equal(result.sentence, "Google Drive is up to date. 10 files could not be read (6 too large, 4 unreadable); older copies are kept.");
  const fewer = ownerSourceStatus({ ...source, last_failure: { ...source.last_failure, retained_old_count: 3 } }, options);
  assert.equal(fewer.sentence, "Google Drive is up to date. 10 files could not be read (6 too large, 4 unreadable); 3 older copies are kept.");
});
