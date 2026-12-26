/**
 * A PDF page, as an image, with NO native module.
 *
 * THE DAY-ZERO QUESTION THIS FILE ANSWERS
 *
 * A vision model needs an encoded image. The obvious route, unpdf's
 * `renderPageAsImage`, is closed: it requires `@napi-rs/canvas`, a native
 * module, and refuses without one. Measured in this repo on 2026-08-28, Node
 * v24.13.1, unpdf 1.8.1, the exact refusal is:
 *
 *   Parameter "canvasImport" is required in Node.js environment.
 *
 * Taking that route would mean shipping per-platform native binaries inside a
 * `bundleDependencies` tarball, and `ingest/extract.mjs` opens by explaining
 * why that is not acceptable: this runs on the client's own machine during a
 * live install, and every package is one more thing that can fail on their
 * Windows box while someone watches.
 *
 * So the pixels come from the image objects the page already contains. A
 * scanned page IS one big image; there is nothing to rasterise, only something
 * to fetch. That is what PDF.js hands back, and encoding it is deflate plus
 * four chunks, which `fflate` already does and is already bundled.
 *
 * WHY THIS DOES NOT JUST CALL unpdf's `extractImages`
 *
 * Measured here on 2026-08-28 against three synthetic image-only PDFs:
 *
 *   8-bit DeviceRGB   -> PDF.js kind 2, data/(w*h) = 3.0   -> extractImages KEEPS it
 *   8-bit DeviceGray  -> PDF.js kind 2, data/(w*h) = 3.0   -> extractImages KEEPS it
 *   1-bit  (fax/CCITT)-> PDF.js kind 1, data/(w*h) = 0.125 -> extractImages DROPS it
 *
 * `extractImages` filters on `data.length / (width * height)` being exactly 1,
 * 3 or 4 (unpdf 1.8.1, dist/index.mjs:237-242). A 1-bit image is packed eight
 * pixels to the byte, so the ratio is 0.125 and the image is silently skipped.
 * 1-bit is precisely the fax and photocopier population this feature exists
 * for: older bank statements, county records, anything that went through a fax
 * machine. Dropping them would mean the highest-value scans stayed unreadable
 * while the feature reported success on the easy ones.
 *
 * So this goes one level down to the same PDF.js surface unpdf uses, and
 * expands packed 1-bit rows itself. The decoder files ship beside PDF.js.
 */

import { zlibSync } from "fflate";
import { inflateSync } from "node:zlib";
// Only the picture pass needs the bundled PDF.js decoders. The text pass
// still uses the original unpdf parser in the isolated child.
import { getDocumentProxy, getResolvedPDFJS } from "../worker/src/vendor/gmail-unpdf.mjs";
import { MIN_CHARS_PER_PAGE } from "./pdf-result.mjs";

/**
 * Longest side of the image handed to the model.
 *
 * Dense small print needs resolution; a 300 DPI letter page is 2550x3300 and
 * would be ~8MB of PNG before base64. 1600px keeps 10pt text legible at the
 * ~150 DPI equivalent while landing a typical page well under the worker's
 * request ceiling.
 */
export const MAX_PAGE_DIMENSION = 1600;

/** PDF.js ImageKind. Named because the integers alone read as nothing. */
const GRAYSCALE_1BPP = 1;
const RGB_24BPP = 2;
const RGBA_32BPP = 3;

/* ------------------------------------------------------------------- png */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * Fast path for a small, already-grey picture in the format written below.
 * All other layouts go to the general decoder, including filtered rows,
 * transparency and interlaced pictures. Bound decompression by the canvas.
 */
export function simpleGrayPng(bytes, side) {
  const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (png.length < 57 || png.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
      png.toString("hex", 24, 29) !== "0800000000" || png.toString("latin1", 37, 41) !== "IDAT" ||
      png.toString("hex", png.length - 12) !== "0000000049454e44ae426082") return null;
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20), size = png.readUInt32BE(33);
  if (!width || !height || width > side || height > side || size + 57 !== png.length ||
      crc32(png.subarray(12, 29)) !== png.readUInt32BE(29) ||
      crc32(png.subarray(37, 41 + size)) !== png.readUInt32BE(41 + size)) return null;
  const stride = width + 1;
  let rows;
  try { rows = inflateSync(png.subarray(41, 41 + size), { maxOutputLength: stride * height }); }
  catch { return null; }
  if (rows.length !== stride * height) return null;
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    if (rows[y * stride] !== 0) return null;
    gray.set(rows.subarray(y * stride + 1, (y + 1) * stride), y * width);
  }
  return { width, height, gray };
}

/**
 * 8-bit greyscale PNG.
 *
 * Greyscale on purpose. Colour carries no information a transcription needs,
 * and it triples both the payload the client pays to upload and the image
 * tokens they pay the model to read.
 */
export function encodeGrayPng(gray, width, height) {
  const raw = new Uint8Array((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter type 0 (None)
    raw.set(gray.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // colour type 0: greyscale
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlibSync(raw, { level: 6 })),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { png.set(p, at); at += p.length; }
  return png;
}

/* ---------------------------------------------------------------- pixels */

/** PDF.js image object -> one greyscale plane, whatever it arrived as. */
function toGray(image) {
  const { width, height, data, kind } = image;
  const pixels = width * height;
  const gray = new Uint8Array(pixels);

  const ratio = data.length / pixels;
  if (kind === GRAYSCALE_1BPP || ratio < 0.5) {
    // Packed one bit per pixel, MSB first, rows padded to a byte boundary.
    // In PDF.js's 1bpp output a SET bit is white and a clear bit is black.
    const rowBytes = Math.ceil(width / 8);
    if (data.length < rowBytes * height) return null;
    for (let y = 0; y < height; y++) {
      const row = y * rowBytes;
      for (let x = 0; x < width; x++) {
        gray[y * width + x] = data[row + (x >> 3)] & (0x80 >> (x & 7)) ? 255 : 0;
      }
    }
    return gray;
  }

  if (kind === RGBA_32BPP || ratio === 4) {
    for (let i = 0, p = 0; p < pixels; i += 4, p++) {
      // Composite onto white: a transparent scan background must not read as
      // black ink.
      const a = data[i + 3] / 255;
      const lum = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
      gray[p] = Math.round(lum * a + 255 * (1 - a));
    }
    return gray;
  }

  if (kind === RGB_24BPP || ratio === 3) {
    for (let i = 0, p = 0; p < pixels; i += 3, p++) {
      gray[p] = Math.round(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
    }
    return gray;
  }

  if (ratio === 1) {
    gray.set(data.subarray(0, pixels));
    return gray;
  }

  return null;
}

/* ---------------------------------------------------------- which way up */

/** The box [left, top, right, bottom] of every dark shape on a light page; none for a photo or a dot pattern. */
function inkShapes(gray, width, height) {
  const pixels = width * height, shades = new Uint32Array(256);
  for (let i = 0; i < pixels; i++) shades[gray[i]]++;
  // Paper: a quarter of the page is at least this light. Ink: the darkest 1 in 500.
  let paper = 255, ink = 0;
  for (let seen = shades[255]; paper > 0 && seen < pixels / 4;) seen += shades[--paper];
  for (let seen = shades[0]; ink < 255 && seen < pixels / 500;) seen += shades[++ink];
  if (paper < 120 || paper - ink < 60) return [];
  const dark = paper - (paper - ink) * 0.27, parent = [], box = [];
  const root = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  let above = [];
  for (let y = 0; y < height; y++) {
    const here = [], start = y * width;
    let next = 0;
    if (box.length > 400_000) return [];
    for (let x = 0; x < width; x++) {
      if (gray[start + x] >= dark) continue;
      const from = x;
      while (x < width && gray[start + x] < dark) x++;
      const id = parent.push(parent.length) - 1;
      box.push([from, y, x, y + 1]);
      here.push([from, x, id]);
      // Dark runs that touch from row to row are one shape.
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
  const shapes = box.filter((b, i) => parent[i] === i && (b[2] - b[0] > 1 || b[3] - b[1] > 1));
  return shapes.length > 20_000 ? [] : shapes;
}

/** How many full stops stand at the foot of a letter, and how many dots stand on the stem of an i. */
function marksInPlace(shapes) {
  const CELL = 64, grid = new Map();
  const cell = (x, y) => Math.floor(y / CELL) * 4096 + Math.floor(x / CELL);
  for (const s of shapes) {
    if (Math.max(s[2] - s[0], s[3] - s[1]) > 160) continue; // a rule, a bar, a frame
    const key = cell((s[0] + s[2]) / 2, (s[1] + s[3]) / 2);
    if (!grid.has(key)) grid.set(key, []);
    if (grid.get(key).length < 100) grid.get(key).push(s);
  }
  let stops = 0, dots = 0;
  for (const s of shapes) {
    const [left, top, right, bottom] = s, size = Math.max(right - left, bottom - top), middle = (left + right) / 2;
    if (size > 24) continue;
    const near = [];
    for (const dy of [-CELL, 0, CELL]) for (const dx of [-CELL, 0, CELL]) {
      for (const n of grid.get(cell(left + dx, top + dy)) ?? []) if (n !== s) near.push(n);
    }
    let letter = null, stem = 0;
    for (const n of near) {
      const high = n[3] - n[1];
      if (high < 6 || high < size * 2) continue;
      if (n[2] <= left + 1 && n[2] >= left - high * 0.9 && top >= n[1] && top <= n[3] && !(letter?.[2] >= n[2])) letter = n;
      if (n[2] - n[0] <= size * 2 + 1 && n[1] >= bottom - 1 && n[1] <= bottom + high * 0.5 &&
          middle > n[0] - 1 && middle < n[2] + high * 0.35) stem = high;
    }
    if (stem) {
      // The dot of an i is alone on its height; a dotted line under the text is not.
      if (!near.some((n) => Math.max(n[2] - n[0], n[3] - n[1]) <= size * 2 && Math.abs(n[1] + n[3] - top - bottom) <= size * 2 &&
          Math.abs(n[0] + n[2] - left - right) <= stem * 1.8)) dots++;
      continue;
    }
    if (!letter) continue;
    const high = letter[3] - letter[1];
    // Round and small, so no apostrophe and no degree sign; low on the letter, so no hyphen;
    // and nothing right above or below it, so no colon.
    if (size <= Math.min(right - left, bottom - top) * 1.6 && size * 3 <= high && top >= letter[1] + high * 0.6 &&
        bottom >= letter[3] - high * 0.15 && bottom <= letter[3] + high * 0.45 &&
        !near.some((n) => n !== letter && (n[3] <= top + 1 || n[1] >= bottom - 1) &&
          n[3] > letter[1] - high * 0.35 && n[1] < letter[3] + high * 0.35 && n[0] < right + high * 0.35 && n[2] > left - high * 0.35)) stops++;
  }
  return [stops, dots];
}

/**
 * How far to turn a page picture clockwise (0, 90, 180 or 270) to stand its text upright.
 *
 * A sheet fed upside down or sideways is stored that way, and a reader that is
 * handed it like that leaves lines out and makes figures up. Two small things
 * tell which way up a page is, in any font and also when it holds figures only:
 * a full stop stands at the foot of a letter, and an i has its dot on top. The
 * page is turned only when both agree, by at least 8 marks and four to one.
 */
export function turnToUpright(gray, width, height) {
  const shapes = inkShapes(gray, width, height);
  const seen = [0, 90, 180, 270].map((turn) => [turn, ...marksInPlace(shapes.map(([l, t, r, b]) =>
    turn === 90 ? [height - b, l, height - t, r] : turn === 180 ? [width - r, height - b, width - l, height - t]
      : turn === 270 ? [t, width - r, b, width - l] : [l, t, r, b]))]);
  const [best, next] = [...seen].sort((a, b) => b[1] + b[2] - a[1] - a[2]);
  const opposite = seen.find(([turn]) => turn === (best[0] + 180) % 360);
  return best[1] + best[2] >= Math.max(8, 4 * (next[1] + next[2])) && best[1] >= opposite[1] && best[2] >= opposite[2] ? best[0] : 0;
}

function upright(picture) {
  const { gray, width, height } = picture, turn = turnToUpright(gray, width, height);
  if (!turn) return picture;
  const [w, h] = turn === 180 ? [width, height] : [height, width], out = new Uint8Array(w * h);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const to = turn === 90 ? x * w + height - 1 - y : turn === 180 ? (height - 1 - y) * w + width - 1 - x : (width - 1 - x) * w + y;
    out[to] = gray[y * width + x];
  }
  return { ...picture, gray: out, width: w, height: h };
}

/** The page as the reader gets it: small enough, and upright. */
function downscale(gray, width, height, maxDim) {
  return upright(shrink(gray, width, height, maxDim));
}

/** Box-average downscale. Averaging, not sampling: dropping rows drops strokes. */
function shrink(gray, width, height, maxDim) {
  const longest = Math.max(width, height);
  if (longest <= maxDim) return { gray, width, height, scale: 1 };
  const scale = maxDim / longest;
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor((y * height) / h);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / h));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor((x * width) / w);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / w));
      let sum = 0;
      let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) { sum += gray[yy * width + xx]; n++; }
      }
      out[y * w + x] = n ? Math.round(sum / n) : 255;
    }
  }
  return { gray: out, width: w, height: h, scale };
}

/** Ink painted through a one-bit stencil: a clear bit is ink, a set bit is nothing. */
function stencilToGray({ width, height, data }) {
  const rowBytes = Math.ceil(width / 8);
  if (!data || data.length < rowBytes * height) return null;
  const gray = new Uint8Array(width * height).fill(255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!(data[y * rowBytes + (x >> 3)] & (0x80 >> (x & 7)))) gray[y * width + x] = 0;
  }
  return gray;
}

/**
 * Every picture painted on one page, greyscaled, with the place it is painted.
 *
 * "Compact" scanners store a pale sheet of paper and paint the ink on it through
 * stencils, so a stencil is a picture like any other. A piece that cannot be
 * decoded comes back without pixels when it is large enough to hold a line of
 * the page: the caller must know that something is missing. PDF.js drops a
 * broken stencil without a word, and all it leaves is a place the size of a
 * picture with nothing painted in it.
 *
 * Exported for testing without a child process.
 */
export async function pageImagePlanes(pdf, pageNumber) {
  const { OPS, Util } = await getResolvedPDFJS();
  const page = await pdf.getPage(pageNumber);
  const { fnArray, argsArray } = await page.getOperatorList();
  const [left, bottom, right, top] = page.view;
  const sheet = [right - left, top - bottom];
  const fetched = (key) => new Promise((resolve) => (key.startsWith("g_") ? page.commonObjs : page.objs).get(key, resolve));
  const planes = [], saved = [], seen = new Map();
  // Where the unit square of a picture lands, in points from the top left corner.
  const corner = [1, 0, 0, -1, -left, top];
  let at = corner, ink = 0, look = {}, due = false, lostArea = 0, lostLine = false;
  const lose = () => {
    const wide = Math.abs(at[0]) + Math.abs(at[2]), high = Math.abs(at[1]) + Math.abs(at[3]);
    lostArea += Math.abs(at[0] * at[3] - at[1] * at[2]) / (sheet[0] * sheet[1]);
    if (Math.min(wide, high) > 4 && (wide * 2 >= sheet[0] || high * 2 >= sheet[1])) lostLine = true;
  };
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i], args = argsArray[i];
    if ([OPS.save, OPS.paintFormXObjectBegin, OPS.beginAnnotation].includes(fn)) {
      saved.push([at, ink, look]);
      if (fn === OPS.paintFormXObjectBegin && args[0]) at = Util.transform(at, args[0]);
      if (fn === OPS.beginAnnotation) at = Util.transform(Util.transform(corner, args[2]), args[3]);
    } else if ([OPS.restore, OPS.paintFormXObjectEnd, OPS.endAnnotation].includes(fn)) {
      if (due) lose();
      due = false;
      [at, ink, look] = saved.pop() ?? [at, ink, look];
    } else if (fn === OPS.setGState) {
      look = { ...look, ...Object.fromEntries(args[0]) };
    } else if (fn === OPS.transform) {
      at = Util.transform(at, args);
      due = true;
    } else if (fn === OPS.setFillRGBColor) {
      const colour = Number.parseInt(String(args[0]).slice(1), 16) || 0;
      ink = Math.round((colour >> 16) * 0.299 + ((colour >> 8) & 255) * 0.587 + (colour & 255) * 0.114);
      due = true;
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintImageMaskXObject) {
      due = false;
      const stencil = fn === OPS.paintImageMaskXObject;
      const key = stencil ? args[0]?.data : args[0];
      if (typeof key !== "string") continue;
      if (!seen.has(key)) {
        const image = await fetched(key);
        const gray = image?.data && image.width && image.height
          ? stencil ? stencilToGray(image) : toGray(image) : null;
        seen.set(key, gray && { gray, width: image.width, height: image.height, key, sheet,
          sheer: image.kind === RGBA_32BPP });
      }
      const picture = seen.get(key), spot = `${key} ${at}`;
      if (!picture) lose();
      // The same picture in the same place twice is still one picture.
      else if (!seen.has(spot)) planes.push({ ...picture, at, ...(stencil ? { ink } : {}),
        // Whatever lies below shows through a watermark or a stamp.
        ...(look.ca < 1 || look.SMask || (look.BM && look.BM !== "source-over") ? { sheer: true } : {}) });
      seen.set(spot, true);
    } else if ([OPS.constructPath, OPS.showText, OPS.shadingFill, OPS.paintSolidColorImageMask,
      OPS.paintInlineImageXObject].includes(fn)) due = false;
  }
  if (due) lose();
  if (planes.length && (lostLine || lostArea >= 0.03)) planes.push({ lost: true });
  return planes;
}

/** Longest side while drawing: a legal sheet at 300 dots an inch. */
const MAX_DRAWN = 4200;

/**
 * Combine the pictures on a page into one plane.
 *
 * A single picture inside the page goes as stored. Several pieces (strips, a
 * background with the ink on top, two pasted screenshots) are painted in order
 * where the page puts them. A piece that is missing is REPORTED, so a half-read
 * page is visible rather than silently partial.
 */
export function composePage(planes) {
  const pieces = planes.filter((p) => p.gray), omitted = planes.length - pieces.length;
  if (!pieces.length) return null;
  if (pieces.length === 1) {
    const picture = pieces[0];
    // One long scan may be painted on consecutive sheets at different
    // offsets. Let the same compositor clip it to the visible page below.
    const [a, b, c, d, x, y] = picture.at;
    const [w, h] = picture.sheet;
    if (x + Math.min(0, a) + Math.min(0, c) >= -0.01 &&
        y + Math.min(0, b) + Math.min(0, d) >= -0.01 &&
        x + Math.max(0, a) + Math.max(0, c) <= w + 0.01 &&
        y + Math.max(0, b) + Math.max(0, d) <= h + 0.01) return { ...picture, omitted };
  }

  const size = ({ at: [a, b, c, d] }) => Math.abs(a * d - b * c);
  const [wide, high] = pieces[0].sheet;
  // As fine as the finest piece, not counting a logo: no stroke gets lost here.
  const main = pieces.filter((p) => size(p) > wide * high * 0.03);
  const scale = Math.min(MAX_DRAWN / Math.max(wide, high),
    Math.max(...(main.length ? main : pieces).map((p) => Math.sqrt((p.width * p.height) / (size(p) || 1)))));
  const width = Math.max(1, Math.round(wide * scale)), height = Math.max(1, Math.round(high * scale));
  const gray = new Uint8Array(width * height).fill(255);
  for (const piece of pieces) {
    const [a, b, c, d, e, f] = piece.at.map((v) => v * scale), det = a * d - b * c;
    if (!det) continue;
    const x0 = Math.max(0, Math.floor(e + Math.min(0, a) + Math.min(0, c)));
    const x1 = Math.min(width, Math.ceil(e + Math.max(0, a) + Math.max(0, c)));
    const y0 = Math.max(0, Math.floor(f + Math.min(0, b) + Math.min(0, d)));
    const y1 = Math.min(height, Math.ceil(f + Math.max(0, b) + Math.max(0, d)));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const u = ((x + 0.5 - e) * d - (y + 0.5 - f) * c) / det;
      const v = 1 - ((y + 0.5 - f) * a - (x + 0.5 - e) * b) / det;
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
      const shade = piece.gray[Math.floor(v * piece.height) * piece.width + Math.floor(u * piece.width)];
      const spot = y * width + x;
      if (piece.ink === undefined) gray[spot] = piece.sheer ? Math.min(gray[spot], shade) : shade;
      else if (shade === 0) gray[spot] = piece.ink;
    }
  }
  return { gray, width, height, omitted };
}

/**
 * One page of a PDF as a base64 PNG, or null when the page holds no image.
 *
 * Null is a real answer and must not be smoothed into an empty image: a page
 * that is a vector drawing, or one whose only image object is in a colour
 * space this cannot read, has nothing for a model to transcribe, and saying so
 * is what stops a blank prompt coming back as an invented page.
 */
export async function renderPageImage(bytes, pageNumber, { maxDim = MAX_PAGE_DIMENSION } = {}) {
  const pdf = await getDocumentProxy(bytes);
  const composed = composePage(await pageImagePlanes(pdf, pageNumber));
  if (!composed) return null;
  const small = downscale(composed.gray, composed.width, composed.height, maxDim);
  const png = encodeGrayPng(small.gray, small.width, small.height);
  return {
    page: pageNumber,
    width: small.width,
    height: small.height,
    source_width: composed.width,
    source_height: composed.height,
    omitted_images: composed.omitted,
    png_base64: Buffer.from(png).toString("base64"),
  };
}

/** How much of a page its pictures cover (1 is the whole sheet), in how many pieces, and the name of the last one. */
async function pictureShare(page) {
  const { OPS } = await getResolvedPDFJS();
  const { fnArray, argsArray } = await page.getOperatorList();
  // A painted picture fills the unit square, so only the size of the current
  // matrix matters. A picture that cannot be decoded is still painted here, and
  // its page still has to be named. PDF.js drops a broken stencil altogether:
  // what is left is a place made ready for it, with nothing painted in it.
  const size = (m) => (m ? Math.abs(m[0] * m[3] - m[1] * m[2]) : 1);
  const grouped = {
    [OPS.paintInlineImageXObjectGroup]: (a) => a[1].map(item => size(item.transform)),
    [OPS.paintImageMaskXObjectGroup]: (a) => a[0].map(item => size(item.transform)),
    [OPS.paintImageXObjectRepeat]: (a) => Array(a[3].length / 2).fill(Math.abs(a[1] * a[2])),
    [OPS.paintImageMaskXObjectRepeat]: (a) => Array(a[5].length / 2).fill(size([a[1], a[2], a[3], a[4]])),
  };
  const saved = [];
  let scale = 1, area = 0, pieces = 0, key = null, open = false;
  const add = () => { area += scale; pieces++; };
  fnArray.forEach((fn, i) => {
    if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) saved.push(scale);
    if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) {
      if (open) add();
      open = false;
      scale = saved.pop() ?? 1;
    } else if (fn === OPS.transform) {
      scale *= size(argsArray[i]);
      open = true;
    } else if (fn === OPS.paintFormXObjectBegin) scale *= size(argsArray[i]?.[0]);
    else if ([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject].includes(fn)) {
      add();
      key = argsArray[i]?.[0];
      open = false;
    } else if (grouped[fn]) {
      for (const fraction of grouped[fn](argsArray[i])) { area += scale * fraction; pieces++; }
      key = null;
      open = false;
    } else if ([OPS.constructPath, OPS.showText, OPS.shadingFill, OPS.paintSolidColorImageMask].includes(fn)) open = false;
  });
  const [left, top, right, bottom] = page.view;
  return { share: area / Math.abs((right - left) * (bottom - top)), pieces, key };
}

/** How many of these shapes stand in a row of at least four of about one height. */
function inLines(shapes) {
  shapes.sort((a, b) => a[0] - b[0]);
  const place = shapes.map(() => 1), before = [], kept = new Set();
  shapes.forEach(([, end, top, bottom], i) => {
    const high = bottom - top + 1, near = Math.max(1, high / 4);
    for (let j = i + 1; j < shapes.length && shapes[j][0] <= end + high * 1.5; j++) {
      const [start, , up, down] = shapes[j], own = down - up + 1;
      if (start < end || own * 2 < high || own > high * 2 || place[j] > place[i]) continue;
      if (Math.abs(up - top) <= near || Math.abs(down - bottom) <= near) [place[j], before[j]] = [place[i] + 1, i];
    }
    if (place[i] >= 4) for (let k = i; k !== undefined && !kept.has(k); k = before[k]) kept.add(k);
  });
  return kept.size;
}

/**
 * How many letters a picture shows, roughly: dark shapes of letter size, on
 * paper, in lines. Paper is one even light shade and is judged patch by patch,
 * so a page photographed on a dark desk is counted. A photograph is full of
 * small shapes as well, but hardly ever do four of a size stand side by side.
 */
export function lettersOn(gray, width, height) {
  const PATCH = 100, ink = new Uint8Array(width * height), stack = [], shapes = [];
  for (let top = 0; top < height; top += PATCH) for (let left = 0; left < width; left += PATCH) {
    const right = Math.min(width, left + PATCH), bottom = Math.min(height, top + PATCH), all = (right - left) * (bottom - top);
    const shades = new Uint32Array(256);
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) shades[gray[y * width + x]]++;
    let paper = 255, even = 0;
    for (let seen = shades[255]; paper > 0 && seen < all / 4;) seen += shades[--paper];
    if (paper < 100) continue;
    for (let shade = paper - 12; shade <= Math.min(255, paper + 12); shade++) even += shades[shade];
    if (even < all / 2) continue;
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) ink[y * width + x] = gray[y * width + x] < paper - 40 ? 1 : 0;
  }
  for (let first = 0; first < ink.length; first++) {
    if (!ink[first]) continue;
    let left = width, right = 0, bottom = 0, size = 0;
    const top = Math.floor(first / width);
    ink[first] = 0;
    stack.push(first);
    while (stack.length) {
      const at = stack.pop(), x = at % width, y = (at - x) / width;
      size++;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y > bottom) bottom = y;
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (ink[next]) { ink[next] = 0; stack.push(next); }
        }
      }
    }
    const wide = right - left + 1, high = bottom - top + 1, long = Math.max(wide, high), short = Math.min(wide, high), full = size / (wide * high);
    // Dust, rules, blocks and the windows of a house are no letters; a written word is one thin, longer shape.
    if (long >= 4 && long <= 250 && short <= 100 && long <= short * 12 && (long > 60 ? full < 0.4 : short < 8 || full < 0.85)) shapes.push([left, right, top, bottom]);
  }
  // On a page that lies on its side the lines run from top to bottom.
  return Math.max(inLines(shapes), inLines(shapes.map(([left, right, top, bottom]) => [top, bottom, left, right])));
}

/**
 * How many letters a picture must show before the typed text of its page cannot
 * be all of its print. An empty back, a photograph, or a sheet whose scanner
 * wrote its own text layer shows fewer.
 */
function moreThan(typed) {
  let own = 0; // A Chinese or Japanese character is a few shapes on paper.
  for (const letter of typed.replace(/[ \n\r\t]+/g, "")) own += letter.codePointAt(0) > 0x2e80 ? 3 : 1;
  return 30 + 1.6 * own;
}

/** A page with more typed characters than this is a typed page, whatever lies behind them. */
const TYPED_PAGE = 1000;

/**
 * Which pages are pictures of a page that nobody read: covered by images, with
 * print on them that is not in the page's typed text.
 *
 * `pages` is the typed text of every page. The pictures come along when these
 * pages make up half of the file, at most `draw` of them (0 is all, below 0
 * none). A page with hardly any typed text whose picture cannot be drawn for
 * sure is named as well, and so is one there was no time to look at: naming it
 * is cheaper than losing it, or the file, to a slow look.
 */
export async function scannedPagesAmong(bytes, pages, { draw = 0, maxDim = MAX_PAGE_DIMENSION, budgetMs = 20_000 } = {}) {
  // Without a stored picture in the file, only a page with next to no text needs a look.
  const pictured = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).includes("/Image");
  const look = pages.map((typed, i) => ({ n: i + 1, typed, bare: typed.trim().length < MIN_CHARS_PER_PAGE }))
    .filter(({ typed, bare }) => bare || (pictured && typed.trim().length < TYPED_PAGE));
  const found = [];
  if (!look.length) return found;
  const pdf = await getDocumentProxy(bytes);
  const started = Date.now(), backdrops = new Map();
  for (const [seen, { n, typed, bare }] of look.entries()) {
    // A file that turns out to be a scan gets the time a scan needs.
    if (Date.now() - started > budgetMs * (found.length * 2 >= seen ? 3 : 1)) {
      if (bare) found.push({ page: n, omitted: true });
      continue;
    }
    const page = await pdf.getPage(n);
    const { share, pieces, key } = await pictureShare(page);
    // Under a good deal of typed text only a picture as large as the sheet can be the page itself.
    // The picture behind every slide of a deck is one picture, and is judged once.
    if (share >= (bare ? 0.5 : 0.9) && (bare || !(backdrops.get(key) < moreThan(typed)))) {
      const planes = await pageImagePlanes(pdf, n), composed = composePage(planes);
      const small = composed && downscale(composed.gray, composed.width, composed.height, maxDim);
      const whole = small && !composed.omitted && planes.length === pieces;
      // Counted both ways round: black on white, and white on black.
      const letters = small ? Math.max(lettersOn(small.gray, small.width, small.height),
        lettersOn(small.gray.map((shade) => 255 - shade), small.width, small.height)) : 0;
      if (whole && pieces === 1 && key != null) backdrops.set(key, letters);
      // Fine print can collapse to thin strokes in a low resolution scan.
      // Keep the original bare-page check for ink on an otherwise white sheet.
      const inkOnPaper = bare && whole && small.gray.some(v => v < 128) &&
        small.gray.reduce((n, v) => n + (v >= 240), 0) >= small.gray.length * 0.8;
      if ((bare && !whole) || inkOnPaper || letters >= moreThan(typed)) {
        const omitted = draw > 0 && found.length >= draw;
        found.push({ page: n, ...(omitted ? { omitted } : small && draw >= 0 ? { small,
          source_width: composed.width, source_height: composed.height, omitted_images: composed.omitted } : {}) });
      }
    }
    page.cleanup();
  }
  const send = found.length * 2 >= pages.length;
  return found.map(({ small, ...page }) => (small && send ? { ...page, width: small.width, height: small.height,
    png_base64: Buffer.from(encodeGrayPng(small.gray, small.width, small.height)).toString("base64") } : page));
}

// The older reader stacked equal widths. Otherwise the largest pixel
// count won, even when it was just a heading. A logo inside a complete
// page adds no coverage. Look for another piece beyond that old crop.
function missedStrip(planes) {
  const images = planes.filter(p => p.gray && p.ink === undefined);
  if (!images.length || (images.length === planes.length && images.every(p => p.width === images[0].width))) return false;
  const old = images.reduce((a, b) => a.width * a.height >= b.width * b.height ? a : b);
  const bounds = ({ at: [a,b,c,d,x,y] }) => [
    x + Math.min(0,a) + Math.min(0,c), y + Math.min(0,b) + Math.min(0,d),
    x + Math.max(0,a) + Math.max(0,c), y + Math.max(0,b) + Math.max(0,d),
  ];
  const [l,t,r,b] = bounds(old), [width,height] = old.sheet;
  return planes.some(p => {
    if (!p.gray || p === old) return false;
    const [x,y,right,bottom] = bounds(p);
    return Math.max(x,0) < l - 1 || Math.max(y,0) < t - 1 ||
      Math.min(right,width) > r + 1 || Math.min(bottom,height) > b + 1;
  });
}

/** Every page of a PDF as a base64 PNG. Pages with no image come back null. */
export async function renderPdfPageImages(bytes, { maxPages = 0, maxDim = MAX_PAGE_DIMENSION } = {}) {
  const pdf = await getDocumentProxy(bytes);
  const total = pdf.numPages;
  const limit = maxPages > 0 ? Math.min(total, maxPages) : total;
  const pages = [];
  for (let n = 1; n <= limit; n++) {
    const planes = await pageImagePlanes(pdf, n), composed = composePage(planes);
    if (!composed) { pages.push(null); continue; }
    const small = downscale(composed.gray, composed.width, composed.height, maxDim);
    pages.push({
      page: n,
      ...(missedStrip(planes) ? { missed_strip: true } : {}),
      width: small.width,
      height: small.height,
      source_width: composed.width,
      source_height: composed.height,
      omitted_images: composed.omitted,
      png_base64: Buffer.from(encodeGrayPng(small.gray, small.width, small.height)).toString("base64"),
    });
  }
  return { totalPages: total, rendered: limit, pages };
}
