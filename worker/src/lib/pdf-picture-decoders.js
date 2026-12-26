/**
 * PDF.js 6.1.200 plain JS fallbacks. Only the fixed local imports below
 * can supply a decoder. The package ships both upstream license pairs.
 * A rejected decode follows PDF.js's ordinary missing-image path.
 */
const DECODERS = {
  "jbig2_nowasm_fallback.js": () => import("../vendor/pdfjs-jbig2.mjs"),
  "openjpeg_nowasm_fallback.js": () => import("../vendor/pdfjs-openjpeg.mjs"),
};

const local = typeof process !== "undefined" && process.versions?.node;
const MiB = 2 ** 20;
const MAX_PIXELS = local ? 64_000_000 : 12_000_000;
const MAX_SIDE = 32768;
function checkDimensions(width, height) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n <= MAX_SIDE) ||
      width * height > MAX_PIXELS) throw Error("picture size");
}

// OpenJPEG can scale as it decodes. Keep at least the 1600 pixels used
// by the page reader, even when PDF.js cannot find a browser canvas.
export function jpxReduction(width, height, components) {
  checkDimensions(width, height);
  if (!Number.isInteger(components) || components < 1 || components > 4) throw Error("picture channels");
  return Math.max(0, Math.floor(Math.log2(Math.max(width, height) / 1600)));
}

const JBIG2_FILE_HEADER = [0x97, 0x4a, 0x42, 0x32, 0x0d, 0x0a, 0x1a, 0x0a];
const JBIG2_MIN_SEGMENT = 11;
const JBIG2_END_OF_PAGE = 49;
const JBIG2_END_OF_FILE = 51;
/** Text, pattern and picture regions: the segments that put ink on the page. */
const paintsJbig2Page = (type) => type >= 4 && type <= 43 && type !== 16;

/**
 * True when JBIG2 data ends before the length its own segments promise.
 *
 * Each segment starts with a header that says how long it is (ITU-T T.88,
 * 7.2), so this is exact rather than a guess. Stray bytes after the last
 * segment are ordinary and are ignored, as the decoder itself ignores them,
 * unless nothing has been painted yet: then they are the start of a region
 * that was cut off. A shared segment only holds letter shapes and never paints.
 */
function jbig2StopsEarly(bytes, { shared = false } = {}) {
  const u32 = (at) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
  if (!bytes?.length) return true;
  let at = 0, count = 0;
  let painted = false;
  if (JBIG2_FILE_HEADER.every((byte, index) => bytes[index] === byte)) at = bytes[8] & 2 ? 9 : 13;
  while (at + JBIG2_MIN_SEGMENT <= bytes.length) {
    if (++count > 65536) return true;
    const number = u32(at);
    const type = bytes[at + 4] & 63;
    const wideAssociation = bytes[at + 4] & 64;
    let references = bytes[at + 5] >> 5;
    if (references === 7) {
      references = u32(at + 5) & 0x1fffffff;
      at += 9 + Math.ceil((references + 1) / 8);
    } else at += 6;
    at += references * (number <= 256 ? 1 : number <= 65536 ? 2 : 4) + (wideAssociation ? 4 : 1);
    if (at + 4 > bytes.length) return true;
    const length = u32(at);
    at += 4;
    if (type === JBIG2_END_OF_PAGE || type === JBIG2_END_OF_FILE) return !shared && !painted;
    // A length may be left open. The decoder then looks for the end mark.
    if (length === 0xffffffff) return !paintsJbig2Page(type) || at + 8 > bytes.length;
    if (type === 48 || paintsJbig2Page(type)) {
      if (length < 8) return true;
      checkDimensions(u32(at), u32(at + 4));
    }
    at += length;
    if (at > bytes.length) return true;
    painted ||= paintsJbig2Page(type);
  }
  return !shared && !painted;
}

/** The bottom rows that hold only zero bytes, which is how a missing row arrives. */
function emptyRowsAtTheEnd(picture, width, height) {
  const rowBytes = (width + 7) >> 3;
  let end = Math.min(picture.length, rowBytes * height);
  while (end > 0 && picture[end - 1] === 0) end--;
  return height - Math.ceil(end / rowBytes);
}

/** Fax data closes with two end-of-line marks in a row. Data that has them is whole. */
const hasFaxEndMark = (bytes) =>
  /0{11}1{1,2}0{11}1/.test(Array.from(bytes.subarray(-16), (byte) => byte.toString(2).padStart(8, "0")).join(""));

/** Below this share of the page, a missing edge is a wrong height, not a lost page. */
const MISSING_ROWS_SHARE = 0.02;

// A Worker clock may stand still during synchronous work. The generated
// loops check every 65536 iterations, with a second, finite work limit.
// Each JS decoder call is synchronous once the module has loaded.
export async function loadPdfPictureDecoder(name, forget) {
  const { default: create } = await DECODERS[name]();
  let until, remaining;
  const decoder = await create({
    heapLimit: (local ? (name.startsWith("jbig2") ? 96 : 192) : 40) * MiB,
    checkBudget() {
      if (--remaining <= 0 || Date.now() > until) throw Error("picture budget");
      return true;
    },
    warn() {}, print() {}, printErr() {},
  });
  const { writeArrayToMemory: write, _malloc: allocate, _jbig2_decode: jbig2,
    _ccitt_decode: fax, _jp2_decode: jpeg2000 } = decoder;
  const given = new Map();
  const fail = error => {
    // A decoder stopped in the middle of a call must not be reused.
    given.clear();
    decoder.imageData = null;
    forget();
    throw error;
  };
  decoder._malloc = size => {
    try {
      if (!given.size) {
        until = Date.now() + (local ? 5000 : 1000);
        remaining = local ? 16384 : 4096;
      }
      if (!Number.isSafeInteger(size) || size <= 0 || size > (local ? 40 : 8) * MiB) throw Error("picture input");
      const address = allocate(size);
      if (!address) throw Error("picture allocation");
      return address;
    } catch (error) { fail(error); }
  };
  decoder.writeArrayToMemory = (bytes, at) => {
    try {
      given.set(at, bytes);
      write(bytes, at);
    } catch (error) { fail(error); }
  };
  const guarded = decode => (...args) => {
    try {
      const result = decode(...args);
      if (result || !decoder.imageData || Date.now() > until) throw Error("picture decode");
      return result;
    } catch (error) { fail(error); }
    finally { given.clear(); }
  };

  if (jbig2) decoder._jbig2_decode = guarded((at, size, width, height, sharedAt, sharedSize) => {
    checkDimensions(width, height);
    if (jbig2StopsEarly(given.get(at)) || (sharedSize && jbig2StopsEarly(given.get(sharedAt), { shared: true }))) {
      throw Error("short picture");
    }
    jbig2(at, size, width, height, sharedAt, sharedSize);
  });
  if (fax) decoder._ccitt_decode = guarded((at, size, width, height, ...how) => {
    const columns = how[4], rows = how[5] || height;
    checkDimensions(width, height);
    checkDimensions(columns, rows);
    // PDFium pads missing rows and accepts streams that contain no codes.
    // A conflicting stride can turn the amounts into different marks.
    if (columns !== width || rows !== height || !given.get(at).some(byte => byte !== 0)) throw Error("invalid fax");
    fax(at, size, width, height, ...how);
    const picture = decoder.imageData;
    if (!picture || picture.length < Math.ceil(width / 8) * height) throw Error("short picture");
    const empty = emptyRowsAtTheEnd(picture, width, height);
    if (empty <= height * MISSING_ROWS_SHARE || hasFaxEndMark(given.get(at))) return;
    // A scanner may include a black border and omit the end marker.
    // Appending another copy can change only rows missing from the first.
    const again = decoder._malloc(size * 2);
    try {
      write(given.get(at), again);
      write(given.get(at), again + size);
      fax(again, size * 2, width, height, ...how);
      if (emptyRowsAtTheEnd(decoder.imageData, width, height) !== empty) throw Error("short fax");
      decoder.imageData = picture;
    } finally { decoder._free(again); }
  });
  if (jpeg2000) decoder._jp2_decode = guarded((at, size, ...options) => {
    const bytes = given.get(at);
    let end = bytes.length;
    while (end > 1 && (bytes[end - 2] !== 0xff || bytes[end - 1] !== 0xd9)) end--;
    if (end <= 1) throw Error("short JPEG 2000");
    return jpeg2000(at, size, ...options);
  });
  return decoder;
}
