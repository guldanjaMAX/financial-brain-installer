import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { credentialRefusalOf } from "../brain.mjs";
import { toEnvelope } from "../connectors/gmail.mjs";
import { fixture } from "./helpers/gmail-batch-fixture.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";

const NOW = Date.parse("2026-12-01T03:11:00.000Z");
const refusedId = "refused-entry";
const ordinary = "Ordinary synthetic correspondence for the offline Gmail receipt test.";
const json = (body, status = 200, headers) => Response.json(body, { status, headers });

function refusal(f, { healthy = true } = {}) {
  const body = ["PRIVATE-CONTENT-SENTINEL", ["sk", "proj", "A7".repeat(20)].join("-")].join(" ");
  assert.ok(credentialRefusalOf({ content: body }), "the actual credential-safety decision is reached");
  f.ids = [refusedId, ...(healthy ? ["healthy-entry"] : [])];
  f.content = id => id === refusedId ? body : ordinary;
}

async function persist(product, f) {
  for (const receipt of f.receipts) {
    const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
    assert.equal(response.status, 200, "the actual Worker route must accept the actual CLI receipt");
  }
  const receipt = f.receipts.at(-1);
  const row = product.first("SELECT * FROM sync_runs WHERE run_id=?", receipt.run_id);
  assert.ok(row, "the terminal receipt reached the real SQL write");
  return row;
}

for (const more of [false, true]) for (const setAside of [false, true]) {
  test(`safety refusal stays OK through CLI and Worker: more=${more}, set-aside=${setAside}`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const product = await createProductFixture();
    t.after(() => product.close());
    await fixture(async f => {
      refusal(f);
      f.hasMore = more;
      if (setAside) {
        f.ids.push("malformed-entry");
        f.customEnvelope = (id, options, readOptions) => id === "malformed-entry"
          ? toEnvelope(async () => "synthetic", id, options, readOptions)
          : { version: "revision", envelope: { source_type: "gmail", source_id: id,
            title: "Synthetic correspondence", content: f.content(id) } };
        f.providerFetch = () => json({ raw: "%%%%", labelIds: ["INBOX"] });
      }
      const run = await f.once();
      assert.equal(f.historyReads, 1, "the real provider-window boundary was reached");
      assert.ok(f.reads.includes(refusedId), "the refused body was actually read and scanned");
      assert.ok(f.calls.flat().includes("healthy-entry"), "healthy mail reached the actual writer");
      if (setAside) assert.ok(f.reads.includes("malformed-entry"), "the real extraction decision was reached");
      const row = await persist(product, f);
      assert.ifError(run.error);
      assert.equal(run.receipt.status, "ready");
      assert.equal(row.error, null);
      assert.equal(row.docs_refused, 1);
      assert.equal(row.docs_failed, 0);
      assert.equal(row.docs_added, 1);
      assert.equal(row.walk_complete, more ? 0 : 1, "unread history must remain visible");
      assert.equal(run.receipt.provider_check_complete, !more);
      assert.equal(run.receipt.complete_sweep, false, "a safety hold never certifies complete history");
      assert.equal(run.state.history_id, "next");
      assert.equal(run.result.more_history, more);
      assert.equal(product.first("SELECT status FROM sources WHERE name='gmail'").status, "ready");
      assert.ok(run.state.gmail_refusals?.["gmail:" + refusedId]);
      assert.equal(f.stored.has("gmail:" + refusedId), false);
      assert.equal(f.forgotten, 0);
      assert.equal(JSON.stringify([run.receipt, run.state, run.output, [...f.remoteParts.values()]])
        .includes("PRIVATE-CONTENT-SENTINEL"), false, "refused content remains private");
      if (more) assert.match(run.receipt.detail, /catching up.*withheld_for_secrets=1/);
      if (setAside) assert.deepEqual(run.receipt.gmail_set_aside, { malformed_mime: 1 });
    });
  });
}

for (const more of [false, true]) test(`all-refused window remains OK without accepted work: more=${more}`, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const product = await createProductFixture();
  t.after(() => product.close());
  await fixture(async f => {
    refusal(f, { healthy: false });
    f.hasMore = more;
    const run = await f.once();
    assert.ok(f.reads.includes(refusedId));
    const row = await persist(product, f);
    assert.ifError(run.error);
    assert.equal(row.error, null);
    assert.equal(row.docs_added + row.docs_updated + row.docs_unchanged, 0);
    assert.equal(row.docs_refused, 1);
    assert.equal(row.docs_failed, 0);
    assert.equal(row.walk_complete, more ? 0 : 1);
    assert.equal(run.state.history_id, "next");
    assert.equal(f.calls.length, 0);
    assert.equal(f.forgotten, 0);
  });
});

for (const retained of [false, true]) test(`a progressing bounded saved-mail audit with a credential refusal: retained scanner review=${retained}`, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  const product = await createProductFixture();
  t.after(() => product.close());
  await fixture(async f => {
    refusal(f, { healthy: false });
    const state = f.state();
    if (retained) {
      f.stored.add("gmail:" + refusedId);
      state.done["gmail:" + refusedId] = "prior";
      state.credential_scanner_fingerprint = "old";
      state.gmail_owner_removals = { ["gmail:" + refusedId]: "blank_or_quality" };
      state.gmail_recovery = { version: 1, policy_fingerprint: state.gmail_policy_fingerprint,
        anchor_history_id: "prior", page_token: null, pages_completed: 2, complete: true,
        stage: "stored", page_cursor: null, awaiting_owner: true };
    }
    state.gmail_accepted_parts = {};
    const content_hash = createHash("sha256").update("chunk-v1:1500:300\0" + ordinary).digest("hex");
    for (let i = 0; i < 502; i++) {
      const id = "saved-" + String(i).padStart(3, "0");
      f.remoteParts.set(id, { source_id: id, content: ordinary });
      state.done["gmail:" + id] = "revision";
      state.gmail_accepted_parts["gmail:" + id] = { revision: "revision",
        policy_fingerprint: state.gmail_policy_fingerprint, geometry: { size: 1500, overlap: 300 },
        parts: [{ source_id: id, content_hash, chunk_count: 1 }] };
    }
    f.setState(state);
    let clock = 0;
    f.options = { ingestDeadlineAt: 3000, ingestNowMs: () => clock };
    f.partProof = () => { clock += 100; };
    const run = retained
      ? await f.once({ only: "gmail" }, { deferGmailRemovals: true, allowPartialRefresh: true })
      : await f.once();
    assert.ok(f.reads.includes(refusedId));
    assert.ok(f.partProofCalls.length > 0, "the real saved-mail proof boundary was reached");
    assert.ok(Object.keys(run.state.gmail_progress_recheck.verified).length > 0, "deferred proof made actual progress");
    const row = await persist(product, f);
    assert.ifError(run.error);
    assert.equal(run.receipt.status, retained ? "error" : "ready");
    assert.equal(row.error, retained ? "INGEST_FAILED" : null);
    assert.equal(row.docs_refused, 1);
    assert.equal(row.walk_complete, 0);
    assert.equal(run.receipt.complete_sweep, false);
    if (!retained) assert.equal(run.result.gmail_progress_deferred, true);
    if (retained) {
      assert.equal(run.state.credential_scanner_fingerprint, "old");
      assert.equal(run.state.gmail_recovery.awaiting_owner, true);
      assert.equal(run.state.gmail_owner_removals["gmail:" + refusedId], "blank_or_quality");
      assert.ok(f.stored.has("gmail:" + refusedId));
      assert.equal(run.receipt.provider_check_complete, false);
    } else assert.match(run.receipt.detail, /saved mail check pending/);
    assert.equal(f.forgotten, 0);
  });
});

for (const failure of ["fetch", "extraction", "storage", "auth", "quota"]) {
  test(`a credential refusal cannot hide a real ${failure} failure`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const product = await createProductFixture();
    t.after(() => product.close());
    await fixture(async f => {
      refusal(f);
      f.hasMore = true;
      let failuresReached = 0;
      if (failure === "storage") f.respond = docs => {
        failuresReached++;
        return json({ results: docs.map(doc => ({ source_id: doc.source_id, status: "failed", error: "synthetic write failure" })) });
      };
      else {
        if (failure === "quota") f.options = { gmailQuotaSleep: async () => {}, gmailQuotaRandom: () => 0.5 };
        f.customEnvelope = (id, options, readOptions) => {
          if (id === refusedId) return { version: "revision", envelope: { source_type: "gmail", source_id: id,
            title: "Synthetic correspondence", content: f.content(id) } };
          failuresReached++;
          if (failure === "fetch") throw new Error("synthetic fetch interruption");
          if (failure === "extraction") return { skip: { path: id, reason: "synthetic unresolved extraction" },
            retain_existing: true, cursor_blocking: true };
          return toEnvelope(async () => "synthetic", id, options, readOptions);
        };
        f.providerFetch = () => failure === "auth"
          ? json({ error: { errors: [{ reason: "authError" }] } }, 401)
          : json({ error: { errors: [{ reason: "quotaExceeded" }] } }, 429, { "Retry-After": "600" });
      }
      const run = await f.once();
      assert.ok(f.reads.includes(refusedId), "refusal decision was reached before the failing sibling");
      assert.ok(failuresReached > 0, "the actual failure decision was reached");
      const row = await persist(product, f);
      assert.equal(run.receipt.status, "error");
      assert.ok(row.error, "real failure stays durable and visible");
      assert.notEqual(run.receipt.complete_sweep, true);
      assert.notEqual(run.receipt.provider_check_complete, true);
      assert.equal(f.stored.has("gmail:" + refusedId), false);
      assert.equal(f.forgotten, 0);
    });
  });
}
