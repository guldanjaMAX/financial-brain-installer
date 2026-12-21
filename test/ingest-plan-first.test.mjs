import { gmailPolicyFingerprint } from '../connectors/gmail.mjs';
import { currentPartsFixture, driveChangesFixture } from './helpers/current-sync-fixture.mjs';
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cmdIngestLocal, cmdIngestProvider, cmdIngestRemote, cmdIngestCalendar, credentialScannerFingerprint } from "../brain.mjs";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";
import { batchStream, splitOversized, prefetch, removedSinceLastRun } from "../ingest/run.mjs";

// Exercise the actual ingest orchestrator. Provider and authenticated storage
// are in-process doubles; an unexpected fetch must never leave this process.
globalThis.fetch = async () => { throw new Error("unexpected network attempt"); };

test("ordinary Drive changes preserve additions and retain a small removal decision", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ingest-plan-")));
  const manifestPath = join(root, "manifest.json");
  const manifest = {
    brain: { domain: "fixture.invalid" },
    corpora: { google_drive: { root_folder_ids: ["fixture-root"] } },
    safety: { ocr: { enabled: false }, credential_scanner: { enabled: true } },
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const ids = Array.from({ length: 20 }, (_, i) => `item${i}`);
  const store = ingestPlanStore();
  const stored = new Set(ids.map((id) => `drive:${id}`));
  for (const uid of stored) store.put(uid);
  const state = { version: 1, done: {}, skipped: {}, sync_token: "prior-cursor",
    credential_scanner_fingerprint: credentialScannerFingerprint(true) };
  let inventoryReads = 0;
  const inventoryRequests = [];
  const sent = [];
  const forgotten = [];
  const key = randomBytes(32).toString("hex");
  const parts = currentPartsFixture();
  const options = {
    verifyDriveIncrementalWorker: async () => {}, readDriveFamily: async () => true,
    readCurrentIngestParts: parts.read, driveNow: () => Date.parse("2026-11-01T00:00:00Z"),
    removalPlanRequest: store.request,
    removalPlanRuntime: () => "fixture-runtime",
    withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
    resolveBaseUrl: async () => "https://fixture.invalid",
    resolveAdminKey: () => key,
    getAccessToken: async () => key,
    ingestLib: async () => ({ batchStream, splitOversized, prefetch,
      loadState: () => state, saveState() {} }),
    drive: {
      startPageToken: async () => "next-cursor",
      listRootedFiles: async function* () {
        for (const id of [...ids, "added"]) yield { id, name: `${id}.txt`,
          mimeType: "text/plain", parents: ["fixture-root"] };
      },
      updateFolderIndex: () => ({}), folderPathFor: () => "",
      exclusionReason: (file) => file.id === "item0" ? "excluded by source policy" : null,
      driveVersion: (file) => `v-${file.id}`,
      toEnvelope: async (_token, file) => ({ version: `v-${file.id}`, envelope: {
        source_type: "drive", source_id: file.id, title: "Synthetic document",
        content: "A readable synthetic document for the offline test.",
      } }),
    },
    listStoredSourceFamilies: async ({ uids, requireIndexed }) => {
      inventoryReads++;
      inventoryRequests.push({uids,requireIndexed});
      return new Set(uids.filter(uid=>stored.has(uid)));
    },
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) {
        sent.push(item.envelope.source_id);
        stored.add(`drive:${item.envelope.source_id}`);
        store.put(`drive:${item.envelope.source_id}`);
        onResult(item, { status: "created" });
        parts.accept(item.envelope);
      }
      return { created: groups.flat().length };
    },
    reconcileDocumentFamilies: async () => 0,
    applyDriveRemovals: async ({ uids }) => {
      for (const uid of uids) { forgotten.push(uid); stored.delete(uid); }
      return { applied: uids.length, pending: 0 };
    },
    postSourceReceipt: async () => ({}),
  };
  // Reviewed Drive R6 replaces mirror inventory/removal planning with changes.
  const feed = driveChangesFixture(options.drive, ["item0", "added"].map(id => ({ id,
    name: `${id}.txt`, mimeType: "text/plain", parents: ["fixture-root"] })));
  options.drive = feed.drive;
  try {
    const result = await cmdIngestRemote(manifest, manifestPath, { from: "drive" }, options);
    assert.equal(feed.calls.pages, 1, "nonempty changes page reached the decision");
    assert.equal(feed.calls.metadata, 3, "includes approved-root readback after item work");
    assert.deepEqual(sent, ["added"], "healthy addition landed beside the held decision");
    assert.equal(stored.size, 21);
    assert.deepEqual(forgotten, [], "incremental ingest never applies a removal");
    assert.equal(inventoryReads, 1, "the new decision receives one bounded absence check");
    assert.deepEqual(inventoryRequests, [{uids:['drive:item0'],requireIndexed:true}],
      "decision verification cannot widen to an unfiltered corpus inventory");
    assert.equal(store.calls.preview, 0);
    assert.equal(store.calls.apply, 0);
    assert.equal(state.ingest_removal_plan, undefined);
    assert.equal(state.drive_pending_removals["drive:item0"].reason, "source_policy");
    assert.equal(state.drive_pending_removals["drive:item0"].stored_verified, true,
      "the real held-family decision survives the reached indexed inventory check");
    assert.ok(stored.has("drive:item0"), "old source text remains available");
    assert.ok(state.done["drive:added"]);
    assert.equal(state.sync_token, "next-cursor");
    assert.equal(result.complete, false, "pending review cannot certify complete coverage");
    store.db.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const source of ["upload", "gmail", "microsoft"]) {
  test(`${source} ingest saves accepted work and an exact owner removal plan before apply`, async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ingest-source-plan-")));
    const manifestPath = join(root, "manifest.json");
    const manifest = {
      brain: { domain: "fixture.invalid" },
      corpora: { microsoft: { enabled: true } },
      safety: { credential_scanner: { enabled: true }, ocr: { enabled: false } },
    };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const store = ingestPlanStore();
    const ids = Array.from({ length: 20 }, (_, i) => `item${i}`);
    for (const id of ids) store.put(`${source}:${id}`);
    if (source !== "microsoft") store.put(`${source}:item1#part1of2`, { part_of: "item1" });
    let state = { version: 1, done: Object.fromEntries(ids.map((id) => [
      source === "upload" ? id : `${source}:${id}`, "old-version",
    ])), skipped: {}, credential_scanner_fingerprint: credentialScannerFingerprint(true) };
    if (source === "gmail") {
      // Reviewed bounded windows require explicit provider deletion evidence.
      state.history_id = "prior-history";
      state.gmail_policy_fingerprint = gmailPolicyFingerprint({ credentialScannerFingerprint: credentialScannerFingerprint(true) });
    }
    let providerCursorWrites = 0;
    let providerCheckpoint = "prior-provider-cursor";
    let accepted = 0;
    const parts = currentPartsFixture();
    const key = randomBytes(32).toString("hex");
    const envelope = (id) => ({ source_type: source, source_id: id, title: "Synthetic document",
      content: "Readable source content for this synthetic ingest." });
    const active = ids.slice(1).concat("added");
    const options = {
      readCurrentIngestParts: parts.read,
      withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
      resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => key,
      getAccessToken: async () => key,
      removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime",
      ingestLib: async () => ({ batchStream, splitOversized, prefetch, removedSinceLastRun,
        loadState: () => state, saveState: (_path, next) => { state = next; },
        walk: () => ({ files: active.map((rel) => ({ rel, name: rel })), skipped: [], complete: true }),
        prepare: async (file) => ({ hash: "new-version", envelope: envelope(file.rel) }),
      }),
      listStoredSourceFamilies: store.inventory,
      sendBatches: async ({ groups, onResult }) => {
        for (const item of groups.flat()) {
          store.put(`${source}:${item.envelope.source_id}`, item.envelope.metadata);
          accepted++;
          onResult(item, { status: "updated" });
          parts.accept(item.envelope);
        }
        return { updated: groups.flat().length };
      },
      gmail: { currentHistoryId: async () => "next-cursor", listMessages: () => active,
        listMessagePage: async () => ({ ids: active, nextPageToken: null }),
        messagePolicy: async () => ({ allowed: true }),
        listHistory: async () => ({ ids: active, deletedIds: ["item0"], historyId: "next-history" }),
        toEnvelope: async (_token, id) => ({ version: "new-version", envelope: envelope(id) }) },
      oauth: {
        loadProviderSyncState: () => ({ cursor: providerCheckpoint }),
        saveProviderSyncState: () => { providerCursorWrites++; },
        providerAccessToken: async () => ({ accessToken: key, connection: {} }),
      },
      sync: async () => ({
        documents: [envelope("added")], deletions: [{ source_type: source, source_id: "item0" }],
        outcome: { kind: "completed" }, proposed_cursor: "next-provider-cursor", cursor_can_advance: true,
      }),
      requestIngestBatch: async ({ docs }) => {
        for (const doc of docs) { store.put(`${source}:${doc.source_id}`, doc.metadata); accepted++; }
        return { results: docs.map((doc) => ({ source_id: doc.source_id, status: "created" })) };
      },
      applyDriveRemovals: async () => { throw new Error("unreviewed removal reached"); },
      reconcileDocumentFamilies: async () => { throw new Error("unreviewed reconciliation reached"); },
      postSourceReceipt: async () => ({}), reportBacklog: async () => ({}),
    };
    try {
      const run = source === "upload" ? cmdIngestLocal : source === "microsoft" ? cmdIngestProvider : cmdIngestRemote;
      const flags = source === "upload" ? { source, path: root } : { from: source, source };
      if (source === "gmail") {
        const result = await run(manifest, manifestPath, flags, options);
        assert.ok(result.pending_removals > 0, "Gmail exposes the retained owner decision without stopping new mail");
        assert.equal(state.history_id, "next-history", "the accepted history window advances beside owner review");
      } else {
        await assert.rejects(run(manifest, manifestPath, flags, options), { code: "SAFETY_REVIEW_REQUIRED" });
      }
      assert.ok(accepted > 0);
      assert.ok(store.calls.inventory > 0 && store.calls.preview > 0);
      assert.equal(store.calls.apply, 0);
      const targets = state.ingest_removal_plan.targets;
      assert.deepEqual(targets, ["microsoft", "gmail"].includes(source) ? [`${source}:item0`]
        : [`${source}:item0`, `${source}:item1#part1of2`]);
      assert.ok(store.uids().includes(`${source}:added`));
      const applyFlags = { source, ...(source === "microsoft" ? { from: source } : {}),
        "apply-removals": state.ingest_removal_plan.fingerprint,
        ...(source === "gmail" ? { "approve-removals": state.ingest_removal_plan.sourcePlan.fingerprint } : {}) };
      await assert.rejects(run(manifest, manifestPath, { ...applyFlags, "apply-removals": "f".repeat(64) }, options));
      assert.equal(store.calls.apply, 0);
      if (source === "microsoft") {
        providerCheckpoint = "changed-provider-cursor";
        await assert.rejects(run(manifest, manifestPath, applyFlags, options), /Provider cursor state changed/);
        assert.equal(store.calls.apply, 0);
        providerCheckpoint = "prior-provider-cursor";
      }
      const result = await run(manifest, manifestPath, applyFlags, options);
      assert.equal(result.removed, targets.length);
      assert.equal(store.calls.apply, 1);
      assert.ok(store.uids().includes(`${source}:added`));
      assert.ok(store.uids().includes(`${source}:item1`));
      if (source === "gmail") assert.ok(store.uids().includes("gmail:item1#part1of2"),
        "reviewed single-part settlement retains an obsolete sibling for separate owner review");
      for (const uid of targets) assert.equal(store.uids().includes(uid), false);
      assert.equal(providerCursorWrites, 0);
    } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
  });
}

test("a changed scan with OCR off preserves its old family and accepts a neighboring addition", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ingest-scan-plan-")));
  const manifestPath = join(root, "manifest.json");
  const manifest = { brain: { domain: "fixture.invalid" },
    safety: { ocr: { enabled: false }, credential_scanner: { enabled: true } } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const store = ingestPlanStore();
  store.put("upload:scan.pdf");
  const state = { version: 1, done: { "scan.pdf": "old-scan" }, skipped: {},
    credential_scanner_fingerprint: credentialScannerFingerprint(true) };
  let prepared = 0;
  try {
    const result = await cmdIngestLocal(manifest, manifestPath, { path: root, source: "upload" }, {
      withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
      resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => randomBytes(32).toString("hex"),
      removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime",
      ingestLib: async () => ({ batchStream, splitOversized, removedSinceLastRun,
        loadState: () => state, saveState() {},
        walk: () => ({ files: ["scan.pdf", "addition.txt"].map((rel) => ({ rel, name: rel })), skipped: [], complete: true }),
        prepare: async (file, { ocr }) => {
          prepared++;
          assert.equal(ocr, null);
          return file.rel === "scan.pdf" ? { hash: "new-scan", skip: { path: file.rel, reason: "scan needs OCR" } }
            : { hash: "addition", envelope: { source_type: "upload", source_id: file.rel,
              content: "A readable synthetic addition.", title: "Synthetic addition" } };
        },
      }),
      sendBatches: async ({ groups, onResult }) => {
        for (const item of groups.flat()) {
          store.put(`upload:${item.envelope.source_id}`);
          onResult(item, { status: "created" });
        }
        return { created: groups.flat().length };
      },
      listStoredSourceFamilies: store.inventory, postSourceReceipt: async () => ({}), reportBacklog: async () => ({}),
    });
    assert.equal(prepared, 2);
    assert.equal(result.created, 1);
    assert.equal(store.calls.apply, 0);
    assert.deepEqual(store.uids(), ["upload:addition.txt", "upload:scan.pdf"]);
    assert.equal(state.done["scan.pdf"], "old-scan");
  } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
});


test("Calendar cancellation saves an addition, marks the retained event and advances without removal", async () => {
  const store = ingestPlanStore();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ingest-calendar-plan-")));
  const path = join(root, "manifest.json");
  const manifest = { brain: { domain: "fixture.invalid" } };
  writeFileSync(path, JSON.stringify(manifest));
  let state = { primary: { sync_token: "prior" } };
  for (let index = 0; index < 20; index++) store.put(`calendar:item${index}`);
  let accepted = 0;
  let unreviewed = 0;
  const marked = [], receipts = [];
  const options = {
    withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
    resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => randomBytes(32).toString("hex"),
    getAccessToken: async () => { throw new Error("unexpected provider request"); },
    removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime",
    listStoredSourceFamilies: store.inventory,
    markCalendarCancellations: async ({ source, cancellations }) => {
      assert.equal(source, "calendar");
      for (const item of cancellations) {
        assert.ok(store.uids().includes(`calendar:${item.source_id}`), "the cancellation targets retained evidence");
        marked.push(item.source_id);
      }
      return cancellations.length;
    },
    loadCalendarState: () => state, saveCalendarState: (_path, next) => { state = next; },
    ingestLib: async () => ({ loadState: () => state, saveState: (_path, next) => { state = next; } }),
    googleCalendar: {
      syncAll: async () => ({ ok: true,
        documents: [{ source_type: "calendar", source_id: "added", content: "Synthetic event" }],
        deletions: [{ source_id: "item0" }],
        state: { primary: { sync_token: "next" } },
        summary: { events_seen: 2, calendars_ok: 1, skipped: 0 },
        calendars: [{ ok: true, mode: "incremental", authoritative_snapshot: true }],
      }),
      ingestEnvelopes: async () => { accepted++; store.put("calendar:added");
        return { created: 1, updated: 0, unchanged: 0, errors: [], refused: [] }; },
    },
    applyDriveRemovals: async ({ uids }) => { unreviewed++; return { applied: uids.length, pending: 0 }; },
    postSourceReceipt: async (_base, _key, receipt) => receipts.push(receipt),
  };
  try {
    const result = await cmdIngestCalendar(manifest, path, {}, options);
    assert.equal(accepted, 1);
    assert.deepEqual(marked, ["item0"], "the cancellation decision was reached");
    assert.equal(result.cancelled, 1);
    assert.equal(unreviewed, 0, "ordinary Calendar cancellation must not call forget");
    assert.equal(state.ingest_removal_plan, undefined);
    assert.equal(store.calls.preview, 0);
    assert.equal(store.calls.apply, 0);
    assert.ok(store.uids().includes("calendar:added"));
    assert.ok(store.uids().includes("calendar:item0"), "the cancelled event stays searchable");
    assert.equal(state.primary.sync_token, "next");
    assert.deepEqual(receipts.map(receipt => receipt.status), ["indexing", "ready"]);
  } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
});

// Exercise the scanner migration through the real CLI orchestrators and real
// Worker preview resolver. Provider data and storage are synthetic and local.
for (const source of ["upload", "drive"]) {
  for (const unverified of [false, true]) {
    test(`${source} credential-refused stored row holds scanner and cursor (unverified=${unverified})`, async () => {
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ingest-refused-plan-")));
      const manifestPath = join(root, "manifest.json");
      const manifest = { brain: { domain: "fixture.invalid" },
        corpora: { google_drive: { root_folder_ids: ["fixture-root"] } },
        safety: { credential_scanner: { enabled: true }, ocr: { enabled: false } } };
      writeFileSync(manifestPath, JSON.stringify(manifest));
      const store = ingestPlanStore();
      const files = [...Array.from({ length: 11 }, (_, i) => `item${i}.txt`), "secret.txt"];
      const refusedUid = `${source}:secret.txt`;
      for (const rel of files) store.put(`${source}:${rel}`);
      if (unverified) {
        store.db.exec("INSERT INTO source_original_id_key_state (tenant_id, signing_salt) VALUES ('primary', lower(hex(randomblob(32))))");
        store.db.prepare("UPDATE documents SET document_revision_id='rev-v1:' || lower(hex(randomblob(32))), source_original_binding_hash=? WHERE doc_uid=?")
          .run("sha256:" + "ab".repeat(32), refusedUid);
      }
      const PRE = "pre-upgrade-scanner-fingerprint";
      const CURRENT = credentialScannerFingerprint(true);
      let state = { version: 1,
        done: Object.fromEntries(files.map((rel) => [source === "upload" ? rel : `${source}:${rel}`, "old-version"])),
        skipped: {}, credential_scanner_fingerprint: PRE, sync_token: "prior-cursor" };
      const key = randomBytes(32).toString("hex");
      const credential = ["sk", "a".repeat(32)].join("-");
      let prepared = 0;
      let accepted = 0;
      let repaired = false;
      const parts = currentPartsFixture();
      const previews = [];
      const envelope = (rel) => {
        prepared++;
        return { source_type: source, source_id: rel, title: "Synthetic document",
          content: rel === "secret.txt" && !repaired ? `Synthetic scanner fixture ${credential}` : "Readable synthetic fixture content." };
      };
      const options = {
        withSourceIngestLock: async (_input, run) => run({ assertOwned() {} }),
        resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => key,
        getAccessToken: async () => key,
        removalPlanRequest: async (request) => {
          const result = await store.request(request);
          if (request.body.action === "preview") previews.push({ families: request.body.families, result });
          return result;
        },
        removalPlanRuntime: () => "fixture-runtime",
        ingestLib: async () => ({ batchStream, splitOversized, prefetch, removedSinceLastRun,
          loadState: () => state, saveState: (_path, next) => { state = structuredClone(next); },
          walk: () => ({ files: files.map((rel) => ({ rel, name: rel })), skipped: [], complete: true }),
          prepare: async (file) => ({ hash: `new-${file.rel}`, envelope: envelope(file.rel) }),
        }),
        drive: {
          startPageToken: async () => "next-cursor",
          listRootedFiles: async function* () {
            for (const id of files) yield { id, name: id, mimeType: "text/plain", parents: ["fixture-root"] };
          },
          updateFolderIndex: () => ({}), folderPathFor: () => "fixture-folder",
          exclusionReason: () => null, driveVersion: (file) => `new-${file.id}`,
          toEnvelope: async (_token, file) => ({ version: `new-${file.id}`, envelope: envelope(file.id) }),
        },
        listStoredSourceFamilies: async (request) => {
          const inventory = await store.inventory(request);
          return request.includeLabels ? { families: inventory, labels: new Map(), labelsAvailable: true, uidFilterAvailable: true } : inventory;
        },
        sendBatches: async ({ groups, onResult }) => {
          for (const item of groups.flat()) {
            accepted++;
            store.put(`${source}:${item.envelope.source_id}`, item.envelope.metadata, "v2");
            onResult(item, { status: "updated" });
            parts.accept(item.envelope);
          }
          return { updated: groups.flat().length };
        },
        applyDriveRemovals: async () => { throw new Error("unreviewed removal reached"); },
        reconcileDocumentFamilies: async () => { throw new Error("unreviewed reconciliation reached"); },
        postSourceReceipt: async () => ({}), reportBacklog: async () => ({}),
      };
      if (source === "drive") {
        const feed = driveChangesFixture(options.drive, files.map(id => ({ id, name: id,
          mimeType: "text/plain", parents: ["fixture-root"] })));
        Object.assign(options, { drive: feed.drive, verifyDriveIncrementalWorker: async () => {},
          readDriveFamily: async () => true, readCurrentIngestParts: parts.read,
          driveNow: () => Date.parse("2026-11-01T00:00:00Z") });
      }
      const run = (flags = {}) => source === "upload"
        ? cmdIngestLocal(manifest, manifestPath, { source, path: root }, options)
        : cmdIngestRemote(manifest, manifestPath, { from: "drive", ...flags }, options);
      try {
        let error;
        try { await run(); } catch (caught) { error = caught; }
        assert.equal(prepared, files.length, "scanner reached every synthetic source document");
        assert.equal(accepted, files.length - 1, "non-refused updates were saved before the decision");
        if (source === "drive") {
          // Reviewed R6 keeps source-policy refusals visible without removal authority.
          assert.equal(error, undefined);
          assert.equal(store.calls.inventory, 0);
          assert.equal(store.calls.preview, 0);
          assert.equal(state.drive_failures[refusedUid].code, "credential_refused");
          assert.equal(state.drive_incremental_last_run.complete, false);
          assert.equal(state.credential_scanner_fingerprint, PRE);
          assert.equal(state.sync_token, "next-cursor");
          assert.ok(store.uids().includes(refusedUid));
          assert.equal(store.calls.apply, 0);
          repaired = true;
          await run({ reset: true });
          assert.equal(state.drive_failures[refusedUid], undefined);
          assert.equal(state.drive_incremental_last_run.complete, true);
          assert.ok(state.drive_scanned_versions[refusedUid], "repaired green control earned scanner proof");
          assert.equal(store.calls.apply, 0);
          assert.equal(state.ingest_removal_plan, undefined);
        } else {
          assert.ok(store.calls.inventory > 0);
          assert.ok(previews.some(({ families, result }) =>
            families.some((family) => family.base_doc_uid === refusedUid && !family.keep_doc_uids.length) &&
            (unverified ? result.excluded_documents === 1 : result.targets.includes(refusedUid))),
          "the refused stored source target reached the Worker decision");
          assert.equal(error?.code, "SAFETY_REVIEW_REQUIRED");
          assert.equal(state.credential_scanner_fingerprint, PRE);
          assert.equal(state.sync_token, "prior-cursor");
          assert.ok(store.uids().includes(refusedUid));
          assert.equal(store.calls.apply, 0);
          assert.ok(state.skipped["secret.txt"]);
          if (unverified) assert.equal(state.ingest_removal_plan, undefined);
          else assert.deepEqual(state.ingest_removal_plan.targets, [refusedUid]);
          // Model the stored refusal being resolved outside ingestion. A fresh
          // scan with no remaining stored target must be allowed to commit.
          store.db.prepare("DELETE FROM documents WHERE doc_uid=?").run(refusedUid);
          await run();
          assert.equal(state.credential_scanner_fingerprint, CURRENT);
          assert.equal(state.sync_token, source === "drive" ? "next-cursor" : "prior-cursor");
          assert.equal(state.ingest_removal_plan, undefined);
          assert.equal(store.calls.apply, 0);
        }
      } finally { store.db.close(); rmSync(root, { recursive: true, force: true }); }
    });
  }
}

test("catch-up backs off and shrinks D1 batches without resending settled documents", async () => {
  const { requestIngestBatch } = await import("../brain.mjs");
  const docs = ["a", "b", "c", "d", "e"].map(source_id => ({ source_id }));
  const calls = [], waits = [];
  const send = fetchImpl => requestIngestBatch({ base: "https://fixture.invalid", docs,
    fetchImpl, sleep: async ms => waits.push(ms) });
  const response = await send(async (_url, request) => {
    const sent = JSON.parse(request.body).docs;
    calls.push(sent.map(d => d.source_id).join(""));
    if (calls.length === 1) return Response.json({ code: "D1_BUSY" },
      { status: 503, headers: { "Retry-After": "10" } });
    return Response.json({ results: sent.map(({ source_id }) =>
      source_id === "b" && calls.length === 2
        ? { source_id, status: "failed", retryable: true, error: "D1_ERROR: D1 DB is overloaded." }
        : { source_id, status: source_id === "c" ? "refused" : "created" }) });
  });
  assert.deepEqual(calls, ["abcde", "abc", "b", "de"]);
  assert.deepEqual(waits, [10000, 4000]);
  const body = JSON.parse(response.raw);
  assert.deepEqual(body.results.map(row => row.source_id), docs.map(row => row.source_id));
  assert.equal(body.created, 4);
  assert.equal(body.refused, 1);
  let attempts = 0;
  await assert.rejects(send(async () => ++attempts === 1
    ? Response.json({ code: "D1_BUSY" }, { status: 503 })
    : Response.json({ results: [] })), /not acknowledged/);
  assert.equal(attempts, 2);
});

test("D1 Retry-After cannot extend a catch-up deadline", async () => {
  const { requestIngestBatch } = await import("../brain.mjs");
  let clock = 0, calls = 0;
  await assert.rejects(requestIngestBatch({ base: "https://fixture.invalid", docs: [{ source_id: "a" }],
    now: () => clock, deadlineAt: 500, sleep: async ms => { clock += ms; },
    fetchImpl: async () => {
      calls++;
      return Response.json({ code: "D1_BUSY" }, { status: 503, headers: { "Retry-After": "10" } });
    },
  }), { reason: "requestDeadline" });
  assert.equal(clock, 500);
  assert.equal(calls, 1);
});
