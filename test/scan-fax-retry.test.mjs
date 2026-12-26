import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cmdIngestLocal, credentialScannerFingerprint } from "../brain.mjs";
import * as ingest from "../ingest/run.mjs";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";
import * as scans from "./fixtures/fax-scans.mjs";

const now = Date.parse("2026-12-12T12:00:00Z");
const old = "no text layer: this is a scanned PDF (1 page of images). OCR was attempted and its pages hold no image this can read, so there was nothing to send to OCR.";
const other = "no text layer: this is a scanned PDF (1 page of images). OCR was attempted on all 1 pages and produced nothing readable.";
globalThis.fetch = () => assert.fail("unexpected network");

test("only a held picture refusal gets one new local read, with the old document identity", async t => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "fax-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "folder"), manifest = join(root, "brain.manifest.json");
  mkdirSync(source);
  writeFileSync(manifest, "{}");
  const picture = scans.jbig2Image(scans.drawPage(scans.statementLines(1, "1,234.51")).bitmap);
  for (const name of ["read.pdf", "broken.pdf", "other.pdf", "stored.pdf"]) {
    const image = name === "broken.pdf" ? { ...picture, stream: picture.stream.subarray(0, 100) } : picture;
    writeFileSync(join(source, name), scans.scanDocument([scans.fullPage(image)]));
  }
  const store = ingestPlanStore();
  t.after(() => store.db.close());
  const state = { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: credentialScannerFingerprint() };
  const reads = [], sent = [];
  let seed = true;
  const options = {
    ingestNowMs: () => now, withSourceIngestLock: async (_o, run) => run({ assertOwned() {} }),
    ingestLib: async () => ({ ...ingest, loadState: () => structuredClone(state),
      saveState: (_p, next) => Object.assign(state, structuredClone(next)),
      prepare: async (file, opts) => {
        reads.push(file.rel);
        if (seed && file.rel !== "stored.pdf") return {
          skip: { path: file.rel, reason: file.rel === "other.pdf" ? other : old },
          observation: { state: "scan_only_ocr_needed", page_count: 1, page_count_authoritative: true },
        };
        return ingest.prepare(file, { ...opts, ocr: async image => ({
          text: scans.readSentPicture(image.png_base64) + "\n" + "Synthetic statement line. ".repeat(5),
        }) });
      },
    }),
    resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => "fixture-unused",
    postSourceReceipt: async () => {}, listStoredSourceFamilies: async () => store.uids(),
    removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime", reportBacklog: async () => {},
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) { sent.push(item.envelope.source_id); onResult(item, { status: "created" }); }
      return { created: groups.flat().length, updated: 0, unchanged: 0, refused: 0, failed: 0 };
    },
  };
  const run = () => cmdIngestLocal({ brain: { domain: "fixture.invalid" }, safety: { ocr: { enabled: true } } },
    manifest, { path: source, source: "fixture" }, options);
  await run();
  assert.equal(reads.length, 4);
  assert.equal(state.skipped["read.pdf"], old);
  for (const entry of Object.values(state.unread_inputs.items)) delete entry.picture_reader;
  seed = false;
  reads.length = 0;
  await run();
  assert.ok(reads.includes("broken.pdf") && reads.includes("read.pdf"), "both refused pictures were reconsidered");
  assert.ok(!reads.includes("other.pdf"));
  assert.equal(state.skipped["broken.pdf"], old);
  assert.equal(state.unread_inputs.items["read.pdf"], undefined);
  reads.length = 0;
  await run();
  assert.deepEqual(reads.filter(name => name !== "stored.pdf" && name !== "read.pdf"), []);
  assert.deepEqual(sent.sort(), ["read.pdf", "stored.pdf"]);
  assert.equal(state.unread_inputs.items["broken.pdf"].status, "review");
});

test("the old reason alone never changes OCR consent, a stored revision or a new refusal", async () => {
  const { needsPictureRetry, recordUnreadInput } = await import("../ingest/unread-inputs.mjs");
  const id = "file.pdf", ocr = async () => {};
  const state = { skipped: { [id]: old }, done: {} };
  const failed = { skip: { reason: old }, observation: { state: "scan_only_ocr_needed" } };
  recordUnreadInput(state, id, "revision", failed, now);
  const entry = state.unread_inputs.items[id];
  assert.equal(entry.status, "review");
  assert.equal(needsPictureRetry(state, id, ocr), false);
  delete entry.picture_reader;
  assert.equal(needsPictureRetry(state, id, ocr), true);
  assert.equal(needsPictureRetry(state, id, null), false);
  state.done[id] = "revision";
  assert.equal(needsPictureRetry(state, id, ocr), false);
  delete state.done[id];
  for (const reason of [other, old + " extra", "no text layer: this is a scanned PDF (1 page of images). It needs OCR before it can be indexed."]) {
    state.skipped[id] = reason;
    assert.equal(needsPictureRetry(state, id, ocr), false);
  }
});
