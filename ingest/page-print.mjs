/**
 * Does a page picture show far more print than the reader sent back?
 *
 * "[[BLANK]]" is the right reply for the empty back of a form and a wrong one
 * for a statement page that lies sideways. The words cannot tell the two apart,
 * only the picture can. So the letters on it are counted, roughly: dark shapes
 * of letter size on light paper. Lines, bars, dust, logos and photographs are
 * left out, which makes the count low rather than high.
 */

import { inflateSync } from "node:zlib";

/** Fewer shapes than this is a page number or "intentionally left blank". */
const PRINTED_PAGE = 60;
/** A reply this many times shorter than the print has left most of it out. */
const FAR_SHORTER = 8;

/** The one kind of PNG `encodeGrayPng` writes: 8-bit grey, rows unfiltered. */
function grayRows(pngBase64) {
  const png = Buffer.from(String(pngBase64 || ""), "base64");
  if (png.length < 33 || png.toString("latin1", 12, 16) !== "IHDR" || png[24] !== 8 || png[25] !== 0) return null;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20), data = [];
  for (let at = 8; at + 12 <= png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  const rows = inflateSync(Buffer.concat(data));
  return rows.length === (width + 1) * height ? { rows, width, height } : null;
}

export function countLetters(pngBase64) {
  const page = grayRows(pngBase64);
  if (!page) return 0;
  const { rows, width, height } = page;
  const pixels = width * height, shades = new Uint32Array(256);
  for (let y = 0; y < height; y++) for (let x = 1; x <= width; x++) shades[rows[y * (width + 1) + x]]++;
  // Paper is the shade that at least a quarter of the page is as light as.
  let paper = 255, seen = 0;
  while (paper > 0 && (seen += shades[paper]) < pixels / 4) paper--;
  let light = 0;
  for (let shade = Math.max(0, paper - 40); shade < 256; shade++) light += shades[shade];
  if (paper < 120 || light < pixels * 0.6) return 0;

  // Dark runs that touch from row to row are one shape.
  const parent = [], box = [];
  const root = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  let above = [];
  for (let y = 0; y < height; y++) {
    const here = [], start = y * (width + 1) + 1;
    let next = 0;
    for (let x = 0; x < width; x++) {
      if (rows[start + x] >= paper - 70) continue;
      const from = x;
      while (x < width && rows[start + x] < paper - 70) x++;
      const id = parent.push(parent.length) - 1;
      box.push([from, y, x, y + 1]);
      here.push([from, x, id]);
      while (next < above.length && above[next][1] < from) next++;
      for (let i = next; i < above.length && above[i][0] <= x; i++) {
        const a = root(above[i][2]), b = root(id);
        if (a === b) continue;
        parent[b] = a;
        box[a] = [Math.min(box[a][0], box[b][0]), Math.min(box[a][1], box[b][1]),
          Math.max(box[a][2], box[b][2]), Math.max(box[a][3], box[b][3])];
      }
    }
    above = here;
  }
  let letters = 0, specks = 0;
  parent.forEach((up, i) => {
    if (up !== i) return;
    const [left, top, right, bottom] = box[i];
    const long = Math.max(right - left, bottom - top), short = Math.min(right - left, bottom - top);
    if (long < 5) specks++;
    else if (long <= 200 && short <= 60 && long <= short * 12) letters++;
  });
  // More dust than letters is a grain or a dot pattern, and proves nothing.
  return specks > letters ? 0 : letters;
}

/** True when most of the print on this page is missing from the reply. */
export function missesMostPrint(pngBase64, reply) {
  const legible = String(reply).replace(/\[\[[^\]]*\]\]|\s/g, "").length;
  try {
    return countLetters(pngBase64) >= Math.max(PRINTED_PAGE, legible * FAR_SHORTER + 1);
  } catch {
    return false; // A picture this cannot open is judged by its reply alone, as before.
  }
}
