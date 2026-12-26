/**
 * Synthetic scanned statements with known figures on known pages.
 *
 * Every page is drawn here with a five by seven pixel font, so a test knows
 * each pixel it should get back. No real document, name or account is used.
 *
 * `readSentPicture` stands in for the picture-reading model. It is not told
 * the answer: it reads the figures out of the PNG that would have been sent,
 * so a missing page, a logo strip or a sideways page gives the wrong words.
 */

import { deflateSync, inflateSync } from "node:zlib";
import { assemble } from "./scan-pdf.mjs";
import { jbig2Generic, jbig2Symbols } from "./jbig2-encode.mjs";

const GLYPHS = {
  0: "0e11131519110e", 1: "040c040404040e", 2: "0e11010204081f", 3: "1f02040201110e", 4: "02060a121f0202",
  5: "1f101e0101110e", 6: "0608101e11110e", 7: "1f010204080808", 8: "0e11110e11110e", 9: "0e11110f01020c",
  A: "0e11111f111111", B: "1e11111e11111e", C: "0e11101010110e", D: "1c12111111121c", E: "1f10101e10101f",
  F: "1f10101e101010", G: "0e11101711110f", H: "1111111f111111", I: "0e04040404040e", J: "0702020202120c",
  K: "11121418141211", L: "1010101010101f", M: "111b1515111111", N: "11111915131111", O: "0e11111111110e",
  P: "1e11111e101010", Q: "0e11111115120d", R: "1e11111e141211", S: "0f10100e01011e", T: "1f040404040404",
  U: "1111111111110e", V: "11111111110a04", W: "1111111515150a", X: "11110a040a1111", Y: "1111110a040404",
  Z: "1f01020408101f", ".": "00000000000c0c", ",": "000000000c0408", $: "040f140e051e04", "-": "0000001f000000",
  "/": "00010204081000", ":": "000c0c000c0c00",
};
const glyphRows = (character) => Buffer.from(GLYPHS[character], "hex");

/** A blank page: one byte per pixel, 1 = ink. */
export const blankPage = (width, height) => ({ width, height, data: new Uint8Array(width * height) });

function glyphBitmap(character, scale) {
  const rows = glyphRows(character);
  const bitmap = blankPage(5 * scale, 7 * scale);
  for (let y = 0; y < bitmap.height; y++) {
    for (let x = 0; x < bitmap.width; x++) {
      bitmap.data[y * bitmap.width + x] = (rows[Math.floor(y / scale)] >> (4 - Math.floor(x / scale))) & 1;
    }
  }
  return bitmap;
}

export function paint(page, bitmap, left, top) {
  for (let y = 0; y < bitmap.height; y++) {
    for (let x = 0; x < bitmap.width; x++) {
      if (bitmap.data[y * bitmap.width + x]) page.data[(top + y) * page.width + left + x] = 1;
    }
  }
}

/** Where the text of a page starts and how large it is, so the reader can find it. */
const MARGIN = 6;
const LINE = 11;

/**
 * One drawn page: its pixels, its distinct shapes and where each was painted.
 * The shapes and places are what a symbol-coded JBIG2 page is made of.
 */
export function drawPage(lines, { width = 640, height = 400, scale = 2 } = {}) {
  const bitmap = blankPage(width, height);
  const symbols = [];
  const known = new Map();
  const placed = [];
  lines.forEach((line, row) => {
    [...line].forEach((character, column) => {
      if (character === " ") return;
      if (!known.has(character)) { known.set(character, symbols.length); symbols.push(glyphBitmap(character, scale)); }
      const x = (MARGIN + column * 6) * scale, y = (MARGIN + row * LINE) * scale;
      paint(bitmap, symbols[known.get(character)], x, y);
      placed.push({ symbol: known.get(character), x, y });
    });
  });
  return { lines, scale, width, height, bitmap, symbols, placed };
}

/** Pages that share one set of shapes, numbered across the whole document. */
export function drawPages(pagesOfLines, options) {
  const symbols = [], numbers = new Map();
  const pages = pagesOfLines.map((lines) => drawPage(lines, options));
  for (const page of pages) {
    const map = page.symbols.map((bitmap) => {
      const key = `${bitmap.width}x${bitmap.height}:${Buffer.from(bitmap.data).toString("base64")}`;
      if (!numbers.has(key)) { numbers.set(key, symbols.length); symbols.push(bitmap); }
      return numbers.get(key);
    });
    page.placed = page.placed.map((p) => ({ ...p, symbol: map[p.symbol] }));
  }
  return { pages, symbols };
}

export const statementLines = (page, figure, pages = 1) => [
  `STATEMENT PAGE ${page} OF ${pages}`,
  "OPENING BALANCE",
  `$${figure}`,
  "DEPOSITS AND CREDITS",
  "SYNTHETIC TEST PAPER",
];

/** The bank's logo strip: a dark band with nothing to read in it. */
export function logoStrip(width = 300, height = 40) {
  const strip = blankPage(width, height);
  for (let y = 4; y < height - 4; y++) for (let x = 4; x < width - 4; x++) strip.data[y * width + x] = (x + y) % 3 ? 1 : 0;
  return strip;
}

/* --------------------------------------------------------- picture codecs */

/** One bit per pixel, a set bit is WHITE, the way DeviceGray wants it. */
export function packWhite({ width, height, data }) {
  const rowBytes = Math.ceil(width / 8);
  const out = Buffer.alloc(rowBytes * height, 0xff);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) if (data[y * width + x]) out[y * rowBytes + (x >> 3)] &= ~(0x80 >> (x & 7));
  }
  return out;
}

const bilevel = (bitmap, filter, stream, more = "") => ({
  width: bitmap.width, height: bitmap.height, stream,
  dict: `/ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /${filter}${more}`,
});

export const flateImage = (bitmap) => bilevel(bitmap, "FlateDecode", deflateSync(packWhite(bitmap)));
export const jbig2Image = (bitmap, options) => bilevel(bitmap, "JBIG2Decode", jbig2Generic(bitmap, options));

/** Symbol-coded pages, with one shared dictionary or one per page. */
export function jbig2SymbolImages({ pages, symbols }, { shared = true } = {}) {
  const coded = jbig2Symbols(symbols, pages, { shared });
  return coded.pages.map((stream, index) => ({
    ...bilevel(pages[index].bitmap, "JBIG2Decode", stream), ...(coded.globals ? { globals: coded.globals } : {}),
  }));
}

/* ------------------------------------------------------------------- pdf */

const IDENTITY = [1, 0, 0, 1, 0, 0];

/**
 * A PDF from page descriptions.
 *
 * page = {
 *   box: [width, height], rotate, text: ["typed line", ...],
 *   images: [{ image, at: [a, b, c, d, e, f] }],   // the picture's matrix
 *   packedText,                                    // the drawing steps, deflated, instead of the above
 * }
 * A picture used on many pages is stored once, like real scanners do.
 */
export function scanDocument(pages) {
  const objects = ["", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const numbers = new Map();
  const add = (object) => objects.push(object);
  const store = (image) => {
    if (numbers.has(image)) return numbers.get(image);
    let more = image.parms ? ` /DecodeParms << ${image.parms} >>` : "";
    if (image.globals) {
      if (!numbers.has(image.globals)) {
        numbers.set(image.globals, add({ dict: `<< /Length ${image.globals.length} >>`, stream: image.globals }));
      }
      more = ` /DecodeParms << /JBIG2Globals ${numbers.get(image.globals)} 0 R >>`;
    }
    const smask = image.smask ? ` /SMask ${store(image.smask)} 0 R` : "";
    numbers.set(image, add({
      dict: `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} ${image.dict}${more}${smask} /Length ${image.stream.length} >>`,
      stream: image.stream,
    }));
    return numbers.get(image);
  };
  const kids = [];
  for (const { box = [612, 792], rotate = null, text = [], images = [], extra = "", packedText = null } of pages) {
    const names = images.map(({ image }, index) => `/Im${index} ${store(image)} 0 R`).join(" ");
    const typed = text.length
      ? `BT /F1 10 Tf 12 TL 36 ${box[1] - 36} Td ${text.map((line) => `(${line.replace(/[()\\]/g, "\\$&")}) Tj T*`).join(" ")} ET\n` : "";
    const drawn = images.map(({ at = IDENTITY }, index) => `q ${at.join(" ")} cm /Im${index} Do Q\n`).join("");
    const content = packedText || Buffer.from(drawn + typed + extra);
    const contents = add({ dict: `<< /Length ${content.length}${packedText ? " /Filter /FlateDecode" : ""} >>`, stream: content });
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${box.join(" ")}]${rotate === null ? "" : ` /Rotate ${rotate}`} ` +
      `/Resources << /Font << /F1 3 0 R >> /XObject << ${names} >> >> /Contents ${contents} 0 R >>`));
  }
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${kids.map((n) => `${n} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  return assemble(objects);
}

/** One picture that covers the whole page. */
export const fullPage = (image, more = {}) => ({ box: [612, 792], images: [{ image, at: [612, 0, 0, 792, 0, 0] }], ...more });

/* ------------------------------------------------- what would be sent */

/** An independent PNG reader: greyscale, 8 bit, no row filter. */
export function decodeSentPng(base64) {
  const png = Buffer.from(base64, "base64");
  if (png.toString("latin1", 1, 4) !== "PNG") throw new Error("not a PNG");
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
  if (png[24] !== 8 || png[25] !== 0) throw new Error("not 8-bit greyscale");
  const data = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const gray = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    if (raw[y * (width + 1)] !== 0) throw new Error("unexpected PNG row filter");
    raw.copy(gray, y * width, y * (width + 1) + 1, (y + 1) * (width + 1));
  }
  return { width, height, gray };
}

/** The pixels a drawn page must arrive with: ink 0, paper 255. */
export const expectedGray = ({ data }) => Buffer.from(data, 0, data.length).map((ink) => (ink ? 0 : 255));

/** The number of pixels that differ, or a sentence when the sizes differ. */
export function differingPixels(base64, bitmap) {
  const sent = decodeSentPng(base64);
  if (sent.width !== bitmap.width || sent.height !== bitmap.height) {
    return `sent ${sent.width}x${sent.height}, expected ${bitmap.width}x${bitmap.height}`;
  }
  const want = expectedGray(bitmap);
  let different = 0;
  for (let i = 0; i < want.length; i++) if (want[i] !== sent.gray[i]) different++;
  return different;
}

/** Read the drawn words back out of the picture. Unknown marks come back as "?". */
export function readSentPicture(base64, { scale = 2 } = {}) {
  const { width, height, gray } = decodeSentPng(base64);
  const names = new Map(Object.keys(GLYPHS).map((character) => [glyphRows(character).toString("hex"), character]));
  const lines = [];
  for (let row = 0; (MARGIN + row * LINE + 7) * scale <= height; row++) {
    let line = "";
    for (let column = 0; (MARGIN + column * 6 + 5) * scale <= width; column++) {
      const cell = Buffer.alloc(7);
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 5; x++) {
          const px = (MARGIN + column * 6 + x) * scale + (scale >> 1), py = (MARGIN + row * LINE + y) * scale + (scale >> 1);
          if (gray[py * width + px] < 128) cell[y] |= 1 << (4 - x);
        }
      }
      line += cell.every((bits) => bits === 0) ? " " : names.get(cell.toString("hex")) || "?";
    }
    lines.push(line.trimEnd());
  }
  return lines.join("\n").trim();
}
