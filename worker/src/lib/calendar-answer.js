/** What is on the owner's calendar, answered without a model.
 *
 * One reading for every surface: the finished answer to a question
 * (calendarAnswer, for the think route) and the same words for exact days
 * (calendarRead, for the desktop tool). calendar-days.js finds the events,
 * calendar-words.js says them. What could not be seen is always said too. */
import { ownerConfidence } from './confidence.js';
import { CONNECTOR_READ_SCOPE } from './connector-read-boundary.js';
import { scopeIsUnrestricted } from './grants.js';
import { backendOf, D1 } from './store.js';
import { calendarSetting, closestWords, readCalendar } from './calendar-days.js';
import { calendarQuestion, calendarRequest, fold } from './calendar-question.js';
import { dayText, weekdayOf } from './calendar-repeat.js';
import { calendarCoverage, calendarRecord, calendarWords, capital, clockTime, DAY, HOUR, isOn, isTimed, list, MINUTE, NEWER, WEEKDAYS } from './calendar-words.js';

const LISTED = 60;
const PARTS = { morning: [0, 12], afternoon: [12, 18], evening: [17, 24] };
const FREE_HOURS = { morning: [8, 12], afternoon: [12, 18], evening: [17, 22] };
const things = count => count === 1 ? '1 thing' : count + ' things';
const quoted = text => `"${text}"`;
/** with "Dana Reyes", or that says "dentist" */
const called = (plan, who) => (plan.person ? 'with ' : 'that says ') + who;

/** "today, Monday, December 7" or "this week (Monday, December 7 to Sunday, December 13)" */
function spanText({ from, to, span, part, rest }, say) {
  if (from === to) return (rest ? 'for the rest of ' : '') + say.onDay(from) + (part ? `, in the ${part}` : '');
  const dates = `${say.date(from)} to ${say.date(to)}`;
  return span ? `${/^the (?:next|last)/.test(span) ? 'in ' : /^the rest/.test(span) ? 'for ' : ''}${span} (${dates})` : 'from ' + dates;
}

/** Named events over a wide stretch: the exact name when an event has it,
 * otherwise the ones with a name that begins like it. */
async function findNamed(env, setting, words, { from, to }) {
  const read = async (first, last) => {
    const reading = await readCalendar(env, setting, { from: first, to: last, words });
    const best = Math.max(0, ...reading.events.map(event => event.level));
    return { ...reading, from: first, to: last, events: reading.events.filter(event => event.level === best) };
  };
  const near = await read(Math.min(from, setting.today - 400), Math.max(to, setting.today + 800));
  if (near.events.length) return near;
  const older = await read(near.from - 7300, near.from - 1);
  // Only for a name that is nowhere yet: "every event saved here" has to be true.
  return older.events.length ? { ...older, to: near.to } : { ...await read(near.to + 1, near.to + 7300), from: older.from };
}
/** Somebody on these events with that name, if any. */
const somebody = (words, events) => events.flatMap(event => event.people)
  .find(person => words.every(word => fold(person.name).split(/[^\p{L}\p{N}]+/u).includes(word)));
/** The name as the calendar spells it, or as the owner typed it. */
const spelled = ({ words, name }, events) => quoted(somebody(words, events)?.name ?? name);
/** Nobody of that name: one spelled almost the same, or the first name alone. */
async function closest(env, setting, plan) {
  for (const words of [await closestWords(env, plan.words), plan.person && plan.words.length > 1 ? plan.words.slice(0, 1) : null]) {
    const reading = words && await findNamed(env, setting, words, plan);
    if (reading?.events.some(event => event.level === 2)) return { reading, who: spelled({ words, name: words.map(capital).join(' ') }, reading.events) };
  }
  return null;
}
/** The events "next" or "last" is about; without a name, a stretch that grows
 * until it holds one. `note` is null when the name is nowhere. */
async function about({ env, plan, setting }, wanted, back) {
  if (plan.words.length) {
    const reading = await findNamed(env, setting, plan.words, plan);
    if (reading.events.length) return { reading, who: spelled(plan, reading.events), note: [] };
    const near = await closest(env, setting, plan);
    return near ? { ...near, note: [`I found nothing ${called(plan, quoted(plan.name))} on your calendar. The closest name there is ${near.who}.`] } : { reading, who: quoted(plan.name), note: null };
  }
  let reading;
  for (const days of [14, 120, 400]) {
    const { today } = setting, stretch = back ? { from: today - days, to: today } : { from: today, to: Math.max(today, plan.from) + days };
    reading = { ...await readCalendar(env, setting, stretch), ...stretch };
    if (reading.events.some(event => isOn(event) && isTimed(event) && wanted(event))) break;
  }
  return { reading, who: null, note: [] };
}
const PLANNED = 'Your calendar shows what was planned, not if it took place.';
/** Where a call or a visit that is not on the calendar can still be found. */
const elsewhere = who => `For saved calls and notes, ask about your last call with ${who.slice(1, -1)}.`;
const nowhere = ({ plan, setting, say }, reading) => plan.asked && (plan.soft || plan.kind === 'last') ? null : {
  text: [`I found nothing ${called(plan, quoted(plan.name))} on your calendar. I looked at every event saved here.`,
    `If it was only agreed in a mail or a text message, ask what your messages say about ${quoted(plan.name)}.`],
  limits: calendarCoverage(setting, say, { ...reading, to: setting.today }), events: [], reading };

/** "It is 12:45 PM now, so the next one is ..." */
function nowText({ plan, setting: { now, today }, say }, events) {
  const day = plan.from === plan.to ? today : null;
  const live = events.filter(event => isOn(event) && isTimed(event)), next = live.find(event => event.from > now);
  const running = live.filter(event => event.from <= now && event.to > now).map(event => `${say.title(event)} is on until ${say.until(event)}`);
  const left = next && next.first <= plan.to, start = `It is ${say.now} now` + (running.length ? `: ${list(running)}` : '');
  if (left && !running.length) return `${start}, so the next one is ${say.brief(next, day)}.`;
  return `${start}.${left ? '' : ` Nothing else is left ${plan.to === today ? 'today' : 'in these days'}.`}${next ? ` The next one is ${say.brief(next, day)}.` : ''}`;
}

async function daysReply(context) {
  const { env, plan, setting, say } = context, { from, to } = plan, { today, now, clock } = setting, when = spanText(plan, say);
  const window = PARTS[plan.part]?.map(hour => hour === 24 ? clock.instant(from + 1) : clock.instant(from, hour * HOUR));
  const inside = event => event.last >= from && event.first <= to && (!isTimed(event) ||
    (!window || event.from < window[1] && (event.to > window[0] || event.from >= window[0])) && (!plan.rest || event.to > now));
  const heading = (count, what = '') => `You ${to < today ? 'had' : 'have'} ${count ? things(count) : 'nothing'}${what} on your calendar ${when}${count ? ':' : '.'}`;
  let lead = [];
  if (plan.words.length) {
    const { reading: found, who, note } = await about(context), events = found.events.filter(inside), what = ' ' + called(plan, who);
    // "What is happening with my loan this week": without such an event then, and nobody
    // of that name on the calendar, another record knows better.
    if (plan.soft && plan.asked && (note?.length || !events.length && !somebody(plan.words, found.events))) return null;
    if (events.length) return dayList(context, events, found, [...note, heading(events.filter(isOn).length, what)]);
    const on = found.events.filter(isOn), next = on.find(event => event.first > to && event.first >= today), last = on.findLast(event => event.last < from && event.first <= today);
    lead = [...note ?? [], heading(0, what) + (next ? ` The next one is ${say.brief(next)}.` : '') + (last ? ` The last one was ${say.brief(last)}.` : ''),
      ...(plan.person && to < today ? [elsewhere(who)] : [])];
    if (to - from > 7) return { text: lead, limits: calendarCoverage(setting, say, { ...found, from, to }), events: [], reading: found };
  }
  // A little further than asked, so that a day with nothing left can name the next one.
  const reading = await readCalendar(env, setting, { from, to: today >= from && today <= to ? Math.max(to, today + 7) : to });
  const events = reading.events.filter(inside), count = events.filter(isOn).length;
  return dayList(context, events, reading, plan.words.length ? [...lead, ...(count ? ['', 'What is on your calendar then:'] : [])] : [heading(count)]);
}

function dayList(context, events, reading, lines) {
  const { plan, setting, say } = context, { from, to } = plan, one = from === to, first = event => Math.max(from, event.first);
  // Whole days first, also the ones that began earlier; then by time.
  const all = events.filter(isOn).sort((a, b) => first(a) - first(b) || isTimed(a) - isTimed(b) || (a.from ?? 0) - (b.from ?? 0));
  const full = one || all.length <= 20, clashes = say.overlaps(all, one ? from : null);
  let shown = all, next = null;
  if (all.length > LISTED) {
    // Whole days only, so that no day looks finished when it is not.
    const cut = first(all[LISTED]), whole = all.filter(event => first(event) < cut);
    [shown, next] = whole.length ? [whole, cut] : [all.slice(0, LISTED), null];
  }
  if (plan.clash) lines.unshift(...(clashes.length ? clashes : [`Nothing on your calendar ${spanText(plan, say)} is at the same time as something else.`]), '');
  for (const day of new Set(shown.map(first))) {
    if (!one) lines.push('', `${say.near(day) ? capital(say.near(day)) + ', ' : ''}${say.date(day)}`);
    for (const event of shown.filter(item => first(item) === day)) lines.push(say.line(event, day, full));
  }
  if (all.length > shown.length) lines.push('', next === null ? `There are ${all.length - shown.length} more that day.`
    : `There are ${all.length - shown.length} more from ${say.date(next)} on. Ask about those days to see them.`);
  if (!full && shown.some(event => event.people.length || event.where)) lines.push('', 'This list is long, so names and places are left out. Ask about one day to see them.');
  const empty = Array.from({ length: to - from + 1 }, (_, i) => from + i).filter(day => !all.some(event => event.first <= day && event.last >= day));
  if (all.length && empty.length && to - from < 7 && !one && !plan.words.length) lines.push('', `Nothing on ${list(empty.map(day => WEEKDAYS[weekdayOf(day)]), 'or')}.`);
  const today = setting.today >= from && setting.today <= to && !plan.words.length;
  const more = [...(today && all.length ? [nowText(context, reading.events)] : today && reading.events.some(event => isOn(event) && isTimed(event) && event.first > to)
    ? [`It is ${say.now} now. The next one is ${say.brief(reading.events.find(event => isOn(event) && isTimed(event) && event.first > to))}.`] : []),
  ...(to - from < 14 && !plan.clash ? clashes : []), ...say.off(events, one ? from : null),
  // "Did I meet Dana last week"
  ...(plan.person && all.length && to < setting.today ? [PLANNED] : [])];
  return { text: [...lines, ...(more.length ? ['', ...more] : [])], limits: calendarCoverage(setting, say, { ...reading, events: shown, from, to }),
    events: [...shown, ...events.filter(event => !isOn(event))], reading, next };
}

/** `Your next one with "Dana" is "Budget review" on Thursday, December 10 (in 3 days), from 2:00 PM to 3:00 PM (...)` */
const sentence = (say, lead, event) => `${lead} ${say.title(event)} ${say.onDay(event.first)}${say.near(event.first) ? '' : say.away(event.first)}, ` +
  `${isTimed(event) && event.to > event.from ? 'from ' : isTimed(event) ? 'at ' : ''}${say.hours(event)}${say.details(event)}.`;

async function nextReply(context) {
  const { plan, setting, say } = context, { today, now } = setting, start = Math.max(today, plan.from), named = plan.words.length > 0;
  const coming = event => isTimed(event) ? event.from > now && event.first >= start : event.last >= start;
  const { reading, who, note } = await about(context, coming, false);
  if (!note) return nowhere(context, reading);
  const all = reading.events.filter(isOn), ahead = all.filter(coming), timed = ahead.filter(isTimed), [event, ...later] = named || !timed.length ? ahead : timed;
  const running = all.filter(item => isTimed(item) && item.from <= now && item.to > now), last = named && all.findLast(item => !coming(item) && !running.includes(item));
  const before = item => coming(item) && (!event || item.first < event.first || item.first === event.first && (item.from ?? 0) <= (event.from ?? 0));
  const after = later.slice(0, named ? 2 : 1).map(item => say.brief(item)), off = reading.events.filter(item => !isOn(item) && before(item) && (named || item.first === today));
  return { reading, events: [...running, ...(event ? [event] : []), ...later.slice(0, 2), ...off], text: [...note,
    event ? sentence(say, !named ? 'The next thing on your calendar is' : plan.person ? `Your next one with ${who} is` : 'Your next one is', event)
      : named ? `Nothing ${called(plan, who)} is coming up on your calendar.` : `Nothing is coming up on your calendar. I looked up to ${say.date(reading.to)}.`,
    `It is ${say.now} now${running.length ? `: ${list(running.map(item => `${say.title(item)} is on until ${say.until(item)}`))}` : ''}.`,
    ...(after.length ? [`After that: ${list(after)}.`] : []), ...(last ? [`The last one was ${say.brief(last)}.`] : []), ...say.off(off)],
  limits: calendarCoverage(setting, say, { ...reading, events: [event, ...later.slice(0, 2)].filter(Boolean), from: today, to: event?.first ?? today }) };
}

async function lastReply(context) {
  const { plan, setting, say } = context, { today, now } = setting, named = plan.words.length > 0;
  const gone = event => isTimed(event) ? event.from <= now : event.first < today;
  const { reading, who, note } = await about(context, gone, true);
  if (!note) return nowhere(context, reading);
  const all = reading.events.filter(isOn), past = all.filter(gone).reverse(), timed = past.filter(isTimed), [event, ...earlier] = named || !timed.length ? past : timed;
  // Nothing planned with that name before now: a saved call or note can still know it.
  if (!event && named && plan.asked) return null;
  const before = earlier.slice(0, named ? 2 : 1).map(item => say.brief(item)), next = named && all.find(item => !gone(item));
  return { reading, events: [event, ...earlier.slice(0, 2)].filter(Boolean), text: [...note,
    event ? sentence(say, !named ? 'The last thing on your calendar was' : plan.person ? `Your last one with ${who} was` : 'Your last one was', event)
      : named ? `Nothing ${called(plan, who)} was on your calendar before now.` : `Nothing was on your calendar before now. I looked back to ${say.date(reading.from)}.`,
    ...(event ? [PLANNED + (named && plan.person ? ' ' + elsewhere(who) : '')] : []),
    ...(before.length ? [`Before that: ${list(before)}.`] : []), ...(next ? [`The next one is ${say.brief(next)}.`] : [])],
  limits: calendarCoverage(setting, say, { ...reading, events: event ? [event] : [], from: event?.first ?? reading.from, to: today }) };
}

/** Stretches of at least half an hour between `open` and `close` with nothing in them. */
function gapsBetween(events, open, close) {
  const gaps = [];
  let start = open;
  for (const event of events) {
    if (Math.min(event.from, close) - start >= 30 * MINUTE) gaps.push([start, Math.min(event.from, close)]);
    start = Math.max(start, event.to);
  }
  return close - start >= 30 * MINUTE ? [...gaps, [start, close]] : gaps;
}

async function freeReply({ env, plan, setting, say }) {
  const { clock, today, now } = setting, { from } = plan, one = from === plan.to, to = Math.min(plan.to, from + 13);
  const reading = await readCalendar(env, setting, { from, to }), used = [], lines = [];
  const instant = (day, time) => time >= DAY ? clock.instant(day + 1) : clock.instant(day, time);
  const gapText = gaps => 'free ' + list(gaps.map(([start, end]) => `${start === now ? 'from now' : 'from ' + say.time(start)} to ${say.time(end).replace('12:00 AM', 'midnight')}`));
  const [open, close] = FREE_HOURS[plan.part] ?? [8, 18], hours = `${clockTime(open * HOUR)} to ${clockTime(close * HOUR)}`;
  const asked = plan.at === null ? '' : plan.until === null ? 'at ' + clockTime(plan.at) : plan.at === 0 ? 'before ' + clockTime(plan.until)
    : plan.until >= DAY ? 'after ' + clockTime(plan.at) : `from ${clockTime(plan.at)} to ${clockTime(plan.until)}`;
  if (!one) lines.push(`When you look free ${spanText(plan, say)}, ${asked || 'from ' + hours}:`);
  for (let day = from; day <= to; day++) {
    const events = reading.events.filter(event => isOn(event) && event.first <= day && event.last >= day), timed = events.filter(isTimed), whole = events.filter(event => !isTimed(event));
    const start = plan.at === null ? Math.max(instant(day, open * HOUR), day === today ? now : 0) : instant(day, plan.at);
    const end = plan.at === null ? instant(day, close * HOUR) : plan.until === null ? start + HOUR : instant(day, plan.until);
    const during = timed.filter(event => event.from < end && (event.to > start || event.from === start)), over = end <= now, here = capital(say.onDay(day));
    const withHours = event => `${say.title(event)} (${say.hours(event, day)})`;
    used.push(...events);
    const listed = events.filter(event => !plan.part || !isTimed(event) || during.includes(event));
    let state, said = [];
    if (plan.at === null) {
      const gaps = gapsBetween(during, start, end), over = start >= end;
      state = one ? over ? `it is already ${say.now}, and I look at ${hours}` : !during.length ? `nothing is on your calendar from ${start === now ? `now to ${clockTime(close * HOUR)}` : hours}, so you look free`
        : (gaps.length ? 'you look ' + gapText(gaps) : 'you have no free half hour') + `. I looked at ${hours}`
        : over ? 'this day is over' : !during.length ? 'free' + (start === now ? ' from now on' : '') : gaps.length ? gapText(gaps) : 'no free half hour';
    } else {
      // Something that starts later in the hour does not take the asked moment itself.
      const taken = plan.until === null ? during.filter(event => event.from <= start) : during;
      said = taken.length ? taken : during.slice(0, 1);
      const gaps = plan.until === null || over ? [] : gapsBetween(during, Math.max(start, now), end);
      state = taken.length ? `you ${over ? 'had' : 'have'} ${list(taken.map(withHours))}${over ? '' : gaps.length ? `. You look ${gapText(gaps)}` : one ? ', so you are not free then' : ''}`
        : during.length ? `${one ? 'nothing is on your calendar' : 'free'} until ${say.time(during[0].from)}, when ${say.title(during[0])} starts`
          : over ? 'nothing was on your calendar' : one ? 'nothing is on your calendar, so you look free' : 'free';
    }
    if (!one) { lines.push(`- ${capital(`${say.near(day) ? say.near(day) + ', ' : ''}${say.date(day)}`)}: ${state}${whole.length ? ` (all day: ${list(whole.map(say.title))})` : ''}.`); continue; }
    lines.push(`${here}${asked && ', ' + asked}, ${state}.${over && day === today && plan.at !== null ? ` It is ${say.now} now, so that time is over.` : ''}`);
    if (plan.at === null) { lines.push(...listed.map(event => say.line(event, day))); continue; }
    if (whole.length) lines.push(`All day: ${list(whole.map(say.title))}.`);
    const before = timed.findLast(event => event.to <= start && !during.includes(event)), after = timed.find(event => event.from > start && !said.includes(event));
    if (before) lines.push(`Before that: ${withHours(before)}.`);
    if (after) lines.push(`After that: ${withHours(after)}.`);
    lines.push(...say.off(reading.events.filter(event => isTimed(event) && event.from < end && event.to > start), day));
  }
  if (plan.to > to) lines.push(`These are the first two weeks. Ask about ${say.date(to + 1)} or later to see more.`);
  return { text: lines, limits: calendarCoverage(setting, say, { ...reading, events: used, from, to }), events: [...new Set(used)], reading };
}

/** Outlook is loaded as a stretch of days. Outside of it, "nothing" would be a guess. */
const unseen = ({ calendars }, { from, to }) => calendars.every(({ reach }) => reach && (from > reach.to || to < reach.from));

/** No saved event at all: which calendar is missing, or still on its way. */
function noEvents({ calendars }) {
  const waiting = calendars.find(calendar => calendar.loadedAt === null);
  if (!calendars.length) return 'No calendar is saved in your Brain yet, so I cannot see what is planned. Once your Google or Outlook calendar is connected and loaded, I can answer this.';
  return waiting ? `Your ${waiting.outlook ? 'Outlook' : 'Google'} calendar is connected, but no event has been saved from it yet. The first load may still be running. Please ask again a little later.` : null;
}

async function reply(env, plan, setting) {
  const missing = setting.events ? null : noEvents(setting);
  if (missing) return { text: [missing], limits: [], events: [], missing: true };
  const say = calendarWords(setting), read = async asked => {
    const found = await ({ days: daysReply, next: nextReply, last: lastReply, free: freeReply })[plan.kind]({ env, plan: asked, setting, say });
    const blank = found && !found.events.length && !plan.words.length && (plan.kind === 'days' || plan.kind === 'free') && unseen(setting, asked);
    return blank ? { ...found, text: [`I cannot see your calendar ${spanText(asked, say)}${asked.to < setting.today ? '' : ' yet'}.`] } : found;
  };
  const found = await read(plan);
  if (!plan.nearer) return found;
  // Some people say "next Thursday" for the coming one. A wrong guess would be a wrong day.
  const other = await read({ ...plan, from: plan.nearer, to: plan.nearer }), name = WEEKDAYS[weekdayOf(plan.from)];
  return { ...found, text: [`"Next ${name}" can mean two days, so here are both.`, '', ...other.text, '', ...found.text],
    limits: [...new Set([...other.limits, ...found.limits])], events: [...other.events, ...found.events] };
}
const written = found => [...found.text, ...new Map(found.events.filter(e => e.notes).map(e =>
  [e.ref, 'Notes for "' + e.title + '": ' + e.notes])).values(), '', ...found.limits].join('\n').replace(/\n{3,}/g, '\n\n').trim();

/** A finished answer to a question about the owner's own calendar, or null when
 * the question is not one, or when another record could know better. */
export async function calendarAnswer(env, question, { zone = null, now = Date.now() } = {}) {
  const owner = env.BRAIN_OWNER;
  if (!calendarQuestion(question, Math.floor(now / DAY), owner)) return null;
  const setting = await calendarSetting(env, { zone, now }), plan = calendarQuestion(question, setting.today, owner);
  if (!plan || !setting.events && (plan.soft || plan.kind === 'next' || plan.kind === 'last')) return null;
  const found = await reply(env, { ...plan, asked: true }, setting);
  if (!found) return null;
  const answer = written(found), loaded = setting.calendars.filter(calendar => calendar.loadedAt !== null);
  // Complete when the load time is all that had to be said about it.
  const complete = found.limits.length === 1 && found.limits[0].endsWith(NEWER) && !found.events.some(event => event.unsure);
  // The calendar holds what was planned. It cannot know a newer wish in a mail or a text ("can we move the kickoff to the 12th").
  const ahead = plan.words.length > 0 && found.events.find(event => isOn(event) && event.last >= setting.today);
  const citations = loaded.map((calendar, i) => ({ n: i + 1, title: calendar.outlook ? 'Outlook calendar' : 'Google calendar', source: calendar.name,
    ts: calendar.timeKnown ? new Date(calendar.loadedAt).toISOString() : null, date_reliable: calendar.timeKnown, text_source: 'native', text_reliable: true, lineage: { status: 'known', derived: false } }));
  return { mode: 'think', answer, citations, gaps: [], calendar: calendarRecord(setting, plan, found, LISTED),
    results: found.events.slice(0, 40).map(event => ({ chunk_uid: event.ref, doc_uid: event.ref, title: event.title, source: event.source, ts: dayText(event.first), snippet: [event.title, event.notes].filter(Boolean).join('\n') })),
    evidence_gate: { supported: true, complete, evidence: citations.map(citation => citation.n) },
    // The limits already stand in the answer, so they are not said twice.
    confidence: ownerConfidence({ percent: complete ? 95 : 70, basis: [answer.split('\n').find(line => /last loaded/i.test(line)) ?? answer.split('\n')[0]], missing: [] }),
    ...(ahead ? { also_search: ahead.title.replace(/[\p{C}"<>[\]\s]+/gu, ' ').trim().slice(0, 100) } : {}),
    answer_contract: { version: 1, kind: 'calendar' } };
}

// Put the same evidence limits on both owner-facing paths, including an
// empty or still-loading calendar. Keep the actual load times beside the list.
function calendarReading(text) {
  return text + '\n\nCoverage: Saved calendar entries only.' +
    '\nMissing or counted twice: Changes since the last load can be missing. A meeting on the calendar may not have taken place.' +
    '\nEstimates: None.' +
    '\nHow to check: Open the same day in your calendar and check the latest invitations and cancellations.';
}

/** The same for the think route. Only the owner with nothing narrowed gets it: a
 * shared login, a limited connection or a filter keeps the ordinary reading,
 * and so does a question the calendar could not be read for. */
export async function calendarThink(env, question, { access, grantScope, scopePrincipalKind, filters }) {
  const narrowed = Object.entries(filters).some(([key, value]) => key !== 'source' || !/^(?:google[-_])?calendar$|^outlook-calendar$/i.test(value));
  if (access || scopePrincipalKind !== 'owner' || !scopeIsUnrestricted(grantScope) || env[CONNECTOR_READ_SCOPE] || narrowed || backendOf(env) !== D1) return null;
  try {
    const result = await calendarAnswer(env, question);
    return result && { ...result, answer: calendarReading(result.answer) };
  } catch { return null; }
}

/** The same words for exact days, as the desktop tool asks for them. The route
 * must already have proven the owner's own key. */
export async function calendarRead(env, args, { now = Date.now() } = {}) {
  const setting = await calendarSetting(env, { zone: args?.time_zone ?? null, now }), { error, plan } = calendarRequest(args, setting.today);
  if (error) return { status: 400, body: { error } };
  const found = await reply(env, plan, setting);
  return { status: 200, body: { answer: calendarReading(written(found)), calendar: calendarRecord(setting, plan, found, LISTED) } };
}
