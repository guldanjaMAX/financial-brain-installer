import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdUpdate } from "../brain.mjs";
import { fixture, dailyFixture, storeReadableGmail } from "./helpers/gmail-batch-fixture.mjs";
import { ownerSourceRows } from "../operations/owner-checklist.mjs";
import { listHistory, toEnvelope } from "../connectors/gmail.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { freshnessReport, sourceInventory } from "../worker/src/lib/store-d1.js";
import { revalidateIngestProgress } from "../operations/ingest-part-proof.mjs";

const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const raw = text => Buffer.from(text).toString("base64url");
const clock = () => ({ now: Date.now() });
function seedSavedMail(f, count) {
  const content = "Ordinary synthetic correspondence for saved mail proof.";
  const content_hash = createHash("sha256").update("chunk-v1:1500:300\0" + content).digest("hex");
  const state = f.state();
  state.gmail_accepted_parts = {};
  for (let i = 0; i < count; i++) {
    const id = "saved-" + String(i).padStart(3, "0");
    f.remoteParts.set(id, { source_id: id, content });
    state.done["gmail:" + id] = "revision";
    state.gmail_accepted_parts["gmail:" + id] = { revision: "revision", policy_fingerprint: state.gmail_policy_fingerprint,
      geometry: { size: 1500, overlap: 300 }, parts: [{ source_id: id, content_hash, chunk_count: 1 }] };
  }
  f.setState(state);
}

test("saved unreadable retries settle with a healthy sibling and keep stored mail", t => fixture(async f => {
  const product = await createProductFixture();
  t.after(() => product.close());
  f.ids = ["healthy"];
  const bodies = { empty: undefined, malformed: raw("X-Synthetic: " + "x".repeat(270_000) + "\r\n\r\n"), short: raw("\r\nx") };
  f.setState({ ...f.state(), gmail_retry: Object.fromEntries(Object.keys(bodies).map(id => [`gmail:${id}`, true])),
    gmail_entry_failures: { "gmail:empty": { version: 1, class: "source_read", reason: "synthetic" } } });
  f.stored.add("gmail:empty");
  f.providerFetch = url => json({ labelIds: ["INBOX"], raw: bodies[new URL(url).pathname.split("/").at(-1)] });
  f.customEnvelope = id => id === "healthy" ? { version: "revision", envelope: {
    source_type: "gmail", source_id: id, title: "Synthetic correspondence",
    content: "Ordinary synthetic correspondence for the offline refresh." } } : toEnvelope(async () => "synthetic", id);
  const current = clock();
  const daily = await dailyFixture(f, current, {
    async confirmReceipts(receipts) {
      for (const receipt of receipts) {
        const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
        assert.equal(response.status, 200);
      }
      if (f.stored.has("gmail:healthy")) storeReadableGmail(product, "healthy");
      product.raw("UPDATE sources SET expected_refresh_seconds=86400 WHERE name='gmail'");
      current.now = Date.now();
    },
    async readFreshness() {
      const inventory = await sourceInventory(product.env, { now: current.now });
      return Object.fromEntries(inventory.rows.map(row => [row.name, { ...row.receipt, kind: row.kind }]));
    },
  });
  assert.equal(daily.sources[0].status, "complete");
  assert.equal(daily.sources[0].check_verified, true);
  assert.equal(daily.sources[0].gmail_unreadable_count, 3);
  const status = await freshnessReport(product.env, { now: current.now });
  assert.equal(status.sources[0].gmail_verified_run_id, f.receipts.at(-1).run_id);
  const ownerCopy = ownerSourceRows(status.sources, { now: current.now });
  assert.equal(status.sources[0].owner_status.tier, "ok");
  assert.equal(ownerCopy.length, 1);
  assert.match(ownerCopy[0], /OK.*3 emails.*latest set-aside check: 1 \(above the reading size limit\).*may overlap/);
  assert.equal(f.state().gmail_retry, undefined);
  assert.equal(f.state().gmail_entry_failures, undefined);
  assert.equal(f.receipts.at(-1).status, "ready");
  assert.equal(f.receipts.at(-1).docs_failed, 0);
  assert.match(f.receipts.at(-1).detail, /unreadable=3/);
  assert.ok(f.stored.has("gmail:empty"));
  assert.ok(f.stored.has("gmail:healthy"));
  assert.equal(f.state().gmail_owner_removals, undefined);
  assert.equal(f.historyReads, 1);
}));

test("a repeating isolated Gmail failure spends at most one attempt per daily run", () => fixture(async f => {
  f.ids = ["broken", "healthy"];
  f.policy = id => {
    if (id === "broken") throw new Error("synthetic isolated item failure");
    return { allowed: true };
  };
  for (let i = 0; i < 5; i++) {
    const before = f.policyReads.filter(id => id === "broken").length;
    const daily = await dailyFixture(f, clock());
    assert.equal(f.policyReads.filter(id => id === "broken").length, before + 1);
    if (i === 4) assert.match(daily.sources[0].reason, /reset and rescan this entire Gmail source/);
  }
  assert.equal(f.state().gmail_retry, undefined);
  assert.ok(f.state().gmail_retry_review?.["gmail:broken"]);
  assert.equal(f.receipts.at(-1).complete_sweep, false);
  f.policy = () => ({ allowed: true });
  const later = await f.once();
  assert.equal(later.error, null);
  assert.equal(later.result.complete, false);
  assert.equal(later.result.more_history, false);
  assert.equal(f.policyReads.filter(id => id === "broken").length, 6);
  assert.ok(!f.reads.includes("broken"));
}));

test("past accepted mail is checked in groups of up to 50", () => fixture(async f => {
  seedSavedMail(f, 120);
  f.ids = [];
  f.partProofCalls = [];
  assert.equal((await f.once()).error, null);
  assert.ok(f.partProofCalls.length <= 3, `made ${f.partProofCalls.length} readbacks`);
}));

test("failed background readback defers the proof and keeps accepted new mail", () => fixture(async f => {
  f.ids = ["old"];
  assert.equal((await f.once()).error, null);
  f.ids = ["fresh"];
  f.partProof = (_url, options) => JSON.parse(options.body).source_ids.includes("old") ? json({}, 503) : undefined;
  const run = await f.once();
  assert.equal(run.error, null);
  assert.equal(run.result.more_history, false);
  assert.equal(run.receipt.complete_sweep, false);
  assert.equal(run.receipt.status, "error");
  assert.ok(f.stored.has("gmail:old"));
  assert.ok(f.stored.has("gmail:fresh"));
  const daily = await dailyFixture(f, clock());
  assert.equal(daily.sources[0].status, "partial");
  assert.equal(daily.sources[0].issue_code, "REMOTE_UNAVAILABLE");
  assert.equal(daily.sources[0].http_status, 503);
  const strict = await f.once({ only: "gmail" }, { allowPartialRefresh: false, deferGmailRemovals: true });
  const cause = strict.error?.entry_failures?.[0]?.cause;
  assert.ok(Number.isSafeInteger(cause?.gmail_stop?.line) && cause.gmail_stop.line > 0);
  assert.deepEqual(cause, { issue_code: "REMOTE_UNAVAILABLE", http_status: 503,
    gmail_stop: { class_name:"Error", file:"brain.mjs", line:cause.gmail_stop.line } });
}));

test("provider history alone produces a catching-up receipt", () => fixture(async f => {
  f.ids = ["healthy"];
  f.hasMore = true;
  const run = await f.once();
  assert.equal(run.error, null);
  assert.equal(run.receipt.status, "ready");
  assert.equal(run.receipt.walk_complete, false);
  assert.match(run.receipt.detail, /; more_history=1; withheld_for_secrets=0/);
}));

test("Gmail auth status survives the load and daily boundaries", () => fixture(async f => {
  f.history = (_token, cursor, options) => listHistory(async () => "synthetic", cursor, { ...options, sleep: async () => {} });
  f.providerFetch = () => json({ error: { message: "synthetic private mailbox detail" } }, 401);
  const journal = [];
  const result = await dailyFixture(f, clock(), { writeFailureLog: row => journal.push(row) });
  assert.equal(f.receipts.at(-1).issue_code, "AUTH_EXPIRED");
  assert.equal(f.receipts.at(-1).failure_evidence.operation_class, "gmail_history_list");
  assert.equal(journal[0].issue_code, "AUTH_EXPIRED");
  assert.equal(journal[0].http_status, 401);
  assert.doesNotMatch(JSON.stringify(journal), /private mailbox detail/);
  assert.equal(result.sources[0].issue_code, "AUTH_EXPIRED");
  assert.equal(result.sources[0].http_status, 401);
  assert.doesNotMatch(JSON.stringify(result), /private mailbox detail/);
}));

test("a provider window that repeats its checkpoint stops without spending all 32 windows", () => fixture(async f => {
  f.ids = [];
  f.hasMore = true;
  const daily = await dailyFixture(f, clock());
  assert.equal(daily.sources[0].status, "deferred");
  assert.ok(f.historyReads <= 2);
  assert.equal(f.receipts.at(-1).status, "error");
}));

test("unreadable checkpoints survive a deferred window without duplicating the count", () => fixture(async f => {
  f.ids = ["empty", "healthy"];
  f.setState({ ...f.state(), gmail_retry: { "gmail:empty": true }, gmail_retry_attempts: { "gmail:empty": 4 } });
  f.providerFetch = () => json({ labelIds: ["INBOX"] });
  f.customEnvelope = id => id === "empty" ? toEnvelope(async () => "synthetic", id) : {
    version: "revision", envelope: { source_type: "gmail", source_id: id,
      title: "Synthetic correspondence", content: "Ordinary synthetic correspondence for the offline refresh." },
  };
  f.options = { deferGmailRemovals: true };
  const deadline = { now: 0 };
  f.options = { ...f.options, ingestDeadlineAt: 1000, ingestNowMs: () => deadline.now };
  f.ingestOverrides = { prefetch: async function* (ids, read) {
    yield await read(ids[0]);
    deadline.now = 1000;
  } };
  const partial = await f.once();
  assert.equal(partial.error, null);
  f.ingestOverrides = {};
  f.options = { deferGmailRemovals: true };
  assert.equal(partial.state.gmail_batch_window?.skip_outcomes?.empty, "unreadable");
  assert.equal(partial.state.gmail_batch_window?.remaining_ids.length, 1);
  const complete = await f.once();
  assert.equal(complete.error, null);
  assert.match(complete.receipt.detail, /unreadable=1/);
  assert.equal(f.reads.filter(id => id === "empty").length, 1);
  assert.equal(complete.result.complete, true);
}));

test("unreadable mail cannot clear a saved unconfirmed storage write", () => fixture(async f => {
  f.ids = [];
  f.setState({ ...f.state(), gmail_retry: { "gmail:broken": true },
    gmail_entry_failures: { "gmail:broken": { version: 1, class: "store_unconfirmed", reason: "synthetic" } } });
  f.providerFetch = () => json({ labelIds: ["INBOX"] });
  f.customEnvelope = id => toEnvelope(async () => "synthetic", id);
  const run = await f.once();
  assert.equal(run.state.gmail_retry?.["gmail:broken"], true);
  assert.equal(run.state.gmail_entry_failures["gmail:broken"].class, "store_unconfirmed");
  assert.equal(run.receipt.status, "error");
  assert.equal(run.receipt.complete_sweep, false);
}));

for (const markerChange of ["forward write", "new database", "restore", "same-generation fork"]) {
  test(`bounded saved-mail proof handles ${markerChange}`, () => fixture(async f => {
    const content = "Ordinary synthetic correspondence for saved mail proof.";
    const content_hash = createHash("sha256").update("chunk-v1:1500:300\0" + content).digest("hex");
    const state = f.state();
    state.gmail_accepted_parts = {};
    for (let i = 0; i < 502; i++) {
      const id = `saved-${String(i).padStart(3, "0")}`;
      f.remoteParts.set(id, { source_id: id, content });
      state.done[`gmail:${id}`] = "revision";
      state.gmail_accepted_parts[`gmail:${id}`] = { revision: "revision", policy_fingerprint: state.gmail_policy_fingerprint,
        geometry: { size: 1500, overlap: 300 }, parts: [{ source_id: id, content_hash, chunk_count: 1 }] };
    }
    f.setState(state);
    f.ids = [];
    let proofClock = 0;
    f.options = { ingestDeadlineAt: 3000, ingestNowMs: () => proofClock };
    f.partProof = () => { proofClock += 100; };
    const first = await f.once();
    assert.equal(first.error, null);
    assert.equal(first.result.gmail_progress_deferred, true);
    assert.equal(first.state.gmail_progress_recheck.after, "gmail:saved-499");
    assert.equal(first.receipt.complete_sweep, false);
    assert.equal(first.receipt.walk_complete, false);
    const prior = first.state.gmail_progress_recheck.database;
    f.proofDatabase = { ...prior, nonce: "3".repeat(32), generation: prior.generation + 1 };
    f.preserveProofCut = true;
    if (markerChange === "new database") f.proofDatabase.instance = "4".repeat(32);
    if (markerChange === "restore") f.proofDatabase.generation = prior.generation - 1;
    if (markerChange === "same-generation fork") f.proofDatabase.generation = prior.generation;
    f.partProofCalls = [];
    proofClock = 0;
    const next = await f.once();
    assert.equal(next.error, null);
    if (markerChange === "forward write") {
      assert.equal(next.result.complete, true);
      assert.deepEqual(f.partProofCalls, [["saved-500", "saved-501"]]);
    } else {
      assert.equal(next.result.gmail_progress_deferred, true);
      assert.equal(next.state.gmail_progress_recheck.after, "gmail:saved-449");
      assert.deepEqual(f.partProofCalls[0], ["saved-500", "saved-501"]);
      assert.equal(f.partProofCalls[1][0], "saved-000");
      assert.equal(Object.keys(next.state.gmail_progress_recheck.verified).length, 450);
      assert.equal(f.partProofCalls.length, 10);
    }
  }));
}

test("an unreadable message allows current refresh without certifying a full sweep", () => fixture(async f => {
  f.options = { deferGmailRemovals: true };
  f.ids = ["unreadable"];
  f.providerFetch = () => json({ labelIds: ["INBOX"], raw: raw("\r\nx") });
  f.customEnvelope = id => toEnvelope(async () => "synthetic", id);
  const first = await f.once({ reset: true });
  assert.equal(first.error, null);
  assert.match(first.receipt.detail, /unreadable=1/);
  f.ids = [];
  let final = first;
  for (let i = 0; i < 3 && final.result.more_history; i++) final = await f.once();
  assert.equal(final.error, null);
  assert.equal(final.result.complete, true);
  assert.equal(final.receipt.complete_sweep, false);
  assert.equal(final.receipt.docs_added, 0);
}));

test("a resumed review checkpoint counts once while a healthy sibling loads", () => fixture(async f => {
  f.ids = ["reviewed", "healthy"];
  f.setState({ ...f.state(), gmail_retry_review: { "gmail:reviewed": true } });
  let now = 0;
  f.options = { deferGmailRemovals: true, ingestDeadlineAt: 1000, ingestNowMs: () => now };
  f.ingestOverrides = { prefetch: async function* (ids, read) {
    yield await read(ids[0]);
    now = 1000;
  } };
  const first = await f.once();
  assert.equal(first.error, null);
  assert.equal(first.state.gmail_batch_window.skip_outcomes.reviewed, "retry_review");
  f.ingestOverrides = {};
  f.options = { deferGmailRemovals: true };
  const next = await f.once();
  assert.equal(next.error, null);
  assert.equal(next.result.gmail_review_count, 1);
  assert.equal(next.result.complete, false);
  assert.equal(next.receipt.complete_sweep, false);
  assert.ok(f.stored.has("gmail:healthy"));
  assert.ok(!f.reads.includes("reviewed"));
}));

test("a Gmail message HTTP 503 holds the cursor and reports the provider failure", () => fixture(async f => {
  f.ids = ["unavailable"];
  f.providerFetch = () => json({ error: { message: "synthetic private mailbox detail" } }, 503);
  f.customEnvelope = id => toEnvelope(async () => "synthetic", id, {}, { attempts: 1 });
  const daily = await dailyFixture(f, clock());
  assert.equal(daily.sources[0].status, "failed");
  assert.equal(daily.sources[0].issue_code, "REMOTE_UNAVAILABLE");
  assert.equal(daily.sources[0].http_status, 503);
  assert.equal(f.state().history_id, "prior");
  assert.equal(f.state().gmail_retry, undefined);
  assert.equal(f.receipts.at(-1).failure_evidence.operation_class, "gmail_message_read");
  assert.doesNotMatch(JSON.stringify(daily), /private mailbox detail/);
}));

test("a provider message about expired auth cannot prompt reconsent on HTTP 400", () => fixture(async f => {
  f.history = (_token, cursor, opts) => listHistory(async () => "synthetic", cursor, opts);
  f.providerFetch = () => json({ error: { message: "synthetic expired auth text" } }, 400);
  const daily = await dailyFixture(f, clock());
  assert.equal(daily.sources[0].issue_code, "INGEST_FAILED");
  assert.equal(daily.sources[0].http_status, 400);
  assert.doesNotMatch(JSON.stringify(daily), /expired auth text|reconnect your account/);
}));

test("a successful retry clears its attempts and a reset can reread separately reviewed mail", () => fixture(async f => {
  f.ids = ["recoverable"];
  f.options = { deferGmailRemovals: true };
  f.policy = () => { throw new Error("synthetic isolated read failure"); };
  const failed = await f.once();
  assert.equal(failed.state.gmail_retry_attempts["gmail:recoverable"], 1);
  f.policy = () => ({ allowed: true });
  const recovered = await f.once();
  assert.equal(recovered.error, null);
  assert.equal(recovered.state.gmail_retry_attempts, undefined);
  assert.equal(recovered.state.gmail_retry, undefined);
  assert.ok(f.stored.has("gmail:recoverable"));

  f.setState({ ...recovered.state, gmail_retry_review: { "gmail:reviewed": true } });
  f.ids = ["reviewed"];
  const reset = await f.once({ reset: true });
  assert.equal(reset.error, null);
  assert.equal(reset.state.gmail_retry_review, undefined);
  assert.ok(f.stored.has("gmail:reviewed"));
  assert.equal(f.forgotten, 0);
}));

test("saved proof failure remains visible alongside provider continuation", () => fixture(async f => {
  f.ids = ["saved"];
  assert.equal((await f.once()).error, null);
  f.ids = ["fresh"];
  f.hasMore = true;
  let attempts = 0;
  f.partProof = (_url, options) => {
    if (!JSON.parse(options.body).source_ids.includes("saved")) return;
    attempts++;
    return json({}, 503);
  };
  const daily = await dailyFixture(f, clock());
  assert.ok(attempts > 0);
  assert.equal(daily.sources[0].more_history, true);
  assert.equal(daily.sources[0].issue_code, "REMOTE_UNAVAILABLE");
  assert.equal(daily.sources[0].http_status, 503);
  assert.equal(f.receipts.at(-1).issue_code, "REMOTE_UNAVAILABLE");
}));

test("reviewed mail still reaches the provider policy check", () => fixture(async f => {
  f.ids = ["reviewed"];
  f.setState({ ...f.state(), gmail_retry_review: { "gmail:reviewed": true } });
  f.policy = () => ({ allowed: false, source_deleted: true, removal_cause: "source_deleted",
    skip: { reason: "synthetic deletion" } });
  const run = await f.once();
  assert.equal(f.historyReads, 1);
  assert.deepEqual(f.policyReads, ["reviewed"]);
  assert.equal(run.state.gmail_retry_review, undefined);
  assert.deepEqual(f.reads, []);
}));

test("a newly observed empty Gmail response has a retry obligation", () => fixture(async f => {
  f.ids = ["empty"];
  f.providerFetch = () => json({ labelIds: ["INBOX"] });
  f.customEnvelope = id => toEnvelope(async () => "synthetic", id);
  const run = await f.once();
  assert.deepEqual(f.reads, ["empty"]);
  assert.equal(run.state.gmail_retry?.["gmail:empty"], true);
  for (let attempt = 2; attempt <= 5; attempt++) {
    const next = await f.once();
    assert.equal(f.reads.length, attempt);
    assert.equal(next.state.gmail_retry?.["gmail:empty"], attempt < 5 ? true : undefined);
    if (attempt === 5) {
      assert.equal(next.state.gmail_retry_review, undefined);
      assert.match(next.receipt.detail, /unreadable=1/);
    }
  }
  const revisited = await f.once();
  assert.deepEqual(f.reads, Array(6).fill("empty"));
  assert.equal(revisited.state.gmail_retry, undefined);
  assert.match(revisited.receipt.detail, /unreadable=1/);
}));

test("a bounded proof rechecks restored prefix even after the generation advances", () => fixture(async f => {
  seedSavedMail(f, 155);
  f.ids = [];
  let now = 0;
  f.options = { ingestDeadlineAt: 900, ingestNowMs: () => now };
  f.partProof = () => { now += 100; };
  const first = await f.once();
  const cut = first.state.gmail_progress_recheck;
  assert.equal(cut.after, "gmail:saved-149");
  f.remoteParts.delete("saved-001");
  f.proofDatabase = { ...cut.database, nonce: "3".repeat(32), generation: cut.database.generation + 5 };
  f.partProofCalls = [];
  now = 0;
  const restored = await f.once();
  assert.equal(f.partProofCalls[0][0], "saved-150");
  assert.ok(f.partProofCalls[1]?.includes("saved-001"));
  assert.equal(restored.state.gmail_retry?.["gmail:saved-001"], true);
  assert.equal(restored.receipt.complete_sweep, false);
}));

test("bounded saved proof completes with new arrivals between every check", () => fixture(async f => {
  seedSavedMail(f, 180);
  let now = 0;
  f.options = { ingestDeadlineAt: 900, ingestNowMs: () => now };
  f.partProof = () => { now += 100; };
  for (const id of ["arrival-before-prefix", "zz-arrival-after-prefix", "arrival-before-again"]) {
    now = 0;
    f.ids = [id];
    const result = await f.once();
    assert.ok(f.stored.has("gmail:" + id));
    if (id === "arrival-before-prefix") {
      assert.equal(result.result.gmail_progress_deferred, true);
      assert.ok(result.state.gmail_progress_recheck.after.startsWith("gmail:saved-"));
    } else {
      assert.equal(result.result.complete, true);
    }
  }
}));

test("the Worker keeps exact Gmail proof cuts across additions and drops them on sibling mutations", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const admin = { "X-Admin-Key": product.env.ADMIN_KEY };
  const ingest = async id => {
    const response = await product.post("/api/admin/brain/ingest/batch", { docs: [{
      source_type: "gmail", source_id: id, title: "Synthetic correspondence",
      content: `Ordinary synthetic correspondence for the exact saved mail audit. Record ${id}.`,
    }] }, admin);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).results[0].status, "created");
  };
  let seed = 0x4db98ad1;
  const mutations = [
    ["document content hash", "UPDATE documents SET content_hash=lower(hex(randomblob(32))) WHERE doc_uid=?"],
    ["soft deletion", "UPDATE documents SET deleted_at=1 WHERE doc_uid=?"],
    ["retained active geometry", "UPDATE documents SET meta=json_object('brain_retained_ingest',1,'brain_active_chunk_count',0) WHERE doc_uid=?"],
    ["chunk contents", "UPDATE chunks SET text='Other synthetic text.' WHERE doc_uid=?"],
    ["chunk deletion", "DELETE FROM chunks WHERE doc_uid=?"],
    ["document deletion", "DELETE FROM documents WHERE doc_uid=?"],
    ["restore before cut", "DELETE FROM gmail_saved_proof_witness WHERE source=?"],
  ];
  for (const [label, statement] of mutations) await t.test(label, async () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const id = "saved-" + seed.toString(16);
    const read = async nonce => {
      const response = await product.post("/api/admin/brain/ingest-part-proof", {
        source: "gmail", source_ids: [id], gmail_previous_cut: nonce,
      }, admin);
      assert.equal(response.status, 200);
      return response.json();
    };
    await ingest(id);
    const initial = await read(null);
    assert.deepEqual(initial.parts.map(part => part.source_id), [id]);
    await ingest(id + "-control");
    const added = await read(initial.database.nonce);
    assert.ok(added.database.generation > initial.database.generation);
    assert.equal(added.previous_cut_preserved, true);
    assert.equal(product.raw(statement, label === "restore before cut" ? "gmail" : "gmail:" + id).changes, 1);
    await ingest(id + "-later");
    const changed = await read(added.database.nonce);
    assert.ok(changed.database.generation > added.database.generation);
    assert.equal(changed.previous_cut_preserved, false);
  });
});

for (const [providerReason, issue] of [
  ["rateLimitExceeded", "RATE_LIMITED"],
  ["userRateLimitExceeded", "RATE_LIMITED"],
  ["insufficientPermissions", "REMOTE_PERMISSION_DENIED"],
]) {
  test("Gmail HTTP 403 classifies " + providerReason, () => fixture(async f => {
    f.ids = [];
    const good = await f.once();
    assert.equal(good.receipt.status, "ready");
    f.history = () => { throw Object.assign(new Error("synthetic provider refusal"), {
      status: 403, providerStatus: 403, providerReason, operationClass: "gmail_history_list",
    }); };
    const before = f.historyReads;
    const daily = await dailyFixture(f, clock());
    assert.equal(f.historyReads, before + 1);
    assert.equal(daily.sources[0].issue_code, issue);
    assert.equal(daily.sources[0].http_status, 403);
  }));
}

test("a proof deadline keeps unverified saved mail incomplete", () => fixture(async f => {
  seedSavedMail(f, 51);
  f.ids = [];
  let now = 0;
  f.options = { ingestDeadlineAt: 900, ingestNowMs: () => now };
  f.partProof = () => { throw Object.assign(new Error("Synthetic proof timeout"), { reason: "requestDeadline" }); };
  const stalled = await f.once();
  assert.equal(stalled.state.gmail_progress_recheck, undefined);
  assert.equal(stalled.receipt.status, "error");

  f.partProof = () => { now = 400; };
  const partial = await f.once();
  assert.equal(f.partProofCalls.length, 1);
  assert.equal(partial.state.gmail_progress_recheck.after, "gmail:saved-049");
  assert.equal(partial.result.complete, false);
  assert.equal(partial.receipt.walk_complete, false);
  assert.equal(partial.receipt.provider_check_complete, false);
  assert.match(partial.receipt.detail, /; saved_mail_check=1$/);
  f.partProof = undefined;
  now = 0;
  const control = await f.once();
  assert.equal(control.receipt.status, "ready");
  assert.equal(control.result.complete, true);
}));

test("schedule-off update reads real Gmail and reports the matching Worker receipt", t => fixture(async f => {
  const product = await createProductFixture();
  const home = mkdtempSync(join(tmpdir(), "gmail-update-fixture-"));
  t.after(() => { product.close(); rmSync(home, { recursive: true, force: true }); });
  f.manifest.operations = { daily_refresh: { enabled: false } };
  Object.assign(f.manifest.brain, { version: "0.4.32", worker_name: "fixture-brain" });
  f.manifest.infrastructure = { cloudflare: { account_id: "a".repeat(32), storage: "d1",
    d1_database_id: "11111111-2222-4333-8444-555555555555", vectorize_index: "fixture" } };
  writeFileSync(f.manifestPath, JSON.stringify(f.manifest));
  f.ids = ["new-after-update"];
  const output = [];
  await cmdUpdate(f.manifestPath, {
    lifecycleLockHeld: true, home,
    withCloudflareControl: async run => run(),
    adoptCloudflareAuthProfile: async () => {},
    readUpdateBacklog: async () => ({ pending: 0 }),
    cmdVerify: async () => {},
    cmdUpgrade: async (_path, { onOwnerAcceptance }) => onOwnerAcceptance({ passed: true, results: [], sources: [] }),
    loadOptions: {
      probes: { gmail: () => ({ connected: true }) },
      commands: { ingestRemote: async (_m, path, flags, options) => {
        assert.equal(path, f.manifestPath);
        assert.equal(options.deferGmailRemovals, true);
        f.options = { deferGmailRemovals: true };
        const run = await f.once(flags);
        assert.equal(run.error, null);
        for (const receipt of f.receipts) {
          const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
          assert.equal(response.status, 200);
        }
        storeReadableGmail(product, "new-after-update");
        return run.result;
      } },
      log() {},
    },
    readOwnerFreshness: async () => (await freshnessReport(product.env)).sources,
    dailyRefreshOptions: { platform: "linux" },
    installTechnicianSkills: () => [{ root: ".codex", status: "verified" }],
    installedManifestOptions: { home, stateDirectory: join(home, "state") },
    reportSkillRefreshOk: () => {},
    reportUpdateFinish: line => output.push(line),
  });
  assert.deepEqual(f.reads, ["new-after-update"]);
  assert.ok(f.stored.has("gmail:new-after-update"));
  assert.match(output[0], /Gmail is up to date/);
}));

test("an explicit history deletion clears review and keeps the approved-removal boundary", () => fixture(async f => {
  f.setState({ ...f.state(), gmail_retry_review: { "gmail:reviewed": true } });
  f.stored.add("gmail:reviewed");
  f.options = { deferGmailRemovals: true };
  f.history = () => ({ ids: [], deletedIds: ["reviewed"], historyId: "next", hasMore: false,
    removal_causes: { reviewed: "explicit_deletion" } });
  const run = await f.once();
  assert.equal(f.historyReads, 1);
  assert.equal(run.state.gmail_owner_removals?.["gmail:reviewed"], "explicit_deletion");
  assert.equal(run.state.gmail_retry_review, undefined);
  assert.equal(f.forgotten, 0);
  assert.ok(f.stored.has("gmail:reviewed"));
}));

let proofCaseSeed = 0xc93a15d7;
for (const [status, issue] of [[400, "INGEST_FAILED"], [401, "AUTH_DENIED"], [403, "REMOTE_PERMISSION_DENIED"],
  [500, "REMOTE_UNAVAILABLE"], [503, "REMOTE_UNAVAILABLE"]]) {
  proofCaseSeed = (Math.imul(proofCaseSeed, 1664525) + 1013904223) >>> 0;
  const moreHistory = (proofCaseSeed & 1) === 1;
  test("saved-mail HTTP " + status + " stays visible after verified progress", () => fixture(async f => {
    seedSavedMail(f, 55);
    f.ids = [];
    const good = await f.once();
    assert.equal(good.result.complete, true);
    f.setState({ ...good.state, gmail_progress_recheck: undefined });
    f.hasMore = moreHistory;
    f.marker = "later";
    f.partProofCalls = [];
    let failedReads = 0;
    f.partProof = (_url, options) => {
      if (!JSON.parse(options.body).source_ids.includes("saved-050")) return;
      failedReads++;
      return json({}, status);
    };
    const daily = await dailyFixture(f, clock());
    assert.ok(f.partProofCalls[0].includes("saved-049"));
    assert.ok(failedReads > 0);
    assert.equal(f.state().gmail_progress_recheck.after, "gmail:saved-049");
    assert.equal(f.receipts.at(-1).status, "error");
    assert.equal(f.receipts.at(-1).issue_code, issue);
    assert.equal(daily.sources[0].issue_code, issue);
    assert.equal(daily.sources[0].http_status, status);
    assert.equal(daily.sources[0].more_history, moreHistory || undefined);
    assert.match(daily.sources[0].reason, /installer/);
  }));
}

test("an upgrade pause blocks witness writes and preserves exact read-only part proof", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const admin = { "X-Admin-Key": product.env.ADMIN_KEY };
  const request = { source: "gmail", source_ids: ["synthetic"] };
  const route = "/api/admin/brain/ingest-part-proof";
  const normal = await product.post(route, { ...request, gmail_previous_cut: null }, admin);
  assert.equal(normal.status, 200);
  const before = product.first("SELECT nonce FROM gmail_saved_proof_witness WHERE source='gmail'").nonce;
  product.raw("UPDATE ingest_removal_generation SET generation=generation+1,nonce=lower(hex(randomblob(16)))");
  product.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  const plain = await product.post(route, request, admin);
  assert.equal(plain.status, 200);
  assert.notEqual((await plain.json()).database.nonce, before);
  const paused = await product.post(route, { ...request, gmail_previous_cut: before }, admin);
  assert.equal(paused.status, 503);
  assert.equal(product.first("SELECT nonce FROM gmail_saved_proof_witness WHERE source='gmail'").nonce, before);
});

test("R2 review action survives each provider continuation outcome in daily CLI output", async t => {
  let seed = 0x04360291;
  for (const hasMore of [false, true]) await t.test("continuation=" + hasMore, () => fixture(async f => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const id = "reviewed-" + seed;
    f.hasMore = hasMore;
    const controlLogs = [];
    f.ids = [];
    const control = await dailyFixture(f, clock(), { log: line => controlLogs.push(line) });
    assert.ok(f.historyReads > 0);
    assert.equal(control.sources[0].gmail_review_count, undefined);
    assert.ok(controlLogs.every(line => !line.includes("--reset")));
    f.ids = [id];
    f.marker = "next-review";
    f.setState({ ...f.state(), gmail_retry_review: { ["gmail:" + id]: true } });
    const logs = [];
    const result = await dailyFixture(f, clock(), { log: line => logs.push(line) });
    assert.ok(f.policyReads.includes(id));
    assert.equal(f.state().gmail_retry_review["gmail:" + id], true);
    assert.equal(result.sources[0].status, hasMore ? "deferred" : "partial");
    assert.equal(result.sources[0].gmail_review_count, 1);
    assert.match(result.sources[0].reason, /--reset/);
    const line = logs.find(line => /1 Gmail message.*--reset/.test(line));
    assert.ok(line);
    assert.match(line, /^Needs you:/);
    if (process.platform === "win32") assert.doesNotMatch(line, /\bbrain ingest <manifest>/);
  }));
});

test("R2 one saved-mail request per budget still verifies the pending suffix", async t => {
  let seed = 0x043602b7;
  for (const budget of [4, 3]) await t.test("proof-budget=" + budget, () => fixture(async f => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const count = 51 + seed % 12;
    seedSavedMail(f, count);
    f.ids = [];
    let now = 0;
    f.options = { ingestDeadlineAt: budget * 3, ingestNowMs: () => now };
    let requestAttempts = 0;
    f.partProof = () => {
      requestAttempts++;
      now += 2;
      if (now > budget) throw Object.assign(new Error("Synthetic proof timeout"), { reason: "requestDeadline" });
    };
    const first = await f.once();
    assert.ok(f.partProofCalls[0].includes("saved-000"));
    assert.ok(requestAttempts >= 2);
    assert.equal(first.result.complete, budget === 4);
    if (budget === 3) assert.equal(first.state.gmail_progress_recheck.after, "gmail:saved-049");
    f.partProofCalls = [];
    now = 0;
    const next = await f.once();
    if (budget === 3) assert.equal(f.partProofCalls[0][0], "saved-050");
    assert.equal(next.result?.complete, true);
  }));
});

test("a saved-mail reply at the deadline advances the proof without a second read", async () => {
  const database = { instance: "1".repeat(32), nonce: "2".repeat(32), generation: 1 };
  const geometry = { size: 800, overlap: 100 };
  const keys = Array.from({ length: 57 }, (_, i) => "gmail:saved-" + String(i).padStart(3, "0"));
  const state = { done: Object.fromEntries(keys.map(key => [key, "revision"])) };
  const proofs = Object.fromEntries(keys.map(key => [key, {
    revision: "revision", policy_fingerprint: "policy", geometry, parts: [{ source_id: key }],
  }]));
  async function scan(expected, expectedVerified) {
    let reads = 0;
    let expired = false;
    const complete = await revalidateIngestProgress({
      state, source: "gmail", proofs, checkpointKey: "check", policyFingerprint: "policy", batchGmail: true,
      expired: () => expired, save() {}, invalidate: assert.fail,
      read: async ({ proof }) => {
        assert.equal(++reads, 1);
        expired = true;
        return { database, geometry, parts: proof.parts };
      },
    });
    assert.equal(reads, 1);
    assert.equal(complete, expected);
    assert.equal(state.check.complete, expected);
    assert.equal(Object.keys(state.check.verified).length, expectedVerified);
  }
  await scan(false, 50);
  await scan(true, 57);
  await scan(true, 57);
});

test("R2 omission evidence survives provider failures and clears after a successful retry", async t => {
  let seed = 0x043602d1;
  for (const httpStatus of [503, 500, 401]) await t.test("HTTP " + httpStatus, () => fixture(async f => {
    const product = await createProductFixture();
    try {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const id = "omitted-" + seed;
      f.ids = [id];
      f.setState({ ...f.state(), gmail_retry: { ["gmail:" + id]: true } });
      f.customEnvelope = () => toEnvelope(async () => "synthetic", id);
      f.providerFetch = () => json({ labelIds: ["INBOX"], raw: raw("\r\nx") });
      const publish = async receipt => {
        const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
        assert.equal(response.status, 200);
      };
      const fresh = async () => (await freshnessReport(product.env)).sources.find(row => row.name === "gmail");
      const settled = await f.once();
      assert.equal(settled.receipt.status, "ready");
      await publish(settled.receipt);
      assert.equal((await fresh()).gmail_unreadable_count, 1);
      // Older Workers wrote only the accepted ingest event and its run row.
      product.sqlite.exec("DELETE FROM source_events WHERE event = 'gmail_omissions'");
      assert.equal((await fresh()).gmail_unreadable_count, 1);
      let historyRequests = 0;
      f.history = (_token, cursor, options) => listHistory(async () => "synthetic", cursor, { ...options, attempts: 1 });
      f.providerFetch = () => { historyRequests++; return json({}, httpStatus); };
      const failed = await f.once();
      assert.ok(historyRequests > 0);
      assert.equal(failed.receipt.status, "error");
      assert.equal(failed.state.gmail_unreadable["gmail:" + id], true);
      await publish(failed.receipt);
      const status = await fresh();
      assert.equal(status.gmail_verified_run_id, undefined);
      assert.equal(status.last_failure.http_status, httpStatus);
      const retained = status.gmail_unreadable_count;
      // If the ready response is lost, the CLI can post an error for the same
      // run even though the Worker already accepted the omission evidence.
      await publish({ ...failed.receipt, run_id: settled.receipt.run_id,
        started_at: settled.receipt.started_at });
      const retainedAfterSameRunError = (await fresh()).gmail_unreadable_count;
      const unmeasured = {
        source: "gmail", kind: "gmail", status: "ready", run_id: "unmeasured-" + seed,
        detail: "gmail manual sync completed; unreadable=0; withheld_for_secrets=0",
      };
      await publish(unmeasured);
      const retainedAfterUnmeasured = (await fresh()).gmail_unreadable_count;
      await publish({ ...unmeasured, run_id: "malformed-" + seed, docs_refused: 0, docs_failed: 0,
        detail: unmeasured.detail.replace("unreadable=0", "unreadable=0bad") });
      const retainedAfterMalformed = (await fresh()).gmail_unreadable_count;
      f.history = null;
      f.customEnvelope = null;
      const recovered = await f.once();
      assert.equal(recovered.receipt.status, "ready");
      assert.equal(recovered.state.gmail_unreadable, undefined);
      await publish(recovered.receipt);
      const cleared = await fresh();
      assert.equal(cleared.gmail_verified_run_id, recovered.receipt.run_id);
      assert.equal(cleared.gmail_unreadable_count, undefined);
      assert.equal(retained, 1);
      assert.equal(retainedAfterSameRunError, 1);
      assert.equal(retainedAfterUnmeasured, 1);
      assert.equal(retainedAfterMalformed, 1);
    } finally {
      product.close();
    }
  }));
});

test("duplicate omission fields are ignored in new and legacy Gmail evidence", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const publish = async (run_id, detail) => {
    const response = await product.post("/api/admin/brain/source-receipt", {
      source: "gmail", kind: "gmail", status: "ready", run_id, detail, docs_failed: 0, docs_refused: 0,
    }, { "X-Admin-Key": product.env.ADMIN_KEY });
    assert.equal(response.status, 200);
  };
  const count = async () => (await freshnessReport(product.env)).sources[0].gmail_unreadable_count;
  await publish("valid", "gmail manual sync completed; unreadable=1; withheld_for_secrets=0");
  await publish("ambiguous", "gmail manual sync completed; unreadable=0; unreadable=0; withheld_for_secrets=0");
  assert.equal(await count(), 1);
  assert.equal(product.sqlite.prepare("SELECT count(*) AS n FROM source_events WHERE event = 'gmail_omissions'").get().n, 1);
  product.sqlite.exec("DELETE FROM source_events WHERE event = 'gmail_omissions'");
  assert.equal(await count(), 1);
});

test("Gmail omissions follow first acceptance order, including same-time receipts and clock skew", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const publish = async (run_id, unreadable, completed_at) => {
    const response = await product.post("/api/admin/brain/source-receipt", {
      source: "gmail", kind: "gmail", status: "ready", run_id, completed_at, docs_failed: 0, docs_refused: 0,
      detail: `gmail manual sync completed; unreadable=${unreadable}; withheld_for_secrets=0`,
    }, { "X-Admin-Key": product.env.ADMIN_KEY });
    assert.equal(response.status, 200);
  };
  const count = async () => (await freshnessReport(product.env)).sources[0].gmail_unreadable_count;
  const time = "2026-01-02T00:00:00Z";
  await publish("first", 1, time);
  await publish("second", 0, time);
  assert.equal(await count(), undefined);
  await publish("first", 1, time);
  assert.equal(await count(), undefined);
  await publish("third", 1, time);
  assert.equal(await count(), 1);
  // A legacy row promoted by a later replay retains its original position.
  product.sqlite.exec("DELETE FROM source_events WHERE event = 'gmail_omissions' AND detail = 'third'");
  await publish("fourth", 0, "2026-01-01T00:00:00Z");
  assert.equal(await count(), undefined);
  await publish("third", 1, time);
  assert.equal(await count(), undefined);
});

test("legacy source freshness still reads before measured receipts exist", async t => {
  for (const migrationThrough of [38, 37]) await t.test("schema " + migrationThrough, async row => {
    const product = await createProductFixture({ migrationThrough });
    row.after(() => product.close());
    product.raw(`INSERT INTO sources (name, kind, status, created_at, last_ingest_at)
      VALUES ('gmail','gmail','ready','2026-01-01T00:00:00Z','2026-01-02T00:00:00Z')`);
    const report = await freshnessReport(product.env, { now: Date.parse("2026-01-02T00:00:00Z") });
    assert.ok(product.seen.sql.some(sql => sql.includes("source_events") && sql.includes("r.metrics_version")));
    assert.deepEqual(report.sources.map(source => [source.name, source.state, source.gmail_unreadable_count]),
      [["gmail", "unscheduled", undefined]]);
  });
});

test("an anonymous Gmail omission survives an overwritten R2 run without allowing stale replay", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const ready = async (run_id, unreadable) => {
    const response = await product.post("/api/admin/brain/source-receipt", {
      source: "gmail", kind: "gmail", status: "ready", run_id, docs_failed: 0, docs_refused: 0,
      completed_at: "2026-01-02T00:00:00Z",
      detail: `gmail manual sync completed; unreadable=${unreadable}; withheld_for_secrets=0`,
    }, { "X-Admin-Key": product.env.ADMIN_KEY });
    assert.equal(response.status, 200);
  };
  const count = async () => (await freshnessReport(product.env)).sources[0].gmail_unreadable_count;
  await ready("older", 1);
  // R2 saved the count immediately after the ingest event without a run ID.
  product.sqlite.exec("UPDATE source_events SET detail = NULL WHERE event = 'gmail_omissions'");
  product.sqlite.exec("UPDATE sync_runs SET error = 'REMOTE_UNAVAILABLE' WHERE run_id = 'older'");
  assert.equal(await count(), 1);
  await ready("newer", 0);
  assert.equal(await count(), undefined);
  await ready("older", 1);
  assert.equal(await count(), undefined);
});

test("Gmail freshness keeps indexed receipt identity across a large omission history", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const db = product.sqlite;
  db.exec(`
    INSERT INTO sources (name,kind,status,created_at) VALUES ('gmail','gmail','ready','2026-01-01T00:00:00Z');
    WITH RECURSIVE runs(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM runs WHERE n < 4000)
    INSERT INTO source_events (source_name,event,at,documents,detail)
      SELECT 'gmail','gmail_omissions','2026-01-01T00:00:00Z',1,'run-' || n FROM runs;
  `);
  const publish = async (run_id, unreadable) => {
    const response = await product.post("/api/admin/brain/source-receipt", {
      source: "gmail", kind: "gmail", status: "ready", run_id, docs_refused: 0, docs_failed: 0,
      detail: `gmail manual sync completed; unreadable=${unreadable}; withheld_for_secrets=0`,
    }, { "X-Admin-Key": product.env.ADMIN_KEY });
    assert.equal(response.status, 200);
  };
  const count = async () => (await freshnessReport(product.env)).sources[0].gmail_unreadable_count;
  await publish("clear", 0);
  await publish("latest-legacy", 2);
  db.exec("UPDATE source_events SET detail = NULL WHERE event = 'gmail_omissions' AND detail = 'latest-legacy'");
  assert.equal(await count(), 2);
  await publish("clear-after-legacy", 0);
  await publish("run-1", 1);
  assert.equal(await count(), undefined);
  const { gmailUnreadableCountSql } = await import("../worker/src/lib/source-receipt.js");
  const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT ${gmailUnreadableCountSql} FROM sources s WHERE s.name='gmail'`).all();
  assert.ok(plan.some(({ detail }) => /SEARCH seen .*idx_source_events_receipt_run.*<expr>=\?/.test(detail)),
    plan.map(row => row.detail).join("\n"));
});
