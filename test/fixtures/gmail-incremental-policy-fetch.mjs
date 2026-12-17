import { installRemovalPlanAdapter } from "./removal-plan-adapter.mjs";
/** Offline Gmail incremental-policy and Worker fixture. Invented data only. */

import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { chunkText } from "../../worker/src/lib/store.js";
import { syncBuiltinESMExports } from "node:module";

const evidencePath = String(process.env.BRAIN_GMAIL_POLICY_EVIDENCE || "");
const userRoot = String(process.env.BRAIN_GMAIL_POLICY_USER_ROOT || "");
const mode = String(process.env.BRAIN_GMAIL_POLICY_MODE || "");
const MODES = [
  "mixed",
  "refusal-only",
  "refusal-only-sweep",
  "refusal-with-failure",
  "unclassified",
  "credential-refusal",
  "worker-refusal",
  "keep-reliability",
  "recoverable-worker-failure",
  "sweep-query-evidence",
  "policy-change-sweep",
  "since-safe-sweep",
  "since-removal-review",
  "since-incremental",
  "sweep-marker-missing",
  "scanner-v5",
  "scanner-v5-omitted",
  "scanner-v5-retained-untracked",
  "scanner-v5-progress-missing",
  "scanner-v5-mass-refusal",
  "scanner-v5-dilution-guard",
  "deleted",
  "relabeled",
  "pending-restored",
  "pending-retained",
  "pending-absent-unreadable",
  "pending-readback-failure",
  "readback-stale",
  "resume-progress",
  "resume-precondition-failure",
  "incremental-precondition-failure",
];
if (!evidencePath || !userRoot || !MODES.includes(mode)) {
  throw new Error("the Gmail policy fixture is not configured");
}

const lateEligibleIds = Array.from({ length: 51 }, (_, i) => `eligible-${String(i + 1).padStart(2, "0")}`);
const massRefusalIds = Array.from({ length: 101 }, (_, i) => `mass-sensitive-${String(i + 1).padStart(3, "0")}`);
const dilutionNewIds = Array.from({ length: 901 }, (_, i) => `new-safe-${String(i + 1).padStart(3, "0")}`);
const dilutionOldIds = Array.from({ length: 100 }, (_, i) => `old-absent-${String(i + 1).padStart(3, "0")}`);
const SYNTHETIC_OPENAI_KEY = `sk-proj-${"A7".repeat(16)}`;
const SYNTHETIC_ADMIN_KEY = "01234567".repeat(8);

os.homedir = () => userRoot;
syncBuiltinESMExports();

const blank = () => ({
  ingested_ids: [],
  part_proofs: {},
  part_proof_reads: 0,
  batch_attempts: {},
  forget_targets: [],
  receipts: { indexing: 0, ready: 0, error: 0 },
  final_receipt: null,
});
const readEvidence = () => {
  try { return { ...blank(), ...JSON.parse(readFileSync(evidencePath, "utf8")) }; }
  catch (error) { if (error?.code === "ENOENT") return blank(); throw error; }
};
const saveEvidence = (value) => writeFileSync(evidencePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});
const bodyOf = (options) => JSON.parse(String(options.body || "{}"));
const rawMail = (subject, body) => Buffer.from(
  `From: sender@example.invalid\r\nTo: owner@example.invalid\r\nSubject: ${subject}\r\n` +
  "Date: Sat, 29 Aug 2026 12:00:00 -0700\r\n\r\n" + body,
).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
const requireDefaultFilteredQuery = (url, since = null) => {
  const query = String(url.searchParams.get("q") || "");
  for (const exclusion of ["-category:promotions", "-category:social", "-category:forums", "-in:spam", "-in:trash"]) {
    if (!query.includes(exclusion)) throw new Error(`default Gmail query omitted ${exclusion}`);
  }
  const expectedSuffix = since ? ` after:${since.replaceAll("-", "/")}` : "";
  if (query !== "-in:chats -in:drafts -in:spam -in:trash " +
      "-category:promotions -category:social -category:forums" + expectedSuffix) {
    throw new Error("Gmail full-list query did not match the declared date floor");
  }
};

function currentStoredFamilies() {
    const storedByMode = {
      "scanner-v5": ["gmail:migration-safe", "gmail:migration-sensitive"],
      "scanner-v5-omitted": ["gmail:migration-omitted", "gmail:migration-safe"],
      "scanner-v5-retained-untracked": ["gmail:migration-safe", "gmail:migration-unreadable"],
      "scanner-v5-progress-missing": [],
      "scanner-v5-mass-refusal": massRefusalIds.map((id) => `gmail:${id}`),
      "scanner-v5-dilution-guard": dilutionOldIds.map((id) => `gmail:${id}`),
      "credential-refusal": ["gmail:credential-refused"],
      deleted: ["gmail:gone"],
      relabeled: ["gmail:relabelled"],
      "pending-restored": ["gmail:pending-restored"],
      "pending-retained": ["gmail:pending-retained"],
      "pending-absent-unreadable": [],
      "pending-readback-failure": [
        "gmail:pending-readback",
        ...Array.from({ length: 9 }, (_, index) => `gmail:readback-decoy-${index + 1}`),
      ],
      "readback-stale": ["gmail:gone"],
      "keep-reliability": ["gmail:reliability-retained"],
      unclassified: ["gmail:pending-removal", "gmail:unclassified"],
      "since-safe-sweep": ["gmail:since-oldest"],
      "since-removal-review": ["gmail:since-older", "gmail:since-retained"],
      "since-incremental": ["gmail:since-incremental-older"],
    };
    const evidence = readEvidence();
    const pendingReadbackAttempts = evidence.forget_targets.filter(
      (uid) => uid === "gmail:pending-readback"
    ).length;
    if (mode === "pending-readback-failure" && pendingReadbackAttempts === 1 &&
        evidence.receipts.indexing === 1) {
      const error = new TypeError("fixture source-family readback connection reset");
      error.code = "ECONNRESET";
      throw error;
    }
    const stored = new Set([
      ...(storedByMode[mode] || []),
      ...evidence.ingested_ids
        .filter(() => mode !== "worker-refusal")
        .map((id) => `gmail:${id}`),
    ]);
    if (mode === "pending-readback-failure") {
      // The first success-shaped forget is deliberately ineffective. The retry
      // succeeds, proving the pending marker survived the failed readback.
      if (pendingReadbackAttempts >= 2) stored.delete("gmail:pending-readback");
    } else if (mode !== "readback-stale") {
      for (const uid of evidence.forget_targets) stored.delete(uid);
    }
    return [...stored].sort();
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);

  if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
    return json({ access_token: "fixture-access", expires_in: 3600 });
  }
  if (url.hostname === "gmail.googleapis.com" && url.pathname === "/gmail/v1/users/me/profile") {
    if (mode === "sweep-marker-missing") return json({ error: { message: "profile marker unavailable" } }, 404);
    return json({ historyId: "history-current" });
  }
  if (url.hostname === "gmail.googleapis.com" && url.pathname === "/gmail/v1/users/me/history") {
    if (mode === "keep-reliability" && url.searchParams.get("startHistoryId") === "history-current") {
      return json({ historyId: "history-current", history: [] });
    }
    if (mode === "recoverable-worker-failure" &&
        url.searchParams.get("startHistoryId") === "history-current") {
      return json({ historyId: "history-current", history: [] });
    }
    if (["pending-retained", "pending-absent-unreadable"].includes(mode) &&
        url.searchParams.get("startHistoryId") === "history-current") {
      return json({ historyId: "history-current" });
    }
    if (["deleted", "readback-stale"].includes(mode)) {
      return json({
        historyId: "history-current",
        history: [{ id: "history-current", messagesDeleted: [{ message: { id: "gone" } }] }],
      });
    }
    if (mode === "pending-readback-failure") {
      return json({ historyId: "history-current", history: [] });
    }
    if (mode === "relabeled") {
      return json({
        historyId: "history-current",
        history: [{ id: "history-current", labelsAdded: [{ message: { id: "relabelled" } }] }],
      });
    }
    const idsByMode = {
      mixed: ["promotion", "inbox"],
      "refusal-only": ["refusal-only-001", "refusal-only-002"],
      "refusal-only-sweep": ["refusal-sweep-001", "refusal-sweep-002"],
      "refusal-with-failure": ["refusal-failure-secret", "refusal-failure-worker"],
      unclassified: [...lateEligibleIds, "unclassified"],
      "credential-refusal": ["credential-refused", "credential-clean"],
      "worker-refusal": ["worker-refused"],
      "keep-reliability": ["reliability-retained", "inbox"],
      "recoverable-worker-failure": ["retry-failed", "retry-clean"],
      "scanner-v5": ["migration-safe", "migration-sensitive"],
      "pending-restored": ["pending-restored"],
      "pending-retained": ["pending-retained"],
      "pending-absent-unreadable": ["pending-absent-unreadable"],
      "incremental-precondition-failure": ["checkpoint-provider-failure"],
      "since-incremental": ["since-incremental-older", "since-incremental-current"],
    };
    const ids = idsByMode[mode];
    if (!ids && url.searchParams.get("startHistoryId") === "history-current") return json({ historyId: "history-current", history: [] });
    if (!ids) throw new Error("the full-sweep fixture must use Gmail messages.list");
    return json({
      historyId: "history-current",
      history: [{
        id: "history-current",
        messagesAdded: ids.map((id) => ({ message: { id } })),
        ...(mode === "unclassified"
          ? { messagesDeleted: [{ message: { id: "pending-removal" } }] }
          : {}),
      }],
    });
  }
  if (url.hostname === "gmail.googleapis.com" && url.pathname === "/gmail/v1/users/me/messages") {
    const attachmentQuery=String(url.searchParams.get('q')||'').match(/^(.*?) has:attachment after:(\d+) before:(\d+)$/);
    if(attachmentQuery) {
      const [,query,after,before]=attachmentQuery;
      const base=new URL(url);base.searchParams.set('q',query);
      const since=mode==='since-safe-sweep'?'2022-03-01':mode==='since-removal-review'?'2022-04-01':mode==='since-incremental'?'2022-03-01':null;
      requireDefaultFilteredQuery(base,since);
      const lower=Number(after),upper=Number(before);
      if(!Number.isSafeInteger(lower)||!Number.isSafeInteger(upper)||upper<=lower||upper-lower>90*86400+2||
        since&&lower<Math.floor(Date.parse(since+'T00:00:00Z')/1000)-1)throw new Error('invalid bounded attachment query');
      const evidence=readEvidence();evidence.attachment_backfill_queries=(evidence.attachment_backfill_queries||0)+1;saveEvidence(evidence);
      return json({messages:[],resultSizeEstimate:0});
    }
    if (mode === "resume-precondition-failure") {
      return json({
        messages: [
          ...Array.from({ length: 51 }, (_, i) => ({ id: `checkpoint-new-${i + 1}` })),
          { id: "checkpoint-provider-failure" },
        ],
      });
    }
    if (mode === "resume-progress") {
      return json({
        messages: [
          ...Array.from({ length: 100 }, (_, i) => ({ id: `resume-accepted-${i}` })),
          ...Array.from({ length: 100 }, (_, i) => ({ id: `resume-skipped-${i}` })),
        ],
      });
    }
    if (["sweep-query-evidence", "policy-change-sweep", "sweep-marker-missing"].includes(mode)) {
      requireDefaultFilteredQuery(url);
      return json({ messages: [{ id: "sweep-inbox" }] });
    }
    if (mode === "refusal-only-sweep") {
      requireDefaultFilteredQuery(url);
      return json({ messages: [{ id: "refusal-sweep-001" }, { id: "refusal-sweep-002" }] });
    }
    if (mode === "recoverable-worker-failure") {
      requireDefaultFilteredQuery(url);
      return json({ messages: [{ id: "retry-failed" }, { id: "retry-clean" }] });
    }
    if (mode === "since-safe-sweep") {
      requireDefaultFilteredQuery(url, "2022-03-01");
      return json({ messages: [{ id: "since-oldest" }] });
    }
    if (mode === "since-removal-review") {
      requireDefaultFilteredQuery(url, "2022-04-01");
      return json({ messages: [{ id: "since-retained" }] });
    }
    if (["scanner-v5", "scanner-v5-retained-untracked", "scanner-v5-progress-missing"].includes(mode)) {
      requireDefaultFilteredQuery(url);
      return json({ messages: mode === "scanner-v5"
        ? [{ id: "migration-safe" }, { id: "migration-sensitive" }]
        : mode === "scanner-v5-retained-untracked"
          ? [{ id: "migration-safe" }, { id: "migration-unreadable" }]
          : [{ id: "migration-safe" }] });
    }
    if (mode === "scanner-v5-omitted") {
      requireDefaultFilteredQuery(url);
      return json({ messages: [{ id: "migration-safe" }] });
    }
    if (mode === "scanner-v5-mass-refusal") {
      requireDefaultFilteredQuery(url);
      return json({ messages: massRefusalIds.map((id) => ({ id })) });
    }
    if (mode === "scanner-v5-dilution-guard") {
      requireDefaultFilteredQuery(url);
      const tail = url.searchParams.has("pageToken");
      return json({ messages: dilutionNewIds.slice(tail ? 500 : 0, tail ? 1000 : 500).map(id => ({ id })),
        ...(!tail ? { nextPageToken: "fixture-dilution-tail" } : {}) });
    }
    throw new Error("the incremental fixture must use Gmail history");
  }
  if (url.hostname === "gmail.googleapis.com" && url.pathname.startsWith("/gmail/v1/users/me/messages/")) {
    const id = url.pathname.split("/").at(-1);
    if (id.startsWith("checkpoint-new-")) {
      return json({
        id, historyId: `checkpoint-v1-${id}`, internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Checkpointed mail", `This invented ordinary message ${id} proves that an accepted batch remains resumable after a later failure.`),
      });
    }
    if (id === "checkpoint-provider-failure") {
      if (mode === "incremental-precondition-failure" && url.searchParams.get("format") === "minimal") {
        return json({ id, labelIds: ["INBOX"] });
      }
      return json({
        error: {
          errors: [{ reason: "failedPrecondition" }],
          status: "FAILED_PRECONDITION",
          message: "SYNTHETIC_PRIVATE_PROVIDER_SENTINEL /mail/id?access_token=fixture-secret",
        },
      }, 400);
    }
    if (id.startsWith("eligible-")) {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Eligible incremental mail", `This invented ordinary inbox message ${id} belongs to the late-gap atomicity fixture and is safe to index.`),
      });
    }
    if (id.startsWith("resume-accepted-")) {
      return json({
        id, historyId: "resume-v1", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Previously accepted mail", "This invented message was accepted during an earlier part of the same resumable first pass."),
      });
    }
    if (id.startsWith("resume-skipped-")) {
      return json({
        id, historyId: "resume-v1", internalDate: "1788030000000",
        labelIds: ["CATEGORY_PROMOTIONS"],
        raw: rawMail("Previously skipped promotion", "This invented promotion remains excluded by the Gmail source policy."),
      });
    }
    if (id === "promotion") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000",
        labelIds: ["CATEGORY_PROMOTIONS"],
        raw: rawMail("Invented promotion", "This invented promotion must never enter the customer Brain."),
      });
    }
    if (id === "inbox" || id === "reliability-retained") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Reviewed agreement", "The reviewed agreement confirms the owner, timing, scope, price, and next milestone."),
      });
    }
    if (id === "unclassified") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000",
        raw: rawMail("Unclassified mail", "This message has useful invented content but no trustworthy Gmail label evidence."),
      });
    }
    if (id === "credential-refused") {
      return json({
        id, historyId: "credential-current-v2", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Invented credential", `This synthetic message contains an intentionally fake test value. admin_key: ${SYNTHETIC_OPENAI_KEY}`),
      });
    }
    if (id === "credential-clean") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Clean inbox mail", "This invented clean inbox message confirms the reviewed project owner, agreed scope, timing, price, and next milestone."),
      });
    }
    if (["refusal-only-001", "refusal-only-002", "refusal-sweep-001", "refusal-sweep-002",
      "refusal-failure-secret"].includes(id)) {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Invented credential", `This invented message contains a fake test value. admin_key: ${SYNTHETIC_OPENAI_KEY}`),
      });
    }
    if (id === "refusal-failure-worker") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Recoverable storage failure", "This invented message remains retryable after a recoverable storage failure."),
      });
    }
    if (id === "worker-refused") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Worker-side refusal", "This invented ordinary inbox message passes the local scanner so the fixture Worker can refuse it at the receipt boundary."),
      });
    }
    if (["retry-failed", "retry-clean"].includes(id)) {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Retry fixture mail", `This invented message ${id} proves durable retry convergence after a recoverable storage failure.`),
      });
    }
    if (id === "sweep-inbox" && url.searchParams.get("format") === "minimal") return json({ id, labelIds: ["INBOX"], internalDate: "1788030000000" });
    if (id === "sweep-inbox") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000",
        raw: rawMail("Query-proven inbox mail", "This invented message came from the connector's default filtered Gmail query and its raw response intentionally omits label identifiers."),
      });
    }
    if (id === "since-oldest") {
      return json({
        id, historyId: "since-oldest-v1", internalDate: "1647777600000", labelIds: ["INBOX"],
        raw: rawMail("Oldest retained mail", "This invented message is newer than the configured Gmail date floor."),
      });
    }
    if (id === "since-older") return json({ id, labelIds: ["INBOX"], internalDate: "1646092799000" });
    if (id === "migration-omitted" || dilutionOldIds.includes(id)) return json({ error: { message: "synthetic provider deletion" } }, 404);
    if (id === "since-retained") {
      return json({
        id, historyId: "since-retained-v1", internalDate: "1650456000000", labelIds: ["INBOX"],
        raw: rawMail("Retained mail", "This invented message remains inside the later Gmail date floor."),
      });
    }
    if (id === "since-incremental-older") {
      return json({
        id, historyId: "since-incremental-older-v1", internalDate: "1646092799000", labelIds: ["INBOX"],
        raw: rawMail("Pre-floor mail", "This invented message predates the configured Gmail date floor."),
      });
    }
    if (id === "since-incremental-current") {
      return json({
        id, historyId: "since-incremental-current-v1", internalDate: "1650456000000", labelIds: ["INBOX"],
        raw: rawMail("Current mail", "This invented message is newer than the configured Gmail date floor."),
      });
    }
    if (id === "migration-safe") {
      return json({
        id, historyId: "migration-safe-v1", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Previously accepted safe mail", "This invented safe message was accepted under scanner version four and must be posted again during the scanner version five migration."),
      });
    }
    if (id === "migration-sensitive") {
      return json({
        id, historyId: "migration-sensitive-v1", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Newly detected synthetic secret", `This invented migration message contains only synthetic fixture data. admin_key: ${SYNTHETIC_ADMIN_KEY}`),
      });
    }
    if (id === "migration-unreadable") {
      return json({
        id, historyId: "migration-unreadable-v1", internalDate: "1788030000000", labelIds: ["INBOX"],
      });
    }
    if (id === "relabelled") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["CATEGORY_PROMOTIONS"],
        raw: rawMail("Moved promotion", "This invented prior message is now excluded by the Gmail policy."),
      });
    }
    if (id === "pending-restored") {
      return json({
        id, historyId: "history-current", internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Restored message", "This invented message is active and eligible again, so its pending removal must be cancelled."),
      });
    }
    if (id === "pending-retained") {
      return json({
        id, historyId: "pending-retained-v1", internalDate: "1788030000000", labelIds: ["INBOX"],
      });
    }
    if (id === "pending-absent-unreadable") {
      return json({
        id, historyId: "pending-absent-unreadable-v1", internalDate: "1788030000000", labelIds: ["INBOX"],
      });
    }
    if (massRefusalIds.includes(id)) {
      return json({
        id, historyId: `mass-v1-${id}`, internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("Synthetic scanner refusal", `This fixture contains an invented test value. admin_key: ${SYNTHETIC_ADMIN_KEY}`),
      });
    }
    if (dilutionNewIds.includes(id)) {
      return json({
        id, historyId: `new-v1-${id}`, internalDate: "1788030000000", labelIds: ["INBOX"],
        raw: rawMail("New account mail", `This invented clean message ${id} must not dilute cleanup review for the prior corpus.`),
      });
    }
  }

  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/ingest-part-proof") {
    const request = bodyOf(options);
    if (options.method !== "POST" || request.source !== "gmail" || !Array.isArray(request.source_ids) ||
        !request.source_ids.length || request.source_ids.length > 50 ||
        new Set(request.source_ids).size !== request.source_ids.length) throw new Error("invalid part-proof read");
    const evidence = readEvidence();
    evidence.part_proof_reads++;
    if (mode === "keep-reliability") evidence.part_proofs["reliability-retained"] = {
      source_id: "reliability-retained", content_hash: "a".repeat(64), chunk_count: 1,
    };
    saveEvidence(evidence);
    return json({ source: request.source,
      database: { instance: "1".repeat(32), nonce: "2".repeat(32), generation: 1 },
      geometry: { size: 1200, overlap: 150 },
      parts: request.source_ids.flatMap(id => Object.hasOwn(evidence.part_proofs, id) ? [evidence.part_proofs[id]] : []),
    });
  }
  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/ingest/batch") {
    const request = bodyOf(options);
    const evidence = readEvidence();
    evidence.ingested_ids.push(...request.docs.map((doc) => doc.source_id));
    for (const doc of request.docs) {
      evidence.batch_attempts[doc.source_id] = Number(evidence.batch_attempts[doc.source_id] || 0) + 1;
    }
    const results = request.docs.map((doc) => mode === "keep-reliability" && doc.source_id === "reliability-retained"
        ? { source_id: doc.source_id, status: "failed", code: "ingest_write_failed", retryable: true,
          error: "a reingest cannot downgrade recorded text reliability" }
        : mode === "worker-refusal"
        ? { source_id: doc.source_id, status: "refused", labels: ["synthetic_test_label"] }
        : mode === "refusal-with-failure" && doc.source_id === "refusal-failure-worker"
          ? { source_id: doc.source_id, status: "failed" }
        : mode === "recoverable-worker-failure" && doc.source_id === "retry-failed" &&
            evidence.batch_attempts[doc.source_id] === 1
          ? { source_id: doc.source_id, status: "failed" }
        : { source_id: doc.source_id, status: "created" });
    // Current-D1 proof comes only from accepted content; failed/refused parts
    // cannot manufacture progress or advance the connector's saved cursor.
    for (const doc of request.docs) {
      const result = results.find(result => result.source_id === doc.source_id);
      if (!["created", "updated", "unchanged"].includes(result.status)) continue;
      const geometry = { size: 1200, overlap: 150 };
      evidence.part_proofs[doc.source_id] = { source_id: doc.source_id,
        content_hash: createHash("sha256").update(`chunk-v1:${geometry.size}:${geometry.overlap}\0${doc.content}`).digest("hex"),
        chunk_count: chunkText(doc.content, geometry).length };
    }
    saveEvidence(evidence);
    return json({ results });
  }
  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/forget") {
    const request = bodyOf(options);
    const evidence = readEvidence();
    const families = Array.isArray(request.families) ? request.families : [];
    const removals = families.length > 0 && families.every((family) =>
      Array.isArray(family?.keep_doc_uids) && family.keep_doc_uids.length === 0
    );
    const reconciliations = families.length > 0 && families.every((family) =>
      Array.isArray(family?.keep_doc_uids) && family.keep_doc_uids.length > 0
    );
    if (!removals && !reconciliations) throw new Error("fixture received a mixed or invalid forget request");
    if (reconciliations) {
      return json({ dry_run: false, documents: 0, chunks: 0, vectors: 0, targets: [] });
    }
    const targets = families.map((item) => item.base_doc_uid);
    evidence.forget_targets.push(...targets);
    for (const id of Object.keys(evidence.part_proofs)) {
      if (targets.some(uid => `gmail:${id}` === uid || `gmail:${id}`.startsWith(`${uid}#part`))) {
        delete evidence.part_proofs[id];
      }
    }
    saveEvidence(evidence);
    return json({
      dry_run: false, documents: targets.length, chunks: targets.length, vectors: targets.length,
      targets,
    });
  }
  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/source-receipt") {
    const receipt = bodyOf(options);
    const evidence = readEvidence();
    if (Object.hasOwn(evidence.receipts, receipt.status)) evidence.receipts[receipt.status]++;
    if (receipt.status !== "indexing") evidence.final_receipt = receipt;
    saveEvidence(evidence);
    return json({ source: receipt.source, status: receipt.status, run_id: receipt.run_id });
  }
  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/source-families") {
    const request = bodyOf(options);
    const ordered = currentStoredFamilies().filter(uid => !request.uids || request.uids.includes(uid));
    const limit = Math.max(1, Math.min(1000, Number(request.limit) || 1000));
    const start = request.cursor
      ? ordered.findIndex((uid) => uid > request.cursor)
      : 0;
    const page = start < 0 ? [] : ordered.slice(start, start + limit);
    const nextCursor = start >= 0 && start + page.length < ordered.length
      ? page.at(-1)
      : null;
    return json({ source: "gmail", families: page, next_cursor: nextCursor, ...(request.require_index ? { indexed: true } : {}) });
  }
  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/documents") {
    return json({ vector_backlog: { pending: 0, upserts: 0, deletes: 0, submitted: 0 } });
  }

  throw new Error(`unexpected fixture request: ${options.method || "GET"} ${url.origin}${url.pathname}`);
};

installRemovalPlanAdapter({
  inventory: currentStoredFamilies,
  revision: () => readEvidence().ingested_ids.length + readEvidence().forget_targets.length,
});
