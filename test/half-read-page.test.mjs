// A page the reader left half done must not count as read, and a printed page
// it calls blank must not count as empty. Made-up pages; the reader is played.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createOcrCallback } from "../ingest/ocr-client.mjs";
import { assembleOcr, OCR_SYSTEM_PROMPT } from "../ingest/ocr.mjs";
import { encodeGrayPng } from "../ingest/page-image.mjs";
import { unreadInputDecision } from "../ingest/unread-inputs.mjs";
import { evidenceTextBasis } from "../worker/src/lib/evidence-authority.js";
import { DEFAULT_OCR_MODEL, handleOcr } from "../worker/src/lib/ocr.js";

globalThis.fetch = () => assert.fail("unmocked network");

/** A page picture with `lines` lines of 40 letter shapes, and anything `draw` adds. */
function picture(lines, draw = () => {}) {
  const width = 800, height = 1040, px = new Uint8Array(width * height).fill(250);
  const box = (x, y, w, h, shade = 10) => { for (let row = y; row < y + h; row++) px.fill(shade, row * width + x, row * width + x + w); };
  for (let line = 0; line < lines; line++) for (let i = 0; i < 40; i++) box(60 + i * 17, 60 + line * 22, 8, 12);
  draw(box);
  return { png_base64: Buffer.from(encodeGrayPng(px, width, height)).toString("base64") };
}

/** The laptop's reading step joined to the Worker's real route; only the model is played. */
function reader(answer) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0002_llm_call_log.sql", "0047_ocr_page_idempotency.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/d1/${file}`, import.meta.url), "utf8"));
  }
  const shape = (sql, params = []) => ({
    bind: (...next) => shape(sql, next),
    first: async () => sqlite.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...params) }),
    run: async () => ({ results: [], meta: { changes: Number(sqlite.prepare(sql).run(...params).changes || 0) } }),
  });
  const env = { ADMIN_KEY: "k".repeat(40), DB: { prepare: (sql) => shape(sql), exec: async (sql) => sqlite.exec(sql) },
    AI: { run: async (_model, input) => answer(input) } };
  return createOcrCallback({ base: "https://brain.invalid", adminKey: env.ADMIN_KEY, model: DEFAULT_OCR_MODEL,
    loadPrompt: async () => OCR_SYSTEM_PROMPT, httpImpl: (url, options) => handleOcr(env, new Request(url, options)) });
}
const FIRST = Array.from({ length: 9 }, (_, i) => `2032-01-0${i + 1} Made-up kiln posting ${i} +${i}0.25`).join("\n");
/** A two page scan: a good first page, then `reply` for a page that shows `image`. */
async function scan(image, reply) {
  const second = await reader(reply)(image, { page: 2, totalPages: 2, source: "made-up", sourceItemId: "statement.pdf" });
  return assembleOcr([{ page: 1, text: FIRST }, { page: 2, text: second.text }], { totalPages: 2, model: DEFAULT_OCR_MODEL });
}
const queued = (got) => unreadInputDecision({ observation: { state: "ocr_partial" }, envelope: { metadata: { ocr: got.provenance } } })?.reason;
const row = (got, text) => ({ text_source: got.provenance.text_source, text, meta: JSON.stringify({ ocr: got.provenance }) });

for (const [name, tell] of [
  ["its token count", (max) => ({ usage: { completion_tokens: max } })],
  ["its stop reason", () => ({ choices: [{ finish_reason: "length", message: {} }] })],
]) {
  test(`a reply that stopped at the limit is not a whole page (told by ${name})`, async () => {
    const got = await scan(picture(30), ({ max_tokens }) => ({ response: `${FIRST}\n2032-01-10 Made-up kiln posting 9 +12`, ...tell(max_tokens) }));
    assert.equal(got.ok, true);
    assert.ok(got.text.endsWith("2032-01-10 Made-up kiln posting 9 [[UNREADABLE]]"), "the cut figure goes, the gap is marked");
    assert.match(got.note, /page 2 could only be read in part/);
    assert.equal(queued(got), "partial");
    assert.equal(evidenceTextBasis(row(got, got.text)), null, "the marked part is not evidence");
  });
}

test("a printed page that comes back blank, or nearly so, is a page nobody read", async () => {
  for (const response of ["[[BLANK]]", "Page 2"]) {
    const got = await scan(picture(30), () => ({ response }));
    assert.equal(got.provenance.text_source, "ocr_partial");
    assert.equal(got.provenance.pages_blank, 0);
    assert.match(got.text, /\[\[page 2: could not be read/);
    assert.match(got.note, /1 of 2 pages could not be read/);
  }
});

test("only the heading of a full page came back: what is there is kept, the rest is marked", async () => {
  const got = await scan(picture(40), () => ({ response: "STUDIO LEDGER\nPAGE 02 / 02\n2032-02-01 to 2032-02-29" }));
  assert.match(got.text, /2032-02-01 to 2032-02-29\n\[\[UNREADABLE\]\]$/);
  assert.match(got.note, /page 2 could only be read in part/);
});

test("pages with nothing to miss stay as they were", async () => {
  const empty = { "white paper": picture(0), "a page number": picture(0, (box) => { for (let i = 0; i < 6; i++) box(370 + i * 12, 1000, 7, 12); }),
    "ruled paper": picture(0, (box) => { for (let y = 60; y < 1000; y += 26) box(40, y, 720, 2, 90); box(120, 0, 2, 1040, 90); }),
    "dust": picture(0, (box) => { for (let i = 0; i < 700; i++) box((i * 7919) % 790, (i * 104729) % 1030, 3, 3, 40); }),
    "a photograph": picture(0, (box) => { for (let i = 0; i < 6000; i++) box((i * 7919) % 780, (i * 6101) % 1020, 14, 9, 60 + (i * 37) % 130); }) };
  for (const [what, image] of Object.entries(empty)) {
    const got = await scan(image, () => ({ response: "[[BLANK]]" }));
    assert.equal(got.provenance.pages_blank, 1, what);
    assert.equal(got.provenance.text_source, "ocr", what);
    assert.equal(queued(got), undefined, what);
  }
  const whole = await scan(picture(30), () => ({ response: FIRST, usage: { completion_tokens: 400 } }));
  assert.doesNotMatch(whole.text, /UNREADABLE/);
  assert.doesNotMatch(whole.note, /in part/);
  assert.equal(evidenceTextBasis(row(whole, whole.text)), "ocr");
});
