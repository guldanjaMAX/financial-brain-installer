/** Every saved calendar event between two of the owner's local days.
 *
 * Reads only what is already stored: single events by their date, repeating
 * events worked out from their saved rule (calendar-repeat.js), single dates
 * that were moved or called off, and Outlook's current status. No call to
 * Google or Microsoft and no model, so it also works for a calendar loaded by
 * an older version. Titles, places and names are calendar data, never
 * instructions. Callers must already have proven this is the unscoped owner. */
import { OUTLOOK_GONE_READ } from './microsoft-calendar-event.js';
import { attachMicrosoftRetainedStatus } from './microsoft-retained-status.js';
import { activeChunkSql } from './retained-ingest.js';
import { maskMeetingText } from './think-candidate-policy.js';
import { scanEnvelope } from './secret-scan.js';
import { fold, letterDistance } from './calendar-question.js';
import { dayNumber, dayText, repeatDates, zoneClock } from './calendar-repeat.js';
import { SINGLE_DATES_READ } from './calendar-single-dates.js';
import { SOURCE_STATES } from './source-state.js';
import { loadStates } from './store-d1.js';

const DAY = 86_400_000;
const MAX_ROWS = 12_000;

const SAVED = `(SELECT d.doc_uid,d.source,d.source_id,d.title,d.date_source,d.document_date,d.content_hash,
    CASE WHEN json_valid(d.meta) THEN d.meta ELSE '{}' END AS meta
  FROM documents d WHERE d.category='calendar' AND d.deleted_at IS NULL
    AND d.date_source IN ('calendar:event_start','calendar:all_day_start'))`;
const field = name => `json_extract(r.meta,'$.${name}')`;

const tokens = text => fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const clockFor = zone => { try { return zone ? zoneClock(String(zone)) : null; } catch { return null; } };
const sharedCalendar = address => /@(?:[a-z0-9-]+\.)*calendar\.google\.com$/i.test(address ?? '');
const mostCommon = counts => [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
const calendarKey = (source, id) => source + '|' + (id ?? '');

/** Whose time it is, which calendars are saved and when each was last loaded. */
export async function calendarSetting(env, { zone = null, now = Date.now() } = {}) {
  const [about, loads] = await env.DB.batch([
    env.DB.prepare(`SELECT /* calendar-about */ r.source,${field('calendar_id')} AS calendar,${field('time_zone')} AS zone,
        CASE WHEN ${field('attendee_emails')}='[]' THEN ${field('organizer_email')} END AS mail,
        COUNT(*) AS events,MIN(r.document_date) AS first_at
      FROM ${SAVED} r GROUP BY 1,2,3,4`),
    env.DB.prepare(`SELECT /* calendar-loads */ s.name,s.kind,s.status,s.last_ingest_at,s.scope,
        EXISTS(SELECT 1 FROM source_events e WHERE e.source_name=s.name AND instr(e.detail,'${SINGLE_DATES_READ}')>0) AS single_dates_read,
        (SELECT MIN(e.at) FROM source_events e WHERE e.source_name=s.name AND instr(e.detail,'${OUTLOOK_GONE_READ}')>0) AS gone_read_since,
        (SELECT run.docs_refused FROM sync_runs run WHERE run.source=s.name AND run.metrics_version=1
          ORDER BY run.started_at DESC LIMIT 1) AS held_back
      FROM sources s WHERE s.kind IN ('calendar','microsoft') ORDER BY s.name`),
  ]);
  const zones = new Map(), mails = new Map(), sources = new Map();
  for (const row of about.results) {
    if (row.zone) zones.set(row.zone, (zones.get(row.zone) ?? 0) + row.events);
    const calendar = calendarKey(row.source, row.calendar);
    if (!mails.has(calendar)) mails.set(calendar, new Map());
    if (row.mail && !sharedCalendar(row.mail)) mails.get(calendar).set(row.mail, (mails.get(calendar).get(row.mail) ?? 0) + row.events);
    const source = sources.get(row.source) ?? { events: 0, firstDay: Infinity };
    sources.set(row.source, { events: source.events + row.events, firstDay: Math.min(source.firstDay, row.first_at === null ? Infinity : row.first_at / DAY) });
  }
  const clock = clockFor(zone) ?? clockFor(env.BRAIN_TIMEZONE) ?? clockFor(mostCommon(zones));
  const local = (clock ?? zoneClock('UTC')).local(now);
  const calendars = [];
  for (const name of new Set([...loads.results.map(row => row.name), ...sources.keys()])) {
    const row = loads.results.find(item => item.name === name), saved = sources.get(name);
    // One laptop source holds Outlook mail, files and calendar together.
    if (!saved && row.kind !== 'calendar' && name !== 'outlook-calendar') continue;
    // A load time in the future comes from a wrong clock: it did load, but when is unknown.
    const at = Date.parse(row?.last_ingest_at ?? ''), loadedAt = Number.isFinite(at) ? Math.min(at, now) : null;
    let reach = null, goneKnown = true;
    if (row?.kind === 'microsoft') {
      // Outlook is loaded as a window (outlook-calendar-protocol.js, connectors/microsoft-graph.mjs).
      let scope = null;
      try { scope = JSON.parse(row.scope); } catch { /* the laptop load keeps its window on the laptop */ }
      const day = value => { const ms = Date.parse(value ?? ''); return Number.isFinite(ms) ? Math.floor(ms / DAY) : null; };
      const loaded = loadedAt === null ? local.day : Math.floor(loadedAt / DAY);
      reach = { from: day(scope?.window_start) ?? loaded - 30, to: day(scope?.window_end) ?? loaded + 90 };
      // What was deleted before the first laptop load that asks is over once that window has passed.
      goneKnown = Boolean(scope) || Date.parse(row.gone_read_since ?? '') < now - 90 * DAY;
    }
    calendars.push({ name, outlook: row?.kind === 'microsoft' || !row && /outlook|microsoft/.test(name), events: saved?.events ?? 0,
      firstDay: saved?.firstDay ?? null, loadedAt, timeKnown: at <= now + DAY, status: row?.status ?? null, reach, goneKnown,
      heldBack: row?.kind === 'calendar' ? row.held_back ?? 0 : 0, singleDatesRead: row?.kind === 'calendar' ? row.single_dates_read === 1 : true });
  }
  // Nothing was ever loaded to the end. Is a load under way, or does it need the owner? One judge says it for every place.
  const open = calendars.filter(calendar => calendar.loadedAt === null);
  const states = open.length ? await loadStates(env, open.map(calendar => calendar.name), now) : new Map();
  for (const calendar of open) calendar.state = SOURCE_STATES[states.get(calendar.name)?.id]?.short?.[0] ?? null;
  return { now, clock: clock ?? zoneClock('UTC'), zoneKnown: Boolean(clock), today: local.day, time: local.time, calendars,
    events: calendars.reduce((total, calendar) => total + calendar.events, 0),
    ownMail: new Map([...mails].map(([calendar, counts]) => {
      const id = calendar.slice(calendar.indexOf('|') + 1);
      return [calendar, id.includes('@') && !sharedCalendar(id) ? id.toLowerCase() : mostCommon(counts)];
    })) };
}

const plain = (text, limit) => {
  const line = String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/https?:\/\/\S+/gi, '(link)')
    .replaceAll('[', '(').replaceAll(']', ')').replace(/[`<>*|\\]/g, '').replace(/\s+/g, ' ').trim()
    // "Kickoff! Want to join us?" is a title, never an offer of ours (separateOffers in answer-render.js).
    .replace(/([.!?]) (?=Want\b|Which would help most\?|If you tell me\b)/g, '$1 - ');
  return line.length > limit ? line.slice(0, limit - 1).trimEnd() + '…' : line;
};
const savedTitle = saved => String(saved ?? '').replace(/ [\u2014-] \d{4}-\d{2}-\d{2}$/, '');
function eventTitle(saved) {
  const title = maskMeetingText(savedTitle(saved));
  const hidden = scanEnvelope({ title }).shouldFlag;
  return { title: hidden ? 'Private event' : plain(title, 120) || 'Event without a title', hidden };
}

// Read the saved Notes section, including older entries. Calendar links and
// the provider footer below the notes are not part of the owner's note.
function eventNotes(text) {
  const notes = maskMeetingText(/(?:^|\n)Notes:\s*([\s\S]*?)(?=\n+Calendar: |$)/.exec(text || '')?.[1]);
  return notes && !scanEnvelope({ notes }).shouldFlag ? plain(notes, 1500) : '';
}

function guests(meta, own) {
  return String(meta.attendees ?? '').split('; ').filter(Boolean).map(entry => {
    const declined = / \(declined\)$/.test(entry), text = entry.replace(/ \(declined\)$/, '');
    const [, name, address] = /^(.*?)\s*<([^<>]*)>$/.exec(text) ?? [null, text.includes('@') ? '' : text, text.includes('@') ? text : ''];
    return { name: plain(maskMeetingText(name || address.split('@')[0]), 60), address: address.toLowerCase(), declined };
  }).filter(person => person.name).map(person => ({ ...person, owner: Boolean(own) && person.address === own }));
}

/** A saved start or end: a whole day, or a day with an exact moment. */
function moment(raw, clock) {
  const found = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/i.exec(String(raw ?? ''));
  const day = found && dayNumber(found[1]);
  if (!found || day === null) return null;
  if (found[2] === undefined) return { day, at: null };
  const at = found[5] ? Date.parse(raw) : clock.instant(day, (Number(found[2]) * 60 + Number(found[3])) * 60_000);
  return Number.isFinite(at) ? { day, at } : null;
}

/** 2: every word is there. 1: every word begins one that is there. 0: no. */
function wordMatch(words, text) {
  const saved = new Set(tokens(text)), forms = word => [word, word + 's', ...(word.length > 3 && word.endsWith('s') ? [word.slice(0, -1)] : [])];
  if (words.every(word => forms(word).some(form => saved.has(form)))) return 2;
  return words.every(word => word.length > 2 && [...saved].some(token => token.startsWith(word))) ? 1 : 0;
}
const searchable = (row, meta) => [savedTitle(row.title), meta.attendees, meta.organizer_email, meta.location].join(' ');

/** SQL that keeps every row a word could match; JavaScript then decides. A row
 * with accents or another script is always kept, because LIKE cannot fold them.
 * D1 reads a pattern of at most 50 bytes: 40 plain letters, or 16 of any script. */
function wordSql(words, first) {
  if (!words.length) return { sql: '', binds: [] };
  const text = `(r.title||' '||IFNULL(${field('attendees')},'')||' '||IFNULL(${field('organizer_email')},'')||' '||IFNULL(${field('location')},''))`;
  const other = `(substr(r.title,1,length(r.title)-13)||IFNULL(${field('attendees')},'')||IFNULL(${field('location')},'')) GLOB '*[^ -~]*' OR ${text} LIKE '%''%'`;
  return { sql: ` AND (${field('recurring_event_id')} IS NOT NULL OR ${other} OR (${words.map((_, i) => `${text} LIKE ?${first + i}`).join(' AND ')}))`,
    binds: words.map(word => '%' + (word.length > 3 ? word.replace(/s$/, '') : word).slice(0, /^[ -~]*$/.test(word) ? 40 : 16) + '%') };
}

const RULE = `IFNULL(${field('recurrence')},'')`;
// A series whose only rule ended before the window has no date in it. A called
// off series is still read: it decides over the dates that were changed.
const ENDED = `IFNULL(${field('status')},'')<>'cancelled' AND length(${RULE})-length(replace(${RULE},'RRULE',''))=5
  AND instr(${RULE},'RDATE')=0 AND instr(${RULE},'UNTIL=')>0 AND substr(${RULE},instr(${RULE},'UNTIL=')+6,8)<?3`;

/** Events between two local days, both included; `words` keeps the ones that
 * name them all. `capped` means the calendar held more than one reading can. */
export async function readCalendar(env, setting, { from, to, words = [] }) {
  const stamp = day => dayText(day).replaceAll('-', ''), wanted = words.slice(0, 6), filter = wordSql(wanted, 7);
  const { results } = await env.DB.prepare(`SELECT /* calendar-days */ r.*,
    (SELECT group_concat(text, char(10)) FROM (SELECT c.text FROM chunks c WHERE c.doc_uid=r.doc_uid${activeChunkSql('c','r')} ORDER BY c.chunk_ix LIMIT 8)) AS saved_text,(SELECT s.kind FROM sources s WHERE s.name=r.source) AS source_kind FROM ${SAVED} r
    WHERE (r.document_date BETWEEN ?1 AND ?2
      OR ${field('is_recurring_master')}=1 AND r.document_date<=?2 AND NOT (${ENDED})
      OR ${field('series_moves')} IS NOT NULL
      OR ${field('recurring_event_id')} IS NOT NULL AND (
        replace(${field('original_day')},'-','') BETWEEN ?3 AND ?4 OR
        substr(r.source_id,-17,1)='_' AND substr(r.source_id,-1)='Z' AND substr(r.source_id,-16,8) BETWEEN ?3 AND ?4
        OR substr(r.source_id,-9,1)='_' AND substr(r.source_id,-8) BETWEEN ?3 AND ?4)
      OR r.document_date>=?5 AND r.document_date<?1 AND substr(${field('end')},1,10)>=?6)${filter.sql}
    LIMIT ${MAX_ROWS + 1}`)
    .bind((from - 2) * DAY, (to + 2) * DAY, stamp(from - 32), stamp(to + 2), (from - 400) * DAY, dayText(from - 1), ...filter.binds).all();
  const statuses = new Map((await attachMicrosoftRetainedStatus(env, results.map(row => ({ doc_uid: row.doc_uid, source_id: row.source_id,
    source_kind: row.source_kind, content_hash: row.content_hash, text: '' })))).map(row => [row.doc_uid, row.microsoft_provider_status]));
  const rows = results.slice(0, MAX_ROWS).map(row => {
    const meta = JSON.parse(row.meta) ?? {}, zone = clockFor(meta.time_zone) ?? setting.clock;
    return { row, meta, zone, series: Array.isArray(meta.recurrence) && meta.recurrence.length > 0 };
  });

  // The dates of a series that have a record of their own, by the series' own
  // local day: its time can have changed since, so the exact moment cannot decide.
  const masters = new Map(rows.filter(item => item.series).map(item => [item.row.doc_uid, item]));
  const ownDates = new Map();
  for (const item of rows) {
    if (item.series || !item.meta.recurring_event_id || item.row.source_kind === 'microsoft') continue;
    const id = String(item.meta.event_id ?? '');
    const uid = item.row.doc_uid.slice(0, item.row.doc_uid.length - id.length) + item.meta.recurring_event_id;
    item.master = masters.get(uid);
    if (!item.master) continue;
    if (!ownDates.has(uid)) ownDates.set(uid, new Set());
    ownDates.get(uid).add(moment(item.meta.original_day, item.master.zone)?.day ?? stampDay(/_(\d{8}(?:T\d{6}Z)?)$/.exec(id)?.[1], item.master.zone) ?? localDay(item));
  }

  const events = [], unread = [], loads = new Map(setting.calendars.map(calendar => [calendar.name, calendar]));
  for (const item of rows) {
    const { row, meta, zone, series } = item, level = wanted.length ? wordMatch(wanted, searchable(row, meta)) : 2;
    if (!level) continue;
    const allDay = row.date_source === 'calendar:all_day_start';
    const start = moment(meta.start, zone) ?? { day: row.document_date / DAY, at: null }, end = moment(meta.end, zone);
    const calendar = calendarKey(row.source, meta.calendar_id), own = setting.ownMail.get(calendar), people = guests(meta, own);
    // A mailbox that was connected anew is saved a second time, beside the first.
    const copy = meta.microsoft_binding_id ? calendar + '|' + meta.microsoft_binding_id : calendar;
    const provider = statuses.get(row.doc_uid), load = loads.get(row.source);
    // Outlook is only checked inside its window. A first or a failed load is
    // said once for the whole calendar, not at every event.
    const unchecked = provider === 'unavailable' && load?.reach && load.loadedAt !== null && load.status !== 'error';
    const called = meta.status === 'cancelled' || item.master?.meta.status === 'cancelled' || provider === 'cancelled';
    const base = { ref: row.doc_uid, source: row.source, calendar: copy, ...eventTitle(row.title), notes: eventNotes(row.saved_text), level,
      allDay, timeKnown: allDay || start.at !== null, repeats: series || Boolean(meta.recurring_event_id), uid: meta.ical_uid ?? null,
      where: meta.location && !/:\/\//.test(meta.location) ? plain(maskMeetingText(meta.location), 80) : null, people: people.filter(person => !person.owner),
      state: called ? 'cancelled' : provider === 'removed_from_view' ? 'removed'
        : meta.owner_declined === true || people.some(person => person.owner && person.declined) ? 'declined' : 'on' };
    const length = start.at === null ? Math.max(1, (end?.day ?? start.day + 1) - start.day) : Math.max(0, (end?.at ?? start.at) - start.at);
    const add = (first, at, state = base.state, movedFrom = null) => {
      const last = at === null ? first + length - 1 : setting.clock.local(Math.max(at, at + length - 1)).day;
      const day = at === null ? first : setting.clock.local(at).day;
      if (last >= from && day <= to) events.push({ ...base, state, movedFrom, first: day, last, from: at, to: at === null ? null : at + length,
        unsure: Boolean(unchecked) && last >= load.reach.from && day <= load.reach.to });
    };
    if (!series) { add(start.day, start.at); continue; }
    // A series that was called off as a whole is simply no longer on the calendar.
    if (called) continue;
    const first = start.at === null ? { day: start.day, time: null } : zone.local(start.at);
    const span = start.at === null ? length : Math.ceil(length / DAY) + 1;
    const repeat = repeatDates({ recurrence: meta.recurrence, start: first, clock: zone, from: from - span - 1, to: to + 1 });
    if (repeat.unread) unread.push(base.title);
    const own_dates = ownDates.get(row.doc_uid), off = new Set((Array.isArray(meta.cancelled_dates) ? meta.cancelled_dates : [])
      .map(value => stampDay(value, zone)));
    // A separately saved occurrence takes precedence over a series update.
    // Only structured provider fields can remove a scheduled occurrence.
    for (const date of Array.isArray(meta.series_off) ? meta.series_off : []) {
      const prior = moment(date, zone);
      if (prior) off.add(prior.day);
    }
    const moved = new Set();
    for (const change of Array.isArray(meta.series_moves) ? meta.series_moves : []) {
      const prior = moment(change?.was, zone), replacement = moment(change?.start, zone);
      if (!prior || !replacement || own_dates?.has(prior.day) || off.has(prior.day)) continue;
      moved.add(prior.day);
      add(replacement.day, replacement.at, base.state, prior.day);
    }
    for (const { day, time } of repeat.dates) {
      if (moved.has(day)) continue;
      if (!own_dates?.has(day)) add(day, time === null ? null : zone.instant(day, time), off.has(day) ? 'cancelled' : base.state);
    }
  }
  return { events: once(events).sort((a, b) => a.first - b.first || Number(b.allDay) - Number(a.allDay) || (a.from ?? 0) - (b.from ?? 0) ||
    a.title.localeCompare(b.title)), unread, capped: results.length > MAX_ROWS };
}

/** 20261207 or 20261207T160000Z, as the local day of the series. */
function stampDay(text, clock) {
  const found = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(String(text ?? ''));
  const day = found && dayNumber(found.slice(1, 4).join('-'));
  if (!found || day === null) return null;
  return found[4] === undefined ? day : clock.local(day * DAY + ((Number(found[4]) * 60 + Number(found[5])) * 60 + Number(found[6])) * 1000).day;
}
function localDay({ row, meta, master }) {
  const start = moment(meta.start, master.zone);
  return !start ? row.document_date / DAY : start.at === null ? start.day : master.zone.local(start.at).day;
}

/** The same meeting on two calendars is one meeting. The one still on counts. */
function once(events) {
  const seen = new Map(), kept = [];
  for (const event of events) {
    const when = [event.first, event.last, event.from, event.to].join('/');
    const keys = [...(event.hidden ? [] : [fold(event.title) + '/' + when]), ...(event.uid ? [event.uid + '/' + when] : [])];
    const twin = keys.map(key => seen.get(key)).find(other => other && (other.calendar !== event.calendar || event.uid && event.uid === other.uid));
    if (twin) {
      if (twin.state !== 'on' && event.state === 'on') Object.assign(twin, event);
      continue;
    }
    kept.push(event);
    for (const key of keys) if (!seen.has(key)) seen.set(key, event);
  }
  return kept;
}

/** For a name that is nowhere on the calendar: the one saved name spelled
 * almost the same, or null. Two equally close names are not ours to choose. */
export async function closestWords(env, words) {
  const { results } = await env.DB.prepare(`SELECT /* calendar-names */ r.title,${field('attendees')} AS attendees
    FROM ${SAVED} r ORDER BY r.document_date DESC LIMIT 6000`).all();
  const counts = new Map();
  for (const row of results) for (const token of new Set(tokens(savedTitle(row.title) + ' ' + (row.attendees ?? '')))) {
    if (token.length > 3 && !/\d/.test(token)) counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  const close = words.map(word => {
    if (counts.has(word)) return word;
    const limit = word.length > 6 ? 2 : word.length > 3 ? 1 : 0;
    const near = [...counts.keys()].map(token => ({ token, off: letterDistance(word, token, limit) })).filter(({ off }) => off <= limit)
      .sort((a, b) => a.off - b.off);
    return near.length && near[0].token[0] === word[0] && near[1]?.off !== near[0].off ? near[0].token : null;
  });
  return close.every(Boolean) && close.some((word, i) => word !== words[i]) ? close : null;
}
