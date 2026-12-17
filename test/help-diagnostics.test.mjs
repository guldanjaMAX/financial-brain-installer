import { CURRENT_VERSION } from './helpers/package-version.mjs';
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdDaily, cmdDoctor } from "../brain.mjs";
import { runSupportSend } from "../support-send.mjs";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const privateText = "synthetic private document content";
function fixture(t, config = {}) {
  const temp = mkdtempSync(join(tmpdir(), "help-detail-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const manifest = join(temp, "fixture.manifest.json");
  writeFileSync(manifest, JSON.stringify({ brain: { domain: "fixture.invalid", worker_name: "fixture" },
    infrastructure: { cloudflare: { account_id: "0".repeat(32), d1_database_id: "1".repeat(32), vectorize_index: "fixture" } }, ...config }));
  const calls = [];
  const check = (name, status = "ok", more = {}) => ({ name, status, detail: privateText, fix: privateText, ...more });
  const options = {
    helpCheckupOptions: { temp, now: () => NOW },
    doctorRunAll: async ({ onResult }) => { calls.push("checks"); const rows = [check("Node"), check("Network")]; rows.forEach(onResult); return rows; },
    withAvailableCloudflareToken: async run => run(),
    buildUpgradePauseCheck: async () => check("upgrade state"),
    buildAnthropicWorkerSecretCheck: async () => check("Anthropic Worker key"),
    buildChecksumDriftCheck: async () => check("migration checksums"),
    checkBankFeedRedirect: () => check("Bank feed"), checkPrioritySlice: () => check("priority slice"),
    readOwnerDaily: async () => null,
    readOwnerFreshness: async () => { calls.push("sources"); return [{ name: privateText, kind: "gmail", state: "ok", last_good_run_at: "2026-11-29T10:00:00.000Z" }]; },
    reportChecklist: () => {},
  };
  const deps = { temp, now: () => NOW, productVersion: CURRENT_VERSION, platform: "darwin", write: () => {},
    readJournal: () => '{"command":"doctor","error_code":"AUTH_EXPIRED"}\n',
    fetch: () => assert.fail("preparation contacted transport") };
  const prepare = more => runSupportSend({ prepare: true, reply_to: "owner@example.invalid", ...more }, deps);
  return { options, deps, manifest, calls, check, prepare };
}

test("Help with my Brain shows the local obsolete daily repair even when the Worker heartbeat is off", async t => {
  const f = fixture(t, { corpora: { gmail: { enabled: true } },
    operations: { daily_refresh: { enabled: true, timezone: "UTC" }, health_causes: { enabled: false } } });
  let state;
  const platform = process.platform === "win32" ? "win32" : "darwin";
  const daily = {
    home: f.deps.temp, platform, principal: platform === "win32" ? "sid:S-1-0-0" : "uid:501",
    schedulerOptions: { platform, home: f.deps.temp }, existingSchedulerOwners: [], localTimezone: "UTC",
    schedulerAdapter: { read: () => state, install: definition => { state = { exists: true, owned: true, enabled: true, definition }; } },
    lifecycleLockHeld: true, syncSourceExpectations: false, readSourceInventory: () => ({ sources: [] }),
    planLoad: () => [{ key: "gmail", status: "ready" }], quiet: true, now: () => new Date(NOW),
    ensureBrainDirectoryAccess() {}, runAcl: () => ({ status: 0 }), username: "fixture", environment: { SystemRoot: "C:\\Windows" },
  };
  await cmdDaily(["on", f.manifest], daily);
  const m = JSON.parse(readFileSync(f.manifest));
  m.client = { display_name: "Changed" };
  writeFileSync(f.manifest, JSON.stringify(m));
  await assert.rejects(cmdDaily(["run", f.manifest, "--definition-hash", state.definition.definition_hash], daily),
    { code: "daily_schedule_definition_obsolete" });
  const output = [];
  await cmdDoctor(f.manifest, { ...f.options, readOwnerDaily: undefined, dailyRefreshOptions: daily,
    reportChecklist: line => output.push(line) });
  assert.match(output.join("\n"), /Needs you: turn daily imports back on/);
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.review, /Needs you: turn daily imports back on/);
  assert.ok(!prepared.review.includes(f.manifest));
});

test("the owner checkup reports the saved synthetic outcome without sending a note", async t => {
  const f = fixture(t);
  const output = [];
  f.options.reportChecklist = line => output.push(line);
  f.options.readOwnerDaily = async () => ({ helpIntake: {
    version: f.deps.productVersion, at: new Date().toISOString(), status: "confirmed",
  } });
  await cmdDoctor(f.manifest, f.options);
  assert.ok(output.some(line => line.startsWith("Help note delivery check: the site accepted the synthetic note")));
});

for (const interrupted of [false, true]) test(`Gmail set-aside counts preserve reviewed checkup diagnostics: interrupted=${interrupted}`, async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.deepEqual(f.calls, ["checks", "sources"], "the real doctor projection was reached");
  const prepared = await f.prepare({ diagnosisFailed: interrupted, gmailSetAside: { provider_5xx: 2, malformed_mime: 1 } });
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.payload.summary, interrupted ? /^The check did not finish\./ : /^The checkup passed\./);
  assert.match(prepared.payload.summary, /Gmail has 3 set aside \(malformed_mime, provider_5xx\)\.$/);
  assert.match(prepared.payload.summary, interrupted ? /Source freshness: unknown/ : /Source 1 gmail: ok; last good run: 2026-11-29/);
  assert.equal(prepared.review.includes(privateText), false);
  const frozen = JSON.parse(readFileSync(prepared.path, "utf8")).payload_json;
  let posts = 0;
  f.deps.fetch = async (_url, request) => {
    posts++;
    assert.equal(request.body, frozen);
    return Response.json({ ok: true, reference_id: prepared.payload.reference_id });
  };
  f.deps.readCheckup = () => assert.fail("approval reread checkup");
  const approval = { approvedPreview: prepared.path, expectSha: prepared.sha256, gmailSetAside: { provider_4xx: 99 } };
  assert.equal((await runSupportSend(approval, f.deps)).status, "sent");
  assert.equal(posts, 1);
  assert.equal((await runSupportSend(approval, f.deps)).status, "changed");
  assert.equal(posts, 1);
});

test("an unrecognized Gmail class cannot leave a tampered diagnostic review", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.deepEqual(f.calls, ["checks", "sources"]);
  const prepared = await f.prepare({ gmailSetAside: { provider_5xx: 1 } });
  assert.equal(prepared.status, "prepared", "green control reached Gmail summary validation");
  const envelope = JSON.parse(readFileSync(prepared.path, "utf8"));
  const payload = JSON.parse(envelope.payload_json);
  payload.summary = payload.summary.replace("provider_5xx", "unrecognized_class");
  envelope.payload_json = JSON.stringify(payload);
  const bytes = JSON.stringify(envelope);
  writeFileSync(prepared.path, bytes);
  let posts = 0;
  f.deps.fetch = () => { posts++; assert.fail("tampered note reached transport"); };
  assert.equal((await runSupportSend({ approvedPreview: prepared.path,
    expectSha: createHash("sha256").update(bytes).digest("hex") }, f.deps)).status, "changed");
  assert.equal(posts, 0);
});

test("healthy doctor says passed and the actual reviewed note has all diagnostic fields", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.deepEqual(f.calls, ["checks", "sources"]);
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.payload.summary, /^The checkup passed\./);
  for (const row of ["Check Node: pass (CHECK_OK)", "Check Network: pass (CHECK_OK)",
    "Source 1 gmail: ok; last good run: 2026-11-29", "Bank connection: off",
    "Claude answers: off", "Update state: ready", "Last error code: AUTH_EXPIRED"]) {
    assert.ok(prepared.review.includes(row), row);
  }
  assert.equal(prepared.review.includes(privateText), false);
});

for (const interrupted of [false, true]) test(`645-second doctor remains usable by help prepare: interrupted=${interrupted}`, async t => {
  const f = fixture(t);
  let clock = NOW, refreshes = 0;
  f.options.helpCheckupOptions.now = f.deps.now = () => clock;
  const machineChecks = f.options.doctorRunAll;
  f.options.doctorRunAll = async input => {
    const checks = await machineChecks(input);
    clock += 645_000; // The founder's duration, without waiting or contacting a Brain.
    if (interrupted) throw Object.assign(new Error(privateText), { code: "ETIMEDOUT" });
    return checks;
  };
  f.options.readOwnerFreshness = async () => {
    f.calls.push("sources");
    return [{ name: privateText, kind: "gmail", state: "broken", reason_code: "AUTH_EXPIRED",
      last_good_run_at: "2026-11-29T10:00:00.000Z" }];
  };
  f.options.answerSelfcheckOptions = {
    resolveKey: () => "fixture-key",
    request: async () => { f.calls.push("answer-check"); throw new DOMException("Synthetic deadline", "TimeoutError"); },
  };
  f.deps.runCheckup = async () => {
    refreshes++;
    throw Object.assign(new Error("Synthetic deadline"), { code: "CHECKUP_TIMEOUT" });
  };
  if (interrupted) await assert.rejects(cmdDoctor(f.manifest, f.options), { code: "ETIMEDOUT" });
  else await cmdDoctor(f.manifest, f.options);
  assert.ok(f.calls.includes("checks"), "the real doctor ran and wrote its started/final receipts");
  if (!interrupted) assert.ok(f.calls.includes("sources") && f.calls.includes("answer-check"));
  clock += 1_000; // Owner immediately follows doctor with prepare, as the technician directs.
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  assert.equal(refreshes, 0, "prepare must reuse the just-written receipt instead of timing out a second doctor");
  assert.match(prepared.payload.summary, interrupted ? /^The check did not finish\./ : /^The checkup completed and found items needing attention/);
  assert.match(prepared.payload.diagnostics, /Check Node: pass \(CHECK_OK\)/);
  assert.match(prepared.payload.diagnostics, new RegExp(`Checkup completion: ${interrupted ? "interrupted" : "completed"}`));
  if (!interrupted) {
    assert.match(prepared.payload.diagnostics, /Source 1 gmail: broken \(AUTH_EXPIRED\)/);
    assert.match(prepared.payload.diagnostics, /Check Answer check: attention \(CHECK_WARN\)/);
  }
  assert.doesNotMatch(prepared.review, /CHECKUP_TIMEOUT|CHECKUP_EXPIRED|checkup result is unavailable/);
  assert.equal(prepared.review.includes(privateText), false);
});

test("final receipt expires ten minutes after saving and cannot hide a newer interrupted run", async t => {
  const f = fixture(t);
  let clock = NOW;
  f.options.helpCheckupOptions.now = f.deps.now = () => clock;
  const machineChecks = f.options.doctorRunAll;
  f.options.doctorRunAll = async input => { const checks = await machineChecks(input); clock += 645_000; return checks; };
  await cmdDoctor(f.manifest, f.options);
  assert.deepEqual(f.calls, ["checks", "sources"]);
  const finished = clock;
  clock = finished + 599_999;
  assert.match((await f.prepare()).payload.summary, /^The checkup passed\./, "final receipt reached its last valid millisecond");
  clock++;
  assert.match((await f.prepare()).review, /CHECKUP_EXPIRED/, "final receipt still expires at its TTL boundary");
  clock = finished + 1;
  f.options.doctorRunAll = async ({ onResult }) => { f.calls.push("new-check"); onResult(f.check("Node", "warn")); throw new Error("Synthetic interruption"); };
  await assert.rejects(cmdDoctor(f.manifest, f.options), /Synthetic interruption/);
  assert.ok(f.calls.includes("new-check"));
  const note = await f.prepare();
  assert.match(note.payload.summary, /^The check did not finish\./);
  assert.match(note.payload.diagnostics, /Check Node: attention \(CHECK_WARN\)/);
  assert.doesNotMatch(note.payload.summary, /The checkup passed/);
});

for (const finalTime of [NOW - 1, NOW + 1]) test(`final receipt rejects an invalid clock ${finalTime - NOW}`, async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.deepEqual(f.calls, ["checks", "sources"]);
  const root = join(f.deps.temp, `financial-brain-help${process.getuid ? "-" + process.getuid() : ""}`);
  const finalPath = join(root, readdirSync(root).find(name => name.endsWith(".json.done")));
  const record = JSON.parse(readFileSync(finalPath, "utf8"));
  record.checked_at = finalTime;
  writeFileSync(finalPath, JSON.stringify(record));
  const note = await f.prepare();
  assert.match(note.payload.summary, /^The checkup result is unavailable\./);
  assert.doesNotMatch(note.payload.summary, /The checkup passed/);
});

test("same-time checkups cannot choose an older green result by random filename order", async t => {
  const f = fixture(t);
  let runs = 0;
  f.options.helpCheckupOptions.random = () => Buffer.alloc(16, runs++ === 0 ? 255 : 0);
  await cmdDoctor(f.manifest, f.options);
  assert.match((await f.prepare()).payload.summary, /^The checkup passed\./);
  f.options.doctorRunAll = async ({ onResult }) => {
    f.calls.push("new-check");
    const rows = [f.check("Node", "warn")];
    rows.forEach(onResult);
    return rows;
  };
  await cmdDoctor(f.manifest, f.options);
  assert.equal(runs, 2, "both real checkups wrote distinct receipts at the injected timestamp");
  assert.ok(f.calls.includes("new-check"), "the later warning decision was reached");
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.payload.summary, /^The checkup result is unavailable\./);
  assert.doesNotMatch(prepared.payload.summary, /The checkup passed/);
});

test("a failed daily-update observation cannot disappear behind passed machine checks", async t => {
  const f = fixture(t);
  f.options.readOwnerDaily = async () => { f.calls.push("daily"); throw new Error(privateText); };
  await cmdDoctor(f.manifest, f.options);
  assert.ok(f.calls.includes("daily"), "the real daily check was reached");
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.payload.summary, /^The checkup completed and found items needing attention/);
  assert.match(prepared.payload.summary, /Check Daily update: attention \(CHECK_WARN\)/);
  assert.equal(prepared.review.includes(privateText), false);
});

for (const enabled of [true, false]) test("the daily schedule's observed outcome is retained: " + enabled, async t => {
  const f = fixture(t);
  f.options.readOwnerDaily = async () => { f.calls.push("daily"); return {
    present: true, enabled, runnable: enabled, sourceNames: enabled ? ["gmail"] : [], requiredSources: ["gmail"],
  }; };
  await cmdDoctor(f.manifest, f.options);
  assert.ok(f.calls.includes("daily"));
  const prepared = await f.prepare();
  assert.match(prepared.payload.summary, new RegExp("^The checkup " + (enabled ? "passed" : "completed and found items needing attention")));
  assert.ok(prepared.payload.summary.includes("Check Daily update: " + (enabled ? "pass (CHECK_OK)" : "attention (CHECK_WARN)")));
});

test("an owner checklist warning cannot be lost when a source's base state is ok", async t => {
  const f = fixture(t);
  f.options.readOwnerFreshness = async () => { f.calls.push("source-warning"); return [{ kind: "gmail", state: "ok", gmail_unreadable_count: 2 }]; };
  await cmdDoctor(f.manifest, f.options);
  assert.ok(f.calls.includes("source-warning"));
  const prepared = await f.prepare();
  assert.match(prepared.payload.summary, /^The checkup completed and found items needing attention/);
  assert.match(prepared.payload.summary, /Check Owner checklist: attention \(CHECK_WARN\)/);
});

for (const passed of [true, false]) test("the already-run answer check retains its safe outcome: " + passed, async t => {
  const f = fixture(t);
  f.options.answerSelfcheckOptions = {
    resolveKey: () => "fixture-key",
    request: async () => { f.calls.push("answer-check"); return Response.json({
      money: Array.from({ length: 10 }, (_, index) => ({ question: index + 1, pass: true, difference: "none", confidence: "High", coverage: "verified" })),
      document: passed, private_detail: privateText,
    }); },
  };
  await cmdDoctor(f.manifest, f.options);
  assert.ok(f.calls.includes("answer-check"), "the real answer observation was reached");
  const prepared = await f.prepare();
  assert.match(prepared.payload.summary, new RegExp("^The checkup " + (passed ? "passed" : "completed and found items needing attention")));
  assert.ok(prepared.payload.summary.includes("Check Answer check: " + (passed ? "pass (CHECK_OK)" : "attention (CHECK_WARN)")));
  assert.equal(prepared.review.includes(privateText), false);
});

test("two sources of one kind retain separate states and last good dates", async t => {
  const f = fixture(t);
  f.options.readOwnerFreshness = async () => { f.calls.push("sources"); return [
    { kind: "gmail", state: "ok", last_good_run_at: "2026-11-29T10:00:00.000Z" },
    { kind: "gmail", state: "broken", last_good_run_at: "2026-11-26T10:00:00.000Z" }]; };
  await cmdDoctor(f.manifest, f.options);
  assert.equal(f.calls.includes("sources"), true);
  const { payload } = await f.prepare();
  assert.match(payload.summary, /Source 1 gmail: ok; last good run: 2026-11-29/);
  assert.match(payload.summary, /Source 2 gmail: broken; last good run: 2026-11-26/);
});

for (const bad of ["2026-02-30", "2027-01-01T00:00:00.000Z", privateText, "2026-11-29T00:00:00Z private"]) {
  test("invalid or future source evidence stays unknown: " + bad.length, async t => {
    const f = fixture(t);
    f.options.readOwnerFreshness = async () => { f.calls.push("sources"); return [{ kind: "drive", state: "ok", last_good_run_at: bad, last_ingest_at: "2026-11-30T11:00:00Z" }]; };
    await cmdDoctor(f.manifest, f.options);
    assert.equal(f.calls.includes("sources"), true);
    assert.match((await f.prepare()).payload.summary, /Source 1 drive: ok; last good run: unknown/);
  });
}

test("configured bank redirect never certifies a bank connection without evidence", async t => {
  const f = fixture(t, { corpora: { bank_feed: { enabled: true } } });
  await cmdDoctor(f.manifest, f.options);
  assert.deepEqual(f.calls, ["checks", "sources"]);
  assert.match((await f.prepare()).payload.summary, /Bank connection: unknown/);
});

test("doctor reuses the existing source response's bounded bank observation", async t => {
  for (const state of ["connected", "sign-in-required", "reconnect-required", "waiting", "attention", "not-connected", privateText]) {
    const f = fixture(t, { corpora: { bank_feed: { enabled: true } } });
    delete f.options.readOwnerFreshness;
    f.options.readOwnerCheckupEvidence = async () => { f.calls.push("evidence"); return { sources: [], bankConnection: state }; };
    await cmdDoctor(f.manifest, f.options);
    assert.deepEqual(f.calls, ["checks", "evidence"], "single existing read reached");
    const prepared = await f.prepare();
    assert.equal(prepared.status, "prepared");
    assert.ok(prepared.review.includes("Bank connection: " + (state === privateText ? "unknown" : state)));
    assert.equal(prepared.review.includes(privateText), false);
  }
});

test("Claude answer readiness follows configuration and the deployed check", async t => {
  for (const status of ["ok", "fail"]) {
    const f = fixture(t, { retrieval: { answer_model: "claude-opus-5-5", gate_model: "claude-sonnet-5-5" } });
    f.options.buildAnthropicWorkerSecretCheck = async () => { f.calls.push("claude"); return f.check("Anthropic Worker key", status); };
    if (status === "fail") await assert.rejects(cmdDoctor(f.manifest, f.options), /checkup found a problem/);
    else await cmdDoctor(f.manifest, f.options);
    assert.equal(f.calls.includes("claude"), true);
    assert.match((await f.prepare()).payload.summary, new RegExp("Claude answers: " + (status === "ok" ? "on" : "configured-unverified")));
  }
});

test("an interrupted check retains partial results and a bounded failure code", async t => {
  const f = fixture(t);
  f.options.doctorRunAll = async ({ onResult }) => { f.calls.push("interrupted"); onResult(f.check("Node")); throw Object.assign(new Error(privateText), { code: "COMMAND_FAILED" }); };
  await assert.rejects(cmdDoctor(f.manifest, f.options), /synthetic private/);
  assert.deepEqual(f.calls, ["interrupted"]);
  const prepared = await f.prepare();
  assert.match(prepared.payload.summary, /^The check did not finish\./);
  assert.match(prepared.payload.summary, /Check Node: pass \(CHECK_OK\)/);
  assert.match(prepared.payload.summary, /Last error code: COMMAND_FAILED/);
  assert.equal(prepared.review.includes(privateText), false);
});

test("no receipt still produces explicit unknown fields and the safe last error", async t => {
  const f = fixture(t);
  let reads = 0;
  f.deps.readJournal = () => { reads++; return '{"command":"doctor","error_code":"AUTH_EXPIRED"}\n'; };
  const prepared = await f.prepare();
  assert.equal(reads, 1);
  assert.equal(prepared.status, "prepared");
  for (const row of ["Source freshness: unknown", "Bank connection: unknown", "Claude answers: unknown", "Update state: unknown", "Last error code: AUTH_EXPIRED"]) assert.ok(prepared.review.includes(row), row);
  assert.doesNotMatch(prepared.review, /The check did not finish/);
});

test("untrusted reason and error codes cannot escape into the help note", async t => {
  const f = fixture(t);
  f.options.doctorRunAll = async () => { f.calls.push("checks"); return [f.check("Node", "warn", { issue_code: privateText, reasonCode: privateText })]; };
  f.deps.readJournal = () => JSON.stringify({ command: "doctor", error_code: privateText });
  await cmdDoctor(f.manifest, f.options);
  assert.equal(f.calls.includes("checks"), true);
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.payload.summary, /Check Node: attention \(CHECK_WARN\)/);
  assert.match(prepared.payload.summary, /Last error code: unknown/);
  assert.equal(prepared.review.includes(privateText), false);
});

test("a wide inventory stays reviewable and explicitly marks omitted source rows", async t => {
  const f = fixture(t);
  f.options.readOwnerFreshness = async () => { f.calls.push("sources"); return Array.from({ length: 200 }, () => ({ kind: "gmail", state: "ok" })); };
  await cmdDoctor(f.manifest, f.options);
  assert.equal(f.calls.includes("sources"), true);
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.payload.summary, /Source freshness: truncated/);
  assert.match(prepared.payload.summary, /Bank connection: off/);
  assert.match(prepared.payload.summary, /Last error code: AUTH_EXPIRED/);
  assert.ok(prepared.payload.summary.length <= 4000);
});

test("approval sends the richer exact bytes once without rereading a changed journal", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  const prepared = await f.prepare();
  assert.equal(prepared.status, "prepared");
  let sent = 0;
  f.deps.readJournal = () => assert.fail("approval reread the journal");
  f.deps.readCheckup = () => assert.fail("approval reread the checkup");
  f.deps.fetch = async (_, request) => { sent++; assert.equal(request.body, JSON.stringify(prepared.payload)); return Response.json({ ok: true, reference_id: prepared.payload.reference_id }); };
  const approval = { approvedPreview: prepared.path, expectSha: prepared.sha256 };
  assert.equal((await runSupportSend(approval, f.deps)).status, "sent");
  assert.equal((await runSupportSend(approval, f.deps)).status, "changed");
  assert.equal(sent, 1);
});
