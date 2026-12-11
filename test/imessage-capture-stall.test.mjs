import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as imessage from "../connectors/imessage.mjs";
import { cmdIngest, cmdIngestImessage } from "../brain.mjs";
import { repairImessageCapture } from "../operations/imessage-capture-repair.mjs";
import { sourceCoverageFromEvidence } from "../worker/src/lib/source-coverage.js";
import { readImessageCaptureProof } from "../operations/imessage-capture-proof.mjs";

const NOW = Date.parse("2026-11-20T12:00:00Z");
const MAC_TIME = (Date.parse("2026-11-01T12:00:00Z") - Date.UTC(2001, 0, 1)) * 1e6;
function fixture(t) {
  const root = mkdtempSync(join(process.env.HOME || tmpdir(), "stall-"));
  const manifestPath = join(root, "brain.manifest.json");
  const statePath = join(root, ".brain-ingest-imessage.json");
  const chatDbPath = join(root, "chat.db");
  const db = new DatabaseSync(chatDbPath);
  db.exec(`
    CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER, handle_id INTEGER);
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
    INSERT INTO handle VALUES (1, 'incoming-contact', 'iMessage');
    INSERT INTO chat VALUES (1, 'thread-a', 'Conversation'), (2, 'thread-b', 'Conversation');
    INSERT INTO chat_handle_join VALUES (1,1), (2,1);
  `);
  t.after(() => db.close());
  const manifest = { manifest_version: 1, client: { slug: "owner", display_name: "Owner", timezone: "America/Phoenix" },
    brain: { version: "0.4.36", domain: "brain.example.invalid", worker_name: "owner-brain" },
    corpora: { imessage: { enabled: true } }, operations: {} };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const keyPath = join(root, "fixture-admin-key");
  writeFileSync(keyPath, ["fixture", "admin", "value"].join("-"), { mode: 0o600 });
  const docs = [], receipts = [], calls = [];
  let batchStatus = "created";
  const options = { platform: "darwin", resolveAdminKey: () => readFileSync(keyPath, "utf8"),
    resolveBaseUrl: async () => "https://brain.example.invalid", postSourceReceipt: async (_base, _key, receipt) => { receipts.push(receipt); },
    listStoredSourceFamilies: async () => new Set(docs.map(doc => `imessage:${doc.source_id}`)),
    requestIngestBatch: async ({ docs: batch }) => {
      calls.push("batch"); docs.push(...batch);
      return { res: { ok: true, status: 200 }, raw: JSON.stringify({ results: batch.map(doc => ({ source_id: doc.source_id, status: batchStatus })) }) };
    },
    imessage: { ...imessage, defaultChatDbPath: () => chatDbPath,
      captureOnce: opts => imessage.captureOnce({ ...opts, now: () => NOW }) },
    withBrainLifecycleLock: (_opts, task) => { calls.push("lease"); return task({ assertOwned() {} }); },
  };
  const run = () => cmdIngest(manifestPath, { ...options, flags: { from: "imessage", "scheduled-capture": true } });
  const manual = flags => cmdIngestImessage(manifest, manifestPath, { "chat-db": chatDbPath, ...flags }, options);
  const add = (rowid, { guid = `row-${rowid}`, text = `Synthetic note ${rowid}`, date = MAC_TIME, chats = [1] } = {}) => {
    db.prepare("INSERT INTO message VALUES (?, ?, ?, NULL, ?, 0, 1)").run(rowid, guid, text, date);
    for (const chat of chats) db.prepare("INSERT INTO chat_message_join VALUES (?, ?)").run(chat, rowid);
  };
  const repair = () => repairImessageCapture({ platform: "darwin", manifestPath, manifest }, {
    reserve: () => ({ assertOwned() {}, release() {} }), fence: () => null, optedIn: () => true,
    inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
    readWatermark: () => imessage.loadCaptureState(statePath).last_rowid,
    run: async () => { calls.push("scheduled"); await run(); return readImessageCaptureProof(manifestPath); },
  });
  return { db, add, run, manual, repair, docs, receipts, calls, options, manifestPath, statePath,
    setStatus: status => { batchStatus = status; } };
}

test("R2 B1: tapback and active conversation are normal; undated text is a visible gap", async t => {
  const f = fixture(t);
  f.add(1, { text: null });
  f.add(2, { date: (NOW - 60_000 - Date.UTC(2001, 0, 1)) * 1e6 });
  assert.equal((await f.repair()).status, "quiet");
  assert.ok(f.calls.includes("scheduled"));
  assert.equal(readImessageCaptureProof(f.manifestPath).withheld, 0);
  f.add(3, { date: 0, text: "Purchase -$9.47" });
  const partial = await f.repair();
  assert.equal(partial.reason, "capture_partial");
  assert.equal(partial.withheld, 1);
  assert.equal(f.calls.filter(c => c === "scheduled").length, 2);
});

test("R2 duplicate evidence: unique ROWID paging emits each amount once despite multiple chat joins", async t => {
  const f = fixture(t);
  f.add(1, { text: "Earlier note A", chats: [1] });
  f.add(2, { text: "Earlier note B", chats: [2] });
  f.add(3, { text: "Purchase -$12.03", chats: [1,2,2] });
  const rows = imessage.fetchMessagesSince(f.db, 0, 2);
  assert.equal(rows.length, 2);
  const last = imessage.fetchMessagesSince(f.db, 2, 1);
  assert.equal(last.length, 1);
  assert.equal(last[0].rowid, 3);
  await f.run();
  assert.ok(f.docs.length > 0);
  assert.equal(f.docs.map(d => d.content).join("\n").split("Purchase -$12.03").length - 1, 1);
  assert.equal(f.docs.find(d => d.content.includes("Purchase -$12.03")).metadata.chat_attribution, "ambiguous");
  const sent = f.docs.length;
  await f.run();
  assert.equal(f.docs.length, sent);
});

test("R2 malformed identity/time: durable retry never blocks later valid rows or silently clears gaps", async t => {
  const f = fixture(t);
  f.add(1, { guid: "   ", text: "Purchase -$9.47" });
  f.add(2, { date: 0, text: "Refund +$0.09" });
  f.add(3, { text: "Later purchase -$18.37" });
  const first = await f.run();
  assert.equal(first.withheld, 2);
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 3);
  assert.ok(f.docs.some(d => d.content.includes("Later purchase -$18.37")));
  const second = await f.run();
  assert.equal(second.withheld, 2);
  assert.ok(f.receipts.at(-1).docs_refused >= 2);
  f.db.prepare("UPDATE message SET guid = 'corrected-row' WHERE ROWID = 1").run();
  f.db.prepare("UPDATE message SET date = ? WHERE ROWID = 2").run(MAC_TIME);
  const third = await f.run();
  assert.equal(third.withheld, 0);
  assert.ok(f.docs.some(d => d.content.includes("Purchase -$9.47")));
  assert.ok(f.docs.some(d => d.content.includes("Refund +$0.09")));
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 3);
});

test("R2 source attribution: consumed chat and handle changes stay visible across quiet passes", async t => {
  const f = fixture(t); f.add(1, { text: "Purchase -$12.03" });
  await f.run(); assert.ok(f.docs.length > 0);
  f.db.exec("DELETE FROM chat_message_join WHERE message_id = 1; UPDATE handle SET service = 'SMS'");
  f.add(2, { text: "New message after changed attribution" });
  const changed = await f.run();
  assert.ok(changed.withheld > 0);
  assert.equal(changed.history, "changed");
  assert.ok(f.docs.some(d => d.content.includes("New message after changed attribution")));
  assert.ok((await f.run()).withheld > 0);
  assert.ok(f.receipts.at(-1).docs_refused > 0);
});

test("R2 display name/membership control preserves continuity", async t => {
  const f = fixture(t); f.add(1); await f.run();
  f.db.exec("UPDATE chat SET display_name = 'Updated conversation'; INSERT INTO chat_handle_join VALUES (1,2)");
  const unchanged = await f.run();
  assert.equal(unchanged.withheld, 0);
  assert.equal(unchanged.history, "verified");
});

test("R2 edit/delete: capture continues and keeps stale historical evidence visibly unverified", async t => {
  const f = fixture(t); f.add(1); f.add(2); await f.run();
  f.db.exec("UPDATE message SET text = 'Edited note' WHERE ROWID = 1; DELETE FROM message WHERE ROWID = 2");
  // A surviving newer row distinguishes a retention edit from a replaced database.
  f.add(3, { text: "Current purchase -$90.41" });
  const result = await f.run();
  assert.ok(result.withheld > 0);
  assert.ok(f.docs.some(d => d.content.includes("Current purchase -$90.41")));
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 3);
  assert.equal(f.receipts.at(-1).complete_sweep, false);
  assert.ok((await f.run()).withheld > 0);
});

test("R2 upgrade: unprovable legacy history stays held as coverage, while new capture progresses", async t => {
  const f = fixture(t); f.add(1); f.add(2);
  imessage.saveCaptureState(f.statePath, { version: 1, last_rowid: 1, sessionizer: [] });
  const result = await f.run();
  assert.equal(result.history, "legacy_unverified");
  assert.equal(result.withheld, 0); // A historical hold is not a refused row.
  assert.ok(f.receipts.at(-1).refusal_reason);
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 2);
  assert.ok(f.docs.length > 0);
  assert.equal(f.receipts.at(-1).complete_sweep, false);
  assert.equal((await f.run()).history, "legacy_unverified");
  // A local replay does not prove that earlier remote sessions are reconciled.
  // Keep that uncertainty held rather than weakening the historical claim.
  const reconciled = await f.manual({ reset: true });
  assert.equal(reconciled.history, "legacy_unverified");
  assert.equal(f.receipts.at(-1).complete_sweep, false);
  assert.ok(f.receipts.at(-1).refusal_reason);
  const latest = f.receipts.at(-1);
  const coverage = sourceCoverageFromEvidence({ kind: "imessage", state: "ok", documents: 2,
    last_complete_sweep_at: "2026-10-01T00:00:00Z" }, { latestRun: { ...latest,
      finished_at: "2026-11-20T12:00:00Z", outcome: "partial", metrics_version: 1 } });
  assert.equal(coverage.history.state, "needs_attention");
});

test("R2 refused documents stay visible without blocking later messages", async t => {
  const f = fixture(t); f.add(1); f.setStatus("refused");
  assert.equal((await f.run()).withheld, 1);
  f.setStatus("created"); f.add(2, { text: "Later accepted message" });
  const later = await f.run();
  assert.equal(later.withheld, 1);
  assert.ok(f.docs.some(d => d.content.includes("Later accepted message")));
  assert.ok(f.receipts.at(-1).docs_refused > 0);
});

test("scheduled preview conflict reaches validation before the writer lease", async t => {
  const f = fixture(t); f.add(1);
  await assert.rejects(() => cmdIngest(f.manifestPath, { ...f.options,
    flags: { from: "imessage", "scheduled-capture": true, "dry-run": true } }));
  assert.deepEqual(f.calls, []);
  assert.equal(f.receipts.length, 0);
  const { sourceModuleHarness } = await import("./helpers/source-module-harness.mjs");
  const evaluate = await sourceModuleHarness(new URL("../brain.mjs", import.meta.url));
  const { result: { parseFlags } } = evaluate({}, "({ parseFlags })");
  for (const rawArgs of [
    ["--from", "imessage", "--scheduled-capture", "--__proto__"],
    ["--from", "whatsapp", "--from", "imessage", "--scheduled-capture"],
    ["--from", "imessage", "--scheduled-capture=true"],
    ["--from", "imessage", "--scheduled-capture", "stray"],
  ]) {
    await assert.rejects(() => cmdIngest(f.manifestPath, { ...f.options, flags: parseFlags(rawArgs), rawArgs }), /Scheduled Messages capture accepts only/);
    assert.deepEqual(f.calls, []);
  }
  await f.run(); assert.ok(f.calls.includes("lease")); assert.ok(f.docs.length > 0);
});

test("a failed send reaches the batch decision and never advances", async t => {
  const f = fixture(t); f.add(1); f.setStatus("failed");
  await assert.rejects(f.run);
  assert.ok(f.calls.includes("batch"));
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 0);
  f.setStatus("created"); await f.run();
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 1);
});

test("bounded history audit never consumes the forward page budget", async t => {
  const f = fixture(t);
  for (let row = 1; row <= 260; row++) f.add(row);
  await f.run();
  f.add(261, { text: "Forward capture remains available" });
  const result = await f.run();
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 261);
  assert.equal(result.history, "checking");
  assert.ok(f.docs.some(d => d.content.includes("Forward capture remains available")));
  assert.equal((await f.run()).history, "checking");
  assert.ok(f.receipts.at(-1).refusal_reason);
  assert.equal((await f.run()).history, "verified");
});

test("deleting the latest row and reusing its ROWID never rewinds or loses the new message", async t => {
  const f = fixture(t); f.add(1); f.add(2); await f.run();
  f.db.exec("DELETE FROM message WHERE ROWID = 2");
  const deleted = await f.run();
  assert.ok(deleted.withheld > 0);
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 2);
  f.add(2, { guid: "replacement-row", text: "New purchase after retention -$20.19" });
  const reused = await f.run();
  assert.ok(reused.withheld > 0);
  assert.ok(f.docs.some(d => d.content.includes("New purchase after retention -$20.19")));
});

test("native repair requires the launched scheduler PID, a completed run and the loaded policy", {
  skip: process.platform === "win32" && "Native definition ownership checks require POSIX file permissions",
}, async t => {
  const { buildImessageSchedulerPlan } = await import("../operations/imessage-scheduler.mjs");
  const { renderLaunchAgentPlist } = await import("../operations/drive-scheduler.mjs");
  const { writeImessageCaptureProof } = await import("../operations/imessage-capture-proof.mjs");
  const { mkdirSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  for (const arm of ["healthy", "wrong_pid", "flat_runs", "loaded_policy", "delayed_denied", "no_proof"]) await t.test(arm, async t => {
    const f = fixture(t);
    imessage.saveCaptureState(f.statePath, { version: 1, last_rowid: 1, sessionizer: [] });
    const calls = []; let runs = 7, elapsed = 0, lastExit = 0;
    const native = { platform: "darwin", home: dirname(f.manifestPath), nodePath: process.execPath,
      brainPath: fileURLToPath(new URL("../brain.mjs", import.meta.url)), localTimeZone: "America/Phoenix",
      lockProbeSpawn: () => ({ status: 0 }),
      parseInstalledPlist: () => ({ Label: plan.label, WorkingDirectory: dirname(f.manifestPath), ProgramArguments: plan.programArguments }),
    };
    const plan = buildImessageSchedulerPlan(f.manifestPath, native);
    mkdirSync(dirname(plan.plistPath), { recursive: true, mode: 0o700 });
    writeFileSync(plan.plistPath, renderLaunchAgentPlist(plan, { registrationOnly: true }), { mode: 0o600 });
    native.launchctl = args => {
      calls.push(args[0]);
      if (args[0] === "print-disabled") return { status: 0, stdout: "disabled services = {\n}" };
      if (args[0] === "print") return { status: 0, stdout: `path = ${plan.plistPath}\nstate = not running\nruns = ${runs}\nlast exit code = ${lastExit}\nproperties = ${arm === "loaded_policy" ? "runatload" : "none"}\narguments = {\n${plan.programArguments.join("\n")}\n}\n` };
      if (args[0] === "kickstart") {
        assert.deepEqual(args, ["kickstart", "-p", plan.service]);
        if (arm !== "flat_runs") runs++;
        if (!["delayed_denied", "no_proof"].includes(arm)) writeImessageCaptureProof(f.manifestPath, { complete: true, highWater: 1, accepted: 0, schedulerPid: arm === "wrong_pid" ? 322 : 321 });
        return { status: 0, stdout: "321\n" };
      }
      return { status: 1, stderr: "fixture rejects unexpected mutation" };
    };
    const result = await repairImessageCapture({ platform: "darwin", manifestPath: f.manifestPath,
      manifest: { corpora: { imessage: { enabled: true } } }, native,
      lifecycle: { machineLockRoot: join(dirname(f.manifestPath), "locks"), platform: "darwin" } }, {
      reserve: () => ({ assertOwned() {}, release() {} }),
      sleep: async ms => {
        elapsed += ms;
        if (arm === "delayed_denied" && elapsed === 19_500) {
          lastExit = 1;
          writeImessageCaptureProof(f.manifestPath, { reason: "full_disk_access_denied", schedulerPid: 321 });
        }
      }, now: () => NOW + elapsed,
    });
    assert.ok(calls.includes("print"));
    if (arm === "healthy") { assert.equal(result.status, "quiet"); assert.ok(calls.includes("kickstart")); }
    else if (arm === "delayed_denied") {
      assert.ok(calls.includes("kickstart"), "the native capture launch decision was reached");
      assert.equal(result.reason, "full_disk_access_denied", "a proof arriving after five seconds must still be read");
      assert.equal(elapsed, 19_500);
    } else if (arm === "no_proof") {
      assert.ok(calls.includes("kickstart"), "the timeout follows a real launch decision");
      assert.equal(result.status, "unverified");
      assert.equal(elapsed, 20_000, "a missing proof waits twenty seconds, then stops");
    } else {
      assert.equal(result.status, "unverified");
      assert.ok(calls.includes(arm === "loaded_policy" ? "bootout" : "kickstart"));
    }
  });
});

test("a delegated update registers the next tick after acceptance without relying on the old parent hook", async t => {
  const { sourceModuleHarness } = await import("./helpers/source-module-harness.mjs");
  const evaluate = await sourceModuleHarness(new URL("./daily-refresh-update-production.test.mjs", import.meta.url));
  const { result: { productionHarness, manifestFixture } } = evaluate({ test: () => {} }, "({ productionHarness, manifestFixture })");
  const { cmdUpdate } = await import("../brain.mjs");
  for (const fail of [true, false]) {
    const f = fixture(t);
    const manifest = manifestFixture(); manifest.corpora.imessage = { enabled: true };
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    const h = productionHarness(f.manifestPath, { failStage: () => fail ? "preflight" : null });
    h.options.dailyRefreshOptions.bridgeOptions.spawn = (command, args) => ({ status: 0,
      stdout: command.endsWith("whoami.exe") ? '"fixture","S-1-5-21-100-200-300-1001"\r\n' : '"TaskName","Next Run Time","Status"\r\n'  });
    let registered = 0; const reported = [];
    const options = { ...h.options, platform: "darwin", lifecycleLockHeld: true,
      reportImessageCapture: result => reported.push(result),
      registerImessageCapture: async request => {
        registered++;
        assert.ok(h.events.includes("acceptance"));
        assert.equal(request.manifest.corpora.imessage.enabled, true);
        assert.equal(request.manifestPath, f.manifestPath);
        return { status: "registered", message: "Synthetic registration notice" };
      },
    };
    if (fail) {
      await assert.rejects(() => cmdUpdate(f.manifestPath, options), /fixture preflight refusal/);
      assert.ok(h.events.includes("install-state-preflight"));
      assert.equal(registered, 0);
    } else {
      await cmdUpdate(f.manifestPath, options);
      assert.ok(h.events.includes("acceptance"));
      assert.equal(registered, 1);
      assert.equal(reported[0].status, "registered");
    }
  }
});

test("registration is bounded, preserves explicit pause, and never starts capture under the update lease", async () => {
  const { registerImessageCaptureAfterUpdate } = await import("../operations/imessage-capture-repair.mjs");
  for (const arm of ["missing", "stranded", "paused", "busy", "healthy"]) {
    let current = arm === "missing" ? { enabled: true, installed: false, loaded: false }
      : arm === "stranded" ? { enabled: false, installed: true }
      : arm === "paused" ? { enabled: false, installed: false }
      : { enabled: true, installed: true, loaded: true, exact: true, busy: arm === "busy" };
    const calls = [];
    const result = await registerImessageCaptureAfterUpdate({ platform: "darwin", manifestPath: "unused.json",
      manifest: { corpora: { imessage: { enabled: true } } }, assertOwned: () => calls.push("assert-owned") }, {
      inspect: () => { calls.push("inspect"); return current; },
      install: () => { calls.push("install-registration-only"); current = { enabled: true, installed: true, loaded: true, exact: true }; },
      run: () => assert.fail("registration cannot start capture"), reserve: () => assert.fail("the update already owns the lease"),
    });
    assert.ok(calls.includes("inspect"));
    assert.equal(result.status, { missing: "registered", stranded: "registered", paused: "paused", busy: "pending", healthy: "unchanged" }[arm]);
    assert.equal(calls.filter(c => c === "install-registration-only").length, ["missing", "stranded"].includes(arm) ? 1 : 0);
  }
});

test("Full Disk Access denial names the scheduled helper and the existing owner action", async t => {
  const f = fixture(t); let runs = 0;
  const result = await repairImessageCapture({ platform: "darwin", manifestPath: f.manifestPath,
    manifest: { corpora: { imessage: { enabled: true } } } }, {
    reserve: () => ({ assertOwned() {}, release() {} }), fence: () => null, optedIn: () => true,
    inspect: () => ({ enabled: true, installed: true, loaded: true, exact: true }),
    readWatermark: () => 0, executable: () => "/fixture/node",
    run: () => { runs++; return { reason: "full_disk_access_denied", executable: "/fixture/node" }; },
  });
  assert.equal(runs, 1);
  assert.equal(result.reason, "full_disk_access_denied");
  assert.match(result.message, /Full Disk Access/);
  assert.equal(result.message, 'One switch to turn on: in System Settings > Privacy & Security > Full Disk Access, turn on "Financial Brain Messages". Messages capture then resumes by itself within a minute.');
  f.add(1); assert.equal((await f.repair()).status, "delivered");
});

test("real partial Messages receipts cannot borrow old complete coverage to rate an answer High", async t => {
  const { createProductFixture } = await import("../worker/test/product-contract-fixture.mjs");
  const { coverageGapReport } = await import("../worker/src/lib/store-d1.js");
  const { finalizeDocumentAnswer } = await import("../worker/src/lib/document-answer-reading.js");
  const productRoot = fileURLToPath(new URL("../", import.meta.url));
  const previousFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("network is forbidden in this synthetic probe"); };
  t.after(() => { globalThis.fetch = previousFetch; });
  const parts = ["The monthly rent is USD 2,000.", "Status: signed and current.",
    "Amendments checked through: 2026-11-12.", "Subject: unit 2 lease.", "Measure: rent.",
    "Rate basis: monthly.", "Scale: units.", "Currency: USD.", "Covered dates: 2026-01-01 through 2026-12-31."];
  const docs = [1,2,3].map(n => ({ n, title: "lease", source: `records-${n}`,
    snippet: `[lease] ${parts.join(" ")}`, ts: "2026-11-12T12:00:00Z", date_reliable: true,
    text_source: "native", text_reliable: true, read_complete: true,
    authority: { tier: "T1", rank: 1, eligible: true, authoritative: true },
    lineage: { status: "known", family_tokens: [`independent-${n}`] } }));
  const draft = parts.map(part => `${part.slice(0,-1)} [1][2][3].`).join(" ");
  for (const changed of [false, true]) {
    const f = fixture(t); f.add(1, { text: "Purchase -$12.03" });
    await f.run();
    const worker = await createProductFixture({ productRoot });
    t.after(() => worker.close());
    const headers = { "X-Admin-Key": worker.env.ADMIN_KEY };
    const post = async (path, body) => { const response = await worker.post(path, body, headers); assert.equal(response.status, 200); };
    await post("/api/admin/brain/source-receipt", { ...f.receipts[0], run_id: "initial", started_at: "2026-11-20T11:00:00Z" });
    await post("/api/admin/brain/ingest/batch", { docs: f.docs });
    await post("/api/admin/brain/source-receipt", { ...f.receipts.at(-1), run_id: "initial", started_at: "2026-11-20T11:00:00Z", completed_at: "2026-11-20T11:01:00Z" });
    assert.ok(worker.first("SELECT last_complete_sweep_at FROM sources WHERE name='imessage'").last_complete_sweep_at);
    assert.equal(worker.first("SELECT COUNT(*) AS n FROM documents WHERE source='imessage'").n, 1);
    if (changed) f.db.exec("UPDATE message SET text = 'Edited purchase -$20.19' WHERE ROWID = 1");
    const oldCount = f.docs.length;
    f.add(2, { text: "A newer valid message" }); await f.run();
    await post("/api/admin/brain/ingest/batch", { docs: f.docs.slice(oldCount) });
    await post("/api/admin/brain/source-receipt", { ...f.receipts.at(-1), run_id: "next", started_at: "2026-11-20T11:02:00Z", completed_at: "2026-11-20T11:03:00Z" });
    // A later quiet local check must stay current without erasing history holds.
    await f.run();
    await post("/api/admin/brain/source-receipt", { ...f.receipts.at(-1), run_id: "quiet", started_at: "2026-11-20T11:04:00Z", completed_at: "2026-11-20T11:05:00Z" });
    const registry = worker.first("SELECT last_ingest_at, stale_reason FROM sources WHERE name='imessage'");
    assert.equal(registry.last_ingest_at, "2026-11-20T11:05:00.000Z");
    assert.equal(registry.stale_reason, null);
    worker.raw("UPDATE sources SET expected_refresh_seconds=86400 WHERE name='imessage'");
    const coverage = await coverageGapReport(worker.env, { now: NOW, allowedSources: ["imessage"] });
    assert.equal(coverage.unavailable, false);
    const answer = finalizeDocumentAnswer({ question: "What is the monthly rent under unit 2 lease for March 2026?",
      draft, docs, approvedDocs: docs, checks: [{ supported: true, complete: true, evidence: [1,2,3] }],
      gaps: coverage.gaps, searchComplete: true, asOf: "2026-11-12" });
    assert.ok(worker.seen.sql.some(sql => sql.includes("SELECT docs_refused, docs_failed, refusal_reason, metrics_version")));
    t.diagnostic(JSON.stringify({ changed_history: changed, percent: answer.confidence.percent, gaps: coverage.gaps.map(gap => gap.type) }));
    assert.equal(answer.answer_contract.provenance.checked_records, 3);
    assert.match(answer.answer, /2,000/);
    assert.match(answer.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    if (changed) {
      assert.ok(coverage.gaps.some(gap => gap.type === "history_unproven"));
      assert.ok(answer.confidence.percent < 90);
      assert.ok(answer.confidence.missing.length > 0);
    } else {
      assert.deepEqual(coverage.gaps, []);
      assert.ok(answer.confidence.percent >= 90, JSON.stringify({ percent: answer.confidence.percent, basis: answer.confidence.basis, proof: answer.answer_contract.provenance }));
    }
  }
});

test("legacy anchor evidence is preserved and local replay cannot certify old remote session families", async t => {
  const { createHash } = await import("node:crypto");
  const f = fixture(t);
  for (const row of [1,2,3,4]) f.add(row);
  const anchor = { rowid: 3, digest: createHash("sha256").update("row-3").digest("hex") };
  imessage.saveCaptureState(f.statePath, { version: 1, last_rowid: 3, anchor, sessionizer: [] });
  const result = await f.run();
  assert.equal(result.history, "legacy_unverified");
  assert.ok(f.docs.length > 0);
  assert.deepEqual(imessage.loadCaptureState(f.statePath).legacy_checkpoint, { last_rowid: 3, anchor });
});

test("a local replay preserves uncertainty about previously stored remote session families", async t => {
  const fresh = fixture(t); fresh.add(1); await fresh.run();
  assert.equal(fresh.receipts.at(-1).complete_sweep, true);
  const count = fresh.docs.length;
  await fresh.manual({ reset: true });
  assert.ok(fresh.docs.length > count);
  assert.equal(fresh.receipts.at(-1).complete_sweep, false);
  assert.ok(fresh.receipts.at(-1).refusal_reason);
});

test("a dangling chat join cannot hide the one real chat attribution", async t => {
  const f = fixture(t); f.add(1, { chats: [0,1] });
  await f.run();
  assert.ok(f.docs.length > 0);
  assert.equal(f.docs[0].metadata.thread_id, "thread-a");
});

test('queued open conversation cannot certify the older figure High; delivered text restores High', async t => {
  const { createProductFixture } = await import(new URL('../worker/test/product-contract-fixture.mjs', import.meta.url));
  const { coverageGapReport } = await import(new URL('../worker/src/lib/store-d1.js', import.meta.url));
  const { finalizeDocumentAnswer } = await import(new URL('../worker/src/lib/document-answer-reading.js', import.meta.url));
  const root = new URL('../', import.meta.url);
  const f = fixture(t);
  f.add(1, { text: 'The signed unit 2 lease sets monthly rent at USD 2,000 for March 2026.' });
  await f.run();
  const worker = await createProductFixture({ productRoot: fileURLToPath(root) });
  t.after(() => worker.close());
  const headers = { 'X-Admin-Key': worker.env.ADMIN_KEY };
  const post = async (path, body) => {
    const response = await worker.post(path, body, headers);
    assert.equal(response.status, 200);
  };
  const stamp = offset => new Date(NOW + offset).toISOString();
  const receipt = (id, start, end) => post('/api/admin/brain/source-receipt', {
    ...f.receipts.at(-1), run_id: id, started_at: stamp(start), completed_at: stamp(end),
  });
  await receipt('initial', -20_000, -15_000);
  await post('/api/admin/brain/ingest/batch', { docs: f.docs });
  await receipt('initial', -20_000, -15_000);
  worker.raw("UPDATE sources SET expected_refresh_seconds=60 WHERE name='imessage'");
  assert.ok(worker.first("SELECT last_complete_sweep_at FROM sources WHERE name='imessage'").last_complete_sweep_at);
  const answer = async (amount, asOf, now) => {
    const parts = [`The monthly rent is USD ${amount}.`, 'Status: signed and current.',
      `Amendments checked through: ${asOf}.`, 'Subject: unit 2 lease.', 'Measure: rent.',
      'Rate basis: monthly.', 'Scale: units.', 'Currency: USD.',
      'Covered dates: 2026-01-01 through 2026-12-31.'];
    const docs = [1, 2, 3].map(n => ({ n, title: 'lease', source: `records-${n}`,
      snippet: `[lease] ${parts.join(' ')}`, ts: `${asOf}T12:00:00Z`, date_reliable: true,
      text_source: 'native', text_reliable: true, read_complete: true,
      authority: { tier: 'T1', rank: 1, eligible: true, authoritative: true },
      lineage: { status: 'known', family_tokens: [`independent-${n}`] } }));
    const before = worker.seen.sql.length;
    const coverage = await coverageGapReport(worker.env, { now, allowedSources: ['imessage'] });
    assert.ok(worker.seen.sql.length > before, 'the real source coverage decision was reached');
    assert.equal(coverage.unavailable, false);
    const result = finalizeDocumentAnswer({
      question: 'What is the monthly rent under unit 2 lease for March 2026?',
      draft: parts.map(part => `${part.slice(0, -1)} [1][2][3].`).join(' '), docs,
      approvedDocs: docs, checks: [{ supported: true, complete: true, evidence: [1, 2, 3] }],
      gaps: coverage.gaps, searchComplete: true, asOf,
    });
    return { result, coverage };
  };
  const clean = await answer('2,000', '2026-11-12', NOW);
  assert.ok(clean.result.confidence.percent >= 90, 'the fully delivered control remains High');
  assert.match(clean.result.answer, /2,000/);

  // A signed retrospective amendment is present locally but its conversation
  // has not been delivered. Earlier source-completeness cannot certify the old
  // figure against this known pending evidence.
  f.add(2, { text: 'Signed amendment: unit 2 monthly rent for March 2026 is USD 3,000.',
    date: (NOW - 60_000 - Date.UTC(2001, 0, 1)) * 1e6 });
  const open = await f.run();
  assert.equal(open.open, 1);
  assert.equal(f.receipts.at(-1).sessions_open, 1);
  assert.equal(f.receipts.at(-1).docs_refused, 0);
  assert.equal(f.receipts.at(-1).refusal_reason, undefined);
  assert.equal((await f.repair()).status, 'quiet', 'waiting is normal capture, not a repair refusal');
  assert.ok(f.calls.includes('scheduled'));
  assert.ok(f.calls.includes('lease'));
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 2);
  assert.equal(f.docs.length, 1, 'the new amendment is saved locally but not submitted');
  await receipt('open', -10_000, -8_000);
  assert.equal((await f.run()).open, 1);
  await receipt('quiet-open', -4_000, -1_000);
  assert.equal(worker.first("SELECT COUNT(*) AS n FROM documents WHERE source='imessage'").n, 1);
  const pending = await answer('2,000', '2026-11-12', NOW);
  t.diagnostic(JSON.stringify({ stage: 'open_pending', percent: pending.result.confidence.percent,
    gaps: pending.coverage.gaps.map(gap => gap.type),
    registry: worker.first("SELECT last_ingest_at, stale_reason FROM sources WHERE name='imessage'") }));
  assert.match(pending.result.answer, /2,000/, 'the best available supported answer stays available');
  assert.ok(pending.result.confidence.percent < 90,
    'the older USD 2,000 figure cannot be High while the queued amendment changes it to USD 3,000');
  assert.ok(pending.result.confidence.missing.length > 0);
  assert.match(pending.result.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.equal(pending.result.answer_contract.provenance.checked_records, 3);
  assert.ok(pending.coverage.gaps.some(gap => gap.type === 'coverage_stale' && /open conversations/.test(gap.detail)));
  assert.equal(worker.first("SELECT stale_reason FROM sources WHERE name='imessage'").stale_reason, 'IMESSAGE_OPEN_CONVERSATIONS');

  // No source row is edited to make this pass. Advancing the injected clock
  // closes the conversation normally, and the original queued text delivers.
  const later = NOW + 7 * 3600_000;
  f.options.imessage.captureOnce = options => imessage.captureOnce({ ...options, now: () => later });
  assert.equal((await f.run()).open, 0);
  assert.ok(f.docs.length > 1);
  await post('/api/admin/brain/ingest/batch', { docs: f.docs.slice(1) });
  await receipt('settled', 7 * 3600_000 - 4_000, 7 * 3600_000 - 1_000);
  const settled = await answer('3,000', '2026-11-20', later);
  t.diagnostic(JSON.stringify({ stage: 'delivered', percent: settled.result.confidence.percent,
    gaps: settled.coverage.gaps.map(gap => gap.type) }));
  assert.match(settled.result.answer, /3,000/);
  assert.ok(settled.result.confidence.percent >= 90, 'delivered complete evidence restores High');
  assert.equal(worker.first("SELECT stale_reason FROM sources WHERE name='imessage'").stale_reason, null);
  assert.equal(f.receipts.at(-1).sessions_open, 0);
  assert.match(f.docs.at(-1).content, /3,000/, 'the queued correction itself was delivered');
});


test('pending Messages counts are measured, source-scoped, and clear only after delivery', async t => {
  const { createProductFixture } = await import('../worker/test/product-contract-fixture.mjs');
  const worker = await createProductFixture({ productRoot: fileURLToPath(new URL('../', import.meta.url)) });
  t.after(() => worker.close());
  const body = { source: 'imessage', kind: 'imessage', status: 'ready', run_id: 'pending-control',
    started_at: '2026-11-20T11:59:00Z', completed_at: '2026-11-20T12:00:00Z',
    docs_refused: 0, docs_failed: 0, docs_added: 0, docs_updated: 0, docs_unchanged: 0,
    files_seen: 0, walk_complete: true, provider_check_complete: true, sessions_open: 1 };
  const post = receipt => worker.post('/api/admin/brain/source-receipt', receipt,
    { 'X-Admin-Key': worker.env.ADMIN_KEY });
  for (const change of [{ sessions_open: -1 }, { sessions_open: '1' },
    { sessions_open: Number.MAX_SAFE_INTEGER + 1 }, { sessions_open: null },
    { kind: 'drive' }, { status: 'indexing' }, { run_id: '' }, { docs_failed: undefined }]) {
    const response = await post({ ...body, ...change });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /sessions_open requires/, 'the pending-count decision was reached');
    assert.equal(worker.first('SELECT COUNT(*) AS n FROM sources').n, 0);
    assert.equal(worker.first('SELECT COUNT(*) AS n FROM sync_runs').n, 0);
  }
  assert.equal((await post(body)).status, 200, 'the valid measured control is accepted');
  assert.equal(worker.first("SELECT stale_reason FROM sources WHERE name='imessage'").stale_reason,
    'IMESSAGE_OPEN_CONVERSATIONS');
  assert.equal(worker.first("SELECT docs_refused FROM sync_runs WHERE run_id='pending-control'").docs_refused, 0);
  assert.equal((await post({ ...body, status: 'indexing', run_id: 'legacy-control', sessions_open: undefined })).status, 200);
  assert.equal((await post({ ...body, run_id: 'legacy-control', sessions_open: undefined })).status, 200);
  assert.equal(worker.first("SELECT stale_reason FROM sources WHERE name='imessage'").stale_reason,
    'IMESSAGE_OPEN_CONVERSATIONS', 'an older producer with no pending count cannot certify delivery');
  assert.equal((await post({ ...body, run_id: 'delivered-control', sessions_open: 0 })).status, 200);
  assert.equal(worker.first("SELECT stale_reason FROM sources WHERE name='imessage'").stale_reason, null);
});

test('bounded forward capture cannot certify an older figure High while a later correction is unread', async t => {
  const { createProductFixture } = await import(new URL('../worker/test/product-contract-fixture.mjs', import.meta.url));
  const { coverageGapReport } = await import(new URL('../worker/src/lib/store-d1.js', import.meta.url));
  const { finalizeDocumentAnswer } = await import(new URL('../worker/src/lib/document-answer-reading.js', import.meta.url));
  const root = new URL('../', import.meta.url);
  const f = fixture(t);
  f.add(1, { text: 'The signed unit 2 lease sets monthly rent at USD 2,000 for March 2026.' });
  await f.run();
  const worker = await createProductFixture({ productRoot: fileURLToPath(root) });
  t.after(() => worker.close());
  const headers = { 'X-Admin-Key': worker.env.ADMIN_KEY };
  const post = async (path, body) => {
    const response = await worker.post(path, body, headers);
    assert.equal(response.status, 200);
  };
  const stamp = offset => new Date(NOW + offset).toISOString();
  const receipt = (id, start, end) => post('/api/admin/brain/source-receipt', {
    ...f.receipts.at(-1), run_id: id, started_at: stamp(start), completed_at: stamp(end),
  });
  await receipt('initial', -20_000, -15_000);
  await post('/api/admin/brain/ingest/batch', { docs: f.docs });
  await receipt('initial', -20_000, -15_000);
  worker.raw("UPDATE sources SET expected_refresh_seconds=60 WHERE name='imessage'");
  assert.ok(worker.first("SELECT last_complete_sweep_at FROM sources WHERE name='imessage'").last_complete_sweep_at);
  const answer = async (amount, asOf, now) => {
    const parts = [`The monthly rent is USD ${amount}.`, 'Status: signed and current.',
      `Amendments checked through: ${asOf}.`, 'Subject: unit 2 lease.', 'Measure: rent.',
      'Rate basis: monthly.', 'Scale: units.', 'Currency: USD.',
      'Covered dates: 2026-01-01 through 2026-12-31.'];
    const docs = [1, 2, 3].map(n => ({ n, title: 'lease', source: `records-${n}`,
      snippet: `[lease] ${parts.join(' ')}`, ts: `${asOf}T12:00:00Z`, date_reliable: true,
      text_source: 'native', text_reliable: true, read_complete: true,
      authority: { tier: 'T1', rank: 1, eligible: true, authoritative: true },
      lineage: { status: 'known', family_tokens: [`independent-${n}`] } }));
    const before = worker.seen.sql.length;
    const coverage = await coverageGapReport(worker.env, { now, allowedSources: ['imessage'] });
    assert.ok(worker.seen.sql.length > before, 'the real source coverage decision was reached');
    assert.equal(coverage.unavailable, false);
    const result = finalizeDocumentAnswer({
      question: 'What is the monthly rent under unit 2 lease for March 2026?',
      draft: parts.map(part => `${part.slice(0, -1)} [1][2][3].`).join(' '), docs,
      approvedDocs: docs, checks: [{ supported: true, complete: true, evidence: [1, 2, 3] }],
      gaps: coverage.gaps, searchComplete: true, asOf,
    });
    return { result, coverage };
  };
  const clean = await answer('2,000', '2026-11-12', NOW);
  assert.ok(clean.result.confidence.percent >= 90, 'the fully delivered control remains High');
  assert.match(clean.result.answer, /2,000/);

  // Narrow only the injected page-size dependency. Production uses 5000;
  // the same real CLI/SQLite path must retain the incomplete-walk evidence.
  const sentBefore = f.docs.length;
  f.add(2, { text: 'A routine inspection note without a rent change.',
    date: (NOW - 4 * 86400_000 - Date.UTC(2001, 0, 1)) * 1e6 });
  f.add(3, { text: 'Signed amendment: unit 2 monthly rent for March 2026 is USD 3,000.',
    date: (NOW - 3 * 86400_000 - Date.UTC(2001, 0, 1)) * 1e6 });
  f.options.imessage.IMESSAGE_PAGE_SIZE = 1;
  await f.run();
  assert.equal(f.receipts.at(-1).walk_complete, false);
  assert.equal(f.receipts.at(-1).provider_check_complete, false);
  assert.equal(f.receipts.at(-1).sessions_open, 0);
  assert.equal(f.receipts.at(-1).docs_refused, 0);
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 2);
  assert.ok(f.calls.includes('lease'));
  assert.ok(f.docs.length > sentBefore);
  assert.ok(!f.docs.slice(sentBefore).some(doc => /3,000/.test(doc.content)));
  await post('/api/admin/brain/ingest/batch', { docs: f.docs.slice(sentBefore) });
  await receipt('bounded', -4_000, -1_000);
  assert.equal(worker.first("SELECT COUNT(*) AS n FROM documents WHERE source='imessage'").n, 2);
  const pending = await answer('2,000', '2026-11-12', NOW);
  t.diagnostic(JSON.stringify({ stage: 'bounded_pending', percent: pending.result.confidence.percent,
    gaps: pending.coverage.gaps.map(gap => gap.type),
    registry: worker.first("SELECT last_ingest_at, stale_reason FROM sources WHERE name='imessage'") }));
  assert.match(pending.result.answer, /2,000/, 'the best available supported answer stays available');
  assert.ok(pending.result.confidence.percent < 90,
    'the older USD 2,000 figure cannot be High while the unread amendment changes it to USD 3,000');
  assert.ok(pending.result.confidence.missing.length > 0);
  assert.match(pending.result.answer, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.equal(pending.result.answer_contract.provenance.checked_records, 3);
  assert.ok(pending.coverage.gaps.some(gap => gap.type === 'coverage_stale' && /local walk/.test(gap.detail)));

  const sentAtBound = f.docs.length;
  f.options.imessage.IMESSAGE_PAGE_SIZE = imessage.IMESSAGE_PAGE_SIZE;
  await f.run();
  assert.equal(imessage.loadCaptureState(f.statePath).last_rowid, 3);
  assert.equal(f.receipts.at(-1).walk_complete, true);
  assert.equal(f.receipts.at(-1).provider_check_complete, true);
  assert.equal(f.receipts.at(-1).sessions_open, 0);
  assert.ok(f.docs.slice(sentAtBound).some(doc => /3,000/.test(doc.content)));
  await post('/api/admin/brain/ingest/batch', { docs: f.docs.slice(sentAtBound) });
  await receipt('caught-up', -900, -100);
  const settled = await answer('3,000', '2026-11-20', NOW);
  t.diagnostic(JSON.stringify({ stage: 'delivered', percent: settled.result.confidence.percent,
    gaps: settled.coverage.gaps.map(gap => gap.type) }));
  assert.match(settled.result.answer, /3,000/);
  assert.ok(settled.result.confidence.percent >= 90, 'delivered complete evidence restores High');
});
