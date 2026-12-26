import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Acceptance } from "../acceptance.mjs";
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter } from "../operations/daily-refresh-scheduler.mjs";
import { createNativeWindowsBridgeAdapter, createWindowsUpdateBridgeGuard } from "../operations/windows-update-bridge.mjs";
import { ownerAcceptanceRows, ownerDailyRow, ownerDoctorRow, ownerSourceRows, ownerUpdateRows, acceptanceDiagnostics } from "../operations/owner-checklist.mjs";

const STATUS_NOW = Date.parse("2026-12-05T15:00:00.000Z");
const recentRead = { days_since_ingest: 0, coverage: { last_progress_at: "2026-12-05T14:00:00.000Z" } };
beforeEach(t => t.mock.timers.enable({ apis: ["Date"], now: STATUS_NOW }));

const productVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function* windowsTaskCases() {
  let seed = 0x435a92;
  for (const [label, stderr, inventory, status = 1, stdout = "", probeStatus] of [
    ["denied with visible task", "ERROR: Access is denied.", "target"],
    ["denied with omitted task", "ERROR: Access is denied.", "other", 1, "", 1],
    ["unrecognized failure", "ERROR: fixture failure.", "other", 1, "", 1],
    ["ambiguous status", "ERROR: The system cannot find the file specified.", "other", 5],
    ["conflicting inventory", "ERROR: The system cannot find the file specified.", "target"],
    ["failed inventory", "ERROR: The system cannot find the file specified.", "failed"],
    ["malformed inventory", "ERROR: The system cannot find the file specified.", "malformed"],
    ["inventory warning", "ERROR: The system cannot find the file specified.", "warning"],
    ["conflicting query output", "ERROR: The system cannot find the file specified.", "other", 1, "<Task/>"],
  ]) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    yield { label, stderr, inventory, seed, status, stdout, probeStatus };
  }
}

function windowsTaskReader({ stderr, inventory, seed, status, stdout, probeStatus }, control) {
  const reads = [];
  let target;
  const spawn = (command, args) => {
    if (command.endsWith("powershell.exe")) {
      reads.push("COM");
      return { status: probeStatus };
    }
    reads.push(args[0] === "/Query" && args.at(-1));
    if (args.at(-1) === "/XML") {
      target = args[2].toLowerCase().replace(/[a-z]/gu, (letter, index) =>
        (seed >>> (index % 32)) & 1 ? letter.toUpperCase() : letter);
      assert.notEqual(target, args[2]);
      return { status: control ? 1 : status, stdout: control ? "" : stdout, stderr: Buffer.from(control
        ? "ERROR: The system cannot find the path specified.\r\r\n" : stderr) };
    }
    if (!control && inventory === "failed") return { status: 1 };
    if (!control && inventory === "malformed") return { status: 0, stdout: "invalid CSV" };
    return {
      status: 0, stderr: !control && inventory === "warning" ? "fixture warning" : "",
      stdout: `"${!control && inventory === "target" ? target : "\\Other\\Task"}","N/A","Ready"\r\n`,
    };
  };
  const expectedReads = ["/XML", "/NH", ...(!control && probeStatus !== undefined ? ["COM"] : [])];
  return { reads, expectedReads, environment: { SystemRoot: "C:\\Windows" }, spawn };
}

for (const scenario of windowsTaskCases()) {
  const { label } = scenario;
  test(`doctor refuses ambiguous Windows task absence (${label})`, async t => {
    const { cmdDoctor } = await import("../brain.mjs");
    const { manifest, home } = ownerFixture(t);
    const config = JSON.parse(readFileSync(manifest, "utf8"));
    config.corpora = { gmail: { enabled: true } };
    writeFileSync(manifest, JSON.stringify(config));
    for (const control of [true, false]) {
      const rows = [];
      const { reads, expectedReads, ...scheduler } = windowsTaskReader(scenario, control);
      await cmdDoctor(manifest, {
        doctorRunAll: async () => [],
        withAvailableCloudflareToken: async run => run(),
        buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok" }),
        buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok" }),
        buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
        dailyRefreshOptions: {
          platform: "win32", principal: "sid:S-1-5-21-1000", localTimezone: "UTC",
          planLoad: async () => [{ key: "gmail", status: "ready" }],
          bridgeOptions: { adapter: { inventory: () => ({ entries: [], ignored: 0 }) } },
          schedulerAdapter: createNativeDailyRefreshAdapter({
            platform: "win32", home, ...scheduler,
          }),
        },
        readOwnerFreshness: async () => [],
        reportChecklist: row => rows.push(row),
      });
      assert.deepEqual(reads, expectedReads);
      assert.deepEqual(rows.filter(row => /^(?:Daily |Automatic refresh )/u.test(row)), [control
        ? "Automatic refresh is not running on this computer. Your saved records are still available. Say \"Help with my Brain\" in Claude."
        : "Daily update could not be checked. Say \"Help with my Brain\" in Claude."]);
    }
  });

  test(`bridge read refuses ambiguous Windows task absence (${label})`, t => {
    const { home } = ownerFixture(t);
    for (const control of [true, false]) {
      const { reads, expectedReads, ...scheduler } = windowsTaskReader(scenario, control);
      const adapter = createNativeWindowsBridgeAdapter({ home, ...scheduler });
      const name = String.raw`\Financial Brain\daily-refresh-0123456789abcdef`;
      const receipt = attemptBridgeRead(adapter, name);
      assert.deepEqual(reads, expectedReads);
      if (control) assert.deepEqual(receipt, { value: null });
      else assert.equal(receipt.error?.supportCode, "SAFETY_REVIEW_REQUIRED");
    }
  });
}

function attemptBridgeRead(adapter, name) {
  try { return { value: adapter.read(name) }; }
  catch (error) { return { error }; }
}

const bridgeSid = "S-1-5-21-1000";
const bridgeDomain = "fixture.invalid";
const bridgeManifest = "C:/fixture/brain.manifest.json";
const bridgeDigest = (...fields) => createHash("sha256").update(fields.map(field =>
  `${Buffer.byteLength(field)}:${field},`).join("")).digest("hex");
const bridgeName = "\\Financial Brain\\daily-refresh-" + bridgeDigest("daily-refresh-v1", bridgeDomain, bridgeSid).slice(0, 16);
const bridgeAction = Buffer.from(`brain load ${bridgeManifest} --only fixture`, "utf16le").toString("base64");
const bridgeXml = `<Task><Principals><Principal><UserId>${bridgeSid}</UserId></Principal></Principals><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>powershell.exe</Command><Arguments>-EncodedCommand ${bridgeAction}</Arguments></Exec></Actions></Task>`;
const bridgeDenied = { status: 1, stdout: "", stderr: "ERROR: Access is denied." };
const bridgeMissing = { status: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." };
const taskRow = name => `"${name}","N/A","Ready"\r\n`;

function bridgeFixture({ names = [bridgeName], afterQueryNames = names, inventory = {}, query = {} } = {}) {
  const reads = [];
  const adapter = createNativeWindowsBridgeAdapter({
    environment: { SystemRoot: "C:\\Windows" },
    home: tmpdir(),
    spawn(_command, args) {
      if (args[0] === "/user") return { status: 0, stdout: `"fixture","${bridgeSid}"` };
      if (args.at(-1) === "/XML") {
        reads.push(args[2]);
        return { status: 0, stdout: Buffer.from(bridgeXml), ...query };
      }
      assert.deepEqual(args, ["/Query", "/FO", "CSV", "/NH"]);
      const listed = reads.length ? afterQueryNames : names;
      reads.push("inventory");
      return { status: 0, stdout: listed.map(taskRow).join(""), ...inventory };
    },
  });
  return { adapter, reads, guard: createWindowsUpdateBridgeGuard({
    adapter, domain: bridgeDomain, manifestPath: bridgeManifest,
  }) };
}

let bridgeSeed = 0xd04352b1;
for (const [label, transform] of [
  ["folder", (folder, task) => [folder.toUpperCase(), task]],
  ["prefix", (folder, task) => [folder, task.replace("daily-refresh", "DAILY-REFRESH")]],
  ["hex", (folder, task) => [folder, task.replace(/[a-f0-9]{16}$/u, hex => hex.toUpperCase())]],
  ["mixed", (folder, task) => [folder, task].map(part => part.replace(/[a-z]/giu, letter => {
    bridgeSeed = (Math.imul(bridgeSeed, 1664525) + 1013904223) >>> 0;
    return bridgeSeed >>> 31 ? letter.toUpperCase() : letter.toLowerCase();
  }))],
]) {
  const [, folder, task] = bridgeName.split("\\");
  const variant = "\\" + transform(folder, task).join("\\");
  test(`bridge discovery reads the definition with ${label} casing`, () => {
    assert.notEqual(variant, bridgeName);
    const good = bridgeFixture({ names: [variant, bridgeName] });
    const found = good.guard.inventory();
    assert.deepEqual(good.reads, ["inventory", variant]);
    assert.equal(found.entries.length, 1);
    const [receipt] = good.guard.capture(found);
    assert.equal(receipt.task_name, bridgeName);
    assert.deepEqual(good.guard.capture(found, [receipt]), [receipt]);
    const alternateReceipt = { ...receipt, task_name: variant };
    assert.equal(good.guard.capture(found, [alternateReceipt]).length, 1);
    const legacyReceipt = { ...alternateReceipt, definition_hash: "sha256:" + bridgeDigest(
      "bridge-definition-v1", receipt.binding_hash, bridgeName, bridgeSid,
      found.entries[0].legacy_definition,
    ) };
    assert.equal(good.guard.observe([legacyReceipt]).length, 1);
    assert.throws(() => good.guard.capture(found, [receipt, alternateReceipt]),
      { supportCode: "SAFETY_REVIEW_REQUIRED" });
    const changed = bridgeFixture({ names: [variant], query: {
      stdout: bridgeXml.replace("<Settings>", "<Settings><Hidden>true</Hidden>"),
    } });
    assert.throws(() => changed.guard.observe([alternateReceipt]), { supportCode: "SAFETY_REVIEW_REQUIRED" });
    assert.deepEqual(changed.reads, [variant]);

    const denied = bridgeFixture({ names: [variant], query: bridgeDenied });
    assert.throws(() => denied.guard.inventory(), { supportCode: "SAFETY_REVIEW_REQUIRED" });
    assert.deepEqual(denied.reads, ["inventory", variant, "inventory"]);
    const vanished = bridgeFixture({
      names: [variant], afterQueryNames: ["\\Other\\Task"], query: bridgeMissing,
    });
    assert.throws(() => vanished.guard.inventory(), { supportCode: "SAFETY_REVIEW_REQUIRED" });
    assert.deepEqual(vanished.reads, ["inventory", variant, "inventory"]);
  });
}

for (const [label, inventory] of [
  ["warning", { stderr: "fixture warning" }],
  ["buffer warning", { stderr: Buffer.from("fixture warning") }],
  ["failed command", { status: 1 }],
  ["missing status", { status: undefined }],
  ["empty CSV", { stdout: "" }],
  ["malformed CSV suffix", { stdout: taskRow("\\Other\\Task") + "truncated" }],
]) {
  test(`bridge discovery and targeted absence require a clean inventory (${label})`, () => {
    for (const direct of [false, true]) {
      for (const problem of [{ stderr: " \r\n" }, inventory]) {
        const { guard, adapter, reads } = bridgeFixture({
          names: ["\\Other\\Task"], inventory: problem, query: bridgeMissing,
        });
        const inspect = () => direct ? adapter.read(bridgeName) : guard.inventory();
        if (problem === inventory) assert.throws(inspect, { supportCode: "SAFETY_REVIEW_REQUIRED" });
        else assert.deepEqual(inspect(), direct ? null : { entries: [], ignored: 0 });
        assert.deepEqual(reads, direct ? [bridgeName, "inventory"] : ["inventory"]);
      }
    }
  });
}

for (const [check, option] of [
  ["upgrade-state", "buildUpgradePauseCheck"],
  ["anthropic-worker-key", "buildAnthropicWorkerSecretCheck"],
  ["migration-checksums", "buildChecksumDriftCheck"],
  ["bank-feed-redirect", "checkBankFeedRedirect"],
  ["priority-slice", "checkPrioritySlice"],
]) {
  for (const profile of [false, true]) {
    test(`doctor names malformed ${check} results with ${profile ? "a saved profile" : "legacy credentials"}`, async t => {
      const { cmdDoctor } = await import("../brain.mjs");
      const { failedDoctorCheck } = await import("../doctor.mjs");
      const { manifest } = ownerFixture(t);
      if (profile) {
        const saved = JSON.parse(readFileSync(manifest, "utf8"));
        saved.infrastructure.cloudflare.auth_profile = { kind: "fixture" };
        writeFileSync(manifest, JSON.stringify(saved));
      }
      for (const result of [null, { name: "fixture", status: "unexpected" }, { name: 0, status: "ok" },
        { name: "fixture", status: "warn", fix: {} }, { name: "fixture", status: "ok", detail: {} },
        { name: "fixture", status: "ok", detail: "fixture ready" }]) {
        let observed = 0;
        let profileReads = 0;
        const run = cmdDoctor(manifest, {
          diagnostic: true,
          doctorRunAll: async () => [],
          withAvailableCloudflareToken: async callback => callback(),
          withCloudflareControl: async callback => { profileReads++; return callback(); },
          buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok" }),
          buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok" }),
          buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
          [option]: () => { observed++; return result; },
        });
        if (result?.detail === "fixture ready") await run;
        else {
          const [receipt] = await Promise.allSettled([run]);
          assert.equal(observed, 1);
          assert.equal(profileReads, Number(profile));
          assert.equal(receipt.status, "rejected");
          assert.equal(failedDoctorCheck(receipt.reason), check);
        }
        assert.equal(observed, 1);
        assert.equal(profileReads, Number(profile));
      }
    });
  }
}

function ownerFixture(t) {
  const home = mkdtempSync(join(tmpdir(), "owner-checklist-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifest = join(home, "brain.manifest.json");
  writeFileSync(manifest, JSON.stringify({
    client: { slug: "fixture" },
    brain: { version: "0.4.32", domain: "brain.example.invalid", worker_name: "fixture-brain" },
    infrastructure: { cloudflare: { account_id: "a".repeat(32),
      storage: "d1", d1_database_id: "11111111-2222-4333-8444-555555555555", vectorize_index: "fixture" } },
  }));
  return { manifest, home };
}

test("clean update checklist shows only proven checks, with quality detail retained for support", () => {
  const results = [
    { name: "health responds", status: "pass", detail: "version 0.4.33" },
    { name: "every source expected to refresh is current", status: "warn", detail: "no refresh schedule" },
    { name: "freshness: gmail", status: "warn", detail: "NO REFRESH IS SCHEDULED" },
    { name: "document boundary reading", status: "warn", detail: "attributed source reading returned below High confidence" },
  ];
  assert.deepEqual(ownerAcceptanceRows({ results, sources: [{ kind: "gmail", state: "unscheduled" }] }), [
    "✔ Brain is online",
    "Needs you: Gmail: Newer records may be missing. Say \"Help with my Brain\" in Claude.",
  ]);
  assert.deepEqual(acceptanceDiagnostics({ results }), [results[3]]);
});

test("owner source evidence stays out of generic acceptance summaries", () => {
  const suite = new Acceptance({ base: "https://brain.example.invalid" });
  suite.sources = [{ name: "gmail", kind: "gmail", state: "ok", ...recentRead }];
  assert.equal(Object.hasOwn(suite.summary(), "sources"), false);
});

test("scheduled Gmail continuation and rate limits stay pending", () => {
  assert.deepEqual(ownerSourceRows([
    { name: "gmail", kind: "gmail", state: "indexing", ...recentRead, expected_every_days: 1 },
    { name: "drive", kind: "drive", state: "broken", ...recentRead, expected_every_days: 1, continuation: "rate_limited" },
    { name: "calendar", kind: "calendar", state: "ok", ...recentRead },
  ], { daily: { runnable: true, sourceNames: ["gmail", "drive"] } }), [
    "✔ OK: Calendar is up to date.",
    "Catching up: Gmail is catching up; the caught-up-through date has not been recorded; it will continue on its next scheduled run and finish on its own.",
    "Catching up: Google Drive is catching up; the caught-up-through date has not been recorded; it will continue on its next scheduled run and finish on its own.",
  ]);
});

test("real failures keep one line with an action and no private diagnostics", () => {
  const results = [
    { name: "wrong key is refused", status: "fail", detail: "private diagnostic" },
    { name: "unauthenticated request is refused", status: "fail", detail: "private diagnostic" },
  ];
  assert.deepEqual(ownerAcceptanceRows({ results }), [
    "Brain access protection needs attention. Say \"Help with my Brain\" in Claude.",
  ]);
  assert.deepEqual(ownerSourceRows([
    { name: "gmail", kind: "gmail", state: "broken", continuation: "rate_limited" },
  ]), ["Needs you: Gmail: Newer records may be missing. Say \"Help with my Brain\" in Claude."]);
  assert.equal(ownerDoctorRow({ name: "Bank feed", status: "fail", detail: "private diagnostic" }),
    "Bank feed needs attention. Say \"Help with my Brain\" in Claude.");
});

test("a saved bank sign-in problem stays visible when the update itself passed", () => {
  assert.deepEqual(ownerUpdateRows({ version: "0.4.33", bank: [
    { state: "reauth_required", ok: true }, { state: "connected", ok: true },
  ] }), ["✔ Version 0.4.33", "Bank access needs attention. Say \"Help with my Brain\" in Claude."]);
  assert.deepEqual(ownerUpdateRows({ version: "0.4.33", bank: [
    { state: "removed", ok: false }, { state: "connected", ok: true },
  ] }), ["✔ Version 0.4.33", "✔ Bank connected"]);
});

test("a pending version commit is checked after acceptance instead of reported as a mismatch", async () => {
  const suite = new Acceptance({ manifest: { brain: { version: "0.4.32" } },
    expectVersion: "0.4.33", versionReadbackAfterAcceptance: true });
  suite.observedVersion = "0.4.33";
  await suite.tierOperations({ schema_version: 1, gate_version: 2, product_version: "0.4.32" });
  assert.ok(!suite.results.some(row => row.name === "install state records the running version"));
  assert.match(readFileSync(new URL("../skills/financial-brain-technician/SKILL.md", import.meta.url), "utf8"),
    /checkmarks first[\s\S]{0,500}internal codes or scores/i);
});

test("a partial Gmail receipt needs a matched continuation marker and measured clean outcomes", async () => {
  const { sourceRefreshContinuation } = await import("../worker/src/lib/store-d1.js");
  const now = Date.parse("2026-11-21T10:00:00Z");
  const run = { run_id: "gmail-run", finished_at: "2026-11-21T09:00:00Z", walk_complete: 0, metrics_version: 1,
    docs_failed: 0, docs_refused: 0 };
  const source = { kind: "gmail", expected_refresh_seconds: 86400, gmail_ingest_detail: "gmail backfill sync completed; more_history=1; withheld_for_secrets=0 run_id=gmail-run" };
  assert.equal(sourceRefreshContinuation(source, run, null, now), "catching_up");
  assert.equal(sourceRefreshContinuation(source, { ...run, docs_failed: 1 }, null, now), null);
  assert.equal(sourceRefreshContinuation({ ...source, gmail_ingest_detail: null }, run, null, now), null);
  assert.equal(sourceRefreshContinuation(source, { ...run, error: "INGEST_FAILED" }, { http_status: 429, checkpoint_readback: "verified", cursor_preservation: "present_preserved" }, now), "rate_limited");
  assert.equal(sourceRefreshContinuation(source, { ...run, error: "INGEST_FAILED" }, { http_status: 429, checkpoint_readback: "verified", cursor_preservation: "present_preserved" }, now + 172800000), null);
});

test("the freshness read projects only the matching Gmail continuation receipt", async t => {
  const [{ createProductFixture }, { freshnessReport }] = await Promise.all([
    import("../worker/test/product-contract-fixture.mjs"), import("../worker/src/lib/store-d1.js"),
  ]);
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const finished = "2026-11-21T09:00:00.000Z";
  const now = Date.parse("2026-11-21T10:00:00.000Z");
  fixture.raw(`INSERT INTO sources (name, kind, status, created_at, last_ingest_at, expected_refresh_seconds)
    VALUES ('gmail', 'gmail', 'ready', ?, ?, 86400)`, finished, finished);
  fixture.raw(`INSERT INTO sync_runs (run_id, source, lane, started_at, finished_at, walk_complete,
    metrics_version, docs_failed, docs_refused)
    VALUES ('gmail-run', 'gmail', 'history', ?, ?, 0, 1, 0, 0)`, now - 7200000, finished);
  fixture.raw(`INSERT INTO source_events (source_name, event, at, detail)
    VALUES ('gmail', 'ingest', ?, 'gmail history sync completed; more_history=1; withheld_for_secrets=0 run_id=gmail-run')`, finished);
  const report = await freshnessReport(fixture.env, { now });
  assert.equal(report.sources[0]?.continuation, "catching_up");
  assert.doesNotMatch(JSON.stringify(report), /gmail-run|withheld_for_secrets/);
  fixture.raw("UPDATE sync_runs SET docs_failed = 1 WHERE run_id = 'gmail-run'");
  assert.equal((await freshnessReport(fixture.env, { now })).sources[0]?.continuation, undefined);
});

test("doctor uses the same bounded Gmail receipt as schedule status and keeps newer failures visible", async t => {
  const { cmdDoctor } = await import("../brain.mjs");
  const { manifest } = ownerFixture(t);
  const { createProductFixture } = await import("../worker/test/product-contract-fixture.mjs");
  const { freshnessReport, sourceInventory } = await import("../worker/src/lib/store-d1.js");
  const { unreadInputsReason } = await import("../worker/src/lib/unread-inputs.js");
  const product = await createProductFixture();
  t.after(() => product.close());
  const runId = "sync_" + "a".repeat(32);
  const start = STATUS_NOW - 5 * 3600000;
  product.raw(`INSERT INTO sources (name, kind, status, created_at, last_ingest_at, expected_refresh_seconds, stale_reason)
    VALUES ('gmail','gmail','error',?,?,86400,'INGEST_FAILED')`, new Date(start - 86400000).toISOString(), new Date(start - 3600000).toISOString());
  product.raw(`INSERT INTO sync_runs (run_id, source, lane, started_at, finished_at, walk_complete, metrics_version,
    docs_failed, docs_refused, error, refusal_reason) VALUES (?, 'gmail', 'history', ?, ?, 0, 1, 0, 2, 'INGEST_FAILED', ?)`,
    runId, start, start + 60000, unreadInputsReason({ version: 1, count: 100, reasons: { attachment: 100 }, retrying: 0, review: 100 }));
  const { rows: inventory } = await sourceInventory(product.env, { now: STATUS_NOW });
  const [source] = (await freshnessReport(product.env, { now: STATUS_NOW, includeStorageCounts: false })).sources;
  assert.match(source.owner_status.sentence, /^Gmail: the last try did not finish\. What came in after .* may not be here yet\. It tries again by itself\. 100 emails have unread attachments\.$/);
  assert.equal(inventory[0].receipt.latest_run.run_id, runId);
  const issue = { source: "gmail", issue_code: "GMAIL_CONTINUATION", gmail_run_id: runId };
  const original = { last_run_at: "2026-12-05T09:00:00.000Z", reasonEvidence: { issues: [issue] } };
  const later = { last_result: "failed", last_run_at: "2026-12-05T14:00:00.000Z",
    gmail_checkpoint: { started_at: original.last_run_at, gmail_run_id: runId } };
  // The journal of this computer proves that this run only ran out of time. It never excuses another run or another fault.
  for (const [daily, patch, expected, timeWasUp = false] of [[original, {}, "Catching up", true], [later, {}, "Catching up", true],
    [later, { last_attempt_at: later.last_run_at }, "Catching up"], [later, { last_failure: { http_status: 400 } }, "Catching up"],
    [later, { reason_code: "AUTH_EXPIRED", load_state: { ...source.load_state, id: "sign_in" }, owner_status: undefined }, "Needs you"], [{ ...later, runnable: false }, {}, "Needs you"]]) {
    const rows = [];
    let reads = 0;
    await cmdDoctor(manifest, {
      doctorRunAll: async () => [], withAvailableCloudflareToken: async run => run(),
      buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok" }),
      buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok" }),
      buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
      finishedBrainReaders: { daily: () => null, bank: () => [], claude: () => null,
        sources: () => { reads++; return { complete: true, as_of: new Date(STATUS_NOW).toISOString(), sources: inventory }; } },
      readOwnerDaily: () => ({ runnable: true, sourceNames: ["gmail"], ...daily }),
      readOwnerFreshness: () => [{ ...source, ...patch }],
      reportChecklist: line => rows.push(line),
    });
    assert.equal(reads, 1);
    const gmail = rows.filter(line => /^(Catching up|Needs you): Gmail/.test(line));
    assert.equal(gmail.length, 1);
    if (!patch.load_state) assert.equal(rows.join("\n").match(/100 (?:emails|files)/g)?.length, 1, "the unread attachments are told once");
    assert.ok(gmail[0].startsWith(expected), gmail[0]);
    assert.equal(/The time for this update was up\./.test(gmail[0]), timeWasUp, gmail[0]);
    if (expected === "Catching up") assert.match(gmail[0], /the last try did not finish/);
  }
});

test("Check my Brain streams each result once and keeps a broken check to one calm line", async t => {
  const { cmdDoctor, reportAnticipatedCliFailure } = await import("../brain.mjs");
  const { manifest } = ownerFixture(t);
  const rows = [];
  const broken = { name: "Bank feed", status: "fail", detail: "internal detail", fix: "internal code" };
  const unused = { name: "Google connection", status: "warn", detail: "not connected" };
  await assert.rejects(cmdDoctor(manifest, {
    doctorRunAll: async ({ onResult }) => {
      onResult(broken);
      return [broken, unused, { name: "Node", status: "ok" }];
    },
    withAvailableCloudflareToken: async run => run(),
    buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok", version: "0.4.33" }),
    buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok", detail: "not required" }),
    buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
    checkBankFeedRedirect: () => broken,
    checkPrioritySlice: () => ({ name: "priority slice", status: "ok", detail: "handoff is complete" }),
    readOwnerFreshness: async () => [{ name: "gmail", kind: "gmail", state: "ok", ...recentRead }],
    readOwnerDaily: async () => ({ present: true, enabled: true, runnable: true, schedule: ["09:00", 1, true] }),
    reportChecklist: line => rows.push(line),
  }), error => {
    assert.equal(error.ownerMessage, 'Bank feed needs attention. Say "Help with my Brain" in Claude.');
    return reportAnticipatedCliFailure(error, { write: line => rows.push(line), support: { command: "support" } });
  });
  assert.deepEqual(rows, [
    "Checking this computer.", 'Bank feed needs attention. Say "Help with my Brain" in Claude.',
    "✔ Local runtime checked", "Checking your Brain online.", "✔ Version 0.4.33", "✔ Brain database checked",
    "Checking for new records.",
    "✔ Daily update on, scheduled for 9:00 AM", "✔ OK: Gmail is up to date.",
  ]);
  assert.equal(ownerDoctorRow(unused, { googleExpected: true }),
    "Google connection warning: this check could not be fully verified.");
});

test("doctor completes for a Windows Brain without a daily task", async t => {
  const { cmdDoctor } = await import("../brain.mjs");
  const fixture = ownerFixture(t);
  const install = join(fixture.home, `FinancialBrain-v${productVersion}`);
  mkdirSync(install);
  const manifest = join(install, "brain.manifest.json");
  const saved = JSON.parse(readFileSync(fixture.manifest, "utf8"));
  saved.brain.version = productVersion;
  saved.operations = { daily_refresh: null };
  saved.corpora = {
    calendar: { enabled: true }, bank_feed: null,
    google_drive: { enabled: true, root_folder_ids: null },
  };
  writeFileSync(manifest, JSON.stringify(saved));
  const rows = [];
  let taskReads = 0;
  const answerRequests = [];
  await cmdDoctor(manifest, {
    doctorRunAll: async () => [{ name: "Node", status: "ok" }],
    withAvailableCloudflareToken: async run => run(),
    buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok", version: productVersion }),
    buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok", detail: "not required" }),
    buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
    dailyRefreshOptions: {
      platform: "win32", principal: "sid:S-1-5-21-1000", localTimezone: "UTC",
      planLoad: async () => [{ key: "calendar", status: "ready" }, { key: "google_drive", status: "ready" }],
      schedulerOptions: { home: fixture.home },
      schedulerAdapter: { read: () => { taskReads++; return null; } },
      bridgeOptions: { adapter: { inventory: () => ({ entries: [], ignored: 0 }) } },
    },
    answerSelfcheckOptions: {
      resolveKey: () => crypto.randomUUID(),
      request: async (url, { method, redirect }) => {
        answerRequests.push([new URL(url).pathname, method, redirect]);
        return Response.json({
          money: Array.from({ length: 10 }, (_, i) => ({ question: i + 1, pass: i !== 1, difference: i === 1 ? "small" : "none", confidence: "High", coverage: "verified" })),
          document: true,
        });
      },
    },
    readOwnerFreshness: async () => [
      { name: "calendar", kind: "calendar", state: "indexing", ...recentRead, expected_every_days: 1 },
      { name: "folder", kind: "folder", state: "unscheduled", total_items: 391, root: "C:\\Fixture\\Local", last_run_at: "2026-09-04" },
      { name: "drive", kind: "drive", state: "unscheduled", total_items: 0, root: null, last_run_at: null },
      { name: "upload", kind: "folder", state: "manual", total_items: 0, root: "C:\\Fixture\\Uploads", last_run_at: null },
    ],
    reportChecklist: line => rows.push(line),
  });
  assert.equal(taskReads, 1);
  assert.deepEqual(answerRequests, [["/api/admin/brain/answer-selfcheck", "POST", "error"]]);
  assert.equal(rows.filter(row => row.startsWith("Money answer ")).length, 0);
  assert.ok(rows.some(row => row.startsWith("A money check needs an installer review.")));
  assert.equal(rows.filter(row => row.startsWith("Document citation check")).length, 0);
  assert.equal(rows.filter(row => row.startsWith("Automatic refresh is not running")).length, 1);
  assert.ok(rows.includes("Needs you: Calendar: The last update did not finish. Your saved records are still available. Say \"Help with my Brain\" in Claude."));
  assert.ok(rows.every(row => typeof row === "string"));
  assert.doesNotMatch(rows.join("\n"), /Bank feed checked|is up to date|Daily update is on|finish on its own/);
});

for (const state of ["ok", "indexing", "broken"]) {
  test(`Update my Brain reports the final ${state} source state`, async t => {
    const { cmdUpdate } = await import("../brain.mjs");
    const { manifest, home } = ownerFixture(t);
    const finish = [];
    let freshnessReads = 0;
    await cmdUpdate(manifest, {
      lifecycleLockHeld: true,
      home,
      withCloudflareControl: async run => run(),
      adoptCloudflareAuthProfile: async () => {},
      readUpdateBacklog: async () => ({ pending: 0 }),
      cmdVerify: async () => {},
      cmdUpgrade: async (_path, { onOwnerAcceptance }) => {
        onOwnerAcceptance({
          passed: true,
          results: [
            { name: "health responds", status: "pass" },
            { name: "document boundary reading", status: "warn", detail: "below High confidence",
              diagnostic: { confidence_percent: 81 } },
          ],
          sources: [{ name: "gmail", kind: "gmail", state, ...recentRead, expected_every_days: 1 }],
        });
      },
      readOwnerFreshness: async () => { freshnessReads++; return [{ name: "gmail", kind: "gmail", state, ...recentRead, expected_every_days: 1 }]; },
      dailyRefreshOptions: { platform: "linux" },
      installTechnicianSkills: () => [{ root: ".codex", status: "verified" }],
      installedManifestOptions: { home, stateDirectory: join(home, "state") },
      reportSkillRefreshOk: () => {},
      reportUpdateFinish: line => finish.push(line),
    });
    assert.ok(freshnessReads > 0, "the final source observation was reached");
    assert.deepEqual(finish, [[
      `✔ Version ${productVersion}`,
      "✔ Brain is online",
      {
        ok: "✔ OK: Gmail is up to date.",
        indexing: "Needs you: Gmail: The last update did not finish. Your saved records are still available. Say \"Help with my Brain\" in Claude.",
        broken: "Needs you: Gmail: The last update did not finish. Your saved records are still available. Say \"Help with my Brain\" in Claude.",
      }[state],
    ].join("\n")]);
  });
}

test("assistant reconnection reports its failure once through the update checklist", async t => {
  const { wireAgents } = await import("../brain.mjs");
  const { manifest } = ownerFixture(t);
  const checks = [];
  t.mock.method(console, "log", line => checks.push(line));
  const result = await wireAgents({}, manifest, {
    quiet: true,
    platform: "darwin",
    targets: ["claude-code-mcp"],
    baseUrl: "https://brain.example.invalid",
    runCommand: () => ({ ok: true, out: "fixture 1.2.3" }),
    adminKeyPersistencePlan: () => ({}),
    readAdminKeyDurably: () => null,
  });
  assert.deepEqual(result.failures, ["durable-key"]);
  assert.deepEqual(checks, []);
});

test("owner checkup names the followed custom API endpoint move", () => {
  const rows = ownerSourceRows([{
    name: "store-dashboard", kind: "custom_api", state: "ok", ...recentRead,
    endpoint_moves: [{endpoint: "sales", old_path: "/api/sales", new_path: "/v2/sales"}],
  }]);
  assert.match(rows.join("\n"), /sales moved from \/api\/sales to \/v2\/sales\. The Brain followed it/);
});

let fixtureSeed = 1126;
function shuffledChecklistInputs(values) {
  const shuffled = [...values];
  for (let index = shuffled.length - 1; index > 0; index--) {
    fixtureSeed = (Math.imul(fixtureSeed, 1664525) + 1013904223) >>> 0;
    const sibling = fixtureSeed % (index + 1);
    [shuffled[index], shuffled[sibling]] = [shuffled[sibling], shuffled[index]];
  }
  return shuffled;
}

const salesMove = { endpoint: "sales", old_path: "/api/sales", new_path: "/v2/sales" };
const stockMove = { endpoint: "stock", old_path: "/api/stock", new_path: "/v2/stock" };
for (const [label, invalidMove] of shuffledChecklistInputs([
  ["null entry", null],
  ["number entry", 42],
  ["empty record", {}],
  ["missing endpoint", { old_path: "/api/sales", new_path: "/v2/sales" }],
  ["missing old path", { endpoint: "sales", new_path: "/v2/sales" }],
  ["missing new path", { endpoint: "sales", old_path: "/api/sales" }],
  ["whitespace field", { ...salesMove, new_path: " \t " }],
  ["non-text field", { ...salesMove, endpoint: 42 }],
  ["array entry", Object.assign([], { ...salesMove, endpoint: "array" })],
  ["non-plain object", Object.assign(new Date(0), { ...salesMove, endpoint: "date" })],
])) {
  test(`owner source rows skip an invalid move (${label})`, () => {
    const rows = ownerSourceRows([
      { kind: "custom_api", state: "ok", ...recentRead, endpoint_moves: [salesMove, invalidMove, stockMove] },
      { kind: "calendar", state: "ok", ...recentRead },
    ]);
    assert.deepEqual(rows, [
      "\u2714 OK: Business data connection is up to date.",
      "\u2714 OK: Calendar is up to date.",
      "sales moved from /api/sales to /v2/sales. The Brain followed it.",
      "stock moved from /api/stock to /v2/stock. The Brain followed it.",
    ]);
  });
}

for (const [label, start] of shuffledChecklistInputs([
  ["number", 930], ["boolean", true], ["object", {}],
  ["malformed text", "sometime"], ["out-of-range hour", "24:00"],
  ["out-of-range minute", "09:60"], ["stray prefix", "invalidT09:00"],
  ["trailing text", "09:00 later"],
])) {
  test(`owner daily row uses the generic on message for ${label}`, () => {
    assert.equal(ownerDailyRow({ present: true, enabled: true, schedule: [start, 1, true] }),
      "\u2714 Daily update is on");
  });
}

test("owner daily row preserves healthy times, off and missing tasks", () => {
  const daily = (start, interval = 1) => ownerDailyRow({ present: true, enabled: true, schedule: [start, interval, true] });
  assert.equal(daily("00:05"), "\u2714 Daily update on, scheduled for 12:05 AM");
  assert.equal(daily("2000-01-01T23:59:00"), "\u2714 Daily update on, scheduled for 11:59 PM");
  assert.equal(daily("09:00", 2), "\u2714 Daily update is on");
  assert.equal(ownerDailyRow({ present: true, enabled: false, schedule: [930, 1, false] }), "Daily update is off.");
  assert.equal(ownerDailyRow({ present: false }), null);
});

test("pending Gmail proof and expired authorization have actionable owner rows", async () => {
  const { sourceRefreshContinuation } = await import("../worker/src/lib/store-d1.js");
  const run = { run_id: "synthetic-run", finished_at: "2026-01-01T00:00:00Z",
    walk_complete: 0, metrics_version: 1, docs_refused: 0, docs_failed: 0 };
  const row = { name: "gmail", kind: "gmail", state: "ok", ...recentRead, expected_every_days: 1, expected_refresh_seconds: 86400,
    ...recentRead, gmail_ingest_detail: "gmail incremental saved mail check pending; saved_mail_check=1 run_id=synthetic-run" };
  const now = Date.parse("2026-01-01T01:00:00Z");
  const continuation = sourceRefreshContinuation(row, run, null, now);
  assert.equal(continuation, "checking_saved_mail");
  assert.equal(sourceRefreshContinuation(row, { ...run, run_id: "new-run" }, null, now), null);
  assert.deepEqual(ownerSourceRows([{ ...row, continuation }], { daily: { runnable: false } }), [
    "Needs you: Gmail: The last update did not finish. Your saved records are still available. Say \"Help with my Brain\" in Claude.",
  ]);
  assert.deepEqual(ownerSourceRows([{ ...row, state: "broken", last_failure: { http_status: 401 } }]), [
    "Needs you: Gmail: Reconnect your Google account.",
  ]);
  assert.deepEqual(ownerSourceRows([{ ...row, state: "broken", last_failure: { http_status: 401, operation_class: "gmail_unknown" } }]), [
    "Needs you: Gmail: The last update did not finish. Your saved records are still available. Say \"Help with my Brain\" in Claude.",
  ]);
});

for (const mode of ["fresh", "stale", "replaced", "failed", "already broken"]) {
  const matching = mode === "fresh";
  test(`Update my Brain dispatches configured Gmail with the daily schedule off and ${mode} readback`, async t => {
    const { cmdUpdate } = await import("../brain.mjs");
    const { manifest, home } = ownerFixture(t);
    const config = JSON.parse(readFileSync(manifest, "utf8"));
    config.corpora = { gmail: { enabled: true } };
    config.operations = { daily_refresh: { enabled: false } };
    writeFileSync(manifest, JSON.stringify(config));
    const loaded = [];
    const output = [];
    let freshnessReads = 0;
    await cmdUpdate(manifest, {
      lifecycleLockHeld: true, home,
      withCloudflareControl: async run => run(),
      adoptCloudflareAuthProfile: async () => {},
      readUpdateBacklog: async () => ({ pending: 0 }),
      cmdVerify: async () => {},
      cmdUpgrade: async (_path, { onOwnerAcceptance }) => onOwnerAcceptance({ passed: true, results: [], sources: [] }),
      loadOptions: {
        probes: { gmail: () => ({ connected: true }) },
        commands: { ingestRemote: async (_m, path, flags) => {
          loaded.push([path, flags.from]);
          return { created: 1, complete: true, gmail_run_id: "synthetic-run" };
        } },
        log() {},
      },
      readOwnerFreshness: async () => {
        freshnessReads++;
        const changed = freshnessReads > 1;
        return loaded.length ? [{ name: "gmail", kind: "gmail",
          state: mode === "already broken" || (mode === "failed" && changed) ? "broken" : "unscheduled", ...recentRead,
          gmail_verified_run_id: mode === "stale" || (mode === "replaced" && changed) ? "older-run" : "synthetic-run" }] : [];
      },
      dailyRefreshOptions: { platform: "linux" },
      installTechnicianSkills: () => [{ root: ".codex", status: "verified" }],
      installedManifestOptions: { home, stateDirectory: join(home, "state") },
      reportSkillRefreshOk: () => {},
      reportUpdateFinish: line => output.push(line),
    });
    assert.ok(freshnessReads >= 2, "both the load proof and closing observation were reached");
    assert.deepEqual(loaded, [[manifest, "gmail"]]);
    assert.match(output[0], matching ? /Gmail is up to date/ : /Needs you: Gmail/);
    if (!matching) assert.doesNotMatch(output[0], /Gmail is up to date/);
  });
}
test("required refresh has one calm row when the native job is absent or disabled", () => {
  const sources = [{ name: "gmail", kind: "gmail", state: "indexing", ...recentRead, expected_every_days: 1 }];
  for (const daily of [{ present: false }, { present: true, enabled: false }, { present: true, enabled: true, runnable: false }]) {
    const rows = ownerUpdateRows({ version: productVersion, acceptance: { results: [], sources },
      daily: { ...daily, requiredSources: ["gmail"] } });
    assert.equal(rows.filter(row => row.startsWith("Automatic refresh is not running")).length, 1);
    assert.doesNotMatch(rows.join("\n"), /finish on its own|scheduled run/);
  }
});

test("refresh promises require an observed runnable job for that source", () => {
  const source = { name: "gmail", kind: "gmail", state: "indexing", ...recentRead, expected_every_days: 1 };
  const daily = { present: true, enabled: true, runnable: true, sourceNames: ["gmail"] };
  assert.match(ownerSourceRows([source], { daily }).join("\n"), /finish on its own/);
  assert.doesNotMatch(ownerSourceRows([{ ...source, name: "another" }], { daily }).join("\n"), /finish on its own/);
  assert.doesNotMatch(ownerSourceRows([source]).join("\n"), /finish on its own/);
});

test("unreadable refresh is distinct from absent and applies only with required work", () => {
  const daily = { inspectionUnknown: true, requiredSources: ["gmail"] };
  assert.match(ownerUpdateRows({ version: productVersion, daily }).join("\n"), /Daily update could not be checked/);
  assert.doesNotMatch(ownerUpdateRows({ version: productVersion, daily }).join("\n"), /Automatic refresh is not running/);
  assert.deepEqual(ownerUpdateRows({ version: productVersion, daily: { present: false, requiredSources: [] } }), [
    ...ownerUpdateRows({ version: productVersion }),
  ]);
});

test("Worker refresh requires both a verified trigger and active source configuration", () => {
  const source = { name: "dashboard", kind: "custom_api", state: "indexing", ...recentRead, expected_every_days: 1 };
  const rows = (workerSchedule, worker_refresh = "active") =>
    ownerSourceRows([{ ...source, worker_refresh }], { workerSchedule }).join("\n");
  assert.match(rows(true), /finish on its own/);
  assert.doesNotMatch(rows(true, "paused"), /finish on its own/);
  assert.doesNotMatch(rows(false), /finish on its own/);
  assert.doesNotMatch(rows(undefined), /finish on its own/);
});

test("a verified replacement must cover each required source", () => {
  const daily = { present: false, requiredSources: ["gmail", "drive"], replacementSources: ["gmail"] };
  assert.match(ownerUpdateRows({ version: productVersion, daily }).join("\n"), /Automatic refresh is not running/);
  assert.doesNotMatch(ownerUpdateRows({ version: productVersion,
    daily: { ...daily, replacementSources: ["gmail", "drive"] } }).join("\n"), /Automatic refresh/);
});

test("doctor gates native continuation on exact trigger, executable, and runner readback", async t => {
  const { buildConfiguredDailyPlan, cmdDoctor } = await import("../brain.mjs");
  const { manifest, home } = ownerFixture(t);
  const config = JSON.parse(readFileSync(manifest, "utf8"));
  config.corpora = { gmail: { enabled: true } };
  writeFileSync(manifest, JSON.stringify(config));
  const planOptions = {
    platform: "win32", principal: "sid:S-1-5-21-1000", localTimezone: "UTC",
    planLoad: async () => [{ key: "gmail", status: "ready" }],
    bridgeOptions: { adapter: { inventory: () => ({ entries: [], ignored: 0 }) } },
  };
  const native = {
    platform: "win32", home, nodePath: "C:\\Runtime\\node.exe",
    brainPath: "C:\\Runtime\\brain.mjs", runnerPath: "C:\\Runtime\\daily-refresh-run.mjs",
    includeOwnerLogon: true,
    nodePathExists: () => true, nodeRealpath: path => path,
    nodePathStat: () => ({ isFile: () => true }), nodePathAccess() {},
  };
  const plan = await buildConfiguredDailyPlan(config, manifest, planOptions);
  const exact = buildDailyRefreshDefinition(plan, native);
  for (const mode of ["ready", "disabled-trigger", "wrong-definition", "missing-node", "missing-runner"]) {
    const rows = [];
    const definition = mode === "disabled-trigger"
      ? { ...exact, native_contract: { ...exact.native_contract, trigger_enabled: false } }
      : mode === "wrong-definition" ? { ...exact, definition_hash: "sha256:other" } : exact;
    await cmdDoctor(manifest, {
      doctorRunAll: async () => [],
      withAvailableCloudflareToken: async run => run(),
      buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok" }),
      buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok" }),
      buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
      dailyRefreshOptions: {
        ...planOptions, schedulerOptions: { ...native,
          nodePathExists: () => mode !== "missing-node",
          runnerPathUsable: () => mode !== "missing-runner",
        },
        schedulerAdapter: { read: () => ({ exists: true, owned: true, enabled: true, definition }) },
      },
      readOwnerFreshness: async () => [{ name: "gmail", kind: "gmail", state: "indexing", ...recentRead }],
      reportChecklist: row => rows.push(row),
    });
    assert.equal(rows.some(row => /finish on its own/u.test(row)), mode === "ready", mode);
    assert.equal(rows.filter(row => row.startsWith("Automatic refresh is not running")).length,
      mode === "ready" ? 0 : 1, mode);
  }
});

test("a Windows replacement qualifies only with a confirmed runner and enabled trigger", {
  skip: process.platform !== "win32",
}, t => {
  const { home } = ownerFixture(t);
  const runner = join(home, "brain.cmd");
  writeFileSync(runner, "@echo off\n");
  for (const [action, enabled, usable] of [
    [`& '${runner}' load ${bridgeManifest} --only fixture`, true, true],
    [`& '${runner}' load ${bridgeManifest} --only fixture`, false, true],
    [`brain load ${bridgeManifest} --only fixture`, true, false],
    [`& '${join(home, "missing", "brain.cmd")}' load ${bridgeManifest} --only fixture`, true, false],
  ]) {
    const encoded = Buffer.from(action, "utf16le").toString("base64");
    const triggers = "<Triggers><CalendarTrigger><StartBoundary>2000-01-01T09:00:00</StartBoundary>" +
      `<Enabled>${enabled}</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger></Triggers>`;
    const stdout = bridgeXml.replace(bridgeAction, encoded).replace("<Actions>", `${triggers}<Actions>`);
    const { guard } = bridgeFixture({ query: { stdout } });
    const rows = guard.observe(guard.capture(guard.inventory()), { checkRunner: true });
    assert.deepEqual(rows, [{
      schedule: ["2000-01-01T09:00:00", 1, enabled], keys: ["fixture"], runnerUsable: usable,
    }]);
  }
});

test("doctor reads the exact Worker trigger independently of the native job", async t => {
  const { cmdDoctor } = await import("../brain.mjs");
  const { manifest } = ownerFixture(t);
  for (const [triggers, expected] of [
    [[{ cron: "* * * * *" }], true],
    [[{ cron: "* * * * *", enabled: false }], false],
    [[{ cron: "* * * * *", paused: true }], false],
    [[], false],
    [{ schedules: [{ cron: "" }] }, false],
  ]) {
    const rows = [];
    await cmdDoctor(manifest, {
      doctorRunAll: async () => [],
      withAvailableCloudflareToken: async run => run(),
      buildUpgradePauseCheck: async () => ({ name: "upgrade state", status: "ok" }),
      buildAnthropicWorkerSecretCheck: async () => ({ name: "Anthropic Worker key", status: "ok" }),
      buildChecksumDriftCheck: async () => ({ name: "migration checksums", status: "ok" }),
      readOwnerDaily: async () => ({ present: false, requiredSources: [] }),
      readOwnerWorkerSchedule: async path => {
        assert.equal(path, `/accounts/${"a".repeat(32)}/workers/scripts/fixture-brain/schedules`);
        return triggers;
      },
      readOwnerFreshness: async () => [{
        name: "dashboard", kind: "custom_api", state: "indexing", ...recentRead, worker_refresh: "active",
      }],
      reportChecklist: row => rows.push(row),
    });
    assert.equal(rows.some(row => /finish on its own/u.test(row)), expected);
    assert.equal(rows.some(row => /Automatic refresh is not running/u.test(row)), false);
  }
});

for (const slow of ["answers", "sources"]) test(`owner checkup streams results while waiting for ${slow}`, async t => {
  const { cmdDoctor } = await import("../brain.mjs");
  const { manifest } = ownerFixture(t);
  const lines = [], reached = [];
  let clock = 0;
  const first = clock;
  let firstMs;
  const gate = Promise.withResolvers();
  const pass = name => ({ name, status: "ok", detail: "private-sentinel" });
  const pending = cmdDoctor(manifest, {
    reportChecklist: text => {
      firstMs ??= clock - first;
      lines.push({ text, clock });
    },
    withAvailableCloudflareToken: async run => { reached.push("start"); clock += 6000; return run(); },
    doctorRunAll: async ({ onResult }) => {
      const row = pass("Node");
      onResult(row);
      clock += 6000;
      return [row];
    },
    buildUpgradePauseCheck: () => pass("upgrade state"),
    buildAnthropicWorkerSecretCheck: () => pass("Anthropic Worker key"),
    buildChecksumDriftCheck: () => pass("migration checksums"),
    checkBankFeedRedirect: () => pass("Bank feed"), checkPrioritySlice: () => pass("priority slice"),
    finishedBrainReaders: { daily: () => null, sources: () => ({ complete: true, sources: [] }),
      bank: () => [], claude: () => ({ reachable: false }) },
    readOwnerDaily: () => ({ present: true, enabled: true, runnable: true }),
    readOwnerFreshness: async () => {
      reached.push("sources");
      if (slow === "sources") await gate.promise;
      return [{ name: "gmail", kind: "gmail", state: "ok", ...recentRead }];
    },
    answerSelfcheckOptions: { resolveKey: () => "synthetic", request: async () => {
      reached.push("answers");
      if (slow === "answers") await gate.promise;
      return Response.json({ document: true, money: Array.from({ length: 10 }, (_, index) => ({
        question: index + 1, pass: true, difference: "none", confidence: "High", coverage: "verified",
      })) });
    } },
  });
  await new Promise(resolve => setImmediate(resolve));
  const early = lines.slice();
  clock += 33000;
  gate.resolve();
  await pending;
  t.diagnostic(JSON.stringify({ firstMs, firstAt: lines[0]?.clock, early: early.length, end: clock }));
  assert.deepEqual(reached, ["start", "start", "sources", "answers"]);
  assert.ok(firstMs < 5000);
  assert.deepEqual(early[0], { text: "Checking this computer.", clock: 0 });
  assert.ok(early.some(row => row.text === "✔ Local runtime checked" && row.clock === 6000));
  for (const label of ["Checking your Brain online.", "Checking what has loaded.", "Brain finished: no.",
    "Checking for new records.", "Checking your answers.", "✔ Daily update is on",
    slow === "answers" ? "✔ OK: Gmail is up to date." : "Answer checks completed."]) {
    assert.ok(early.some(row => row.text === label), label);
    assert.equal(lines.filter(row => row.text === label).length, 1);
  }
  const last = slow === "answers" ? "Answer checks completed." : "✔ OK: Gmail is up to date.";
  assert.deepEqual(lines.filter(row => row.text === last), [{ text: last, clock }]);
  assert.doesNotMatch(JSON.stringify(lines), /private-sentinel|confidence|High|\d+%/i);
});
