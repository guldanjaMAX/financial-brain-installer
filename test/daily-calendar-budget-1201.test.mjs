import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { cmdIngestCalendar, cmdLoad } from "../brain.mjs";
import { SourceIngestLockError } from "../operations/source-ingest-lock.mjs";
import { syncAll, ingestEnvelopes } from "../connectors/google-calendar.mjs";

const NOW = Date.parse("2026-12-01T15:00:00Z");

test("the real daily load registry forwards Calendar's deadline to its credential-lock wait", async t => {
  const root = mkdtempSync(join(process.env.HOME, "calendar-load-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "manifest.json");
  writeFileSync(path, JSON.stringify({ client: { slug: "fixture" }, corpora: { calendar: { enabled: true } } }));
  let clock = NOW, decisions = 0, sleeps = 0, entered = 0, dispatches = 0, forwarded;
  const options = {
    lifecycleLockHeld: true, flags: { only: "calendar" }, log() {}, ingestDeadlineAt: NOW + 1234,
    probes: { calendar: () => ({ connected: true }) },
    commands: { ingestCalendar: (...args) => {
      dispatches++; forwarded = args[3];
      // The broken dispatch must fail before it can reach ambient credentials.
      if (!forwarded) throw new Error("Calendar execution options were not forwarded");
      return cmdIngestCalendar(...args);
    } },
    calendarSharedRecordNow: () => clock,
    calendarSharedRecordSleep: async ms => { sleeps++; clock += ms; assert.ok(clock <= NOW + 1234); },
    onCalendarSharedRecordWait() {},
    withSourceIngestLock: async (input, run) => {
      if (input.sharedRecord) { decisions++; throw new SourceIngestLockError("synthetic busy", { code: "source_ingest_already_running" }); }
      return run({ assertOwned() {} });
    },
    resolveAccount: () => { entered++; assert.fail("no credential work while waiting"); },
  };
  await assert.rejects(cmdLoad(path, options));
  assert.equal(dispatches, 1, "the real Calendar load-registry dispatch was reached");
  assert.equal(forwarded, options, "Calendar receives the daily deadline and lease dependencies intact");
  assert.equal(decisions, 2, "the real Calendar shared-record decision retried within the deadline");
  assert.equal(sleeps, 1);
  assert.equal(clock, NOW + 1234);
  assert.equal(entered, 0);
});

test("daily Calendar credential-lock wait ends at the daily deadline", async t => {
  const root = mkdtempSync(join(process.env.HOME, "calendar-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "manifest.json");
  writeFileSync(path, "{}");
  let clock = NOW, decisions = 0, sleeps = 0, entered = 0;
  await assert.rejects(cmdIngestCalendar({}, path, {}, {
    ingestDeadlineAt: NOW + 1234,
    calendarSharedRecordNow: () => clock,
    calendarSharedRecordSleep: async ms => { sleeps++; clock += ms; assert.ok(clock <= NOW + 1234); },
    onCalendarSharedRecordWait() {},
    withSourceIngestLock: async (input, run) => {
      if (input.sharedRecord) { decisions++; throw new SourceIngestLockError("synthetic busy", { code: "source_ingest_already_running" }); }
      return run({ assertOwned() {} });
    },
    resolveAccount: () => { entered++; assert.fail("no credential work while waiting"); },
  }));
  assert.equal(decisions, 2, "the actual shared-record decision was retried");
  assert.equal(sleeps, 1);
  assert.equal(entered, 0);
  assert.equal(clock, NOW + 1234);
});

test("Calendar provider reads have a signal and stop paging at the deadline", async () => {
  let clock = NOW, calls = 0;
  const result = await syncAll({ sleep: async () => {}, now: () => clock, deadlineAt: NOW + 1234,
    getAccessToken: async () => "synthetic", fetchImpl: async (_url, init) => {
      calls++;
      assert.ok(init.signal instanceof AbortSignal, "the real provider request is bounded");
      clock = NOW + 1234;
      return new Response(JSON.stringify({ items: [], nextPageToken: "unread" }));
    } });
  assert.equal(calls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.state.primary.sync_token, null, "unread pages cannot certify a cursor");
});

test("Calendar delivery stops before another event after the daily deadline", async () => {
  let clock = NOW, calls = 0;
  await assert.rejects(ingestEnvelopes({ baseUrl: "https://brain.invalid", adminKey: "synthetic",
    envelopes: [{ source_id: "first" }, { source_id: "second" }], now: () => clock,
    deadlineAt: NOW + 1234, fetchImpl: async () => {
      calls++; clock = NOW + 1234;
      return Response.json({ action: "created" });
    } }), /deadline/i);
  assert.equal(calls, 1, "the first event reached the real delivery boundary");
});
