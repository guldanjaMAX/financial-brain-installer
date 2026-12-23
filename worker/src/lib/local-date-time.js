// Chat apps often write a time without saying where it applies, such as
// "2026-12-22T23:59:59". That is the owner's own clock. The evidence parser
// (parseCanonicalEvidenceDate) stays strict. This module only turns such a
// value into a form that parser accepts, and leaves every other value alone,
// so an impossible or unclear date is refused exactly as before.
import { knownMicrosoftTimeZone, microsoftLocalDateTime } from './microsoft-time.js';
import { ownerMoneyDay } from './money-format.js';

const LOCAL_DATE_TIME = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
const DAY = 86_400_000;

// `first` is the moment the value names, `last` the end of the minute or second it names.
function localMoment(value, timeZone) {
  const match = typeof value === 'string' ? LOCAL_DATE_TIME.exec(value.trim()) : null;
  if (!match) return null;
  const [, day, hour, minute, second = '00', fraction] = match;
  const clock = `${day}T${hour}:${minute}:${second}`, wall = Date.parse(`${clock}Z`);
  // Date.parse can roll February 30 into March.
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== clock) return null;
  // An unknown zone reads as UTC, the same fallback the money calendar uses.
  const zone = knownMicrosoftTimeZone(timeZone) || 'UTC';
  // The offset can differ before and after a clock change. When the clocks show
  // this time twice, the window covers both. When they skip it, both guesses stay.
  const guesses = [-DAY, DAY].map(shift => wall - (Date.parse(`${microsoftLocalDateTime(wall + shift, zone)}Z`) - (wall + shift)));
  const shown = guesses.filter(instant => microsoftLocalDateTime(instant, zone) === clock);
  const instants = shown.length ? shown : guesses;
  const ms = fraction === undefined ? null : Number(fraction.padEnd(3, '0').slice(0, 3));
  return { day, first: Math.min(...instants) + (ms ?? 0),
    last: Math.max(...instants) + (match[4] === undefined ? 59_999 : ms ?? 999) };
}

/**
 * One end of a search window as an exact moment. Appointments and other
 * records saved with a day but no time sit at midnight UTC, so an exact
 * "from noon" would silently drop that day's appointments. The window
 * therefore always reaches that day's own mark. `askedHours` can then leave
 * out what has a time outside the window.
 */
export function localBound(value, edge, timeZone) {
  const moment = localMoment(value, timeZone);
  if (!moment) return value;
  const dayOnly = Date.parse(moment.day);
  return new Date(edge === 'to' ? Math.max(moment.last, dayOnly) : Math.min(moment.first, dayOnly)).toISOString();
}

// The first minute of a day as a start, and the last as an end, mean the whole day.
const WHOLE_DAY = { from: /[Tt ]00:00(?::00(?:\.0+)?)?$/, to: /[Tt ]23:59(?::59(?:\.\d+)?)?$/ };
export const askedDay = (value, edge) =>
  localMoment(value, 'UTC') && WHOLE_DAY[edge].test(value.trim()) ? value.trim().slice(0, 10) : value;

/** A test for a record's date, or null when no time inside a day was asked. */
export function askedHours({ from, to } = {}, timeZone) {
  const [start, end] = [[from, 'from'], [to, 'to']].map(([value, edge]) =>
    askedDay(value, edge) === value ? localMoment(value, timeZone) : null);
  if (!start && !end) return null;
  return date => {
    const time = Date.parse(date ?? '');
    if (!Number.isFinite(time)) return true;
    if (time % DAY === 0) {
      const day = new Date(time).toISOString().slice(0, 10);
      return (!start || day >= start.day) && (!end || day <= end.day);
    }
    return (!start || time >= start.first) && (!end || time <= end.last);
  };
}

// Bank records carry a day, never a time. Keep the day the owner's clock shows.
const MONEY_DAYS = ['from', 'through', 'to', 'period_from', 'period_to', 'period_end'];
export function moneyDayArguments(body, timeZone) {
  const days = {};
  for (const key of MONEY_DAYS) {
    const value = typeof body?.[key] === 'string' ? body[key].trim() : '';
    const day = localMoment(value, 'UTC')?.day ?? (/^\d{4}-\d{2}-\d{2}[Tt]/.test(value) ? ownerMoneyDay(value, timeZone)?.day : null);
    if (day) days[key] = day;
  }
  return Object.keys(days).length ? { ...body, ...days } : body;
}
