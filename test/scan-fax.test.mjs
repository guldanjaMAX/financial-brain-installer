import assert from "node:assert/strict";
import test from "node:test";
import { extractPdf, pdfPassIsolated } from "../ingest/formats.mjs";
import * as scans from "./fixtures/fax-scans.mjs";
import { group4, jp2 } from "./fixtures/statement-streams.mjs";

const drawn = scans.drawPages([scans.statementLines(1, "1,234.51")]);
const { bitmap } = drawn.pages[0];
const { width, height } = bitmap;
const formats = {
  JBIG2: scans.jbig2Image(bitmap),
  shared: scans.jbig2SymbolImages(drawn)[0],
  local: scans.jbig2SymbolImages(drawn, { shared: false })[0],
  G4: { width, height, stream: Buffer.from(group4, "base64"),
    dict: "/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /CCITTFaxDecode",
    parms: "/K -1 /Columns 640 /Rows 400" },
  JPX: { width, height, stream: Buffer.from(jp2, "base64"),
    dict: "/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /JPXDecode" },
};
const document = (...images) => scans.scanDocument(images.map(image => scans.fullPage(image)));
for (const [name, image] of Object.entries({ control: scans.flateImage(bitmap), ...formats })) {
  test(name + " sends the whole statement to OCR through the PDF child", async () => {
    const calls = [];
    const result = await extractPdf(document(image), { ocr: async picture => {
      calls.push(picture);
      return { text: scans.readSentPicture(picture.png_base64) + "\n" + "Synthetic statement line. ".repeat(5) };
    } });
    assert.equal(result.observation.page_count, 1);
    assert.equal(calls.length, 1, result.error);
    assert.equal(scans.differingPixels(calls[0].png_base64, bitmap), 0);
    assert.match(result.text, /\$1,234\.51/);
    assert.equal(result.provenance.pages_read, 1);
  });
}

test("Worker PDF library returns all three images and leaves a cut one unread", async (t) => {
  const { getDocumentProxy, getResolvedPDFJS } = await import("../worker/src/vendor/gmail-unpdf.mjs");
  const cut = { ...formats.shared, globals: formats.shared.globals.subarray(0, -30) };
  const doc = await getDocumentProxy(new Uint8Array(document(formats.shared, cut, formats.G4, formats.JPX)));
  t.after(() => doc.loadingTask.destroy());
  const { OPS } = await getResolvedPDFJS();
  const pictures = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const { fnArray, argsArray } = await page.getOperatorList();
    const op = fnArray.indexOf(OPS.paintImageXObject);
    assert.ok(op >= 0);
    pictures.push(await new Promise(done => page.objs.get(argsArray[op][0], done)));
    page.cleanup();
  }
  assert.deepEqual(pictures.map(image => Boolean(image?.data)), [true, false, true, true]);
  for (const i of [0, 2]) assert.deepEqual(Buffer.from(pictures[i].data), scans.packWhite(bitmap));
  assert.deepEqual(Buffer.from(pictures[3].data).filter((_, i) => i % 3 === 0), scans.expectedGray(bitmap));
});

test("Worker mail and upload keep their text-only scan policy", async () => {
  const { extractGmailAttachment } = await import("../worker/src/lib/gmail-attachment-extract.js");
  const { extractOwnerUpload } = await import("../worker/src/lib/upload-extract.js");
  for (const image of [formats.JBIG2, formats.G4, formats.JPX]) {
    const bytes = new Uint8Array(document(image));
    const mail = await extractGmailAttachment(bytes, "fixture.pdf");
    assert.equal(mail.observation.state, "scan_only_ocr_needed");
    assert.equal(mail.observation.page_count, 1);
    await assert.rejects(extractOwnerUpload({}, { mediaType: "application/pdf", bytes }),
      { code: "owner_upload_pdf_needs_ocr" });
  }
});

test("damaged and oversized scans do not consume their neighbors", async () => {
  const { jbig2Claiming, jbig2GiantLetter } = await import("./fixtures/jbig2-encode.mjs");
  const bad = [formats.JBIG2, formats.shared, formats.G4, formats.JPX].flatMap(image =>
    [0.15, 0.4, 0.6, 0.9].map(share => ({ ...image, stream: image.stream.subarray(0, Math.floor(image.stream.length * share)) })));
  bad.push({ ...formats.shared, globals: jbig2GiantLetter(46000, 46000) },
    { ...formats.JBIG2, width: 60000, height: 60000, stream: jbig2Claiming(60000, 60000) },
    { ...formats.G4, width: 60000, height: 60000 });
  const read = await pdfPassIsolated(document(formats.G4, ...bad, formats.JBIG2), { withPageImages: 40 });
  assert.equal(read.pageImages?.length, bad.length + 2);
  assert.ok(read.pageImages[0] && read.pageImages.at(-1));
  for (const picture of [read.pageImages[0], read.pageImages.at(-1)]) {
    assert.equal(scans.differingPixels(picture.png_base64, bitmap), 0);
  }
  assert.deepEqual(read.pageImages.slice(1, -1).map(Boolean), bad.map(() => false));
});

test("one damaged middle picture is named and the following figures reach OCR", async () => {
  const called = [];
  const cut = { ...formats.JBIG2, stream: formats.JBIG2.stream.subarray(0, 44) };
  const result = await extractPdf(document(formats.G4, cut, formats.JPX), { ocr: async picture => {
    called.push(picture.page);
    return { text: scans.readSentPicture(picture.png_base64) + "\n" + "Synthetic balance on the following statement page. ".repeat(4) };
  } });
  assert.deepEqual(called, [1, 3]);
  assert.equal(result.provenance.text_source, "ocr_partial");
  assert.equal(result.provenance.pages_unreadable, 1);
  assert.match(result.text, /\[\[page 2: could not be read/);
  assert.match(result.text, /\[\[page 3 [|] OCR\]\][^]*\$1,234\.51/);
});

test("the package contains the exact reviewed picture modules and license pairs", async () => {
  const { readFileSync } = await import("node:fs");
  const { createHash } = await import("node:crypto");
  const file = path => readFileSync(new URL("../" + path, import.meta.url));
  const inventory = JSON.parse(file("worker/src/vendor/gmail-inventory.json"));
  const decoders = inventory.files.filter(row => row.source.startsWith("npm:pdfjs-dist@"));
  assert.deepEqual(decoders.map(row => row.path), [
    "worker/src/vendor/pdfjs-jbig2.mjs", "worker/src/vendor/pdfjs-jbig2.LICENSE.txt",
    "worker/src/vendor/pdfjs-openjpeg.mjs", "worker/src/vendor/pdfjs-openjpeg.LICENSE.txt",
  ]);
  for (const row of decoders) {
    assert.ok(row.source.startsWith("npm:pdfjs-dist@6.1.200/wasm/"));
    assert.equal(createHash("sha256").update(file(row.path)).digest("hex"), row.output_sha256);
  }
  assert.match(String(file(decoders[1].path)), /Copyright 2026 Mozilla Foundation[^]*Copyright 2014 The PDFium Authors/);
  assert.match(String(file(decoders[3].path)), /Mozilla Foundation[^]*Universite catholique de Louvain/);
  const upload = String(file("worker/src/lib/upload-extract.js"));
  assert.match(upload, /import\(["']\.\.\/vendor\/gmail-unpdf\.mjs["']\)/);
  assert.doesNotMatch(upload, /JBig2 failed to initialize/);
});

test("vendored decoders have no external loading path", async () => {
  const { readFileSync } = await import("node:fs");
  for (const name of ["pdfjs-jbig2.mjs", "pdfjs-openjpeg.mjs"]) {
    const source = readFileSync(new URL("../worker/src/vendor/" + name, import.meta.url), "utf8");
    assert.ok(source.includes("Module.checkBudget()"));
    assert.equal(/\bfetch\s*\(/.test(source), false, name);
  }
});

test("an empty region, empty fax bytes or mismatched fax geometry never become pixels", async () => {
  const jpx = Buffer.from(formats.JPX.stream);
  const header = jpx.indexOf(Buffer.from([0xff, 0x51]));
  assert.ok(header > 0);
  jpx.writeUInt32BE(0x7fffffff, header + 6);
  const invalid = [
    { ...formats.JBIG2, stream: formats.JBIG2.stream.subarray(0, 30) },
    { ...formats.G4, stream: Buffer.alloc(20) },
    { ...formats.G4, parms: "/K -1 /Columns 32 /Rows 20" },
    { ...formats.G4, parms: "/K -1 /Columns 150000 /Rows 500000" },
    { ...formats.JPX, stream: jpx },
  ];
  const { pageImages } = await pdfPassIsolated(document(...invalid, formats.JBIG2), { withPageImages: 40 });
  assert.equal(pageImages.length, invalid.length + 1);
  assert.equal(scans.differingPixels(pageImages.at(-1).png_base64, bitmap), 0);
  assert.deepEqual(pageImages.slice(0, -1).map(Boolean), invalid.map(() => false));
});

test("a decoder that runs out of time or memory is discarded", async t => {
  const { loadPdfPictureDecoder } = await import("../worker/src/lib/pdf-picture-decoders.js");
  let resets = 0, now = 10000;
  const create = () => loadPdfPictureDecoder("jbig2_nowasm_fallback.js", () => { resets++; });
  const slow = await create();
  t.mock.method(Date, "now", () => now);
  const bytes = formats.JBIG2.stream, address = slow._malloc(bytes.length);
  slow.writeArrayToMemory(bytes, address);
  now += 6000;
  assert.throws(() => slow._jbig2_decode(address, bytes.length, width, height, 0, 0), /picture (budget|decode)/);
  assert.equal(resets, 1);
  const oversized = await create();
  assert.throws(() => oversized._malloc(41 * 2 ** 20), /picture input/);
  assert.equal(resets, 2);
  const fresh = await create();
  const at = fresh._malloc(bytes.length);
  fresh.writeArrayToMemory(bytes, at);
  fresh._jbig2_decode(at, bytes.length, width, height, 0, 0);
  assert.equal(fresh.imageData.length, Math.ceil(width / 8) * height);
  fresh._free(at);
  assert.equal(resets, 2);
});

test("two pages showing different halves of one long receipt send only their visible rows", async () => {
  const halves = ["123.45", "987.65"].map((amount, i) =>
    scans.drawPage([...scans.statementLines(i + 1, amount, 2), "TRANSACTIONS FOR THE CURRENT PERIOD"]).bitmap);
  const image = scans.flateImage({ width, height: 2 * height, data: Buffer.concat(halves.map(p => p.data)) });
  const pdf = scans.scanDocument([-height, 0].map(y => ({
    box: [width, height], images: [{ image, at: [width, 0, 0, 2 * height, 0, y] }],
  })));
  const pictures = [];
  const result = await extractPdf(pdf, { ocr: async picture => {
    pictures.push(picture);
    return { text: scans.readSentPicture(picture.png_base64) };
  } });
  assert.deepEqual(pictures.map(p => p.page), [1, 2]);
  halves.forEach((half, i) => assert.equal(scans.differingPixels(pictures[i].png_base64, half), 0));
  assert.deepEqual(result.text.match(/\$[0-9.]+/g), ["$123.45", "$987.65"]);
});
