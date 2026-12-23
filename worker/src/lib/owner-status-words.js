// Plain words for the status answer: times as the owner reads them, months,
// counts and short lists. Nothing is read here.
const DAY = 86_400_000;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'];

export const number = value => value.toLocaleString('en-US');
export const count = (value, one, many = one + 's') => `${number(value)} ${value === 1 ? one : many}`;
export const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
/** a, b and c. A long list says how many it leaves out. */
export function list(items, limit = 12) {
  const shown = items.length > limit ? [...items.slice(0, limit), `${number(items.length - limit)} more`] : items;
  return shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
}

/** The first usable time zone. Plain UTC is a server's clock, not an owner's. */
export function ownerZone(...values) {
  for (const value of values) {
    const zone = typeof value === 'string' ? value.trim() : '';
    if (!/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(zone) || /^(?:etc\/)?(?:utc|uct|gmt|zulu|universal|greenwich)(?:[+-]?0)?$/i.test(zone)) continue;
    try { return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone && zone; } catch { /* Not a zone. */ }
  }
  return null;
}

/** Times in the owner's zone. Without a known zone it says "about 3 hours ago", never another zone's clock. */
export function ownerClock(now, zone) {
  const format = (ms, options, timeZone = zone ?? 'UTC') => new Intl.DateTimeFormat('en-US', { timeZone, ...options })
    .format(ms).replace(/[\u202f\u00a0]/g, ' ');
  const date = ms => {
    const part = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone ?? 'UTC', calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(ms).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(part.year, part.month - 1, part.day);
  };
  const today = date(now), year = new Date(today).getUTCFullYear();
  const words = (day, weekday, usual = year) => format(day, { ...(weekday ? { weekday: 'long' } : {}), month: 'long', day: 'numeric',
    ...(new Date(day).getUTCFullYear() === usual ? {} : { year: 'numeric' }) }, 'UTC');
  const time = ms => format(ms, { hour: 'numeric', minute: '2-digit' });
  const named = zone && format(now, { timeZoneName: 'long' }).split(', ').at(-1);
  return {
    year, month: new Date(today).getUTCMonth() + 1, date: new Date(today).getUTCDate(),
    // Some zones only have a number for a name. Then the city says it better.
    asOf: zone ? `As of ${words(today, true)} at ${time(now)} (${/\d/.test(named) ? zone.split('/').at(-1).replaceAll('_', ' ') + ' time' : named}):` : 'Right now:',
    /** A bank day is a calendar day already. It is never moved between zones. */
    day: (iso, usual) => /^\d{4}-\d{2}-\d{2}$/.test(iso ?? '') ? words(Date.parse(iso + 'T00:00:00Z'), false, usual) : 'an unknown day',
    dayOf: ms => words(date(ms), false),
    when(ms) {
      if (zone) {
        const days = Math.round((today - date(ms)) / DAY);
        return days <= 0 ? `today at ${time(ms)}` : days === 1 ? `yesterday at ${time(ms)}` : `${words(date(ms), true)} at ${time(ms)} (${number(days)} days ago)`;
      }
      const minutes = Math.max(0, Math.round((now - ms) / 60_000));
      return minutes < 2 ? 'just now' : minutes < 90 ? `about ${minutes} minutes ago` : minutes < 2880 ? `about ${Math.round(minutes / 60)} hours ago`
        : `${number(Math.round(minutes / 1440))} days ago (around ${words(date(ms), false)})`;
    },
  };
}

export const monthName = month => MONTHS[month - 1];
/** [1, 2, 3, 5] is "January to March and May". The running month is "December so far". */
export function monthWords(months, running) {
  const runs = [];
  for (const month of months) {
    if (runs.at(-1)?.at(-1) === month - 1) runs.at(-1).push(month); else runs.push([month]);
  }
  const name = month => monthName(month) + (month === running ? ' so far' : '');
  return list(runs.flatMap(run => run.length < 3 ? run.map(name) : [`${name(run[0])} to ${name(run.at(-1))}`]));
}
