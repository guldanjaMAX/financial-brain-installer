import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cmdIngestCalendar, credentialRefusalOf, describeLoadResult } from "../brain.mjs";
import { syncAll, ingestEnvelopes, buildEnvelope } from "../connectors/google-calendar.mjs";
import { providerWithheldCheckAt } from "../worker/src/lib/source-receipt.js";
import { sourceInventory, coverageGapReport } from "../worker/src/lib/store-d1.js";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";

const NOW = Date.parse("2026-12-01T15:00:00Z");
const event = (id, description) => ({ id, description, summary: "Synthetic meeting", status: "confirmed",
  start: { dateTime: "2026-12-01T15:00:00Z" }, end: { dateTime: "2026-12-01T16:00:00Z" }, updated: "2026-12-01T14:00:00Z" });

async function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: NOW });
  t.mock.method(globalThis, "fetch", () => assert.fail("ambient network forbidden"));
  const f = await createProductFixture();
  t.after(() => f.close());
  const home = mkdtempSync(join(process.env.HOME, "calendar-refusal-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "manifest.json"), statePath = join(home, ".brain-ingest-calendar.json");
  writeFileSync(path, "{}");
  let items = [], genericRefusal = false, reads = 0, writes = 0;
  const receipts = [], tokens = [];
  const transport = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.hostname === "www.googleapis.com") {
      reads++; tokens.push(parsed.searchParams.get("syncToken"));
      return Response.json({ items, nextSyncToken: `next-${reads}` });
    }
    assert.equal(parsed.hostname, "brain.invalid");
    writes++;
    if (genericRefusal) return Response.json({ error: "synthetic unrelated refusal", labels: ["unknown"] }, { status: genericRefusal === 503 ? 503 : 422 });
    return f.worker.fetch(new Request(url, init), f.env, { waitUntil() {} });
  };
  const options = { sourceIngestLockOptions: { home }, getAccessToken: async () => "synthetic",
    resolveBaseUrl: async () => "https://brain.invalid", resolveAdminKey: () => f.env.ADMIN_KEY,
    fetchImpl: transport, googleCalendar: { syncAll, ingestEnvelopes: args => ingestEnvelopes({ ...args, fetchImpl: transport, sleep: async () => {} }) },
    postSourceReceipt: async (_base, _key, receipt) => {
      receipts.push(receipt);
      const response = await f.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": f.env.ADMIN_KEY });
      assert.equal(response.status, 200, "the real Worker accepts the real command receipt");
    },
  };
  return { f, receipts, tokens, state: () => JSON.parse(readFileSync(statePath, "utf8")),
    get reads() { return reads; }, get writes() { return writes; },
    async run(events, refuse = false, flags = {}) { items = events; genericRefusal = refuse;
      return cmdIngestCalendar({ brain: { domain: "brain.invalid" } }, path, flags, options); } };
}

test("Calendar safety omissions stay visible across quiet checks and clear after a clean edit", async t => {
  const h = await fixture(t);
  const secret = event("held", ["PRIVATE-MARKER", ["sk", "proj", "A7".repeat(20)].join("-")].join(" "));
  assert.ok(credentialRefusalOf(buildEnvelope(secret).envelope), "the actual safety scanner detects the event");
  const loaded = describeLoadResult(await h.run([secret, event("healthy", "Ordinary synthetic planning.")]));
  assert.equal(loaded.partial, true, "manual loading discloses the missing event");
  assert.match(loaded.text, /1 held by credential safety/);
  assert.equal(h.reads, 1);
  assert.ok(h.writes >= 1, "healthy work reaches the real Worker");
  const receipt = h.receipts.at(-1);
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.docs_refused, 1);
  assert.equal(receipt.docs_failed, 0);
  assert.equal(receipt.complete_sweep, false, "omissions cannot certify complete history");
  assert.equal(h.state().primary.sync_token, "next-1");
  assert.equal(JSON.stringify([h.state(), h.receipts]).includes("PRIVATE-MARKER"), false);
  assert.equal(h.f.first("SELECT COUNT(*) AS n FROM documents WHERE source_id='gcal:primary:held'").n, 0);
  t.mock.timers.setTime(NOW + 1000);
  await h.run([]);
  assert.equal(h.tokens[1], "next-1", "the next check uses the saved incremental cursor");
  assert.equal(h.receipts.at(-1).docs_refused, 1, "quiet updates cannot erase the unresolved omission");
  const inventory = await sourceInventory(h.f.env);
  const row = inventory.rows.find(source => source.source_id === "calendar");
  assert.ok(providerWithheldCheckAt("calendar", row.receipt.latest_run), "the actual durable inventory proves the check with its omission");
  t.mock.timers.setTime(NOW + 2000);
  await h.run([event("held", "Cleaned synthetic meeting details.")]);
  assert.equal(h.receipts.at(-1).docs_refused, 0);
  assert.equal(h.state().primary.sync_token, "next-3");
  assert.equal(h.f.first("SELECT COUNT(*) AS n FROM documents WHERE source_id='gcal:primary:held'").n, 1);
});

test("an unrelated Calendar refusal still holds its cursor and then recovers", async t => {
  const h = await fixture(t);
  await h.run([event("retry", "Ordinary synthetic meeting.")], true);
  assert.equal(h.reads, 1); assert.equal(h.writes, 3, "the actual send decision and retries were reached");
  assert.equal(h.receipts.at(-1).status, "error");
  assert.equal(h.receipts.at(-1).docs_refused, 1);
  assert.throws(h.state, /ENOENT/, "a generic refusal cannot advance the provider cursor");
  await h.run([event("retry", "Ordinary synthetic meeting.")]);
  assert.equal(h.receipts.at(-1).status, "ready");
  assert.equal(h.state().primary.sync_token, "next-2");
});

test("an all-held Calendar check completes daily work while retaining missing evidence", async t => {
  const h = await fixture(t);
  const secret = event("held-only", ["sk", "proj", "A7".repeat(20)].join("-"));
  assert.ok(credentialRefusalOf(buildEnvelope(secret).envelope));
  const result = await runDailyRefresh({
    plan: { identity: { id: "v1-calendar" }, manifest_path: "/synthetic/manifest.json", enabled: true, ready: true,
      sources: [{ key: "calendar", run_key: "calendar", source_names: ["calendar"], class: "machine-pull", owner: "daily-task", status: "ready" }] },
    acquireLock: () => ({ assertOwned() {}, release() {} }), now: () => new Date(Date.now()),
    runSource: async () => { await h.run([secret]); return { status: "partial", partial: 1, loaded: 1 }; },
    readFreshness: async () => Object.fromEntries((await sourceInventory(h.f.env)).rows.map(row => [row.source_id,
      { kind: row.kind, ...row.receipt }])),
  });
  assert.equal(h.reads, 1, "the real calendar traversal reached its boundary");
  assert.equal(result.status, "complete");
  assert.equal(result.sources[0].check_verified, true);
  assert.equal(result.sources[0].docs_withheld, 1);
  assert.equal(result.sources[0].freshness_advanced, false);
  assert.equal(h.receipts.at(-1).complete_sweep, false);
});

test("a safety hold cannot hide a failed healthy event delivery", async t => {
  const h = await fixture(t);
  await h.run([event("held", ["sk", "proj", "A7".repeat(20)].join("-")), event("retry", "Ordinary planning.")], 503);
  assert.equal(h.reads, 1); assert.equal(h.writes, 3, "the failed delivery was really attempted");
  assert.equal(h.receipts.at(-1).status, "error");
  assert.equal(h.receipts.at(-1).docs_failed, 1);
  assert.equal(h.receipts.at(-1).docs_refused, 1);
  assert.equal(h.receipts.at(-1).refusal_reason, undefined);
  assert.throws(h.state, /ENOENT/);
});

test("Calendar applies the Worker's link redaction before deciding to omit an event", async t => {
  const h = await fixture(t);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const token = Array.from({ length: 64 }, (_, i) => alphabet[(i * 17 + 5) % alphabet.length]).join("");
  const payment = event("payment", "Synthetic billing context: https://invoice.stripe.com/i/acct_" +
    "A".repeat(8) + "/" + token + "?token=" + token);
  assert.ok(credentialRefusalOf(buildEnvelope(payment).envelope), "the raw event reaches the real scanner decision");
  await h.run([payment]);
  assert.equal(h.reads, 1); assert.equal(h.writes, 1, "the sanitized event reaches the real Worker");
  assert.equal(h.receipts.at(-1).docs_refused, 0);
  assert.equal(h.receipts.at(-1).complete_sweep, true);
  const row = h.f.first("SELECT text AS content FROM chunks WHERE doc_uid='calendar:gcal:primary:payment' ORDER BY chunk_ix LIMIT 1");
  assert.match(row.content, /Synthetic billing context/);
  assert.match(row.content, /REDACTED:sensitive_payment_url/);
  assert.equal(row.content.includes(token), false);
});

test("an unclassified Calendar omission survives quiet checks until a complete walk reconciles it", async t => {
  const h = await fixture(t);
  const healthy = event("healthy", "Ordinary synthetic planning.");
  await h.run([healthy]);
  assert.equal(h.receipts.at(-1).complete_sweep, true, "the actual command first proves full coverage");
  t.mock.timers.setTime(NOW + 1000);
  await h.run([{ id: "incomplete", summary: "Synthetic incomplete meeting" }]);
  assert.equal(h.reads, 2, "the actual provider walk encountered the malformed event");
  assert.equal(h.receipts.at(-1).docs_refused, 1);
  assert.equal(h.receipts.at(-1).refusal_reason, undefined);
  assert.equal(h.state().primary.sync_token, "next-2");
  t.mock.timers.setTime(NOW + 2000);
  await h.run([]);
  assert.equal(h.receipts.at(-1).docs_refused, 0, "the quiet window itself contains no new omission");
  const quiet = await coverageGapReport(h.f.env, { now: NOW + 2000, allowedSources: ["calendar"] });
  assert.ok(quiet.gaps.some(gap => gap.source === "calendar" && gap.type === "history_unproven"),
    "the earlier unclassified omission is still missing evidence");
  t.mock.timers.setTime(NOW + 3000);
  await h.run([healthy, event("incomplete", "Completed synthetic meeting details.")], false, { reset: true });
  assert.equal(h.receipts.at(-1).complete_sweep, true);
  const resolved = await coverageGapReport(h.f.env, { now: NOW + 3000, allowedSources: ["calendar"] });
  assert.equal(resolved.gaps.some(gap => gap.source === "calendar" && gap.type === "history_unproven"), false);
});
