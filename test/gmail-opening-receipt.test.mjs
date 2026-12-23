import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cmdIngestRemote, credentialScannerFingerprint, postSourceReceipt } from "../brain.mjs";
import { gmailPolicyFingerprint } from "../connectors/gmail.mjs";
import { loadState, saveState } from "../ingest/run.mjs";
import { recordUnreadInput } from "../ingest/unread-inputs.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { withFirstPartySourceProvenance } from "../worker/src/lib/provenance-receipt.js";

const origin = "https://brain.invalid";
const receiptRoute = "/api/admin/brain/source-receipt";
const unread = { version: 1, count: 1, reasons: { attachment: 1 }, retrying: 0, review: 1 };

test("the Worker echoes normalized opening counts and rejects invalid counts before opening", async (t) => {
  const f = await createProductFixture();
  t.after(f.close);
  const open = { source: "gmail", kind: "gmail", status: "indexing", lane: "incremental" };
  const headers = { "X-Admin-Key": f.env.ADMIN_KEY };
  const supplied = { review: 2, retrying: 0, reasons: { attachment: 1, scan: 1 }, count: 2, version: 1 };
  const invalid = await f.post(receiptRoute, {
    ...open, run_id: "invalid-summary", unread_inputs: { ...supplied, count: 3 },
  }, headers);
  assert.equal(invalid.status, 400);
  assert.equal(f.first("SELECT COUNT(*) AS count FROM sync_runs").count, 0);

  const res = await f.post(receiptRoute, { ...open, run_id: "valid-summary", unread_inputs: supplied }, headers);
  assert.equal(res.status, 200);
  const result = (await res.json()).unread_inputs;
  const canonical = { version: 1, count: 2, reasons: { scan: 1, attachment: 1 }, retrying: 0, review: 2 };
  assert.equal(JSON.stringify(result), JSON.stringify(canonical));
});

async function gmailRun(t, { unreadId, openingFault } = {}) {
  const f = await createProductFixture({ env: { CREDENTIAL_SCANNER: "off" } });
  t.after(f.close);
  const root = mkdtempSync(join(tmpdir(), "gmail-opening-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "manifest.json");
  const statePath = join(root, ".brain-ingest-gmail.json");
  const manifest = {
    brain: { domain: "brain.invalid" }, corpora: { gmail: {} },
    safety: { credential_scanner: { enabled: false }, ocr: { enabled: false } },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const scanner = credentialScannerFingerprint(false);
  const checkpoint = {
    version: 1, done: {}, skipped: {}, history_id: "100",
    credential_scanner_fingerprint: scanner,
    gmail_policy_fingerprint: gmailPolicyFingerprint({ credentialScannerFingerprint: scanner, since: null }),
  };
  if (openingFault) recordUnreadInput(checkpoint, `gmail:${unreadId}`, "revision", { unread: { reason: "attachment", attachments: 1 } });
  saveState(statePath, checkpoint);
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const receipts = [], providerReads = [], batches = [];
  t.mock.method(globalThis, "fetch", async (target, init) => {
    const req = new Request(target, init);
    const url = new URL(req.url);
    assert.equal(url.origin, origin);
    const payload = req.method === "POST" ? await req.clone().json() : null;
    const res = await f.worker.fetch(req, f.env, {});
    if (url.pathname === "/api/admin/brain/ingest/batch") {
      const body = await res.clone().json();
      batches.push({ ids: payload.docs.map(doc => doc.source_id), failed: body.failed, results: body.results });
    }
    if (url.pathname !== receiptRoute) return res;
    assert.equal(res.status, 200);
    const body = await res.clone().json();
    receipts.push({ payload, body });
    if (openingFault && payload.status === "indexing") {
      const row = f.first("SELECT finished_at, metrics_version FROM sync_runs WHERE run_id=?", payload.run_id);
      assert.equal(row.finished_at, null);
      assert.equal(row.metrics_version, 0);
      return openingFault(body);
    }
    return res;
  });
  const provider = { ids: ["mail-a", "mail-b", "mail-c"], unreliableId: null };
  const options = {
    resolveBaseUrl: async () => origin,
    resolveAdminKey: () => f.env.ADMIN_KEY,
    getAccessToken: async () => assert.fail("unexpected token request"),
    withSourceIngestLock: async (_settings, run) => run({ assertOwned() {} }),
    ingestRetrySleep: async () => {},
    postSourceReceipt: (base, key, receipt, request, retry) =>
      postSourceReceipt(base, key, receipt, request, { ...retry, attempts: 1 }),
    listStoredSourceFamilies: async ({ uids = [] }) => new Set(uids.filter(uid =>
      f.first("SELECT 1 FROM documents WHERE doc_uid=?", uid))),
    listOwnerRemovedFamilies: async () => new Set(),
    gmail: {
      async listHistory() {
        providerReads.push("history");
        return { ids: provider.ids, deletedIds: [], historyId: "101", hasMore: false, removal_causes: {} };
      },
      async messagePolicy() { return { allowed: true }; },
      async toEnvelope(_token, id, { attachmentBudget }) {
        providerReads.push(id);
        return {
          version: "revision",
          // The real connector names the file as waiting in the body read and reports
          // the unread file only in the file read that follows.
          ...(id === unreadId ? attachmentBudget.defer
            ? { attachments: [{ mime_part_path: "1.2", status: "waiting" }] }
            : { attachments: [{ mime_part_path: "1.2", status: "scan_only" }], unread: { reason: "attachment", attachments: 1 } } : {}),
          envelope: withFirstPartySourceProvenance({
            source_type: "gmail", source_id: id, content: "Synthetic correspondence for the opening receipt test.",
            occurred_at: "2026-12-01T00:00:00.000Z", date_source: "gmail_internal_date",
            date_reliable: true, text_source: "native", text_reliable: id !== provider.unreliableId,
          }),
        };
      },
    },
  };
  return {
    ...f, receipts, provider, providerReads, batches, state: () => loadState(statePath),
    save: state => saveState(statePath, state),
    run: () => cmdIngestRemote(manifest, manifestPath, { from: "gmail" }, options),
  };
}

test("Gmail keeps the stronger stored text, clears its old retry, and still creates new mail", async (t) => {
  const f = await gmailRun(t);
  const id = "mail-a";
  const uid = `gmail:${id}`;
  const original = "Previously recorded reliable synthetic correspondence with different text.";
  const headers = { "X-Admin-Key": f.env.ADMIN_KEY };
  assert.equal((await f.post("/api/admin/brain/source-register", { source: "gmail", kind: "gmail" }, headers)).status, 200);
  const seeded = await f.post("/api/admin/brain/ingest/batch", {
    docs: [withFirstPartySourceProvenance({
      source_type: "gmail", source_id: id, content: original, text_source: "native", text_reliable: true,
    })],
  }, headers);
  assert.equal((await seeded.json()).created, 1);
  const copy = () => f.first(`SELECT d.*, c.text FROM documents d JOIN chunks c ON c.doc_uid=d.doc_uid
    WHERE d.doc_uid=? AND c.chunk_ix=0`, uid);
  assert.equal(copy().text, original);
  const before = copy();
  f.save({ ...f.state(), skipped: { [uid]: "failed: a reingest cannot downgrade recorded text reliability" },
    gmail_retry: { [uid]: true }, gmail_entry_failures: { [uid]: { version: 1, class: "store_unconfirmed" } } });
  f.provider.ids = ["mail-b"];
  f.provider.unreliableId = id;

  const first = await f.run();
  assert.deepEqual(f.batches.map(batch => batch.ids), [[id], ["mail-b"]]);
  assert.equal(f.batches[0].failed, 1, "the installed Worker still protects the better copy");
  assert.equal(f.batches[0].results[0].error, "a reingest cannot downgrade recorded text reliability");
  assert.equal(first.created, 1);
  assert.equal(first.unchanged, 1);
  assert.equal(first.held_for_retry, 0);
  assert.equal(first.complete, true);
  assert.equal(f.receipts.at(-1).payload.status, "ready");
  assert.equal(f.receipts.at(-1).payload.docs_failed, 0);
  assert.equal(f.receipts.at(-1).payload.docs_unchanged, 1);
  assert.equal(f.state().gmail_entry_failures, undefined);
  assert.equal(f.state().gmail_retry, undefined);
  assert.deepEqual(f.state().skipped, {});
  assert.equal(f.state().gmail_accepted_parts[uid].parts[0].content_hash, before.content_hash);
  assert.deepEqual(copy(), before);
  assert.ok(f.first("SELECT 1 FROM documents WHERE doc_uid='gmail:mail-b'"));

  f.provider.ids = [];
  const second = await f.run();
  assert.equal(second.complete, true);
  assert.equal(f.batches.length, 2, "the next quiet window sends no retry");
  assert.equal(f.providerReads.filter(read => read === id).length, 1);
  assert.deepEqual(copy(), before);
});

test("Gmail resumes store_unconfirmed work with positive unread coverage", async (t) => {
  const f = await gmailRun(t, { unreadId: "mail-a" });
  f.raw(`CREATE TRIGGER fixture_fail_gmail_stage BEFORE INSERT ON documents
    WHEN NEW.source_id IN ('mail-a', 'mail-b')
    BEGIN SELECT RAISE(ABORT, 'synthetic document staging failure'); END`);
  await assert.rejects(f.run(), { supportCode: "INGEST_FAILED" });
  assert.deepEqual(f.receipts.at(-1).body.unread_inputs, unread);
  assert.equal(f.batches.reduce((failed, batch) => failed + batch.failed, 0), 2);
  assert.deepEqual(Object.keys(f.state().gmail_retry).sort(), ["gmail:mail-a", "gmail:mail-b"]);
  for (const id of ["mail-a", "mail-b"]) assert.equal(f.state().gmail_entry_failures[`gmail:${id}`].class, "store_unconfirmed");
  assert.equal(f.state().unread_inputs.items["gmail:mail-a"].reason, "attachment");

  f.raw("DROP TRIGGER fixture_fail_gmail_stage");
  f.provider.ids = [];
  const before = f.batches.length;
  const result = await f.run();
  assert.deepEqual(f.batches.slice(before).flatMap(batch => batch.ids).sort(), ["mail-a", "mail-b"]);
  assert.equal(result.held_for_retry, 0);
  assert.equal(f.state().gmail_retry, undefined);
  assert.equal(f.state().gmail_entry_failures, undefined);
  assert.equal(f.state().history_id, "101");
  assert.deepEqual(f.receipts[2].body.unread_inputs, unread);
  assert.deepEqual(result.unread_inputs, unread);
  assert.equal(f.receipts.at(-1).payload.complete_sweep, false);
  assert.equal(f.first("SELECT COUNT(*) AS count FROM sync_runs WHERE finished_at IS NOT NULL AND metrics_version=1").count, 2);
  assert.equal(f.first("SELECT COUNT(*) AS count FROM sync_runs WHERE finished_at IS NULL").count, 0);
});

for (const [label, fault] of [
  ["mismatched", (body) => Response.json({ ...body, unread_inputs: { ...unread, reasons: { scan: 1 } } })],
  ["missing", ({ unread_inputs, ...body }) => Response.json(body)],
  ["lost", () => { throw new Error("synthetic lost opening response"); }],
]) {
  test(`Gmail fails closed and measures the run after a ${label} opening acknowledgement`, async (t) => {
    const f = await gmailRun(t, { unreadId: "mail-a", openingFault: fault });
    const before = f.state();
    await assert.rejects(f.run(), { supportCode: "INGEST_FAILED" });
    assert.deepEqual(f.providerReads, []);
    assert.deepEqual(f.batches, []);
    assert.deepEqual(f.state(), before);
    const [open, terminal] = f.receipts.map(receipt => receipt.payload);
    assert.equal(open.status, "indexing");
    assert.equal(terminal.status, "error");
    assert.equal(terminal.run_id, open.run_id);
    const row = f.first("SELECT finished_at, metrics_version, error, failure_evidence, docs_failed FROM sync_runs");
    assert.ok(row.finished_at);
    assert.equal(row.metrics_version, 1);
    assert.equal(row.error, label === "lost" ? "NETWORK_UNREACHABLE" : "INGEST_FAILED");
    assert.equal(row.docs_failed, 0);
    assert.equal(JSON.parse(row.failure_evidence).cursor_preservation, "present_preserved");
  });
}

test("Gmail proceeds with the unchanged no-unread opening response", async (t) => {
  const f = await gmailRun(t);
  const result = await f.run();
  assert.ok(f.providerReads.includes("history"));
  assert.deepEqual(Object.keys(f.receipts[0].body), ["source", "kind", "status", "run_id", "lane", "started_at"]);
  assert.equal(result.created, 3);
  assert.equal(f.receipts.at(-1).payload.status, "ready");
  assert.ok(f.first("SELECT finished_at FROM sync_runs").finished_at);
});
