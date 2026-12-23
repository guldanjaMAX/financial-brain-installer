// One date of a repeating meeting that was called off or moved. Google sends it
// as a separate stub with only an id, the series and the original start
// (https://developers.google.com/workspace/calendar/api/v3/reference/events,
// `status`). The earlier release threw the stub away and the series went on saying "every
// Wednesday". Every meeting, name and address here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdIngestCalendar } from "../brain.mjs";
import { ingestEnvelopes, syncAll, syncCalendar } from "../connectors/google-calendar.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";

const NOW = Date.parse("2026-12-22T19:45:00Z");
const PHX = "America/Phoenix";
const CAL = { id: "primary", key: "primary", label: null };
const at = dateTime => ({ dateTime, timeZone: PHX });
const weekly = (over = {}) => ({ id: "sync1", status: "confirmed", summary: "1:1 Marcus Bell", iCalUID: "sync1@google.com",
  updated: "2026-10-01T12:00:00Z", start: at("2026-10-07T10:00:00-07:00"), end: at("2026-10-07T10:30:00-07:00"), recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"], ...over });
const off = (day, id = "sync1") => ({ id: `${id}_${day.replaceAll("-", "")}T170000Z`, status: "cancelled", recurringEventId: id, originalStartTime: at(`${day}T10:00:00-07:00`) });
const on = (day, start = `${day}T10:00:00-07:00`, over = {}) => ({ id: `sync1_${day.replaceAll("-", "")}T170000Z`, status: "confirmed", summary: "1:1 Marcus Bell",
  recurringEventId: "sync1", originalStartTime: at(`${day}T10:00:00-07:00`), start: at(start), end: at(start.replace(":00:00", ":30:00")), updated: "2026-12-20T12:00:00Z", ...over });

// A scripted Google: the pages of changes, single events, and the dates of a series.
function google({ items = [], single = {}, instances = {}, fail = null }) {
  const calls = [];
  return { calls, fetchImpl: async input => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname.split("/calendars/primary/events")[1]);
    calls.push(path || "list");
    const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
    if (!path) return reply({ items, nextSyncToken: "made-up-next" });
    if (fail) return reply({ error: { code: fail } }, fail);
    const [, id, more] = path.split("/");
    if (more === "instances") {
      assert.equal(url.searchParams.get("showDeleted"), "true", "without this Google leaves the called-off dates out");
      return instances[id] ? reply({ items: instances[id] }) : reply({ error: { code: 404 } }, 404);
    }
    return single[id] ? reply(single[id]) : reply({ error: { code: 404 } }, 404);
  } };
}
const sync = (g, over = {}) => syncCalendar({ calendar: CAL, config: { maxRetries: 0 }, getAccessToken: async () => "made-up", fetchImpl: g.fetchImpl, now: () => NOW, ...over });
const changesOnly = { state: { sync_token: "made-up-old" } };
const words = result => result.documents.find(doc => doc.source_id === "gcal:primary:sync1")?.content;

test("a full read tells the called-off and the moved date in the words of the series, with no extra request", async () => {
  const g = google({ items: [off("2026-12-23"), weekly(), on("2026-12-30", "2026-12-31T14:00:00-07:00")] });
  const result = await sync(g);
  assert.match(words(result), /called off since Saturday, 1 November 2025, so there is no meeting on: Wednesday, 23 December 2026\./);
  assert.match(words(result), /moved since Saturday, 1 November 2025: Wednesday, 30 December 2026 is now Thursday, 31 December 2026, 2:00 PM \(UTC-07:00\)\./);
  assert.deepEqual(g.calls, ["list"]);
  // The answer guard reads "cancelled" in a calendar record as "all of it is off".
  assert.doesNotMatch(words(result), /cancell?ed/i);
  assert.equal(result.deletions.length, 1, "an occurrence stored earlier is still marked as before");
});

test("one stub in a read of changes brings the series back with its current dates", async () => {
  const g = google({ items: [off("2026-12-23")], single: { sync1: weekly() },
    instances: { sync1: [on("2026-12-16"), off("2026-11-25"), off("2026-12-23"), on("2026-12-30")] } });
  const result = await sync(g, changesOnly);
  assert.equal(result.mode, "incremental");
  assert.equal(result.ok, true);
  assert.match(words(result), /no meeting on: Wednesday, 25 November 2026; Wednesday, 23 December 2026\./);
  assert.doesNotMatch(words(result), /were moved/, "dates that stand as planned are not told");
  assert.deepEqual(g.calls, ["list", "/sync1", "/sync1/instances"]);
  assert.equal(result.events_seen, 1);
  assert.equal(result.state.sync_token, "made-up-next");
});

test("a date that is on again loses the line, a renamed series keeps it", async () => {
  const restored = google({ items: [on("2026-12-23")], single: { sync1: weekly() }, instances: { sync1: [on("2026-12-23")] } });
  assert.doesNotMatch(words(await sync(restored, changesOnly)), /called off/);
  const renamed = google({ items: [weekly({ summary: "Marcus and Rowan" })], instances: { sync1: [off("2026-12-23")] } });
  const text = words(await sync(renamed, changesOnly));
  assert.match(text, /Meeting: Marcus and Rowan/);
  assert.match(text, /no meeting on: Wednesday, 23 December 2026\./);
  assert.deepEqual(renamed.calls, ["list", "/sync1/instances"]);
});

test("an owner invited to one date only, and a series that is gone, change nothing", async () => {
  const guest = google({ items: [on("2026-12-23")] });
  const result = await sync(guest, changesOnly);
  assert.equal(result.ok, true);
  assert.equal(result.documents.length, 1);
  const gone = google({ items: [off("2026-12-23")], single: { sync1: { id: "sync1", status: "cancelled" } } });
  assert.equal((await sync(gone, changesOnly)).documents.length, 0);
});

test("when Google cannot answer, the old position is kept and the next run tries again", async () => {
  const result = await sync(google({ items: [off("2026-12-23")], fail: 503 }), changesOnly);
  assert.equal(result.ok, false);
  assert.equal(result.documents.length, 0);
  assert.equal(result.state.sync_token, "made-up-old");
});

test("old dates are left out, long lists are counted, and other set-ups make no extra request", async () => {
  const days = Array.from({ length: 40 }, (_, i) => new Date(Date.parse("2026-01-07") + i * 7 * 86400000).toISOString().slice(0, 10));
  const text = words(await sync(google({ items: [weekly({ start: at("2024-01-03T10:00:00-07:00"), end: at("2024-01-03T10:30:00-07:00") }), off("2025-03-05"), ...days.map(day => off(day))] })));
  assert.doesNotMatch(text, /5 March 2025/);
  assert.match(text, /no meeting on: 16 earlier ones; Wednesday, 29 April 2026; /);
  assert.match(text, /Wednesday, 7 October 2026\.\n/);
  const all = google({ items: [on("2026-12-23")] });
  await sync(all, { ...changesOnly, config: { maxRetries: 0, singleEvents: true } });
  assert.deepEqual(all.calls, ["list"]);
  const starter = google({ items: [off("2026-12-23")] });
  await sync(starter, { sampleLimit: 3 });
  assert.deepEqual(starter.calls, ["list"]);
});

test("many changed series at once are read in one full read, so a long pause can never block the calendar", async () => {
  const ids = Array.from({ length: 41 }, (_, i) => `many${i}`);
  const g = google({ items: ids.flatMap(id => [{ ...weekly(), id }, off("2026-12-23", id)]) });
  const result = await sync(g, changesOnly);
  assert.deepEqual(g.calls, ["list", "list"], "two requests, not 41");
  assert.equal(result.mode, "full");
  assert.match(result.reset_reason, /repeating meetings changed/);
  assert.equal(result.documents.filter(doc => /no meeting on: Wednesday, 23 December 2026/.test(doc.content)).length, 41);
});

test("an owner who loads from a chosen day is not told about dates before it", async () => {
  const g = google({ items: [weekly(), off("2026-11-25"), off("2026-12-23")] });
  const text = words(await sync(g, { config: { maxRetries: 0, fullSyncSince: "2026-12-01T00:00:00Z" } }));
  assert.match(text, /called off since Tuesday, 1 December 2026, so there is no meeting on: Wednesday, 23 December 2026./);
});

test("the real command stores it: the series in the Brain says which Wednesday is off", async t => {
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: PHX, INGEST_VERSION: { id: "fixture-runtime" } } });
  const home = mkdtempSync(join(tmpdir(), "calendar-changed-"));
  t.after(() => { f.close(); rmSync(home, { recursive: true, force: true }); });
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(console, "log", () => {});
  const manifest = join(home, "brain.manifest.json");
  writeFileSync(manifest, "{}\n");
  let g = google({ items: [weekly()] });
  const transport = (input, init) => new URL(String(input)).hostname === "brain.invalid"
    ? f.worker.fetch(new Request(input, init), f.env, { waitUntil() {} }) : g.fetchImpl(input);
  const run = () => cmdIngestCalendar({ brain: { domain: "brain.invalid" } }, manifest, {}, {
    sourceIngestLockOptions: { home }, resolveBaseUrl: async () => "https://brain.invalid", resolveAdminKey: () => f.env.ADMIN_KEY,
    getAccessToken: async () => "made-up", fetchImpl: transport, postSourceReceipt: async () => {},
    googleCalendar: { syncAll, ingestEnvelopes: args => ingestEnvelopes({ ...args, fetchImpl: transport }) },
  });
  const stored = () => f.first("SELECT group_concat(text,' ') AS text FROM chunks WHERE doc_uid='calendar:gcal:primary:sync1'").text;
  await run();
  assert.doesNotMatch(stored(), /called off/);
  g = google({ items: [off("2026-12-23")], single: { sync1: weekly() }, instances: { sync1: [off("2026-12-23")] } });
  const { sent } = await run();
  assert.equal(sent.updated, 1);
  assert.match(stored(), /no meeting on: Wednesday, 23 December 2026\./);
  assert.equal(f.rows("SELECT doc_uid FROM documents").length, 1, "no second record that could crowd out the series");
});
