import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { walk, prepare } from "../ingest/run.mjs";
import { localReceiptCoverage, cmdIngestLocal, credentialScannerFingerprint } from "../brain.mjs";
import * as ingest from "../ingest/run.mjs";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";

globalThis.fetch = () => assert.fail("a bounded walk must not contact a provider");
const cloudMetadata = { platform: "win32", readMetadata: () => ({ attributes: 0 }) };
function fixture(t, name = "selected") {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "cloud-bound-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = join(base, name); fs.mkdirSync(root);
  return root;
}
function put(root, count) {
  for (let i = 0; i < count; i++) fs.writeFileSync(join(root, `synthetic-${i}.txt`),
    "Synthetic resident native text remains loadable during a bounded first pass.");
}

test("the ceiling bounds enumeration itself, rather than slicing a completed walk", async t => {
  const root = fixture(t); put(root, 40);
  const opendir = fs.opendirSync, readdir = fs.readdirSync;
  let reads = 0, wholeListings = 0, closed = 0;
  t.mock.method(fs, "opendirSync", (...args) => {
    const handle = opendir(...args);
    return { readSync() { reads++; return handle.readSync(); }, closeSync() { closed++; handle.closeSync(); } };
  });
  t.mock.method(fs, "readdirSync", (...args) => { wholeListings++; return readdir(...args); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = walk(root, { maxEntries: 7, cloudMetadata });
  assert.ok(result.files.length > 0, "the real source contained resident candidates");
  assert.ok(result.files.length <= 7, "the decision must stop a nonempty source before a complete walk");
  assert.ok(reads > 0 && reads <= 7, "the native directory reader was reached and bounded");
  assert.equal(wholeListings, 0);
  assert.equal(closed, 1);
  assert.equal(result.bounded, true);
  assert.equal(result.scannedEntries, 7);
  assert.equal(localReceiptCoverage({}, result.skipped).docsRefused, 0);
  assert.ok((await prepare(result.files[0], { sourceName: "fixture" })).envelope);
});

for (const name of ["Dropbox", "OneDrive - Synthetic", "GoogleDrive-synthetic", "Box"]) {
  test(`${name}: a provider root has a non-overridable metadata ceiling`, t => {
    const root = fixture(t, name); put(root, 2005);
    let decisions = 0;
    const result = walk(root, { maxEntries: 100_000, cloudMetadata: { platform: "darwin", readMetadata() {
      decisions++; return { flags: 0 };
    } } });
    assert.ok(result.files.length > 0 && decisions > 0);
    assert.ok(result.files.length <= 2000);
    assert.equal(result.bounded, true);
    assert.equal(result.scannedEntries, 2000);
  });
}

test("an initial pass also bounds a provider root with an unrecognizable custom name", t => {
  const root = fixture(t, "custom"); put(root, 2005);
  const result = walk(root, { firstRun: true, cloudMetadata });
  assert.ok(result.files.length > 0);
  assert.ok(result.files.length <= 2000);
  assert.equal(result.bounded, true);
});

test("a shared budget covers nested directories and releases every directory handle", t => {
  const root = fixture(t);
  for (let i = 0; i < 4; i++) { const dir = join(root, `group-${i}`); fs.mkdirSync(dir); put(dir, 12); }
  const result = walk(root, { maxEntries: 15, cloudMetadata });
  assert.ok(result.files.length > 0);
  assert.equal(result.scannedEntries, 15);
  assert.equal(result.bounded, true);
  assert.equal(result.skipped.filter(skip => skip.bounded).length, 1);
  assert.equal(result.skipped.find(skip => skip.bounded).path, ".", "all unseen prior keys require preservation");
});

test("an ordinary small selected folder can prove a complete walk", t => {
  const root = fixture(t); put(root, 3);
  const result = walk(root, { firstRun: true, cloudMetadata });
  assert.equal(result.files.length, 3);
  assert.equal(result.bounded, false);
  assert.equal(result.complete, true);
});

test("a bounded CLI pass protects unseen stored families and saves incomplete diagnostic counts", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const root = fixture(t); put(root, 40);
  const manifestPath = join(root, "..", "fixture.json"); fs.writeFileSync(manifestPath, "{}");
  const all = walk(root, { cloudMetadata }).files;
  const hash = (await prepare(all[0], { sourceName: "fixture" })).hash;
  const state = { version: 1, done: Object.fromEntries(all.map(f => [f.rel, hash])), skipped: {},
    credential_scanner_fingerprint: credentialScannerFingerprint() };
  const store = ingestPlanStore(); t.after(() => store.db.close());
  for (const file of all) store.put(`fixture:${file.rel}`);
  let walks = 0, inventories = 0;
  const receipts = [];
  const result = await cmdIngestLocal({ brain: { domain: "fixture.invalid" } }, manifestPath,
    { path: root, source: "fixture" }, {
      withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
      ingestLib: async () => ({ ...ingest, walk: (path, opts) => {
        walks++; assert.equal(opts.firstRun, true);
        return walk(path, { ...opts, maxEntries: 7, cloudMetadata });
      }, loadState: () => structuredClone(state), saveState: (_path, next) => Object.assign(state, structuredClone(next)) }),
      resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => "synthetic-unused",
      postSourceReceipt: async (_base, _key, body) => receipts.push(body),
      listStoredSourceFamilies: async () => { inventories++; return store.uids(); },
      removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime",
      reportBacklog: async () => {}, sendBatches: () => assert.fail("unchanged files need no send"),
    });
  assert.equal(walks, 1);
  assert.equal(inventories, 1, "a nonempty stored-family removal decision was reached");
  assert.equal(store.uids().length, 40);
  assert.equal(store.calls.apply, 0);
  assert.equal(Object.keys(state.done).length, 40);
  assert.equal(result.unchanged, 7);
  assert.equal(result.bounded, true);
  assert.equal(result.complete, false);
  assert.equal(result.docs_refused, 0);
  assert.equal(state.cloud_waiting.bounded, true);
  assert.equal(receipts.at(-1).complete_sweep, false);
  assert.equal(receipts.at(-1).refusal_reason, "local_cloud_waiting_v1:0:0:0:1");
});
