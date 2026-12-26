/**
 * A small append-only journal beside one large saved progress file.
 *
 * WHY. One owner's Drive progress file reached 100.6 MB and was rewritten whole
 * about 23 times a minute. Every file waited for three of those rewrites, one
 * after another, although a save changes a few rows and one feed position.
 *
 * RULES
 * 1. The base file alone is always a valid, older checkpoint. The journal only
 *    adds work that was finished later. Losing it costs repeated checks, never
 *    a wrong position.
 * 2. A journal belongs to the exact bytes of one base file (SHA-256 in its
 *    first line). Any other writer that replaces the base makes it stale, and a
 *    stale journal is ignored. An older version of this tool is such a writer.
 * 3. One save is one line. A line holds everything that changed since the line
 *    before, so accepted rows and the feed position cannot be torn apart.
 * 4. Every line carries its own checksum. Replay stops at the first line that
 *    is not whole. Every prefix is a state the run really had.
 *
 * It carries the same private file ids and names as the base file, so it has
 * the same owner-only mode and the same ignore rule.
 */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";

export const STATE_JOURNAL_VERSION = 1;
export const STATE_JOURNAL_MAX_BYTES = 32 * 1024 * 1024;
// A section this large is not rewritten by the running loader. It is compared
// by identity; replacing it asks for a full save instead of a silent miss.
const COLD_SECTION_BYTES = 256 * 1024;
// One row per file. Only touched rows are written, never the whole map.
const ROW_MAPS = Object.freeze(["done", "skipped", "drive_failures", "drive_pending_removals",
  "sheet_rechecks", "picture_rechecks", "drive_restore_pending", "drive_accepted_parts", "drive_scanned_versions", "drive_photo_queue",
  "ingest_pending_families"]);
const UNREAD_ROWS = "unread_inputs.items";
const PAGE = "drive_change_page";
// These cursors move inside one object, so size never makes them cold.
const CURSORS = new Set([PAGE, "drive_repair", "drive_first_load", "drive_progress_recheck", "drive_incremental_last_run"]);

export const stateJournalPath = (path) => `${path}.journal`;
export const stateDigest = (value) => createHash("sha256").update(value).digest("hex");
const lineSum = (text) => stateDigest(text).slice(0, 16);
const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const put = (map, id, value) => {
  if (id === "__proto__") Object.defineProperty(map, id, { value, enumerable: true, configurable: true, writable: true });
  else map[id] = value;
};

export function removeStateJournal(path) {
  // A leftover is ignored by its base digest, so a scanner that holds the file
  // for a moment must not fail the save that already succeeded.
  try { rmSync(stateJournalPath(path), { force: true }); } catch { /* stale by digest */ }
}

function rowsOf(state, name, create = false) {
  if (name !== UNREAD_ROWS) {
    if (create && !isRecord(state[name])) state[name] = {};
    return state[name];
  }
  if (create && !isRecord(state.unread_inputs?.items)) state.unread_inputs = { version: 1, items: {} };
  return state.unread_inputs?.items;
}

/** Apply every whole line that belongs to these exact base bytes. */
export function replayStateJournal(path, baseBytes, state) {
  const file = stateJournalPath(path);
  let text;
  try {
    const artifact = lstatSync(file);
    if (!artifact.isFile() || artifact.isSymbolicLink()) return { lines: 0 };
    text = readFileSync(file, "utf8");
  } catch { return { lines: 0 }; }
  const lines = text.split("\n");
  // Text after the last line break is an append that never finished.
  lines.pop();
  const parse = (line) => {
    const body = line.slice(17);
    if (line[16] !== " " || lineSum(body) !== line.slice(0, 16)) return null;
    try { return JSON.parse(body); } catch { return null; }
  };
  const header = lines.length ? parse(lines[0]) : null;
  if (header?.v !== STATE_JOURNAL_VERSION || header.base !== stateDigest(baseBytes)) return { lines: 0, stale: true };
  let applied = 0;
  for (const raw of lines.slice(1)) {
    const line = parse(raw);
    if (!isRecord(line)) break;
    for (const key of line.x || []) delete state[key];
    for (const [key, value] of Object.entries(line.s || {})) state[key] = value;
    if (line.p) state[PAGE] = { ...line.p, changes: state[PAGE].changes };
    for (const [name, rows] of Object.entries(line.r || {})) {
      const map = rowsOf(state, name, true);
      for (const [id, ...value] of rows) {
        if (value.length) put(map, id, value[0]);
        else delete map[id];
      }
    }
    applied++;
  }
  return { lines: applied };
}

/**
 * Save one state object through a journal.
 *
 * `persist(plainState)` writes the whole base file atomically and returns the
 * SHA-256 of the bytes it wrote. `base` is that digest for the file the state
 * was loaded from, or null when the first save must write a full base.
 * `assertOwned` runs before every append: a former lease owner must not add
 * work to a file that a successor is now responsible for.
 */
export function openStateJournal({ path, state, persist, base = null, assertOwned = null,
  maxBytes = STATE_JOURNAL_MAX_BYTES, write = writeSync }) {
  const file = stateJournalPath(path);
  const stats = { appends: 0, fullSaves: 0, bytes: 0 };
  const watched = new Map();
  let sections, cold, pageList, pageText, fd = null, size = 0, closed = false;

  const watch = (name) => {
    const rows = rowsOf(state, name);
    if (!isRecord(rows)) { watched.delete(name); return; }
    const known = watched.get(name);
    if (known && known.proxy === rows) { known.touched.clear(); return; }
    const touched = new Set();
    const proxy = new Proxy(rows, {
      set(target, id, value) { touched.add(id); put(target, id, value); return true; },
      defineProperty(target, id, descriptor) { touched.add(id); return Reflect.defineProperty(target, id, descriptor); },
      deleteProperty(target, id) { touched.add(id); return Reflect.deleteProperty(target, id); },
    });
    watched.set(name, { rows, proxy, touched });
    if (name === UNREAD_ROWS) state.unread_inputs.items = proxy;
    else state[name] = proxy;
  };
  /** Remember what the disk now holds, so the next line has only later work. */
  const settle = () => {
    for (const name of [...ROW_MAPS, UNREAD_ROWS]) watch(name);
    sections = new Map(); cold = new Map();
    pageList = state[PAGE]?.changes; pageText = pageMeta();
    for (const [key, value] of Object.entries(state)) {
      if (watched.has(key) || key === "unread_inputs" || key === PAGE) continue;
      const text = JSON.stringify(value);
      if (text === undefined) continue;
      if (text.length > COLD_SECTION_BYTES && !CURSORS.has(key)) cold.set(key, value);
      else sections.set(key, text);
    }
  };
  const pageMeta = () => {
    if (!isRecord(state[PAGE])) return null;
    const { changes: _changes, ...rest } = state[PAGE];
    return JSON.stringify(rest);
  };
  const plain = () => {
    const copy = { ...state };
    for (const [name, entry] of watched) {
      if (name === UNREAD_ROWS) {
        if (copy.unread_inputs?.items === entry.proxy) copy.unread_inputs = { ...copy.unread_inputs, items: entry.rows };
      } else if (copy[name] === entry.proxy) copy[name] = entry.rows;
    }
    return copy;
  };
  /** The next line as text, "" for no change, or null when only a full save is exact. */
  const nextLine = () => {
    for (const name of [...ROW_MAPS, UNREAD_ROWS]) {
      if (rowsOf(state, name) !== watched.get(name)?.proxy) return null;
    }
    const removed = [], replaced = [], out = [];
    for (const [key, value] of cold) if (state[key] !== value) return null;
    for (const key of sections.keys()) if (state[key] === undefined) removed.push(key);
    for (const [key, value] of Object.entries(state)) {
      if (watched.has(key) || cold.has(key) || key === "unread_inputs" || key === PAGE) continue;
      const text = JSON.stringify(value);
      if (text !== undefined && sections.get(key) !== text) replaced.push([key, text]);
    }
    const meta = pageMeta();
    let pagePart = "";
    if (meta === null) { if (pageText !== null) removed.push(PAGE); }
    else if (pageText === null || state[PAGE].changes !== pageList) replaced.push([PAGE, JSON.stringify(state[PAGE])]);
    else if (meta !== pageText) pagePart = meta;
    if (removed.length) out.push(`"x":${JSON.stringify(removed)}`);
    if (replaced.length) out.push(`"s":{${replaced.map(([key, text]) => `${JSON.stringify(key)}:${text}`).join(",")}}`);
    if (pagePart) out.push(`"p":${pagePart}`);
    const rows = [];
    for (const [name, { rows: map, touched }] of watched) {
      if (!touched.size) continue;
      rows.push(`${JSON.stringify(name)}:${JSON.stringify([...touched].filter(id => typeof id === "string")
        .map(id => Object.hasOwn(map, id) && map[id] !== undefined ? [id, map[id]] : [id]))}`);
    }
    if (rows.length) out.push(`"r":{${rows.join(",")}}`);
    if (!out.length) return "";
    const line = `{${out.join(",")}}`;
    return { line, commit() {
      for (const key of removed) sections.delete(key);
      for (const [key, text] of replaced) if (key !== PAGE) sections.set(key, text);
      pageList = state[PAGE]?.changes; pageText = meta;
      for (const { touched } of watched.values()) touched.clear();
    } };
  };
  const closeFile = () => { if (fd !== null) { try { closeSync(fd); } finally { fd = null; } } };
  const append = (body) => {
    const bytes = Buffer.from(`${lineSum(body)} ${body}\n`);
    let sent = 0;
    while (sent < bytes.length) sent += write(fd, bytes, sent, bytes.length - sent);
    size += bytes.length; stats.bytes += bytes.length;
  };
  const checkpoint = () => {
    if (closed) throw new Error("the progress journal is closed");
    closeFile();
    // Until the new base is confirmed, no append may name the old one.
    base = null; size = 0;
    const digest = persist(plain());
    stats.fullSaves++;
    settle();
    base = typeof digest === "string" ? digest : null;
  };
  const save = () => {
    if (closed) throw new Error("the progress journal is closed");
    if (base === null) return checkpoint();
    const next = nextLine();
    if (next === null) return checkpoint();
    if (next === "") return;
    assertOwned?.();
    try {
      if (fd === null) {
        fd = openSync(file, "w", 0o600);
        append(JSON.stringify({ v: STATE_JOURNAL_VERSION, base }));
      }
      append(next.line);
    } catch (error) {
      // A torn line hides every later one. Go back to full saves until a new
      // base exists; everything above the torn line stays replayable.
      base = null;
      if (fd === null && ["EPERM","EACCES","EBUSY"].includes(error.code)) return checkpoint();
      throw error;
    }
    next.commit();
    stats.appends++;
    if (size > maxBytes) checkpoint();
  };
  settle();
  return {
    save, checkpoint, stats,
    pending: () => size > 0,
    /** Stop watching and hand back the ordinary objects. Writes nothing. */
    close() {
      if (closed) return;
      closeFile();
      Object.assign(state, plain());
      watched.clear();
      closed = true;
    },
  };
}
