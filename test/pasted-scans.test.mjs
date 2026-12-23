// A scan pasted into a Word file or onto a slide is a picture. Its figures may
// be missing from the stored text, but never without a word. Made-up files only.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { strToU8, zipSync } from "fflate";
import "../ingest/formats.mjs";
import { extract } from "../ingest/extract.mjs";
import { extractProviderFile } from "../connectors/provider-file.mjs";
import { encodeGrayPng } from "../ingest/page-image.mjs";
import { prepare, walk } from "../ingest/run.mjs";
import { readWord } from "../ingest/office-readers.mjs";
import { unreadInputDecision } from "../ingest/unread-inputs.mjs";

globalThis.fetch = () => assert.fail("unmocked network");

const draw = (shade, width = 400, height = 520) => encodeGrayPng(Uint8Array.from({ length: width * height }, (_, i) => shade(i % width, Math.floor(i / width))), width, height);
const print = (x, y) => (y >= 40 && y < 440 && (y - 40) % 16 < 8 && x >= 30 && x < 370 && (x - 30) % 10 < 6 ? 0x11 : 0xff);
const PICTURE = {
  statement: draw(print),
  dark: draw((x, y) => 255 - print(x, y)),
  empty: draw(() => 0xff),
  photo: draw((x, y) => 110 + 60 * Math.sin(x / 17 + y / 29) + (x * 79 + y * 104) % 41),
  cover: draw((x, y) => (y > 200 && y < 240 && x % 40 < 25 ? 0x11 : 0xff)),
  broken: Buffer.from("\x89PNG\r\n\x1a\nthis is not a picture", "latin1"),
};
const LETTER = "Dear owner, the workshop records for the first quarter are below. The rent for the studio went up in February.";
const inch = (n) => Math.round(n * 914_400);
const xml = (body) => strToU8(`<?xml version="1.0"?>${body}`);
const relations = (names) => xml(`<Relationships>${names.map((name, i) => `<Relationship Id="rId${i + 1}" Type="http://made.up/relationships/image" Target="${name}"/>`).join("")}</Relationships>`);

/** `pictures` is [picture, width in inches, height in inches, file ending] on a Letter page. */
function word(typed, pictures, { old = false } = {}) {
  const shown = pictures.map(([, w, h], i) => old
    ? `<w:p><w:r><w:pict><v:shape id="s${i}" style="width:${w * 72}pt;height:${h * 72}pt"><v:imagedata r:id="rId${i + 1}" o:title=""/></v:shape></w:pict></w:r></w:p>`
    : `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="${inch(w)}" cy="${inch(h)}"/><a:graphic><pic:pic><pic:blipFill><a:blip r:embed="rId${i + 1}"/></pic:blipFill></pic:pic></a:graphic></wp:inline></w:drawing></w:r></w:p>`);
  const files = pictures.map(([, , , ending = "png"], i) => `media/image${i + 1}.${ending}`);
  return Buffer.from(zipSync({
    "word/document.xml": xml(`<w:document><w:body>${typed ? `<w:p><w:r><w:t>${typed}</w:t></w:r></w:p>` : ""}${shown.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:body></w:document>`),
    "word/_rels/document.xml.rels": relations(files),
    ...Object.fromEntries(files.map((name, i) => [`word/${name}`, pictures[i][0]])),
  }));
}
/** Each slide is { typed, picture }, the picture filling the whole slide. */
function slides(list) {
  const files = { "ppt/presentation.xml": xml(`<p:presentation><p:sldSz cx="${inch(10)}" cy="${inch(7.5)}"/></p:presentation>`) };
  list.forEach(({ typed, picture }, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = xml(`<p:sld>${typed ? `<p:sp><a:p><a:r><a:t>${typed}</a:t></a:r></a:p></p:sp>` : ""}` +
      `${picture ? `<p:pic><p:blipFill><a:blip r:embed="rId1"/></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${inch(10)}" cy="${inch(7.5)}"/></a:xfrm></p:spPr></p:pic>` : ""}</p:sld>`);
    if (picture) { files[`ppt/slides/_rels/slide${i + 1}.xml.rels`] = relations([`../media/image${i + 1}.png`]); files[`ppt/media/image${i + 1}.png`] = picture; }
  });
  return Buffer.from(zipSync(files));
}
const marks = (text) => text.split("[[UNREADABLE]]").length - 1;

test("statement pages pasted into a Word file are named, and the typed letter stays as strong as it was", async () => {
  for (const [file, count] of [[word(LETTER, [[PICTURE.statement, 6.5, 8.4], [PICTURE.statement, 6.5, 8.4]]), 2],
    [word(LETTER, [[PICTURE.statement, 6.5, 8.4]], { old: true }), 1], [word(LETTER, [[PICTURE.dark, 6.5, 8.4]]), 1]]) {
    const got = await extract(file, "letter.docx");
    assert.ok(got.text.startsWith(LETTER));
    assert.equal(marks(got.text), count);
    assert.match(got.note, new RegExp(`^${count} pictures? with print, as large as a page, (?:was|were) not read`));
    assert.equal(got.observation.text_reliable, true);
    assert.equal(unreadInputDecision(got).reason, "partial", "it belongs on the owner's list");
  }
});

test("a folder load and a OneDrive or Dropbox load both store the letter with its gap", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pasted-scans-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = word(LETTER, [[PICTURE.statement, 6.5, 8.4]]);
  writeFileSync(join(dir, "letter.docx"), file);
  const { envelope } = await prepare(walk(dir).files[0], { sourceName: "files" });
  assert.equal(marks(envelope.content), 1);
  assert.equal(envelope.metadata.extraction_incomplete, true);
  assert.equal(envelope.text_reliable, true);
  const stored = await extractProviderFile(file, "letter.docx", { provider: "dropbox" });
  assert.equal(stored.ok, true);
  assert.equal(marks(stored.content), 1);
});

test("a slide that is a pasted scan is named in its place", async () => {
  const got = await extract(slides([{ typed: "Studio ledger, figures for the partners" }, { picture: PICTURE.statement }, { typed: "Next steps" }]), "deck.pptx");
  assert.equal(got.text, "Slide 1\nStudio ledger, figures for the partners\n\nSlide 2\n[[UNREADABLE]]\n\nSlide 3\nNext steps");
  assert.match(got.note, /^1 picture with print/);
});

test("a picture that cannot be opened is named, a drawn chart is not", async () => {
  assert.equal(marks((await extract(word(LETTER, [[PICTURE.broken, 6.5, 8.4]]), "letter.docx")).text), 1);
  assert.equal(marks((await extract(word(LETTER, [[PICTURE.broken, 6.5, 8.4, "emf"]]), "letter.docx")).text), 0);
});

test("a logo, a small receipt, a photograph, a cover and an empty sheet change nothing", async () => {
  const quiet = word(LETTER, [[PICTURE.statement, 2, 1], [PICTURE.photo, 6.5, 8.4], [PICTURE.cover, 6.5, 8.4], [PICTURE.empty, 6.5, 8.4]]);
  const got = await extract(quiet, "letter.docx");
  assert.equal(got.text, readWord(quiet).text);
  assert.equal(got.note, undefined);
  assert.equal(got.incomplete, undefined);
  const deck = await extract(slides([{ typed: "Studio ledger, figures for the partners", picture: PICTURE.photo }, { picture: PICTURE.cover }]), "deck.pptx");
  assert.equal(deck.text, "Slide 1\nStudio ledger, figures for the partners");
  assert.equal(deck.incomplete, undefined);
});

test("a file of nothing but pictures is still refused, not stored as a row of marks", async () => {
  assert.equal((await extract(word("", [[PICTURE.statement, 6.5, 8.4]]), "scan.docx")).text, "");
  assert.match((await extract(slides([{ picture: PICTURE.statement }]), "deck.pptx")).error, /no readable slide text/);
});
