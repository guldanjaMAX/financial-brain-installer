import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { credentialRefusalOf } from "../brain.mjs";
import { sourceRefreshContinuation } from "../worker/src/lib/store-d1.js";
import { listMessagePage, messagePolicy, toEnvelope } from "../connectors/gmail.mjs";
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

async function storedPage(t, check, size = 3, withheld = 1) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  await fixture(async f => {
    f.setState({ version: 1, done: {}, skipped: {} });
    refusal(f);
    const blocked = f.content(refusedId);
    f.ids = Array.from({ length: size }, (_, i) => "mail-" + i);
    const privateIds = new Set(f.ids.slice(-withheld));
    assert.ok(credentialRefusalOf({ content: blocked }));
    f.content = id => privateIds.has(id) ? blocked : ordinary;
    f.options = { deferGmailRemovals: true, allowPartialRefresh: true, ingestNowMs: Date.now,
      ingestDeadlineAt: NOW + 600_000 };
    const first = await f.once();
    assert.ifError(first.error);
    assert.equal(first.receipt.status, "ready");
    assert.equal(first.receipt.files_seen, size);
    assert.equal(first.receipt.docs_added, size - withheld);
    assert.equal(first.receipt.docs_refused, withheld);
    assert.equal(first.receipt.walk_complete, false);
    assert.equal(first.state.gmail_recovery.stage, "stored");
    assert.equal(first.state.history_id, undefined);
    assert.equal(first.state.gmail_sweep_pending.blocked, true);
    assert.equal(f.calls.length, size - withheld);
    t.mock.timers.tick(852);
    await check(f, first.state);
    for (const id of privateIds) assert.equal(f.stored.has("gmail:" + id), false);
  });
}

// Exercise the connector's actual quota and authorization decisions.
function interruptList(f, status) {
  let calls = 0;
  f.messagePage = (_token, options) => listMessagePage(async () => "", {
    ...options, opts: { ...options.opts, sleep: async () => {}, fetchImpl: async () => {
      calls++;
      return Response.json({ error: { errors: [{ reason: status === 429 ? "quotaExceeded" : "authError" }] } },
        { status, headers: { "Retry-After": "600" } });
    } },
  });
  return () => calls;
}

for (const pause of ["quota", "deadline"]) test("the daily can pause before checking stored Gmail at " + pause,
  t => storedPage(t, async (f, state) => {
    let inventories = 0;
    const attempted = pause === "quota" ? interruptList(f, 429) : null;
    f.inventory = args => {
      assert.ok(args.singlePage);
      inventories++;
      if (pause === "deadline") t.mock.timers.setTime(f.options.ingestDeadlineAt);
      return { families: f.stored, nextCursor: null };
    };
    const paused = await f.once();
    assert.ifError(paused.error);
    assert.equal(inventories, 1);
    if (attempted) assert.equal(attempted(), 1);
    assert.equal(!!paused.result.gmail_quota_paused, pause === "quota");
    assert.equal(paused.receipt.files_seen, 0);
    assert.equal(paused.receipt.status, "ready");
    assert.match(paused.receipt.detail, /catching up/);
    assert.equal(paused.receipt.issue_code, undefined);
    const { detail, run_id, completed_at } = paused.receipt;
    assert.equal(sourceRefreshContinuation({
      kind: "gmail", expected_refresh_seconds: 86400, gmail_ingest_detail: detail + " run_id=" + run_id,
    }, { ...paused.receipt, metrics_version: 1, finished_at: Date.parse(completed_at) }, null, Date.now()), "catching_up");
    assert.equal(paused.result.more_history, true);
    assert.equal(paused.result.complete, false);
    assert.notEqual(paused.result.gmail_budget_state, "progress");
    assert.equal(paused.result.gmail_progress_deferred, false);
    for (const field of ["walk_complete", "provider_check_complete", "complete_sweep"]) assert.equal(paused.receipt[field], false);
    assert.equal(paused.state.history_id, undefined);
    for (const field of ["done", "skipped", "gmail_refusals", "gmail_recovery", "gmail_sweep_pending"])
      assert.deepEqual(paused.state[field], state[field]);
    f.inventory = f.messagePage = undefined;
    f.history = () => ({ ids: [], deletedIds: [], historyId: f.marker, hasMore: false });
    t.mock.timers.tick(86_400_000);
    f.options.ingestDeadlineAt = Date.now() + 600_000;
    const stored = await f.once();
    assert.ifError(stored.error);
    assert.equal(stored.receipt.docs_unchanged, 341);
    assert.equal(stored.state.history_id, f.marker);
    const quiet = await f.once();
    assert.ifError(quiet.error);
    assert.equal(quiet.receipt.provider_check_complete, true);
    assert.equal(quiet.receipt.complete_sweep, false);
    assert.equal(f.calls.length, 341);
    assert.equal(f.reads.length, 352);
  }, 352, 11));

for (const cause of ["sign-in", "ingest", "checkpoint", "readback", "unexplained stop"])
  test("a prior stored Gmail page cannot hide " + cause, t => storedPage(t, async (f, state) => {
    let hits = 0, attempts;
    if (cause === "sign-in") {
      attempts = interruptList(f, 401);
    } else if (cause === "ingest") {
      f.ids = ["new-mail", ...f.ids];
      f.respond = docs => {
        hits++;
        return Response.json({ results: docs.map(({ source_id }) => ({ source_id, status: "failed" })) });
      };
    } else if (cause === "checkpoint") {
      state.gmail_recovery.pages_completed = -1;
      f.setState(state);
    } else if (cause === "readback") {
      attempts = interruptList(f, 429);
      f.partProof = () => { hits++; return Response.json({}, { status: 503 }); };
    } else {
      f.ingestOverrides = { async *prefetch(ids) { hits += ids.length; } };
    }
    const before = f.receipts.length;
    const run = await f.once();
    assert.equal(f.receipts.length, before + 2);
    assert.equal(f.receipts[before].status, "indexing");
    if (cause === "checkpoint") {
      assert.equal(run.state.gmail_recovery.pages_completed, -1);
      assert.equal(run.state.history_id, undefined);
      assert.equal(run.error.supportCode, "INGEST_FAILED");
      assert.equal(run.receipt.failure_evidence.operation_class, "gmail_unknown");
    } else if (cause !== "sign-in") assert.ok(hits > 0);
    if (attempts) assert.ok(attempts() > 0);
    if (cause === "sign-in") assert.equal(run.receipt.failure_evidence.http_status, 401);
    if (cause === "ingest") assert.equal(run.receipt.docs_failed, 1);
    if (cause === "readback") assert.equal(run.receipt.failure_evidence.operation_class, "gmail_saved_mail_check");
    assert.equal(run.receipt.status, "error");
    assert.ok(run.receipt.issue_code);
    assert.notEqual(run.receipt.provider_check_complete, true);
    assert.notEqual(run.receipt.complete_sweep, true);
  }));

for (const pause of ["deadline", "quota"]) test("a changed checkpoint cannot be excused by a Gmail " + pause,
  t => storedPage(t, async f => {
    let changed = 0;
    const attempted = pause === "quota" ? interruptList(f, 429) : null;
    if (attempted) {
      f.beforeSave = state => {
        if (!attempted()) return;
        state.gmail_recovery.pages_completed = -1;
        changed++;
      };
    } else {
      f.inventory = args => {
        assert.ok(args.singlePage);
        const bad = f.state();
        bad.gmail_recovery.pages_completed = -1;
        f.setState(bad);
        changed++;
        t.mock.timers.setTime(f.options.ingestDeadlineAt);
        return { families: f.stored, nextCursor: null };
      };
    }
    const run = await f.once();
    assert.ok(changed > 0);
    if (attempted) assert.equal(attempted(), 1);
    assert.equal(run.state.gmail_recovery.pages_completed, -1);
    assert.equal(run.receipt.files_seen, 0);
    assert.equal(run.receipt.status, "error");
    assert.equal(run.receipt.issue_code, "INGEST_FAILED");
    assert.equal(run.receipt.provider_check_complete, false);
    assert.equal(run.receipt.complete_sweep, false);
  }));

// A mail in the bin, or a long mail saved in parts, waits for the owner's
// answer. That question stays counted, but it does not turn a pause into a failure.
for (const waiting of ["a mail in the bin", "a long mail in parts"]) for (const pause of ["quota", "deadline"])
  test("a Gmail " + pause + " pause stays calm while " + waiting + " waits for the owner", async t => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    await fixture(async f => {
      f.setState({ version: 1, done: {}, skipped: {} });
      f.ids = ["mail-0", "mail-1", "mail-2", "mail-3"];
      const long = "An invented line of an ordinary long letter. ".repeat(12_000);
      f.content = id => waiting === "a long mail in parts" && id === "mail-1" ? long : ordinary;
      f.options = { deferGmailRemovals: true, allowPartialRefresh: true, ingestNowMs: Date.now, ingestDeadlineAt: NOW + 600_000 };
      const first = await f.once();
      assert.ifError(first.error);
      assert.equal(first.state.gmail_recovery.stage, "stored");
      const nextDay = () => { t.mock.timers.tick(86_400_000); f.options.ingestDeadlineAt = Date.now() + 600_000; };
      if (waiting === "a mail in the bin") {
        nextDay();
        f.policy = id => messagePolicy(async () => "", id, { fetchImpl: async () =>
          Response.json({ id, labelIds: [id === "mail-0" ? "TRASH" : "INBOX"] }) });
        f.inventory = args => args.singlePage ? { families: new Set(["gmail:mail-0", "gmail:mail-1"]), nextCursor: "gmail:mail-1" }
          : new Set([...f.stored].filter(uid => args.uids.includes(uid)));
        assert.ifError((await f.once()).error);
      }
      const before = f.state();
      assert.equal(Object.keys(before.gmail_owner_removals || {}).length + Object.keys(before.ingest_pending_families || {}).length, 1);
      nextDay();
      const attempted = pause === "quota" ? interruptList(f, 429) : null;
      f.inventory = args => {
        if (pause === "deadline" && args.singlePage) t.mock.timers.setTime(f.options.ingestDeadlineAt);
        return args.singlePage ? { families: f.stored, nextCursor: null } : new Set([...f.stored].filter(uid => args.uids.includes(uid)));
      };
      const paused = await f.once();
      assert.ifError(paused.error);
      if (attempted) assert.equal(attempted(), 1);
      assert.equal(paused.receipt.files_seen, 0);
      assert.equal(paused.receipt.status, "ready");
      assert.equal(paused.receipt.issue_code, undefined);
      assert.match(paused.receipt.detail, /; more_history=1/);
      for (const field of ["walk_complete", "provider_check_complete", "complete_sweep"]) assert.equal(paused.receipt[field], false);
      for (const field of ["done", "skipped", "gmail_recovery", "gmail_owner_removals", "ingest_pending_families"])
        assert.deepEqual(paused.state[field], before[field]);
    });
  });

test("a quota pause while newest mail comes first cannot hide a damaged saved place", t => storedPage(t, async (f, state) => {
  state.gmail_recovery.pages_completed = -1;
  f.setState(state);
  const attempted = interruptList(f, 429);
  f.options.dailyRecent = true;
  const run = await f.once();
  assert.equal(attempted(), 1);
  assert.equal(run.receipt.files_seen, 0);
  assert.equal(run.receipt.status, "error");
  assert.equal(run.receipt.issue_code, "INGEST_FAILED");
  assert.equal(run.receipt.provider_check_complete, false);
}));

test("running out of time on the first day with new reading rules stays calm", t => storedPage(t, async (f, state) => {
  state.gmail_recovery.policy_fingerprint = "of an older version";
  f.setState(state);
  f.messagePage = () => {
    t.mock.timers.setTime(f.options.ingestDeadlineAt);
    return { ids: f.ids, nextPageToken: null };
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.notEqual(run.state.gmail_recovery.policy_fingerprint, "of an older version");
  assert.equal(run.receipt.files_seen, 0);
  assert.equal(run.receipt.status, "ready");
  assert.equal(run.receipt.issue_code, undefined);
  for (const field of ["walk_complete", "provider_check_complete", "complete_sweep"]) assert.equal(run.receipt[field], false);
}));
