// A PDF that mixes typed and scanned pages: every scanned page is read, or it
// is named as not read. Made-up statements only; the reader is played here.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractText } from "unpdf";
import { cmdIngestLocal, credentialScannerFingerprint } from "../brain.mjs";
import { extractPdf } from "../ingest/formats.mjs";
import * as ingest from "../ingest/run.mjs";
import { unreadInputDecision } from "../ingest/unread-inputs.mjs";
import { completeOcrRead } from "../worker/src/lib/evidence-authority.js";
import { provenanceReceiptTransitionError, withFirstPartySourceProvenance } from "../worker/src/lib/provenance-receipt.js";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";

globalThis.fetch = () => assert.fail("unmocked network");

const rows = (page) => Array.from({ length: 8 }, (_, i) => `2032-0${page}-1${i} Made-up kiln posting ${page}${i} +${page}${i}0.25`);
const COURT = ["Case 2:32-cv-01234-ABC Document 45-2 Filed 03/14/32 Page 12 of 48 Page ID 1234", "EXHIBIT B TO THE MADE-UP DECLARATION STUDIO-000123"];
const PAGE = { typed: "typed", scan: "scan", blank: "blank", number: "number", fax: "fax", stamped: "stamped", partly: "partly", layered: "layered", photo: "photo" };

/**
 * Each page is typed rows, a full-page picture with print, an empty picture, just a page number, or print this cannot
 * decode; print under a long typed stamp, or with a scanner's own text layer that holds three rows or all of them; or a photograph.
 */
function pdf(kinds, { stamp = false } = {}) {
  const picture = (shade) => deflateSync(Buffer.from(Array.from({ length: 200 * 260 }, (_, i) => shade(i % 200, Math.floor(i / 200)))));
  const print = (x, y) => (y >= 40 && y < 200 && (y - 40) % 12 < 6 && x >= 20 && x < 180 && (x - 20) % 8 < 5 ? 0x11 : 0xff);
  // Soft light, a little grain, and small dark things lying about: as many as a page has letters, but never in a row.
  const things = Array.from({ length: 160 }, (_, i) => [((i * 7919) % 1009) / 5, ((i * 6007) % 1013) / 3.9, 2 + (i % 4)]);
  const scene = (x, y) => 160 + 40 * Math.sin(x / 60 + y / 75) + (x * 79 + y * 104) % 7 - (things.some(([left, top, r]) => Math.hypot(x - left, y - top) <= r) ? 90 : 0);
  const objects = [`<< /Type /Catalog /Pages 2 0 R >>`, null,
    `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,
    ...[picture(print), picture(() => 0xff)].map((stream) => ({ stream, dict: "/Type /XObject /Subtype /Image /Width 200 /Height 260 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode" })),
    { stream: Buffer.alloc(300, 7), dict: "/Type /XObject /Subtype /Image /ImageMask true /Width 200 /Height 260 /BitsPerComponent 1 /Filter /JBIG2Decode" },
    { stream: picture(scene), dict: "/Type /XObject /Subtype /Image /Width 200 /Height 260 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode" }];
  const kids = [];
  kinds.forEach((kind, i) => {
    const text = { typed: rows(i + 1), number: [String(i + 1)], stamped: COURT, partly: rows(i + 1).slice(0, 3), layered: rows(i + 1), photo: ["Made-up report"] }[kind] ??
      (stamp ? ["Scanned with a made-up app"] : []);
    const content = Buffer.from((![PAGE.typed, PAGE.number].includes(kind) ? "q 612 0 0 792 0 0 cm /P Do Q " : "") + ([PAGE.partly, PAGE.layered].includes(kind) ? "3 Tr " : "") +
      text.map((line, n) => `BT /F 11 Tf 72 ${720 - n * 20} Td (${line}) Tj ET`).join(" "));
    objects.push({ stream: content, dict: "" });
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${objects.length} 0 R ` +
      `/Resources << /Font << /F 3 0 R >> /XObject << /P ${{ blank: 5, fax: 6, photo: 7 }[kind] ?? 4} 0 R >> >> >>`);
    kids.push(`${objects.length} 0 R`);
  });
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  const parts = [Buffer.from("%PDF-1.7\n")], offsets = [];
  const at = () => parts.reduce((n, p) => n + p.length, 0);
  objects.forEach((o, i) => {
    offsets.push(at());
    parts.push(o.stream ? Buffer.concat([Buffer.from(`${i + 1} 0 obj\n<< ${o.dict} /Length ${o.stream.length} >>\nstream\n`), o.stream, Buffer.from("\nendstream\nendobj\n")])
      : Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`));
  });
  const xref = at();
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("")}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** The reading step, played: page number in, recorded answer out. */
function reader(answer = (page) => rows(page).join("\n"), { maxPages = 40 } = {}) {
  const sent = [];
  return Object.assign(async (image, { page }) => { assert.ok(image.png_base64); sent.push(page); return { text: answer(page) }; }, { model: "made-up", maxPages, sent });
}
const { typed, scan, blank, number, fax, stamped, partly, layered, photo } = PAGE;

test("a scanned page beside a typed one is read, in its place", async () => {
  const ocr = reader();
  const got = await extractPdf(pdf([typed, scan, scan]), { ocr });
  assert.deepEqual(ocr.sent, [2, 3], "only the pages without typed text go to the reader");
  for (const page of [1, 2, 3]) for (const row of rows(page)) assert.ok(got.text.includes(row), `page ${page} keeps ${row}`);
  assert.ok(got.text.indexOf("[[page 1 | typed]]") < got.text.indexOf("[[page 2 | OCR]]"));
  assert.equal(got.provenance.text_source, "ocr");
  assert.equal(completeOcrRead({ ocr: got.provenance }), true, "every page is accounted for");
  assert.equal(unreadInputDecision({ observation: got.observation, envelope: { metadata: { ocr: got.provenance } } }), null);
});

test("a scan whose pages carry a small typed stamp is read", async () => {
  const got = await extractPdf(pdf([scan, scan], { stamp: true }), { ocr: reader() });
  for (const page of [1, 2]) assert.ok(got.text.includes(rows(page)[7]));
  assert.ok(got.text.includes("Scanned with a made-up app"));
});

test("a mostly typed file keeps its typed text at full strength and names the scanned page", async () => {
  const ocr = reader();
  const got = await extractPdf(pdf([typed, typed, typed, scan]), { ocr });
  assert.deepEqual(ocr.sent, []);
  for (const page of [1, 2, 3]) for (const row of rows(page)) assert.ok(got.text.includes(row));
  assert.match(got.text, /\[\[page 4: could not be read/);
  assert.match(got.note, /page 4 of 4 is a scanned picture and was not read/);
  assert.equal(got.incomplete, true);
  assert.equal(got.observation.text_reliable, true);
});

test("when the reader is off or fails, the typed page is kept and the scan is named", async () => {
  for (const ocr of [undefined, reader(() => "[[UNREADABLE]]"), reader(() => "The image shows a statement.")]) {
    const got = await extractPdf(pdf([typed, scan]), { ocr });
    assert.ok(got.text.includes(rows(1)[7]));
    assert.match(got.text, /\[\[page 2: could not be read/);
    assert.match(got.note, /page 2 of 2 is a scanned picture/);
    assert.equal(got.incomplete, true);
  }
});

test("pages past the reading limit are named, and an empty scanned back is not a loss", async () => {
  const over = await extractPdf(pdf([typed, scan, scan, scan]), { ocr: reader(undefined, { maxPages: 2 }) });
  assert.match(over.text, /\[\[page 4: could not be read — this document exceeds/);
  assert.equal(over.provenance.text_source, "ocr_partial");
  const back = pdf([typed, blank]);
  assert.deepEqual(await extractPdf(back, { ocr: reader(() => "[[BLANK]]") }), { ...await extractPdf(pdf([typed, number])),
    text: (await extractText(new Uint8Array(back), { mergePages: true })).text.trim() });
});

test("a scanned page this cannot decode, not even as a picture, is still named", async () => {
  for (const kinds of [[typed, fax], [typed, fax, scan]]) {
    const got = await extractPdf(pdf(kinds), { ocr: reader() });
    assert.match(got.text, /\[\[page 2: could not be read/);
    assert.ok(got.text.includes(rows(1)[7]));
    if (kinds.length === 3) assert.ok(got.text.includes(rows(3)[7]), "the page that can be read is read");
  }
});

test("long stamps, or a text layer that stops halfway, do not pass a scan off as typed", async () => {
  for (const kind of [stamped, partly]) {
    const got = await extractPdf(pdf([typed, kind]), { ocr: reader() });
    assert.equal(got.provenance.text_source, "ocr");
    for (const row of [...rows(1), ...rows(2)]) assert.equal(got.text.split(row).length, 2, `once and only once: ${row}`);
    if (kind === stamped) for (const line of COURT) assert.ok(got.text.includes(line));
    const named = await extractPdf(pdf([typed, typed, typed, kind]), { ocr: reader() });
    assert.match(named.text, /\[\[page 4: could not be read/);
  }
});

test("an ordinary typed PDF is stored exactly as before, and so is a page with nothing left to read", async () => {
  for (const kinds of [[typed, typed], [typed, number, typed], [typed, typed, blank], [photo, typed, typed], [layered, layered, blank], [layered, typed]]) {
    const ocr = reader(), bytes = pdf(kinds), got = await extractPdf(bytes, { ocr });
    assert.equal(got.text, (await extractText(new Uint8Array(bytes), { mergePages: true })).text.trim());
    assert.equal(got.incomplete, undefined, kinds.join(" "));
    assert.equal(got.note, undefined);
    assert.deepEqual(ocr.sent, []);
  }
});

test("the Worker takes the fuller reading over the typed pages alone, and still refuses a weaker one", () => {
  const envelope = (text_source, text_reliable, ocr) => withFirstPartySourceProvenance({ source_type: "statements", source_id: "s.pdf", content: "made up",
    metadata: { ...(ocr ? { ocr } : {}) } }, { textSource: text_source, textReliable: text_reliable }).metadata;
  const change = (ocr) => provenanceReceiptTransitionError(envelope("native", true), envelope("ocr", false, ocr),
    { priorProvenanceAssessed: true, priorTextSource: "native", priorTextReliable: true, incomingTextSource: "ocr", incomingTextReliable: false });
  assert.equal(change({ keeps_typed_text: true }), null);
  assert.match(change({}), /cannot downgrade/);
});

test("a file stored before is sent once more, stays whole on a bad day, and new files still load", async (t) => {
  t.mock.method(console, "log", () => {}); t.mock.method(console, "warn", () => {});
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "scanned-pages-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "source"), manifest = join(root, "brain.manifest.json");
  mkdirSync(folder); writeFileSync(manifest, "{}");
  const bytes = pdf([typed, scan, scan]);
  writeFileSync(join(folder, "statement.pdf"), bytes);
  // As the version before left it: stored, under the plain mark of these bytes.
  const state = { version: 1, done: { "statement.pdf": createHash("sha256").update(bytes).digest("hex") }, skipped: {},
    credential_scanner_fingerprint: credentialScannerFingerprint() };
  const store = ingestPlanStore(); t.after(() => store.db.close());
  let ocr = reader(), sent = [];
  const load = async () => {
    sent = [];
    await cmdIngestLocal({ brain: { domain: "fixture.invalid" }, safety: { ocr: { enabled: false } } }, manifest, { path: folder, source: "statements" }, {
      withSourceIngestLock: async (_o, run) => run({ assertOwned() {} }),
      ingestLib: async () => ({ ...ingest, prepare: (f, o) => ingest.prepare(f, { ...o, ocr }),
        loadState: () => structuredClone(state), saveState: (_p, next) => Object.assign(state, structuredClone(next)) }),
      resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => "fixture-unused",
      postSourceReceipt: async () => {}, listStoredSourceFamilies: async () => store.uids(),
      removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime", reportBacklog: async () => {},
      sendBatches: async ({ groups, onResult }) => {
        for (const item of groups.flat()) { sent.push(item.envelope); onResult?.(item, { status: "updated" }); }
        return { created: 0, updated: groups.flat().length, unchanged: 0, refused: 0, failed: 0 };
      },
    });
  };
  await load();
  assert.equal(sent.length, 1, "the pages that were missing are sent once");
  assert.ok(sent[0].content.includes(rows(3)[7]));
  await load();
  assert.equal(sent.length, 0, "and not every day");
  ocr = reader(() => "[[UNREADABLE]]");
  writeFileSync(join(folder, "new.pdf"), pdf([typed]));
  await load();
  assert.deepEqual(sent.map((e) => e.source_id), ["new.pdf"], "a new file loads; the good stored reading is not replaced");
  assert.equal(state.unread_inputs?.items?.["statement.pdf"], undefined, "a file stored in full is not called partly read");
});
