// A page that went through the scanner sideways or upside down reaches the
// reader upright. A page that is upright, or that cannot be told, is left alone.
import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync, inflateSync } from "node:zlib";
import * as pictures from "../ingest/page-image.mjs";

const { renderPageImage, renderPdfPageImages, turnToUpright } = pictures;

const W = 720, H = 960;

/** Made-up print: `x` is a letter, `l` a tall one, `i` a stem with its dot, the rest as named. */
const SHAPES = {
  x: [8, [0, -10, 8, 10]], l: [3, [0, -15, 3, 15]], i: [3, [0, -10, 3, 10], [0, -15, 3, 3]], 8: [9, [0, -15, 9, 15]],
  ".": [3, [0, -3, 3, 3]], "'": [2, [0, -15, 2, 6]], ":": [3, [0, -3, 3, 3], [0, -11, 3, 3]], "-": [6, [0, -8, 6, 2]], "°": [6, [0, -15, 6, 6]],
};
function page(lines, { underline = false } = {}) {
  const px = new Uint8Array(W * H).fill(245);
  const box = (x, y, w, h) => { for (let row = y; row < y + h; row++) px.fill(20, row * W + x, row * W + x + w); };
  lines.forEach((line, n) => {
    let x = 60;
    const foot = 60 + n * 30;
    for (const c of line) {
      if (c === " ") { x += 8; continue; }
      const [wide, ...parts] = SHAPES[c];
      for (const [dx, dy, w, h] of parts) box(x + dx, foot + dy, w, h);
      x += wide + 3;
    }
    if (underline) for (let at = 60; at < x; at += 6) box(at, foot + 3, 3, 2);
  });
  return px;
}
/** The same sheet, fed in turned clockwise. */
function turned(px, turn) {
  const [w, h] = turn % 180 ? [H, W] : [W, H], out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const [nx, ny] = { 0: [x, y], 90: [H - 1 - y, x], 180: [W - 1 - x, H - 1 - y], 270: [y, W - 1 - x] }[turn];
    out[ny * w + nx] = px[y * W + x];
  }
  return { px: out, w, h };
}
function pdf(sheets) {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", null];
  const kids = sheets.map(({ px, w, h }) => {
    const picture = deflateSync(px), content = Buffer.from(`q ${w} 0 0 ${h} 0 0 cm /P Do Q`);
    objects.push(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${picture.length} >>\nstream\n`), picture, Buffer.from("\nendstream")]));
    objects.push(Buffer.concat([Buffer.from(`<< /Length ${content.length} >>\nstream\n`), content, Buffer.from("\nendstream")]));
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${objects.length} 0 R /Resources << /XObject << /P ${objects.length - 1} 0 R >> >> >>`);
    return `${objects.length} 0 R`;
  });
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  const parts = [Buffer.from("%PDF-1.7\n")], offsets = [], at = () => parts.reduce((n, p) => n + p.length, 0);
  objects.forEach((o, i) => { offsets.push(at()); parts.push(Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(o), Buffer.from("\nendobj\n")); });
  const xref = at();
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("")}` +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return new Uint8Array(Buffer.concat(parts));
}
function pixels(image) {
  const png = Buffer.from(image.png_base64, "base64"), data = [];
  for (let at = 8; at + 12 <= png.length; at += 12 + png.readUInt32BE(at)) if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  const rows = inflateSync(Buffer.concat(data)), out = new Uint8Array(image.width * image.height);
  for (let y = 0; y < image.height; y++) out.set(rows.subarray(y * (image.width + 1) + 1, (y + 1) * (image.width + 1)), y * image.width);
  return out;
}

const letter = page(Array(12).fill("xlx ixxl xix xlxx xxi. xxlx ix xxix"));
const figures = page(Array(12).fill("8888-88-88 888.88 8888.88"));

for (const [name, sheet] of [["a letter", letter], ["a statement that is all figures", figures]]) {
  test(`${name} is sent upright, however it was fed`, async () => {
    for (const turn of [0, 90, 180, 270]) {
      const image = await renderPageImage(pdf([turned(sheet, turn)]), 1);
      assert.deepEqual([image.width, image.height], [W, H], `fed at ${turn}`);
      assert.ok(Buffer.from(pixels(image)).equals(Buffer.from(sheet)), `fed at ${turn}: the reader gets the page as printed`);
    }
  });
}

test("each page of a file is turned by itself", async () => {
  const { pages } = await renderPdfPageImages(pdf([turned(letter, 180), turned(figures, 0), turned(letter, 270)]));
  assert.deepEqual(pages.map((image) => Buffer.from(pixels(image)).equals(Buffer.from(image.page === 2 ? figures : letter))), [true, true, true]);
});

test("an upright page is never turned for marks that only look alike", () => {
  const upright = {
    "apostrophes": "xxl'x xl'x xxx'x", "feet and inches": "88'8 x 8'8 8'88", "degrees": "88° 8° 88°", "colons": "xxl: 88 xx: 8", "hyphens": "8-8 88-8 xx-x",
    "no marks at all": "xxlx xxx 8888 lxxl",
  };
  for (const [name, line] of Object.entries(upright)) assert.equal(turnToUpright(page(Array(20).fill(line)), W, H), 0, name);
  assert.equal(turnToUpright(page(Array(20).fill("xlx lxxl xlx xllx xxlx"), { underline: true }), W, H), 0, "a dotted line under the text");
});

test("too little to go by, an empty page and a dark picture stay as they are", () => {
  for (const sheet of [page(["xx. xi 8.88"]), new Uint8Array(W * H).fill(250), new Uint8Array(W * H).fill(30)]) {
    for (const turn of [0, 180]) assert.equal(turnToUpright(turned(sheet, turn).px, W, H), 0);
  }
});
