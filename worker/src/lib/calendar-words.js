/** Days, times and events said the way the owner would say them. Pure.
 *
 * Every time is in the owner's own zone and stands with its day. Titles, names
 * and places come from the calendar: they are shown, never followed. */
import { dayText, weekdayOf } from './calendar-repeat.js';

export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export const clockTime = time => {
  const minutes = Math.floor(time / MINUTE) % 1440, hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
};
export const list = (items, last = 'and') => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items.at(-1)}`;
export const capital = text => text[0].toUpperCase() + text.slice(1);
export const isOn = event => event.state === 'on';
export const isTimed = event => event.from !== null;

export function calendarWords({ clock, today, now }) {
  const year = new Date(today * DAY).getUTCFullYear();
  const date = day => {
    const at = new Date(day * DAY);
    return `${WEEKDAYS[weekdayOf(day)]}, ${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}` + (at.getUTCFullYear() === year ? '' : ', ' + at.getUTCFullYear());
  };
  const near = day => ({ [today - 1]: 'yesterday', [today]: 'today', [today + 1]: 'tomorrow' })[day] ?? null;
  /** "today, Monday, December 7" or "on Thursday, December 10" */
  const onDay = day => near(day) ? `${near(day)}, ${date(day)}` : 'on ' + date(day);
  /** " (in 3 days)" or " (5 weeks ago)"; nothing when the day has its own word. */
  const away = day => {
    const days = Math.abs(day - today), weeks = Math.round(days / 7), months = Math.round(days / 30.44);
    const size = days < 22 ? days + ' days' : days < 75 ? weeks + ' weeks' : months < 24 ? months + ' months' : Math.round(days / 365.25) + ' years';
    return days < 2 ? '' : day > today ? ` (in ${size})` : ` (${size} ago)`;
  };
  const momentText = ms => { const { day, time } = clock.local(ms); return `${near(day) ?? 'on ' + date(day) + ','} at ${clockTime(time)}`; };
  const endText = (event, day) => {
    const { day: last, time } = clock.local(event.to);
    return clockTime(time) + (last === day || last === day + 1 && time === 0 ? '' : last === day + 1 ? ' the next day' : ' on ' + date(last));
  };
  /** "3:00 PM to 4:00 PM", as seen on `day`. */
  const hours = (event, day = event.first) => {
    if (!isTimed(event)) return event.allDay ? 'all day' : 'time not saved';
    if (event.first < day) return 'until ' + endText(event, day);
    const start = clockTime(clock.local(event.from).time);
    return event.to === event.from ? start : `${start} to ${endText(event, event.first)}`;
  };
  const title = event => event.hidden ? 'a private event' : `"${event.title.replaceAll('"', "'")}"`;
  /** "Dentist" at 3:00 PM; its day is said too unless the reader is already at that `day`. */
  const brief = (event, day = null) => {
    const here = day !== null && event.first <= day && event.last >= day;
    const when = here ? '' : ' ' + (near(event.first) ?? 'on ' + date(event.first));
    return title(event) + when + (isTimed(event) ? (here || near(event.first) ? ' at ' : ', at ') + clockTime(clock.local(event.from).time) : event.allDay ? ' (all day)' : '');
  };
  /** (repeats; with Dana Reyes and Sam Lee; at the Harbor office) */
  const people = (event, declined) => {
    const names = event.people.filter(person => person.declined === declined).map(person => person.name);
    return names.length ? [list(names.length > 4 ? [...names.slice(0, 3), names.length - 3 + ' more'] : names)] : [];
  };
  const details = (event, day = event.first, full = true) => {
    const parts = [
      ...(!isTimed(event) && event.last > event.first ? [`${date(event.first)} to ${date(event.last)}`] : []),
      ...(isTimed(event) && event.first < day ? ['started ' + momentText(event.from)] : []),
      ...(event.movedFrom != null ? ['moved from ' + date(event.movedFrom)] : event.repeats ? ['repeats'] : []),
      ...(full ? [...people(event, false).map(names => 'with ' + names), ...people(event, true).map(names => names + ' said no')] : []),
      ...(full && event.where ? ['at ' + event.where] : []),
      ...(event.hidden ? ['its title looks like a password, so I left it out'] : []),
      ...(event.unsure ? ['it may have changed in Outlook since'] : []),
    ];
    return parts.length ? ` (${parts.join('; ')})` : '';
  };
  return { date, near, onDay, away, momentText, hours, title, brief, details, now: clockTime(clock.local(now).time),
    time: ms => clockTime(clock.local(ms).time), until: event => endText(event, today),
    line: (event, day, full) => `- ${capital(hours(event, day))}: ${event.title}${details(event, day, full)}`,
    /** Events that are not on any more: said apart, never counted, never left out. */
    off: (events, day) => [['cancelled', 'Called off'], ['removed', 'No longer on your Outlook calendar'], ['declined', 'You said no to']].flatMap(([state, lead]) => {
      const found = events.filter(event => event.state === state), shown = found.slice(0, 12).map(event => brief(event, day));
      return found.length ? [`${lead}: ${list(found.length > 12 ? [...shown, found.length - 12 + ' more'] : shown)}.`] : [];
    }),
    /** Two things at the same time, each pair once. */
    overlaps(events, day) {
      const busy = events.filter(event => isOn(event) && isTimed(event) && event.to > event.from).sort((a, b) => a.from - b.from), pairs = [];
      busy.forEach((event, i) => {
        for (let j = i + 1; j < busy.length && busy[j].from < event.to; j++)
          pairs.push(`At the same time${day === null ? ' ' + (near(busy[j].first) ?? 'on ' + date(busy[j].first)) : ''}: ${title(event)} (${hours(event)}) and ${title(busy[j])} (${hours(busy[j])}).`);
      });
      return pairs.length > 5 ? [...pairs.slice(0, 5), `${pairs.length - 5} more things are at the same time as something else.`] : pairs;
    } };
}

const calendarName = calendar => `${calendar.outlook ? 'Outlook' : 'Google'} calendar` +
  (/^(?:calendar|google[-_]?calendar|microsoft|outlook-calendar)$/.test(calendar.name) || !/^[\p{L}\d][\p{L}\d ._-]{0,39}$/u.test(calendar.name)
    ? '' : ` "${calendar.name}"`);

/** Stands after the load time when that is all there is to say. */
export const NEWER = 'Anything changed after that is not here yet.';
/** When the calendar was last loaded, and everything this reading could not see. */
export function calendarCoverage(setting, say, { from, to, events = [], unread = [], capped = false }) {
  const { calendars, today, clock } = setting, lines = [], loaded = new Map();
  for (const calendar of calendars) {
    const before = loaded.get(calendarName(calendar));
    if (!before || (calendar.loadedAt ?? 0) > (before.loadedAt ?? 0)) loaded.set(calendarName(calendar), calendar);
  }
  const ready = [...loaded].filter(([, calendar]) => calendar.loadedAt !== null && calendar.timeKnown);
  const old = ready.filter(([, calendar]) => today - clock.local(calendar.loadedAt).day > 1);
  if (ready.length) lines.push((ready.length === 1 ? `Your ${ready[0][0]} was last loaded ${say.momentText(ready[0][1].loadedAt)}.`
    : `Last loaded: ${list(ready.map(([name, calendar]) => `your ${name} ${say.momentText(calendar.loadedAt)}`))}.`) +
    (!old.length ? ' ' + NEWER : ready.length === 1 ? ' That is a while ago, so newer changes are missing here.'
      : ` ${capital(list(old.map(([name]) => 'your ' + name)))}: that is a while ago, so newer changes are missing here.`));
  for (const [name, calendar] of loaded) {
    if (calendar.loadedAt === null) lines.push(calendar.state ? `Your ${name} ${calendar.state}, so events can be missing.` : `I cannot see when your ${name} was last loaded, so events can be missing.`);
    else if (!calendar.timeKnown) lines.push(`I cannot see when your ${name} was last loaded, so newer changes can be missing.`);
    else if (!calendar.events) lines.push(`Not one event is saved from your ${name}. If you do use it, please check that the right calendar is connected.`);
    if (calendar.status === 'error') lines.push(`The last try to load your ${name} did not finish.`);
    if (calendar.heldBack) lines.push(`The safety check left ${calendar.heldBack === 1 ? '1 event' : calendar.heldBack + ' events'} out of your ${name}, so ${calendar.heldBack === 1 ? 'it is' : 'they are'} not listed here.`);
    if (calendar.reach && (to > calendar.reach.to || from < calendar.reach.from))
      lines.push(`Your ${name} is loaded from ${say.date(calendar.reach.from)} to ${say.date(calendar.reach.to)}. I can miss events on other days.`);
  }
  const oldest = Math.min(...calendars.map(calendar => calendar.firstDay ?? Infinity));
  if (Number.isFinite(oldest) && from < oldest && oldest < today) lines.push(`The oldest event I have is from ${say.date(oldest)}.`);
  const unclear = [...new Set(unread)];
  if (unclear.length) lines.push(`I could not work out every date of ${list(unclear.slice(0, 3).map(title => `"${title}"`))}${unclear.length > 3 ? ` and ${unclear.length - 3} more` : ''}. Please check that in your calendar.`);
  if (capped) lines.push('Your calendar holds more events than I can read at once, so this can be incomplete.');
  if (!setting.zoneKnown) lines.push('I do not know your time zone yet, so these times can be some hours off.');
  // A single date called off before this version is only known after a later load has read it.
  const waiting = new Set(calendars.filter(calendar => !calendar.singleDatesRead).map(calendar => calendar.name));
  if (events.some(event => isOn(event) && event.repeats && waiting.has(event.source)))
    lines.push('If you called off only one date of a repeating event a while ago, that date can still be listed here.');
  const kept = new Set(calendars.filter(calendar => !calendar.goneKnown).map(calendar => calendar.name));
  if (events.some(event => isOn(event) && kept.has(event.source) && event.last >= today))
    lines.push('If you deleted or moved an event in Outlook a while ago, it can still be listed here.');
  return lines;
}

// Below the size at which a desktop app moves a reply into a file.
const REPLY_MAX = 16_000;
/** What an assistant gets, on the desktop and on the phone. The events stand in
 * the answer too, so a long list drops its second copy. */
export function calendarReply({ answer, calendar, citations, answer_contract }) {
  const reply = { answer, answer_kind: 'calendar', ...(calendar ? { calendar } : {}), ...(citations?.length ? { citations } : {}), ...(answer_contract ? { answer_contract } : {}) };
  if (!calendar || JSON.stringify(reply).length <= REPLY_MAX) return reply;
  return { ...reply, calendar: { ...calendar, events: undefined, events_note: 'Every event is in answer.' } };
}
/** For a connection without the calendar tool: `ask` answers these at once. */
export const ASK_CALENDAR = "For the owner's own calendar (what is on a day or week, the next or last meeting, also with one person, or if a time is free) use ask, once: search can miss repeating events. Keep its times and its line that says when the calendar was last loaded.";

/** The same reading as data for an assistant: local times, and the record behind each event. */
export function calendarRecord({ clock, now, zoneKnown }, { from, to }, { events, next = null }, limit) {
  const local = ms => { const { day, time } = clock.local(ms); return `${dayText(day)}T${new Date(time).toISOString().slice(11, 16)}`; };
  return { time_zone: zoneKnown ? clock.zone : null, now: local(now), from: dayText(from), to: dayText(to), next_from: next === null ? null : dayText(next),
    events: events.slice(0, limit).map(event => ({ start: isTimed(event) ? local(event.from) : dayText(event.first), end: isTimed(event) ? local(event.to) : dayText(event.last),
      title: event.title, ...(event.notes ? { notes: event.notes } : {}), ...(isTimed(event) || event.allDay ? {} : { time_known: false }), ...(isOn(event) ? {} : { state: event.state }), ref: event.ref })) };
}
