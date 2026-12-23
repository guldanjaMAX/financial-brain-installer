import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cmdLoad, readSourceFreshness } from "../brain.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { dailySlotCovered } from "../operations/daily-catchup.mjs";
import { providerNoChangeCheckAt } from "../worker/src/lib/source-receipt.js";

const start = Date.parse("2026-12-23T09:16:59Z");
const event = { id: "one", status: "confirmed", summary: "Synthetic event",
  start: { dateTime: "2026-12-01T13:00:00Z" }, end: { dateTime: "2026-12-01T14:00:00Z" },
  updated: "2026-11-30T13:00:00Z" };

async function setup(t, calendar = {}) {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const f = await createProductFixture();
  const home = mkdtempSync(join(process.env.HOME, "calendar-empty-"));
  t.after(() => { f.close(); rmSync(home, { recursive: true, force: true }); });
  const path = join(home, "manifest.json");
  writeFileSync(path, JSON.stringify({ brain: { domain: "brain.invalid" }, client: { slug: "fixture" },
    corpora: { calendar: { enabled: true } }, calendar: { maxRetries: 0, ...calendar } }));
  const calls = [], receipts = [], routes = [];
  let pages, loads = 0;
  const expected = await f.post("/api/admin/brain/source-expectation", {
    source: "calendar", kind: "calendar", expected_refresh_seconds: 86400,
  }, { "X-Admin-Key": f.env.ADMIN_KEY });
  assert.equal(expected.status, 200);
  const transport = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "www.googleapis.com") {
      if (u.searchParams.has("fields")) return Response.json({ items: [] });
      calls.push(u.searchParams);
      const page = pages.shift();
      assert.ok(page, "unexpected provider request");
      return Response.json(page, { status: page.code ?? 200 });
    }
    assert.equal(u.hostname, "brain.invalid");
    routes.push(u.pathname);
    return f.worker.fetch(new Request(url, init), f.env, { waitUntil() {} });
  };
  t.mock.method(globalThis, "fetch", transport);
  const access = { fetchImpl: transport, resolveAdminKey: () => f.env.ADMIN_KEY };
  const source = { key: "calendar", run_key: "calendar", source_names: ["calendar"],
    class: "machine-pull", owner: "daily-task", status: "ready" };
  return { calls, receipts, routes, token: () => JSON.parse(readFileSync(join(home, ".brain-ingest-calendar.json"))).primary.sync_token,
    async run(...script) {
      const sample = script[0] === "starter";
      if (sample) script.shift();
      pages = [...script];
      const before = calls.length, posts = receipts.length;
      t.mock.timers.setTime(start + loads++ * 420000);
      let row, reads = 0;
      const daily = await runDailyRefresh({
        plan: { identity: { id: "v1-calendar" }, manifest_path: path, enabled: true, ready: true, sources: [source] },
        acquireLock: () => ({ assertOwned() {}, release() {} }), now: () => new Date(Date.now()),
        runSource: () => cmdLoad(path, { ...access, lifecycleLockHeld: true,
          flags: { only: "calendar", ...(sample ? { limit: "3" } : {}) }, installerGoogleSample: sample,
          allowPartialRefresh: true, log() {}, probes: { calendar: () => ({ connected: true }) },
          sourceIngestLockOptions: { home }, resolveBaseUrl: () => "https://brain.invalid",
          getAccessToken: async () => "synthetic",
          saveCalendarCheckpoint(file, state) {
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, JSON.stringify(state));
          },
          postSourceReceipt: async (_base, _key, receipt) => {
            const response = await f.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": f.env.ADMIN_KEY });
            assert.equal(response.status, 200);
            receipts.push(receipt);
          },
        }),
        readFreshness: async () => {
          const inventory = await readSourceFreshness(path, access);
          reads++;
          row = inventory.sources.find(item => item.name === "calendar");
          return row ? { calendar: { kind: row.kind, ...row.receipt, ...row.freshness } } : {};
        },
      });
      const result = daily.sources[0];
      assert.ok(reads >= 1, "daily checked the inventory");
      assert.equal(receipts[posts]?.status, "indexing");
      assert.equal(receipts[posts]?.run_id, receipts.at(-1)?.run_id);
      assert.equal(calls.length - before, script.length);
      assert.equal(receipts.length - posts, 2);
      if (reads === 1) {
        row = (await readSourceFreshness(path, access)).sources.find(item => item.name === "calendar");
      }
      assert.equal(row.receipt.latest_run.run_id, receipts.at(-1).run_id);
      const covered = dailySlotCovered("calendar", { kind: row.kind, ...row.receipt, ...row.freshness },
        Date.now(), Date.now());
      return { daily, result, row, covered };
    } };
}

function quiet({ daily, result, row, covered }, prior = null) {
  assert.equal(daily.status, "complete", result.reason);
  assert.equal(result.status, "complete");
  assert.equal(result.check_verified, true);
  assert.equal(result.no_change, true);
  assert.equal(covered, true, "the verified read covers its own daily slot");
  assert.equal(result.freshness_advanced, false);
  assert.equal(result.last_check_at_after, new Date(Date.now()).toISOString());
  assert.equal(row.freshness.state, "ok");
  assert.equal(row.receipt.last_check_at, result.last_check_at_after);
  assert.equal(row.receipt.last_successful_run_at, prior);
  assert.equal(row.receipt.latest_run.provider_check_complete, true);
  assert.equal(row.receipt.latest_run.outcome, "empty");
}
function failed({ daily, result, covered }) {
  assert.equal(daily.status, "failed");
  assert.equal(result.status, "failed");
  assert.equal(result.check_verified, false);
  assert.equal(covered, false, "an incomplete read cannot cover the daily slot");
  assert.equal(result.freshness_advanced, false);
}

test("empty Calendar on first and second load", async t => {
  const h = await setup(t);
  const one = await h.run({ items: [], nextSyncToken: "first" });
  quiet(one);
  const two = await h.run({ items: [], nextSyncToken: "second" });
  assert.deepEqual(h.calls.map(q => q.get("syncToken")), [null, "first"]);
  assert.equal(h.token(), "second");
  quiet(two);
});

test("quiet incremental after an accepted event", async t => {
  const h = await setup(t);
  const one = await h.run({ items: [event], nextSyncToken: "first" });
  assert.equal(one.result.freshness_advanced, true);
  const two = await h.run({ items: [], nextSyncToken: "second" });
  assert.equal(h.calls[1].get("syncToken"), "first");
  quiet(two, new Date(start).toISOString());
});

test("all events before the configured window", async t => {
  const fullSyncSince = "2026-12-10T00:00:00.000Z";
  const h = await setup(t, { fullSyncSince });
  const items = [event].filter(e => Date.parse(e.end.dateTime) > Date.parse(fullSyncSince));
  const result = await h.run({ items, nextSyncToken: "end" });
  assert.equal(h.calls[0].get("timeMin"), fullSyncSince);
  quiet(result);
});

test("Google error and unrecovered expired token", async t => {
  const h = await setup(t);
  await h.run({ items: [], nextSyncToken: "first" });
  const denied = await h.run({ code: 403 });
  const expired = await h.run({ code: 410 }, { code: 410 });
  assert.deepEqual(h.calls.map(q => q.get("syncToken")), [null, "first", "first", null]);
  failed(denied); failed(expired);
});

test("read cut off after page one", async t => {
  const h = await setup(t);
  const result = await h.run({ items: [event], nextPageToken: "p2" }, { code: 403 });
  assert.equal(h.calls[1].get("pageToken"), "p2");
  assert.equal(h.token(), null);
  failed(result);
});

test("unproven empty terminal page", async t => {
  const h = await setup(t);
  const result = await h.run({ items: [] });
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  failed(result);
});

test("unproven terminal page with an event", async t => {
  const h = await setup(t);
  const result = await h.run({ items: [event], nextPageToken: "p2" }, { items: [] });
  assert.equal(h.calls[1].get("pageToken"), "p2");
  assert.equal(h.receipts.at(-1).docs_added, 1);
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  failed(result);
});

test("expired token followed by complete new full traversal", async t => {
  const h = await setup(t);
  await h.run({ items: [], nextSyncToken: "first" });
  const result = await h.run({ code: 410 }, { items: [], nextSyncToken: "fresh" });
  assert.deepEqual(h.calls.map(q => q.get("syncToken")), [null, "first", null]);
  assert.equal(h.token(), "fresh");
  quiet(result);
});

test("only cancellation", async t => {
  const h = await setup(t);
  await h.run({ items: [event], nextSyncToken: "first" });
  const result = await h.run({ items: [{ id: event.id, status: "cancelled" }], nextSyncToken: "second" });
  assert.ok(h.routes.includes("/api/admin/brain/calendar-cancellation"));
  assert.equal(h.token(), "second");
  quiet(result, new Date(start).toISOString());
});

test("starter followed by exact readback of the same event seven minutes later", async t => {
  const h = await setup(t);
  const sample = await h.run("starter", { items: [event], nextPageToken: "more" });
  failed(sample);
  assert.equal(h.calls[0].get("maxResults"), "3");
  assert.equal(h.receipts.at(-1).docs_added, 1);
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  const second = await h.run({ items: [event], nextSyncToken: "full" });
  assert.equal(h.calls[1].has("syncToken"), false);
  assert.ok(h.routes.includes("/api/admin/brain/ingest-part-proof"));
  assert.equal(h.routes.filter(path => path === "/api/admin/brain/ingest").length, 1);
  assert.equal(h.receipts.at(-1).docs_resumed, 1);
  assert.equal(h.token(), "full");
  quiet(second, new Date(start).toISOString());
  const run = second.row.receipt.latest_run;
  assert.equal(run.files_seen, 1);
  assert.equal(run.docs_unchanged, 0);
  for (const change of [{ files_seen: 2 }, { delete_action: null }, { walk_complete: false },
    { provider_check_complete: false }, { docs_failed: 1 }, { docs_refused: 1 }]) {
    assert.equal(providerNoChangeCheckAt("calendar", { ...run, ...change }), null);
  }
});
