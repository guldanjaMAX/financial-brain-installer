import { parseProviderWithheldReason } from '../worker/src/lib/source-receipt.js';
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdIngestRemote, cmdLoad, credentialScannerFingerprint, dailyFreshnessRows, describeLoadResult } from "../brain.mjs";
import { planDailyRefresh } from "../operations/daily-refresh-plan.mjs";
import { recordUnreadInput } from "../ingest/unread-inputs.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { dailyObservationStatus, observeDailyRun, renderDailyObservation } from "../operations/daily-refresh-observation.mjs";
import * as drive from "../connectors/google-drive.mjs";
import { renderDriveIncrementalStatus, verifyDriveIncrementalWorker } from "../operations/drive-incremental.mjs";
import { scanPdf, textPdf } from "./fixtures/scan-pdf.mjs";
import { batchStream, splitOversized, prefetch, loadState as realLoadState, saveState as realSaveState } from "../ingest/run.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { ownerSourceStatus } from "../worker/src/lib/owner-source-status.js";

globalThis.fetch = async () => { throw new Error("unexpected network attempt"); };
const stamp = "2026-11-01T00:00:00.000Z";
const content = "The owner reviewed this synthetic project record and approved the next scheduled review. This document records the decision and supporting evidence for the plan.";
const file = (id, parent = "reviewed", extra = {}) => ({ id, name: `${id}.txt`,
  mimeType: "text/plain", parents: [parent], size: String(content.length), modifiedTime: stamp, ...extra });
const folder = (id, parent) => ({ id, name: id, mimeType: drive.FOLDER_MIME, parents: parent ? [parent] : [] });

function harness({ state = {}, pages = {}, entries = [], fault = null, compactSaves = false, readMedia = () => content } = {}) {
  state = { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: credentialScannerFingerprint(true), ...state };
  const calls = [], sent = [], receipts = [], saves = [];
  const byId = new Map([folder("reviewed", "account-root"), folder("account-root"),
    ...Object.values(pages).flatMap((page) => (page.changes || []).map((change) => change.file).filter(Boolean)),
    ...entries].map((f) => [f.id, f]));
  const opts = { attempts: 1, fetchImpl: async (input) => {
    const url = new URL(input), id = decodeURIComponent(url.pathname.split("/").at(-1));
    const page = url.searchParams.get("pageToken");
    calls.push({ id, page, size: url.searchParams.get("pageSize"), fields: url.searchParams.get("fields"), media: url.searchParams.get("alt") === "media" });
    if (fault?.(url)) throw new Error("synthetic transport interruption");
    if (id === "startPageToken") return Response.json({ startPageToken: "seed-page" });
    if (id === "changes") { assert.ok(pages[page], "unexpected change page"); return Response.json(pages[page]); }
    assert.notEqual(id, "files", "incremental ingest must never list the corpus");
    if (url.searchParams.get("alt") === "media") return new Response(readMedia(id));
    assert.ok(byId.has(id === "root" ? "account-root" : id), "unexpected metadata lookup");
    return Response.json(byId.get(id === "root" ? "account-root" : id));
  } };
  const connector = new Proxy(drive, { get(target, name) {
    if (name === "listFolderPage") return undefined; // These fixtures exercise change-feed and recovery paths.
    if (name === "startPageToken") return get => target[name](get, opts);
    if (name === "getFileMetadata") return (get, id, config) => target[name](get, id, { ...opts, ...config });
    if (name === "listChanges") return (get, page) => target[name](get, page, opts);
    if (name === "listChangePage") return (get, page, config) => target[name](get, page, { ...config, ...opts });
    if (name === "changeScope") return (get, f, config) => target[name](get, f, { ...config, opts });
    if (name === "toEnvelope") return (get, f, config) => drive.toEnvelope(get, f, config, opts);
    if (name === "listRootedFiles") return async function* () { calls.push({ id: "full-walk" }); throw new Error("full walk reached"); };
    return target[name];
  } });
  const options = {
    verifyDriveIncrementalWorker: async () => {},
    readDriveFamily: async () => true,
    readCurrentIngestParts: async ({envelopes,proof}) => ({parts:envelopes || proof.parts,
      database:{instance:'1'.repeat(32),nonce:'2'.repeat(32),generation:1}}),
    drive: connector, getAccessToken: async () => randomBytes(16).toString("hex"),
    resolveBaseUrl: async () => "https://owner.invalid", resolveAdminKey: () => readFileSync(fixtureKeyPath, "utf8"),
    withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
    ingestLib: async () => ({ batchStream, splitOversized, prefetch, loadState: () => state,
      saveState: (_path, value) => saves.push(structuredClone(compactSaves
        ? { sync_token: value.sync_token, drive_change_page: value.drive_change_page && { offset: value.drive_change_page.offset } }
        : value)) }),
    sendBatches: async ({ groups, onResult }) => {
      const tally = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0 };
      for (const item of groups.flat()) { sent.push(item.envelope); tally.created++; onResult?.(item, { status: "created" }); }
      return tally;
    },
    listStoredSourceFamilies: async () => { throw new Error("corpus inventory reached"); },
    applyDriveRemovals: async () => { throw new Error("automatic removal reached"); },
    reconcileDocumentFamilies: async () => { throw new Error("automatic family removal reached"); },
    postSourceReceipt: async (_base, _key, receipt) => { receipts.push(receipt); },
    driveNow: () => Date.parse(stamp), write: () => {},
  };
  const manifest = { brain: { domain: "owner.invalid" }, corpora: { google_drive: { enabled: true, root_folder_ids: ["reviewed"] } },
    safety: { ocr: { enabled: false }, credential_scanner: { enabled: true } } };
  const manifestPath = join(realpathSync.native(mkdtempSync(join(tmpdir(), "drive-incremental-"))), "manifest.json");
  const fixtureKeyPath = join(manifestPath, "..", ".brain-admin-key");
  const launchctl = join(manifestPath, "..", "launchctl-fixture");
  writeFileSync(launchctl, "#!/bin/sh\nexit 99\n", { mode:0o700 });
  options.launchctl = launchctl;
  writeFileSync(fixtureKeyPath, randomBytes(32).toString("hex"), { mode: 0o600 });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { state, calls, sent, receipts, saves, options, manifest, manifestPath,
    run: (flags = {}) => cmdIngestRemote(manifest, manifestPath, { from: "drive", ...flags }, options) };
}

async function dailyDrive(h, now = () => Date.parse(stamp), laterSources = []) {
  const prior = "2026-10-01T00:00:00.000Z";
  return runDailyRefresh({
    scheduledInvocation: h.scheduledInvocation,
    plan: { ready: true, enabled: true, identity: { id: "v1-drivecatchup" }, max_runtime_minutes: 45, manifest_path: h.manifestPath,
      sources: [{ key: "google_drive", source_names: ["drive"], run_key: "google_drive",
        class: "machine-pull", owner: "daily-task", status: "ready" }, ...laterSources] },
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: (source, lease) => source.run_key === "gmail" ? h.runGmail(lease) :
      source.run_key === "calendar" && h.runCalendar ? h.runCalendar(lease) : cmdLoad(h.manifestPath, {
      flags: { only: source.run_key }, lifecycleLockHeld: true, allowPartialRefresh: true,
      ingestDeadlineAt: lease.deadlineAt, log() {},
      probes: { google_drive: async () => ({ connected: true }) },
      commands: { ingestRemote: (manifest, path, flags, options) =>
        cmdIngestRemote(manifest, path, flags, { ...options, ...h.options, driveNow: now }) },
    }),
    readFreshness: h.readFreshness ?? (async () => {
      const receipt = h.receipts.at(-1);
      const accepted = h.receipts.findLast(row => row.status === "ready" && row.docs_added > 0);
      return { ...(h.runCalendar ? { calendar: { kind: "calendar", last_successful_run_at: h.calendarAt || prior } } : {}),
        drive: { kind: "drive", last_successful_run_at: accepted?.completed_at || prior,
        status: receipt?.status, state: receipt?.failure_evidence?.error_class === 'file_attention' ? 'review' : null,
        last_failure: receipt?.failure_evidence,
        latest_run: receipt && { ...receipt, metrics_version: 1, finished_at: receipt.completed_at,
          run_id: `synthetic-${h.receipts.length}`,
          outcome: receipt.status === "error" ? "failed" : receipt.docs_added > 0 ? "complete" : "empty" } } };
    }),
    now: () => new Date(now()),
  });
}

test("daily Drive reports access restoration when a root denies readback after acceptance", async () => {
  const added = file("late-denial");
  const h = harness({ state: { sync_token: "before" }, pages: {
    before: { changes: [{ fileId: added.id, file: added }], newStartPageToken: "after" },
  } });
  const connector = h.options.drive;
  h.options.drive = { ...connector,
    listChangePage: connector.listChangePage, changeScope: connector.changeScope, toEnvelope: connector.toEnvelope,
    getFileMetadata: async (get, id, config) => {
      if (id === "reviewed" && h.sent.length > 0) throw new drive.DriveError("synthetic denial", 403, "forbidden");
      return connector.getFileMetadata(get, id, config);
    },
  };
  const daily = await dailyDrive(h);
  assert.equal(h.sent.length, 1);
  assert.equal(h.state.done["drive:late-denial"], drive.driveVersion(added, "reviewed"));
  assert.equal(h.state.sync_token, "before");
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  assert.deepEqual(daily.sources[0].cause, {
    issue_code: "REMOTE_PERMISSION_DENIED", stage: "approved_root", http_status: 403,
  });
  assert.match(daily.sources[0].reason, /restore access to the approved Google Drive folder/i);
});

function driveBacklog(pages) {
  return { ...Object.fromEntries(Array.from({ length: pages }, (_, index) => [
    `page-${index}`,
    { changes: Array.from({ length: 50 }, (_, offset) => {
      const id = `file-${index}-${offset}`;
      return { fileId: id, file: file(id) };
    }), ...(index + 1 === pages ? { newStartPageToken: "caught-up" } : { nextPageToken: `page-${index + 1}` }) },
  ])), "caught-up": { changes: [], newStartPageToken: "caught-up" } };
}

test("manual Drive drains five pages in one command and reports each bounded window", async () => {
  const h = harness({ state: { sync_token: "page-0" }, pages: driveBacklog(5), compactSaves: true });
  const output = [];
  h.options.write = line => output.push(line);
  const result = await h.run();
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.created, 250);
  assert.equal(result.pages, 5);
  assert.equal(h.state.sync_token, "caught-up");
  assert.deepEqual(output.filter(line => line.startsWith("Drive window")), [
    "Drive window 1: 2 pages, 100 changes scanned, 100 added, 0 updated",
    "Drive window 2: 2 pages, 100 changes scanned, 100 added, 0 updated",
    "Drive window 3: 1 page, 50 changes scanned, 50 added, 0 updated",
  ]);
  assert.match(output.at(-1), /change feed caught up/);
  assert.equal(h.receipts.at(-1).docs_added, 250);
  assert.equal(h.receipts.at(-1).status, "ready");
});

for (const maxMinutes of [1, 30]) test(`manual Drive ${maxMinutes}-minute cap parks the feed with a checkpoint receipt`, async () => {
  const h = harness({ state: { sync_token: "page-0" }, pages: driveBacklog(5), compactSaves: true });
  let clock = Date.parse(stamp);
  h.options.driveNow = () => clock;
  const send = h.options.sendBatches;
  h.options.sendBatches = async args => {
    const result = await send(args);
    if (h.sent.length === 101) clock += maxMinutes * 60_000;
    return result;
  };
  const result = await h.run(maxMinutes === 1 ? { "max-minutes": "1" } : {});
  assert.equal(h.sent.length, 101);
  assert.equal(result.more_history, true);
  assert.equal(h.state.sync_token, "page-2");
  assert.equal(h.state.drive_change_page.offset, 1);
  assert.equal(h.receipts.at(-1).checkpoint_pending, true);
  assert.equal(h.receipts.at(-1).status, "ready");
});

test("manual Drive stops on a run-wide failure in a later window", async () => {
  const h = harness({ state: { sync_token: "page-0" }, pages: driveBacklog(5), compactSaves: true,
    fault: url => url.searchParams.get("pageToken") === "page-3" });
  const output = [];
  h.options.write = line => output.push(line);
  await assert.rejects(h.run(), /Drive sync is incomplete/);
  assert.equal(h.state.sync_token, "page-3");
  assert.equal(h.sent.length, 150);
  assert.ok(output.includes("Drive window 2: 1 page, 50 changes scanned, 50 added, 0 updated"));
  assert.equal(h.receipts.at(-1).status, "error");
  assert.equal(h.receipts.at(-1).docs_added, 150);
});

test("manual Drive rejects a repeated token across windows before promoting it", async () => {
  const pages = {
    "page-0": { changes: [], nextPageToken: "page-1" },
    "page-1": { changes: [], nextPageToken: "page-2" },
    "page-2": { changes: [], nextPageToken: "page-0" },
  };
  const h = harness({ state: { sync_token: "page-0" }, pages });
  await assert.rejects(h.run(), /repeated a change page token/);
  assert.equal(h.state.sync_token, "page-2");
  assert.equal(h.receipts.at(-1).status, "error");
});

const driveCapabilities = { retained_revision_protocol: 1, bounded_source_receipts: true, schema_version: 65, writes_paused: false };

test("Drive capability gate retries a transient 503", async () => {
  let attempts = 0;
  await verifyDriveIncrementalWorker("https://owner.invalid", undefined, { request: async () => {
    return ++attempts === 1 ? new Response(null, { status: 503 }) : Response.json(driveCapabilities);
  } });
  assert.equal(attempts, 2);
});

test("Drive capability gate names a paused Worker without asking for an update", async () => {
  await assert.rejects(verifyDriveIncrementalWorker("https://owner.invalid", undefined, {
    request: async () => Response.json({ ...driveCapabilities, writes_paused: true }),
  }), error => /writes_paused/.test(error.message) && !/paired Worker update/.test(error.message));
});

test("Drive capability gate names persistent HTTP failures after three attempts", async () => {
  let attempts = 0;
  await assert.rejects(verifyDriveIncrementalWorker("https://owner.invalid", undefined, { request: async () => {
    attempts++;
    return new Response(null, { status: 503 });
  } }), error => /HTTP 503/.test(error.message) && !/paired Worker update/.test(error.message));
  assert.equal(attempts, 3);
});

test("Drive capability gate names the incompatible fields on HTTP 200", async () => {
  await assert.rejects(verifyDriveIncrementalWorker("https://owner.invalid", undefined, {
    request: async () => Response.json({ ...driveCapabilities, retained_revision_protocol: 0, schema_version: 64 }),
  }), /HTTP 200.*retained_revision_protocol.*schema_version.*paired Worker update/);
});

for (const pageCount of [10, 1]) {
  test(`daily Drive finishes ${pageCount * 50} changes in one run`, async () => {
    const h = harness({ state: { sync_token: "page-0" }, pages: driveBacklog(pageCount), compactSaves: true });
    const daily = await dailyDrive(h);
    assert.equal(daily.status, "complete");
    assert.deepEqual(h.calls.filter(call => call.id === "changes" && call.page !== "caught-up")
      .map(call => call.page), Array.from({ length: pageCount }, (_, index) => `page-${index}`));
    assert.equal(h.sent.length, pageCount * 50);
    assert.equal(h.saves.at(-1).sync_token, "caught-up");
    const windows = h.receipts.filter(receipt => receipt.status === "indexing").length;
    if (pageCount === 1) assert.equal(windows, 1);
    else assert.ok(windows > pageCount / 2, "bounded D1 rechecks finish after the feed");
  });
}

test("daily Drive runtime budget saves the page and stops between files", () => checkDriveBudget("gmail", 40));
test("daily Drive keeps the full slot when only an unreserved peer waits", () => checkDriveBudget("upload", 45));
test("daily Drive saves its page and leaves the last five minutes to Calendar", () => checkDriveBudget("calendar", 40));

async function checkDriveBudget(peer, driveMinutes) {
  const pages = driveBacklog(2);
  const expected = ["page-0", "page-1"].flatMap(page => pages[page].changes.map(change => change.fileId));
  const h = harness({ state: { sync_token: "page-0" }, pages });
  const driveBudget = driveMinutes * 60_000;
  let elapsed = 0;
  const send = h.options.sendBatches;
  h.options.sendBatches = async (args) => {
    const result = await send(args);
    if (h.sent.length === 50) elapsed = driveBudget - 1000;
    if (h.sent.length === 57) elapsed = driveBudget;
    return result;
  };
  // The fixture manifest only declares Drive. A backlogged Gmail turn uses its
  // reserved five minutes and reports a continuation without claiming freshness.
  const gmailTurns = [];
  h.runGmail = ({ deadlineAt }) => {
    const end = deadlineAt - Date.parse(stamp);
    gmailTurns.push({ start: elapsed, end });
    elapsed = end;
    return { status: "partial", more_history: true, entries: [{ key: "gmail", gmail_budget_state: "progress" }] };
  };
  const calendarTurns = [];
  if (peer === "calendar") h.runCalendar = ({ deadlineAt }) => {
    const end = deadlineAt - Date.parse(stamp);
    calendarTurns.push({ start: elapsed, end });
    elapsed = end;
    h.calendarAt = new Date(deadlineAt).toISOString();
    return { status: "complete", entries: [{ key: "calendar", status: "loaded" }] };
  };
  const daily = await dailyDrive(h, () => Date.parse(stamp) + elapsed, [
    { key: peer, run_key: peer, class: "machine-pull", owner: "daily-task", status: "ready" },
  ]);
  assert.deepEqual(gmailTurns, peer === "gmail" ? [{ start: driveBudget, end: 45 * 60_000 }] : []);
  assert.deepEqual(calendarTurns, peer === "calendar" ? [{ start: driveBudget, end: 45 * 60_000 }] : []);
  assert.equal(daily.status, "partial");
  assert.equal(daily.sources[0].status, "deferred");
  assert.equal(daily.sources[0].reason_code, "drive_continuation_budget");
  assert.equal(daily.sources[0].freshness_advanced, false);
  if (peer === "calendar") {
    assert.equal(daily.sources[1].source, "calendar");
    assert.equal(daily.sources[1].status, "complete");
    assert.equal(daily.sources[1].freshness_advanced, true);
  } else {
    assert.equal(daily.sources[1].status, "deferred");
    assert.equal(daily.sources[1].reason_code, peer === "gmail" ? "gmail_continuation_budget" : "daily_runtime_budget");
    assert.equal(daily.sources[1].freshness_advanced, false);
  }
  assert.deepEqual(h.sent.map(doc => doc.source_id), expected.slice(0, 57));
  assert.equal(h.saves.at(-1).sync_token, "page-1");
  assert.equal(h.saves.at(-1).drive_change_page.offset, 7);
  assert.equal(h.receipts.at(-1).walk_complete, false);
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  assert.equal(h.receipts.at(-1).status, "ready");
  const next = harness({ state: JSON.parse(JSON.stringify(h.saves.at(-1))), pages });
  const resumed = await dailyDrive(next, () => Date.parse(stamp) + elapsed + 60_000);
  assert.equal(resumed.status, "complete");
  assert.deepEqual(next.sent.map(doc => doc.source_id), expected.slice(57));
  assert.equal(next.saves.at(-1).sync_token, "caught-up");
}

function timeOutFamilyReadback(t, h) {
  h.scheduledInvocation = true;
  h.options.listOwnerRemovedFamilies = async () => new Set();
  delete h.options.readDriveFamily; // Real family readback and HTTP timeout translation.
  let clock = Date.parse(stamp);
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://owner.invalid/api/admin/brain/drive-family");
    const { file_id: id } = JSON.parse(init.body);
    reads.push(id);
    if (id === "window-one") clock += 45 * 60_000 - 113_448;
    if (id === "retry") {
      clock += 60_000;
      throw new DOMException("synthetic timeout", "TimeoutError");
    }
    return Response.json({ source: "drive", file_id: id, base_doc_uid: "drive:" + id, same_identity_single_part: true });
  });
  return { reads, now: () => clock };
}

test("daily Drive defers a Brain request timeout at the saved offset and resumes on the next run", async t => {
  const changes = (...ids) => ids.map(id => ({ fileId: id, file: file(id) }));
  const pages = {
    start: { changes: changes("window-one"), nextPageToken: "middle" },
    middle: { changes: changes("second", "retry", "last"), newStartPageToken: "end" },
  };
  const h = harness({ state: { sync_token: "start" }, pages });
  const path = join(h.manifestPath, "..", ".brain-ingest-drive.json");
  writeFileSync(path, JSON.stringify(h.state));
  const lib = await h.options.ingestLib();
  h.options.ingestLib = async () => ({ ...lib, saveState: () => writeFileSync(path, JSON.stringify(h.state)) });
  h.options.driveLimits = { maxPages: 1 };
  const { reads, now } = timeOutFamilyReadback(t, h);
  const daily = await dailyDrive(h, now);
  const clock = now();
  const [source] = daily.sources;
  assert.deepEqual(reads, ["window-one", "second", "retry"]);
  assert.equal(h.receipts.filter(row => row.status === "indexing").length, 2);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.sync_token, "middle");
  assert.equal(saved.drive_change_page.offset, 1);
  assert.equal(source.progress.reason_code, "progress");
  assert.equal(source.progress.last_provider_check_at, null);
  assert.equal(source.status, "deferred", source.issue_code);
  assert.equal(daily.status, "partial");
  assert.equal(source.windows_completed, 2);
  assert.equal(source.reason_code, "brain_request_timeout");
  assert.equal(source.retry_policy, "next_scheduled_daily_run");
  assert.equal(source.more_history, true);
  assert.equal(source.freshness_advanced, false);
  assert.equal(source.check_verified, false);
  assert.equal(saved.drive_incremental_last_run.complete, false);
  assert.equal(saved.drive_incremental_last_run.drive_feed_checked, false);
  assert.equal(h.receipts.at(-1).checkpoint_pending, true);
  assert.equal(h.receipts.at(-1).provider_check_complete, false);
  assert.equal(h.receipts.at(-1).walk_complete, false);
  assert.doesNotMatch(JSON.stringify(daily), /owner\.invalid|UNKNOWN|failed/i);
  assert.match(daily.schedule_attention.join(" "), /still loading/i);
  const owner = ownerSourceStatus({ ...source, kind: "drive" }, { now: clock, scheduled: true });
  assert.equal(owner.tier, "catching_up");
  assert.match(owner.sentence, /still loading/i, "a run that no Brain has judged yet");

  // The schedule display reads the Worker's stored receipt separately.
  t.mock.timers.enable({ apis: ["Date"], now: clock });
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const post = async (path, body) => {
    const response = await fixture.post(path, body, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  await post("/api/admin/brain/source-expectation", { source: "drive", kind: "drive", expected_refresh_seconds: 86400 });
  await post("/api/admin/brain/source-receipt", h.receipts.at(-1));
  const inventory = await post("/api/admin/brain/sources", { mode: "freshness" });
  const status = snapshot => dailyFreshnessRows({ sources: [{ key: "google_drive", source_names: ["drive"],
    status: "ready", owner: "daily-task" }] }, snapshot, { installed: true, enabled: true, verified: true })[0];
  const row = status(inventory);
  assert.equal(row.current_state, "stale");
  assert.equal(row.last_check_at, null);
  assert.equal(row.owner_status.tier, "catching_up", row.owner_status.sentence);
  assert.match(row.owner_status.sentence, /^Google Drive is still being checked\. The last check ran .*\. The full check is not finished yet, so some files may still be missing\.$/);
  // Three days later without another run, it stopped.
  t.mock.timers.setTime(clock + 3 * 86_400_000);
  const silent = status(await post("/api/admin/brain/sources", { mode: "freshness" })).owner_status;
  assert.equal(silent.tier, "needs_you");
  assert.match(silent.sentence, /^Google Drive stopped loading\. Nothing that came in after .* is here\./);
  t.mock.timers.setTime(clock);
  // An older Brain sends no state. There an old or a failed receipt excuses nothing either.
  const { freshness: { load_state: _state, ...freshness }, ...driveRow } = inventory.sources.find(entry => entry.name === "drive");
  const older = { ...inventory, sources: [{ ...driveRow, freshness }] };
  assert.equal(status(older).owner_status.tier, "catching_up");
  assert.equal(status({ ...older, as_of: new Date(clock + 3 * 86_400_000).toISOString() }).owner_status.tier, "needs_you");
  assert.equal(status({ ...inventory, sources: [{ ...driveRow, freshness, receipt: { ...driveRow.receipt, status: "error" } }] })
    .owner_status.tier, "needs_you");

  const next = harness({ state: saved, pages });
  next.options.listOwnerRemovedFamilies = async () => new Set();
  const verified = [];
  next.options.readDriveFamily = async ({ id }) => { verified.push(id); return true; };
  const resumed = await dailyDrive(next, () => clock + 86_400_000);
  assert.deepEqual(verified, ["retry", "last"]);
  assert.deepEqual(next.sent.map(doc => doc.source_id), ["last"]);
  assert.equal(next.saves.at(-1).sync_token, "end");
  assert.equal(resumed.status, "complete");
});

test("daily Drive keeps the first-load offset when the Brain readback times out", async t => {
  const entries = [file("first"), file("retry"), file("last")];
  const setup = state => {
    const h = harness({ state, entries, pages: { start: { changes: [], newStartPageToken: "end" } } });
    h.options.drive = { ...h.options.drive, listFolderPage: () => ({ files: entries, nextToken: null }) };
    h.options.listOwnerRemovedFamilies = async () => new Set();
    h.options.listStoredSourceFamilies = async () => new Set();
    return h;
  };
  const h = setup({ sync_token: "start" });
  const { reads, now } = timeOutFamilyReadback(t, h);
  const [source] = (await dailyDrive(h, now)).sources;
  assert.deepEqual(reads, ["first", "retry"]);
  const saved = h.saves.at(-1);
  assert.equal(saved.drive_first_load[0].walk.page.offset, 1);
  assert.equal(source.status, "deferred", source.issue_code);
  assert.equal(saved.drive_failures["drive:retry"].retryable, true);
  assert.equal(source.reason_code, "brain_request_timeout");
  assert.equal(h.receipts.at(-1).checkpoint_pending, true);
  const next = setup(saved);
  const resumed = await dailyDrive(next, () => now() + 86_400_000);
  assert.equal(resumed.status, "complete");
  assert.deepEqual(next.sent.map(doc => doc.source_id), ["last"]);
});

for (const fault of ["provider timeout", "no saved progress", "checkpoint write failure"]) {
  test(`daily Drive keeps a hard failure for ${fault}`, async t => {
    const changes = ["first", "second"].map(id => ({ fileId: id, file: file(id) }));
    const h = harness({ state: { sync_token: "before" }, pages: {
      before: { changes, newStartPageToken: "after" },
    } });
    let timeouts = 0, failedWrites = 0;
    const timeout = () => { timeouts++; throw new DOMException("synthetic timeout", "TimeoutError"); };
    h.options.listOwnerRemovedFamilies = async () => new Set();
    if (fault === "provider timeout") {
      const get = h.options.drive.getFileMetadata;
      h.options.drive = { ...h.options.drive, getFileMetadata: (token, id, opts) =>
        id === "second" ? timeout() : get(token, id, opts) };
    } else {
      // The first batch lacks readback, so no file has been confirmed yet.
      if (fault === "no saved progress") delete h.options.readCurrentIngestParts;
      else {
        delete h.options.readDriveFamily;
        const lib = await h.options.ingestLib();
        h.options.ingestLib = async () => ({ ...lib, saveState: (...args) => {
          if (timeouts && h.state.drive_incremental_last_run) { failedWrites++; throw new Error("checkpoint unavailable"); }
          lib.saveState(...args);
        } });
      }
      t.mock.method(globalThis, "fetch", timeout);
    }
    const [source] = (await dailyDrive(h)).sources;
    assert.equal(timeouts, 1);
    assert.equal(failedWrites, fault === "checkpoint write failure" ? 1 : 0);
    assert.equal(h.state.drive_change_page.offset, fault === "provider timeout" ? 1 : 0);
    assert.equal(h.state.sync_token, "before");
    assert.equal(source.status, "failed");
    assert.equal(source.freshness_advanced, false);
    assert.equal(h.receipts.at(-1).status, "error");
  });
}

test("daily Drive with 13 of 100 changes accepted reports catching up until exact resume", async t => {
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const cutoff = Date.now() - 60_000;
  const post = async (path, body) => {
    const response = await fixture.post(path, body, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const record = receipt => post("/api/admin/brain/source-receipt", receipt);
  const prior = new Date(cutoff - 12 * 3600_000).toISOString();
  await post("/api/admin/brain/source-expectation", {
    source: "drive", kind: "drive", expected_refresh_seconds: 86400,
  });
  await record({ source: "drive", kind: "drive", lane: "incremental", status: "ready",
    run_id: "prior-check", started_at: prior, completed_at: prior, walk_complete: true,
    provider_check_complete: true, files_seen: 1, docs_added: 1, docs_refused: 0, docs_failed: 0 });
  const inventory = async () => (await post("/api/admin/brain/sources", {})).sources.find(row => row.name === "drive");
  const gaps = async () => (await post("/api/rag/unified", { q: "synthetic notes", limit: 5, rerank: 0 }))
    .gaps?.filter(gap => gap.source === "drive") || [];
  const pages = driveBacklog(2);
  const h = harness({ state: { sync_token: "page-0",
    drive_failures: { "drive:oversize": { id: "oversize", code: "download_limit", retryable: false } },
  }, pages });
  let now = cutoff - 45 * 60_000;
  const send = h.options.sendBatches;
  h.options.sendBatches = async args => {
    const result = await send(args);
    if (h.sent.length === 13) now = cutoff;
    return result;
  };
  const daily = await dailyDrive(h, () => now);
  assert.equal(daily.sources[0].status, "deferred");
  const receipt = h.receipts.at(-1);
  assert.equal(receipt.docs_added, 13);
  assert.equal(receipt.walk_complete, false);
  assert.equal(receipt.provider_check_complete, false);
  assert.match(receipt.detail, /1 file set aside/);
  await record({ ...receipt, run_id: "cutoff-check" });
  const pending = await inventory();
  assert.equal(pending.freshness.state, "stale");
  assert.equal(pending.receipt.latest_run.docs_added, 13);
  assert.equal(pending.receipt.last_successful_run_at, new Date(cutoff).toISOString());
  assert.equal(pending.receipt.last_check_at, prior);
  const pendingGaps = await gaps();
  assert.ok(pendingGaps.some(gap => gap.type === "coverage_stale" && /checkpoint/i.test(gap.detail)));
  assert.ok(pendingGaps.every(gap => !["sync_review", "sync_broken"].includes(gap.type)));

  const saved = JSON.parse(JSON.stringify(h.saves.at(-1)));
  assert.equal(saved.sync_token, "page-0");
  assert.equal(saved.drive_change_page.offset, 13);
  await record({ source: "drive", kind: "drive", lane: "incremental", status: "indexing",
    run_id: "completed-check", started_at: new Date(cutoff + 60_000).toISOString() });
  assert.equal((await inventory()).freshness.state, "stale");
  assert.ok((await gaps()).some(gap => gap.type === "coverage_stale" && /checkpoint/i.test(gap.detail)));
  const next = harness({ state: saved, pages });
  const resumed = await dailyDrive(next, () => cutoff + 60_000);
  assert.equal(resumed.status, "complete");
  assert.equal(next.saves.at(-1).sync_token, "caught-up");
  assert.deepEqual([...h.sent, ...next.sent].map(doc => doc.source_id),
    ["page-0", "page-1"].flatMap(page => pages[page].changes.map(change => change.fileId)));
  await record({ ...next.receipts.at(-1), run_id: "completed-check" });
  const completed = await inventory();
  assert.equal(completed.freshness.state, "ok");
  assert.match(completed.freshness.reason, /1 file set aside/);
  assert.equal(completed.receipt.last_check_at, new Date(cutoff + 60_000).toISOString());
  assert.ok((await gaps()).every(gap => gap.type !== "coverage_stale"));
});

test("daily Drive emits a resumable receipt when the page read consumes the budget", async () => {
  const h = harness({ state: { sync_token: "page-0" }, pages: driveBacklog(1) });
  let elapsed = 0;
  const listPage = h.options.drive.listChangePage;
  h.options.drive = { ...h.options.drive, listChangePage: async (...args) => {
    const page = await listPage(...args);
    elapsed = 45 * 60_000;
    return page;
  } };
  const daily = await dailyDrive(h, () => Date.parse(stamp) + elapsed);
  assert.equal(daily.sources[0].status, "deferred");
  assert.equal(h.saves.at(-1).drive_change_page.offset, 0);
  assert.equal(h.sent.length, 0);
  const receipt = h.receipts.at(-1);
  assert.equal(receipt.checkpoint_pending, true);
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.walk_complete, false);
  assert.equal(receipt.complete_sweep, false);
  assert.equal(receipt.provider_check_complete, false);
  assert.deepEqual([receipt.docs_added, receipt.docs_updated, receipt.docs_unchanged,
    receipt.docs_failed, receipt.docs_refused], [0, 0, 0, 0, 0]);
  assert.equal(receipt.issue_code, undefined);
});

for (const kind of ["removal", "missing ID", "both", "both with a failure"]) {
  test(`daily Drive records one owner review for ${kind}`, async () => {
    const extraFailure = kind === "both with a failure";
    const changes = [
      ...(kind !== "missing ID" ? [{ fileId: "retained", removed: true }] : []),
      ...(kind !== "removal" ? [{ removed: true }] : []),
    ];
    const h = harness({
      state: { sync_token: "page-0", done: { "drive:retained": "prior-version" },
        ...(extraFailure ? { drive_failures: { "drive:failed": { id: "failed", code: "download_limit" } } } : {}) },
      pages: extraFailure ? { "page-0": { changes, newStartPageToken: "caught-up" } }
        : { "page-0": { changes, nextPageToken: "page-1" },
          "page-1": { changes: [], nextPageToken: "page-2" },
          "page-2": { changes: [{ fileId: "later", file: file("later") }], newStartPageToken: "caught-up" } },
    });
    const daily = await dailyDrive(h);
    assert.equal(daily.status, extraFailure ? "failed" : "partial");
    assert.equal(daily.sources.length, 1);
    if (!extraFailure) {
      assert.match(daily.sources[0].reason, /copies retained|unidentified items/);
      assert.equal(daily.sources[0].freshness_advanced, true);
      assert.equal(daily.sources[0].check_verified, true);
    }
    assert.equal(h.receipts.at(-1).issue_code, "INGEST_FAILED");
    assert.equal(h.receipts.at(-1).docs_failed, Number(extraFailure));
    assert.equal(h.saves.at(-1).sync_token, "caught-up");
    assert.deepEqual(h.sent.map(doc => doc.source_id), extraFailure ? [] : ["later"]);
    assert.equal(h.state.done["drive:retained"], "prior-version");
    assert.equal(Object.values(h.state.drive_failures).filter(failure => failure.code === "invalid_change_identity").length,
      Number(kind !== "removal"));
  });
}

test("daily Drive observation asks for review without assuming a removal", async () => {
  const plan = { identity: { id: "v1-drivecatchup" } };
  const options = { home: mkdtempSync(join(tmpdir(), "drive-daily-observation-")) };
  await observeDailyRun(plan.identity, async () => ({
    status: "waiting_for_owner", reason_code: "drive_owner_review",
  }), options);
  const schedule = dailyObservationStatus(plan, { enabled: false }, {}, true, options);
  assert.equal(schedule.reason_code, "drive_owner_review");
  const lines = [];
  renderDailyObservation(schedule, line => lines.push(line));
  assert.deepEqual(lines.filter(line => /review|error/u.test(line)), ["Last daily result: needs your review"]);
  await observeDailyRun(plan.identity, async () => ({ status: "complete" }), options);
  assert.equal(dailyObservationStatus(plan, { enabled: false }, {}, true, options).last_error_line, null);
});

test("first run seeds a token without a mirror walk or inventory and preserves indexed documents", async () => {
  const h = harness({ state: { done: { "drive:existing": "prior-version" } } });
  const result = await h.run();
  assert.ok(h.calls.some((c) => c.id === "startPageToken"), "token seeding decision reached");
  assert.equal(h.calls.some((c) => c.id === "full-walk"), false);
  assert.equal(h.state.sync_token, "seed-page");
  assert.equal(h.state.done["drive:existing"], "prior-version");
  assert.equal(h.sent.length, 0);
  assert.equal(result.seeded, true);
  assert.equal(h.receipts.at(-1).complete_sweep, false);
});

for (const decisions of [0, 2]) {
  test(`quiet saved Drive feed is up to date with ${decisions} retained owner decisions`, async () => {
    const targets = Array.from({ length: decisions }, (_, i) => `drive:retained-${i}`);
    const h = harness({ state: { sync_token: "old-page", ingest_removal_plan: { targets },
      done: Object.fromEntries(targets.map(uid => [uid, "prior-version"])) },
      pages: { "old-page": { changes: [], newStartPageToken: "done-page" } } });
    let output = "";
    h.options.write = value => { output += value; };
    const result = await h.run();
    assert.equal(h.calls.filter(c => c.id === "changes").length, 1, "terminal feed decision reached");
    assert.equal(result.scanned, 0);
    assert.equal(result.created + result.updated + result.unchanged + result.failed + result.refused, 0);
    assert.equal(result.feed_caught_up, true);
    assert.equal(h.state.sync_token, "done-page");
    assert.ok(h.saves.some(saved => saved.sync_token === "done-page" && !saved.drive_change_page), "advanced token was persisted");
    assert.equal(result.complete, true, "retained decisions do not block the current changes check");
    assert.equal(describeLoadResult(result).refreshSucceeded, true, "load reports this check as successful");
    assert.equal(result.pending_removals, decisions);
    for (const uid of targets) {
      assert.equal(h.state.drive_pending_removals[uid].reason, "legacy_owner_review");
      assert.equal(h.state.done[uid], "prior-version", "retained text checkpoint survives");
    }
    assert.equal(h.sent.length, 0);
    assert.equal(h.receipts.at(-1).status, "ready");
    assert.equal(h.receipts.at(-1).provider_check_complete, true);
    assert.equal(h.receipts.at(-1).complete_sweep, false, "quiet check never certifies historical coverage");
    assert.match(output, /Drive is up to date\./);
    if (decisions) assert.match(output, /^Retained old reviews: 2$/m);
  });
}

test("a quiet feed with a real held file failure cannot borrow retained-decision success", async () => {
  const h = harness({ state: { sync_token: "old-page",
    drive_pending_removals: { "drive:retained": { id: "retained", reason: "legacy_owner_review" } },
    drive_failures: { "drive:failed": { id: "failed", code: "file_unavailable", reason: "File permission is missing.", retryable: false } } },
    pages: { "old-page": { changes: [], newStartPageToken: "done-page" } } });
  let output = "";
  h.options.write = value => { output += value; };
  const result = await h.run();
  assert.equal(h.calls.filter(c => c.id === "changes").length, 1, "quiet feed was actually checked");
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.complete, false);
  assert.equal(result.failures, 1);
  assert.equal(h.state.drive_failures["drive:failed"].code, "file_unavailable");
  assert.equal(h.receipts.at(-1).status, "error");
  assert.equal(h.receipts.at(-1).docs_failed, 1);
  assert.equal(describeLoadResult(result).refreshSucceeded, false);
  assert.doesNotMatch(output, /up to date/);
});

test("the real Drive receipt lets daily verify a quiet feed without certifying historical coverage", async () => {
  const outcomes = [];
  for (const fault of [null, "download_limit", "file_unavailable"]) {
    const h = harness({ state: { sync_token: "old-page", ingest_removal_plan: { targets: ["drive:retained"] },
      ...(fault ? { drive_failures: { "drive:failed": { id: "failed", code: fault, retryable: false } } } : {}) },
      pages: { "old-page": { changes: [], newStartPageToken: "done-page" } } });
    const prior = "2026-10-01T00:00:00.000Z";
    let reads = 0, runs = 0;
    const daily = await runDailyRefresh({
      plan: { ready: true, enabled: true, identity: { id: "v1-quiet-drive" }, max_runtime_minutes: 45,
        sources: [{ key: "google_drive", source_names: ["drive"], run_key: "google_drive",
          class: "machine-pull", owner: "daily-task", status: "ready" }] },
      acquireLock: () => ({ assertOwned() {}, release() {} }),
      runSource: async () => {
        runs++;
        const result = await h.run();
        const described = describeLoadResult(result);
        return { status: described.partial ? "partial" : "complete", loaded: 1, pending_removals: result.pending_removals };
      },
      readFreshness: async () => {
        reads++;
        const receipt = h.receipts.at(-1);
        const withheld = parseProviderWithheldReason(receipt?.refusal_reason, "drive", receipt?.docs_refused);
        // Project the producer fields into the durable inventory shape. No
        // acceptance date is invented for a measured zero-document check.
        return { drive: { kind: "drive", last_successful_run_at: prior,
          latest_run: receipt ? { ...receipt, metrics_version: 1,
            outcome: receipt.status === "error" ? "failed" : withheld ? "partial" : "empty",
            ...(withheld ? { docs_withheld: withheld.count, withheld_reasons: withheld.reasons } : {}), finished_at: receipt.completed_at } : { finished_at: prior } } };
      },
      now: () => new Date(stamp),
    });
    assert.equal(runs, 1);
    assert.equal(reads, 2, "both durable observations and the real source execution reached daily verification");
    assert.equal(h.calls.filter(c => c.id === "changes").length, 1);
    assert.equal(h.saves.at(-1).sync_token, "done-page");
    assert.equal(h.receipts.at(-1).complete_sweep, false);
    assert.equal(daily.sources[0].freshness_advanced, fault === "download_limit");
    assert.equal(daily.sources[0].last_successful_run_at_after, prior);
    outcomes.push([daily.status, daily.sources[0].check_verified, daily.sources[0].no_change]);
  }
  assert.deepEqual(outcomes, [["complete", true, true], ["complete", true, false], ["failed", false, false]], "held file failures remain a red control");
});

test("22 named Drive holds move check freshness without claiming a single accepted file", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const post = async (path, body) => {
    const response = await fixture.post("/api/admin/brain/" + path, body, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  };
  const holds = Array.from({length:22}, (_, i) => ({id:"held-" + i, name:"private-" + i + ".txt",
    code:"credential_refused", reason:"scanner hold", version:"v1", retryable:false}));
  const h = harness({ state:{sync_token:"start",drive_failures:Object.fromEntries(holds.map(f=>["drive:"+f.id,f]))},
    pages:{start:{changes:[],newStartPageToken:"end"}} });
  h.options.postSourceReceipt = (_base,_key,receipt) => post("source-receipt",receipt);
  h.readFreshness = async () => {
    const row = (await post("sources",{mode:"freshness"})).sources.find(row=>row.name==="drive");
    return row ? {drive:{...row.receipt,kind:row.kind,state:row.freshness.state}} : {};
  };
  const result = await dailyDrive(h,Date.now);
  const saved = (await h.readFreshness()).drive;
  assert.equal(result.status,"complete",result.sources[0].detail);
  assert.equal(result.sources[0].check_verified,true);
  assert.equal(result.sources[0].freshness_advanced,true);
  assert.deepEqual(result.sources[0].withheld_reasons,{drive_file_credential_hold:22});
  assert.equal(saved.last_check_at,stamp);
  assert.equal(saved.last_successful_run_at,null);
  const {freshnessReport} = await import("../worker/src/lib/store-d1.js");
  const [health] = (await freshnessReport(fixture.env,{now:Date.now()})).sources;
  assert.equal(health.last_good_run_at,stamp);
  assert.equal(health.last_complete_sweep_at,null);
  assert.doesNotMatch(JSON.stringify([result,saved,health]), /private-\d+\.txt/);
  const local = renderDriveIncrementalStatus(h.state);
  for (const hold of holds) assert.ok(local.includes(hold.name));
});

test("a stale saved token and changed policy still use scoped changes and stable document identity", async () => {
  const active = file("active"), nested = file("nested", "child");
  const h = harness({ state: { sync_token: "old-page", drive_last_full_sweep_at: "2020-01-01T00:00:00Z", drive_policy_fingerprint: "old" },
    pages: { "old-page": { changes: [active, nested].map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } },
    entries: [folder("child", "reviewed")] });
  const result = await h.run();
  assert.equal(h.calls.filter((c) => c.id === "changes").length, 1, "feed decision reached");
  assert.equal(h.calls.some((c) => c.id === "startPageToken" || c.id === "full-walk"), false);
  assert.deepEqual(h.sent.map((e) => e.source_id), ["active", "nested"]);
  assert.ok(h.sent.every((e) => e.source_type === "drive"));
  assert.equal(h.sent[1].metadata.folder, "reviewed/child");
  assert.ok(h.state.done["drive:active"]);
  assert.equal(h.state.sync_token, "done-page");
  assert.equal(result.complete, true);
});

test("removal, trash and moves become decisions while a prior mass-removal pause cannot block additions", async () => {
  const active = file("active"), trashed = file("trashed", "reviewed", { trashed: true }), outside = file("outside", "elsewhere");
  const h = harness({ state: { sync_token: "old-page", done: { "drive:removed": "prior", "drive:outside": "prior" },
    drive_removal_review: { issue_code: "SAFETY_REVIEW_REQUIRED", uids: ["drive:prior-review"] }, removed: { "drive:prior-review": true } },
    entries: [folder("elsewhere", "account-root")], pages: { "old-page": { changes: [
      { fileId: "removed", removed: true }, ...[trashed, outside, active].map((f) => ({ fileId: f.id, file: f })) ], newStartPageToken: "done-page" } } });
  const result = await h.run();
  assert.equal(result.scanned, 4, "all decision points reached");
  assert.equal(result.pending_removals, 4);
  assert.deepEqual(h.sent.map((e) => e.source_id), ["active"], "green addition control");
  assert.equal(h.state.done["drive:removed"], "prior");
  assert.equal(h.state.done["drive:outside"], "prior");
  assert.equal(h.state.sync_token, "done-page");
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.complete, false, "retained removal evidence must not become fresh complete coverage");
});

test("fresh ancestors override stale folder membership and preserve path exclusions", async () => {
  const outside = file("moved", "child"), included = file("control");
  const h = harness({ state: { sync_token: "old-page", done: { "drive:moved": "prior" },
    drive_folders: { child: { name: "child", parents: ["reviewed"] } } },
    entries: [folder("child", "elsewhere"), folder("elsewhere", "account-root")],
    pages: { "old-page": { changes: [outside, included].map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  const result = await h.run();
  assert.ok(h.calls.some((c) => c.id === "child" && !c.media), "live ancestor decision reached");
  assert.equal(h.calls.some((c) => c.id === "moved" && c.media), false);
  assert.equal(h.state.drive_pending_removals["drive:moved"].reason, "left_configured_roots");
  assert.equal(result.created, 1);
});

test("large feeds stop after bounded pages and resume from the next saved page", async () => {
  const pages = {};
  for (let p = 0; p < 3; p++) pages[`page-${p}`] = {
    changes: Array.from({ length: 50 }, (_, i) => { const f = file(`item-${p}-${i}`); return { fileId: f.id, file: f }; }),
    ...(p === 2 ? { newStartPageToken: "done-page" } : { nextPageToken: `page-${p + 1}` }),
  };
  const h = harness({ state: { sync_token: "page-0" }, pages });
  h.options.ingestDeadlineAt = Date.parse(stamp) + 60_000;
  const first = await h.run();
  assert.equal(first.scanned, 100);
  assert.equal(first.complete, false);
  assert.equal(h.state.sync_token, "page-2");
  assert.deepEqual(h.calls.filter((c) => c.id === "changes").map((c) => c.size), ["50", "50"]);
  const second = await h.run();
  assert.equal(second.scanned, 50);
  assert.equal(second.complete, true);
  assert.equal(h.sent.length, 150);
  assert.equal(h.state.sync_token, "done-page");
});

test("mid-file transport failure keeps the exact page and offset; resume keeps accepted work", async () => {
  let broken = true;
  const files = [file("first"), file("retry"), file("last")];
  const h = harness({ state: { sync_token: "old-page" }, fault: (url) => broken && url.pathname.endsWith("/retry") && url.searchParams.get("alt") === "media",
    pages: { "old-page": { changes: files.map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  await assert.rejects(h.run());
  assert.ok(h.calls.some((c) => c.id === "retry" && c.media), "failed content decision reached");
  assert.deepEqual(h.sent.map((e) => e.source_id), ["first"], "accepted green control survived");
  assert.equal(h.state.sync_token, "old-page");
  assert.equal(h.state.drive_change_page.offset, 1);
  assert.equal(h.state.drive_failures["drive:retry"].id, "retry");
  broken = false;
  const resumed = await h.run();
  assert.equal(resumed.complete, true);
  assert.equal(h.calls.filter((c) => c.id === "changes").length, 1, "resume consumes durable page metadata");
  assert.deepEqual(h.sent.map((e) => e.source_id), ["first", "retry", "last"]);
  assert.equal(h.state.sync_token, "done-page");
  assert.deepEqual(h.state.drive_failures, {});
});

test("a time bound checkpoints within a page without claiming caught-up status", async () => {
  const files = [file("first"), file("second")];
  const h = harness({ state: { sync_token: "old-page" }, pages: { "old-page": { changes: files.map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  let clock = Date.parse(stamp);
  h.options.driveNow = () => clock;
  h.options.driveLimits = { timeBudgetMs: 10 };
  h.options.ingestDeadlineAt = clock + 60_000;
  const send = h.options.sendBatches;
  h.options.sendBatches = async (args) => { const result = await send(args); clock += 11; return result; };
  const first = await h.run();
  assert.equal(h.sent.length, 1, "green control reached writer");
  assert.equal(first.complete, false);
  assert.equal(h.state.sync_token, "old-page");
  assert.equal(h.state.drive_change_page.offset, 1);
  const second = await h.run();
  assert.equal(second.complete, true);
  assert.equal(h.sent.length, 2);
});

test("over-limit files have exact durable reasons and do not hold later additions", async () => {
  const files = [file("oversize", "reviewed", { size: String(drive.DOWNLOAD_LIMIT + 1) }), file("control")];
  const h = harness({ state: { sync_token: "old-page" }, pages: { "old-page": { changes: files.map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  const result = await h.run();
  assert.equal(result.scanned, 2, "size and green control decisions reached");
  assert.deepEqual(h.sent.map((e) => e.source_id), ["control"]);
  assert.equal(h.calls.some((c) => c.id === "oversize" && c.media), false);
  assert.equal(h.state.drive_failures["drive:oversize"].code, "download_limit");
  assert.match(h.state.drive_failures["drive:oversize"].reason, /over the 8MB limit/);
  assert.equal(h.state.sync_token, "done-page");
  assert.equal(result.complete, true);
  assert.equal(result.set_aside, 1);
  const receipt = h.receipts.at(-1);
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.docs_failed, 0);
  assert.equal(receipt.docs_refused, 1);
  assert.match(receipt.detail, /1 file set aside/);
});

test("image-only PDFs, oversized files and extensionless files are set aside with reasons", async () => {
  const scan = scanPdf();
  const files = ["scan-a", "scan-b"].map(id => file(id, "reviewed", {
    name: `${id}.pdf`, mimeType: "application/pdf", size: String(scan.length),
  }));
  files.push(file("oversize", "reviewed", { size: String(drive.DOWNLOAD_LIMIT + 1) }),
    file("no-suffix", "reviewed", { name: "no-suffix", mimeType: "application/octet-stream" }), file("control"));
  const h = harness({ state: { sync_token: "old-page" }, readMedia: id => id.startsWith("scan-") ? scan : content,
    pages: { "old-page": { changes: files.map(f => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  const result = await h.run();
  assert.deepEqual(h.sent.map(entry => entry.source_id), ["control"]);
  assert.equal(result.set_aside, 4);
  assert.equal(result.complete, true);
  assert.equal(h.state.sync_token, "done-page");
  const status = renderDriveIncrementalStatus(h.state);
  for (const id of ["scan-a", "scan-b"]) {
    assert.match(status, new RegExp(`${id}\\.pdf .*no text layer.*set aside`, "u"));
  }
  assert.match(status, /oversize\.txt .*over the 8MB limit.*set aside/u);
  assert.match(status, /no-suffix .*no extension.*set aside/u);
  const receipt = h.receipts.at(-1);
  assert.equal(receipt.docs_failed, 0);
  assert.deepEqual(parseProviderWithheldReason(receipt.refusal_reason, "drive", receipt.docs_refused)?.reasons,
    { drive_file_no_text: 2, drive_file_too_large: 1, drive_file_unsupported_type: 1 });
});

test("repeat Drive changes keep the original reader exclusions and load the readable sibling", async t => {
  const skipped = [
    file("opaque", "reviewed", { name: "opaque.zzz" }),
    file("large", "reviewed", { size: String(drive.DOWNLOAD_LIMIT + 1) }),
    file("media", "reviewed", { mimeType: "video/mp4" }),
  ];
  const changes = files => files.map(f => ({ fileId: f.id, file: f }));
  const h = harness({ state: { sync_token: "initial" }, pages: {
    initial: { changes: changes(skipped), newStartPageToken: "replay" },
    replay: { changes: changes(skipped), nextPageToken: "last" },
    last: { changes: changes([file("readable")]), newStartPageToken: "terminal" },
  } });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(stamp) });
  const fixture = await createProductFixture();
  t.after(() => fixture.close());
  const post = async (path, body) => {
    const response = await fixture.post(path, body, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  };
  let run = 0;
  h.options.postSourceReceipt = async (_base, _key, receipt) => {
    if (receipt.status === "indexing") run++;
    await post("/api/admin/brain/source-receipt", { ...receipt, run_id: `reader-check-${run}` });
    h.receipts.push(receipt);
  };
  h.readFreshness = async () => {
    const { sources } = await post("/api/admin/brain/sources", {});
    const row = sources.find(source => source.name === "drive");
    return { drive: { ...row.receipt, kind: row.kind, state: row.freshness.state, last_failure: row.last_failure } };
  };
  assert.equal((await h.run()).set_aside, 3);
  const before = h.receipts.at(-1);
  h.options.driveLimits = { maxPages: 1 };
  t.mock.timers.tick(60_000);
  const daily = await dailyDrive(h, Date.now);
  assert.ok(h.calls.some(call => call.page === "replay"), "the replay reached the bounded loader");
  assert.equal(daily.status, "complete", daily.sources[0].detail || daily.sources[0].reason);
  assert.equal(daily.sources[0].check_verified, true);
  assert.equal(daily.sources[0].docs_withheld, 3);
  const { drive: saved } = await h.readFreshness();
  assert.equal(saved.status, "ready");
  assert.equal(saved.latest_run.outcome, "partial");
  assert.equal(saved.latest_run.unread_inputs.count, 3);
  assert.ok(h.calls.some(call => call.page === "last"), "the daily loader resumed the saved page");
  const after = h.receipts.at(-1);
  assert.deepEqual(h.sent.map(envelope => envelope.source_id), ["readable"]);
  assert.equal(after.docs_failed, 0);
  assert.equal(after.docs_refused, 3);
  assert.equal(after.refusal_reason, before.refusal_reason);
  assert.equal(after.unread_inputs.count, 3);
  assert.equal(after.complete_sweep, false);
  assert.equal(after.provider_check_complete, true);
  assert.equal(h.state.sync_token, "terminal");
});

test("a quiet Drive check revisits a PDF held by the old 8 MiB policy", async () => {
  const item = file("scan", "reviewed", { name:"scan.pdf", mimeType:"application/pdf", size:String(15*1048576) });
  const pdf = Buffer.from(textPdf(content).toString().replace("12 Tf","07 Tf"));
  const h = harness({ state:{sync_token:"initial"}, readMedia:()=>pdf, pages:{
    initial:{changes:[{fileId:item.id,file:item}],newStartPageToken:"quiet"},
    quiet:{changes:[],newStartPageToken:"terminal"},
  } });
  const connector=h.options.drive;
  h.options.drive={...connector,toEnvelope:async()=>({skip:{code:"download_limit",reason:"over the 8MB limit"}})};
  await h.run();
  const old=h.state.unread_inputs.items["drive:scan"];
  old.revision=JSON.stringify(JSON.parse(old.revision).slice(0,4));
  h.options.drive=connector;
  await h.run();
  assert.deepEqual(h.sent.map(doc=>doc.source_id),["scan"]);
  assert.equal(h.state.drive_failures["drive:scan"],undefined);
  assert.equal(h.state.unread_inputs.items["drive:scan"],undefined);
});

test("a quiet Drive check reclassifies an old held skip from current metadata", async () => {
  const item = file("oversized", "reviewed", { size: String(drive.DOWNLOAD_LIMIT + 1) });
  const h = harness({ state: { sync_token: "initial" }, pages: {
    initial: { changes: [{ fileId: item.id, file: item }], newStartPageToken: "quiet" },
    quiet: { changes: [], newStartPageToken: "terminal" },
  } });
  await h.run();
  const held = h.state.drive_failures["drive:oversized"];
  assert.equal(held.code, "download_limit");
  held.code = "unread_input_held"; // Older clients overwrote the specific reader decision on replay.
  delete h.state.unread_inputs.items["drive:oversized"].drive_skip_code;
  const queue = structuredClone(h.state.unread_inputs);
  h.calls.length = 0;
  const result = await h.run();
  assert.ok(h.calls.some(call => call.id === "changes" && call.page === "quiet"));
  assert.equal(result.complete, true);
  assert.ok(h.calls.some(call => call.id === item.id && !call.media));
  assert.equal(h.calls.some(call => call.media), false);
  assert.equal(h.state.drive_failures["drive:oversized"].code, "download_limit");
  assert.deepEqual(h.state.unread_inputs, queue);
  assert.equal(h.receipts.at(-1).docs_refused, 1);
  assert.equal(h.receipts.at(-1).docs_failed, 0);
});

test("an old unread hold needs current metadata proof before it can count as an exclusion", async () => {
  const item = file("document", "reviewed", { mimeType: "application/vnd.google-apps.document" });
  const h = harness({ state: { sync_token: "initial" }, pages: {
    initial: { changes: [{ fileId: item.id, file: item }], newStartPageToken: "quiet" },
    quiet: { changes: [], newStartPageToken: "next" },
    next: { changes: [], newStartPageToken: "terminal" },
  } });
  // The export service originally reported its size limit. Metadata alone has no export size.
  let reads = 0;
  const connector = h.options.drive;
  h.options.drive = { ...connector, toEnvelope: async () => {
    reads++;
    return { skip: { code: "export_limit", reason: "Export exceeded the size limit." } };
  } };
  await h.run();
  assert.equal(reads, 1);
  const held = h.state.drive_failures["drive:document"];
  assert.equal(held.code, "export_limit");
  held.code = "unread_input_held";
  delete h.state.unread_inputs.items["drive:document"].drive_skip_code;
  h.calls.length = 0;
  const result = await h.run();
  assert.ok(h.calls.some(call => call.id === item.id && !call.media));
  assert.equal(result.complete, false);
  assert.equal(h.receipts.at(-1).docs_failed, 1);
  const restarted = harness({ state: structuredClone(h.state), pages: {
    next: { changes: [], newStartPageToken: "terminal" },
  } });
  await restarted.run();
  assert.ok(restarted.calls.some(call => call.page === "next"));
  assert.equal(restarted.calls.some(call => call.id === item.id), false);
  assert.equal(restarted.receipts.at(-1).status, "error");
  assert.equal(reads, 1);
});

test("a later unread observation cannot borrow the old exclusion for the same version", async () => {
  const item = file("opaque", "reviewed", { name: "opaque.zzz" });
  const changes = [{ fileId: item.id, file: item }];
  const h = harness({ state: { sync_token: "initial" }, pages: {
    initial: { changes, newStartPageToken: "again" }, again: { changes, newStartPageToken: "terminal" },
  } });
  await h.run();
  const uid = "drive:opaque";
  const { revision } = h.state.unread_inputs.items[uid];
  // A checkpoint can save the new reader observation before the outer file result.
  recordUnreadInput(h.state, uid, revision, { observation: { state: "password_protected" }, skip: {} }, Date.parse(stamp));
  const result = await h.run();
  assert.equal(result.scanned, 1);
  assert.equal(result.complete, false);
  assert.equal(h.receipts.at(-1).docs_failed, 1);
  assert.equal(h.receipts.at(-1).unread_inputs.reasons.password_protected, 1);
});

test("a repeat Drive exclusion still reports a stale indexed copy as a failure", async () => {
  const item = file("oversized", "reviewed", { size: String(drive.DOWNLOAD_LIMIT + 1) });
  const changes = [{ fileId: item.id, file: item }];
  const h = harness({ state: { sync_token: "initial", done: { "drive:oversized": "older" } }, pages: {
    initial: { changes, newStartPageToken: "again" }, again: { changes, newStartPageToken: "terminal" },
  } });
  await h.run();
  const result = await h.run();
  assert.equal(result.scanned, 1);
  assert.equal(result.feed_caught_up, true);
  assert.equal(h.state.done["drive:oversized"], "older");
  assert.equal(result.complete, false);
  assert.equal(h.receipts.at(-1).status, "error");
  assert.equal(h.receipts.at(-1).docs_failed, 1);
  assert.equal(h.receipts.at(-1).docs_refused, 1);
});

test("expired change tokens fail visibly and preserve the token without walk or reseed", async () => {
  const h = harness({ state: { sync_token: "expired-page" } });
  let reached = 0;
  h.options.drive = { ...h.options.drive, listChangePage: async () => { reached++; throw new drive.DriveError("expired", 410, "expired"); } };
  await assert.rejects(h.run(), (error) => error.status === 410);
  assert.equal(reached, 1);
  assert.equal(h.state.sync_token, "expired-page");
  assert.match(h.state.drive_incremental_error, /No full walk or reseed/);
  assert.equal(h.receipts.at(-1).walk_complete, false);
  assert.equal(h.calls.length, 0);
});

test("local Drive status reads no credential or provider and names exact failed file and reason", async () => {
  const h = harness({ state: { sync_token: "saved-page", drive_change_token_at: stamp,
    drive_pending_removals: { "drive:removed": { id: "removed" },
      "drive:old-review": { id: "old-review", reason: "legacy_owner_review" } },
    drive_failures: { "drive:oversize": { id: "oversize", name: "oversize.txt", reason: "over the 8MB limit" } } } });
  let output = "";
  h.options.write = (value) => { output += value; };
  h.options.resolveAdminKey = () => { throw new Error("credential path reached"); };
  await h.run({ status: true });
  assert.match(output, /Pending owner removal decisions: 1/);
  assert.match(output, /^Retained old reviews: 1$/m);
  assert.match(output, /oversize.txt \[oversize\]: over the 8MB limit/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.receipts.length, 0);
});

test("explicit file limits resume within the persisted page and remain partial in load", async () => {
  const files = [file("first"), file("last")];
  const h = harness({ state: { sync_token: "old-page" }, pages: { "old-page": { changes: files.map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  const first = await h.run({ limit: "1" });
  assert.equal(h.sent.length, 1);
  assert.equal(h.state.drive_change_page.offset, 1);
  assert.equal(describeLoadResult(first).refreshSucceeded, false);
  const last = await h.run({ limit: "1" });
  assert.equal(last.complete, true);
  assert.equal(describeLoadResult(last).refreshSucceeded, true);
  assert.equal(h.sent.length, 2);
});

test("a split-document rejection keeps its file checkpoint unaccepted and retries every part", async () => {
  const f = file("split"), h = harness({ state: { sync_token: "old-page" },
    pages: { "old-page": { changes: [{ fileId: f.id, file: f }], newStartPageToken: "done-page" },
      "done-page": { changes:[],newStartPageToken:"done-page" } } });
  const lib = h.options.ingestLib;
  h.options.ingestLib = async () => ({ ...await lib(), splitOversized: (e) => [e, { ...e, source_id: `${e.source_id}:part:2` }] });
  let reject = true, reached = 0;
  const send = h.options.sendBatches;
  h.options.sendBatches = async (args) => {
    reached++;
    if (!reject) return send(args);
    for (const item of args.groups.flat()) args.onResult(item, { status: item.envelope.source_id.includes(":part:") ? "failed" : "created" });
    return { created: 1, failed: 1 };
  };
  // R6 settles the feed independently from this durable retry. Logical
  // acceptance still requires every part, and an ordinary pass retries it.
  const failed = await h.run();
  assert.equal(failed.complete, false);
  assert.equal(h.state.drive_failures['drive:split'].code, 'ingest_write_failed');
  assert.equal(reached, 1, "real writer decision reached");
  assert.equal(h.state.done["drive:split"], undefined);
  assert.equal(h.state.sync_token, "done-page");
  reject = false;
  const resumed = await h.run();
  assert.equal(resumed.feed_caught_up, true);
  assert.equal(resumed.complete, false, "obsolete representation review stays visible");
  assert.equal(resumed.pending_removals, 1);
  assert.equal(resumed.created, 1, "file count must not count physical parts twice");
  assert.deepEqual(h.sent.map((e) => e.source_id), ["split", "split:part:2"]);
});

for (const [label, outcome] of [
  ['unsupported', { skip:{ code:'unsupported_type',reason:'No supported text extractor.' } }],
  ['unreadable', { skip:{ code:'extraction_refused',reason:'The source could not be read.' } }],
  ['too large', { skip:{ code:'oversize',reason:'Over the bounded download limit.' } }],
]) test(`R3 fail-safe: ${label} remains visible while the token and later changes advance`, async()=>{
  const h=harness({ state:{ sync_token:'old-page' },pages:{ 'old-page':{
    changes:[file('held'),file('control')].map(f=>({ fileId:f.id,file:f })),newStartPageToken:'done-page' } } });
  const connector=h.options.drive;
  let decisions=0;
  h.options.drive={ ...connector,toEnvelope:async(get,f,config)=>{
    if(f.id==='held'){ decisions++; return outcome; } return connector.toEnvelope(get,f,config);
  } };
  const result=await h.run();
  assert.equal(decisions,1,'permanent extraction decision reached');
  assert.equal(result.skipped,1); assert.equal(result.complete,false); assert.equal(result.feed_caught_up,true);
  assert.equal(h.state.sync_token,'done-page'); assert.deepEqual(h.sent.map(e=>e.source_id),['control']);
  assert.equal(h.state.drive_failures['drive:held'].reason,outcome.skip.reason);
  assert.equal(h.state.drive_failures['drive:held'].retryable,false);
});

for(const [label,first,second,settles] of [
  ['known admission', { code:'retained_prior_revision_limit',retryable:false,retry_class:'owner_recovery' },null,true],
  ['unknown nonretryable code', { code:'unknown_failure',retryable:false,retry_class:'owner_recovery' },null,false],
  ['contradictory retry flag', { code:'retained_prior_revision_limit',retryable:true,retry_class:'retry' },null,false],
  ['mixed transient and admission', { code:'retained_prior_revision_limit',retryable:false,retry_class:'owner_recovery' },
    { code:'ingest_write_failed',retryable:true,retry_class:'retry' },false],
]) test(`R3 split receipts: ${label} has an explicit cursor decision and an accepted control`, async()=>{
  const h=harness({state:{sync_token:'old-page'},pages:{'old-page':{
    changes:[file('held'),file('control')].map(f=>({fileId:f.id,file:f})),newStartPageToken:'done-page'}}});
  const lib=h.options.ingestLib;
  h.options.ingestLib=async()=>({...await lib(),splitOversized:e=>e.source_id==='held'&&second
    ? [e,{...e,source_id:`${e.source_id}:part:2`}]:[e]});
  const send=h.options.sendBatches; let decisions=0;
  h.options.sendBatches=async args=>{
    if(args.groups[0][0].envelope.source_id==='control') return send(args);
    for(const [i,item] of args.groups.flat().entries()){
      decisions++; args.onResult(item,{status:'failed',...(i===0?first:second),error:'Untrusted storage text is not a recovery explanation.'});
    }
    return {failed:second?2:1};
  };
  await h.run();
  assert.equal(decisions,second?2:1,'all failed-part decisions reached');
  assert.equal(h.state.sync_token,'done-page');
  assert.equal(h.sent.length,1,'durable retry gaps permit the healthy later control');
  assert.equal(h.state.drive_failures['drive:held'].retryable,!settles);
  assert.equal(h.state.drive_failures['drive:held'].parts.length,second?2:1);
  assert.doesNotMatch(h.state.drive_failures['drive:held'].reason,/Untrusted storage/);
  if(!settles){
    h.options.drive={...h.options.drive,listChangePage:async()=>({changes:[],nextToken:'done-page',terminal:true})};
    h.options.sendBatches=send; assert.equal((await h.run()).created,1,'ordinary retry repairs only the failed identity');
    assert.equal(h.state.drive_failures['drive:held'],undefined);
  }
});

test("reset retries held failures without discarding accepted versions or reseeding the feed", async () => {
  const h = harness({ state: { sync_token: "saved-page", done: { "drive:existing": "prior-version" },
    drive_failures: { "drive:held": { id: "held", name: "held.txt", reason: "prior failure" } } },
    entries: [file("held")], pages: { "saved-page": { changes: [], newStartPageToken: "done-page" } } });
  const result = await h.run({ reset: true });
  assert.ok(h.calls.some((c) => c.id === "held" && c.media), "retry decision reached");
  assert.equal(h.state.done["drive:existing"], "prior-version");
  assert.equal(h.state.sync_token, "done-page");
  assert.equal(h.calls.some((c) => c.id === "startPageToken"), false);
  assert.equal(result.complete, true);
});

test("path exclusions use the selected root path and hold the old copy without downloading", async () => {
  const h = harness({ state: { sync_token: "old-page", done: { "drive:excluded": "prior" } }, entries: [folder("sealed", "reviewed")],
    pages: { "old-page": { changes: [file("excluded", "sealed"), file("control")].map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  h.manifest.corpora.google_drive.exclude_paths = ["reviewed/sealed"];
  const result = await h.run();
  assert.equal(result.scanned, 2);
  assert.equal(h.state.drive_pending_removals["drive:excluded"].reason, "source_policy");
  assert.equal(h.state.done["drive:excluded"], "prior");
  assert.equal(h.calls.some((c) => c.id === "excluded" && c.media), false);
  assert.deepEqual(h.sent.map((e) => e.source_id), ["control"]);
});

test("direct My Drive files are scoped without following unselected child folders", async () => {
  const h = harness({ state: { sync_token: "old-page" }, entries: [folder("unselected", "account-root")],
    pages: { "old-page": { changes: [file("loose", "account-root"), file("outside", "unselected")].map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  h.manifest.corpora.google_drive.root_folder_ids = [];
  h.manifest.corpora.google_drive.include_my_drive_root_files = true;
  const result = await h.run();
  assert.equal(result.scanned, 2);
  assert.deepEqual(h.sent.map((e) => e.source_id), ["loose"]);
  assert.equal(h.sent[0].metadata.folder, null);
  assert.equal(h.calls.some((c) => c.id === "outside" && c.media), false);
});

for (const invalid of [
  { changes: [], nextPageToken: "old-page" },
  { changes: [], newStartPageToken: " spaced " },
  { changes: [{ fileId: "wrong", file: file("other") }], nextPageToken: "next", newStartPageToken: "done-page" },
  { changes: [ { fileId: "missing-metadata" } ], newStartPageToken: "old-page" },
]) test("invalid feed evidence cannot advance the checkpoint or enter the writer", async () => {
  const h = harness({ state: { sync_token: "old-page" }, pages: { "old-page": invalid } });
  await assert.rejects(h.run());
  assert.equal(h.calls.filter((c) => c.id === "changes").length, 1, "validation decision reached");
  assert.equal(h.state.sync_token, "old-page");
  assert.equal(h.sent.length, 0);
  const control = harness({ state: { sync_token: "old-page" }, pages: { "old-page": {
    changes: [{ fileId: "control", file: file("control") }], newStartPageToken: "done-page" } } });
  assert.equal((await control.run()).created, 1, "green feed control");
});

test("daily plan declares the same add/update-only Drive mode", async () => {
  const h = harness();
  const plan = await planDailyRefresh({ m: h.manifest, manifestPath: "manifest.json", principal: "fixture-principal",
    localTimezone: "UTC", planLoadFn: async () => [{ key: "google_drive", status: "ready", legs: [{ source: "drive" }] }] });
  assert.equal(plan.sources[0].key, "google_drive");
  assert.equal(plan.sources[0].sync_mode, "incremental_add_update_only");
  assert.equal(plan.sources[0].automatic_removals, false);
});

test("an empty terminal page may retain its token and still prove a no-change check", async () => {
  const h = harness({ state: { sync_token: "same-page" }, pages: { "same-page": { changes: [], newStartPageToken: "same-page" } } });
  const result = await h.run();
  assert.equal(h.calls.filter((c) => c.id === "changes").length, 1, "no-change decision reached");
  assert.equal(result.complete, true);
  assert.equal(result.feed_caught_up, true);
  assert.equal(h.state.sync_token, "same-page");
  assert.equal(h.state.drive_change_token_at, stamp);
  const control = harness({ state: { sync_token: "same-page" }, pages: { "same-page": {
    changes: [{ fileId: "control", file: file("control") }], newStartPageToken: "next-page" } } });
  assert.equal((await control.run()).created, 1);
});

test("cheap Drive skip settles fifty outside files without reading their metadata", async () => {
  const changes = Array.from({ length: 50 }, (_, i) => ({
    fileId: `outside-${i}`, file: file(`outside-${i}`, "unselected"),
  }));
  const h = harness({ state: { sync_token: "old-page", drive_retry_feed_pending: false },
    entries: [folder("unselected", "account-root")], compactSaves: true,
    pages: { "old-page": { changes, newStartPageToken: "done-page" } } });
  assert.equal((await h.run()).skipped, 50);
  const offsets = h.saves.flatMap(s => s.drive_change_page ? [s.drive_change_page.offset] : []);
  assert.deepEqual({ fileReads: h.calls.filter(c => c.id.startsWith("outside-")).length, offsets },
    { fileReads: 0, offsets: Array.from({ length: 51 }, (_, i) => i) },
    "no changed-file reads, one initial page save and one durable offset save per file");
  assert.equal(Object.keys(h.state.skipped).length, 50);
  assert.deepEqual(h.state.drive_pending_removals, {});
  assert.equal(h.state.sync_token, "done-page");
});

test("cheap Drive skip only settles proved outside files without a retained copy", async () => {
  const cases = [
    ["retained", "unselected", "reviewed"],
    ["unresolved", "unavailable", "reviewed"],
    ["in-scope", "reviewed", "unselected"],
    ["scope-error", "malformed", "reviewed"],
    ["invalid-parent", "", "reviewed"],
  ];
  const h = harness({ state: { sync_token: "old-page", done: { "drive:retained": "prior" } },
    entries: [folder("unselected", "account-root"), file("malformed"),
      ...cases.map(([id, , current]) => file(id, current))],
    pages: { "old-page": { changes: cases.map(([id, parent]) => ({ fileId: id, file: file(id, parent) })),
      newStartPageToken: "done-page" } },
    fault: url => url.pathname.endsWith("/unavailable") });
  const connector = h.options.drive;
  h.options.drive = { ...connector,
    getFileMetadata: connector.getFileMetadata, listChangePage: connector.listChangePage,
    toEnvelope: connector.toEnvelope,
    changeScope: (get, f, config) => f.parents[0] === "unavailable"
      ? { unresolved: { code: "ancestor_unavailable", reason: "Synthetic ancestor unavailable" } }
      : connector.changeScope(get, f, config),
  };
  await h.run();
  assert.deepEqual(h.sent.map(e => e.source_id), ["retained", "unresolved", "scope-error", "invalid-parent"]);
  for (const [id] of cases) assert.ok(h.calls.some(c => c.id === id && !c.media), id);
  assert.equal(h.state.skipped["drive:in-scope"], "outside the watched folders");
});

test("Drive persists the cleared retry turn before attempting a feed item", async () => {
  const change = { fileId: "control", file: file("control") };
  const h = harness({ state: { sync_token: "old-page", drive_retry_feed_pending: true },
    pages: { "old-page": { changes: [change], newStartPageToken: "done-page" } },
    fault: url => url.pathname.endsWith("/control") });
  const connector = h.options.drive;
  let attempted = false;
  h.options.drive = { ...connector, listChangePage: connector.listChangePage,
    getFileMetadata: async (get, id, config) => {
      if (id === "control") {
        attempted = true;
        assert.equal(h.saves.at(-1).drive_retry_feed_pending, false);
      }
      return connector.getFileMetadata(get, id, config);
    },
    changeScope: connector.changeScope,
  };
  await assert.rejects(h.run(), /synthetic transport interruption/);
  assert.equal(attempted, true);
});

test("Drive status reports the last settled change time while a page is pending and after catch-up", async () => {
  const times = ["2026-10-25T00:00:00.000Z", "2026-10-26T00:00:00.000Z"];
  const changes = times.map((time, i) => ({ time, fileId: `outside-${i}`, file: file(`outside-${i}`, "unselected") }));
  const h = harness({ state: { sync_token: "old-page" }, entries: [folder("unselected", "account-root")],
    pages: { "old-page": { changes, newStartPageToken: "done-page" },
      "done-page": { changes: [], newStartPageToken: "done-page" } } });
  const status = async () => {
    let output = "";
    h.options.write = value => { output += value; };
    await h.run({ status: true });
    return output;
  };
  await h.run({ limit: 1 });
  assert.equal(h.state.drive_change_page.offset, 1);
  const request = h.calls.find(c => c.id === "changes");
  assert.match(await status(), new RegExp(`Change feed position: ${times[0]}`));
  assert.match(request.fields, /changes\(fileId,removed,time,file\(/);

  const ingestLib = h.options.ingestLib;
  let interrupted = false;
  h.options.ingestLib = async () => {
    const lib = await ingestLib();
    return { ...lib, saveState: (path, state) => {
      if (!interrupted && state.drive_change_page?.offset === 2) {
        interrupted = true;
        throw new Error("Synthetic offset checkpoint failure");
      }
      lib.saveState(path, state);
    } };
  };
  await assert.rejects(h.run(), /Synthetic offset checkpoint failure/);
  assert.equal(h.state.drive_change_page.offset, 1);
  assert.match(await status(), new RegExp(`Change feed position: ${times[0]}`));

  await h.run();
  await h.run();
  assert.match(await status(), new RegExp(`Change feed position: ${times[1]}`));
});

test("a resumed page cannot download a file that has since moved out of scope", async () => {
  const h = harness({ state: { sync_token: "old-page", done: { "drive:moved": "prior" } },
    entries: [file("moved", "outside"), folder("outside", "account-root")],
    pages: { "old-page": { changes: [file("moved"), file("control")].map((f) => ({ fileId: f.id, file: f })), newStartPageToken: "done-page" } } });
  const result = await h.run();
  assert.equal(result.scanned, 2, "both current scope decisions reached");
  assert.equal(h.calls.some((c) => c.id === "moved" && c.media), false);
  assert.deepEqual(h.sent.map((e) => e.source_id), ["control"]);
  assert.equal(h.state.drive_pending_removals["drive:moved"].reason, "left_configured_roots");
});

test("a file no longer returned by metadata lookup is retained for review without holding later additions", async () => {
  const h = harness({ state: { sync_token: "old-page", done: { "drive:missing": "prior-version" } }, pages: { "old-page": {
    changes: [{ fileId: "missing", file: file("missing") }], nextPageToken: "next-page" },
  "next-page": { changes: [], nextPageToken: "last-page" },
  "last-page": { changes: [{ fileId: "control", file: file("control") }], newStartPageToken: "done-page" } } });
  const connector = h.options.drive;
  let reached = 0;
  h.options.drive = { ...connector, getFileMetadata: async (get, id) => {
    if (id === "missing") { reached++; throw new drive.DriveError("file not returned", 404, "notFound"); }
    return connector.getFileMetadata(get, id);
  } };
  const daily = await dailyDrive(h);
  const result = h.state.drive_incremental_last_run;
  assert.equal(reached, 1, "current metadata decision reached");
  assert.deepEqual(h.sent.map((e) => e.source_id), ["control"]);
  assert.equal(h.state.done["drive:missing"], "prior-version");
  assert.equal(h.state.drive_failures["drive:missing"].code, "file_unavailable");
  assert.equal(h.state.drive_pending_removals["drive:missing"].reason, "removed_or_access_lost");
  assert.equal(h.state.sync_token, "done-page");
  assert.equal(result.feed_caught_up, true);
  assert.equal(result.complete, false);
  assert.deepEqual(daily.sources.map(source => source.status), ['partial']);
  assert.match(daily.sources[0].reason, /copies retained/);
  assert.equal(daily.sources[0].freshness_advanced, true);
  assert.equal(h.receipts.at(-1).issue_code, "INGEST_FAILED");
  assert.equal(h.receipts.at(-1).docs_failed, 0);
});

for (const [label, bytes] of [["malformed JSON", "{"], ["missing done", JSON.stringify({ sync_token: "prior-page" })],
  ["invalid cursor", JSON.stringify({ done: {}, sync_token: 42 })]]) {
  test(`DRIVE-R3: existing ${label} is preserved by the real loader and command`, async () => {
    const h = harness();
    const checkpoint = join(h.manifestPath, "..", ".brain-ingest-drive.json");
    writeFileSync(checkpoint, bytes);
    let decisions = 0;
    h.options.ingestLib = async () => ({ batchStream, splitOversized, prefetch,
      loadState: (path, options) => { decisions++; return realLoadState(path, options); }, saveState: realSaveState });
    await assert.rejects(h.run(), /checkpoint.*recovery|checkpoint.*invalid/i);
    assert.equal(decisions, 1, "real checkpoint recovery decision reached");
    assert.equal(readFileSync(checkpoint, "utf8"), bytes, "failed checkpoint never overwritten");
    assert.equal(h.calls.length, 0, "no token reseed or provider request");
    assert.equal(h.receipts.length, 0, "no false source receipt");
  });
}

test("DRIVE-R3: real loader distinguishes a missing checkpoint seed from a valid cursor resume", async () => {
  for (const prior of [null, { version:1, done:{}, skipped:{}, sync_token:"prior-page" }]) {
    const h = harness({ pages: { "prior-page": { changes:[], newStartPageToken:"next-page" } } });
    const checkpoint = join(h.manifestPath, "..", ".brain-ingest-drive.json");
    if (prior) writeFileSync(checkpoint, JSON.stringify(prior));
    h.options.ingestLib = async () => ({ batchStream, splitOversized, prefetch, loadState:realLoadState, saveState:realSaveState });
    await h.run();
    assert.equal(h.calls.some(c => c.id === "startPageToken"), !prior);
    assert.equal(realLoadState(checkpoint).sync_token, prior ? "next-page" : "seed-page");
  }
});

test('an older or interrupted Worker update is rejected before checkpoint or source writes', async () => {
  const h = harness();
  let compatibility = 0;
  h.options.verifyDriveIncrementalWorker = async () => { compatibility++; throw new Error('retained revision protocol unavailable'); };
  await assert.rejects(h.run(), /retained revision protocol/);
  assert.equal(compatibility, 1, 'paired-runtime decision reached');
  assert.equal(h.calls.length, 0);
  assert.equal(h.receipts.length, 0);
  assert.equal(h.saves.length, 0);
  const control = harness();
  control.options.verifyDriveIncrementalWorker = async () => { compatibility++; };
  assert.equal((await control.run()).seeded, true, 'compatible Worker green control');
  assert.equal(compatibility, 2);
});


test("DRIVE-R3: an existing broken checkpoint link is a recovery condition, never first use", async () => {
  const h = harness();
  const checkpoint = join(h.manifestPath, "..", ".brain-ingest-drive.json");
  symlinkSync(join(h.manifestPath, "..", "absent-target"), checkpoint, process.platform === 'win32' ? 'junction' : 'file');
  let reads = 0;
  h.options.ingestLib = async () => ({ batchStream, splitOversized, prefetch,
    loadState: (path, options) => { reads++; return realLoadState(path, options); }, saveState: realSaveState });
  await assert.rejects(h.run(), /checkpoint.*recovery/i);
  assert.equal(reads, 1, "checkpoint artifact decision reached");
  assert.equal(lstatSync(checkpoint).isSymbolicLink(), true);
  assert.equal(h.calls.length, 0);
  assert.equal(h.receipts.length, 0);
});

test('mutating full-walk review cannot reopen an unbounded legacy writer', async () => {
  const h = harness();
  let credentials = 0;
  h.options.resolveAdminKey = () => { credentials++; return 'unreachable'; };
  await assert.rejects(h.run({ 'full-walk-review':true }), error =>
    error.supportCode === 'CONFIG_INVALID' && /full-walk.*read-only/i.test(error.message));
  assert.equal(credentials, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.receipts.length, 0);
  assert.equal(h.saves.length, 0);
  const control = harness();
  assert.equal((await control.run()).seeded, true, 'bounded incremental writer control');
});

test('unread scanned Drive files retain a stable recovery identity without re-reading on quiet feeds', async()=>{
  const scan=file('synthetic-unread-scan','reviewed',{name:'synthetic.pdf',mimeType:'application/pdf'});
  const good=file('synthetic-readable-sibling');
  const h=harness({state:{sync_token:'before'},pages:{
    before:{changes:[{fileId:scan.id,file:scan},{fileId:good.id,file:good}],newStartPageToken:'after'},
    after:{changes:[],newStartPageToken:'after'},
  },entries:[scan,good],readMedia:id=>id===scan.id?scanPdf():content});
  await h.run();
  assert.ok(h.calls.some(c=>c.id===scan.id && c.media),'the real Drive scan reader was reached');
  assert.ok(h.sent.some(e=>e.source_id===good.id),'the good sibling reached storage');
  const entry=h.state.unread_inputs.items[`drive:${scan.id}`];
  assert.equal(entry.reason,'scan');assert.equal(entry.status,'review');assert.equal(entry.coverage.pages,1);
  assert.equal(h.receipts.at(-1).unread_inputs.count,1);
  const status=describeLoadResult({created:1,updated:0,unchanged:0,complete:true,unread_inputs:h.receipts.at(-1).unread_inputs});
  assert.equal(status.refreshSucceeded,true,'unread coverage does not stop a finished source check');
  assert.match(status.text,/could not be fully read/);
  const reads=h.calls.filter(c=>c.id===scan.id && c.media).length;
  await h.run();
  assert.equal(h.calls.filter(c=>c.id===scan.id && c.media).length,reads,'a quiet feed does not erase or hot-retry the scan');
  assert.equal(h.receipts.at(-1).unread_inputs.count,1);
});

test('an older held Drive scan enters recovery on a quiet feed and an explicit retry can settle it',async()=>{
  const scan=file('synthetic-legacy-scan','reviewed',{name:'synthetic.pdf',mimeType:'application/pdf'});
  const uid=`drive:${scan.id}`;
  const h=harness({state:{sync_token:'quiet',drive_failures:{[uid]:{id:scan.id,name:scan.name,
    reason:'Synthetic closed scan observation',code:'extraction_refused',failure_class:'no_text_layer',retryable:false,
    version:drive.driveVersion(scan,'reviewed'),observed_at:stamp}}},pages:{quiet:{changes:[],newStartPageToken:'quiet'}},
    entries:[scan],readMedia:()=>content});
  await h.run();
  assert.ok(h.calls.some(c=>c.id==='changes'),'the actual quiet feed was checked');
  assert.equal(h.state.unread_inputs?.items?.[uid]?.reason,'scan','legacy closed reader state must enter the queue without another download');
  assert.equal(h.calls.filter(c=>c.media && c.id===scan.id).length,0);
  // Owner-requested reset uses the existing retry boundary, with readable bytes supplied at that original identity.
  scan.name='synthetic.txt';scan.mimeType='text/plain';
  await h.run({reset:true});
  assert.ok(h.sent.some(e=>e.source_id===scan.id),'the explicit retry reached the real writer');
  assert.equal(h.state.unread_inputs.items[uid],undefined);
});

test('an approved OCR policy change reopens an accepted partial original instead of borrowing its stored hash',async()=>{
  const partial=file('synthetic-partial','reviewed',{name:'synthetic.pdf',mimeType:'application/pdf'});
  const h=harness({state:{sync_token:'before'},pages:{before:{changes:[{fileId:partial.id,file:partial}],newStartPageToken:'quiet'},
    quiet:{changes:[],newStartPageToken:'quiet'}},entries:[partial],readMedia:()=>textPdf('The synthetic statement records a closing amount of 125 units.')});
  await h.run();
  assert.ok(h.state.done[`drive:${partial.id}`],'the partial native reading was actually accepted');
  assert.equal(h.state.unread_inputs.items[`drive:${partial.id}`].reason,'partial');
  const reads=h.calls.filter(c=>c.id===partial.id && c.media).length;
  h.manifest.safety.ocr.enabled=true;
  await h.run();
  assert.equal(h.calls.filter(c=>c.id===partial.id && c.media).length,reads+1,'the approved policy change reaches the original reader despite stored acceptance');
});

test("a completed C10R folder retries an unchanged PNG previously set aside as media",async () => {
  const photo=file("unchanged-photo","reviewed",{name:"scan.png",mimeType:"image/png",size:"100"});
  const version=drive.driveVersion(photo,"reviewed");
  const h=harness({entries:[photo],state:{sync_token:"prior",drive_first_load:[{id:"reviewed",shallow:false}],
    drive_failures:{"drive:unchanged-photo":{id:photo.id,name:photo.name,version,reason:"image/png carries no text",
      code:"non_text_media",retryable:false,observed_at:stamp}}},
    readMedia:()=>Buffer.from("89504e470d0a1a0a","hex"),
    pages:{prior:{changes:[],newStartPageToken:"after"}}});
  h.manifest.safety.ocr.enabled=true;
  let calls=0;
  h.options.makeOcrCallback=()=>Object.assign(()=>{}, {maxPages:40,photo:async()=>{
    calls++;return {text:content,provenance:{text_source:"ocr",text_reliable:false,pages_read:1,pages_total:1}};
  }});
  const result=await h.run();
  assert.equal(calls,1);
  assert.equal(result.created,1);
  assert.equal(h.state.drive_failures["drive:unchanged-photo"],undefined);
});

test("Drive retries a temporary upload write once in the same run and verifies the file before settlement", async () => {
  for (const persistent of [false, true]) {
    const f = file("transient");
    const h = harness({ state: { sync_token: "old-page" }, pages: {
      "old-page": { changes: [{ fileId: f.id, file: f }], newStartPageToken: "done-page" },
    } });
    const send = h.options.sendBatches, proof = h.options.readCurrentIngestParts;
    const posts = [], waits = [];
    let reads = 0;
    h.options.ingestRetrySleep = async ms => waits.push(ms);
    h.options.readCurrentIngestParts = async args => { reads++; return proof(args); };
    h.options.sendBatches = async args => {
      assert.equal(h.state.done["drive:transient"], undefined);
      const item = args.groups[0][0];
      posts.push(structuredClone(item.envelope));
      if (posts.length === 2 && !persistent) return send(args);
      args.onResult(item, { status: "failed", code: "ingest_write_failed", retryable: true, retry_class: "retry" });
      return { failed: 1 };
    };
    const result = await h.run();
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0], posts[1]);
    assert.equal(waits.length, 1);
    assert.equal(h.calls.filter(call => call.media).length, 1);
    assert.equal(result.complete, !persistent);
    assert.equal(reads, persistent ? 0 : 1);
    assert.equal(Boolean(h.state.done["drive:transient"]), !persistent);
    assert.equal(Boolean(h.state.drive_failures["drive:transient"]?.retryable), persistent);
  }
});
