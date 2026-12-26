/**
 * Turn a file into text worth embedding.
 *
 * TIERED ON PURPOSE. Everything here needs ZERO dependencies, because this runs
 * on the client's own machine during a live install and every package is one
 * more thing that can fail on their Windows box while someone watches. Heavier
 * formats (PDF, .docx, .xlsx) register themselves through `register()` when the
 * optional extras are installed, so the core path never depends on them.
 *
 * An unsupported format is REPORTED, never silently skipped. A client whose
 * 12,000 PDFs were quietly ignored has a brain that confidently knows nothing
 * about them, which is the failure this whole product exists to avoid.
 */

import { stripMarkup, utf16Encoding } from "./quality.mjs";
// The one transcript reader in this product. It lives beside the client
// worker because the Zoom connector runs inside that worker and uses the same
// function; a second copy here would drift from it silently.
import { vttToPlainTranscript, srtToPlainTranscript, hasTimedCues } from "../worker/src/lib/vtt.js";

const registry = new Map();

/** Add support for an extension. Used by the optional format packs. */
export function register(ext, fn, label, { binary = false } = {}) {
  registry.set(ext.toLowerCase(), { fn, label: label || ext, binary });
}

/**
 * Is this format a binary container?
 *
 * PDF, the OOXML formats and legacy .xls are all binary by design, so the
 * caller's "does this look like binary junk" guard must NOT be applied to them.
 * Running it anyway rejects every PDF and Word document in a corpus with the
 * reason "the file is binary, not text", which is both true and useless.
 */
export function isBinaryFormat(name) {
  return !!registry.get(extensionOf(name))?.binary;
}

export function supported() {
  return [...registry.keys()].sort();
}

/**
 * Decode with the file's ACTUAL encoding, not an assumed one.
 *
 * Detecting UTF-16 as text and then decoding it as UTF-8 trades one silent
 * failure for a worse one: instead of being skipped with a wrong reason, the
 * file is indexed as unreadable mojibake that pollutes retrieval and looks like
 * a successful ingest.
 */
const dec = (buf) => {
  const enc = utf16Encoding(buf) || "utf-8";
  const text = new TextDecoder(enc, { fatal: false }).decode(buf);
  // Strip a byte order mark; it is invisible in a terminal and breaks a leading
  // keyword match.
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
};

/* ------------------------------------------------------------------ plain */

for (const ext of [".txt", ".md", ".markdown", ".text", ".log", ".rst", ".adoc"]) {
  register(ext, (buf) => dec(buf), "plain text");
}

for (const ext of [".html", ".htm", ".xhtml"]) {
  register(ext, (buf) => stripMarkup(dec(buf)), "html");
}

// Generic XML is data, not presentation markup. Stripping tags here used to
// erase the exact facts many business exports put in element names and
// attributes (for example customer="Acme" and amount="1200") while still
// reporting a complete ingest. Preserve it as written. Specialized XML
// producers such as SMS Backup & Restore are detected earlier by prepare().
register(".xml", (buf) => dec(buf), "xml");

// YAML is prose-shaped configuration. The product promises to read it "as
// written", so preserve its keys, indentation and scalar values rather than
// flattening it through a parser that could silently reinterpret types.
for (const ext of [".yaml", ".yml"]) {
  register(ext, (buf) => dec(buf), "yaml");
}

/* -------------------------------------------------------------- delimited */

/**
 * A spreadsheet exported as CSV is the format most often ruined by naive
 * ingestion. A raw grid of numbers embeds terribly: "15234.11" carries no
 * meaning without its column, so a question like "what was the checking balance
 * in March" matches nothing.
 *
 * So each row is rendered as "Header: value" pairs. It is more verbose, and it
 * is the difference between a retrievable row and a line of digits.
 */
function parseDelimited(text, delim, { strictQuotedField = false } = {}) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  let closedQuote = false;
  let malformed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else { quoted = false; closedQuote = true; }
      } else cell += c;
      continue;
    }
    if (c === delim) { row.push(cell); cell = ""; closedQuote = false; continue; }
    if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; closedQuote = false; continue; }
    if (c === "\r") continue;
    if (strictQuotedField && closedQuote) malformed = true;
    if (c === '"') {
      // A quote inside an already-started unquoted value is not valid CSV.
      // Continue parsing so the useful prefix can still be indexed, but carry
      // a structured incomplete signal rather than claiming the file was read
      // perfectly.
      if (cell.length) malformed = true;
      quoted = true;
      continue;
    }
    cell += c;
  }
  if (quoted) malformed = true;
  if (cell.length || row.length || closedQuote) { row.push(cell); rows.push(row); }
  return { rows, malformed };
}

export function readCsvRows(bytes) {
  const encoding = utf16Encoding(bytes) || 'utf-8';
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/\r(?!\n)|\0/u.test(text)) throw new Error('unsupported CSV line ending or encoding');
  const { rows, malformed } = parseDelimited(text, ',', { strictQuotedField: true });
  if (malformed || rows.length > MAX_ROWS) throw new Error('incomplete CSV rows');
  return rows;
}

// Ceiling on rows rendered. A 200,000-row export is a database, not a document,
// and rendering all of it would produce a chunk count nobody wants to pay to
// embed. The cap is stated in the output so the truncation is visible.
const MAX_ROWS = 5000;

// Accounting, ad and billing programs print title lines (company, report, dates)
// above the column names. Look at most this far down for the names.
const MAX_TITLE_ROWS = 12;
const cellText = (value) => String(value ?? "").trim();

function scalarKind(value) {
  // The email reader adds a note beside a rounded number. It is still a number.
  const raw = value.replace(/ \[exact underlying number[^\]]*\]$/, "");
  if (!raw || /^\$?\s*[-\u2013\u2014]+$/.test(raw)) return "empty"; // Accounting prints a zero as "-".
  if (/^[+-]?\(?(?:[$£€]\s*)?\(?\d[\d,]*(?:\.\d+)?\)?%?$/.test(raw)) return "number";
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T\s].*)?$/.test(raw) ||
      /^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}(?:[T\s].*)?$/.test(raw)) return "date";
  if (/^(?:true|false|yes|no)$/i.test(raw)) return "boolean";
  return "text";
}
// "Invoice #", "% Change" and "Jan - Nov, 2026" are names. "Order #1042" is data.
const fieldName = (name) => /^[#%$]$/.test(name) || (/[A-Za-z]/.test(name) && !/[#$]\d/.test(name) &&
  /^[A-Za-z#%$][A-Za-z0-9 _./()#%$?&'’-]{0,79}$/.test(name.replace(/, (?=(?:19|20)\d\d\b)/g, " ")));
// "2026", "11/2026", "31 - 60" and "91 and over": years, months and age groups.
const periodName = (name) => /^(?:19|20)\d\d(?:[-/]\d{1,2}){0,2}$/.test(name) || /^\d{1,2}[-/](?:\d{1,2}[-/])?\d{2,4}$/.test(name) ||
  /^(?:>\s?\d{1,3}|\d{1,3}\s?(?:-\s?\d{1,3}|\+|and over|days))$/i.test(name);
// Above a column of numbers, "North & South", "Jan '26" and "Store #1" are names too.
const looseName = (name) => name.length <= 80 && /[A-Za-z]/.test(name) && scalarKind(name) === "text";

function columnsUnder(rows, from, names) {
  const below = rows.slice(from, from + 25).map((row) => row.map(cellText));
  const kinds = names.map((_, column) => below.map((row) => scalarKind(row[column] ?? "")).filter((kind) => kind !== "empty"));
  const holds = (column) => kinds[column].length > 0 && kinds[column].filter((kind) => kind !== "text").length >= kinds[column].length * 0.8;
  return { below, kinds, holds };
}

/** "Jan 2026" above "Actual, Budget" becomes "Jan 2026 Actual, Jan 2026 Budget". */
function twoRowNames(rows, at) {
  const upper = rows[at].map(cellText), lower = (rows[at + 1] || []).map(cellText);
  const filled = (row) => row.flatMap((name, column) => name && column ? [column] : []);
  const under = filled(lower), { holds } = columnsUnder(rows, at + 2, lower);
  const first = filled(upper)[0];
  if (lower[0] || first === undefined || under.length <= filled(upper).length || !under.every((column) => looseName(lower[column])) ||
      under.filter(holds).length < 2 || !upper.every((name) => !name || looseName(name) || periodName(name))) return null;
  let group = "";
  return Array.from({ length: Math.max(upper.length, lower.length) }, (_, column) => {
    if (column && upper[column]) group = upper[column];
    return column ? [column >= first && (lower[column] || upper[column]) ? group : "", lower[column]].filter(Boolean).join(" ") : upper[0];
  });
}

/**
 * Find the column names: { at: their row, names, body: the first row below }, or null.
 *
 * Treat a row as names only when it looks like field names and later rows
 * provide affirmative type evidence. The old "contains any text" test turned an
 * ordinary headerless transaction such as `2026-01-01,Coffee,5.00` into column
 * names, silently deleted it, and then mislabeled the next transaction.
 * Ambiguity must preserve data.
 */
function columnNames(rows) {
  for (let at = 0; at < rows.length - 1 && at <= MAX_TITLE_ROWS; at++) {
    const names = Array.from(rows[at], cellText);
    const filled = names.filter(Boolean).length;
    if (!filled) continue;
    const { below, kinds, holds } = columnsUnder(rows, at + 1, names);
    const found = { at, names, body: at + 1 };
    // One lone cell above a table is a title, never the name of the first column.
    const title = filled === 1 && names[0] && below.some((row) => row.slice(1).some(Boolean));
    if (at === 0 && !title && names.every((name) => !name || fieldName(name)) &&
        names.some((name, column) => name && kinds[column].some((kind) => kind !== "text"))) return widerNames(rows, found) || found;
    const pair = title ? null : twoRowNames(rows, at);
    if (pair) return { at, names: pair, body: at + 2 };
    // Below title lines, or beside an empty corner box, ask for more: names must
    // stand above columns of numbers or dates, and years above plain numbers.
    const beside = names.flatMap((name, column) => name && column ? [column] : []);
    const holding = beside.filter(holds).length;
    const periods = names.flatMap((name, column) => periodName(name) ? [column] : []);
    // Beside a row label, only years in a row are names: "Rent, 2000, 2015" is money.
    const years = periods.map((column) => names[column]).filter((name) => /^\d{4}$/.test(name)).map(Number);
    const inARow = !names[0] || years.every((year, i) => !i || Math.abs(year - years[i - 1]) === 1);
    const plain = names.every((name, column) => !name || fieldName(name) || periods.includes(column) || (column && looseName(name) && holds(column)));
    const named = plain && inARow && (!periods.length || (new Set(periods.map((column) => names[column])).size > 1 &&
      periods.every((column) => kinds[column].every((kind) => kind === "number"))));
    const all = beside.length > 1 && holding === beside.length;
    // A narrow report may have just one numeric column, or a cost that is
    // empty throughout. A mixed list of values (vendor, amount, date) is a
    // form, not evidence that its first value is a heading.
    const narrow = at > 0 && names[0] && beside.length <= 2 && !periods.length &&
      holding > 0 && beside.every(column => !kinds[column].length ||
        (holds(column) && new Set(kinds[column]).size === 1));
    const enough = at || !names[0] ? (!names[0] || beside.length > 2 ? holding > 0 : all || narrow) : all && !periods.length;
    if (named && enough) return found;
    if (filled > 2) return null; // A full row that is not a row of names: the data starts here.
  }
  return null;
}

/** A bank file can start with a small summary that has its own, fewer names. The list below it has the real ones. */
function widerNames(rows, { names }) {
  const width = names.filter(Boolean).length;
  if (width > 3) return null;
  for (let at = 2; at < rows.length - 1 && at <= MAX_TITLE_ROWS; at++) {
    const next = rows[at].map(cellText);
    if (next.filter(Boolean).length <= Math.max(width, 2) || !next.every((name) => name && fieldName(name) && scalarKind(name) === "text")) continue;
    const { holds } = columnsUnder(rows, at + 1, next);
    if (next.filter((_, column) => holds(column)).length > 1) return { at, names: next, body: at + 1 };
  }
  return null;
}

/**
 * One row as text. A name says what a number is. Without a name only its place
 * does, so empty boxes before it stay visible: "Repairs | (2 empty) | 300".
 */
function rowText(row, names) {
  const cells = Array.from(row, cellText);
  if (!cells.some(Boolean)) return "";
  // Spreadsheets can omit trailing cells entirely. Do not shift a price
  // into the place of an absent cost, or turn a missing value into a zero.
  if (names) {
    const fields = [];
    for (let i = 0; i < Math.max(names.length, cells.length); i++) {
      const value = cells[i] || "blank";
      fields.push(names[i] ? `${names[i]}: ${value}` : value);
    }
    return fields.join(" | ");
  }
  if (cells.filter(Boolean).length < 2) return cells.join("");
  const out = [];
  let empty = 0;
  for (const text of cells) {
    if (!text) { empty++; continue; }
    if (empty) out.push(`(${empty} empty)`);
    empty = 0;
    out.push(text);
  }
  return out.join(" | ");
}

/**
 * Render one bounded table and retain the omission count separately.
 *
 * `renderTable()` stays string-compatible for existing callers. Extractors use
 * this richer result so a visible prose marker is never the only evidence that
 * rows were left out.
 */
export function renderTableResult(rows, { label = "", onTable } = {}) {
  if (!rows.length) return { text: "", omittedRows: 0, note: null };
  const { at, names, body: from } = columnNames(rows) || { at: 0, names: null, body: 0 };
  const body = rows.slice(from);
  const shown = body.slice(0, MAX_ROWS);
  onTable?.(names, from, shown);
  const out = [label, ...rows.slice(0, at).map((row) => rowText(row)), ...shown.map((row) => rowText(row, names))].filter(Boolean);
  const omittedRows = body.length - shown.length;
  const note = omittedRows
    ? `${omittedRows} further rows were not indexed; this file exceeds the ${MAX_ROWS} row limit`
    : null;
  if (note) out.push(`[${note}]`);
  return { text: out.join("\n"), omittedRows, note };
}

export function renderTable(rows, options = {}) {
  return renderTableResult(rows, options).text;
}

/** Printed company is one literal cell in the first populated source row. */
export function leadingReportCompany(rows) {
  const row = rows.findIndex((cells) => cells.some((cell) => String(cell ?? "").trim()));
  if (row === -1) return null;
  const cells = rows[row];
  const filled = cells.flatMap((value, column) => String(value ?? "").trim() ? [{ value, column }] : []);
  if (filled.length !== 1) return null;
  const [{ value, column }] = filled;
  if (typeof value !== "string" || /[\p{Cc}\u2028\u2029]/u.test(value)) return null;
  return { name: value.trim(), row, column };
}

function extractDelimited(buf, delim, name, readReportCompany = false, onTable) {
  const parsed = parseDelimited(dec(buf), delim, { strictQuotedField: readReportCompany });
  const rendered = renderTableResult(parsed.rows, {
    label: name ? `Table: ${name}` : "", onTable,
  });
  const notes = [];
  if (rendered.note) notes.push(rendered.note);
  if (parsed.malformed) notes.push("the delimited file contains an unterminated or misplaced quoted field; readable rows were indexed but the result may be incomplete");
  const note = notes.length ? notes.join("; ") : null;
  return {
    text: rendered.text,
    ...(note ? { note, incomplete: true } : {}),
    ...(readReportCompany && !parsed.malformed
      ? { reportCompany: leadingReportCompany(parsed.rows)?.name } : {}),
  };
}

register(".csv", (buf, { name, readReportCompany, onTable } = {}) =>
  extractDelimited(buf, ",", name, readReportCompany, onTable), "csv");
register(".tsv", (buf, { name, onTable } = {}) => extractDelimited(buf, "\t", name, false, onTable), "tsv");

/* ------------------------------------------------------------------- json */

/**
 * JSON is flattened to "path: value" lines rather than pretty-printed, because
 * braces and brackets embed as noise while the leaf paths carry the meaning.
 */
const MAX_JSON_VALUES = 20_000;

register(".json", (buf) => {
  const raw = dec(buf);
  let parsed;
  try { parsed = JSON.parse(raw); } catch {
    return {
      text: null,
      error: "the JSON is incomplete or malformed; refusing to index a partially copied structure",
    };
  }
  const lines = [];
  const pending = [{ value: parsed, path: "" }];
  while (pending.length && lines.length < MAX_JSON_VALUES) {
    const current = pending.pop();
    const value = current.value;
    if (value === null || typeof value !== "object") {
      lines.push(`${current.path}: ${String(value)}`);
      continue;
    }
    const entries = Array.isArray(value)
      ? value.map((child, index) => [index, child])
      : Object.entries(value);
    for (let index = entries.length - 1; index >= 0; index--) {
      const [key, child] = entries[index];
      pending.push({
        value: child,
        path: Array.isArray(value)
          ? `${current.path}[${key}]`
          : current.path ? `${current.path}.${key}` : String(key),
      });
    }
  }
  if (!pending.length) return lines.join("\n");
  const note = `additional JSON values were not indexed; this file exceeds the ${MAX_JSON_VALUES} value limit`;
  lines.push(`[${note}]`);
  return { text: lines.join("\n"), note, incomplete: true };
}, "json");

/* ------------------------------------------------------------ transcripts */

/**
 * Meeting transcripts and subtitles.
 *
 * The onboarding documentation has been telling clients that the way to bring
 * an old call in is to save its `.vtt` transcript into a folder that is
 * already ingested. Until this registration existed that was false: the file
 * was skipped for having no extractor, and the client's Zoom backfill silently
 * never happened. Registering it here, in the dependency-free core, is what
 * makes the sentence true — and makes it true for the Drive door too, which
 * decides what to fetch from this same registry.
 *
 * The conversion is `worker/src/lib/vtt.js`, the SAME function the Zoom
 * connector uses on the transcripts Zoom delivers, so a call saved by hand and
 * a call delivered by webhook read identically.
 */
for (const [ext, toText, label] of [
  [".vtt", vttToPlainTranscript, "transcript"],
  [".srt", srtToPlainTranscript, "subtitles"],
]) {
  register(ext, (buf) => {
    const raw = dec(buf);
    if (!hasTimedCues(raw)) {
      return {
        text: null,
        error: `this ${ext} file contains no timed captions, so it is not a transcript this can read`,
      };
    }
    const text = toText(raw);
    if (!text.trim()) {
      return { text: null, error: `the ${ext} file has caption timings but no caption text` };
    }
    return { text };
  }, label);
}

/* -------------------------------------------------------------- calendars */

/**
 * A calendar export, rendered by the calendar connector's own renderer.
 *
 * Imported lazily so a folder with no .ics in it never loads the connector.
 */
register(".ics", async (buf, { name } = {}) => {
  const raw = dec(buf);
  const { parseIcs, MAX_EVENTS } = await import("./ics.mjs");
  const { isCalendar, events, malformed, calendarName, calendarClosed } = parseIcs(raw);
  if (!isCalendar) return { text: null, error: "this .ics file is not an iCalendar document (no BEGIN:VCALENDAR)" };
  if (!events.length) {
    return {
      text: null,
      // Three distinct refusals, because "0 unreadable entries" reads as a
      // contradiction and tells the owner nothing about what to fix. An
      // unterminated file is truncated; a file with malformed entries names
      // how many; a well-formed calendar carrying no events says so.
      error: malformed
        ? `no readable events: ${malformed} calendar entr${malformed === 1 ? "y is" : "ies are"} missing a start time or truncated`
        : !calendarClosed
          ? "no readable events: the calendar export is truncated (it never closes with END:VCALENDAR)"
          : "this calendar has no events in it (it may hold only tasks, free/busy blocks or timezone definitions)",
    };
  }
  const { renderEvent } = await import("../connectors/google-calendar.mjs");
  const label = calendarName || name || "calendar";
  const shown = events.slice(0, MAX_EVENTS);
  const rendered = shown.map(({ event }) => renderEvent(event, { calendar: { id: label, key: label, label } }));
  const notes = [];
  if (events.length > shown.length) notes.push(`${events.length - shown.length} further event(s) were not indexed; this export exceeds the ${MAX_EVENTS} event limit`);
  if (malformed) notes.push(`${malformed} calendar entr${malformed === 1 ? "y" : "ies"} could not be read and ${malformed === 1 ? "was" : "were"} left out`);
  if (!calendarClosed) notes.push("the calendar export ended before END:VCALENDAR and may be truncated");
  return {
    text: `Calendar export: ${label}\n\n${rendered.join("\n\n")}`,
    note: notes.length ? notes.join("; ") : undefined,
    ...(notes.length ? { incomplete: true } : {}),
  };
}, "calendar");

/* ------------------------------------------------------------------- rtf */

register(".rtf", async (buf) => {
  const { rtfToText } = await import("./rtf.mjs");
  const text = rtfToText(dec(buf));
  if (text === null) return { text: null, error: "this .rtf file does not begin with an RTF header, so it is not rich text" };
  if (!text.trim()) return { text: null, error: "the .rtf file held no text outside its font, style and image tables" };
  return { text };
}, "rich text");

/* ----------------------------------------------------------- bank exports */

/**
 * OFX and QFX: the export every bank on earth already offers its own customer.
 *
 * The TEXT registered here is deliberately coarse — a period, a balance, and a
 * line per transaction — because a bank export read as prose answers almost
 * nothing. The FIGURES land in the structured ledger through
 * `worker/src/lib/fin-import.js`, where they can be added up and traced back to
 * this file. Registering the extension is what stops the file being skipped for
 * having no extractor, which is the silent failure this registry exists to end.
 *
 * Imported lazily so a folder with no bank export in it never loads the reader.
 */
for (const ext of [".ofx", ".qfx"]) {
  register(ext, async (buf, { name } = {}) => {
    const { readBankExport, renderBankExportText } = await import("./bank-export.mjs");
    const envelope = readBankExport(buf, { name });
    if (!envelope.ok) return { text: null, error: envelope.refusal };
    const text = renderBankExportText(envelope);
    if (!text.trim()) return { text: null, error: `this ${ext} file holds no readable transactions` };
    const unreadable = envelope.accounts
      .reduce((total, account) => total + account.transactions.filter((t) => t.unparsedReason).length, 0);
    // The prose is all this path produces, and saying so is the difference
    // between an operator who knows the figures are not in the ledger and one
    // who assumes they are because the file loaded without complaint.
    const notes = [
      "The figures in this export are not in the ledger. Preview them with `brain import bank <settings file> --dry-run --file <this file>`.",
    ];
    if (unreadable) {
      notes.unshift(`${unreadable} line(s) in this export could not be read and are recorded as unread rather than dropped`);
    }
    return {
      text,
      note: notes.join("; "),
      // The searchable prose did land, but ordinary folder ingestion does not
      // populate balances or transactions in the structured financial ledger.
      // Treat that missing product surface as follow-up, even when every OFX
      // row parsed, so setup cannot imply that dropping a bank export into a
      // folder completed the financial import.
      incomplete: true,
    };
  }, "bank export");
}


/* -------------------------------------------------------------------- eml */

/**
 * Enough of RFC 822 to get the headers that matter and the plain-text body.
 * Correspondence is where intent lives, so the From/To/Date/Subject block is
 * kept as text: it is what someone actually searches for.
 */
register(".eml", (buf) => {
  const raw = dec(buf);
  const split = raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n");
  if (split < 0) return raw;
  const head = raw.slice(0, split);
  let body = raw.slice(split).trim();

  const keep = ["from", "to", "cc", "date", "subject"];
  const headers = [];
  for (const line of head.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z-]+):\s*(.*)$/);
    if (m && keep.includes(m[1].toLowerCase())) headers.push(`${m[1]}: ${m[2]}`);
  }
  // Multipart: take the first text/plain part rather than indexing the MIME
  // scaffolding and the base64 attachments with it.
  const boundary = head.match(/boundary="?([^";\r\n]+)"?/i);
  if (boundary) {
    const parts = body.split(new RegExp(`--${boundary[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    const plain = parts.find((p) => /content-type:\s*text\/plain/i.test(p));
    const html = parts.find((p) => /content-type:\s*text\/html/i.test(p));
    const chosen = plain || html;
    if (chosen) {
      const s = chosen.indexOf("\r\n\r\n") >= 0 ? chosen.indexOf("\r\n\r\n") : chosen.indexOf("\n\n");
      body = s >= 0 ? chosen.slice(s).trim() : chosen;
      if (!plain && html) body = stripMarkup(body);
    }
  }
  return [...headers, "", body].join("\n");
}, "email");

/* ------------------------------------------------------------------ entry */

export function extensionOf(name) {
  const i = String(name).lastIndexOf(".");
  return i < 0 ? "" : String(name).slice(i).toLowerCase();
}

export function canExtract(name) {
  return registry.has(extensionOf(name));
}

/**
 * ASYNC because PDF extraction is. Everything else stays synchronous internally;
 * awaiting a plain string costs nothing and keeps one call site for all formats.
 *
 * An extractor may also return { text, note, incomplete } to report something
 * true but degraded. `incomplete: true` is reserved for known source omission;
 * a note by itself may be informational and must not be interpreted as loss.
 *
 * It may also return `provenance`, which says how the text was OBTAINED rather
 * than what it says. This has to be forwarded explicitly: it used to die here,
 * inside the one function every ingest path funnels through, so a document read
 * by OCR reached the corpus looking exactly like one read from a text layer.
 *
 * @returns {Promise<{ text: string|null, how: string|null, unsupported?: true, error?: string, note?: string, incomplete?: true, provenance?: object, observation?: object, code?: string, retryable?: true, ocr_page_request_ids?: string[] }>}
 */
export async function extract(buf, name, opts = {}) {
  const ext = extensionOf(name);
  const entry = registry.get(ext);
  if (!entry) return { text: null, how: null, unsupported: true, error: `no extractor for "${ext || "(no extension)"}"` };
  try {
    const out = await entry.fn(buf, { name, ...opts });
    if (out && typeof out === "object" && !Array.isArray(out)) {
      return {
        text: out.text ?? null,
        how: entry.label,
        note: out.note,
        error: out.error,
        ...(typeof out.code === "string" && out.code ? { code: out.code } : {}),
        ...(out.retryable === true ? { retryable: true } : {}),
        provenance: out.provenance,
        ...(out.photo_original ? { photo_original: out.photo_original } : {}),
        ...(opts.includeAttachments && out.email ? { email: out.email } : {}),
        ...(opts.attachmentLocations && Array.isArray(out.locations) ? { locations: out.locations } : {}),
        ...(Array.isArray(out.ocr_page_request_ids)
          ? { ocr_page_request_ids: [...out.ocr_page_request_ids] }
          : {}),
        // PDF extraction emits a closed, content-free original observation.
        // Keep it beside the human result so prepare() can retain authoritative
        // scan-only page counts without parsing error prose. Do not add an
        // undefined key to every other extractor's established result shape.
        ...(out.observation && typeof out.observation === "object"
          ? { observation: out.observation }
          : {}),
        ...(out.incomplete === true ? { incomplete: true } : {}),
        ...(typeof out.reportCompany === "string" ? { reportCompany: out.reportCompany } : {}),
        ...(Array.isArray(out.attachment_extraction) ? { attachment_extraction: out.attachment_extraction } : {}),
        ...(out.unread?.reason === "attachment" && Number.isSafeInteger(out.unread.attachments) && out.unread.attachments > 0
          ? { unread: { reason: "attachment", attachments: out.unread.attachments } } : {}),
      };
    }
    return { text: out, how: entry.label };
  } catch (e) {
    // A missing or broken format helper is systemic, not evidence that this one
    // document is bad. Let the source run fail so its cursor stays retryable;
    // otherwise every file of that format could be silently omitted at once.
    if (e?.fatal === true) throw e;
    return { text: null, how: entry.label, error: String(e.message || e).slice(0, 200) };
  }
}
