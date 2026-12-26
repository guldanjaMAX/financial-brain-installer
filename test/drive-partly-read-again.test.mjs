// A scan in Drive is stored although one of its pages could not be read. Drive
// lists the file again when it is shared or starred: nothing in it has changed,
// so it is not a failure and the day stays whole. Made-up files only.
import assert from "node:assert/strict";
import test from "node:test";
import { describeLoadResult } from "../brain.mjs";
import { batchStream, splitOversized } from "../ingest/run.mjs";
import { unreadInputSummary } from "../ingest/unread-inputs.mjs";
import { driveIncrementalCommand } from "../operations/drive-incremental.mjs";

globalThis.fetch = () => assert.fail("unmocked network");
const DAY = 86_400_000, UID = "drive:scan";

function brain({ unread = 1, attachment = false, ocr } = {}) {
  const f = { state: { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: "check" }, receipts: [], read: [], unread, version: "v1", feed: [], clock: Date.parse("2032-01-05T12:00:00.000Z") };
  let token = 0;
  const args = { ocr, state: f.state, sourceName: "drive", policy: { rootFolderIds: ["approved"] }, policyFingerprint: "policy",
    save() {}, now: () => f.clock, flags: {}, display: String, write() {}, getToken: async () => "made-up",
    scannerOn: true, scannerFingerprint: "check", sanitize: (value) => value, refusalOf: () => null,
    batchStream, splitOversized, acknowledgeOcr: async () => {}, rememberFamily() {},
    rememberAccepted: (s, item) => { s.done[item.stateKey] = item.hash; }, readDriveFamily: async () => true,
    readCurrentParts: async ({ envelopes, proof }) => ({ parts: envelopes || proof.parts, database: { instance: "1".repeat(32), nonce: "2".repeat(32), generation: 1 } }),
    receipt: async (value) => { f.receipts.push(value); },
    sendBatches: async ({ groups, onResult }) => {
      for (const item of groups.flat()) onResult(item, { status: "created" });
      return { created: groups.flat().length };
    },
    drive: { FOLDER_MIME: "folder", startPageToken: async () => "t0",
      listChangePage: async (_get, from) => ({ changes: f.feed.splice(0).map((fileId) => ({ fileId })), nextToken: from.startsWith("t") ? `t${++token}` : from, terminal: true }),
      getFileMetadata: async (_get, id) => ({ id, name: id === "scan" ? "statement.pdf" : id, mimeType: id === "approved" ? "folder" : "application/pdf", parents: ["approved"] }),
      changeScope: async () => ({ inScope: true, rootIds: ["approved"], folders: [] }), folderPathFor: () => "", exclusionReason: () => null,
      driveVersion: (file) => `${file.id}-${f.version}`, isPermanentFileFailure: () => false,
      toEnvelope: async (_get, file) => {
        f.read.push(file.id);
        if (f.unread === "picture") return { observation: { state: "scan_only_ocr_needed" },
          skip: { code: "extraction_refused", failure_class: "no_text_layer", reason: pictureRefusal } };
        if (f.unread === "nothing") return { observation: { state: "extraction_failed" }, skip: { code: "extraction_refused", failure_class: "parse", reason: "the PDF could not be opened" } };
        const pages = [1, 2, 3].map((page) => ({ page, status: page === 2 && f.unread ? "unreadable" : "read", unreadable_marks: 0 }));
        return { version: `${file.id}-${f.version}`, ...(attachment ? { unread: { reason: "attachment", attachments: 1 }, incomplete: true } : { observation: { state: f.unread ? "ocr_partial" : "ocr_complete", page_count: 3, page_count_authoritative: true } }),
          envelope: { source_type: "drive", source_id: file.id, title: "statement.pdf", content: "A made-up statement, read page by page, long enough to be stored as a record.",
            metadata: attachment ? {} : { ocr: { pages_total: 3, pages_read: 3 - f.unread, pages_blank: 0, pages_unreadable: f.unread, per_page: pages } } } };
      } },
  };
  f.day = async (...feed) => {
    f.feed.push(...feed); f.read.length = 0; f.clock += DAY;
    const result = await driveIncrementalCommand(args);
    return { result, whole: describeLoadResult(result).partial === false, failed: f.receipts.at(-1).docs_failed, status: f.receipts.at(-1).status, unread: unreadInputSummary(f.state) };
  };
  return f;
}

for (const attachment of [false, true]) test(`a ${attachment ? "saved mail with an unread attachment" : "partly read scan"} that Drive lists again is still stored and no failure`, async () => {
  const f = brain({ attachment });
  await f.day();
  const first = await f.day("scan");
  assert.ok(f.state.done[UID], "the readable part is stored");
  assert.equal(first.whole, true);
  for (const event of ["scan", null, "scan"]) {
    const again = await f.day(...[event].filter(Boolean));
    assert.equal(again.failed, 0, "nothing failed");
    assert.equal(again.status, "ready");
    assert.equal(again.whole, true, "the day stays whole");
    assert.deepEqual(f.read, [], "and the file is not read again");
    assert.equal(again.unread.count, 1, "the owner is still told that a part is missing");
  }
});

test("a file that an earlier version already set down as failed is settled by the next run", async () => {
  const f = brain();
  await f.day();
  await f.day("scan");
  f.state.drive_failures[UID] = { id: "scan", name: "statement.pdf", code: "unread_input_held", retryable: false, retry_class: "owner_recovery",
    reason: "Contents remain unread.", version: "scan-v1", observed_at: new Date(f.clock).toISOString() };
  const next = await f.day();
  assert.equal(next.failed, 0);
  assert.equal(next.whole, true);
  assert.deepEqual(f.state.drive_failures, {});
  assert.deepEqual(f.read, []);
});

test("a newer copy is read again, and one that cannot be read is still counted", async () => {
  const f = brain();
  await f.day();
  await f.day("scan");
  Object.assign(f, { version: "v2", unread: 0 });
  const better = await f.day("scan");
  assert.deepEqual(f.read, ["scan"]);
  assert.equal(better.unread.count, 0, "a complete copy clears the notice");
  Object.assign(f, { version: "v3", unread: "nothing" });
  assert.equal((await f.day("scan")).failed, 1, "the older text is kept, and the owner hears of it");
  assert.equal(f.state.done[UID], "scan-v2");
});

const pictureRefusal = "no text layer: this is a scanned PDF (1 page of images). OCR was attempted and its pages hold no image this can read, so there was nothing to send to OCR.";
for (const outcome of ["picture", 0]) test("one Drive retry without a new change, result " + outcome, async () => {
  const f = brain({ unread: "picture", ocr: async () => assert.fail("synthetic reader only") });
  await f.day();
  await f.day("scan");
  assert.deepEqual(f.read, ["scan"]);
  assert.equal(f.state.drive_failures[UID].reason, pictureRefusal);
  // A refusal written by the old reader has no decoder marker.
  delete f.state.unread_inputs.items[UID].picture_reader;
  f.unread = outcome;
  await f.day();
  assert.deepEqual(f.read, ["scan"]);
  if (outcome) {
    assert.equal(f.state.drive_failures[UID].reason, pictureRefusal);
    assert.equal(f.state.unread_inputs.items[UID].status, "review");
  } else {
    assert.equal(f.state.done[UID], "scan-v1");
    assert.equal(f.state.unread_inputs.items[UID], undefined);
  }
  await f.day();
  assert.deepEqual(f.read, []);
  await f.day("scan");
  assert.deepEqual(f.read, []);
});
