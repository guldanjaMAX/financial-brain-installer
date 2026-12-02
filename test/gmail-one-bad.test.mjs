import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { toEnvelope } from "../connectors/gmail.mjs";
import { ownerSourceRows } from "../operations/owner-checklist.mjs";
import { freshnessReport, sourceInventory } from "../worker/src/lib/store-d1.js";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { dailyFixture, fixture } from "./helpers/gmail-batch-fixture.mjs";

const badId = "synthetic-bad-message";
const hash = createHash("sha256").update(badId).digest("hex");
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const raw = text => Buffer.from(text).toString("base64url");
const healthy = raw("Subject: Synthetic mail\r\n\r\nOrdinary synthetic correspondence for the next Gmail refresh.");
const brokenAttachment = raw([
  "Subject: Synthetic mail", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="fixture"', "",
  "--fixture", "Content-Type: text/plain", "", "Ordinary invented body for the Gmail attachment test.",
  "--fixture", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="synthetic.pdf"',
  "Content-Transfer-Encoding: base64", "", "%%%%", "--fixture--", "",
].join("\r\n"));

function nativeBodies(f, badResponse) {
  f.customEnvelope = (id, options, readOptions) => toEnvelope(async () => "fixture", id, options, readOptions);
  f.providerFetch = url => new URL(url).pathname.endsWith("/" + badId) ? badResponse() :
    json({ raw: healthy, labelIds: ["INBOX"], historyId: "fixture-revision" });
}

for (const [code, response] of [
  ["malformed_mime", () => json({ raw: "%%%%", labelIds: ["INBOX"] })],
  ["message_oversize", () => json({ raw: raw("Subject: " + "x".repeat(257 * 1024)), labelIds: ["INBOX"] })],
  ["attachment_unreadable", () => json({ raw: brokenAttachment, labelIds: ["INBOX"] })],
  ["provider_4xx", () => json({ error: { errors: [{ reason: "badRequest" }] } }, 400)],
  ["provider_5xx", () => json({ error: { errors: [{ reason: "backendError" }] } }, 503)],
]) {
  test("Gmail isolates " + code + " and only commits the fully seen page", () => fixture(async f => {
    f.ids = ["good-before", badId, "good-after"];
    f.hasMore = true;
    nativeBodies(f, response);
    const first = await f.once();
    assert.ok(f.stored.has("gmail:good-before"));
    assert.ok(f.stored.has("gmail:good-after"), "mail after the failed message must reach storage");
    assert.ifError(first.error);
    assert.equal(first.state.history_id, "next");
    assert.equal(first.result.more_history, true);
    const record = first.state.gmail_set_aside?.[hash];
    assert.ok(record, "the exact failed message has a durable hashed record");
    assert.equal(record.failure_class, code);
    assert.ok(Number.isFinite(Date.parse(record.first_seen)));
    assert.equal(record.first_seen, record.last_seen);
    assert.equal(record.attempt_count, 1);
    assert.doesNotMatch(JSON.stringify(record), /synthetic-bad-message|Subject|synthetic.pdf/);
    f.ids = ["next-page-mail"];
    f.marker = "end";
    f.hasMore = false;
    const next = await f.once();
    assert.ifError(next.error);
    assert.ok(f.stored.has("gmail:next-page-mail"));
    assert.equal(next.state.history_id, "end");
    assert.equal(next.state.gmail_set_aside[hash].attempt_count, 1, "the next immediate run respects backoff");
    assert.equal(next.receipt.status, "ready");
    assert.equal(next.receipt.provider_check_complete, true);
    assert.equal(next.receipt.complete_sweep, false);
  }));
}

test("Gmail confirms daily freshness and publishes only a count and closed codes in the help note", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const headers = { "X-Admin-Key": product.env.ADMIN_KEY };
  const scheduled = await product.post("/api/admin/brain/source-expectation", {
    source: "gmail", kind: "gmail", expected_refresh_seconds: 86400,
  }, headers);
  assert.equal(scheduled.status, 200);
  await fixture(async f => {
    f.ids = [badId, "healthy"];
    nativeBodies(f, () => json({ error: { message: "synthetic message subject and sender" } }, 503));
    const fresh = () => freshnessReport(product.env);
    const daily = await dailyFixture(f, { now: Date.now() }, {
      confirmReceipts: async receipts => {
        for (const receipt of receipts) {
          const result = await product.post("/api/admin/brain/source-receipt", receipt, headers);
          assert.equal(result.status, 200);
        }
      },
      readFreshness: async () => {
        const row = (await sourceInventory(product.env)).rows[0];
        return row ? { gmail: { ...row.receipt, kind: row.kind } } : {};
      },
    });
    assert.equal(daily.sources[0].status, "complete");
    assert.equal(daily.sources[0].check_verified, true);
    assert.equal(daily.sources[0].gmail_set_aside_count, 1);
    const source = (await fresh()).sources[0];
    assert.equal(source.state, "ok");
    assert.equal(source.gmail_set_aside_count, 1);
    assert.deepEqual(source.gmail_set_aside_reasons, { provider_5xx: 1 });
    const note = ownerSourceRows([source]).join("\n");
    assert.match(note, /Gmail.*ok, 1 set aside.*provider_5xx/);
    assert.doesNotMatch(note, /synthetic|subject|sender|[a-f0-9]{64}/);
  });
});

test("Gmail writes failure evidence when a measured storage failure closes the run", () => fixture(async f => {
  f.ids = [badId, "healthy"];
  const accept = f.respond;
  f.respond = docs => docs[0].source_id === badId
    ? json({ results: [{ source_id: badId, status: "failed", error: "synthetic private error" }] })
    : accept(docs);
  const run = await f.once();
  assert.ok(f.stored.has("gmail:healthy"));
  assert.equal(run.receipt.status, "error");
  assert.equal(run.receipt.docs_failed, 1);
  assert.equal(run.receipt.failure_evidence?.operation_class, "gmail_ingest_batch");
  assert.equal(run.receipt.failure_evidence.http_status, 200);
  assert.equal(run.receipt.failure_evidence.provider_reason, null);
  assert.doesNotMatch(JSON.stringify(run.receipt), /synthetic private error/);
}));

test("a bad singleton page can advance after an independent read without consuming that message", () => fixture(async f => {
  f.ids = [badId];
  f.hasMore = true;
  f.messagePage = () => ({ ids: [badId, "still-unseen"], nextPageToken: null });
  nativeBodies(f, () => json({ error: { errors: [{ reason: "backendError" }] } }, 503));
  const first = await f.once();
  assert.ifError(first.error);
  assert.equal(first.state.history_id, "next");
  assert.equal(first.result.more_history, true);
  assert.ok(first.state.gmail_set_aside[hash]);
  assert.ok(!f.stored.has("gmail:still-unseen"), "a witness is not a history item or an acceptance receipt");
  f.ids = ["still-unseen"];
  f.marker = "end";
  f.hasMore = false;
  const second = await f.once();
  assert.ifError(second.error);
  assert.ok(f.stored.has("gmail:still-unseen"));
  assert.equal(second.state.history_id, "end");
}));

test("a window keeps unseen siblings pending even after a set-aside decision is durable", () => fixture(async f => {
  f.ids = [badId, "pending-sibling"];
  nativeBodies(f, () => json({ error: { errors: [{ reason: "backendError" }] } }, 503));
  f.ingestOverrides = { async *prefetch(ids, read) { yield await read(ids[0]); } };
  const partial = await f.once();
  assert.ifError(partial.error);
  assert.equal(partial.state.history_id, "prior");
  assert.equal(partial.state.gmail_set_aside[hash].attempt_count, 1);
  assert.deepEqual(partial.state.gmail_batch_window.remaining_ids, ["pending-sibling"]);
  assert.equal(partial.receipt.failure_evidence.operation_class, "gmail_coverage_check");
  assert.ok(!f.stored.has("gmail:pending-sibling"));
  f.ingestOverrides = {};
  const next = await f.once();
  assert.ifError(next.error);
  assert.equal(next.state.history_id, "next");
  assert.ok(f.stored.has("gmail:pending-sibling"));
}));

test("the Worker records sanitized evidence for legacy Gmail error receipts", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const response = await product.post("/api/admin/brain/source-receipt", {
    source: "gmail", kind: "gmail", status: "error", run_id: "legacy-run",
    issue_code: "INGEST_FAILED", detail: "synthetic unstructured details",
  }, { "X-Admin-Key": product.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const run = await product.env.DB.prepare("SELECT failure_evidence FROM sync_runs WHERE run_id='legacy-run'").first();
  const evidence = JSON.parse(run.failure_evidence);
  assert.equal(evidence.operation_class, "gmail_unknown");
  assert.equal(evidence.http_status, null);
  assert.equal(evidence.provider_reason, null);
  assert.doesNotMatch(run.failure_evidence, /synthetic/);
});

test("a provider precondition failure keeps the bookmark and reports the closed HTTP evidence", () => fixture(async f => {
  f.ids = ["good-before", badId, "pending"];
  nativeBodies(f, () => json({ error: { errors: [{ reason: "failedPrecondition" }] } }, 400));
  const run = await f.once();
  assert.ok(run.error);
  assert.ok(f.stored.has("gmail:good-before"));
  assert.ok(!f.stored.has("gmail:pending"));
  assert.equal(run.state.history_id, "prior");
  assert.equal(run.state.gmail_set_aside, undefined);
  assert.equal(run.receipt.failure_evidence.operation_class, "gmail_message_read");
  assert.equal(run.receipt.failure_evidence.http_status, 400);
  assert.equal(run.receipt.failure_evidence.provider_reason, "failed_precondition");
}));

test("a set-aside retry drains on empty history with increasing backoff and stops after the fifth attempt", () => fixture(async f => {
  const minuteMs = 60_000;
  let now = 10 * minuteMs;
  f.options = { ingestNowMs: () => now };
  f.ids = [badId, "healthy"];
  nativeBodies(f, () => json({ error: { errors: [{ reason: "backendError" }] } }, 503));
  let run = await f.once();
  assert.ifError(run.error);
  const firstSeen = run.state.gmail_set_aside[hash].first_seen;
  f.ids = [];
  for (const [attempt, waitMinutes] of [15, 30, 60, 120].entries()) {
    assert.equal(run.state.gmail_set_aside[hash].attempt_count, attempt + 1);
    const due = Date.parse(run.state.gmail_set_aside[hash].next_attempt_at);
    assert.equal(due - now, waitMinutes * minuteMs);
    now = due - 1;
    run = await f.once();
    assert.equal(run.state.gmail_set_aside[hash].attempt_count, attempt + 1);
    now = due;
    run = await f.once();
    assert.ifError(run.error);
    assert.equal(run.receipt.provider_check_complete, true);
    assert.equal(run.state.gmail_set_aside[hash].last_seen, new Date(now).toISOString());
    assert.equal(run.state.gmail_set_aside[hash].first_seen, firstSeen);
  }
  assert.equal(run.state.gmail_set_aside[hash].attempt_count, 5);
  assert.equal(run.state.gmail_set_aside[hash].next_attempt_at, null);
  assert.equal(run.state.gmail_set_aside_pending?.[hash], undefined);
  f.ids = [badId, "later-healthy"];
  f.marker = "end";
  now += 24 * 60 * minuteMs;
  run = await f.once();
  assert.ifError(run.error);
  assert.equal(run.state.history_id, "end");
  assert.equal(f.reads.filter(id => id === badId).length, 5);
  assert.ok(f.stored.has("gmail:later-healthy"));
  assert.deepEqual(run.receipt.gmail_set_aside, { provider_5xx: 1 });
}));

test("a failed checkpoint write keeps the bookmark and a later retry can clear the set-aside count", () => fixture(async f => {
  let now = 5000;
  f.options = { ingestNowMs: () => now };
  f.ids = [badId, "healthy"];
  nativeBodies(f, () => json({ raw: "%%%%", labelIds: ["INBOX"] }));
  f.beforeSave = state => {
    if (state.gmail_set_aside?.[hash]) throw new Error("synthetic checkpoint failure");
  };
  const failed = await f.once();
  assert.ok(failed.error);
  assert.equal(failed.state.history_id, "prior");
  assert.ok(failed.state.gmail_batch_window.remaining_ids.includes(badId));
  assert.equal(failed.state.gmail_set_aside, undefined);
  assert.equal(failed.receipt.status, "error");
  assert.equal(failed.receipt.failure_evidence.cursor_preservation, "present_preserved");
  f.beforeSave = null;
  const resumed = await f.once();
  assert.ifError(resumed.error);
  assert.ok(f.stored.has("gmail:healthy"));
  assert.equal(resumed.state.history_id, "next");
  f.ids = [];
  now = Date.parse(resumed.state.gmail_set_aside[hash].next_attempt_at);
  nativeBodies(f, () => json({ raw: healthy, labelIds: ["INBOX"], historyId: "fixture-revision" }));
  const recovered = await f.once();
  assert.ifError(recovered.error);
  assert.ok(f.stored.has("gmail:" + badId));
  assert.equal(recovered.state.gmail_set_aside, undefined);
  assert.deepEqual(recovered.receipt.gmail_set_aside, {});
}));
