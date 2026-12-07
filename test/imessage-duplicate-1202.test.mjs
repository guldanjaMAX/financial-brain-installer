import { PREVIOUS_VERSION } from './helpers/package-version.mjs';
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as imessage from "../connectors/imessage.mjs";
import { MessageSessionizer } from "../ingest/message-session.mjs";
import { cmdIngest, cmdIngestImessage, validateBatchReceipt } from "../brain.mjs";
import { readImessageCaptureProof } from "../operations/imessage-capture-proof.mjs";
import { repairImessageCapture } from "../operations/imessage-capture-repair.mjs";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const ns = iso => (Date.parse(iso) - Date.UTC(2001, 0, 1)) * 1e6;
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "imessage-duplicate-"));
  const manifestPath = join(root, "brain.manifest.json"), statePath = join(root, ".brain-ingest-imessage.json");
  const dbPath = join(root, "synthetic.db"), db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid, text, attributedBody, date, is_from_me, handle_id);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id, service);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid, display_name);
    CREATE TABLE chat_message_join (chat_id, message_id);
    CREATE TABLE chat_handle_join (chat_id, handle_id);
    CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, filename);
    CREATE TABLE message_attachment_join (message_id, attachment_id);
    INSERT INTO handle VALUES (1,'synthetic-a','iMessage'), (2,'synthetic-b','iMessage'), (3,'synthetic-c','iMessage');
    INSERT INTO chat VALUES (1,'synthetic-group','Conversation'), (2,'synthetic-other','Conversation');
    INSERT INTO chat_handle_join VALUES (1,1), (1,2), (1,3);
  `);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const add = (rowid, guid, text = "Synthetic purchase -$12.03", date = "2026-12-01T10:00:00Z") => {
    db.prepare("INSERT INTO message VALUES (?, ?, ?, NULL, ?, 0, 1)").run(rowid, guid, text, ns(date));
    db.prepare("INSERT INTO chat_message_join VALUES (1, ?)").run(rowid);
  };
  const sent = [], batches = [], receipts = [];
  const send = async docs => {
    batches.push(docs);
    assert.equal(new Set(docs.map(doc => doc.source_id)).size, docs.length, "send boundary received duplicate identities");
    sent.push(...docs);
    return { acceptedSourceIds: docs.map(doc => doc.source_id) };
  };
  const capture = extra => imessage.captureOnce({ chatDbPath: dbPath, statePath, now: () => NOW, sendEnvelopes: send, ...extra });
  const manifest = { manifest_version: 1, client: { slug: "synthetic", display_name: "Owner", timezone: "UTC" },
    brain: { version: PREVIOUS_VERSION, domain: "brain.example.invalid", worker_name: "synthetic" },
    corpora: { imessage: { enabled: true } }, operations: {} };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const options = { platform: "darwin", resolveAdminKey: () => "synthetic", resolveBaseUrl: () => "https://brain.example.invalid",
    postSourceReceipt: async (_base, _key, receipt) => receipts.push(receipt), listStoredSourceFamilies: async () => new Set(),
    withBrainLifecycleLock: (_options, task) => task({ assertOwned() {} }),
    imessage: { ...imessage, defaultChatDbPath: () => dbPath, captureOnce: opts => capture({ ...opts }) },
    requestIngestBatch: async ({ docs }) => {
      await send(docs);
      return { res: { ok: true, status: 200 }, raw: JSON.stringify({ results: docs.map(doc => ({ source_id: doc.source_id, status: "created" })) }) };
    } };
  return { root, db, dbPath, statePath, manifestPath, manifest, add, sent, batches, receipts, send, capture, options };
}

function savedSession(f, thread, body) {
  const sessionizer = new MessageSessionizer();
  sessionizer.push({ ...imessage.rowToSessionRow(imessage.fetchMessagesSince(f.db, 0, 1)[0]), thread_id: thread, body });
  return sessionizer.snapshot()[0];
}

for (const shape of ["group with several handles", "message with two attachments"]) {
  test(`IMSGDUP: ${shape} and overlapping saved windows send the most complete identity once`, async t => {
    const f = fixture(t);
    f.add(1, "synthetic-guid");
    if (shape.startsWith("group")) f.db.exec("INSERT INTO chat_message_join VALUES (2,1), (2,1)");
    else f.db.exec("INSERT INTO attachment VALUES (1,'synthetic-a'), (2,'synthetic-b'); INSERT INTO message_attachment_join VALUES (1,1),(1,2)");
    const rows = imessage.fetchMessagesSince(f.db, 0, 10);
    assert.equal(rows.length, 1, "the real SQL page must be reached and contain one message");
    assert.equal(rows[0].chat_n_handles, 3);
    const complete = savedSession(f, "synthetic-group", "Synthetic complete purchase -$12.03 and context");
    const short = savedSession(f, "legacy-alias", "Synthetic purchase -$12.03");
    imessage.saveCaptureState(f.statePath, { version: 1, last_rowid: 1, sessionizer: [complete, short], stored_history_checked: true });
    const result = await f.capture();
    assert.equal(f.batches.length, 1, "the send decision must be reached");
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].content, /complete purchase/);
    assert.equal(result.documents_sent, 1);
    assert.equal(result.history_held, true, "conflicting old windows cannot certify historical coverage");
    assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 1);
    await f.capture();
    assert.equal(f.sent.length, 1, "the acknowledged rerun must stay quiet");
  });
}

test("IMSGDUP: a GUID repeated across real SQLite pages contributes its amount once", async t => {
  const f = fixture(t);
  f.add(1, "synthetic-repeat"); f.add(2, "synthetic-repeat");
  f.add(3, "synthetic-next", "Synthetic later note", "2026-12-01T10:01:00Z");
  const first = await f.capture({ pageSize: 1, maxRows: 1, now: () => Date.parse("2026-12-01T10:02:00Z") });
  assert.equal(first.rows_seen, 1);
  assert.equal(imessage.loadCaptureState(f.statePath).sessionizer.length, 1, "the open-session checkpoint must be reached");
  const result = await f.capture({ pageSize: 1 });
  assert.equal(result.rows_seen, 2);
  assert.equal(f.batches.length, 1, "the send decision must be reached");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].metadata.message_count, 2);
  assert.equal(f.sent[0].content.split("-$12.03").length - 1, 1);
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 3);
});

test("IMSGDUP: conflicting GUID revisions keep a visible hold while newer work advances", async t => {
  const f = fixture(t);
  f.add(1, "synthetic-repeat"); f.add(2, "synthetic-repeat", "Synthetic edited purchase -$99.99");
  f.add(3, "synthetic-next", "Synthetic later note");
  const result = await f.capture({ pageSize: 1 });
  assert.ok(f.sent.length > 0 && result.rows_seen === 3, "the forward capture decision must be reached");
  assert.equal(result.history_held, true);
  assert.ok(result.history_gaps > 0);
  assert.equal(result.delivered_through, null);
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 3);
});

test("IMSGDUP: the CLI dedupes the whole dispatch before split and batch boundaries", async t => {
  const f = fixture(t); f.add(1, "synthetic-duplicate");
  const session = savedSession(f, "synthetic-group", "Synthetic full body");
  const { sessionEnvelope } = await import("../ingest/message-session.mjs");
  const doc = sessionEnvelope(session), partial = { ...doc, content: "Synthetic partial" };
  f.options.imessage.captureOnce = async opts => {
    await opts.sendEnvelopes([partial, ...Array.from({ length: 51 }, (_, i) => ({ ...doc, source_id: `synthetic-${i}` })), doc]);
    return { rows_seen: 1, rows_pushed: 1, rows_skipped: { no_guid: 0, no_timestamp: 0, no_text: 0 }, pages: 1,
      documents_sent: 52, sessions_open: 0, watermark: 1, started_watermark: 0, caught_up: true };
  };
  await cmdIngestImessage(f.manifest, f.manifestPath, {}, f.options);
  assert.ok(f.batches.length >= 2, "the real batching decision must be reached");
  assert.equal(f.sent.length, 52);
  assert.equal(f.sent.filter(d => d.source_id === doc.source_id).length, 1);
  assert.equal(f.sent.find(d => d.source_id === doc.source_id).content, doc.content);
});

for (const [failure, reason] of [
  ["http", "capture_http_503"], ["json", "capture_response_invalid"],
  ["receipt", "capture_receipt_invalid"], ["document", "capture_document_failed"], ["transport", "capture_transport_failed"],
]) {
  test(`IMSGDUP: scheduled ${failure} failure records its code and preserves the checkpoint`, async t => {
    const f = fixture(t); f.add(1, "synthetic-guid");
    imessage.saveCaptureState(f.statePath, { version: 1, last_rowid: 0, sessionizer: [], stored_history_checked: true });
    const before = readFileSync(f.statePath, "utf8"); let calls = 0;
    f.options.requestIngestBatch = async ({ docs }) => {
      calls++;
      if (failure === "transport") throw new Error("synthetic private transport detail");
      return { res: { ok: failure !== "http", status: failure === "http" ? 503 : 200 },
        raw: failure === "json" ? "synthetic private response" : JSON.stringify({ results: failure === "receipt" ? [] :
          docs.map(d => ({ source_id: d.source_id, status: failure === "document" ? "failed" : "created", error: "synthetic private failure" })) }) };
    };
    await assert.rejects(() => cmdIngest(f.manifestPath, { ...f.options, flags: { from: "imessage", "scheduled-capture": true } }));
    assert.equal(calls, 1, "the batch failure decision must be reached");
    const proof = readImessageCaptureProof(f.manifestPath);
    assert.equal(proof.reason, reason);
    assert.equal(proof.complete, false);
    assert.doesNotMatch(JSON.stringify(proof), /synthetic private|synthetic-guid/);
    assert.equal(f.receipts.at(-1).error, reason);
    assert.equal(readFileSync(f.statePath, "utf8"), before);
  });
}

test("IMSGDUP: repair preserves a recognized capture failure and rejects arbitrary reasons", async () => {
  for (const [proofReason, expected] of [["capture_http_503", "capture_http_503"], ["capture_receipt_invalid", "capture_receipt_invalid"],
    ["synthetic private detail", "capture_unverified"]]) {
    let runs = 0;
    const result = await repairImessageCapture({ platform: "darwin", manifestPath: "unused.json",
      manifest: { corpora: { imessage: { enabled: true } } } }, {
      reserve: () => ({ assertOwned() {}, release() {} }), fence: () => null, optedIn: () => true,
      inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }), readWatermark: () => 0,
      run: () => { runs++; return { complete: false, reason: proofReason }; },
    });
    assert.equal(runs, 1, "scheduled proof must be consumed");
    assert.equal(result.reason, expected);
  }
});

test("IMSGDUP: duplicate receipt validation stays strict", () => {
  assert.throws(() => validateBatchReceipt({ results: [] }, ["same", "same"].map(source_id => ({ envelope: { source_id } }))), /duplicate source_id/);
});

test("IMSGDUP: selection is order independent and never replaces an accepted complete page with a shorter copy", async () => {
  const { dedupeImessageEnvelopes } = await import("../connectors/imessage-documents.mjs");
  const full = { source_id: "synthetic-id", content: "Synthetic complete window", metadata: { message_count: 2 } };
  const short = { source_id: "synthetic-id", content: "Synthetic short", metadata: { message_count: 1 } };
  assert.deepEqual(dedupeImessageEnvelopes([full, short]).envelopes, [full]);
  assert.deepEqual(dedupeImessageEnvelopes([short, full]).envelopes, [full]);
  const equal = { ...full, content: "Synthetic different bytes" };
  assert.deepEqual(dedupeImessageEnvelopes([full, equal]).envelopes, dedupeImessageEnvelopes([equal, full]).envelopes);
  const seen = new Map();
  assert.equal(dedupeImessageEnvelopes([full], { seen }).envelopes.length, 1);
  const repeat = dedupeImessageEnvelopes([short], { seen });
  assert.equal(repeat.duplicates, 1);
  assert.equal(repeat.envelopes.length, 0);
  assert.equal(repeat.conflicts.size, 1);
  assert.doesNotMatch(JSON.stringify([...seen.values()]), /Synthetic/);
});

test("IMSGDUP: selecting before oversize splitting avoids mixed revision part families", async t => {
  const f = fixture(t); f.add(1, "synthetic-split");
  const { sessionEnvelope } = await import("../ingest/message-session.mjs");
  const doc = sessionEnvelope(savedSession(f, "synthetic-group", "Synthetic line"));
  const full = { ...doc, content: "x".repeat(400_001) }, partial = { ...doc, content: "x".repeat(400_000) };
  f.options.imessage.captureOnce = async opts => {
    await opts.sendEnvelopes([partial, full]);
    return { rows_seen: 1, rows_pushed: 1, rows_skipped: { no_guid: 0, no_timestamp: 0, no_text: 0 }, pages: 1,
      documents_sent: 1, sessions_open: 0, watermark: 1, started_watermark: 0, caught_up: true };
  };
  await cmdIngestImessage(f.manifest, f.manifestPath, {}, f.options);
  assert.ok(f.batches.length > 0, "the real split and send path must be reached");
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent.map(d => d.source_id), ["synthetic-split#part1of2", "synthetic-split#part2of2"]);
  assert.equal(f.sent.map(d => d.content).join(""), full.content);
});

test("IMSGDUP: a corrupt scheduled checkpoint has a content-free specific reason", async t => {
  const f = fixture(t); f.add(1, "synthetic-checkpoint");
  writeFileSync(f.statePath, "synthetic corrupt checkpoint");
  await assert.rejects(() => cmdIngest(f.manifestPath, { ...f.options, flags: { from: "imessage", "scheduled-capture": true } }));
  assert.equal(f.receipts.length, 2, "the capture failure receipt must be reached");
  assert.equal(f.batches.length, 0);
  assert.equal(readImessageCaptureProof(f.manifestPath).reason, "capture_checkpoint_unreadable");
  assert.equal(readFileSync(f.statePath, "utf8"), "synthetic corrupt checkpoint");
});

test("IMSGDUP: a repaired queued row cannot also be appended inside the forward page", async t => {
  const f = fixture(t); f.add(1, "   ");
  assert.equal((await f.capture()).pending_rows, 1);
  f.db.exec("UPDATE message SET guid='synthetic-repaired' WHERE ROWID=1");
  f.add(2, "synthetic-base", "Synthetic unrelated note");
  f.add(3, "synthetic-repaired");
  const result = await f.capture({ pageSize: 1 });
  assert.equal(result.pending_rows, 0);
  assert.ok(f.batches.length > 0 && result.rows_seen === 2, "both the retry and forward decisions must be reached");
  assert.equal(f.sent.map(d => d.content).join("\n").split("-$12.03").length - 1, 1);
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 3);
});

test("IMSGDUP: duplicate conflict holds survive the real CLI receipt and a quiet rerun", async t => {
  const f = fixture(t); f.add(1, "synthetic-conflict");
  const complete = savedSession(f, "synthetic-group", "Synthetic complete window");
  const short = savedSession(f, "legacy-alias", "Synthetic partial");
  imessage.saveCaptureState(f.statePath, { version: 1, last_rowid: 1, sessionizer: [short, complete],
    row_checks: {}, stored_history_checked: true });
  await cmdIngestImessage(f.manifest, f.manifestPath, {}, f.options);
  assert.equal(f.sent.length, 1, "the deduped batch must be accepted");
  const { sourceCoverageFromEvidence } = await import("../worker/src/lib/source-coverage.js");
  for (let tick = 0; tick < 2; tick++) {
    const latest = f.receipts.at(-1);
    assert.equal(latest.complete_sweep, false);
    assert.ok(latest.docs_refused > 0);
    assert.match(latest.refusal_reason, /unresolved rows or earlier history/);
    const coverage = sourceCoverageFromEvidence({ kind: "imessage", state: "ok", documents: 1,
      last_complete_sweep_at: "2026-12-01T11:00:00Z" }, { latestRun: { ...latest,
        finished_at: "2026-12-02T12:00:00Z", outcome: "partial", metrics_version: 1 } });
    assert.equal(coverage.history.state, "needs_attention");
    if (tick === 0) await cmdIngestImessage(f.manifest, f.manifestPath, {}, f.options);
  }
  assert.equal(f.sent.length, 1);
});
