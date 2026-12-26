/**
 * After the reader of sheets is repaired, a sheet that is saved already must be read once more.
 * Its file did not change, so without this it would keep the old text for good.
 * All names and figures here are made up.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cmdIngestLocal, cmdIngestRemote, credentialScannerFingerprint } from "../brain.mjs";
import * as google from "../connectors/google-drive.mjs";
import * as ingest from "../ingest/run.mjs";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";
const SHEET_READER = "column-names-1";

globalThis.fetch = async () => { throw new Error("unexpected network attempt"); };
const stamp = "2026-11-01T00:00:00.000Z";
const REPORT = "Example shop\nProfit and Loss by Month\n,Jan 2026,Feb 2026,Mar 2026,Total\nRent,100.00,100.00,100.00,300.00\nRepairs,,,40.00,40.00\n";
const NOTE = "The owner reviewed this synthetic project record and approved the next scheduled review for the plan.";
const send = (sent) => async ({ groups, onResult }) => {
  const tally = { created: 0, updated: 0, unchanged: 0, refused: 0, failed: 0 };
  for (const item of groups.flat()) { sent.push(item.envelope); tally.updated++; onResult?.(item, { status: "updated" }); }
  return tally;
};
const folderOf = (t) => { const at = realpathSync.native(mkdtempSync(join(tmpdir(), "sheet-again-"))); t.after(() => rmSync(at, { recursive: true, force: true })); return at; };

function driveRun(t, files, { daily = false, tooLarge } = {}) {
  const root = { id: "reviewed", name: "reviewed", mimeType: google.FOLDER_MIME, parents: [] };
  const byId = new Map([root, ...files].map((file) => [file.id, file]));
  const accepted = (file) => google.driveVersion(file, "reviewed");
  const state = { version: 1, skipped: {}, sync_token: "now", credential_scanner_fingerprint: credentialScannerFingerprint(true),
    done: Object.fromEntries(files.map((file) => [`drive:${file.id}`, accepted(file)])) };
  const reads = [], sent = [];
  const opts = { attempts: 1, fetchImpl: async (input) => {
    const url = new URL(input), id = decodeURIComponent(url.pathname.split("/").at(-1));
    if (id === "changes") return Response.json({ changes: [], newStartPageToken: "now" });
    if (url.searchParams.get("alt") === "media") { reads.push(id); return new Response(byId.get(id).name.endsWith(".csv") ? REPORT : NOTE); }
    return Response.json(byId.get(id));
  } };
  const drive = new Proxy(google, { get(target, name) {
    if (name === "listFolderPage") return undefined;
    if (name === "getFileMetadata") return (get, id, config) => target[name](get, id, { ...opts, ...config });
    if (name === "listChangePage") return (get, page, config) => target[name](get, page, { ...config, ...opts });
    if (name === "changeScope") return (get, file, config) => target[name](get, file, { ...config, opts });
    if (name === "toEnvelope") return (get, file, config) => {
      if (file.id !== tooLarge) return target[name](get, file, config, opts);
      reads.push(file.id);
      return { skip: { code: "download_limit", reason: "too large", retryable: false } };
    };
    return target[name];
  } });
  const manifest = { brain: { domain: "owner.invalid" }, corpora: { google_drive: { enabled: true, root_folder_ids: ["reviewed"] } },
    safety: { ocr: { enabled: false }, credential_scanner: { enabled: true } } };
  const path = join(folderOf(t), "manifest.json");
  writeFileSync(path, JSON.stringify(manifest));
  const run = (day = 0) => cmdIngestRemote(manifest, path, { from: "drive" }, {
    ...(daily && { dailyRecent: false, ingestDeadlineAt: Date.parse(stamp) + day * 86400000 + 300000 }),
    verifyDriveIncrementalWorker: async () => {}, readDriveFamily: async () => true,
    readCurrentIngestParts: async ({ envelopes, proof }) => ({ parts: envelopes || proof.parts, database: { instance: "1".repeat(32), nonce: "2".repeat(32), generation: 1 } }),
    drive, getAccessToken: async () => "synthetic", resolveBaseUrl: async () => "https://owner.invalid", resolveAdminKey: () => "synthetic",
    withSourceIngestLock: async (_input, action) => action({ assertOwned() {} }),
    ingestLib: async () => ({ ...ingest, loadState: () => state, saveState: () => {}, loadedStateDigest: undefined }),
    sendBatches: send(sent), postSourceReceipt: async () => {}, listOwnerRemovedFamilies: async () => new Set(),
    listStoredSourceFamilies: async () => { throw new Error("corpus inventory reached"); },
    applyDriveRemovals: async () => { throw new Error("automatic removal reached"); },
    driveNow: () => Date.parse(stamp) + day * 86400000, write: () => {},
  });
  return { state, reads, sent, run, accepted };
}
const driveFile = (id, name) => ({ id, name, mimeType: name.endsWith(".csv") ? "text/csv" : "text/plain", parents: ["reviewed"], size: "200", modifiedTime: stamp });

test("a saved Drive sheet is read once more, other files are left alone", async (t) => {
  const files = [driveFile("sheet", "profit.csv"), driveFile("note", "note.txt")];
  const h = driveRun(t, files);
  await h.run();
  assert.deepEqual(h.reads, ["sheet"]);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].content, /^Repairs \| Jan 2026: blank \| Feb 2026: blank \| Mar 2026: 40\.00 \| Total: 40\.00$/m);
  assert.equal(h.state.sheet_reader, SHEET_READER);
  assert.deepEqual(h.state.drive_restore_pending, {});
  assert.equal(h.state.done["drive:sheet"], h.accepted(files[0]));
  assert.equal(h.state.done["drive:note"], h.accepted(files[1]));
  await h.run();
  assert.deepEqual(h.reads, ["sheet"], "one time, not every day");
});

test("more sheets than one window can take are all read", async (t) => {
  const h = driveRun(t, Array.from({ length: 23 }, (_, i) => driveFile(`sheet-${i}`, `report ${i}.csv`)));
  for (let day = 0; day < 3; day++) {
    await h.run(day);
    await h.run(day);
    assert.equal(h.reads.length, Math.min(23, (day + 1) * 10));
    assert.equal(h.sent.length, h.reads.length);
  }
  assert.equal(new Set(h.reads).size, 23);
  assert.equal(h.reads.length, 23);
  assert.deepEqual(h.state.drive_restore_pending, {});
});

test("a saved sheet in a folder is sent once more, other files are left alone", async (t) => {
  const at = folderOf(t), root = join(at, "papers");
  mkdirSync(root);
  writeFileSync(join(root, "profit.csv"), REPORT);
  writeFileSync(join(root, "note.txt"), NOTE);
  writeFileSync(join(root, "stable.csv"), "Item,Count\nHardware,37\nSupplies,91\n");
  const manifest = { brain: { domain: "owner.invalid" }, corpora: { upload: { enabled: true, folders: [] } }, safety: { credential_scanner: { enabled: true } } };
  const path = join(at, "manifest.json");
  writeFileSync(path, JSON.stringify(manifest));
  const store = ingestPlanStore();
  t.after(() => store.db.close());
  const state = { version: 1, done: {}, skipped: {} }, sent = [];
  const deliver = async ({ groups, onResult }) => {
    const items = groups.flat();
    for (const { envelope } of items) store.put(`${envelope.source_type}:${envelope.source_id}`, envelope.metadata);
    return send(sent)({ groups, onResult });
  };
  const run = (day = 0) => cmdIngestLocal(manifest, path, { path: root, source: "papers" }, {
    ingestNowMs: () => Date.parse(stamp) + day * 86400000,
    ingestLib: async () => ({ ...ingest, loadState: () => structuredClone(state), saveState: (_path, next) => { for (const key of Object.keys(state)) delete state[key]; Object.assign(state, structuredClone(next)); } }),
    withSourceIngestLock: (_input, action) => action({ assertOwned() {} }),
    resolveBaseUrl: async () => "https://owner.invalid", resolveAdminKey: () => "synthetic", postSourceReceipt: async () => {},
    listStoredSourceFamilies: store.inventory, removalPlanRequest: store.request, removalPlanRuntime: () => "synthetic-runtime",
    reportBacklog: async () => {}, sendBatches: deliver,
  });
  await run();
  assert.deepEqual(sent.map((envelope) => envelope.source_id).sort(), ["note.txt", "profit.csv", "stable.csv"]);
  assert.equal(state.sheet_reader, SHEET_READER);
  const done = structuredClone(state.done);
  delete state.sheet_reader; // As saved by the version before.
  sent.length = 0;
  await run();
  assert.deepEqual(sent.map((envelope) => envelope.source_id), ["profit.csv"]);
  assert.deepEqual(state.done, done);
  sent.length = 0;
  await run();
  assert.deepEqual(sent, [], "one time, not every day");
  for (let i = 0; i < 13; i++) writeFileSync(join(root, `sheet-${i}.csv`), REPORT);
  await run(1);
  assert.equal(sent.length, 13, "new files are not delayed by upgrades");
  delete state.sheet_reader;
  sent.length = 0;
  await run(2);
  await run(2);
  assert.equal(sent.length, 10);
  await run(3);
  await run(4);
  assert.equal(sent.length, 14);
  assert.equal(new Set(sent.map(e => e.source_id)).size, 14);
});

test("an empty Drive checkpoint schedules no work, even on the following day", async t => {
  const h = driveRun(t, []);
  await h.run();
  assert.equal(h.state.sheet_reader, SHEET_READER);
  await h.run(1);
  assert.equal(h.state.sync_token, "now");
  assert.deepEqual(h.reads, []);
});

test("an unchanged table matches its previous content hash in an older cloud", async () => {
  const { readCurrentIngestParts } = await import("../operations/ingest-part-proof.mjs");
  const { extract } = await import("../ingest/extract.mjs");
  const { text } = await extract(Buffer.from("Item,Count\nHardware,37\nSupplies,91\n"), "stock.csv");
  // Captured from the prior reader on these same invented bytes and geometry.
  const parts = [{ source_id: "stock.csv", content_hash: "cd6d3409f41b9f133c51e60c4ccabbc795fdbb286da6a2461b7ebf10d3545b08", chunk_count: 1 }];
  let calls = 0;
  const check = content => readCurrentIngestParts({ base: "https://owner.invalid", source: "papers",
    envelopes: [{ source_id: "stock.csv", content }], request: async () => {
      calls++;
      return Response.json({ source: "papers", parts, geometry: { size: 1000, overlap: 100 },
        database: { instance: "a".repeat(32), nonce: "b".repeat(32), generation: 1 } });
    } });
  assert.deepEqual((await check(text)).parts, parts);
  assert.deepEqual((await check(text + " changed")).parts, []);
  assert.equal(calls, 2);
});

test("a removed sheet stays held while a sibling is refreshed", async t => {
  const files = [driveFile("kept", "prior.csv"), driveFile("new", "current.csv")];
  const h = driveRun(t, files);
  h.state.drive_pending_removals = { "drive:kept": { id: "kept", reason: "trashed", observed_at: stamp } };
  await h.run();
  assert.deepEqual(h.reads, ["new"]);
  assert.equal(h.sent.length, 1);
  assert.equal(h.state.done["drive:kept"], h.accepted(files[0]));
  assert.equal(h.state.drive_pending_removals["drive:kept"].reason, "trashed");
});

test("a stopped Drive day cannot give the next day a second allowance", async t => {
  const { queueDriveSheets } = await import("../ingest/sheet-reread.mjs");
  const h = driveRun(t, Array.from({ length: 24 }, (_, i) => driveFile(`carry-${i}`, "table.csv")));
  queueDriveSheets(h.state, "drive", Date.parse(stamp), google.validDriveChangeId);
  assert.equal(Object.keys(h.state.drive_restore_pending).length, 10);
  assert.equal(h.reads.length, 0);
  await h.run(1);
  await h.run(1);
  assert.equal(h.reads.length, 10);
  await h.run(2);
  await h.run(3);
  assert.equal(new Set(h.reads).size, 24);
  assert.equal(h.sent.length, 24);
});

test("a daily reader upgrade keeps an unread report visible without blocking the next batch", async t => {
  const files = [driveFile("unread", "large.csv"), driveFile("good", "saved.csv")];
  const h = driveRun(t, files, { daily: true, tooLarge: "unread" });
  for (const day of [0, 1]) {
    await h.run(day);
    assert.deepEqual([...h.reads].sort(), ["good", "unread"]);
    assert.equal(h.sent.length, 1);
    assert.equal(h.state.done["drive:unread"], h.accepted(files[0]));
    assert.equal(h.state.drive_failures["drive:unread"].retryable, false);
    assert.ok(h.state.unread_inputs.items["drive:unread"]);
    assert.equal(h.state.sync_token, "now");
  }
  assert.deepEqual(h.state.drive_restore_pending, {});
});
