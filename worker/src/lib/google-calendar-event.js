import { withFirstPartySourceProvenance } from "./provenance-receipt.js";
import { microsoftLocalDateTime } from "./microsoft-time.js";

export const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const API_BASE = "https://www.googleapis.com/calendar/v3";

export const SOURCE_TYPE = "calendar_event";
export const SOURCE_SUBTYPE = "google_calendar";

// Sending any of these alongside syncToken is a 400.
export const SYNC_TOKEN_FORBIDDEN = Object.freeze([
  "iCalUID",
  "orderBy",
  "privateExtendedProperty",
  "q",
  "sharedExtendedProperty",
  "timeMin",
  "timeMax",
  "updatedMin",
]);

// workingLocation is one event per person per day saying "Home", and birthday
// recurs forever saying nothing. Both are pure index weight. The rest carry
// something a person might ask about, including outOfOffice, which is often
// the real answer to "why did nobody reply that week".
export const DEFAULT_EVENT_TYPES = Object.freeze(["default", "focusTime", "fromGmail", "outOfOffice"]);

export class CalendarApiError extends Error {
  constructor(message, { status = 0, reason = null } = {}) {
    super(message);
    this.name = "CalendarApiError";
    this.status = status;
    this.reason = reason;
  }
}

/* ------------------------------------------------------------------ config */

export function normalizeConfig(config = {}) {
  const calendars = (config.calendars && config.calendars.length ? config.calendars : ["primary"]).map((c) => {
    const entry = typeof c === "string" ? { id: c } : { ...c };
    const id = String(entry.id || "").trim();
    if (!id) throw new CalendarApiError("every calendar entry needs an id");
    // `key` is the IDENTITY used in source_ids; `id` is the ADDRESS sent to
    // Google. They are separate on purpose. "primary" and the owner's actual
    // calendar address are the same calendar, so a client who later swaps one
    // for the other in config would otherwise re-ingest every event under new
    // source_ids and duplicate the entire calendar. Pinning `key` at install
    // makes the address changeable without touching identity.
    const key = String(entry.key || id).trim().toLowerCase();
    return { id, key, label: entry.label || null };
  });

  const seen = new Set();
  for (const c of calendars) {
    if (seen.has(c.key)) throw new CalendarApiError(`duplicate calendar key "${c.key}"; keys must be unique`);
    seen.add(c.key);
  }

  let fullSyncSince = null;
  if (config.fullSyncSince !== null && config.fullSyncSince !== undefined && config.fullSyncSince !== "") {
    const raw = typeof config.fullSyncSince === "string" ? config.fullSyncSince : "";
    const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(raw)
      ? Date.parse(raw)
      : NaN;
    const canonical = Number.isFinite(utc) ? new Date(utc).toISOString() : null;
    const canonicalWithoutMillis = canonical?.replace(/\.000Z$/, "Z") || null;
    if (!canonical || (raw !== canonical && raw !== canonicalWithoutMillis)) {
      throw new CalendarApiError("fullSyncSince must be an explicit UTC timestamp such as 2025-01-01T00:00:00.000Z");
    }
    fullSyncSince = canonical;
  }

  return {
    calendars,
    // See the header block. Changing this is supported and forces a resync.
    singleEvents: config.singleEvents === true,
    eventTypes:
      config.eventTypes === null
        ? []
        : Array.isArray(config.eventTypes) && config.eventTypes.length
          ? [...config.eventTypes].sort()
          : [...DEFAULT_EVENT_TYPES],
    // timeMin on the FULL sync only. Google's own sync sample does exactly
    // this: restrict the initial sync to a window, then let the returned token
    // carry the restriction forward.
    fullSyncSince,
    // Not fingerprinted: page size changes which requests carry which events,
    // never which events exist. Forcing a full resync of every calendar over a
    // page-size tweak would be an expensive surprise for a harmless change.
    maxResults: Math.min(Math.max(parseInt(config.maxResults, 10) || 250, 1), 2500),
    ownerEmail: config.ownerEmail ? String(config.ownerEmail).toLowerCase() : null,
    maxAttendeesListed: Math.max(parseInt(config.maxAttendeesListed, 10) || 40, 1),
    maxDescriptionChars: Math.max(parseInt(config.maxDescriptionChars, 10) || 1500, 100),
    maxContentChars: Math.max(parseInt(config.maxContentChars, 10) || 6000, 500),
    skipEmpty: config.skipEmpty !== false,
    // Not `|| 5`. Zero is a meaningful value here ("do not retry") and the
    // falsy-zero idiom silently turns it back into five, which is how a test
    // asking for one attempt got six. Every other numeric above has no useful
    // zero, so the idiom is safe there.
    maxRetries: Number.isInteger(parseInt(config.maxRetries, 10)) ? Math.max(parseInt(config.maxRetries, 10), 0) : 5,
  };
}

/**
 * Fingerprint of every parameter that changes WHICH events a sync token
 * covers.
 *
 * Google's rule is that the parameter set must not change across an
 * incremental series, and that violating it is undefined behaviour rather than
 * an error. Undefined behaviour that silently returns the wrong set of events
 * is exactly the failure this product cannot ship, so the fingerprint is
 * stored next to the token and a mismatch discards the token and resyncs.
 * A slow correct resync beats a fast wrong delta.
 *
 * The version also moves when the WORDS of an event change. Most meetings never
 * change again, so without one full read they would keep the old words for good.
 * That read sends only the events whose words changed (`sendCalendarWindows`).
 */
export function paramFingerprint(config, calendar) {
  const cfg = config.calendars ? config : normalizeConfig(config);
  return [
    `v2`,
    `cal=${calendar ? calendar.id : ""}`,
    `single=${cfg.singleEvents}`,
    `deleted=true`,
    `types=${cfg.eventTypes.join(",")}`,
    `since=${cfg.fullSyncSince || ""}`,
  ].join("|");
}

/**
 * Build the events.list query string.
 *
 * The syncToken branch omits every forbidden parameter rather than trusting
 * the caller not to pass one, because a 400 here presents as "the connector is
 * broken" and costs an afternoon.
 */
export function buildListParams({ syncToken = null, pageToken = null, config = {} } = {}) {
  const cfg = config.calendars ? config : normalizeConfig(config);
  const p = new URLSearchParams();

  p.set("singleEvents", String(cfg.singleEvents));
  // Pinned true. syncToken forbids false and the parameter set must match
  // between the full and the incremental sync, so this is the only legal
  // consistent value. Deleted events arriving on a full sync are turned into
  // no-op deletions rather than documents.
  p.set("showDeleted", "true");
  p.set("maxResults", String(cfg.maxResults));
  for (const t of cfg.eventTypes) p.append("eventTypes", t);

  if (syncToken) {
    p.set("syncToken", syncToken);
  } else if (cfg.fullSyncSince) {
    p.set("timeMin", cfg.fullSyncSince);
  }
  if (pageToken) p.set("pageToken", pageToken);
  return p;
}

/* ------------------------------------------------------------- text tidying */

const ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

export function htmlToText(input) {
  if (!input) return "";
  let s = String(input);
  s = s.replace(/<\s*br\s*\/?\s*>/gi, "\n");
  s = s.replace(/<\s*\/\s*(p|div|li|tr|h[1-6])\s*>/gi, "\n");
  s = s.replace(/<\s*li\s*[^>]*>/gi, "- ");
  s = s.replace(/<[^>]+>/g, "");
  s = s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
  for (const [ent, ch] of Object.entries(ENTITIES)) s = s.split(ent).join(ch);
  return s;
}

/**
 * Everything from one of these markers to the end of the description is
 * machine-generated join instructions.
 *
 * This matters more than it looks. A Zoom invite tail is ~1500 characters of
 * dial-in numbers for forty countries, and it is IDENTICAL across every Zoom
 * meeting in the corpus. Embed it and every Zoom meeting becomes similar to
 * every other Zoom meeting, which is a corpus-wide retrieval failure produced
 * by a field nobody would ever search. Truncation is at the FIRST marker
 * because the human-written part is always above it.
 */
const BOILERPLATE_MARKERS = [
  /^-::~:~/,
  /^~-~-~-~/,
  /^_{10,}\s*$/,
  /^-{20,}\s*$/,
  /^={20,}\s*$/,
  /^join zoom meeting\b/i,
  /^join with google meet\b/i,
  /^join by google meet\b/i,
  /^microsoft teams (meeting|need help)/i,
  /^join (on your computer|the meeting now)\b/i,
  /^(please )?do not edit this section/i,
  /^dial by your location\b/i,
  /^one tap mobile\b/i,
  /^meeting id:\s*[\d\s]/i,
  /^join by phone\b/i,
  /^or dial:/i,
  /^learn more about meet at\b/i,
  /^this meeting is being recorded\b/i,
];

const DIAL_LINE = /^\+?\d[\d\s().+-]{7,}(\s|$)/;
const PASSCODE_LINE = /^(passcode|password|pin|meeting id|phone conference id)\s*:/i;

/**
 * Remove meeting-passcode query parameters from every URL inside free text.
 *
 * sanitizeConferenceUri covers the structured conference link, but people
 * also paste the full Zoom link, `?pwd=<secret>` included, into an event's
 * description or location. That is the same credential, and the worker's
 * credential gate refuses the whole envelope on it (`pwd=<long token>` is an
 * env_assignment hit). One refused event stops a calendar sync from ever
 * completing, so it reports "failed" every day while new events keep arriving.
 *
 * Only the passcode parameters (pwd, passcode, pw; any case) are removed.
 * Every other parameter, the path, the fragment, every URL without a passcode
 * parameter, and all surrounding text stay byte-identical. A path segment that
 * merely contains the letters "pwd" is not a query parameter and is untouched.
 */
const PASSCODE_PARAMS = new Set(["pwd", "passcode", "pw"]);
const URL_IN_TEXT =
  /(?:\b[a-z][a-z0-9+.-]{0,31}:\/\/|(?<![\w@./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/)[^\s<>"'`]*/gi;
const URL_TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/;

function paramName(part) {
  const eq = part.indexOf("=");
  const raw = eq === -1 ? part : part.slice(0, eq);
  try {
    return decodeURIComponent(raw.replace(/\+/g, " ")).trim().toLowerCase();
  } catch {
    return raw.trim().toLowerCase();
  }
}

function stripPasscodeFromUrl(url) {
  const q = url.indexOf("?");
  if (q === -1) return url;
  const trail = (URL_TRAILING_PUNCTUATION.exec(url.slice(q + 1)) || [""])[0];
  const body = trail ? url.slice(0, url.length - trail.length) : url;
  const hash = body.indexOf("#", q);
  const end = hash === -1 ? body.length : hash;
  const parts = body.slice(q + 1, end).split("&");
  const kept = parts.filter((part) => !PASSCODE_PARAMS.has(paramName(part)));
  if (kept.length === parts.length) return url;
  const query = kept.join("&");
  return `${body.slice(0, q)}${query ? `?${query}` : ""}${body.slice(end)}${trail}`;
}

export function stripUrlPasscodes(text) {
  if (!text) return text;
  const s = String(text);
  if (s.indexOf("?") === -1) return s;
  return s.replace(URL_IN_TEXT, stripPasscodeFromUrl);
}

/**
 * Remove meeting passcodes from free text: inside URLs (the stripUrlPasscodes
 * rule, applied in the same pass) AND as a bare `pwd=<value>`,
 * `passcode=<value>` or `pw=<value>` written outside any URL. The connector
 * runs this on an event's title, description and location.
 *
 * The bare form is the same credential typed or pasted without its link
 * ("Weekly sync pwd=<token>"), and the credential gate refuses it the same way.
 * A Zoom value ending in `.1` slips past the gate's lookahead, but it is still
 * the passcode, so it is removed too.
 *
 * The key must stand alone: not preceded by a letter, digit or underscore, and
 * followed directly by `=`. So "spw=abc", "pwdhint=x", the word "pwd", and "pw
 * is short for password" are untouched. The value runs to the next whitespace
 * or `&`; trailing sentence punctuation is kept. Only the key=value token goes;
 * the text around it is left byte-identical. Inside a URL only the query
 * parameters are touched, so a path such as `/pwd=policy/` is never cut.
 */
const BARE_PASSCODE = /(?<![A-Za-z0-9_])(?:pwd|passcode|pw)=[^\s&]+/;
const URL_OR_BARE_PASSCODE = new RegExp(`(${URL_IN_TEXT.source})|${BARE_PASSCODE.source}`, "gi");

function stripBarePasscode(token) {
  const value = token.slice(token.indexOf("=") + 1);
  const trail = (URL_TRAILING_PUNCTUATION.exec(value) || [""])[0];
  // "pwd=." is punctuation, not a value: leave it as written.
  if (trail.length === value.length) return token;
  return trail;
}

export function stripPasscodes(text) {
  if (!text) return text;
  const s = String(text);
  if (s.indexOf("?") === -1 && s.indexOf("=") === -1) return s;
  return s.replace(URL_OR_BARE_PASSCODE, (match, url) =>
    url !== undefined ? stripPasscodeFromUrl(match) : stripBarePasscode(match)
  );
}

export function stripBoilerplate(description, { maxChars = 1500 } = {}) {
  const text = stripPasscodes(htmlToText(description));
  if (!text.trim()) return "";

  const lines = text.split(/\r?\n/);
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (BOILERPLATE_MARKERS.some((re) => re.test(line))) {
      cut = i;
      break;
    }
  }

  const kept = lines
    .slice(0, cut)
    .filter((l) => {
      const t = l.trim();
      if (!t) return true;
      // Residual dial-in or credential lines above the marker.
      if (DIAL_LINE.test(t)) return false;
      if (PASSCODE_LINE.test(t)) return false;
      return true;
    })
    .join("\n");

  let out = kept
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (out.length > maxChars) out = `${out.slice(0, maxChars).trimEnd()}...`;
  return out;
}

/* ------------------------------------------------------------------- dates */

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Read a Calendar start/end object WITHOUT converting timezones.
 *
 * `2026-06-12T18:00:00-07:00` is already local time with its offset attached.
 * Normalising it to UTC turns a 6pm Phoenix meeting into the 13th, and every
 * downstream date filter and every "in June" question then answers off the
 * wrong day. The literal fields are the local truth, so they are read as text.
 */
export function readEventTime(slot) {
  if (!slot) return null;
  const raw = slot.dateTime || slot.date;
  if (!raw) return null;
  const m = RFC3339.exec(String(raw));
  if (!m) return { allDay: !slot.dateTime, date: String(raw).slice(0, 10), time: null, offset: null, tz: slot.timeZone || null, raw };
  return {
    allDay: !slot.dateTime,
    date: `${m[1]}-${m[2]}-${m[3]}`,
    time: m[4] ? `${m[4]}:${m[5]}` : null,
    offset: m[6] || null,
    tz: slot.timeZone || null,
    raw: String(raw),
  };
}

function shiftDate(ymd, days) {
  const [y, mo, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export function humanDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || "");
  if (!m) return ymd || "";
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const weekday = WEEKDAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()];
  return `${weekday}, ${d} ${MONTHS[mo - 1]} ${y}`;
}

export function humanTime(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm || "");
  if (!m) return hhmm || "";
  const H = Number(m[1]);
  const suffix = H < 12 ? "AM" : "PM";
  const h12 = H % 12 === 0 ? 12 : H % 12;
  return `${h12}:${m[2]} ${suffix}`;
}

/**
 * What stands behind a clock time, so that it can be read in only one way.
 *
 * `dateTime` and `timeZone` are two different facts. Google writes the clock in
 * the CALENDAR's zone and names the zone the EVENT was made in, so a call made
 * in New York reaches a Phoenix owner as "14:00:00-07:00" and
 * "America/New_York". Side by side they said 2 PM in New York, two hours off.
 * The name stands alone only when that zone really shows this clock; otherwise
 * the offset says whose clock it is and the other clock is spelled out.
 *
 * A series keeps the clock AND the weekdays of the zone it was made in, so the
 * owner's hour moves whenever only one of the two places changes its clocks.
 */
function clockLabel(at, word, isSeries) {
  if (!at.offset) return at.tz ? ` (${at.tz})` : "";
  const utc = at.offset === "Z" ? "UTC" : `UTC${at.offset}`;
  let there = null;
  // A zone name this runtime does not know throws; the offset is still true.
  try { there = at.tz && microsoftLocalDateTime(at.raw, at.tz); } catch { there = null; }
  if (!there) return ` (${utc})`;
  const [day, clock] = there.slice(0, 16).split("T");
  if (day === at.date && clock === at.time) return ` (${at.tz})`;
  const their = `${humanTime(clock)}${day === at.date ? "" : ` on ${day}`}`;
  return isSeries
    ? ` (${utc} on this first date; the series follows ${at.tz}, where this starts ${their}, so work out later dates and weekdays from there)`
    : ` (${utc}; ${word} ${their} in ${at.tz})`;
}

/**
 * The "When" line.
 *
 * Both the spelled month and the ISO date go in, because a person asks "in
 * June" and a filter wants 2026-06-12, and the two forms cost one line
 * together. Google's all-day `end.date` is EXCLUSIVE, so a one-day all-day
 * event ends on the following date and rendering it raw reports every all-day
 * event as a day longer than it was.
 */
export function describeWhen(event) {
  const start = readEventTime(event.start);
  const end = readEventTime(event.end);
  if (!start) return "When: not recorded";

  if (start.allDay) {
    const lastDay = end && end.date ? shiftDate(end.date, -1) : start.date;
    if (!end || lastDay <= start.date) {
      return `When: ${humanDate(start.date)} (${start.date}), all day`;
    }
    return `When: ${humanDate(start.date)} (${start.date}) through ${humanDate(lastDay)} (${lastDay}), all day`;
  }

  const zone = start.tz || (end && end.tz) || null;
  const label = clockLabel({ ...start, tz: zone }, "starts", Array.isArray(event.recurrence) && event.recurrence.length > 0);
  const startBit = `${humanDate(start.date)} (${start.date}), ${humanTime(start.time)}`;
  if (!end || !end.time) return `When: ${startBit}${label}`;
  const endBit = `${end.date === start.date ? "" : `${humanDate(end.date)} (${end.date}), `}${humanTime(end.time)}`;
  // A flight starts in one zone and ends in another: each end gets its own label.
  if (end.tz && end.tz !== zone) return `When: ${startBit}${label} to ${endBit}${clockLabel(end, "ends")}`;
  return `When: ${startBit} to ${endBit}${label}`;
}

/* -------------------------------------------------------------- recurrence */

const BYDAY_NAMES = { SU: "Sunday", MO: "Monday", TU: "Tuesday", WE: "Wednesday", TH: "Thursday", FR: "Friday", SA: "Saturday" };
const FREQ_UNIT = { DAILY: "day", WEEKLY: "week", MONTHLY: "month", YEARLY: "year" };
const FREQ_ADVERB = { DAILY: "daily", WEEKLY: "weekly", MONTHLY: "monthly", YEARLY: "yearly" };

const ORDINALS = ["", "first", "second", "third", "fourth", "fifth"];
const nth = (n) => (n === -1 ? "last" : n < 0 ? `${nth(-n)} to last` : ORDINALS[n] || `number ${n}`);
const inWords = (items, last = "and") => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} ${last} ${items[items.length - 1]}`);
const TOLD_PARTS = new Set(["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "UNTIL", "COUNT", "WKST"]);
// Enough for the dates an owner still asks about; older ones are counted.
const MAX_LISTED_DATES = 12;

/**
 * Which days a rule lands on.
 *
 * "2TU" is the second Tuesday and BYSETPOS=-1 over Monday to Friday is the last
 * working day (RFC 5545, 3.3.10). Without that word a board meeting on the
 * second Tuesday reads as every Tuesday.
 */
function describeDays(parts, freq) {
  const values = (name) => (parts[name] || "").split(",").filter(Boolean);
  const days = values("BYDAY").map((token) => {
    const m = /^([+-]?\d+)?([A-Z]{2})$/i.exec(token);
    return { n: Number(m?.[1]) || 0, name: BYDAY_NAMES[m?.[2].toUpperCase()] || token };
  });
  const names = days.map((day) => day.name);
  const months = values("BYMONTH").map((n) => MONTHS[n - 1] || n);
  const monthDays = values("BYMONTHDAY").map(Number);
  const positions = values("BYSETPOS").map(Number);
  const inPeriod = freq === "MONTHLY" ? " of the month"
    : freq === "YEARLY" ? (months.length ? ` of ${inWords(months)}` : monthDays.length ? " of the month" : " of the year")
      : "";

  let s = "";
  if (days.length && positions.length) {
    const set = [...names].sort().join();
    const kind = days.length === 1 ? names[0]
      : days.length === 7 ? "day"
        : set === "Friday,Monday,Thursday,Tuesday,Wednesday" ? "weekday (Monday to Friday)"
          : set === "Saturday,Sunday" ? "weekend day" : `day that is a ${inWords(names, "or")}`;
    s = ` on the ${inWords(positions.map(nth))} ${kind}${inPeriod}`;
  } else if (days.length && (inPeriod || days.some((day) => day.n))) {
    s = ` on ${inWords(days.map(({ n, name }) => (n ? `the ${nth(n)} ${name}` : `every ${name}`)))}${inPeriod}`;
  } else if (days.length) {
    s = ` on ${inWords(names)}`;
  }
  if (days.length && monthDays.length) s += ` that falls on day ${inWords(monthDays.map(String), "or")}`;
  else if (monthDays.length) s = ` on ${inWords(monthDays.map((n) => (n < 0 ? `the ${nth(n)} day` : `day ${n}`)))}${inPeriod}`;
  if (months.length && freq !== "YEARLY") s += `, only in ${inWords(months)}`;
  else if (months.length && !s) s = ` in ${inWords(months)}`;
  return s;
}

/**
 * Render a series in English.
 *
 * "RRULE:FREQ=WEEKLY;BYDAY=TU" embeds as noise: no query anyone types looks
 * like that. Since singleEvents is false, this sentence is the ONLY thing in
 * the document that says when the series actually ran, so it carries the whole
 * temporal signal for every recurring meeting in the corpus.
 *
 * `start` is what `readEventTime` made of the first date. Rules write their
 * last day and many of their exceptions in UTC, so "ends 29 December" arrives as
 * the 30th for every owner west of it. All days here are days in the zone the
 * series was made in, because its weekdays are too.
 */
export function describeRecurrence(recurrence, startDate, start = null) {
  if (!Array.isArray(recurrence) || !recurrence.length) return null;
  const lines = (name) => recurrence.map(String).filter((line) => new RegExp(`^${name}[:;]`, "i").test(line));
  const rules = lines("RRULE");
  if (!rules.length && !lines("RDATE").length) return null;

  const parts = {};
  for (const kv of (rules[0] || "").replace(/^RRULE:/i, "").split(";")) {
    const [k, v] = kv.split("=");
    if (k && v) parts[k.toUpperCase()] = v;
  }

  const inSeriesZone = (instant) => {
    try { if (start?.tz) return microsoftLocalDateTime(instant, start.tz); } catch { /* unknown name: the offset still holds */ }
    const [, sign, h, m] = /^([+-])(\d{2}):(\d{2})$/.exec(start?.offset || "") || [];
    if (!sign) return null;
    return new Date(Date.parse(instant) + Number(`${sign}1`) * (h * 60 + Number(m)) * 60_000).toISOString().slice(0, 19);
  };
  const dayOf = (value) => {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(String(value).trim());
    if (!m) return null;
    const day = `${m[1]}-${m[2]}-${m[3]}`;
    const local = m[7] && !start?.allDay ? inSeriesZone(`${day}T${m[4]}:${m[5]}:${m[6]}Z`) : null;
    return local ? { day: local.slice(0, 10), clock: local.slice(11, 16) } : { day, clock: m[4] && !m[7] ? `${m[4]}:${m[5]}` : null };
  };
  const dates = (name) => {
    const days = [...new Set(lines(name).flatMap((line) => line.slice(line.lastIndexOf(":") + 1).split(","))
      .map((value) => dayOf(value)?.day).filter(Boolean))].sort();
    const earlier = Math.max(days.length - MAX_LISTED_DATES, 0);
    return inWords([...(earlier ? [`${earlier} earlier dates`] : []), ...days.slice(earlier).map(humanDate)]);
  };

  const first = start?.offset && !start.allDay ? inSeriesZone(start.raw) : null;
  const freq = (parts.FREQ || "").toUpperCase();
  const interval = Math.max(parseInt(parts.INTERVAL, 10) || 1, 1);
  const unit = FREQ_UNIT[freq];
  let s = !rules.length ? "repeats on dates picked one by one"
    : !unit ? "repeats on a recurring schedule"
      : interval === 1 ? `repeats ${FREQ_ADVERB[freq]}` : `repeats every ${interval} ${unit}s`;
  if (unit) s += describeDays(parts, freq);

  const firstDay = first?.slice(0, 10) || startDate;
  if (firstDay) s += `, from ${humanDate(firstDay)}`;
  const until = parts.UNTIL ? dayOf(parts.UNTIL) : null;
  if (until) {
    // The rule can end earlier in the day than the meeting starts: then that day has none.
    const startClock = first?.slice(11, 16) || start?.time;
    s += ` until ${humanDate(until.clock && startClock && until.clock < startClock ? shiftDate(until.day, -1) : until.day)}`;
  } else if (parts.UNTIL) {
    s += ", with an end date that could not be read";
  } else if (parts.COUNT) {
    s += `, ${parts.COUNT} times`;
  } else if (rules.length) {
    s += ", with no end date";
  }

  const removed = dates("EXDATE");
  const added = dates("RDATE");
  if (removed) s += `, except on ${removed}`;
  if (added) s += `, and also on ${added}`;
  if (rules.length > 1 || lines("EXRULE").length || Object.keys(parts).some((part) => !TOLD_PARTS.has(part))) {
    s += ", with extra rules that are not told here";
  }
  if (first && first.slice(0, 10) !== start.date) s += ` (days as they fall in ${start.tz})`;
  return s;
}

/* ---------------------------------------------------------------- people */

function personLabel(p) {
  if (!p) return null;
  const email = p.email ? String(p.email) : null;
  const name = p.displayName ? String(p.displayName) : null;
  if (name && email) return `${name} <${email}>`;
  return name || email || null;
}

/**
 * Split attendees into the four groups that mean different things.
 *
 * Rooms are attendees in the API (`resource: true`) and people in nothing
 * else, so leaving them in the attendee list answers "who did I meet with"
 * with "Conference Room B". Declined attendees are separated because they did
 * not attend, and a brain that lists them as participants is stating something
 * false with a citation attached.
 */
export function partitionAttendees(attendees, { maxListed = 40 } = {}) {
  const people = [];
  const declined = [];
  const rooms = [];
  for (const a of Array.isArray(attendees) ? attendees : []) {
    const label = personLabel(a);
    if (!label) continue;
    if (a.resource === true) {
      // Name only. A room's address is an opaque generated string
      // (acme.com_room_b@resource.calendar.google.com) that nobody will ever
      // search for, and it sits in a line that does carry meaning.
      rooms.push(a.displayName ? String(a.displayName) : label);
    } else if (a.responseStatus === "declined") declined.push(label);
    else people.push(label);
  }
  const truncated = Math.max(people.length - maxListed, 0);
  return { people: people.slice(0, maxListed), truncated, declined, rooms };
}

const OWN_ANSWER = {
  declined: "The calendar owner declined this invitation.",
  tentative: "The calendar owner answered maybe.",
  needsAction: "The calendar owner has not answered this invitation.",
};

/**
 * Does this entry take up the owner's time?
 *
 * Google and Outlook both say so and a list of names does not: an entry can be
 * marked free, be only tentative, or be an invitation the owner turned down.
 * Declining is the difference between a meeting they were at and one they were
 * merely invited to. Google marks whose copy this is (`attendees[].self`), so
 * no setting is needed; `ownerEmail` still works for a client who set it.
 */
function describeStanding(event, ownerEmail) {
  const lines = [];
  if (event.transparency === "transparent") {
    // All-day entries start out as free, so for them the mark is no answer.
    lines.push(event.start?.dateTime ? "Marked free: it does not block this time."
      : "Marked free, as all-day entries usually are, so this does not say the owner has time.");
  }
  if (event.showAs === "oof") lines.push("Marked out of office.");
  if (event.showAs === "workingElsewhere") lines.push("Marked working elsewhere.");
  if (event.status === "tentative") lines.push("Tentative: this is not confirmed.");
  const self = (event.attendees || []).find((a) => a.self === true ||
    (ownerEmail && String(a.email || "").toLowerCase() === ownerEmail));
  const answer = event.ownerResponse || self?.responseStatus;
  // Nobody has to answer a meeting they called themselves.
  if (OWN_ANSWER[answer] && !(answer === "needsAction" && event.organizer?.self === true)) lines.push(OWN_ANSWER[answer]);
  return lines;
}

/**
 * Strip the query and fragment off a conference URL.
 *
 * A Zoom entry point is really `https://us02web.zoom.us/j/812...?pwd=<secret>`,
 * and that query string is the meeting password. Two independent reasons it
 * must not survive:
 *
 *   1. It is a credential. The connector already drops `Passcode:` lines out
 *      of descriptions; the same secret arriving inside a URL is the same
 *      secret. A brain sold on custody does not index the keys to the room.
 *
 *   2. The worker's own credential gate refuses it. `pwd=<long token>` trips
 *      the scanner's env_assignment rule and the ingest returns 422, so
 *      shipping the raw URI would silently drop EVERY Zoom meeting from every
 *      install while the connector reported success. Found by running a
 *      rendered document through worker/src/lib/secret-scan.js rather than by
 *      reading either file.
 *
 * The path survives, so the link still identifies the meeting for a human
 * reading a citation. Anyone actually joining clicks through from their own
 * calendar, which is where the password belongs.
 */
export function sanitizeConferenceUri(uri) {
  if (!uri) return null;
  const s = String(uri);
  const cut = Math.min(
    s.indexOf("?") === -1 ? s.length : s.indexOf("?"),
    s.indexOf("#") === -1 ? s.length : s.indexOf("#")
  );
  return s.slice(0, cut) || null;
}

export function conferenceInfo(event) {
  const entries = event?.conferenceData?.entryPoints;
  let uri = null;
  if (Array.isArray(entries)) {
    const video = entries.find((e) => e.entryPointType === "video" && e.uri);
    uri = video ? video.uri : null;
  }
  if (!uri && event?.hangoutLink) uri = event.hangoutLink;
  const solution = event?.conferenceData?.conferenceSolution?.name || null;
  return { uri: sanitizeConferenceUri(uri), solution };
}

/* --------------------------------------------------- single dates of a series */

const MAX_CHANGED_DATES = 24;

/**
 * The single dates of a living series that were called off or moved.
 *
 * Google sends each one as its own stub and asks clients to keep it "for the
 * lifetime of the parent recurring event"
 * (https://developers.google.com/workspace/calendar/api/v3/reference/events).
 * They are told in the words of the series, because a record of its own for
 * every date that is off would crowd the series out of a search for its name.
 */
export function changedDates(instances, since = "") {
  const latest = new Map();
  for (const item of [...instances].sort((a, b) => String(a.updated || "").localeCompare(String(b.updated || "")))) latest.set(item.id, item);
  const off = new Set();
  const moved = [];
  for (const item of latest.values()) {
    const was = readEventTime(item.originalStartTime);
    if (!was || was.date < since) continue;
    const now = readEventTime(item.start);
    if (item.status === "cancelled") off.add(was.date);
    else if (now && Date.parse(now.raw) !== Date.parse(was.raw)) moved.push({ was: was.date, now });
  }
  return { since, off: [...off].sort(), moved: moved.sort((a, b) => a.was.localeCompare(b.was)) };
}

/** Never the word "cancelled": the temporal guard reads it in a calendar record as "this whole event is off". */
function describeChangedDates({ since, off, moved }) {
  const from = since ? ` since ${humanDate(since)}` : "";
  const tell = (items) => {
    const earlier = Math.max(items.length - MAX_CHANGED_DATES, 0);
    return `${earlier ? `${earlier} earlier ones; ` : ""}${items.slice(earlier).join("; ")}.`;
  };
  const lines = [];
  if (off.length) lines.push(`Dates of this series that were called off${from}, so there is no meeting on: ${tell(off.map(humanDate))}`);
  if (moved.length) {
    lines.push(`Dates of this series that were moved${from}: ${tell(moved.map(({ was, now }) => {
      const zone = now.offset ? ` (UTC${now.offset === "Z" ? "" : now.offset})` : "";
      return `${humanDate(was)} is now ${humanDate(now.date)}${now.time ? `, ${humanTime(now.time)}${zone}` : ""}`;
    }))}`);
  }
  return lines;
}

/* ---------------------------------------------------------------- renderer */

/**
 * One event, rendered for an embedding model.
 *
 * The ordering is deliberate. What a person searches for goes first and in
 * plain language; what only a person reading the citation needs goes last in a
 * short provenance band where it contributes little to the vector.
 *
 * Included because it is searched: title, attendee names AND emails (the email
 * domain is often the strongest signal a meeting belongs to a given client),
 * organizer, the date in both spoken and ISO form, the cleaned description,
 * the location, and the recurrence in words.
 *
 * Demoted to the last line because it is an opaque token nobody searches for
 * but a reader may need: the conference URL, the htmlLink, the event id.
 *
 * Dropped entirely: etag, sequence, colorId, reminders, extendedProperties,
 * per-attendee accepted/needsAction flags, and iCalUID. None of it is ever the
 * answer to a question, and all of it dilutes the vector.
 */
export function renderEvent(event, { calendar, config, changed } = {}) {
  const cfg = config && config.calendars ? config : normalizeConfig(config || {});
  const cal = calendar || { id: "primary", key: "primary", label: null };

  const summary = (stripPasscodes(event.summary) || "").trim() || "(untitled event)";
  const lines = [`Meeting: ${summary}`, describeWhen(event)];

  const organizer = personLabel(event.organizer);
  if (organizer) lines.push(`Organizer: ${organizer}`);

  const { people, truncated, declined, rooms } = partitionAttendees(event.attendees, {
    maxListed: cfg.maxAttendeesListed,
  });
  if (people.length) {
    lines.push(`Attendees: ${people.join(", ")}${truncated ? `, and ${truncated} more` : ""}`);
  } else if (!declined.length) {
    lines.push("Attendees: none listed (a solo block or a personal entry)");
  }
  if (declined.length) lines.push(`Declined: ${declined.join(", ")}`);

  lines.push(...describeStanding(event, cfg.ownerEmail));

  const where = [stripPasscodes(event.location), rooms.length ? `room: ${rooms.join(", ")}` : null].filter(Boolean).join(" | ");
  if (where) lines.push(`Where: ${where}`);

  const conf = conferenceInfo(event);
  if (conf.solution) lines.push(`Video call: ${conf.solution}`);

  const startInfo = readEventTime(event.start);
  const recurrenceWords = describeRecurrence(event.recurrence, startInfo ? startInfo.date : null, startInfo);
  if (recurrenceWords) lines.push(`Recurring: this is a series that ${recurrenceWords}.`);
  if (event.recurringEventId) {
    const orig = readEventTime(event.originalStartTime);
    lines.push(
      `Part of a recurring series${orig ? `; this occurrence was originally scheduled for ${humanDate(orig.date)}` : ""}.`
    );
  }

  if (changed) lines.push(...describeChangedDates(changed));

  if (event.eventType && event.eventType !== "default") lines.push(`Event type: ${event.eventType}`);

  const notes = stripBoilerplate(event.description, { maxChars: cfg.maxDescriptionChars });
  if (notes) lines.push("", "Notes:", notes);

  const calLabel = cal.label || cal.id;
  const provenance = [
    `Calendar: ${calLabel}`,
    conf.uri ? `Video link: ${conf.uri}` : null,
    event.htmlLink ? `Event link: ${event.htmlLink}` : null,
    event.updated ? `Last modified: ${String(event.updated).slice(0, 10)}` : null,
  ]
    .filter(Boolean)
    .join(" | ");
  lines.push("", provenance);

  let out = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (out.length > cfg.maxContentChars) out = `${out.slice(0, cfg.maxContentChars).trimEnd()}...`;
  return out;
}

/* --------------------------------------------------------------- envelopes */

/**
 * source_id: `gcal:<calendar key>:<event id>`.
 *
 * Event ids are stable for the life of an event, so re-running any sync
 * produces the same id for the same event and the ingest upserts rather than
 * duplicating. calendarKey rather than calendarId is deliberate, see
 * normalizeConfig: the address a client puts in config can change without the
 * identity changing.
 *
 * iCalUID is NOT used even though it is the cross-calendar identifier, because
 * every instance of a recurring series shares one iCalUID and they would
 * collapse onto a single document. It travels in metadata for anyone who wants
 * to dedupe the same meeting across two ingested calendars.
 */
export function sourceIdFor(calendarKey, eventId) {
  return `gcal:${String(calendarKey).toLowerCase()}:${eventId}`;
}

/**
 * One event to an upsert, provider cancellation observation, or skip.
 *
 * The historical `delete`/`deletions` shape is shared with other connectors.
 * It records Google's explicit cancellation evidence, not removal authority.
 * The Google Calendar command keeps stored text and marks cancellation through
 * an exact metadata readback, including ID-only tombstones after a 410 resync.
 */
export function buildEnvelope(event, { calendar, config, changed } = {}) {
  const cfg = config && config.calendars ? config : normalizeConfig(config || {});
  const cal = calendar || { id: "primary", key: "primary", label: null };
  const eventId = event && event.id;
  if (!eventId) return { kind: "skip", reason: "event has no id", event_id: null };

  const source_id = sourceIdFor(cal.key, eventId);

  if (event.status === "cancelled") {
    return { kind: "delete", source_id, event_id: eventId, reason: "event is cancelled or deleted",
      removal_cause: "explicit_deletion" };
  }

  const start = readEventTime(event.start);
  if (!start) return { kind: "skip", source_id, event_id: eventId, reason: "event has no start time" };

  const hasSubstance =
    (event.summary && event.summary.trim()) ||
    (event.attendees && event.attendees.length) ||
    stripBoilerplate(event.description, { maxChars: cfg.maxDescriptionChars });
  if (cfg.skipEmpty && !hasSubstance) {
    return { kind: "skip", source_id, event_id: eventId, reason: "no title, attendees or description; nothing to retrieve" };
  }

  const content = renderEvent(event, { calendar: cal, config: cfg, changed });
  const { people, declined, rooms } = partitionAttendees(event.attendees, { maxListed: cfg.maxAttendeesListed });
  const emails = (event.attendees || [])
    .filter((a) => a.email && a.resource !== true)
    .map((a) => String(a.email).toLowerCase());
  const domains = [...new Set(emails.map((e) => e.split("@")[1]).filter(Boolean))];
  const end = readEventTime(event.end);
  const conf = conferenceInfo(event);

  // `document_date` is stored as an epoch and returned as UTC, so persisting
  // the exact offset timestamp can move an evening event to the next day in a
  // citation. The corpus date is the event's local calendar day. Exact time,
  // offset and zone remain in metadata.start/time_zone and in the rendered
  // text where a reader can verify them.
  const occurred_at = start.date;

  return {
    kind: "upsert",
    source_id,
    event_id: eventId,
    envelope: withFirstPartySourceProvenance({
      source_type: SOURCE_TYPE,
      source_id,
      source_subtype: SOURCE_SUBTYPE,
      occurred_at,
      date_source: start.allDay ? "calendar:all_day_start" : "calendar:event_start",
      date_reliable: true,
      uri: event.htmlLink || null,
      // Trim before the fallback, as renderEvent does, so a title that was only
      // a passcode and spaces reads "(untitled event)" here too, not an empty name.
      title: `${(stripPasscodes(event.summary) || "").trim() || "(untitled event)"} — ${start.date}`,
      content,
      metadata: {
        category: "calendar",
        // The worker copies metadata.attendees straight into the curated row,
        // so a declined invitee listed here without its marker would state,
        // with a citation attached, that someone attended a meeting they
        // turned down.
        attendees: [...people, ...declined.map((d) => `${d} (declined)`)].join("; ") || null,
        calendar_id: cal.id,
        calendar_key: cal.key,
        event_id: eventId,
        ical_uid: event.iCalUID || null,
        status: event.status || "confirmed",
        event_type: event.eventType || "default",
        organizer_email: event.organizer?.email ? String(event.organizer.email).toLowerCase() : null,
        attendee_emails: emails,
        attendee_domains: domains,
        declined_count: declined.length,
        // Google marks the calendar's own person as `self`, also in a guest list too long to save whole.
        owner_declined: (event.attendees || []).some((a) => a.self === true && a.responseStatus === "declined") || null,
        room_count: rooms.length,
        start: start.raw,
        start_date: start.date,
        end: end ? end.raw : null,
        all_day: start.allDay,
        time_zone: start.tz || (end && end.tz) || null,
        is_recurring_master: Array.isArray(event.recurrence) && event.recurrence.length > 0,
        recurrence: Array.isArray(event.recurrence) ? event.recurrence : null,
        recurring_event_id: event.recurringEventId || null,
        // Keep provider evidence separate from free-form meeting notes. An
        // instance ID need not encode the date the meeting used to occupy.
        ...(event.recurringEventId && event.originalStartTime
          ? { original_day: readEventTime(event.originalStartTime)?.date } : {}),
        ...(changed?.off?.length ? { series_off: changed.off } : {}),
        ...(changed?.moved?.length ? { series_moves: changed.moved.map(({ was, now }) => ({ was, start: now.raw })) } : {}),
        location: stripPasscodes(event.location) || null,
        conference_url: conf.uri,
        conference_solution: conf.solution,
        html_link: event.htmlLink || null,
        updated: event.updated || null,
      },
    }, { textSource: "native", textReliable: true }),
  };
}
