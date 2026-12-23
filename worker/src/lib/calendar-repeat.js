/** The local days a saved repeating event falls on. Pure: no clock, no I/O.
 *
 * A repeating event is saved once, on its first date, with its repeat rule
 * beside it (connectors/google-calendar.mjs explains why). A question about one
 * day therefore has to work the rule out. All arithmetic is in the event's own
 * local time: "every Monday at 9" stays at 9 when the clocks change.
 * A rule this reader cannot work out is reported as unread, never guessed. */

const DAY = 86_400_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const RULE_PARTS = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'BYSETPOS',
  'WKST', 'BYHOUR', 'BYMINUTE', 'BYSECOND']);

/** Days are whole numbers since 1970-01-01, so they can be added and compared. */
export const dayText = day => new Date(day * DAY).toISOString().slice(0, 10);
export const weekdayOf = day => ((day + 4) % 7 + 7) % 7;
export function dayNumber(text) {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(text ?? '') ? Date.parse(text + 'T00:00:00Z') : NaN;
  return Number.isFinite(ms) && dayText(ms / DAY) === text ? ms / DAY : null;
}

const clocks = new Map();
/** Local time in one zone. The offset is looked up once per day; only a day on
 * which the clocks change needs an exact look-up. Throws for an unknown zone. */
export function zoneClock(zone) {
  if (clocks.has(zone)) return clocks.get(zone);
  const format = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric',
    month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const read = ms => {
    const part = Object.fromEntries(format.formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second) - Math.floor(ms / 1000) * 1000;
  };
  const midnights = new Map();
  const midnight = day => {
    if (!midnights.has(day)) midnights.set(day, read(day * DAY));
    return midnights.get(day);
  };
  const offset = ms => {
    const day = Math.floor(ms / DAY);
    return midnight(day) === midnight(day + 1) ? midnight(day) : read(ms);
  };
  const clock = {
    zone,
    local(ms) {
      const wall = ms + offset(ms), day = Math.floor(wall / DAY);
      return { day, time: wall - day * DAY };
    },
    instant(day, time = 0) {
      const wall = day * DAY + time, before = offset(wall - DAY), after = offset(wall + DAY);
      if (before === after || offset(wall - before) === before) return wall - before;
      // An hour the clocks skip keeps the offset from before the change.
      return offset(wall - after) === after ? wall - after : wall - before;
    },
  };
  if (clocks.size > 60) clocks.clear();
  clocks.set(zone, clock);
  return clock;
}

const monthStart = month => Date.UTC(Math.floor(month / 12), month % 12, 1) / DAY;
const numbers = (text, limit) => {
  const values = text.split(',').map(value => /^[+-]?\d{1,3}$/.test(value) ? Number(value) : NaN);
  return values.every(value => value && Math.abs(value) <= limit) ? values : null;
};

function readRule(text, start) {
  const part = {};
  for (const piece of text.toUpperCase().split(';').filter(Boolean)) {
    const [key, value, extra] = piece.split('=');
    if (!value || extra !== undefined || !RULE_PARTS.has(key) || part[key] !== undefined) return null;
    part[key] = value;
  }
  const whole = value => /^\d{1,7}$/.test(value) ? Number(value) : NaN;
  const rule = { freq: part.FREQ, interval: whole(part.INTERVAL ?? '1'), count: part.COUNT === undefined ? null : whole(part.COUNT),
    until: part.UNTIL ?? null, week: WEEKDAYS.indexOf(part.WKST ?? 'MO') };
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(rule.freq) || !(rule.interval > 0) ||
      rule.count !== null && !(rule.count > 0) || rule.week < 0) return null;
  for (const [key, name, limit] of [['BYMONTHDAY', 'monthDays', 31], ['BYMONTH', 'months', 12], ['BYSETPOS', 'places', 366]]) {
    rule[name] = part[key] === undefined ? null : numbers(part[key], limit);
    if (part[key] !== undefined && !rule[name]) return null;
  }
  if (rule.months?.some(month => month < 0) || rule.monthDays && rule.freq === 'WEEKLY') return null;
  rule.days = null;
  if (part.BYDAY !== undefined) {
    rule.days = part.BYDAY.split(',').map(value => /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(value))
      .map(found => found && { nth: Number(found[1] ?? 0), weekday: WEEKDAYS.indexOf(found[2]) });
    if (rule.days.some(day => !day || day.nth && (rule.monthDays || !['MONTHLY', 'YEARLY'].includes(rule.freq)))) return null;
  }
  // One event has one time of day. A rule that names another one is not ours to guess.
  const clock = start.time === null ? {} : { BYHOUR: Math.floor(start.time / 3_600_000),
    BYMINUTE: Math.floor(start.time / 60_000) % 60, BYSECOND: Math.floor(start.time / 1000) % 60 };
  for (const key of ['BYHOUR', 'BYMINUTE', 'BYSECOND'])
    if (part[key] !== undefined && whole(part[key]) !== clock[key]) return null;
  return rule;
}

/** The days one rule names inside its period number `k` (day, week, month or year). */
function periods(rule, startDay) {
  const first = new Date(startDay * DAY), date = first.getUTCDate();
  const month = first.getUTCFullYear() * 12 + first.getUTCMonth();
  const inMonth = day => !rule.months || rule.months.includes(new Date(day * DAY).getUTCMonth() + 1);
  const onWeekday = day => !rule.days || rule.days.some(({ weekday }) => weekday === weekdayOf(day));
  // The nth weekday, or every such weekday, between two days.
  const weekdays = (from, to) => rule.days.flatMap(({ nth, weekday }) => {
    const found = [];
    for (let day = from + (weekday - weekdayOf(from) + 7) % 7; day <= to; day += 7) found.push(day);
    return nth ? found.slice(nth > 0 ? nth - 1 : nth, nth > 0 ? nth : nth + 1 || undefined) : found;
  });
  const monthDays = (index, wanted) => {
    const from = monthStart(index), length = monthStart(index + 1) - from;
    return wanted.map(value => value > 0 ? value : length + 1 + value).filter(value => value > 0 && value <= length)
      .map(value => from + value - 1);
  };
  const oneMonth = index => rule.monthDays ? monthDays(index, rule.monthDays).filter(onWeekday)
    : rule.days ? weekdays(monthStart(index), monthStart(index + 1) - 1) : monthDays(index, [date]);
  if (rule.freq === 'DAILY') return {
    begins: k => startDay + k * rule.interval,
    index: day => Math.floor((day - startDay) / rule.interval),
    days: k => [startDay + k * rule.interval].filter(day => inMonth(day) && onWeekday(day) &&
      (!rule.monthDays || monthDays(new Date(day * DAY).getUTCFullYear() * 12 + new Date(day * DAY).getUTCMonth(), rule.monthDays).includes(day))),
  };
  if (rule.freq === 'WEEKLY') {
    const week = startDay - (weekdayOf(startDay) - rule.week + 7) % 7;
    const named = rule.days ? rule.days.map(({ weekday }) => weekday) : [weekdayOf(startDay)];
    return {
      begins: k => week + k * rule.interval * 7,
      index: day => Math.floor((day - week) / (rule.interval * 7)),
      days: k => named.map(value => week + k * rule.interval * 7 + (value - rule.week + 7) % 7).filter(inMonth),
    };
  }
  const monthly = rule.freq === 'MONTHLY', step = rule.interval * (monthly ? 1 : 12);
  const base = monthly ? month : month - month % 12;
  return {
    begins: k => monthStart(base + k * step),
    index: day => {
      const at = new Date(day * DAY);
      return Math.floor((at.getUTCFullYear() * 12 + at.getUTCMonth() - base) / step);
    },
    days: k => {
      const index = base + k * step;
      if (monthly) return oneMonth(index).filter(inMonth);
      if (rule.days && !rule.months && !rule.monthDays) return weekdays(monthStart(index), monthStart(index + 12) - 1);
      const months = rule.months ?? (rule.monthDays ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] : [month % 12 + 1]);
      return months.flatMap(value => oneMonth(index + value - 1));
    },
  };
}

/** RDATE, EXDATE and UNTIL values: a date, a local time, a time with Z or with a named zone. */
function readStamp(text, start, clock, zone = null) {
  const found = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(text.trim().toUpperCase().split('/')[0]);
  const day = found && dayNumber(found[1] + '-' + found[2] + '-' + found[3]);
  if (!found || day === null) return null;
  if (found[4] === undefined || start.time === null) return { day, time: null };
  const time = (Number(found[4]) * 60 + Number(found[5])) * 60_000 + Number(found[6] ?? 0) * 1000;
  if (found[7]) return clock.local(day * DAY + time);
  if (!zone || zone === clock.zone) return { day, time };
  try { return clock.local(zoneClock(zone).instant(day, time)); } catch { return null; }
}

/** Every date of the series between two of its own local days, both included.
 * start: {day, time} in the event's zone, time null for an all-day event.
 * clock: zoneClock of that zone (not used for an all-day event).
 * unread: true when a line of the rule could not be worked out. */
export function repeatDates({ recurrence, start, clock = null, from, to }) {
  const found = new Map(), dropped = new Set();
  let unread = false, ended = false;
  const add = (day, time) => { if (day >= from && day <= to) found.set(day + '/' + time, { day, time }); };
  for (const line of recurrence) {
    const [, name, options, value] = /^([A-Z-]+)((?:;[^:]*)?):(.*)$/i.exec(String(line).trim()) ?? [];
    if (!name) { unread = true; continue; }
    if (name.toUpperCase() === 'RRULE') {
      const rule = readRule(value, start), until = rule?.until && readStamp(rule.until, start, clock);
      if (!rule || rule.until && !until) { unread = true; continue; }
      const allowed = day => !until || day < until.day || day === until.day && (until.time === null || start.time <= until.time);
      const period = periods(rule, start.day);
      // The first date always counts, also when the rule itself would not name it.
      let left = (rule.count ?? Infinity) - 1;
      if (!allowed(start.day)) { ended = true; continue; }
      for (let k = rule.count ? 0 : Math.max(0, period.index(Math.max(from, start.day)));
        left > 0 && period.begins(k) <= to; k++) {
        let days = [...new Set(period.days(k))].sort((a, b) => a - b);
        if (rule.places) days = days.filter((_, i) => rule.places.includes(i + 1) || rule.places.includes(i - days.length));
        for (const day of days) {
          if (day <= start.day) continue;
          if (left <= 0 || !allowed(day)) { left = 0; break; }
          left--;
          add(day, start.time);
        }
      }
    } else if (['RDATE', 'EXDATE'].includes(name.toUpperCase())) {
      const zone = /;TZID="?([^";]+)"?/i.exec(options)?.[1] ?? null;
      for (const text of value.split(',')) {
        const stamp = readStamp(text, start, clock, zone);
        if (!stamp) unread = true;
        else if (name.toUpperCase() === 'EXDATE') dropped.add(stamp.day);
        else add(stamp.day, stamp.time ?? start.time);
      }
    } else unread = true;
  }
  if (!ended) add(start.day, start.time);
  return { dates: [...found.values()].filter(({ day }) => !dropped.has(day)).sort((a, b) => a.day - b.day || a.time - b.time), unread };
}
