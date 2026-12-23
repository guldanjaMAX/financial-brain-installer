// The picture sent to the reader must show the whole page: ink kept in its own
// layer, every strip in its place, and a missing piece said out loud.
import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import { extractPdf } from "../ingest/formats.mjs";
import { createOcrCallback } from "../ingest/ocr-client.mjs";
import { renderPdfPageImages } from "../ingest/page-image.mjs";
import { unreadInputDecision } from "../ingest/unread-inputs.mjs";
import { hasUnreadableMark } from "../worker/src/lib/evidence-authority.js";

globalThis.fetch = () => assert.fail("unmocked network");
const WIDE = 612, HIGH = 792; // one dot a point keeps the sums easy

/** A picture of `h` rows, dark where `ink(x, y)` says so. */
const dots = (ink, h = HIGH, w = WIDE) => ({ w, h, ink });
const lines = (x, y) => y % 40 < 6 && x > 60 && x < 550;
const stream = (dict, body) => Buffer.concat([Buffer.from(`<< ${dict} /Length ${body.length} >>\nstream\n`), body, Buffer.from("\nendstream")]);
const image = ({ w, h, ink }, { filter = "/FlateDecode", extra = "", paper = 0xf5 } = {}) => {
  const px = Buffer.alloc(w * h, paper);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(x, y)) px[y * w + x] = 0x10;
  return stream(`/Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter ${filter} ${extra}`,
    filter === "/FlateDecode" ? deflateSync(px) : Buffer.alloc(400, 7));
};
const stencil = ({ w, h, ink }, filter = "/FlateDecode") => {
  const row = Math.ceil(w / 8), bits = Buffer.alloc(row * h, 0xff);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(x, y)) bits[y * row + (x >> 3)] &= ~(0x80 >> (x & 7));
  return stream(`/Type /XObject /Subtype /Image /ImageMask true /Width ${w} /Height ${h} /BitsPerComponent 1 /Filter ${filter}`,
    filter === "/FlateDecode" ? deflateSync(bits) : Buffer.alloc(400, 7));
};
const paint = (name, box = [WIDE, HIGH, 0, 0], before = "") => `q ${before} ${box[0]} 0 0 ${box[1]} ${box[2]} ${box[3]} cm /${name} Do Q\n`;

/** Pages are `{ images, content, extra }`; image n is /In and object 10 * page + n. */
function pdf(...pages) {
  const objects = new Map([[1, "<< /Type /Catalog /Pages 2 0 R >>"],
    [2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${i * 10 + 13} 0 R`).join(" ")}] >>`]]);
  pages.forEach(({ images, content, annotation }, i) => {
    const base = i * 10 + 10;
    images.forEach((body, n) => objects.set(base + 4 + n, body));
    objects.set(base + 1, stream("", Buffer.from(content)));
    if (annotation) objects.set(base + 2, annotation(base));
    objects.set(base + 3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${WIDE} ${HIGH}] /Contents ${base + 1} 0 R ` +
      `${annotation ? `/Annots [${base + 2} 0 R]` : ""} /Resources << /XObject << ${images.map((_, n) => `/I${n} ${base + 4 + n} 0 R`).join(" ")} >> ` +
      "/ExtGState << /Faint << /ca .3 >> /Multiply << /BM /Multiply >> >> >> >>");
  });
  const parts = [Buffer.from("%PDF-1.7\n")], offsets = [];
  const length = () => parts.reduce((n, p) => n + p.length, 0);
  for (const [id, body] of objects) { offsets.push([id, length()]); parts.push(Buffer.from(`${id} 0 obj\n`), Buffer.from(body), Buffer.from("\nendobj\n")); }
  const xref = length();
  parts.push(Buffer.from(`xref\n0 1\n0000000000 65535 f \n${offsets.map(([id, at]) => `${id} 1\n${String(at).padStart(10, "0")} 00000 n \n`).join("")}` +
    `trailer\n<< /Size ${Math.max(...objects.keys()) + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** The picture that would be sent for page 1, and a way to look at one dot of it. */
async function sent(page) {
  const { pages: [picture] } = await renderPdfPageImages(new Uint8Array(pdf(page)));
  const png = Buffer.from(picture.png_base64, "base64"), size = png.readUInt32BE(33);
  const rows = inflateSync(png.subarray(41, 41 + size)), { width, height } = picture;
  return { ...picture, dark: (x, y) => rows[Math.floor(y * height / HIGH) * (width + 1) + 1 + Math.floor(x * width / WIDE)] < 100 };
}
const shows = (picture, ink = lines) => {
  for (let y = 2; y < HIGH; y += 9) for (let x = 20; x < WIDE; x += 47) assert.equal(picture.dark(x, y), ink(x, y), `dot ${x}, ${y}`);
};
const page = (...images) => ({ images, content: images.map((_, n) => paint(`I${n}`)).join("") });
const paper = image(dots(() => false, 198, 153));

test("ink stored as a stencil on a sheet of paper is on the page", async () => {
  const picture = await sent(page(paper, stencil(dots(lines))));
  shows(picture);
  assert.equal(picture.omitted_images, 0);
  shows(await sent(page(stencil(dots(lines)))));
});

test("strips and halves are painted where the page puts them", async () => {
  const half = HIGH / 2, low = image(dots((x, y) => lines(x, y + half), half)), high = image(dots(lines, half));
  shows(await sent({ images: [low, high], content: paint("I0", [WIDE, half, 0, 0]) + paint("I1", [WIDE, half, 0, half]) }));
  const right = image(dots((x, y) => lines(x + 250, y), HIGH, WIDE - 250)), left = image(dots(lines, HIGH, 250));
  shows(await sent({ images: [right, left], content: paint("I0", [WIDE - 250, HIGH, 250, 0]) + paint("I1", [250, HIGH, 0, 0]) }));
});

test("a piece that cannot be decoded is reported, a small logo is not", async () => {
  assert.equal((await sent(page(paper, stencil(dots(lines), "/JBIG2Decode")))).omitted_images, 1, "ink layer, own frame");
  const one = { images: [paper, stencil(dots(lines), "/CCITTFaxDecode")], content: `q ${WIDE} 0 0 ${HIGH} 0 0 cm /I0 Do 0 g /I1 Do Q` };
  assert.equal((await sent(one)).omitted_images, 1, "ink layer, same frame");
  const strips = { images: [image(dots(lines, 780)), image(dots(lines, 12), { filter: "/DCTDecode" })], content: paint("I0", [WIDE, 780, 0, 12]) + paint("I1", [WIDE, 12, 0, 0]) };
  assert.equal((await sent(strips)).omitted_images, 1, "one thin strip");
  const logo = { images: [image(dots(lines)), image(dots(lines, 40, 40), { filter: "/DCTDecode" })], content: paint("I0") + paint("I1", [40, 40, 560, 740]) };
  assert.equal((await sent(logo)).omitted_images, 0, "a broken logo hides no figures");
});

test("a page read from a picture with a piece missing does not count as whole", async () => {
  const rows = (n) => Array.from({ length: 9 }, (_, i) => `2032-0${n}-0${i + 1} Made-up kiln posting ${i} +${i}0.25`).join("\n");
  for (const [answer, seen] of [["[[BLANK]]", /\[\[page 2: could not be read/], [rows(2), /2032-02-09 Made-up kiln posting 8 \+80\.25\n\[\[UNREADABLE\]\]$/]]) {
    const ocr = createOcrCallback({ base: "https://brain.invalid", adminKey: "made-up", model: "made-up", loadPrompt: async () => "made-up",
      httpImpl: async (_url, { body }) => Response.json({ text: JSON.parse(body).page === 1 ? rows(1) : answer }) });
    const got = await extractPdf(pdf(page(image(dots(lines))), page(paper, stencil(dots(lines), "/JBIG2Decode"))), { ocr, ocrDocument: { source: "made-up", sourceItemId: "statement.pdf" } });
    assert.match(got.text, seen);
    assert.equal(hasUnreadableMark(got.text), true);
    assert.equal(unreadInputDecision({ observation: { state: "ocr_partial" }, envelope: { metadata: { ocr: got.provenance } } })?.reason, "partial");
  }
});

test("a page that is one picture goes as it is stored, and an overlay hides nothing", async () => {
  const plain = await sent(page(image(dots(lines))));
  assert.deepEqual([plain.width, plain.height, plain.omitted_images], [WIDE, HIGH, 0]);
  shows(plain);
  shows(await sent({ images: [image(dots(lines))], content: paint("I0") + paint("I0") }));
  // A pale full-page overlay: a faint watermark, a stamp in Multiply, a layer with a soft mask.
  for (const look of ["/Faint gs", "/Multiply gs"]) {
    shows(await sent({ images: [image(dots(lines)), paper], content: paint("I0") + paint("I1", undefined, look) }));
  }
  const masked = image(dots(() => false), { extra: "/SMask 16 0 R" }), mask = image(dots(() => true));
  shows(await sent({ images: [image(dots(lines)), masked, mask], content: paint("I0") + paint("I1") }));
  // A stamp added in a viewer is an annotation: it lands on its own spot, not on the figures below left.
  const stamp = (base) => stream(`/Type /XObject /Subtype /Form /BBox [0 0 90 30] /Resources << /XObject << /I1 ${base + 5} 0 R >> >>`, Buffer.from("q 90 0 0 30 0 0 cm /I1 Do Q"));
  const stamped = { images: [image(dots(lines)), image(dots(() => false, 30, 90)), Buffer.alloc(0)], content: paint("I0"),
    annotation: (base) => `<< /Type /Annot /Subtype /Stamp /Rect [500 740 590 770] /F 4 /AP << /N ${base + 6} 0 R >> >>` };
  stamped.images[2] = stamp(10);
  shows(await sent(stamped), (x, y) => lines(x, y) && !(x >= 500 && x < 590 && y >= 22 && y < 52));
});
