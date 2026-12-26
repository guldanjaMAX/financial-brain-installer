import { ownerEvidenceNote } from '../src/lib/owner-evidence.js';
import { documentResponseConfidence, ownerConfidenceLine } from '../src/lib/confidence.js';
import { assertOwnerEvidence } from '../../test/helpers/owner-evidence-contract.mjs';
import { assertDocumentAnswer } from './helpers/document-answer-contract.mjs';
/**
 * A scanned copy that OCR read cleanly can be the proof behind an answer, and
 * every answer that uses one says so without leaving that to a model.
 *
 * Before this change an OCR'd document could be found and cited but could
 * never be the evidence an answer stood on: the authority check accepted only
 * a native text layer, so a question only a scan could answer ended in "The
 * search found candidate records, but they did not support an answer."
 *
 * "Complete" in ingest measures page COVERAGE, not accuracy: a page keeps its
 * "read" status with `[[UNREADABLE]]` marks inside it as long as a dozen
 * legible characters remain. So a scan counts only when BOTH hold:
 *
 *   1. the OCR receipt ingest stored with the document (`metadata.ocr`) shows a
 *      complete read with zero unreadable pages, and
 *   2. the chunk being relied on carries no unreadable mark.
 *
 * The rule is decided in the Worker at query time from what D1 already
 * stores, so a document OCR'd by any earlier version is judged by its own
 * receipt without re-ingest:
 *
 *   native + text_reliable       source-bound reading without a scan flag
 *   ocr passing both conditions  counts, is flagged `scanned: true`, and is labelled
 *   any other ocr read           provisional reading without scan authority
 *   ocr_partial, unknown         provisional reading without scan authority
 *
 * A scan of a requested tax filing that ends in no answer, including a clean
 * one the model found nothing in, still gets main's "found, but its text
 * could not be read reliably" disclosure rather than a plain refusal.
 *
 * The native, partial and unknown responses and both model prompts are pinned
 * by SHA-256. The source-span, amount, authority and no-refusal assertions
 * still run before those pins. They were last taken again on 2026-12-24, after
 * comparing every reply with the one of 0.4.36 sentence by sentence:
 *   - a page can be read again from the store, so its read receipt is complete;
 *   - a scan with an unreadable mark now says which page is partly missing;
 *   - the reply names the subject it was read for and says that other records
 *     for it, or a newer version of the cited one, may be missing;
 *   - "only one source" and an unfinished Drive history are said in plain
 *     words, no longer as a command to type;
 *   - both prompts ask for the source's exact words, dates and figures and for
 *     one supporting sentence per claim;
 *   - reasons already named as missing are not repeated under the answer.
 * No scan flag, notice or label was lost in any of them.
 * Legacy test names mentioning refusal refer to a rejected draft, while the
 * owner still receives the reading required by assertDocumentAnswer().
 * Every name here is synthetic.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import worker from "../src/index.js";
import { authorityFor, ownerConfirmedRecord } from "../src/lib/evidence-authority.js";
// Namespace import: the receipt helpers are new, and a control run of this
// file against a build without them must still load and fail test by test.
import * as evidenceAuthority from "../src/lib/evidence-authority.js";
import { handleMcp } from "../src/lib/mcp-endpoint.js";
import { storeFor } from "../src/lib/store.js";
import { withFirstPartySourceProvenance } from "../src/lib/provenance-receipt.js";
import * as appRender from "../../frontend/src/lib/answer-render.js";
import {
  BLANK_SENTINEL, OCR_BANNER, UNREADABLE_SENTINEL, assembleOcr, pageMarker, unreadablePageMarker,
} from "../../ingest/ocr.mjs";
import { cmdAsk, splitStatements } from "../../brain.mjs";
import { renderReportHtml } from "../../report-html.mjs";

// Spelled out rather than imported, so an edit to a product constant cannot
// quietly rewrite what these tests claim to check.
const ANSWER_NOTICE =
  "Part of this answer comes from a scanned document read by OCR. Check the original for exact figures.";
const RESULTS_NOTICE =
  "Some of these results come from a scanned document read by OCR. Check the original for exact figures.";
const SCANNED_REASON = "its text was read by OCR from a scanned copy";
const COVERAGE_REFUSAL = "The search found candidate records, but they did not support an answer.";
const TAX_UNREADABLE_REASON = "the matching tax filing was not read from a reliable native text layer";
const PARTIAL_PROMPT_LABEL = "READ BY OCR FROM A SCAN, may be misread";
const SCANNED_PROMPT_LABEL = "SCANNED COPY READ BY OCR (every page read)";
const FIXED_NOW = Date.parse("2026-09-01T00:00:00.000Z");
const ADMIN_KEY = `fixture-${"k".repeat(40)}`;
const MCP_SERVER = fileURLToPath(new URL("../../components/brain-mcp.mjs", import.meta.url));

// 0.4.28 candidates 5/6 changed record attribution and confidence copy; semantic guards remain below.
const digest = (text) => createHash("sha256").update(String(text), "utf8").digest("hex");

// These tax snapshots retain the original evidence contract. Commits
// 26e615ed and 96bfc7c3 changed only the bank guidance in gaps[0].detail
// (also present in the answer prompt), plus the native answer's source notice.
const TAX_BANK_GUIDANCE = [
  "I want to make sure I get this right. I can show you balances, recent transactions, or what you spent in a set period. Which would help most?",
].join("\n");
const TAX_DOCUMENT_NOTICE = "This answer comes from your documents; I did not match it to your bank data.";
// The complete new copy is asserted before translating it back for the frozen
// evidence digests. Every other response and prompt byte remains covered.
const FROZEN_TAX_BANK_GUIDANCE = 'I can\'t answer that bank question as phrased. I can show balances, posted transactions, and spending for a specific period.\nTry: "What are my account balances?"';
const FROZEN_TAX_DOCUMENT_NOTICE = "I couldn't match this to your bank data, so this answer comes from your documents.";
function frozenTaxCopy(text, serialized = false) {
  const encode = value => serialized ? JSON.stringify(value).slice(1, -1) : value;
  for (const [current, frozen] of [[TAX_BANK_GUIDANCE, FROZEN_TAX_BANK_GUIDANCE], [TAX_DOCUMENT_NOTICE, FROZEN_TAX_DOCUMENT_NOTICE]]) {
    text = text.replaceAll(encode(current), encode(frozen));
  }
  return text;
}

// The line about the source follows the one rule for source states (worker/src/lib/source-state.js). Nothing loads this
// Drive by itself, so its line says that. With the earlier line back in its place, every other byte is still main's.
const SOURCE_LINE = 'Google Drive does not load by itself. Nothing that came in after Mon, Aug 31, 2026, 12:00 AM UTC is here.';
const EARLIER_SOURCE_LINE = 'Google Drive: The last update did not finish. Your saved records are still available.';
function earlierSourceLine(text) {
  assert.equal(text.split(SOURCE_LINE).length, 2, 'the answer says the state of its source, once');
  // This fixture is an unscheduled copy. Check the whole new status
  // before translating only this object for the independent frozen bytes.
  const saved = JSON.stringify({tier:null, label:'Saved copy', sentence:SOURCE_LINE});
  const prior = JSON.stringify({tier:'needs_you', label:'Needs you',
    sentence:EARLIER_SOURCE_LINE + ' Say "Help with my Brain" in Claude.'});
  assert.equal(text.split(saved).length, 2, 'one saved copy without a spurious action');
  return text.replace(saved, prior);
}

function assertTaxResponseDigest(text, expected, message, documentAnswer = false) {
  const body = JSON.parse(text);
  assert.equal(body.gaps[0]?.detail,
    (documentAnswer ? `${TAX_DOCUMENT_NOTICE}\n` : "") + TAX_BANK_GUIDANCE,
    "the complete bank-guidance lines match the reviewed wording");
  assert.equal(digest(frozenTaxCopy(text, true)), expected, message);
  const assertDigest = value => assert.equal(digest(frozenTaxCopy(JSON.stringify(value), true)), expected, message);
  const missingSuggestion = structuredClone(body);
  missingSuggestion.gaps[0].detail = missingSuggestion.gaps[0].detail.replace(' Which would help most?', '');
  assert.notEqual(missingSuggestion.gaps[0].detail, body.gaps[0].detail, 'the next-step mutation was reached');
  assert.throws(() => assertDigest(missingSuggestion), { code: "ERR_ASSERTION" },
    "the same digest assertion rejects a missing next step");
  assert.ok(Object.hasOwn(body, "citations"), "the response/disclosure citation decision was reached");
  const missingCitations = structuredClone(body);
  delete missingCitations.citations;
  assert.throws(() => assertDigest(missingCitations), { code: "ERR_ASSERTION" },
    "the same digest assertion rejects a lost citation field");
}

function assertTaxPromptDigests(prompts, expected) {
  const frozenDigests = values => promptDigests(values.map(prompt => ({ ...prompt, text: frozenTaxCopy(prompt.text) })));
  assert.deepEqual(frozenDigests(prompts), expected,
    "answer prompt includes reviewed bank guidance; verifier prompt remains unchanged");
  const answer = prompts.find(prompt => prompt.pass === "answer");
  assert.ok(answer?.text.includes(TAX_BANK_GUIDANCE), "the answer model received the complete bank guidance");
  const missingSuggestion = prompts.map(prompt => prompt === answer
    ? { ...prompt, text: prompt.text.replace(TAX_BANK_GUIDANCE, TAX_BANK_GUIDANCE.replace(' Which would help most?', '')) }
    : prompt);
  assert.notEqual(missingSuggestion.find(prompt => prompt.pass === 'answer').text, answer.text, 'the prompt next-step mutation was reached');
  assert.throws(() => assert.deepEqual(frozenDigests(missingSuggestion), expected), { code: "ERR_ASSERTION" },
    "the same prompt assertion rejects a missing next step");
}

/* ------------------------------------------------------------ fixtures */

/**
 * The metadata a receipt-writing ingest stores. The D1 read path exposes a
 * row's text source only when this receipt validates against the same row, and
 * treats every other row as `unknown`, native or not. An OCR read also stores
 * its OCR receipt under `ocr`, exactly as ingest/run.mjs and the Drive
 * connector do.
 */
function storedMeta(row, { ocr = null } = {}) {
  const recorded = row.text_source !== "unknown";
  return JSON.stringify({
    evidence_lineage: { version: 1, kind: "source_record", root_ids: [] },
    provenance_receipt: {
      version: 1,
      status: recorded ? "complete" : "partial",
      reason: recorded ? "lineage_and_text_recorded" : "text_provenance_unavailable",
      root_ids: [`${row.source}:${row.source_id}`],
    },
    ...(ocr ? { ocr } : {}),
  });
}

/**
 * The OCR receipt ingest stores as `metadata.ocr` for these pages: the real
 * assembleOcr() provenance, never a hand-written copy of its shape. A page is
 * its model output, or `{ error }` for a page that could not be read.
 */
function ocrReceipt(pages) {
  const verdict = assembleOcr(
    pages.map((page, index) => (typeof page === "string"
      ? { page: index + 1, text: page }
      : { page: index + 1, ...page })),
    { totalPages: pages.length, model: "fixture-ocr-model" },
  );
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  return verdict.provenance;
}

const TEXT_STATES = Object.freeze({
  native: { text_source: "native", text_reliable: 1 },
  ocr: { text_source: "ocr", text_reliable: 0 },
  ocr_partial: { text_source: "ocr_partial", text_reliable: 0 },
  unknown: { text_source: "unknown", text_reliable: 0 },
});

// A scan's stored text opens with the exact banner and page marker ingest
// writes, so the fixtures carry the real OCR layout rather than clean prose.
const storedText = (textSource, body) => textSource === "ocr" || textSource === "ocr_partial"
  ? `${OCR_BANNER}\n\n${pageMarker(1)}\n${body}`
  : body;

const CONTRACT_PAGE = [
  "The service contract between Example Orchard LLC and Harbor Storage remains active and renews each August.",
  "The monthly storage fee is $1,240.",
].join("\n");
// The same page with one region the model marked illegible. It keeps enough
// legible text to stay "read", so ingest records a COMPLETE read with zero
// unreadable pages: only the passage itself shows what could not be read.
const MARKED_CONTRACT_PAGE = [
  "The service contract between Example Orchard LLC and Harbor Storage remains active and renews each August.",
  "The monthly storage fee is $1,240. The late fee is [[UNREADABLE]] per month.",
].join("\n");
// Long enough that a read with a second, unreadable or blank, page still
// clears the characters-per-page floor ingest holds every read to.
const LONG_CONTRACT_PAGE = `${CONTRACT_PAGE}\n${
  "Every unit is inspected each quarter and the report is filed with this contract. ".repeat(2).trim()}`;

/**
 * A stored contract chunk. An `ocr` row carries the complete-read receipt
 * ingest writes for its page unless the test passes another receipt, or null
 * for a scan stored with no OCR receipt at all.
 */
function contractRow(state, { id = state, page = CONTRACT_PAGE, receipt } = {}) {
  const { text_source, text_reliable } = TEXT_STATES[state];
  const row = {
    chunk_uid: `drive:storage-contract-${id}#0`,
    doc_uid: `drive:storage-contract-${id}`,
    source: "drive",
    source_kind: "drive",
    source_id: `storage-contract-${id}`,
    title: "Harbor Storage service contract",
    client: "Harbor Storage",
    category: "contract",
    document_date: Date.parse("2026-08-03T00:00:00.000Z"),
    date_source: "document_date",
    date_reliable: 1,
    text_source,
    text_reliable,
    text: storedText(text_source, page),
  };
  const ocr = receipt !== undefined ? receipt : state === "ocr" ? ocrReceipt([page]) : null;
  return { ...row, authority_meta: storedMeta(row, { ocr }) };
}

const TAX_TITLE = "Example Orchard LLC 2023 tax return Form 1065";
const TAX_PAGE = [
  "Taxpayer: Example Orchard LLC",
  "Form 1065 U.S. Return of Partnership Income, tax year 2023",
  "Ordinary business income (loss): $48,210",
].join("\n");
// The figure asked about is legible; another line on the same page is not.
const MARKED_TAX_PAGE = `${TAX_PAGE}\nGuaranteed payments to partners: $[[UNREADABLE]]`;

function taxReturnRow(state, { id = state, page = TAX_PAGE, receipt } = {}) {
  const { text_source, text_reliable } = TEXT_STATES[state];
  const chunk = `[${TAX_TITLE}]\n\n${storedText(text_source, page)}`;
  const row = {
    chunk_uid: `drive:orchard-1065-${id}#0`,
    doc_uid: `drive:orchard-1065-${id}`,
    source: "drive",
    source_kind: "drive",
    source_id: `orchard-1065-${id}`,
    title: TAX_TITLE,
    client: "Example Orchard LLC",
    category: "tax",
    document_date: Date.parse("2024-03-15T00:00:00.000Z"),
    date_source: "document_date",
    date_reliable: 1,
    text_source,
    text_reliable,
    authority_document_head: chunk,
    text: chunk,
  };
  const ocr = receipt !== undefined ? receipt : state === "ocr" ? ocrReceipt([page]) : null;
  return { ...row, authority_meta: storedMeta(row, { ocr }) };
}

// Three scans the stored column calls a complete read (`text_source` ocr) that
// still cannot be proof, each failing one half of the rule.
const markedContract = () => contractRow("ocr", { id: "ocr-marked", page: MARKED_CONTRACT_PAGE });
// Current ingest stores any read with an unreadable page as ocr_partial, so
// this row, whose column says otherwise, can only come from a receipt and a
// column that disagree. The receipt is still the real one ingest writes.
const unreadablePageContract = () => contractRow("ocr", {
  id: "ocr-unreadable-page",
  page: LONG_CONTRACT_PAGE,
  receipt: ocrReceipt([LONG_CONTRACT_PAGE, { error: "the model returned nothing for this page" }]),
});
// The shape of an owner-uploaded image: OCR text with no OCR receipt at all.
const receiptlessContract = () => contractRow("ocr", { id: "ocr-no-receipt", receipt: null });

// A registered source whose history is not yet proven complete: the ordinary
// state of a young Brain, and the one that turns a refusal into the
// "found candidate records" notice the owner actually reads.
const HISTORY_UNPROVEN = [{
  name: "drive", kind: "drive", zone: null, status: "ready",
  last_ingest_at: "2026-08-31T00:00:00.000Z", last_complete_sweep_at: null,
  expected_refresh_seconds: null, stale_reason: null, document_count: 12,
  indexing_started_at: null, registered: 1,
}];

const Q_STATUS = "Is the Harbor Storage service contract still active?";
const A_STATUS = "The Harbor Storage service contract is still active [1].";
const Q_GENERAL = "What monthly fee does the Harbor Storage service contract set?";
const A_GENERAL = "The Harbor Storage service contract sets a monthly storage fee of $1,240 [1].";
const Q_TAX = "What ordinary business income did Example Orchard LLC's 2023 Form 1065 report?";
const A_TAX = "Example Orchard LLC's 2023 Form 1065 reported ordinary business income of $48,210 [1].";
const Q_SEARCH = "Harbor Storage service contract";

/**
 * The Worker's real fetch handler over a fake D1, Vectorize and Workers AI.
 * Both model passes are deliberately overconfident, so every refusal below is
 * the deterministic evidence rule and never a model's judgement.
 */
function brainEnv({
  rows, coverageRows = [], answer = "", evidence = [1], verdict = null, inventoryFails = false, prompts = [],
} = {}) {
  return {
    STORAGE: "d1",
    ADMIN_KEY: "k",
    DB: {
      exec: async () => {},
      prepare(sql) {
        let bound = [];
        return {
          bind(...values) { bound = values; return this; },
          all: async () => {
            // A search result counts only when its stored text can be read
            // again, so the store has to hold the page as well.
            if (/WITH authorized AS MATERIALIZED/.test(sql)) {
              return { results: rows.filter((row) => row.doc_uid === bound[0]).map((row) => ({
                doc_uid: row.doc_uid, chunk_ix: 0, content_hash: `h-${row.doc_uid}`, total_chunks: 1,
                bytes_through: Buffer.byteLength(row.text) + 2, calendar_status: null, calendar_date_source: null,
                text: row.text,
              })) };
            }
            // The document-level tax inventory probe failing leaves its
            // coverage unverified, as a D1 outage does.
            if (inventoryFails && /unchunked-tax-document-candidates/.test(sql)) {
              throw new Error("fixture inventory outage");
            }
            if (/FROM chunks_fts/.test(sql)) return { results: rows.map((row) => ({ ...row })) };
            if (/SELECT s\.name, s\.kind, s\.zone, s\.status/.test(sql) && /FROM sources s/.test(sql)) {
              return { results: coverageRows.map((row) => ({ ...row })) };
            }
            return { results: [] };
          },
          first: async () => {
            if (/vector_projection_mutation_id AS mutation_id/.test(sql)) {
              return {
                schema_version: 33, mutation_id: null, mutation_submitted_at: null,
                projection_status: "verified", bootstrap_epoch: 0, bootstrap_cursor: null,
                bootstrap_high_water: null, expected_vectors: 0, pending: 0, submitted: 0,
                oldest_queued_at: null,
              };
            }
            if (/SUM\(est_cost_usd_micros\)/.test(sql)) return { m: 0 };
            return null;
          },
          run: async () => ({ meta: { changes: 1 } }),
        };
      },
      batch: async () => [],
    },
    VECTORIZE: {
      query: async () => ({ matches: [] }),
      describe: async () => ({ vectorCount: 0, processedUpToMutation: null }),
    },
    AI: {
      run: async (model, input) => {
        if (String(model).includes("bge-")) return { data: [[0.1, 0.2, 0.3]] };
        const system = String(input?.messages?.[0]?.content || "");
        const user = String(input?.messages?.[1]?.content || "");
        if (/verify a proposed answer/.test(system)) {
          prompts.push({ pass: "verifier", system, text: user });
          return {
            response: verdict || { supported: true, complete: true, evidence, reason: "the cited record states it" },
            usage: {},
          };
        }
        prompts.push({ pass: "answer", system, text: user });
        return { response: answer, usage: {} };
      },
    },
  };
}

/** One private POST to a read route, with the clock pinned so gaps are stable. */
async function route(path, env, q, limit = 5) {
  const realNow = Date.now;
  Date.now = () => FIXED_NOW;
  try {
    const response = await worker.fetch(new Request(`https://brain.invalid${path}`, {
      method: "POST",
      headers: { "X-Admin-Key": "k", "Content-Type": "application/json" },
      body: JSON.stringify({ q, limit }),
    }), env, { waitUntil() {} });
    assert.equal(response.status, 200);
    const body = JSON.parse(await response.text());
    // Query timing carries a random request id and real elapsed durations.
    // Keep this feature regression byte-pinned without treating unrelated
    // content-free diagnostics as part of the evidence response contract.
    delete body.timing;
    return { text: JSON.stringify(body), body };
  } finally {
    Date.now = realNow;
  }
}

const think = (options, q) => route("/api/rag/think", brainEnv(options), q);
const unified = (options, q) => route("/api/rag/unified", brainEnv(options), q);

const scannedGapOf = (body) => (body.gaps || []).find((gap) => gap?.type === "scanned_evidence");

/** Digest of each model pass's complete prompt, system and user message together. */
const promptDigests = (prompts) => Object.fromEntries(
  prompts.map((prompt) => [prompt.pass, digest(`${prompt.system}\u0000${prompt.text}`)]),
);

/** A response with no trace of the new flag, gap or evidence-gate receipt. */
function assertNoScannedTrace(text) {
  assert.equal(text.includes('"scanned"'), false, "no row or citation may carry the scanned flag");
  assert.equal(text.includes("scanned_evidence"), false, "no scanned gap or gate receipt may appear");
  assert.equal(text.includes(SCANNED_REASON), false, "no authority reason may claim a scanned basis");
}

/* ------------------------------------------------------------ the rule */

test("a complete OCR read is reliable evidence, and its authority says it was read off a scan", () => {
  const authority = authorityFor(contractRow("ocr"), { query: Q_STATUS, claimText: A_STATUS, current: true });
  assert.equal(authority.eligible, true);
  assert.equal(authority.authoritative, true, "a complete read can now be the proof behind a current claim");
  assert.equal(authority.scanned, true, "the authority object carries the scanned flag");
  assert.equal(authority.reason, `a recorded direct source artifact (contract); ${SCANNED_REASON}`);

  const undated = authorityFor({ ...contractRow("ocr"), date_reliable: 0 }, {
    query: Q_STATUS, claimText: A_STATUS, current: true,
  });
  assert.equal(undated.authoritative, false, "a scan earns no exemption from the as-of date rule");
  assert.equal(undated.scanned, true);
  assert.equal(undated.reason,
    `a recorded direct source artifact (contract); ${SCANNED_REASON}; it has no reliable as-of date for a current claim`);

  const carried = authorityFor({ ...contractRow("ocr"), authority }, {
    query: Q_STATUS, claimText: A_STATUS, current: true,
  });
  assert.equal(carried.reason, authority.reason, "a carried scanned reason is not labelled twice");
});

test("a partial OCR read and an unknown text source stay excluded, byte for byte", () => {
  const options = { query: Q_STATUS, claimText: A_STATUS, current: true };
  const excluded = {
    tier: "T1",
    rank: 1,
    name: "primary",
    reason: "a recorded direct source artifact (contract); its text was not obtained from a reliable native text layer",
    claim: "transaction_status",
    eligible: true,
    authoritative: false,
    current: true,
    owner_confirmed: false,
    operative: false,
  };
  assert.deepEqual(authorityFor(contractRow("ocr_partial"), options), excluded);
  assert.deepEqual(authorityFor(contractRow("unknown"), options), excluded);
  for (const textSource of [undefined, null, "", "fabricated", "ocr_unverified"]) {
    assert.deepEqual(authorityFor({ ...contractRow("native"), text_source: textSource }, options), excluded,
      `text_source ${JSON.stringify(textSource)} must remain unreliable`);
  }
});

test("native authority is unchanged, including a native layer ingest marked unreliable", () => {
  const options = { query: Q_STATUS, claimText: A_STATUS, current: true };
  assert.deepEqual(authorityFor(contractRow("native"), options), {
    tier: "T1",
    rank: 1,
    name: "primary",
    reason: "a recorded direct source artifact (contract)",
    claim: "transaction_status",
    eligible: true,
    authoritative: true,
    current: true,
    owner_confirmed: false,
    operative: false,
  });
  for (const textReliable of [0, false, "0", null, undefined]) {
    const authority = authorityFor({ ...contractRow("native"), text_reliable: textReliable }, options);
    assert.equal(authority.authoritative, false);
    assert.equal(authority.reason,
      "a recorded direct source artifact (contract); its text was not obtained from a reliable native text layer");
    assert.equal(Object.hasOwn(authority, "scanned"), false);
  }
});

test("an owner confirmation still requires the Worker's own native text", () => {
  const day = "2026-09-01";
  const confirmation = {
    source: "curated",
    source_id: `owner-confirmed/${day}/confirmation-1`,
    title: `Confirmed by the owner, ${day}`,
    category: "owner-confirmed",
    client: "Example Orchard LLC",
    document_date: Date.parse(`${day}T12:00:00.000Z`),
    date_source: "owner_confirmation",
    date_reliable: 1,
    text_source: "native",
    text_reliable: 1,
    authority_meta: JSON.stringify({
      authority: "T1", operative: true, subject: "Example Orchard LLC", client_name: "Example Orchard LLC",
    }),
    text: [
      `# Confirmed by the owner, ${day}`,
      "",
      "Subject: Example Orchard LLC",
      "",
      "## Mailing address",
      "Operative value: 100 New Avenue",
      `As of: ${day}, confirmed by the owner`,
      "Supersedes: 50 Old Road",
    ].join("\n"),
  };
  assert.equal(ownerConfirmedRecord(confirmation).valid, true);
  for (const state of ["ocr", "ocr_partial", "unknown"]) {
    assert.equal(ownerConfirmedRecord({ ...confirmation, ...TEXT_STATES[state] }).valid, false,
      `an ${state} record can never be the owner's operative confirmation`);
  }
});

/* ----------------------------------------------------- the answer route */

test("a question only a scan can answer is now answered where main refused it", async () => {
  const prompts = [];
  const { body } = await think({
    rows: [contractRow("ocr")], coverageRows: HISTORY_UNPROVEN, answer: A_STATUS, prompts,
  }, Q_STATUS);

  assertDocumentAnswer(body, {expected: A_STATUS});
  assert.equal(body.status, undefined);
  assert.equal(body.notice, undefined);
  assert.equal(JSON.stringify(body).includes(COVERAGE_REFUSAL), false);
  assert.equal(body.evidence_gate?.supported, true);
  assert.deepEqual(body.evidence_gate?.evidence, [1]);
  assert.deepEqual(body.evidence_gate?.scanned_evidence, [1], "the evidence gate records which approval was a scan");

  assert.equal(body.citations.length, 1);
  assert.equal(body.citations[0].scanned, true, "the citation carries the scanned flag");
  assert.equal(body.citations[0].text_source, "ocr", "stored extraction provenance is not rewritten");
  assert.equal(body.citations[0].text_reliable, false, "stored extraction provenance is not rewritten");
  assert.equal(body.citations[0].authority?.scanned, true);
  assert.equal(body.citations[0].authority?.authoritative, true);
  assert.match(body.citations[0].authority?.reason || "", new RegExp(`; ${SCANNED_REASON}$`));
  assert.equal(body.results[0].scanned, true, "the numbered result carries the scanned flag");
  assert.equal(body.evidence_authority?.scanned, true);

  assert.deepEqual(scannedGapOf(body), { type: "scanned_evidence", count: 1, total: 1, detail: ANSWER_NOTICE });
  assert.equal(body.gaps.some((gap) => gap.type === "history_unproven"), true,
    "the coverage gap still travels beside the answer");
  assert.ok(body.confidence?.basis?.some((line) => /read by OCR from a scanned image/.test(line)),
    "the confidence basis keeps pricing the OCR reading step");

  const answerPrompt = prompts.find((prompt) => prompt.pass === "answer")?.text || "";
  assert.ok(answerPrompt.includes(SCANNED_PROMPT_LABEL), "the answer model is told it is reading a scanned copy");
  assert.equal(answerPrompt.includes(PARTIAL_PROMPT_LABEL), false);
  const verifierPrompt = prompts.find((prompt) => prompt.pass === "verifier")?.text || "";
  assert.ok(verifierPrompt.includes(SCANNED_PROMPT_LABEL), "the verifier sees the same label");
});

test("the native twin of that document answers exactly as main did", async () => {
  const prompts = [];
  const { text, body } = await think({
    rows: [contractRow("native")], coverageRows: HISTORY_UNPROVEN, answer: A_STATUS, prompts,
  }, Q_STATUS);
  assertDocumentAnswer(body, {expected: A_STATUS});
  assertNoScannedTrace(text);
  assert.equal(prompts.some((prompt) => /SCANNED|OCR/.test(prompt.text)), false,
    "a native-only prompt says nothing about scans");
  assert.equal(digest(earlierSourceLine(text)), "33cba0a304cb0ef71be20d246b848d48b7250eb7788127a292bba1c079d826d4", "native /think response bytes");
  assert.deepEqual(promptDigests(prompts), {
    answer: "638aea4cada2e0c0ea5a27335c7789d3079211ee4499cbab84dc37707a58cd3c",
    verifier: "4e283313ee0645cabc076adfa960b4e44dd62a9bb32b7a726b18ec5eef509df5",
  }, "both model prompts are byte-identical to main");
});

test("a partial OCR read keeps the merged refusal contract, byte for byte", async () => {
  const prompts = [];
  const { text, body } = await think({
    rows: [contractRow("ocr_partial")], coverageRows: HISTORY_UNPROVEN, answer: A_STATUS, prompts,
  }, Q_STATUS);
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.status, undefined);
  assert.ok(body.confidence.basis.some(reason => /check|incomplete|read/i.test(reason)));
  assert.equal(body.evidence_gate?.reason, "non-authoritative current-status evidence requires an exact as-of date");
  assertNoScannedTrace(text);
  const answerPrompt = prompts.find((prompt) => prompt.pass === "answer")?.text || "";
  assert.ok(answerPrompt.includes(PARTIAL_PROMPT_LABEL), "the partial label is unchanged");
  assert.equal(answerPrompt.includes(SCANNED_PROMPT_LABEL), false);
  assert.equal(digest(earlierSourceLine(text)), "e4e48b540b8411c37a83b04fc66f9cb0034da88cc020aa5d7cb2019727dc2d40", "partial /think response bytes");
  assert.deepEqual(promptDigests(prompts), {
    answer: "41f95c9753805cd7e0c9bc3050157cb922094dbe0072a1854b99bddd5074910c",
    verifier: "8f84609b213a11d402b7b88d921bf223588e1631f31fb170bd9b3ff2a72ce9a9",
  }, "both model prompts are byte-identical to main");
});

test("an unknown text source keeps the merged refusal contract, byte for byte", async () => {
  const prompts = [];
  const { text, body } = await think({
    rows: [contractRow("unknown")], coverageRows: HISTORY_UNPROVEN, answer: A_STATUS, prompts,
  }, Q_STATUS);
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.ok(body.confidence.basis.some(reason => /check|incomplete|read/i.test(reason)));
  assertNoScannedTrace(text);
  assert.equal(digest(earlierSourceLine(text)), "d2019ca4d9ddde63cf873c04a72421aaeddeb688144a315709ca993ca992c1fa", "unknown /think response bytes");
  assert.deepEqual(promptDigests(prompts), {
    answer: "ee223c8e7640b85a822ffc3a897430d44e06c0f754ead7533d2584e8f3c99d5f",
    verifier: "d1f5c1fd2781c41ab291062d837cd77cbdd8ac4ebe4949b5fc2096c30605beff",
  }, "both model prompts are byte-identical to main");
});

test("any answer resting on a scan carries the notice and every flag, deterministically", async () => {
  const { body } = await think({ rows: [contractRow("ocr")], answer: A_GENERAL }, Q_GENERAL);
  assertDocumentAnswer(body, {expected: A_GENERAL});
  assert.deepEqual(scannedGapOf(body), { type: "scanned_evidence", count: 1, total: 1, detail: ANSWER_NOTICE });
  assert.equal(body.citations[0].scanned, true);
  assert.equal(body.citations[0].authority?.scanned, true);
  assert.deepEqual(body.evidence_gate?.scanned_evidence, [1]);

  // A scanned copy beside a native one: the notice counts only the scan, and
  // only the scan's citation carries the flag.
  const mixed = await think({
    rows: [contractRow("ocr"), contractRow("native")],
    answer: "The monthly storage fee is $1,240 [1], and both copies of the contract state it [2].",
    evidence: [1, 2],
  }, Q_GENERAL);
  assert.ok(mixed.body.answer, JSON.stringify(mixed.body.evidence_gate));
  assert.deepEqual(scannedGapOf(mixed.body), { type: "scanned_evidence", count: 1, total: 2, detail: ANSWER_NOTICE });
  const scannedNumbers = mixed.body.citations.filter((citation) => citation.scanned === true).map((c) => c.n);
  assert.equal(scannedNumbers.length, 1);
  assert.deepEqual(mixed.body.evidence_gate?.scanned_evidence, scannedNumbers);
  const nativeCitation = mixed.body.citations.find((citation) => citation.text_source === "native");
  assert.equal(Object.hasOwn(nativeCitation || {}, "scanned"), false);

  // The notice follows the APPROVED evidence. When the existing citation check
  // refuses the draft, nothing rests on the scan and no notice is attached.
  const refused = await think({
    rows: [contractRow("ocr"), contractRow("native")],
    answer: "The monthly storage fee is $1,240 [1], and both copies of the contract state it [2].",
    evidence: [1],
  }, Q_GENERAL);
  assertDocumentAnswer(refused.body, {provisional:true, empty:!refused.body.results?.length});
  assert.equal(scannedGapOf(refused.body), undefined, "a refusal carries no scanned notice");
  assert.equal(refused.body.evidence_gate?.scanned_evidence, undefined);
});

/* ------------------------------------------------------------- tax path */

test("a complete OCR read of the exact filing can answer a tax question, labelled", async () => {
  const { body } = await think({ rows: [taxReturnRow("ocr")], answer: A_TAX }, Q_TAX);
  assertDocumentAnswer(body, {expected: A_TAX});
  assert.equal(body.status, undefined);
  assert.equal(body.gaps.some((gap) => gap.type === "tax_evidence_unreadable"), false,
    "a complete read is readable tax evidence");
  assert.deepEqual(scannedGapOf(body), { type: "scanned_evidence", count: 1, total: 1, detail: ANSWER_NOTICE });
  assert.equal(body.citations[0].scanned, true);
  assert.equal(body.citations[0].authority?.tax_scope?.matched, true,
    "the OCR banner does not stop the labelled taxpayer header from matching");
  assert.deepEqual(body.evidence_gate?.scanned_evidence, [1]);
});

test("a partial OCR read of the exact filing keeps the merged unreadable refusal, byte for byte", async () => {
  const prompts = [];
  const { text, body } = await think({ rows: [taxReturnRow("ocr_partial")], answer: A_TAX, prompts }, Q_TAX);
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.status, undefined);
  assert.equal(body.evidence_gate?.reason, TAX_UNREADABLE_REASON);
  assert.equal(body.gaps.some((gap) => gap.type === "tax_evidence_unreadable"), true);
  assert.match(body.confidence_text, /read|reliable/);
  assertNoScannedTrace(text);
  assertTaxResponseDigest(text, "b4cbcb56b973a28aa6848b6c3ce71b606fd52c0fe077a203ae93b1e4f95cdc3d", "partial tax /think response bytes");
  assertTaxPromptDigests(prompts, {
    answer: "ac62577166620d8375fd36a0aedfb79ea956a64124a322b090429dff74c3b838",
    verifier: "02f1ff66d569b590bb993dcb8bc381457077212b6581cda149f71771eb5969cd",
  });
});

test("an unknown text source for the exact filing keeps the merged unreadable refusal, byte for byte", async () => {
  const prompts = [];
  const { text, body } = await think({ rows: [taxReturnRow("unknown")], answer: A_TAX, prompts }, Q_TAX);
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.evidence_gate?.reason, TAX_UNREADABLE_REASON);
  assert.equal(body.gaps.some((gap) => gap.type === "tax_evidence_unreadable"), true);
  assertNoScannedTrace(text);
  assertTaxResponseDigest(text, "85f153e960ee46d23f293e5e0b0ab62afeb82a48dd88f5bafbf27f653f841cd5", "unknown tax /think response bytes");
  assertTaxPromptDigests(prompts, {
    answer: "de48242aa6ac555ecd5f554a0bc9c3c95fca762f1fc35e9642c23ca94fb2a457",
    verifier: "814987649ba12fb90ed90d7ff36a534878e0ed9bb621daa67bcdb2635e6add4b",
  });
});

test("the native filing keeps its answer and evidence with the reviewed bank guidance", async () => {
  const prompts = [];
  const { text, body } = await think({ rows: [taxReturnRow("native")], answer: A_TAX, prompts }, Q_TAX);
  assertDocumentAnswer(body, {expected: A_TAX});
  assertNoScannedTrace(text);
  assertTaxResponseDigest(text, "595736b8c3d4023b970e317c036f8ccfb282573b09636fb79df28054fb2ba280", "native tax /think response bytes", true);
  assertTaxPromptDigests(prompts, {
    answer: "740093ff4f62aec0d2c526cc853c0eb5374f75d69bbba7e38facfc82351f65aa",
    verifier: "354077d4f34fd9688092a9720f40707a20df54863a97b13e633d2178b0bb40a5",
  });
});

/* -------------------------------------------------------- ranked search */

test("ranked search flags a complete OCR read and carries the results notice", async () => {
  const { body } = await unified({ rows: [contractRow("ocr"), contractRow("native")] }, Q_SEARCH);
  const scanned = body.results.find((row) => row.text_source === "ocr");
  const native = body.results.find((row) => row.text_source === "native");
  assert.equal(scanned?.scanned, true);
  assert.equal(scanned?.authority?.scanned, true);
  assert.equal(Object.hasOwn(native || {}, "scanned"), false);
  assert.deepEqual(scannedGapOf(body), { type: "scanned_evidence", count: 1, total: 2, detail: RESULTS_NOTICE });
});

test("native and partial ranked search responses are unchanged, byte for byte", async () => {
  const native = await unified({ rows: [contractRow("native")] }, Q_SEARCH);
  assertNoScannedTrace(native.text);
  assert.equal(Object.hasOwn(native.body, "gaps"), false, "a healthy native search still has no gaps field");
  assert.equal(digest(native.text), "d88529b6176a96c24f64dcf3b4e4b695e4fc690f9133e19dc21e956076bbd8ac", "native /unified response bytes");

  const partial = await unified({ rows: [contractRow("ocr_partial")] }, Q_SEARCH);
  assertNoScannedTrace(partial.text);
  assert.equal(digest(partial.text), "96c223cf7e85731f49c8322ba49b6e436c9bdb4fe59ce373d43abb1e1dbb49ae", "partial /unified response bytes");
});

/* ------------------------------------------ every surface that shows it */

async function mcpCall(tool, args, deps) {
  const response = await handleMcp({}, new Request("https://brain.invalid/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
  }), new URL("https://brain.invalid/mcp"), deps);
  return (await response.json()).result;
}

// Preserve the frozen pre-offer hashes for every original byte. Only the
// new final invitation and the CLI's outer blank lines are projected here.
// The fixture has no openable link. Verify the entire added suffix before
// comparing every previous byte, including the citation and final check.
function beforeMissingLink(text) {
  const suffix = ' · no link';
  assert.ok(text.endsWith(suffix), 'the one citation says it has no link');
  assert.equal(text.split(suffix).length, 2);
  return text.slice(0, -suffix.length);
}

function beforeFinalInvitation(text, cli = false) {
  const suffix = "\nWant to check the original record?";
  assert.ok(text.includes("How to check:"), 'the owner answer retains a concrete check');
  assert.equal(text.split("How to check:").length - 1, 1, "one concrete check appears");
  const facts = text;
  return cli ? `\n${facts}\n` : facts;
}

// Only the two native snapshots use this projection. Every source, answer,
// date, citation, invitation and original byte remains covered by the old hash.
function nativeSnapshotText(text, body, cli = false) {
  const confidence = documentResponseConfidence(body);
  assertOwnerEvidence(text, confidence);
  const note = ownerEvidenceNote(confidence, body.answer);
  const frozen = ownerConfidenceLine(confidence);
  let restored;
  if (note) {
    assert.ok(text.includes(note), 'the full plain evidence note reached the surface');
    restored = text.replace(note, frozen);
  } else {
    const marker = cli ? '\n  Sources' : '\n\nSources:';
    assert.ok(text.includes(marker), 'the original citation block was reached');
    restored = text.replace(marker, cli ? `\n  ${frozen}\n\n  Sources` : `\n\n${frozen}\n\nSources:`);
  }
  return beforeFinalInvitation(cli ? restored : beforeMissingLink(restored), cli);
}

async function askCli(body) {
  const sandbox = mkdtempSync(join(tmpdir(), "brain-scanned-ask-"));
  const printed = [];
  const originalLog = console.log;
  try {
    const manifest = join(sandbox, "brain.manifest.json");
    writeFileSync(manifest, JSON.stringify({
      client: { slug: "fixture" },
      brain: { domain: "fixture.example", worker_name: "fixture-brain" },
      infrastructure: { cloudflare: { account_id: "not-needed-with-a-domain" } },
    }));
    console.log = (...args) => printed.push(args.join(" "));
    await cmdAsk(manifest, {
      ask: async () => Q_GENERAL,
      adminKey: ADMIN_KEY,
      http: async () => new Response(JSON.stringify(body), {
        status: 200, headers: { "content-type": "application/json" },
      }),
    });
  } finally {
    console.log = originalLog;
    rmSync(sandbox, { recursive: true, force: true });
  }
  return printed.join("\n");
}

/** Serve one canned /think body to the real local MCP server, then read its reply. */
async function localMcpThink(body, params = { name: "brain_think", arguments: { q: Q_GENERAL } }) {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const child = spawn(process.execPath, [MCP_SERVER], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        BRAIN_URL: `http://127.0.0.1:${port}`,
        BRAIN_NAME: "fixture-brain",
        BRAIN_KEY: ADMIN_KEY,
        BRAIN_CONFIG: "",
        BRAIN_MANIFEST: "",
      },
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stdin.end(`${JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params,
    })}\n`);
    const code = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(code, 0, "the local MCP server exited non-zero");
    const reply = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((m) => m.id === 1);
    assert.ok(reply && !reply.result?.isError, stdout);
    return JSON.parse(reply.result.content[0].text);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const scannedGeneral = () => think({ rows: [contractRow("ocr")], answer: A_GENERAL }, Q_GENERAL);
const nativeGeneral = () => think({ rows: [contractRow("native")], answer: A_GENERAL }, Q_GENERAL);

test("the remote MCP ask tool states the notice and marks the scanned citation", async () => {
  const { body } = await scannedGeneral();
  const result = await mcpCall("ask", { question: Q_GENERAL }, { think: async () => body });
  const text = result.content[0].text;
  assert.ok(text.includes(ANSWER_NOTICE), text);
  assert.match(text, /^\[1\] Harbor Storage service contract \(scanned\) · drive · connector drive · 2026-08-03 · OCR text, verify key details/m);
});

test("the remote MCP search tool keeps the scanned flag on the result", async () => {
  const { body } = await unified({ rows: [contractRow("ocr")] }, Q_SEARCH);
  const result = await mcpCall("search", { query: Q_SEARCH }, { search: async () => body });
  const searched = JSON.parse(result.content[0].text);
  assert.equal(searched.results[0].scanned, true);
  assert.equal(searched.results[0].text_source, "ocr");
});

test("the remote MCP native answer keeps its original facts and final invitation", async () => {
  const { body } = await nativeGeneral();
  const result = await mcpCall("ask", { question: Q_GENERAL }, { think: async () => body });
  const text = result.content[0].text;
  assert.equal(text.includes("(scanned)"), false);
  assert.equal(text.includes(ANSWER_NOTICE), false);
  const snapshot = candidate => assert.equal(digest(nativeSnapshotText(candidate, body)), "a2feaf55b00f56fbad167625ccfad05226053ea0ff40b1d7958eb7759004aa25", "native MCP ask text");
  snapshot(text);
  assert.ok(text.includes('[1]'), 'the populated citation decision was reached');
  assert.throws(() => snapshot(text.replace('[1]', '[9]')), assert.AssertionError,
    'a changed citation still fails the unchanged byte oracle');
  assert.throws(() => snapshot(text + '\nConfidence: High (99%)'), assert.AssertionError,
    'the same populated oracle rejects a visible score');
});

test("brain ask prints the notice and marks the scanned citation", async () => {
  const { body } = await scannedGeneral();
  const printed = (await askCli(body)).replace(/\x1b\[[0-9;]*m/g, "");
  assert.ok(printed.includes(ANSWER_NOTICE), printed);
  assert.match(printed, /\[1\] Harbor Storage service contract \(scanned\) \(drive; 2026-08-03; OCR text, verify key details; reference drive:storage-contract-ocr\)/);
});

test("brain ask native output keeps its original facts and final invitation", async () => {
  const { body } = await nativeGeneral();
  const printed = await askCli(body);
  assert.equal(printed.includes("(scanned)"), false);
  assert.equal(printed.includes(ANSWER_NOTICE), false);
  const snapshot = candidate => assert.equal(digest(nativeSnapshotText(candidate, body, true)), "31f87bfe89a0a50981dcb6106e96c4deac0db5712aac4be3e2689eaa4a06d603", "native brain ask output");
  snapshot(printed);
  assert.ok(printed.includes('[1]'), 'the populated citation decision was reached');
  assert.throws(() => snapshot(printed.replace('[1]', '[9]')), assert.AssertionError,
    'a changed citation still fails the unchanged byte oracle');
  assert.throws(() => snapshot(printed + '\nConfidence: High (99%)'), assert.AssertionError,
    'the same populated oracle rejects a visible score');
});

test("the local MCP server carries the flag and the gap, and tells the assistant to relay it", async () => {
  const { body } = await scannedGeneral();
  const out = await localMcpThink(body);
  // Retired exact-draft expectation (R1 migrated its two route twins): the
  // unadmitted paraphrase is never the answer; the local server relays the
  // Worker's attributed reading unchanged.
  assertDocumentAnswer(body, {expected: A_GENERAL});
  assert.equal(out.answer, body.answer);
  assert.equal(out.citations[0].scanned, true);
  assert.deepEqual(out.gaps.find((gap) => gap.type === "scanned_evidence")?.detail, ANSWER_NOTICE);
  assert.ok(String(out.note).includes(ANSWER_NOTICE), String(out.note));
  assert.match(String(out.note), /say which cited source is a scanned copy/);

  // Every finished reading now carries the general relay rules in its note.
  const native = await localMcpThink((await nativeGeneral()).body);
  assert.match(String(native.note), /^Carry the finalized answer intact/);
  assert.doesNotMatch(String(native.note), /scan|OCR/i, "a clean native answer says nothing about scans");
});

/** The same reading with more quoted lines and more sources than one reply can hold. */
function longReading(body, bytes, lines = 20) {
  const line = 'The unit was inspected and the report was filed with this contract [2].';
  const [first, ...rest] = body.answer.split("\n\nCoverage:");
  const others = Array.from({ length: 11 }, (_, index) => ({ n: index + 2, title: `Inspection report ${index + 2} ${"unit ".repeat(20)}`,
    source: "drive", ref: `inspection-${index + 2}`, ts: "2026-08-04T00:00:00.000Z", date_reliable: true, text_source: "native", text_reliable: true }));
  return { ...body, answer: [[first, ...Array(Math.ceil(bytes / line.length)).fill(line)].join("\n"), ...rest].join("\n\nCoverage:"),
    citations: [...body.citations, ...others], results: [...body.results, ...others.map((row) => ({ ...row, snippet: line.repeat(lines) }))] };
}

test("a reply too long for the phone still says that a figure was read off a scan", async () => {
  const { body } = await scannedGeneral();
  const native = (await nativeGeneral()).body;
  const shapes = new Set();
  for (const bytes of [0, 1000, 2500, 4000, 6000, 9000, 20000, 60000]) {
    const result = await mcpCall("ask", { question: Q_GENERAL }, { think: async () => longReading(body, bytes) });
    const said = result.content[0].text, structured = result.structuredContent;
    shapes.add(structured.answer_contract.bounded_reading ? "cut" : !structured.snippets_omitted ? "full"
      : structured.citations[0].title === undefined ? "answer kept" : "rows dropped");
    assert.ok(said.includes(ANSWER_NOTICE), `${bytes} bytes: ${said.slice(-600)}`);
    assert.match(said, /\[1\] Harbor Storage service contract \(scanned\)/, `${bytes} bytes: the source line keeps its mark`);
    const clean = await mcpCall("ask", { question: Q_GENERAL }, { think: async () => longReading(native, bytes) });
    assert.doesNotMatch(clean.content[0].text, /\(scanned\)|OCR/, "a native reading of the same length gains no warning");
  }
  assert.ok(shapes.has("answer kept") && shapes.has("cut"), `both shortened forms were reached: ${[...shapes].join(", ")}`);

  const searched = await mcpCall("search", { query: Q_SEARCH }, { search: async () => longReading(body, 60000) });
  const found = JSON.parse(searched.content[0].text);
  assert.equal(found.answer_contract.bounded_reading, true, "the long search reply was shortened");
  assert.ok(found.answer.includes(ANSWER_NOTICE));
  assert.equal(found.results.find((row) => /storage-contract-ocr/.test(row.id)).scanned, true);
});

test("a reply too long for the local tool still says that a figure was read off a scan", async () => {
  const out = await localMcpThink(longReading((await scannedGeneral()).body, 120000));
  assert.equal(out.answer_contract.bounded_reading, true, "the long reading was shortened");
  assert.ok(out.answer.includes(ANSWER_NOTICE), out.answer.slice(-600));
  assert.equal(out.citations.find((citation) => citation.n === 1).scanned, true);
  assert.equal(out.citations.some((citation) => citation.n !== 1 && citation.scanned), false);

  const search = { name: "brain_search", arguments: { query: Q_SEARCH } };
  const { body } = await scannedGeneral();
  const shapes = new Set();
  for (const lines of [2, 4, 6, 8, 10, 12, 20]) {
    const listed = await localMcpThink(longReading(body, 0, lines), search);
    shapes.add(listed.answer_contract.bounded_reading ? "cut"
      : listed.reply_shortened?.includes("results") ? "main fields" : "full");
    assert.deepEqual(listed.results.filter((row) => row.scanned).map((row) => row.ref), ["storage-contract-ocr"],
      `${lines} lines: the scanned row, and only that one, says so`);
  }
  assert.ok(shapes.has("main fields"), `rows cut to their main fields were reached: ${[...shapes].join(", ")}`);
});

test("the verification report marks the scanned citation and states the notice", async () => {
  const { body } = await scannedGeneral();
  const html = renderReportHtml({
    manifest: { client: { display_name: "Example Orchard LLC" } },
    acceptance: {
      counts: { pass: 1, fail: 0, warn: 0, skip: 0 }, passed: true, stoppedAtTier: null,
      results: [{ tier: 1, name: "health responds", status: "pass", detail: "fixture" }],
    },
    seedAnswers: [{
      question: Q_GENERAL,
      answer: body.answer,
      citations: body.citations,
      gaps: body.gaps,
      resultCount: body.results.length,
    }],
    expectedToFail: [],
    corpus: { rows: [] },
    base: "https://fixture.example",
    generatedAt: new Date("2026-09-01T00:00:00Z"),
  });
  assert.ok(html.includes("Harbor Storage service contract (scanned)"), "the citation is marked");
  assert.ok(html.includes(ANSWER_NOTICE), "the notice is stated beside the answer");
});

test("the owner app uses the same notice and citation mark", () => {
  assert.equal(appRender.SCANNED_ANSWER_NOTICE, ANSWER_NOTICE);
  assert.equal(appRender.SCANNED_CITATION_MARK, "(scanned)");
  assert.equal(typeof appRender.scannedEvidenceNotice, "function");
  assert.equal(appRender.scannedEvidenceNotice({
    answer: A_GENERAL, citations: [{ n: 1, title: "Scan", scanned: true }],
    gaps: [{ type: "scanned_evidence", count: 1, total: 1, detail: ANSWER_NOTICE }],
  }), ANSWER_NOTICE);
  assert.equal(appRender.scannedEvidenceNotice({
    answer: A_GENERAL, citations: [{ n: 1, title: "Native", text_source: "native" }], gaps: [],
  }), null);
});

/* ------------------------ the stored OCR receipt and the relied-on passage */

const REFUSAL = "The documents do not answer the question.";
const TAX_UNREADABLE_NOTICE =
  "The requested tax filing was found, but its text could not be read reliably. This is not proof that the filing omits the answer. Unlock the file or provide a readable copy before treating the result as complete.";
const PAGE_UNREADABLE = { error: "the model returned nothing for this page" };

// Unchanged prompt and surface digests were captured on main 60afb222. Tax
// response and answer-prompt digests also include the reviewed bank guidance
// from 26e615ed and 96bfc7c3. Every OCR read that does not count must still
// reach the same evidence decision under the merged refusal contract.
const PINNED = Object.freeze({
  markedStatus: {
    response: "064ff6f931c7e995b601702985846791aad41a1739ad302b54d81c2744f93597",
    prompts: {
      answer: "fdbd37d278269b89d9720df3cb19f5fc5816c90ffbf889107a9696b01645a2b2",
      verifier: "c64d846f746100c3e286eee97ea4d8ddddf5f40e97d2fdc53d9af32155f7526e",
    },
  },
  unreadablePageStatus: {
    response: "e56bd6d22a62d7f144ae86c375fe6f2e26c73c63ad61accdb60230d5cf8758f2",
    prompts: {
      answer: "3fb12b3fa204dc5e639a875ffdfd304174f1f598463b94ece0856ff1e70c10f1",
      verifier: "c2d3f79860e62efa9645d6549eec15b23263155742cf072124806c5b39bf0f1f",
    },
  },
  receiptlessStatus: {
    response: "70a27dd7ce1f01d5be60c7646513229ffd264e665d9fbfa0dcc539fde3c00d85",
    prompts: {
      answer: "41f95c9753805cd7e0c9bc3050157cb922094dbe0072a1854b99bddd5074910c",
      verifier: "8f84609b213a11d402b7b88d921bf223588e1631f31fb170bd9b3ff2a72ce9a9",
    },
  },
  markedTax: {
    response: "2e17e15f3e2a338ef231337645d27b2949302a6aebf8de99f0074a822126d0c8",
    prompts: {
      answer: "275db8530b783d88ac1db2a57cdb0eda3e1df2efdd1c0299390cc608e25ac800",
      verifier: "3ae382d0a95b3bb50948b8dd7512a8ca8f9cd9c941b2448fca4ca139e8043b99",
    },
  },
  markedUnified: "eb9cc94c0d0abe2e74e585803e2ac37a40976485aa83bbfcf6f8e093c1a38d00",
  markedGeneral: "9bcb72d8bd1ffccfa9eeec849eeb7788dd21075abbee251bf995cbc71c14d83a",
  markedGeneralMcpAsk: "b94714126f9ac79999f1e09c612816d26227803021a09407db0521f0bb627257",
  markedGeneralCli: "a932754bd0e65439975bc81c943283f2c1b82adf0e0528a167bcbc8ea6a9bf68",
  scannedTaxModelRefusal: "4b797947929739b9dafeb5fd2a31ba33c1de2c5120e99ed9cfcc79c5db42d410",
  markedTaxGateRefusal: "ef69ae788b110128d0c750a7bfe09d951db995ff7535be792c69c3fbc4205b7c",
  scannedTaxGateRefusal: "f0fe6e059b7a0f97a413436e4e46776592441a959144cced84f126b6bada891e",
});

/** The fields that carry a refusal's disclosure, in response order. */
const disclosureOf = (body) => JSON.stringify({
  status: body.status ?? null,
  notice: body.notice ?? null,
  answer: body.answer ?? null,
  evidence_gate: body.evidence_gate ?? null,
  gaps: body.gaps ?? null,
  confidence: body.confidence ?? null,
  evidence_authority: body.evidence_authority ?? null,
  citations: body.citations ?? null,
});

test("the Worker's unreadable mark is the sentinel ingest tells the model to write", () => {
  assert.equal(evidenceAuthority.OCR_UNREADABLE_MARK, UNREADABLE_SENTINEL);
  const marked = evidenceAuthority.hasUnreadableMark;
  assert.equal(typeof marked, "function");
  for (const text of [
    UNREADABLE_SENTINEL,
    `Total due: $4${UNREADABLE_SENTINEL}0`,
    "the late fee is [[unreadable]]",
    "[[ UNREADABLE ]]",
    unreadablePageMarker(2, "the model returned nothing for this page"),
  ]) {
    assert.equal(marked(text), true, text);
  }
  for (const text of [OCR_BANNER, pageMarker(1), BLANK_SENTINEL, CONTRACT_PAGE, "", null, undefined, 42]) {
    assert.equal(marked(text), false, String(text));
  }
});

test("a stored OCR receipt counts only as a complete read with no unreadable page", () => {
  const complete = evidenceAuthority.completeOcrRead;
  assert.equal(typeof complete, "function");
  const clean = ocrReceipt([CONTRACT_PAGE]);
  assert.equal(complete({ ocr: clean }), true);

  // Coverage, not legibility: a page with a marked region is still a complete
  // read with zero unreadable pages. Only the passage check can catch it.
  const marked = ocrReceipt([MARKED_CONTRACT_PAGE]);
  assert.equal(marked.text_source, "ocr");
  assert.equal(marked.pages_unreadable, 0);
  assert.equal(marked.per_page[0].unreadable_marks, 1);
  assert.ok(marked.confidence < 1, "the mark docks confidence, which is not a gate");
  assert.equal(complete({ ocr: marked }), true);

  // A blank page is not a failure.
  assert.equal(complete({ ocr: ocrReceipt([LONG_CONTRACT_PAGE, BLANK_SENTINEL]) }), true);

  const withUnreadablePage = ocrReceipt([LONG_CONTRACT_PAGE, PAGE_UNREADABLE]);
  assert.equal(withUnreadablePage.pages_unreadable, 1);
  assert.equal(complete({ ocr: withUnreadablePage }), false);
  assert.equal(complete({ ocr: { ...clean, pages_unreadable: 1 } }), false,
    "an unreadable page decides even when everything else claims a complete read");

  // A read stopped at the configured page limit (ingest/formats.mjs ocrPdf).
  const capped = { ...clean, text_source: "ocr_partial", pages_total: 3, pages_omitted: 2 };
  assert.equal(complete({ ocr: capped }), false);
  assert.equal(complete({ ocr: { ...clean, pages_total: 3 } }), false, "every page must be accounted for");
  // D1 merges metadata as a JSON merge patch, so a later complete read of the
  // same file leaves an earlier run's pages_omitted behind; the counts decide.
  assert.equal(complete({ ocr: { ...clean, pages_omitted: 2 } }), true);

  for (const receipt of [
    { ...clean, pages_unreadable: undefined },
    { ...clean, pages_unreadable: "0" },
    { ...clean, text_source: "ocr_partial" },
    { ...clean, per_page: undefined },
    { ...clean, per_page: [] },
    { ...clean, per_page: [{ ...clean.per_page[0], status: "unreadable" }] },
    { ...clean, pages_read: 0, pages_blank: 1 },
  ]) {
    assert.equal(complete({ ocr: receipt }), false, JSON.stringify(receipt));
  }
  for (const metadata of [null, undefined, {}, { ocr: null }, { ocr: [] }, { ocr: "complete" }]) {
    assert.equal(complete(metadata), false, JSON.stringify(metadata));
  }
});

test("a public row carries retrieval's verdict as scanned: true, and its passage is checked again", async () => {
  // A row exactly as retrieval returns it, stored metadata stripped: what a
  // citation, the tax and current-status checks, and `brain check` re-read.
  const { body } = await unified({ rows: [contractRow("ocr")] }, Q_SEARCH);
  const publicRow = body.results[0];
  assert.equal(Object.hasOwn(publicRow, "authority_meta"), false);
  assert.equal(publicRow.scanned, true);
  const options = { query: Q_STATUS, claimText: A_STATUS, current: true };

  const flagged = authorityFor(publicRow, options);
  assert.equal(flagged.authoritative, true);
  assert.equal(flagged.scanned, true);

  const { scanned: _verdict, ...unflaggedRow } = publicRow;
  const unflagged = authorityFor(unflaggedRow, options);
  assert.equal(unflagged.authoritative, false, "an ocr row without retrieval's verdict is not proof");
  assert.equal(Object.hasOwn(unflagged, "scanned"), false);

  const markedPassage = authorityFor({ ...publicRow, snippet: storedText("ocr", MARKED_CONTRACT_PAGE) }, options);
  assert.equal(markedPassage.authoritative, false, "a flag never vouches for a marked passage");

  const forgedStored = await unified({ rows: [{ ...receiptlessContract(), scanned: true }] }, Q_SEARCH);
  assert.equal(forgedStored.body.results.length, 1, "the forged stored flag reached D1 row assembly");
  assert.ok(forgedStored.body.results[0].authority, "the forged row reached the authority decision");
  assert.equal(Object.hasOwn(forgedStored.body.results[0], "scanned"), false,
    "D1 strips a stored scanned value and emits only its own receipt-backed verdict");

  // A stored row is judged by its own receipt, whatever flag it carries.
  assert.equal(authorityFor({ ...receiptlessContract(), scanned: true }, options).authoritative, false);
  assert.equal(authorityFor({ ...markedContract(), scanned: true }, options).authoritative, false);
});

test("a scanned row that cannot count carries main's excluded authority, byte for byte", () => {
  const options = { query: Q_STATUS, claimText: A_STATUS, current: true };
  const excluded = {
    tier: "T1",
    rank: 1,
    name: "primary",
    reason: "a recorded direct source artifact (contract); its text was not obtained from a reliable native text layer",
    claim: "transaction_status",
    eligible: true,
    authoritative: false,
    current: true,
    owner_confirmed: false,
    operative: false,
  };
  assert.deepEqual(authorityFor(markedContract(), options), excluded);
  assert.deepEqual(authorityFor(unreadablePageContract(), options), excluded);
  assert.deepEqual(authorityFor(receiptlessContract(), options), excluded);
});

/** Main's refusal for a current-status question, pinned to main's own bytes. */
async function assertMergedRefusal(row, pinned, what) {
  const prompts = [];
  const { text, body } = await think({
    rows: [row], coverageRows: HISTORY_UNPROVEN, answer: A_STATUS, prompts,
  }, Q_STATUS);
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.status, undefined);
  assert.ok(body.confidence.basis.some(reason => /check|incomplete|read/i.test(reason)));
  assert.equal(body.evidence_gate?.reason, "non-authoritative current-status evidence requires an exact as-of date");
  assertNoScannedTrace(text);
  const answerPrompt = prompts.find((prompt) => prompt.pass === "answer")?.text || "";
  assert.ok(answerPrompt.includes(PARTIAL_PROMPT_LABEL), "the model gets main's OCR warning");
  assert.equal(answerPrompt.includes(SCANNED_PROMPT_LABEL), false);
  assert.equal(digest(earlierSourceLine(text)), pinned.response, `${what} /think response bytes`);
  assert.deepEqual(promptDigests(prompts), pinned.prompts, "both model prompts are byte-identical to main");
}

test("a scan whose cited chunk carries an unreadable mark keeps the merged refusal, byte for byte", async () => {
  const row = markedContract();
  // The decision point: the stored receipt passes, so only the passage decides.
  const receipt = JSON.parse(row.authority_meta).ocr;
  assert.equal(receipt.text_source, "ocr");
  assert.equal(receipt.pages_unreadable, 0);
  assert.ok(row.text.includes("[[UNREADABLE]]"));
  await assertMergedRefusal(row, PINNED.markedStatus, "marked chunk");
});

test("a document whose receipt records an unreadable page keeps the merged refusal, byte for byte", async () => {
  const row = unreadablePageContract();
  // The decision point: the passage is clean, so only the receipt decides.
  assert.equal(row.text.includes("[[UNREADABLE]]"), false);
  assert.equal(JSON.parse(row.authority_meta).ocr.pages_unreadable, 1);
  await assertMergedRefusal(row, PINNED.unreadablePageStatus, "unreadable page");
});

test("a scan stored with no OCR receipt keeps the merged refusal, byte for byte", async () => {
  const row = receiptlessContract();
  assert.equal(row.text.includes("[[UNREADABLE]]"), false);
  assert.equal(Object.hasOwn(JSON.parse(row.authority_meta), "ocr"), false);
  await assertMergedRefusal(row, PINNED.receiptlessStatus, "no receipt");
});

test("a scanned filing whose cited chunk carries an unreadable mark keeps the merged tax refusal, byte for byte", async () => {
  const row = taxReturnRow("ocr", { id: "ocr-marked", page: MARKED_TAX_PAGE });
  assert.equal(JSON.parse(row.authority_meta).ocr.pages_unreadable, 0);
  assert.ok(row.text.includes("[[UNREADABLE]]"));
  const prompts = [];
  const { text, body } = await think({ rows: [row], answer: A_TAX, prompts }, Q_TAX);
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.status, undefined);
  assert.equal(body.evidence_gate?.reason, TAX_UNREADABLE_REASON);
  assert.equal(body.gaps[0]?.reason, "ledger_wording_unsupported");
  assert.equal(body.gaps[1]?.type, "tax_evidence_unreadable");
  assert.ok(body.confidence.basis.some(reason => /read|unavailable|check/i.test(reason)));
  assertNoScannedTrace(text);
  assertTaxResponseDigest(text, PINNED.markedTax.response, "marked tax /think response bytes");
  assertTaxPromptDigests(prompts, PINNED.markedTax.prompts);
  assertTaxResponseDigest(disclosureOf(body), PINNED.markedTaxGateRefusal,
    "the evidence-gate disclosure retains the reviewed wording");

  const modelRefusal = await think({ rows: [row], answer: REFUSAL }, Q_TAX);
  // 0.4.28 a rejected model draft still yields a source-bound owner reading before the disclosure pin.
  assertDocumentAnswer(modelRefusal.body, {provisional:true, empty:!modelRefusal.body.results?.length});
  assertTaxResponseDigest(disclosureOf(modelRefusal.body), "335ae03a275c323f595ad2bc4ec480749f783d5e8906317b385933eaf742154c",
    "the model-refusal disclosure retains the reviewed wording");
});

test("a clean scan of the filing that the model finds nothing in still gets the found-but-unreadable disclosure", async () => {
  const { body } = await think({ rows: [taxReturnRow("ocr")], answer: REFUSAL }, Q_TAX);
  // The scan did count as readable, so this refusal is the model's verdict.
  assert.equal(body.results[0]?.scanned, true);
  assert.equal(body.evidence_gate?.reason, "answer model found no direct support");
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.status, undefined);
  assert.ok(body.confidence.basis.some(reason => /read|unavailable|check/i.test(reason)));
  assert.equal(body.gaps[0]?.reason, "ledger_wording_unsupported");
  assert.equal(body.gaps[1]?.type, "tax_evidence_unreadable");
  assert.equal(scannedGapOf(body), undefined, "a refusal rests on nothing");
  assert.ok(body.confidence.percent < 90, "the source reading is scored without certifying absence");
  assertTaxResponseDigest(disclosureOf(body), PINNED.scannedTaxModelRefusal, "the disclosure retains the reviewed wording, field for field");
});

test("a clean scan of the filing whose draft the evidence gate refuses gets the same disclosure", async () => {
  const { body } = await think({
    rows: [taxReturnRow("ocr")],
    answer: A_TAX,
    verdict: { supported: false, complete: false, evidence: [], reason: "the cited line does not state that figure" },
  }, Q_TAX);
  assert.equal(body.results[0]?.scanned, true);
  assert.equal(body.evidence_gate?.supported, false);
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.status, undefined);
  assert.ok(body.confidence.basis.some(reason => /read|unavailable|check/i.test(reason)));
  assert.equal(body.gaps[0]?.reason, "ledger_wording_unsupported");
  assert.equal(body.gaps[1]?.type, "tax_evidence_unreadable");
  assert.equal(scannedGapOf(body), undefined);
  assertTaxResponseDigest(disclosureOf(body), PINNED.scannedTaxGateRefusal, "the disclosure retains the reviewed wording, field for field");
});

test("with the filing inventory unverified, a clean scan that ends in no answer still gets main's unreadable-filing disclosure", async () => {
  // The injected inventory outage is real: an answer from the same scan keeps
  // the inventory gap beside it.
  const answered = await think({ rows: [taxReturnRow("ocr")], answer: A_TAX, inventoryFails: true }, Q_TAX);
  assertDocumentAnswer(answered.body, {expected: A_TAX});
  assert.equal(answered.body.gaps.some((gap) => gap.type === "tax_document_inventory_unverified"), true);

  const { body } = await think({ rows: [taxReturnRow("ocr")], answer: REFUSAL, inventoryFails: true }, Q_TAX);
  assert.equal(body.results[0]?.scanned, true);
  assert.equal(body.evidence_gate?.reason, "answer model found no direct support");
  assertDocumentAnswer(body, {provisional:true, empty:!body.results?.length});
  assert.equal(body.status, undefined);
  assert.equal(body.gaps.some((gap) => gap.type === "tax_document_inventory_unverified"), false,
    "as on main, the unreadable-filing gap takes the inventory gap's place");
  assert.equal(body.gaps.filter((gap) => gap.type === "tax_evidence_unreadable").length, 1);
  assert.ok(body.confidence.basis.some(reason => /read|unavailable|check/i.test(reason)));
  // Main pins the same bytes as with a verified inventory: there, too, the
  // unreadable-filing gap takes the inventory gap's place.
  assertTaxResponseDigest(disclosureOf(body), PINNED.scannedTaxModelRefusal, "the disclosure retains the reviewed wording, field for field");
});

test("ranked search treats a scan with a marked chunk exactly as main", async () => {
  const { text, body } = await unified({ rows: [markedContract()] }, Q_SEARCH);
  assert.equal(body.results[0]?.text_source, "ocr");
  assertNoScannedTrace(text);
  assert.equal(Object.hasOwn(body, "gaps"), false, "a healthy search with no counted scan has no gaps field");
  assert.equal(digest(text), PINNED.markedUnified, "marked /unified response bytes");
});

function reportFor(body) {
  return renderReportHtml({
    manifest: { client: { display_name: "Example Orchard LLC" } },
    acceptance: {
      counts: { pass: 1, fail: 0, warn: 0, skip: 0 }, passed: true, stoppedAtTier: null,
      results: [{ tier: 1, name: "health responds", status: "pass", detail: "fixture" }],
    },
    seedAnswers: [{
      question: Q_GENERAL,
      answer: body.answer,
      citations: body.citations,
      gaps: body.gaps,
      resultCount: body.results.length,
    }],
    expectedToFail: [],
    corpus: { rows: [] },
    base: "https://fixture.example",
    generatedAt: new Date("2026-09-01T00:00:00Z"),
  });
}

test("an answer citing a scan that is not proof keeps main's OCR label on every surface", async () => {
  const { text, body } = await think({ rows: [markedContract()], answer: A_GENERAL }, Q_GENERAL);
  // A general claim needs no authority, so main answers this too, from the
  // scan as a citation and never as proof.
  assertDocumentAnswer(body, {expected: A_GENERAL});
  assert.equal(body.citations[0]?.text_source, "ocr");
  assertNoScannedTrace(text);
  assert.equal(digest(text), PINNED.markedGeneral, "the /think response is byte for byte main's");

  const mcp = (await mcpCall("ask", { question: Q_GENERAL }, { think: async () => body })).content[0].text;
  assert.equal(mcp.includes("(scanned)"), false);
  assert.equal(mcp.includes(ANSWER_NOTICE), false);
  assert.match(mcp, /OCR text, verify key details/);
  assert.equal(digest(beforeFinalInvitation(beforeMissingLink(mcp))), PINNED.markedGeneralMcpAsk, "original remote MCP facts match the frozen bytes");

  const printed = await askCli(body);
  assert.equal(printed.includes("(scanned)"), false);
  assert.equal(printed.includes(ANSWER_NOTICE), false);
  assert.match(printed, /OCR text, verify key details/);
  assert.equal(digest(beforeFinalInvitation(printed, true)), PINNED.markedGeneralCli, "original CLI facts match the frozen bytes");

  const html = reportFor(body);
  assert.equal(html.includes("(scanned)"), false);
  assert.equal(html.includes(ANSWER_NOTICE), false);
  assert.ok(html.includes("OCR text, verify key details"));

  assert.equal(appRender.citationIsScanned(body.citations[0]), false);
  assert.equal(appRender.scannedEvidenceNotice(body), null);

  const local = await localMcpThink(body);
  assert.match(String(local.note), /^Carry the finalized answer intact/);
  assert.doesNotMatch(String(local.note), /scan|OCR/i, "the local MCP server adds no scanned relay note");
  assert.equal(Object.hasOwn(local.citations[0], "scanned"), false);
});

/* ------------------- end to end: real ingest, real SQL, real retrieval */

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations", "d1");

/**
 * The Worker store over node:sqlite with every shipped D1 migration applied,
 * built the way test/ocr.test.mjs builds it. D1 hands a RETURNING write its
 * rows and counts trigger writes in meta.changes; this does the same.
 */
function sqliteStore(extra = {}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).filter((name) => /^\d{4}_.+\.sql$/.test(name)).sort()) {
    for (const statement of splitStatements(readFileSync(join(MIGRATIONS, file), "utf-8"))) sqlite.exec(statement);
  }
  sqlite.exec(
    `INSERT INTO install_state (id, client_slug, product_version, schema_version, gate_version, installed_at, ring)
     VALUES (1, 'scanned-evidence-fixture', '0.0.0', 17, 0, '2026-01-01T00:00:00Z', 'test')`,
  );
  const write = (sql, params) => {
    if (!/\bRETURNING\b/i.test(sql)) {
      return { results: [], meta: { changes: Number(sqlite.prepare(sql).run(...params).changes || 0) } };
    }
    const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
    const results = sqlite.prepare(sql).all(...params);
    return { results, meta: { changes: sqlite.prepare("SELECT total_changes() AS n").get().n - before } };
  };
  const prepare = (sql) => {
    const shape = (params = []) => ({
      bind: (...next) => shape(next),
      all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
      first: async () => sqlite.prepare(sql).get(...params) ?? null,
      run: async () => write(sql, params),
      _sql: sql,
      _params: params,
    });
    return shape();
  };
  const env = {
    STORAGE: "d1",
    DB: {
      prepare,
      batch: async (statements) => {
        sqlite.exec("BEGIN");
        try {
          const out = statements.map((statement) => write(statement._sql, statement._params));
          sqlite.exec("COMMIT");
          return out;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      },
    },
    ...extra,
  };
  return { sqlite, env, store: storeFor(env) };
}

/**
 * The envelope a connector sends for an OCR'd file: the real assembleOcr()
 * text and provenance, promoted and stored the way connectors/google-drive.mjs
 * does it, with the receipt under metadata.ocr.
 */
function scannedEnvelope(sourceId, pages, { title = "Harbor Storage service contract", receipt = true } = {}) {
  const verdict = assembleOcr(
    pages.map((page, index) => (typeof page === "string"
      ? { page: index + 1, text: page }
      : { page: index + 1, ...page })),
    { totalPages: pages.length, model: "fixture-ocr-model" },
  );
  assert.equal(verdict.ok, true, JSON.stringify(verdict));
  const { text_source: textSource, text_reliable: textReliable } = verdict.provenance;
  return withFirstPartySourceProvenance({
    source_type: "drive",
    source_id: sourceId,
    title,
    content: verdict.text,
    text_source: textSource,
    text_reliable: textReliable,
    metadata: {
      extracted_as: "pdf",
      extraction_note: verdict.note,
      ...(receipt ? { ocr: verdict.provenance } : {}),
    },
  }, { textSource, textReliable });
}

test("end to end: the receipt ingest writes reaches retrieval, and only a clean passage counts", async () => {
  const { sqlite, store, env } = sqliteStore();
  await store.ingest(env, scannedEnvelope("scan-clean", [CONTRACT_PAGE]));
  await store.ingest(env, scannedEnvelope("scan-marked", [MARKED_CONTRACT_PAGE]));
  await store.ingest(env, scannedEnvelope("scan-unreadable-page", [LONG_CONTRACT_PAGE, PAGE_UNREADABLE]));
  // Distinct bytes: retrieval collapses identical copies from one source.
  await store.ingest(env, scannedEnvelope("scan-no-receipt", [`${CONTRACT_PAGE}\nFiled copy.`], { receipt: false }));
  await store.ingest(env, withFirstPartySourceProvenance({
    source_type: "drive", source_id: "native-copy", title: "Harbor Storage service contract",
    content: CONTRACT_PAGE, text_source: "native", text_reliable: true, metadata: { extracted_as: "pdf" },
  }, { textSource: "native", textReliable: true }));

  // The field names this rule reads are the ones ingest actually stored.
  const stored = Object.fromEntries(sqlite.prepare("SELECT source_id, text_source, meta FROM documents").all()
    .map((row) => [row.source_id, { text_source: row.text_source, ocr: JSON.parse(row.meta).ocr }]));
  assert.deepEqual(
    Object.fromEntries(Object.entries(stored).map(([id, row]) => [id, [row.text_source, row.ocr?.pages_unreadable]])),
    {
      "scan-clean": ["ocr", 0],
      "scan-marked": ["ocr", 0],
      "scan-unreadable-page": ["ocr_partial", 1],
      "scan-no-receipt": ["ocr", undefined],
      "native-copy": ["native", undefined],
    },
  );
  assert.equal(stored["scan-marked"].ocr.per_page[0].unreadable_marks, 1);

  const found = await store.search(env, { query: "Harbor Storage monthly storage fee", limit: 10 });
  const byRef = Object.fromEntries(found.results.map((row) => [row.ref_key, row]));
  assert.deepEqual(Object.keys(byRef).sort(),
    ["native-copy", "scan-clean", "scan-marked", "scan-no-receipt", "scan-unreadable-page"]);

  const clean = byRef["scan-clean"];
  assert.equal(clean.text_source, "ocr");
  assert.equal(clean.scanned, true, "a clean scan is flagged from its stored receipt");
  assert.equal(clean.authority?.scanned, true);
  assert.equal(clean.authority?.authoritative, true);

  assert.ok(byRef["scan-marked"].snippet.includes("[[UNREADABLE]]"));
  for (const ref of ["scan-marked", "scan-unreadable-page", "scan-no-receipt"]) {
    assert.equal(Object.hasOwn(byRef[ref], "scanned"), false, `${ref} is not flagged`);
    assert.equal(Object.hasOwn(byRef[ref].authority || {}, "scanned"), false, `${ref} authority is not a scan basis`);
    assert.equal(byRef[ref].authority?.authoritative, false, `${ref} is not proof`);
  }
  assert.equal(byRef["native-copy"].authority?.authoritative, true);
  assert.equal(Object.hasOwn(byRef["native-copy"], "scanned"), false);
  for (const row of found.results) {
    assert.equal(Object.hasOwn(row, evidenceAuthority.UNREADABLE_SOURCE_CHUNK || "_unreadable_source_chunk"), false,
      "no internal field reaches the public row");
  }
});

test("end to end: an excerpt cut from a marked chunk is judged by the whole chunk", async () => {
  // Two chunks per document. Keyword search finds the fee in chunk 0; the
  // semantic index returns chunk 1, and retrieval shows a bounded excerpt of
  // each. In the marked copy the mark sits in chunk 1 beyond its excerpt.
  // Sized with the real chunker: two 900-character chunks, the fee in chunk
  // 0, and the mark 651 characters into chunk 1, past its 400-character
  // excerpt. The query words appear in chunk 1 only through its title header.
  const clauses = (tag, count) => Array.from({ length: count }, (_, index) =>
    `Clause ${tag}${index + 1} covers inspection access and insurance for each unit.`).join(" ");
  const pageOne = `The monthly storage fee is $1,240, due on the first day of each month. ${clauses("a", 6)}`;
  const pageTwo = (mark) => `${clauses("b", 13)} Signed copy retained by the operator${mark}.`;
  const vectorIds = [];
  const { sqlite, store, env } = sqliteStore({
    CHUNK_SIZE: "900",
    CHUNK_OVERLAP: "0",
    AI: { run: async () => ({ data: [[0.1, 0.2, 0.3]] }) },
    VECTORIZE: {
      query: async () => ({ matches: vectorIds.map((id) => ({ id, score: 0.9 })) }),
      describe: async () => ({ vectorCount: 0, processedUpToMutation: null }),
    },
  });
  await store.ingest(env, scannedEnvelope("composed-clean", [pageOne, pageTwo("")]));
  await store.ingest(env, scannedEnvelope("composed-marked", [pageOne, pageTwo(" [[UNREADABLE]]")]));
  vectorIds.push("drive:composed-clean#1", "drive:composed-marked#1");

  const chunks = Object.fromEntries(sqlite.prepare("SELECT chunk_uid, text FROM chunks").all()
    .map((row) => [row.chunk_uid, row.text]));
  assert.equal(Object.keys(chunks).filter((id) => id.startsWith("drive:composed-marked#")).length, 2);
  assert.equal(chunks["drive:composed-marked#0"].includes("[[UNREADABLE]]"), false);
  assert.ok(chunks["drive:composed-marked#1"].includes("[[UNREADABLE]]"));
  assert.ok(chunks["drive:composed-marked#0"].includes("monthly storage fee"));

  const found = await store.search(env, { query: "monthly storage fee", limit: 10 });
  const byRef = Object.fromEntries(found.results.map((row) => [row.ref_key, row]));
  for (const ref of ["composed-clean", "composed-marked"]) {
    // The decision point: both documents were composed from two excerpts, and
    // the mark is not in what a reader sees.
    assert.match(byRef[ref]?.snippet || "", /Semantic excerpt from the same document/, ref);
    assert.equal(byRef[ref].snippet.includes("[[UNREADABLE]]"), ref === "composed-marked", ref);
  }
  assert.equal(byRef["composed-clean"].scanned, true, "composition alone does not cost a clean scan its flag");
  assert.equal(Object.hasOwn(byRef["composed-marked"], "scanned"), false,
    "the mark in the whole chunk counts even though the excerpt hides it");
  assert.equal(byRef["composed-marked"].authority?.authoritative, false);
});

test("verifier prose stays out of the owner reading and confidence", async () => {
  const reason = "the cited line does not state that figure";
  for (const supported of [false, true]) {
    const { body } = await think({
      rows: [taxReturnRow("ocr")],
      answer: A_TAX,
      verdict: { supported, complete: false, evidence: supported ? [1] : [], reason },
    }, Q_TAX);
    assertDocumentAnswer(body, { provisional: true, empty: !body.results?.length });
    assert.ok(!body.answer.includes(reason), "owner answer excludes verifier wording");
    assert.ok(!JSON.stringify(body.confidence).includes(reason), "confidence excludes verifier wording");
    assert.equal(Object.hasOwn(body.evidence_gate, "reason_code"), false);
  }
});
