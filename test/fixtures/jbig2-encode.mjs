/**
 * A small JBIG2 encoder, for tests only.
 *
 * Bank statements arrive as JBIG2 pictures inside PDFs, and no JBIG2 encoder is
 * bundled or installed here. This one writes the two shapes scanners really
 * produce: a generic region (the whole page as one coded bitmap) and a symbol
 * dictionary plus a text region (every letter shape once, then positions). The
 * dictionary can sit in the page stream or in a shared /JBIG2Globals segment.
 *
 * It is written from ITU-T T.88 and is never its own judge: the decoder under
 * test is PDFium's, so a mistake here shows up as pixels that do not match.
 *
 * A bitmap is {width, height, data} with one byte per pixel, 1 = black ink.
 */

/* Table E.1: Qe, next state on MPS, next state on LPS, switch flag. */
const QE = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0],
  [0x5601, 7, 6, 1], [0x5401, 8, 14, 0], [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0],
  [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0], [0x5101, 17, 15, 0], [0x4801, 18, 16, 0],
  [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
  [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0],
  [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0], [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0],
  [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0], [0x0049, 41, 38, 0], [0x0025, 42, 39, 0],
  [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0],
];

/** The MQ arithmetic encoder of Annex E. Contexts are {index, mps} per slot. */
class ArithmeticEncoder {
  constructor() {
    this.a = 0x8000;
    this.c = 0;
    this.ct = 12;
    this.bytes = [];
    this.b = -1; // the byte before the first one
  }
  encode(contexts, cx, bit) {
    let state = contexts[cx];
    let index = state >> 1;
    let mps = state & 1;
    const [qe, nmps, nlps, flip] = QE[index];
    this.a -= qe;
    if (bit === mps) {
      if (this.a & 0x8000) { this.c += qe; return; }
      if (this.a < qe) this.a = qe; else this.c += qe;
      index = nmps;
    } else {
      if (this.a < qe) this.c += qe; else this.a = qe;
      if (flip) mps = 1 - mps;
      index = nlps;
    }
    contexts[cx] = (index << 1) | mps;
    do {
      this.a = (this.a << 1) & 0xffff;
      this.c *= 2;
      if (--this.ct === 0) this.byteOut();
    } while (!(this.a & 0x8000));
  }
  emit(byte) {
    if (this.b >= 0) this.bytes.push(this.b);
    this.b = byte;
  }
  byteOut() {
    const stuffed = () => {
      this.emit(Math.floor(this.c / 0x100000));
      this.c %= 0x100000;
      this.ct = 7;
    };
    const plain = () => {
      this.emit(Math.floor(this.c / 0x80000));
      this.c %= 0x80000;
      this.ct = 8;
    };
    if (this.b === 0xff) return stuffed();
    if (this.c < 0x8000000) return plain();
    // A carry travels into the byte already written.
    this.b += 1;
    if (this.b === 0xff) { this.c %= 0x8000000; return stuffed(); }
    this.c -= 0x8000000;
    plain();
  }
  finish() {
    const top = this.c + this.a;
    this.c = Math.floor(this.c / 0x10000) * 0x10000 + 0xffff;
    if (this.c >= top) this.c -= 0x8000;
    this.c *= 2 ** this.ct; this.byteOut();
    this.c *= 2 ** this.ct; this.byteOut();
    if (this.b !== 0xff) this.emit(0xff);
    this.emit(0xac);
    this.bytes.push(this.b);
    return Buffer.from(this.bytes);
  }
}

/** Annex A.2: one signed integer, or null for the out-of-band value. */
function encodeInteger(coder, contexts, value) {
  let prev = 1;
  const bit = (b) => {
    coder.encode(contexts, prev, b);
    prev = prev < 256 ? (prev << 1) | b : ((((prev << 1) | b) & 511) | 256);
  };
  const bits = (v, n) => { for (let i = n - 1; i >= 0; i--) bit(Math.floor(v / 2 ** i) & 1); };
  if (value === null) { bit(1); bit(0); bits(0, 2); return; }
  bit(value < 0 ? 1 : 0);
  const v = Math.abs(value);
  if (v < 4) { bit(0); bits(v, 2); }
  else if (v < 20) { bit(1); bit(0); bits(v - 4, 4); }
  else if (v < 84) { bits(6, 3); bits(v - 20, 6); }
  else if (v < 340) { bits(14, 4); bits(v - 84, 8); }
  else if (v < 4436) { bits(30, 5); bits(v - 340, 12); }
  else { bits(31, 5); bits(v - 4436, 32); }
}

/** Annex A.3: a symbol number, most significant bit first. */
function encodeSymbolId(coder, contexts, id, length) {
  let prev = 1;
  for (let i = length - 1; i >= 0; i--) {
    const b = (id >> i) & 1;
    coder.encode(contexts, prev, b);
    prev = (prev << 1) | b;
  }
}

const at = (bitmap, x, y) =>
  (x < 0 || y < 0 || x >= bitmap.width || y >= bitmap.height ? 0 : bitmap.data[y * bitmap.width + x]);

/** Template 0 with the adaptive pixels at their usual places. */
function genericContext(b, x, y) {
  return at(b, x - 1, y) | (at(b, x - 2, y) << 1) | (at(b, x - 3, y) << 2) | (at(b, x - 4, y) << 3) |
    (at(b, x + 3, y - 1) << 4) | (at(b, x + 2, y - 1) << 5) | (at(b, x + 1, y - 1) << 6) | (at(b, x, y - 1) << 7) |
    (at(b, x - 1, y - 1) << 8) | (at(b, x - 2, y - 1) << 9) | (at(b, x - 3, y - 1) << 10) | (at(b, x + 2, y - 2) << 11) |
    (at(b, x + 1, y - 2) << 12) | (at(b, x, y - 2) << 13) | (at(b, x - 1, y - 2) << 14) | (at(b, x - 2, y - 2) << 15);
}
const GENERIC_AT = [3, -1, -3, -1, 2, -2, -2, -2];

function encodeGenericBitmap(coder, contexts, bitmap, typicalRows = false) {
  let typical = 0;
  for (let y = 0; y < bitmap.height; y++) {
    if (typicalRows) {
      let same = 1;
      for (let x = 0; x < bitmap.width && same; x++) if (at(bitmap, x, y) !== at(bitmap, x, y - 1)) same = 0;
      coder.encode(contexts, 0x9b25, same ^ typical);
      typical = same;
      if (same) continue;
    }
    for (let x = 0; x < bitmap.width; x++) coder.encode(contexts, genericContext(bitmap, x, y), at(bitmap, x, y));
  }
}

/* ------------------------------------------------------------- segments */

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff); return b; };
const i8 = (...values) => Buffer.from(values.map((v) => v & 0xff));

function segment(number, type, page, data, refersTo = []) {
  if (refersTo.length > 4 || number > 256) throw new Error("test encoder: segment header form not needed yet");
  return Buffer.concat([u32(number), Buffer.from([type, refersTo.length << 5]), Buffer.from(refersTo),
    Buffer.from([page]), u32(data.length), data]);
}

const SEGMENT = { symbols: 0, text: 6, generic: 38, page: 48 };

const pageInformation = (width, height) =>
  Buffer.concat([u32(width), u32(height), u32(0), u32(0), Buffer.from([0]), u16(0)]);
const regionInformation = (width, height, x = 0, y = 0) =>
  Buffer.concat([u32(width), u32(height), u32(x), u32(y), Buffer.from([0])]);

/** The whole page as one arithmetic-coded bitmap. */
export function jbig2Generic(bitmap, { typicalRows = false } = {}) {
  const coder = new ArithmeticEncoder();
  encodeGenericBitmap(coder, new Uint8Array(1 << 16), bitmap, typicalRows);
  const data = Buffer.concat([regionInformation(bitmap.width, bitmap.height), Buffer.from([typicalRows ? 0x08 : 0]),
    i8(...GENERIC_AT), coder.finish()]);
  return Buffer.concat([segment(0, SEGMENT.page, 1, pageInformation(bitmap.width, bitmap.height)),
    segment(1, SEGMENT.generic, 1, data)]);
}

/** The whole page as one fax-coded (MMR) bitmap inside JBIG2. `g4` is Group 4 data. */
export function jbig2Mmr({ width, height }, g4) {
  const data = Buffer.concat([regionInformation(width, height), Buffer.from([0x01]), g4]);
  return Buffer.concat([segment(0, SEGMENT.page, 1, pageInformation(width, height)), segment(1, SEGMENT.generic, 1, data)]);
}

/** Each distinct shape once. Shapes come back in the order they were numbered. */
function symbolDictionary(symbols) {
  const coder = new ArithmeticEncoder();
  const bitmaps = new Uint8Array(1 << 16);
  const heights = new Uint8Array(512), widths = new Uint8Array(512), exported = new Uint8Array(512);
  const order = symbols.map((bitmap, index) => ({ bitmap, index }))
    .sort((a, b) => a.bitmap.height - b.bitmap.height || a.bitmap.width - b.bitmap.width || a.index - b.index);
  let height = 0;
  for (let i = 0; i < order.length;) {
    encodeInteger(coder, heights, order[i].bitmap.height - height);
    height = order[i].bitmap.height;
    let width = 0;
    for (; i < order.length && order[i].bitmap.height === height; i++) {
      encodeInteger(coder, widths, order[i].bitmap.width - width);
      width = order[i].bitmap.width;
      encodeGenericBitmap(coder, bitmaps, order[i].bitmap);
    }
    encodeInteger(coder, widths, null);
  }
  encodeInteger(coder, exported, 0);
  encodeInteger(coder, exported, order.length);
  const number = new Map(order.map((entry, position) => [entry.index, position]));
  return {
    number,
    data: Buffer.concat([u16(0), i8(...GENERIC_AT), u32(order.length), u32(order.length), coder.finish()]),
  };
}

/** Where each shape is painted: {symbol, x, y}, top left corner. */
function textRegion(symbols, number, placed, width, height) {
  const coder = new ArithmeticEncoder();
  const strips = new Uint8Array(512), first = new Uint8Array(512), step = new Uint8Array(512);
  const length = Math.max(0, Math.ceil(Math.log2(symbols.length)));
  const ids = new Uint8Array(1 << (length + 1));
  const rows = new Map();
  for (const p of placed) rows.set(p.y, [...(rows.get(p.y) || []), p]);
  encodeInteger(coder, strips, 0);
  let y = 0, start = 0;
  for (const top of [...rows.keys()].sort((a, b) => a - b)) {
    encodeInteger(coder, strips, top - y);
    y = top;
    let at = null;
    for (const p of rows.get(top).sort((a, b) => a.x - b.x)) {
      if (at === null) { encodeInteger(coder, first, p.x - start); start = p.x; }
      else encodeInteger(coder, step, p.x - at);
      encodeSymbolId(coder, ids, number.get(p.symbol), length);
      at = p.x + symbols[p.symbol].width - 1;
    }
    encodeInteger(coder, step, null);
  }
  const flags = 1 << 4; // arithmetic coding, one row per strip, top left corner, OR
  return Buffer.concat([regionInformation(width, height), u16(flags), u32(placed.length), coder.finish()]);
}

/**
 * Pages of repeated letter shapes.
 *
 * `shared: true` puts the dictionary in a global segment that every page
 * refers to, which is what multi-page statements do. Otherwise each page
 * stream carries its own dictionary. Returns {globals, pages}.
 */
export function jbig2Symbols(symbols, pages, { shared = true } = {}) {
  const dictionary = symbolDictionary(symbols);
  return {
    globals: shared ? segment(0, SEGMENT.symbols, 0, dictionary.data) : null,
    pages: pages.map(({ width, height, placed }) => {
      const text = textRegion(symbols, dictionary.number, placed, width, height);
      return Buffer.concat(shared
        ? [segment(1, SEGMENT.page, 1, pageInformation(width, height)), segment(2, SEGMENT.text, 1, text, [0])]
        : [segment(0, SEGMENT.page, 1, pageInformation(width, height)), segment(1, SEGMENT.symbols, 1, dictionary.data),
          segment(2, SEGMENT.text, 1, text, [1])]);
    }),
  };
}

/** A shared segment with one letter that claims a size the data cannot back. */
export function jbig2GiantLetter(width, height) {
  const coder = new ArithmeticEncoder();
  encodeInteger(coder, new Uint8Array(512), height);
  encodeInteger(coder, new Uint8Array(512), width);
  // Without the end mark, and with more data behind it: the decoder then believes the letter follows.
  const data = Buffer.concat([coder.finish().subarray(0, -2), Buffer.alloc(2000)]);
  return segment(0, SEGMENT.symbols, 0, Buffer.concat([u16(0), i8(...GENERIC_AT), u32(1), u32(1), data]));
}

/** A page stream whose page and region claim a size the data cannot back. */
export function jbig2Claiming(width, height) {
  const data = Buffer.concat([regionInformation(width, height), Buffer.from([0]), i8(...GENERIC_AT), Buffer.from([0, 0, 0xff, 0xac])]);
  return Buffer.concat([segment(0, SEGMENT.page, 1, pageInformation(width, height)), segment(1, SEGMENT.generic, 1, data)]);
}
