// A missed daily is visible: /health for us, one calm sentence for the owner.
import { CURRENT_VERSION } from "./helpers/package-version.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { brain } from "./fixtures/daily-health.mjs";
import { DAILY_MISSED, DAILY_MISSED_REPAIR, dailyHealthCauses, dailyMissedSentence } from "../worker/src/lib/health-causes.js";
import { ownerSystemStatus } from "../worker/src/lib/system-status.js";
import { phoneGuide } from "../worker/src/lib/phone-guide.js";
import { HELP_DAILY_MISSED_LINES } from "../help-intake-contract.mjs";
import * as workerContract from "../worker/src/lib/help-intake-contract.js";
import { buildHelpEvidence, collectLocalHelpEvidence, localDailyMissed, validHelpEvidence } from "../help-evidence.mjs";
import { dailySlotTimes, reportDailyHealth } from "../operations/health-causes.mjs";
import worker from "../worker/src/index.js";

const HOUR = 3_600_000;
test.beforeEach(t => t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T18:00:00Z") }));
const receipt = (result, due_at) => ({ result, local_version: CURRENT_VERSION, ...(due_at === undefined ? {} : { due_at }) });
const iso = ms => new Date(ms).toISOString();

test("yesterday's partial run and no run this morning is a missed daily three hours later", async () => {
  const b = brain(), due = Date.now() + HOUR;
  assert.equal((await b.report(receipt("partial", iso(due)))).status, 200);
  assert.equal((await dailyHealthCauses(b.env, true, due + 2 * HOUR)).daily_missed, false);
  const late = await dailyHealthCauses(b.env, true, due + 3 * HOUR + 60_000);
  assert.equal(late.daily_missed, true);
  assert.equal(late.daily_last_result, "partial");
  assert.equal(dailyMissedSentence(late), DAILY_MISSED);
  await b.report(receipt("complete", iso(due + 24 * HOUR)));
  assert.equal((await dailyHealthCauses(b.env, true, due + 4 * HOUR)).daily_missed, false, "a later start clears it");
});

test("nothing is claimed without evidence, and nothing after the owner turned the daily off", async () => {
  const b = brain(), now = Date.now();
  assert.equal((await dailyHealthCauses(b.env, true, now)).daily_missed, null);
  assert.equal((await dailyHealthCauses(b.env, false, now)).daily_missed, null);
  assert.equal(dailyMissedSentence({ daily_missed: null }), null);
  await b.report(receipt("complete", null));
  assert.equal((await dailyHealthCauses(b.env, true, now + 90 * HOUR)).daily_missed, false);
  await b.report(receipt("complete", iso(now)));
  assert.equal((await dailyHealthCauses(b.env, true, now + 90 * HOUR)).daily_missed, true);
  b.sqlite.exec("UPDATE sources SET expected_refresh_seconds=NULL WHERE kind<>'bank_activity'");
  assert.equal((await dailyHealthCauses(b.env, true, now + 90 * HOUR)).daily_missed, false);
});

test("reports of tools before this version still count, by age", async () => {
  const b = brain(), now = Date.now();
  assert.equal((await b.report(receipt("partial"))).status, 200);
  assert.equal((await dailyHealthCauses(b.env, true, now + 26 * HOUR)).daily_missed, false);
  assert.equal((await dailyHealthCauses(b.env, true, now + 28 * HOUR)).daily_missed, true);
});

test("the report stays closed: no other field, no odd date", async () => {
  const b = brain();
  for (const body of [{ ...receipt("complete"), extra: 1 }, { ...receipt("complete", iso(Date.now())), name: "x" }, receipt("complete", "tomorrow"),
    receipt("complete", "2020-01-01T00:00:00.000Z"), receipt("complete", 5), receipt("complete", iso(Date.now() + 60 * HOUR)), receipt("great"), [], null]) {
    assert.equal((await b.report(body)).status, 400, JSON.stringify(body));
  }
  assert.equal(b.sqlite.prepare("SELECT COUNT(*) AS n FROM source_events").get().n, 0);
});

test("public /health says yes or no and never when", async () => {
  const b = brain(), due = Date.now() - 4 * HOUR;
  await b.report(receipt("partial", iso(due)));
  const text = await (await worker.fetch(new Request("https://brain.test/health"), b.env, { waitUntil() {} })).text();
  const body = JSON.parse(text);
  assert.equal(body.daily_missed, true);
  assert.equal(body.status, "ok");
  assert.ok(!text.includes("due_at") && !text.includes(iso(due)));
});

const deps = { health: () => ({ status: "ok", accepting_documents: true }), diagnose: async () => null, vectorReadiness: async () => null,
  freshness: async () => ({ sources: [{ name: "calendar", kind: "calendar", state: "ok", documents: 3, zone: null }] }) };
test("the owner's page starts with one calm sentence, only when a daily was missed", async () => {
  const b = brain(), now = Date.now();
  await b.report(receipt("partial", iso(now)));
  const before = await ownerSystemStatus(b.env, deps, { now: now + HOUR });
  const after = await ownerSystemStatus(b.env, deps, { now: now + 4 * HOUR });
  assert.equal(after.source_status_summary, `${DAILY_MISSED} ${before.source_status_summary}`);
  await b.report(receipt("definition_obsolete", iso(now)));
  assert.ok((await ownerSystemStatus(b.env, deps, { now: now + 4 * HOUR })).source_status_summary.startsWith(DAILY_MISSED_REPAIR));
  const paused = await ownerSystemStatus({ ...b.env, VECTOR_DRAIN_MODE: "paused-for-upgrade" }, deps, { now: now + 4 * HOUR });
  assert.equal(paused.source_status_summary, before.source_status_summary);
});

test("the phone answer says it too", async () => {
  const b = brain(), now = Date.now();
  await b.report(receipt("partial", iso(now)));
  const ask = at => phoneGuide(b.env, { about: "status" }, { origin: "https://brain.test", now: at, fetchImpl: async () => new Response("", { status: 503 }) });
  assert.ok(!(await ask(now + HOUR)).includes(DAILY_MISSED));
  assert.ok((await ask(now + 4 * HOUR)).includes(DAILY_MISSED));
});

const manifest = { brain: { domain: "brain.test" }, operations: { daily_refresh: { enabled: true, cron: "1 8 * * *" } } };
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute);
async function sent(outcome, options = {}) {
  let payload = null;
  await reportDailyHealth("/synthetic", options.manifest ?? manifest, outcome, { expectedDefinitionHash: "sha256:x", now: () => at(23, 10, 5), reportHealth: p => { payload = p; }, ...options });
  return payload;
}
test("each kind of start reports the right open slot", async () => {
  const today = at(23, 8, 1).toISOString(), tomorrow = at(24, 8, 1).toISOString();
  assert.equal((await sent({ status: "complete" })).due_at, tomorrow);
  assert.equal((await sent({ status: "partial" })).due_at, tomorrow);
  assert.equal((await sent({ status: "deferred", reason_code: "daily_no_source_check" })).due_at, tomorrow);
  const covered = await sent({ status: "deferred", reason_code: "daily_slot_already_checked" });
  assert.deepEqual([covered.result, covered.due_at], ["complete", tomorrow]);
  for (const outcome of [{ status: "failed" }, { status: "deferred", reason_code: "brain_lifecycle_busy" }, new Error("x"), { code: "daily_schedule_definition_obsolete" }]) {
    assert.equal((await sent(outcome)).due_at, today);
  }
  assert.equal(await sent({ status: "deferred", reason_code: "daily_slot_retry_cooldown" }), null);
  assert.equal(await sent({ status: "deferred", duplicate: true, reason_code: "brain_lifecycle_busy" }), null);
  assert.equal((await sent({ status: "failed" }, { expectedDefinitionHash: undefined })).due_at, tomorrow, "a run by hand opens no slot");
  assert.equal((await sent({ status: "complete" }, { manifest: { brain: manifest.brain, operations: { daily_refresh: { enabled: false } } } })).due_at, null);
  assert.equal((await sent({ status: "complete" }, { now: () => at(23, 7, 0) })).due_at, today);
  assert.equal(dailySlotTimes({ operations: { daily_refresh: { enabled: true, cron: "bad" } } }), null);
});

test("a Brain that is not updated yet still gets the two fields it knows", async () => {
  const bodies = [];
  await reportDailyHealth("/synthetic", manifest, { status: "partial" }, { expectedDefinitionHash: "sha256:x", healthResolveKey: () => "synthetic",
    healthRequest: async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response("{}", { status: bodies.length === 1 ? 400 : 200 }); } });
  assert.deepEqual(bodies.map(b => Object.keys(b).length), [3, 2]);
});

test("the help note carries one fixed sentence that old and new sites accept", () => {
  assert.deepEqual(HELP_DAILY_MISSED_LINES, workerContract.HELP_DAILY_MISSED_LINES);
  for (const line of Object.values(HELP_DAILY_MISSED_LINES)) {
    assert.match(line, /^Source 1 [a-z_]+: /u);
    assert.doesNotMatch(line, /\d{5}|[A-Za-z]{24}/u);
  }
  const now = at(23, 11, 30).getTime();
  const daily = over => ({ enabled: true, last_result: "partial", last_run_at: at(22, 8, 1).toISOString(), ...over });
  assert.equal(localDailyMissed(manifest, daily(), now), "missed");
  assert.equal(localDailyMissed(manifest, daily({ last_result: "failed", reason_code: "definition_obsolete" }), now), "repair");
  assert.equal(localDailyMissed(manifest, daily({ last_run_at: at(23, 8, 1).toISOString() }), now), undefined);
  assert.equal(localDailyMissed(manifest, daily({ last_run_at: at(23, 10, 1).toISOString(), last_result: "deferred", reason_code: "daily_slot_already_checked" }), now), undefined);
  assert.equal(localDailyMissed(manifest, daily({ last_run_at: at(23, 8, 1).toISOString(), last_result: "failed" }), now), "missed");
  assert.equal(localDailyMissed(manifest, daily(), at(23, 9, 0).getTime()), undefined);
  assert.equal(localDailyMissed(manifest, daily({ enabled: false }), now), undefined);
  assert.equal(localDailyMissed(manifest, daily({ last_run_at: null, last_result: "never" }), now), undefined);
  const note = missed => buildHelpEvidence(collectLocalHelpEvidence({ manifest, checkup: { productVersion: CURRENT_VERSION }, daily: missed ? daily() : daily({ last_run_at: at(23, 8, 1).toISOString() }), now, readJson: () => null }), now);
  const text = note(true), diagnostics = collectLocalHelpEvidence({ manifest, checkup: { productVersion: CURRENT_VERSION }, daily: daily(), now, readJson: () => null });
  assert.ok(JSON.stringify(diagnostics).includes("missed"));
  assert.ok(text.split("\n").includes(HELP_DAILY_MISSED_LINES.missed), text);
  assert.equal(validHelpEvidence(text), true);
  assert.equal(workerContract.validHelpEvidence(text), true);
  assert.ok(!note(false).includes("daily_missed"));
  assert.equal(validHelpEvidence(text.replace("did not finish on time", "failed at Example Bank")), false);
});
