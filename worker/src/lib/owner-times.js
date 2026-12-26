/**
 * The saved records keep world time: "Date: 2026-12-23T01:40:00.000Z". An
 * assistant reads that to the owner as December 23, 1:40 AM, but the mail came
 * on December 22 at 6:40 PM. So a reply to a connected assistant is written on
 * the owner's own clock. The saved record, its id and its revision stay as they
 * are, and without a known time zone nothing changes.
 */
import { retrievalTimeZone, zonedParts } from './query-intent.js';

// These dates are a moment. A calendar day, or a date read from a file's text,
// has no hour, and moving it would name the day before.
const MOMENT = new RegExp('^(?:gmail_internal|imap_internaldate|provider|message_date_header|mbox:date_header|email_header|drive_created|granola:meeting_at|' +
  'zoom:recording_start_time|migration:(?:message_timestamp|conversation_session_start)|[a-z0-9_-]+:provider_timestamp)$');
export const isMoment = dateSource => MOMENT.test(dateSource || '');

// "Etc/UTC" and "GMT" are world time under another name: nothing to move there either.
const zoneOf = timeZone => { const zone = retrievalTimeZone(timeZone); return /^(?:Etc\/)?(?:UTC|UCT|GMT|Greenwich|Universal|Zulu)$/i.test(zone) ? 'UTC' : zone; };

const INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
// The date line of a mail or a call, and the time before each text message.
const STAMP = /(\b(?:Date|Meeting date|Received): |\[)(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z)(?![\w:.])/g;
// An attachment is named after the day of its mail in world time.
const DATED_TITLE = /^(attachment .+ in email from .+ on )(\d{4}-\d\d-\d\d)$/;
const DAY = 86400000;

// The same moment with the owner's offset: a program can still sort it.
const offsetIn = zone => stamp => {
  const time = Date.parse(stamp), { year, month, day, hour, minute, second } = zonedParts(time, zone);
  const local = Date.UTC(year, month - 1, day, hour, minute, second), off = Math.round((local - time) / 60000), size = Math.abs(off);
  const two = value => String(value).padStart(2, '0');
  return `${new Date(local).toISOString().slice(0, 19)}${off < 0 ? '-' : '+'}${two(Math.floor(size / 60))}:${two(size % 60)}`;
};

/** A money reply. A world time in it is always a moment: when a bank was checked, or when the question
 * was asked. The words a bank wrote itself, in the rows, stay as they are. */
export function ownerMoneyTimes(reply, timeZone) {
  const zone = zoneOf(timeZone), withOffset = offsetIn(zone);
  if (zone === 'UTC') return reply;
  // Only the clock moves: a time with a fraction keeps it.
  const moved = stamp => Number.isFinite(Date.parse(stamp)) ? withOffset(stamp).replace(/(?=[+-]\d\d:\d\d$)/, /\.\d+/.exec(stamp)?.[0] ?? '') : stamp;
  const written = (value, inRows) => {
    if (typeof value === 'string') return INSTANT.test(value) ? moved(value) : inRows ? value
      : value.replace(/(?<![\w:.-])\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z(?![\w:])/g, moved);
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(item => written(item, inRows));
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, /(?:^|_)(?:id|ref|uid|revision|url|uri|hash|cursor|token|description|memo|payee)$/.test(key) ? item : written(item, inRows || key === 'rows')]));
  };
  return written(reply, false);
}

/** The same reply with every such time on the owner's clock. */
export function ownerTimes(reply, timeZone) {
  const zone = zoneOf(timeZone);
  if (zone === 'UTC' || !reply || typeof reply !== 'object') return reply;
  const clock = new Intl.DateTimeFormat('en-US', { timeZone:zone, weekday:'short', month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit' });
  const spoken = stamp => clock.format(Date.parse(stamp)).replace(/\s/g, ' ');
  const offset = offsetIn(zone);
  const withOffset = stamp => offset(stamp).replace(/(?=[+-]\d\d:\d\d$)/, /\.\d+/.exec(stamp)?.[0]?.replace(/^\.000$/, '') ?? '');

  // The day in a title comes from the date beside it, so find the titles first.
  const titles = new Map();
  const find = value => {
    if (!value || typeof value !== 'object') return;
    const dated = [value, value.metadata].find(row => isMoment(row?.date_source));
    const stamp = dated && [dated.ts, dated.date].find(date => INSTANT.test(date || '') && Number.isFinite(Date.parse(date))), title = stamp && DATED_TITLE.exec(value.title || '');
    const own = title && withOffset(stamp).slice(0, 10);
    // One day apart is the same evening. Any other day is what the mail itself says.
    if (own && title[2] === stamp.slice(0, 10) && Math.abs(Date.parse(own) - Date.parse(title[2])) === DAY) titles.set(value.title, title[1] + own);
    Object.values(value).forEach(find);
  };
  find(reply);

  const written = value => {
    if (typeof value === 'string') return [...titles].reduce((text, [title, own]) => text.replaceAll(title, own),
      value.replace(STAMP, (whole, before, stamp) => Number.isFinite(Date.parse(stamp)) ? before + spoken(stamp) : whole));
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(written);
    const own = Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, /(?:^|_)(?:id|uid|ref|revision|url|uri|hash|token|cursor)$/.test(key) ? item : written(item)]));
    if (isMoment(value.date_source)) for (const key of ['ts', 'date']) if (INSTANT.test(value[key] || '') && Number.isFinite(Date.parse(value[key]))) own[key] = withOffset(value[key]);
    return own;
  };
  return written(reply);
}
