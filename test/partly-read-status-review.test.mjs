// A file that is stored although part of it was not read: the owner's status
// names it every day, the source is up to date all the same, and the day is
// done. Made-up files only.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cmdIngestLocal, cmdLoad, credentialScannerFingerprint } from "../brain.mjs";
import * as ingest from "../ingest/run.mjs";
import { dailySlotCovered } from "../operations/daily-catchup.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import worker from "../worker/src/index.js";
import { projectSourceFreshness } from "../worker/src/lib/source-inventory-merge.js";
import { coverageGapReport, freshnessReport, sourceInventory } from "../worker/src/lib/store-d1.js";
import { unreadInputsOwnerCopy } from "../worker/src/lib/unread-inputs.js";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";

const DAY = 86_400_000;
globalThis.fetch = () => assert.fail("unmocked network");

const doc = (rel, hash, extra = {}, metadata = {}) => ({ hash, ...extra,
  envelope: { source_type: "fixture", source_id: rel, title: rel, content: "A made-up readable record.", metadata } });
const scan = (unreadable) => doc("scan.pdf", unreadable ? "scan-v1" : "scan-v2", { observation: { state: "ocr_partial", page_count: 3, page_count_authoritative: true } },
  { ocr: { text_source: unreadable ? "ocr_partial" : "ocr", pages_total: 3, pages_read: 3 - unreadable, pages_blank: 0, pages_unreadable: unreadable,
    per_page: [1, 2, 3].map((page) => ({ page, status: page === 2 && unreadable ? "unreadable" : "read", unreadable_marks: 0 })) } });

function brain(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2032-01-05T12:00:00.000Z") });
  t.mock.method(console, "log", () => {}); t.mock.method(console, "warn", () => {});
  const store = ingestPlanStore(); t.after(() => store.db.close());
  const env = { ...store.env, ADMIN_KEY: "fixture-only", SESSION_SIGNING_KEY: "fixture-session" };
  const receipt = async (body) => {
    const response = await worker.fetch(new Request("https://fixture.invalid/api/admin/brain/source-receipt", { method: "POST",
      headers: { "Content-Type": "application/json", "X-Admin-Key": env.ADMIN_KEY }, body: JSON.stringify(body) }), env, { waitUntil() {} });
    assert.equal(response.status, 200, await response.text());
  };
  // What the owner's page says about this source, and whether today's check is done.
  const seen = async (name) => {
    store.db.exec("UPDATE sources SET expected_refresh_seconds=86400");
    const now = Date.now();
    const row = projectSourceFreshness((await sourceInventory(env, { now })).rows).find((x) => x.name === name);
    return { line: (await freshnessReport(env, { now })).sources.find((x) => x.name === name).owner_status,
      done: dailySlotCovered(name, { ...row.receipt, kind: row.kind, state: row.freshness.state }, now - 60_000, now) };
  };
  return { store, env, receipt, seen };
}

async function folder(t, answers) {
  const { store, env, receipt, seen } = brain(t);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "partly-read-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "source"), manifest = join(root, "brain.manifest.json");
  mkdirSync(path);
  writeFileSync(manifest, JSON.stringify({ brain: { domain: "fixture.invalid" }, client: { slug: "fixture" }, safety: { ocr: { enabled: false } },
    corpora: { upload: { enabled: true, folders: [{ path, source: "fixture" }] } } }));
  const state = { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: credentialScannerFingerprint() };
  const f = { state, prepared: [], sent: [], answers, version: {} };
  const options = {
    withSourceIngestLock: async (_o, run) => run({ assertOwned() {} }),
    ingestLib: async () => ({ ...ingest, loadState: () => structuredClone(state), saveState: (_p, next) => { for (const k of Object.keys(state)) delete state[k]; Object.assign(state, structuredClone(next)); },
      walk: () => ({ files: Object.keys(f.answers).map((rel) => ({ rel, name: rel, size: 100, version: f.version[rel] || "v1" })), skipped: [], complete: true }),
      prepare: async ({ rel }) => { f.prepared.push(rel); return structuredClone(f.answers[rel]); } }),
    resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => env.ADMIN_KEY,
    postSourceReceipt: (_b, _k, body) => receipt(body),
    listStoredSourceFamilies: async () => store.uids(), removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime",
    reportBacklog: async () => {}, sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) { f.sent.push(item.envelope.source_id); onResult(item, { status: "created" }); }
      return { created: groups.flat().length, updated: 0, unchanged: 0, refused: 0, failed: 0 };
    },
  };
  const plan = { ready: true, enabled: true, identity: { id: "fixture" }, manifest_path: manifest,
    sources: [{ key: "upload", source_names: ["fixture"], run_key: "upload", class: "machine-pull", owner: "daily-task", status: "ready" }] };
  f.day = async () => {
    f.prepared.length = f.sent.length = 0;
    const result = await runDailyRefresh({ plan, home: root, now: () => new Date(), acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: () => cmdLoad(manifest, { flags: { only: "upload" }, lifecycleLockHeld: true, allowPartialRefresh: true, log() {},
        commands: { ingestLocal: (m, p, flags) => cmdIngestLocal(m, p, flags, options) } }),
      readFreshness: async () => {
        const [row] = projectSourceFreshness((await sourceInventory(env, { now: Date.now() })).rows);
        return row ? { fixture: { ...row.receipt, kind: row.kind, state: row.freshness.state } } : {};
      } });
    const owner = await seen("fixture");
    t.mock.timers.tick(DAY);
    const run = (await sourceInventory(env, { now: Date.now() })).rows[0].receipt.latest_run;
    const remarks = (await coverageGapReport(env)).gaps.map((gap) => gap.reason_code || gap.type);
    return { source: result.sources[0], ...owner, remarks, status: unreadInputsOwnerCopy(run.unread_inputs), refused: run.docs_refused, failed: run.docs_failed };
  };
  return f;
}

test("a partly read scan stays in the owner's status, and no day fails because of it", async (t) => {
  const f = await folder(t, { "good.txt": doc("good.txt", "good"), "scan.pdf": scan(1) });
  for (let day = 0; day < 3; day++) {
    const got = await f.day();
    assert.match(got.status || "nothing said", /^1 file could not be fully read: 1 partly read\.$/, `day ${day}`);
    assert.equal(got.line.tier + ": " + got.line.sentence, "ok: Saved files is up to date. 1 file could not be fully read: 1 partly read.");
    assert.equal(got.source.status, "complete", got.source.reason);
    assert.equal(got.done, true, "the catch-up does not load the folder again today");
    assert.equal(got.source.freshness_advanced, true);
    assert.equal(got.refused + got.failed, 0);
    assert.equal(f.prepared.includes("scan.pdf"), day === 0, "an unchanged file is not read again every day");
    assert.equal(f.sent.includes("scan.pdf"), day === 0);
    assert.deepEqual(got.remarks, [], "answers from the other files are as sure as before");
  }
  f.answers["scan.pdf"] = scan(0); f.version["scan.pdf"] = "v2";
  const got = await f.day();
  assert.deepEqual(f.sent, ["scan.pdf"]);
  assert.equal(got.status, null, "a better copy clears the notice");
});

test("a mail whose attachment was not read is named and does not fail the folder", async (t) => {
  const f = await folder(t, { "good.txt": doc("good.txt", "good"), "mail.eml": doc("mail.eml", "mail", { unread: { reason: "attachment", attachments: 1 }, incomplete: true }) });
  for (let day = 0; day < 2; day++) {
    const got = await f.day();
    assert.match(got.status, /1 emails with unread attachments/);
    assert.ok(got.remarks.includes("unread_inputs"), "a whole unread attachment still goes with every answer");
    assert.equal(got.line.tier, "ok", got.line.sentence);
    assert.equal(got.source.status, "complete", got.source.reason);
    assert.equal(got.source.freshness_advanced, true);
  }
});

test("beside a partly read file, files set aside for a known reason are still accepted", async (t) => {
  const f = await folder(t, { "good.txt": doc("good.txt", "good"), "scan.pdf": scan(1),
    "fax.pdf": { hash: "fax", observation: { state: "scan_only_ocr_needed" }, skip: { path: "fax.pdf", reason: "no text layer" } } });
  for (let day = 0; day < 2; day++) {
    const got = await f.day();
    assert.match(got.status, /^2 files could not be fully read: 1 scans, 1 partly read\.$/);
    assert.equal(got.source.status, "complete", got.source.reason);
    assert.equal(got.source.freshness_advanced, true);
  }
});

test("a newer copy that cannot be stored is not covered by the older one", async (t) => {
  const f = await folder(t, { "good.txt": doc("good.txt", "good"), "scan.pdf": scan(0) });
  await f.day();
  f.version["scan.pdf"] = "v9";
  f.answers["scan.pdf"] = { hash: "newer", observation: { state: "ocr_partial" }, skip: { path: "scan.pdf", reason: "the reading was not usable" } };
  await f.day();
  const got = await f.day();
  assert.equal(got.refused, 1, "the file is still counted as not loaded");
  assert.equal(got.source.status, "failed");
});

test("a changed credential check is finished once, not repeated every day", async (t) => {
  const f = await folder(t, { "good.txt": doc("good.txt", "good"), "scan.pdf": scan(1) });
  await f.day();
  f.state.credential_scanner_fingerprint = "older-check";
  await f.day();
  assert.deepEqual([...f.sent].sort(), ["good.txt", "scan.pdf"]);
  await f.day();
  assert.deepEqual(f.sent, []);
});

test("Drive or email with one partly read scan is up to date; a refused file needs a look, and a waiting one is named", async (t) => {
  const b = brain(t);
  const check = async (day, run, kind = "drive") => {
    t.mock.timers.tick(DAY);
    const start = new Date(Date.now() - 1000).toISOString();
    await b.receipt({ source: kind, kind, status: "ready", run_id: `sync_${String(day).padStart(32, "0")}`, lane: "incremental", started_at: start,
      completed_at: new Date().toISOString(), walk_complete: true, complete_sweep: false, provider_check_complete: true, files_seen: 1,
      docs_added: 0, docs_updated: 0, docs_unchanged: 1, docs_refused: 0, docs_failed: 0, ...run });
    return b.seen(kind);
  };
  const partly = { version: 1, count: 1, reasons: { partial: 1 }, retrying: 0, review: 1 };
  const got = await check(1, { unread_inputs: partly });
  assert.equal(got.line.tier + ": " + got.line.sentence, "ok: Google Drive is up to date. 1 file could not be fully read: 1 partly read.");
  assert.equal(got.done, true);
  const mail = await check(1, { unread_inputs: { ...partly, reasons: { attachment: 1 } } }, "imap");
  assert.equal(mail.line.tier + ": " + mail.line.sentence, "ok: Email is up to date. 1 file could not be fully read: 1 emails with unread attachments.");
  const refused = await check(2, { unread_inputs: partly, docs_refused: 1 });
  assert.equal(refused.line.tier + ": " + refused.line.sentence, 'needs_you: Google Drive is up to date. 1 file could not be fully read: 1 partly read. 1 file was refused in the last check. Say "Help with my Brain" in Claude.');
  assert.equal(refused.done, false);
  const waiting = await check(3, { unread_inputs: { version: 1, count: 2, reasons: { timeout: 1, partial: 1 }, retrying: 1, review: 1 } });
  // The file is named, and the next run tries it again. That is a remark on the source and no reason to call for help.
  assert.equal(waiting.line.tier + ": " + waiting.line.sentence, "ok: Google Drive is up to date. 2 files could not be fully read: 1 timed out, 1 partly read.");
  assert.equal(waiting.done, false);
});

test("an unfinished folder walk cannot clear a partial-file gap", async (t) => {
  const b = brain(t);
  await b.receipt({ source: "fixture", kind: "upload", status: "ready", run_id: "sync_" + "8".repeat(32),
    lane: "manual", started_at: new Date(Date.now() - 1000).toISOString(), completed_at: new Date().toISOString(),
    walk_complete: false, complete_sweep: false, files_seen: 1, docs_added: 1, docs_updated: 0,
    docs_unchanged: 0, docs_refused: 0, docs_failed: 0,
    unread_inputs: { version: 1, count: 1, reasons: { partial: 1 }, retrying: 0, review: 1 } });
  assert.equal((await b.seen("fixture")).done, false);
  assert.ok((await coverageGapReport(b.env)).gaps.some(gap => gap.reason_code === "unread_inputs"));
});
