// When the WORDS of calendar records change, events loaded earlier must be read
// once more, and that one full read must stay cheap: only changed events are
// sent. The real command and the real Worker run here; only Google is scripted.
// Every event, name and address is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdIngestCalendar } from "../brain.mjs";
import { ingestEnvelopes, syncAll } from "../connectors/google-calendar.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";

const COUNT = 60;
const events = Array.from({ length: COUNT }, (_, i) => ({
  id: `madeup${i}`, status: "confirmed", summary: `Site visit ${i}`, updated: "2031-04-01T12:00:00Z",
  start: { dateTime: "2031-04-08T15:00:00-07:00", timeZone: "America/Phoenix" },
  end: { dateTime: "2031-04-08T16:00:00-07:00", timeZone: "America/Phoenix" },
}));

async function setup(t, list = events) {
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: "America/Phoenix", INGEST_VERSION: { id: "fixture-runtime" } } });
  const home = mkdtempSync(join(tmpdir(), "calendar-again-"));
  t.after(() => { f.close(); rmSync(home, { recursive: true, force: true }); });
  const manifest = join(home, "brain.manifest.json");
  writeFileSync(manifest, "{}\n");
  const statePath = join(home, ".brain-ingest-calendar.json");
  const seen = { sent: [], bulk: 0, tokens: [], failBulk: false };
  const transport = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === "www.googleapis.com") {
      seen.tokens.push(url.searchParams.get("syncToken"));
      const items = url.searchParams.get("syncToken") ? seen.changes ?? [] : list;
      return new Response(JSON.stringify({ items, nextSyncToken: `made-up-${seen.tokens.length}` }), { status: 200 });
    }
    assert.equal(url.hostname, "brain.invalid");
    if (url.pathname === "/api/admin/brain/ingest") seen.sent.push(JSON.parse(init.body).source_id);
    if (url.pathname === "/api/admin/brain/ingest-part-proof") {
      seen.bulk += 1;
      seen.checked?.();
      if (seen.failBulk) return new Response("{}", { status: 400 });
    }
    return f.worker.fetch(new Request(url, init), f.env, { waitUntil() {} });
  };
  t.mock.method(globalThis, "fetch", transport);
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  return { f, seen, statePath,
    run: async (flags = {}) => {
      seen.sent.length = 0; seen.bulk = 0; seen.tokens.length = 0;
      const { sent } = await cmdIngestCalendar({ brain: { domain: "brain.invalid" } }, manifest, flags, {
        sourceIngestLockOptions: { home }, resolveBaseUrl: async () => "https://brain.invalid", resolveAdminKey: () => f.env.ADMIN_KEY,
        ingestDeadlineAt: seen.deadline,
        getAccessToken: async () => "made-up-access", fetchImpl: transport, postSourceReceipt: async () => {},
        googleCalendar: { syncAll, ingestEnvelopes: args => ingestEnvelopes({ ...args, fetchImpl: transport }) },
      });
      return sent;
    },
    // What an install on the earlier release has on disk: the same sync token, the older version.
    asIfLoadedBefore: () => {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      state.primary.param_fingerprint = state.primary.param_fingerprint.replace(/^v\d+/, "v1");
      writeFileSync(statePath, JSON.stringify(state));
    },
  };
}

test("an install with the old words reads every event once, sends only the changed ones, then asks for changes only", async t => {
  const x = await setup(t);
  const first = await x.run();
  assert.equal(first.created, COUNT);
  assert.equal(x.seen.bulk, 0, "a first load has nothing to compare with");
  // Two stored records carry words from before.
  x.f.raw("UPDATE documents SET meta=json_set(meta,'$.calendar_revision',?) WHERE doc_uid IN ('calendar:gcal:primary:madeup7','calendar:gcal:primary:madeup41')", "0".repeat(64));
  x.asIfLoadedBefore();
  const again = await x.run();
  assert.deepEqual(x.seen.tokens, [null], "one full read, no old token");
  assert.deepEqual(x.seen.sent.toSorted(), ["gcal:primary:madeup41", "gcal:primary:madeup7"], "58 unchanged events are not sent again");
  assert.equal(x.seen.bulk, 2, "60 events are checked in two requests");
  assert.equal(again.unchanged, 58 + 2 - again.updated);
  assert.equal(again.resumed_skipped, 0);
  await x.run();
  assert.equal(x.seen.tokens[0]?.startsWith("made-up-"), true, "the next run asks for changes only");
  assert.equal(x.seen.sent.length + x.seen.bulk, 0);
});

test("a full calendar check too long for one daily delivers new appointments first and resumes", async t => {
  const list = Array.from({ length: 120 }, (_, i) => ({ ...events[0], id: "saved" + i }));
  const x = await setup(t, list);
  await x.run();
  x.asIfLoadedBefore();
  list.splice(80, 0, { ...events[0], id: "fresh", updated: "2031-04-02T12:00:00Z" });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  x.seen.checked = () => { now += 1000; };
  x.seen.deadline = now + 2000;
  await assert.rejects(x.run(), /deadline/i);
  assert.deepEqual(x.seen.sent, ["gcal:primary:fresh"]);
  assert.equal(x.f.first("SELECT count(*) AS n FROM documents WHERE deleted_at IS NULL").n, 121);
  x.seen.deadline = now + 2000;
  await x.run();
  assert.deepEqual(x.seen.sent, []);
  assert.equal(x.seen.bulk, 2);
  delete x.seen.deadline;
  await x.run();
  assert.ok(x.seen.tokens[0]);
  assert.equal(x.seen.bulk, 0);
});

test("an event marked cancelled here but on again at Google is sent, so the mark goes away", async t => {
  const x = await setup(t);
  await x.run();
  const status = () => JSON.parse(x.f.first("SELECT meta FROM documents WHERE doc_uid='calendar:gcal:primary:madeup5'").meta).status;
  x.f.raw("UPDATE documents SET meta=json_set(meta,'$.status','cancelled') WHERE doc_uid='calendar:gcal:primary:madeup5'");
  assert.equal(status(), "cancelled");
  x.asIfLoadedBefore();
  await x.run();
  assert.deepEqual(x.seen.sent, ["gcal:primary:madeup5"]);
  assert.equal(status(), "confirmed");
});

test("a check that cannot be made sends everything, and a reset still sends everything", async t => {
  const x = await setup(t);
  await x.run();
  x.asIfLoadedBefore();
  x.seen.failBulk = true;
  const blind = await x.run();
  assert.equal(x.seen.sent.length, COUNT);
  assert.equal(blind.unchanged, COUNT);
  x.seen.failBulk = false;
  await x.run({ reset: true });
  assert.equal(x.seen.sent.length, COUNT, "--reset asks for every event to be sent");
});

test("one full window on upgrade checks saved revisions even when all events fit in that window", async t => {
  const list = events.slice(0, 24);
  const x = await setup(t, list);
  assert.equal((await x.run()).created, 24);
  x.asIfLoadedBefore();
  list.push(events[24]);
  const update = await x.run();
  assert.deepEqual(x.seen.sent, ["gcal:primary:madeup24"]);
  assert.equal(update.unchanged, 24);
  assert.equal(x.seen.bulk, 1);
  await x.run();
  assert.equal(x.seen.sent.length + x.seen.bulk, 0);
});

test("a normal day with a few changes makes no extra request", async t => {
  const x = await setup(t);
  await x.run();
  x.seen.changes = [{ ...events[3], summary: "Site visit moved", updated: "2031-04-02T12:00:00Z" }];
  const daily = await x.run();
  assert.equal(daily.updated, 1);
  assert.deepEqual([x.seen.sent.length, x.seen.bulk], [1, 0]);
});

// The tests above compare this version with itself. This one compares it with the
// published version: the file holds what 0.4.80 really left behind for 30 made-up
// events (its state file, and the checksum it stored with each event).
const published = JSON.parse(readFileSync(new URL("./fixtures/calendar-saved-by-0480.json", import.meta.url), "utf8"));

test("the first load after the update sends only the events whose words changed, not what 0.4.80 already saved", async t => {
  const x = await setup(t, published.events);
  assert.equal((await x.run()).created, published.events.length);
  for (const [uid, revision] of Object.entries(published.stored)) {
    x.f.raw("UPDATE documents SET meta=json_set(meta,'$.calendar_revision',?) WHERE doc_uid=?", revision, uid);
  }
  writeFileSync(x.statePath, JSON.stringify(published.state));
  const update = await x.run();
  assert.deepEqual(x.seen.tokens, [null], "the changed words cost one full read");
  // New words in this version: the owner said no, and the owner has not answered.
  assert.deepEqual(x.seen.sent.toSorted(), ["gcal:primary:noanswer", "gcal:primary:ownersaidno"], "28 events did not change and are not sent again");
  assert.equal(update.updated, 2);
  assert.equal(update.unchanged, published.events.length - 2);
  await x.run();
  assert.equal(x.seen.tokens[0]?.startsWith("made-up-"), true, "the next run asks for changes only");
  assert.equal(x.seen.sent.length + x.seen.bulk, 0);
});
