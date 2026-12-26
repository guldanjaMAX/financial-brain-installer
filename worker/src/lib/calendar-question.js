/** Is this a question about the owner's own calendar, and about which days?
 *
 * Pure: no clock, no I/O, shared by the Worker and the desktop tools. The rule
 * is that every word has to be understood. One word that does not belong to a
 * calendar question ("what payments do I have this week") returns null and the
 * question keeps its ordinary reading. Questions about what was said in a
 * meeting, and about the last phone or video call, are not calendar questions. */

import { dayNumber } from './calendar-repeat.js';

/** Accents, capitals and apostrophes never decide whether a word matches. */
export const fold = text => String(text ?? '').normalize('NFD').replace(/[\p{M}'’`]/gu, '').toLowerCase();

/** How many letters differ (two swapped letters count once), up to `limit`. */
export function letterDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before = [], above = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(row[j - 1] + 1, above[j] + 1, above[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    if (Math.min(...row) > limit) return limit + 1;
    before = above;
    above = row;
  }
  return above[b.length];
}

const set = text => new Set(text.trim().split(/\s+/));
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const NUMBERS = { a: 1, one: 1, two: 2, couple: 2, three: 3, few: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const SHORT = { mtg: 'meeting', mtgs: 'meetings', appt: 'appointment', appts: 'appointments', apt: 'appointment', cal: 'calendar', sched: 'schedule',
  tmrw: 'tomorrow', tmr: 'tomorrow', tmw: 'tomorrow', '2moro': 'tomorrow', '2day': 'today', wensday: 'wednesday', weds: 'wednesday', w: 'with',
  u: 'you', r: 'are', wat: 'what', wats: 'whats', wen: 'when', nxt: 'next', wk: 'week', wknd: 'weekend', nite: 'night', tonite: 'tonight', lunchtime: 'lunch', pls: 'please',
  lunches: 'lunch', dinners: 'dinner', parties: 'party', visits: 'visit', classes: 'class', lessons: 'lesson', interviews: 'interview', webinars: 'webinar', conferences: 'conference', workshops: 'workshop', trainings: 'training', '1on1': 'meeting', canceled: 'cancelled' };
// Long enough that a small slip can only mean this word.
const SPELLED = ['calendar', 'schedule', 'meeting', 'meetings', 'appointment', 'appointments', 'tomorrow', 'yesterday', 'available', 'availability', ...DAYS];
const KNOWN = set(`scheduled schedules scheduling scheduler reschedule rescheduled calendars calendly meetup meets greeting greetings seating heating disappointment
  mending melting settings feelings meanings avoidable sundry holiday holidays`);

const CALENDAR = set('calendar calendars schedule agenda diary');
const EVENT = set(`meeting meetings appointment appointments call calls event events session sessions zoom zooms sync syncs booking bookings
  reservation reservations commitment commitments engagement engagements catchup`);
/** Also a word that the calendar itself will use: "when is my next lunch". */
const NAMED = set('lunch dinner breakfast coffee party visit class lesson interview webinar conference standup huddle workshop training');
const VAGUE = set('anything something nothing things thing stuff plans');
const FREE = set('free available availability busy open booked clear gap gaps opening openings slot slots');
const CLASH = /\b(?:conflicts?|conflicting|double booked|overlap(?:s|ping)?|clash(?:es|ing)?)\b/g;
const MEET = set('meet meeting met see seeing saw seen visit visiting');
const TALK = set('talk talking talked speak speaking spoke call calling called');
/** "Did we meet our goal this month" is about none of our meetings. */
const MEASURE = set(`goal goals target targets budget budgets quota quotas deadline deadlines requirement requirements minimum minimums deductible need needs
  expectation expectations standard standards criteria obligation obligations threshold thresholds covenant covenants projection projections forecast forecasts
  numbers demand conditions terms`);
const NAMING = set('with about regarding named called titled');
const NAME_ENDS = set(`on at from in for next last again with about or still cancelled moved declined confirmed happening scheduled booked planned coming
  start starts end ends begin after before since until till upcoming calendar schedule most latest previous recent when what where who how which`);
const TITLES = set('dr mr mrs ms prof the my our a an and both');
const NOBODY = set(`anyone anybody someone somebody everyone people who whom me us him her them it that this now
  time times date dates details attendees guests participants invitees locations names titles`);
// "The Harbor team" is on the calendar as Harbor.
const GROUP = set('team company folks guys people office group firm crew');
/** Words that change what is asked. One that was not read above is never a name. */
const TURN = set('or after before since until till by than without except not but if because unless');
const FILL = set(`what whats which when whens where wheres who whos is are was were am be do does did have has had got get i im ive me my mine we our us
  you the a an any some all every on in at for of to there theres up upcoming coming planned scheduled booked going happening doing having show tell give list much
  see look looks looking like how hows many can could please pull find out now right currently just and that this these those it its will
  would still left remaining full entire whole time times day days week weeks weekend month else exactly long start starts end ends begin cancelled
  declined moved confirmed also happen google outlook work personal next last latest previous recent most ever since been ago first earliest
  include including details hour hours spot between attendees guests participants attending invited locations location names titles everything date dates`);
/** Words that make it another kind of question, wherever they stand. */
const OTHER = /\bagenda (?:for|of) (?!§|today|tomorrow|this|next|the (?:day|week|rest)|mon|tue|wed|thu|fri|sat|sun)|\b(?:to ?do|todos?|how much(?! (?:free |open )?time)|due|discuss(?:ed)?|talk(?:ed)? about|happened|missed|(?:meetings?|calls?|events?|sessions?|conference|workshop) agendas?|decided?|notes?|summar\w*|recap|transcripts?|minutes|follow ?ups?|action items?|(?:calendar|fiscal) (?:year|quarter|month|days?)|schedule (?:[a-z]\b|k ?1|[a-z] ?\d|of\b)|remind(?:er)?s?|invoices?|payments?|payroll|e?mails?|texts?|messages?|files?|documents?|contracts?|connected|connect|loaded|synced|updated?|up to date)\b/;
/** What a meeting is about can be called anything: "a call about the contract". */
const SUBJECT = /\b(meetings?|appointments?|calls?|sessions?|events?) (?:about|regarding|called|named|titled) (?:the |my |our |a )?\S+/g;
const COMMAND = /^(?:(?:can|could|would|will) you |please |i want to |i need to |help me |lets? )*(?:schedule (?!for\b|today|tomorrow|this|next|look|on\b|§)|re ?schedule|book|add|create|make|move|cancel(?!led)|delete|remove|put|invite|set|block|send|accept|decline|change|plan|draft|write|join|start|prep|prepare)\b/;
/** "Can I see my balance", "could we see the lease" asks to be shown something. */
const SHOW = /\b(?:can|could|may) (?:i|we|you) (see|call|do|take) (?:my|our|the|all|some|any|what|how|if)\b(?! (?:google |outlook |work )?(?:calendars?|schedule|agenda|meetings?|appointments?|calls?|events?|days?|weeks?)\b)/;
const ASKING = /\b(?:whens?|what|whats|which|whos?|wheres?|hows?|is|are|am|was|were|do|does|did|have|has|had|will|can|could|should|any|my|our|next|last|first|latest|previous|recent|upcoming|coming|show|list|tell|give|see|find|pull)\b/;
/** Things a business is asked about "when is my next ..." that no calendar decides. */
const NOT_ON_CALENDAR = set(`payment bill bills paycheck deposit mortgage rent renewal loan tax taxes filing deadline delivery shipment order orders statement
  charge charges subscription refund premium lease insurance statement transaction transfer payout draw closing audit`);

const EVENTS = '(?:meetings?|appointments?|calls?|events?|sessions?|bookings?|reservations?|commitments?)';
/** The longer way an assistant can write it, brought back to the short one. */
const WORDY = [
  [new RegExp(`\\b(${EVENTS}) or (?=(?:other )?${EVENTS}\\b)`, 'g'), '$1 and '],
  [/\b(calendar|schedule) (?:entry|entries|items?|invites?)\b/g, '$1 events'],
  [new RegExp(`\\b(?:in person|virtual|online|phone|video|recurring|repeating) (?=${EVENTS}\\b)`, 'g'), ''],
  [/\bhow (?:long|much longer|much time)(?: do (?:i|we) have)? (?:until|till|before) |\bhow soon is /, 'when is '],
  // "Can I see my calendar", "let me see what I have tomorrow", "open my calendar"
  [/^(?:(?:let me|i (?:want|need|would like) to|id like to|i wanna|can i|can we|could i|could we|lets) (?:see|look at|check|view)|view|open|open up|bring up|display) (?=(?:my |our |the |whats? |when |if |whether )?(?:google |outlook |work )?(?:calendar|schedule|agenda|meetings?|appointments?|events?|day|week|i|im|is|do|am)\b)/, 'show me '],
  [/^show me (?:(?:if|whether) |(?=(?:whats?|when|where|who|how) ))/, ''],
  // "Is there room on my calendar", "how packed is my week", "do I have a busy day tomorrow", "do I have Friday off"
  [/\b(?:is there|have|got) (?:any |some |enough )?(?:room|space)\b|\bis there (?:any |some |enough )?time\b/, 'have time'],
  [/\b(?:packed|hectic|slammed|swamped)\b|\bfull$|(?<=^how )full\b/g, 'busy'], [/\bis my day (?=busy|free|open|clear)/, 'am i '],
  [/\bhave an? (?:busy|full|light|quiet) (day|week|weekend)\b(.*)$/, (_, unit, rest) => 'have time' + (rest || (unit === 'day' ? ' today' : ' this ' + unit))],
  [/\bhave (?:the |a |any )?(?:day|time) off\b/, 'have anything'], [/\bam i working\b/, 'am i doing'],
  [/\b(calendar|schedule|agenda) (?:says?|holds?|shows?|has|have)(?: (?:about|for|on))?(?= |$)/, '$1 look like for'],
  [/\b(?:can|could) (i|we) (?:take|make|do)\b/, 'can $1 do'], [/\bafter lunch\b(?! with)/, 'after 1pm'], [/\bbefore lunch\b(?! with)/, 'before noon'], [/\bafter work\b/, 'after 5pm'],
  [/\bnext\b(.*) after (?:this|that)(?: one)?$/, 'next$1'], [/ after (?:this|that)$/, ' later today'],
  // "When did Dana and I last meet" is "when did I last meet with Dana".
  [/\b(do|did|are|will|have) (?:(?:me|i) and (\S+(?: \S+)?)|(\S+(?: \S+)?) and (?:i|me)) (?=(?:last|next|meet|met|meeting|have|get|see|talk|speak)\b)(.*)$/, (_, verb, second, first, rest) => `${verb} i ${rest} with ${second ?? first}`],
  [/^(?:(?:give|show|get) me )?(?:an? |the )?(?:quick |short |brief |full )?(?:rundown|overview|breakdown) of /, ''],
  [/^(?:(?:give|show|get) me )?(?:an? |the )?(?:quick |short |brief |full )?(?:summary of|summarize) (?=(?:my |the |our |todays |tomorrows )?(?:calendar|schedule)\b)/, ''],
  [/(?<=\w )(?:include|including|with|list|show|give)(?: me)?(?: (?:all|the|their|its|each|any|full|start|starting|end|ending|events?|meetings?|and|or|times?|dates?|titles?|names?|locations?|attendees|participants|guests|invitees|people|who is attending|details|durations?))+$/, ''],
];

/** "What does Jane have today": an assistant can name the owner it asks for.
 * A name after "with" stays a name: that is somebody else. */
function firstPerson(text, owner) {
  const name = fold(owner).split(/[^\p{L}]+/u).filter(Boolean);
  const usable = name.length > 0 && name.length < 4 && name.every(word => word.length > 2 && !FILL.has(word) && !GROUP.has(word) && !TITLES.has(word) && !MONTHS.includes(word));
  const who = `(?:the (?:owner|user)${usable ? `|${name.join(' ')}|${name[0]}` : ''})`;
  return text.replace(new RegExp(`\\b(does|do|did|is|are|was|has|have|had|will|can|could|when|for) ${who}(?= |$)(?! on (?:my|the|our) )`, 'g'),
    (_, verb) => verb === 'for' ? 'for me' : ({ does: 'do', is: 'am', has: 'have' }[verb] ?? verb) + ' i')
    .replace(new RegExp(`(?<!\\b(?:with|and|meet|meeting|met|see|seeing|about|to|from|call|visit) )\\b${who}s?(?= (?:google |outlook )?(?:calendar|schedule|agenda|availability|next|last|first|upcoming|day|week|meetings?|appointments?|events?)\\b)`, 'g'), 'my');
}

function clean(question, owner) {
  const text = firstPerson(fold(question).replace(/\b(?:in )?(?:africa|america|asia|atlantic|australia|europe|pacific|us)\/[a-z_/]+(?: time(?: ?zone)?)?\b|\b(?:in )?(?:my |the )?local time(?: ?zone)?\b/g, ' ')
    .replace(/\b(?:1|one)[ -]?(?::|on)[ -]?(?:1|one)s?\b/g, 'meeting').replace(/\bcatch[ -]?ups?\b/g, 'catchup')
    .replace(/\bw\//g, 'with ').replace(/\b(a|p)\.\s?m\b\.?/g, '$1m').replace(/@/g, ' at ').replace(/\b(\d{1,2}) o ?clock\b/g, '$1:00')
    .replace(DATE_DASH, ' to ').replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2').replace(/[^\p{L}\p{N}:/\- ]+/gu, ' ').replace(/(?<!\d)[:/-]|[:/-](?!\d)/g, ' ')
    .replace(/\s+/g, ' ').trim()
    .replace(/^(?:(?:good (?:morning|afternoon|evening)|hey|hi|hello|ok|okay|so|and|um|quick question|claude|brain|please|(?:(?:can|could|would|will) you )?(?:please )?(?:check|see|find out|let me know|tell me|confirm)(?: for me)? (?:if|whether)|(?:can|could|would) you|(?:do you|i want to|id like to|let me|i need to) know|tell me|remind me|check|just) )+/, '')
    .replace(/(?: (?:please|thanks|thank you|thx|claude))+$/, ''), owner);
  const spelled = text.split(' ').map(word => {
    if (SHORT[word]) return SHORT[word];
    if (word.length < 6 || /\d/.test(word) || SPELLED.includes(word) || KNOWN.has(word)) return word;
    const near = SPELLED.map(right => ({ right, off: letterDistance(word, right, right.length > 7 ? 2 : 1) }))
      .filter(({ right, off }) => off <= (right.length > 7 ? 2 : 1)).sort((a, b) => a.off - b.off);
    return near.length && near[1]?.off !== near[0].off ? near[0].right : word.replace(/^(today|tomorrow|yesterday)s$/, '$1');
  }).join(' ');
  return WORDY.reduce((line, [wordy, short]) => line.replace(wordy, short), spelled).trim();
}

const dayOf = (year, month, date) => {
  const ms = Date.UTC(year, month, date);
  return new Date(ms).getUTCMonth() === month ? ms / 86_400_000 : null;
};

const MONTH = '(' + MONTHS.map(name => name.length > 4 ? name.slice(0, 3) + `(?:${name === 'september' ? 't(?:ember)?' : name.slice(3)})?` : name).join('|') + ')';
const WEEKDAY = '(' + DAYS.map(name => name.replace(/day$/, '')).map(stem => `${stem}day|${stem.slice(0, 3)}${({ tues: 's?', thurs: '(?:rs?)?' })[stem] ?? ''}`).join('|') + ')';
const DATE_DASH = new RegExp(`(?<=\\b(?:${MONTH}|${WEEKDAY}|\\d{1,4}|\\d{1,2}(?:st|nd|rd|th))) +[-–—] +(?=(?:${MONTH}|${WEEKDAY}|\\d{1,4})\\b)`, 'g');
const PART = '(?: (?:in the |at )?(morning|afternoon|evening|night))?';
const COUNT = '(\\d{1,2}|a|one|two|couple(?: of)?|three|few|four|five|six|seven|eight|nine|ten)';
const WEEK_SHIFT = { next: 7, following: 7, coming: 7, last: -7, past: -7 };
const counted = text => NUMBERS[text.replace(/ of$/, '')] ?? Number(text);

/** Date words, replaced by a mark, with the days they name. */
function readDates(text, today, past) {
  const at = new Date(today * 86_400_000), year = at.getUTCFullYear(), month = at.getUTCMonth();
  const weekday = (today + 4) % 7, monday = today - (weekday + 6) % 7;
  const wholeMonth = (index, span) => ({ from: dayOf(Math.floor(index / 12), index % 12, 1), to: dayOf(Math.floor((index + 1) / 12), (index + 1) % 12, 1) - 1, span });
  // "Wednesday night" is that evening.
  const single = (day, extra) => day === null ? null : { from: day, to: day, ...extra, ...(extra?.part === 'night' ? { part: 'evening' } : {}) };
  const monthOf = name => MONTHS.findIndex(full => full.startsWith(name.slice(0, 3)));
  // A date without a year is the nearest one in the direction of the question.
  const dated = (monthIndex, date, given) => {
    if (given) return dayOf(given.length === 2 ? 2000 + Number(given) : Number(given), monthIndex, date);
    const day = dayOf(year, monthIndex, date);
    if (day === null) return null;
    return past ? (day > today ? dayOf(year - 1, monthIndex, date) : day) : day < today - 60 ? dayOf(year + 1, monthIndex, date) : day;
  };
  const inWeek = (which, name) => monday + (WEEK_SHIFT[which] ?? 0) + (DAYS.findIndex(day => day.startsWith(name.slice(0, 3))) + 6) % 7;
  const coming = name => today + (DAYS.findIndex(day => day.startsWith(name.slice(0, 3))) - weekday + 7) % 7;
  // "Next week" is Monday to Sunday. "The next week" and "the past week" count from today.
  const counting = (the, which, days, words) => /coming/.test(which) || the && which === 'next' ? { from: today, to: today + days - 1, span: 'the next ' + words }
    : which === 'past' || the && which === 'last' ? { from: today - days, to: today - 1, span: 'the last ' + words } : null;
  const namedMonth = (name, y) => {
    const index = monthOf(name), near = past ? (index > month ? year - 1 : year) : index < month ? year + 1 : year;
    return wholeMonth((y ? Number(y) : near) * 12 + index);
  };
  const rules = [
    // "A week from Thursday"
    [`${COUNT} (day|week)s? from (?:(now|today)|(tomorrow)|${WEEKDAY})`, ([, count, unit, , tomorrow, name]) =>
      single((name ? coming(name) : today + (tomorrow ? 1 : 0)) + counted(count) * (unit === 'week' ? 7 : 1))],
    ['day after tomorrow', () => single(today + 2)], ['day before yesterday', () => single(today - 2)],
    ['(?:for )?(?:the )?rest of (?:the|this|my) day|later today', () => single(today, { rest: true })], ['today|(?:right )?now', () => single(today)],
    ['tonight|this (?:evening|night)', () => single(today, { part: 'evening' })],
    ['this (morning|afternoon)', ([, part]) => single(today, { part })],
    ['last (?:night|evening)', () => single(today - 1, { part: 'evening' })],
    ['tomorrow' + PART, ([, part]) => single(today + 1, { part })], ['yesterday' + PART, ([, part]) => single(today - 1, { part })],
    ['(?:the )?rest of (?:the|this|my) week|later (?:in )?this week', () => ({ from: today, to: monday + 6, rest: true, span: 'the rest of this week' })],
    ['(?:the )?week after next', () => ({ from: monday + 14, to: monday + 20 })],
    ['(?:the )?rest of (?:the|this) month', () => ({ ...wholeMonth(year * 12 + month), from: today, rest: true, span: 'the rest of this month' })],
    // "Next week Monday" and "Monday of next week" name one day of that week.
    [`(this|next|last|past|coming|following) week (?:on )?${WEEKDAY}${PART}`, ([, which, name, part]) => single(inWeek(which, name), { part })],
    [`${WEEKDAY}${PART} (?:of |in )?(this|next|last|past|coming|following) week`, ([, name, part, which]) => single(inWeek(which, name), { part })],
    [`(?:the )?(first|last) week (?:of|in) ${MONTH}(?: (20\\d\\d))?`, ([, which, name, y]) => {
      const { from, to } = namedMonth(name, y);
      return which === 'first' ? { from, to: from + 6 } : { from: to - 6, to };
    }],
    ['(the |this )?(this|next|last|past|coming|upcoming|following) weeks?', ([, the, which]) => {
      const shift = WEEK_SHIFT[which] ?? 0;
      return counting(the, which, 7, '7 days') ?? { from: monday + shift, to: monday + shift + 6, span: { 0: 'this week', 7: 'next week', [-7]: 'last week' }[shift] };
    }],
    ['(?:the )?(this|next|last|past|coming|upcoming)? ?weekend', ([, which]) => {
      const saturday = monday + 5 + ({ next: 7, last: -7, past: -7 }[which] ?? 0);
      return { from: saturday, to: saturday + 1, span: { next: 'next weekend', last: 'last weekend', past: 'last weekend' }[which] ?? 'this weekend' };
    }],
    ['(the |this )?(this|next|last|past|coming|upcoming) month', ([, the, which]) => counting(the, which, 30, '30 days') ??
      wholeMonth(year * 12 + month + ({ next: 1, last: -1 }[which] ?? 0), which + ' month')],
    ['(the |this )?(this|last|next|past|coming|upcoming) year|in (20\\d\\d)', ([, the, which, y]) => {
      const named = y ? Number(y) : year + ({ next: 1, last: -1 }[which] ?? 0);
      return which && counting(the, which, 365, '12 months') || { from: dayOf(named, 0, 1), to: dayOf(named, 11, 31), span: which ? which + ' year' : 'in ' + y };
    }],
    [`(?:the |over the )?(next|coming|last|past) ${COUNT} (day|week|month)s?`, ([, which, count, unit]) => {
      const days = Math.min(366, counted(count) * { day: 1, week: 7, month: 30 }[unit]), back = /last|past/.test(which);
      return days > 0 ? { from: back ? today - days : today, to: back ? today - 1 : today + days - 1,
        span: `the ${back ? 'last' : 'next'} ${counted(count)} ${unit}${counted(count) === 1 ? '' : 's'}` } : null;
    }],
    [`in ${COUNT} (day|week)s?`, ([, count, unit]) => single(today + counted(count) * (unit === 'week' ? 7 : 1))],
    [`in ${COUNT} months?`, ([, count]) => wholeMonth(year * 12 + month + counted(count))],
    [`${COUNT} (day|week)s? ago`, ([, count, unit]) => single(today - counted(count) * (unit === 'week' ? 7 : 1))],
    ['christmas eve', () => single(dated(11, 24))], ['christmas(?: day)?', () => single(dated(11, 25))],
    ['in the new year', () => wholeMonth((month ? year + 1 : year) * 12)],
    ['new years? eve', () => single(dated(11, 31))], ['(?:the )?new years?(?: day)?', () => single(past ? dated(0, 1) : dated(0, 1) < today ? dayOf(year + 1, 0, 1) : dated(0, 1))],
    ['(20\\d\\d)-(\\d{2})-(\\d{2})', ([, y, m, d]) => single(dayOf(Number(y), Number(m) - 1, Number(d)), { exact: true })],
    ['(\\d{1,2})/(\\d{1,2})(?:/(20\\d\\d|\\d\\d))?', ([, m, d, y]) => Number(m) <= 12 ? single(dated(Number(m) - 1, Number(d), y)) : null],
    [`${MONTH} (\\d{1,2})(?:st|nd|rd|th)? ?(?:-|to|through|and) ?(\\d{1,2})(?:st|nd|rd|th)?(?: (20\\d\\d))?`, ([, name, first, last, y]) => {
      const from = dated(monthOf(name), Number(first), y), to = dated(monthOf(name), Number(last), y);
      return from === null || to === null || to < from ? null : { from, to };
    }],
    [`${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?: (20\\d\\d))?` + PART, ([, name, date, y, part]) => single(dated(monthOf(name), Number(date), y), { part, exact: true })],
    [`(?:the )?(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH}(?: (20\\d\\d))?` + PART, ([, date, name, y, part]) => single(dated(monthOf(name), Number(date), y), { part, exact: true })],
    ['the (\\d{1,2})(?:st|nd|rd|th)' + PART, ([, date, part]) => {
      const here = dayOf(year, month, Number(date)), step = past ? -1 : 1;
      const other = dayOf(year + Math.floor((month + step) / 12), (month + step + 12) % 12, Number(date));
      return single(here !== null && (past ? here <= today : here >= today) ? here : other, { part, exact: true });
    }],
    [`(?:in |during )?${MONTH}(?: (20\\d\\d))?`, ([, name, y]) => namedMonth(name, y)],
    [`(?:(this|next|last|past|coming|upcoming|following) )?${WEEKDAY}s?${PART}`, ([, which, name, part]) => {
      const target = DAYS.findIndex(day => day.startsWith(name.slice(0, 3))), ahead = (target - weekday + 7) % 7;
      if (which === 'last' || which === 'past' || !which && past) return single(today - ((weekday - target + 7) % 7 || 7), { part });
      if (which === 'this' && past) return single(monday + (target + 6) % 7, { part });
      if (which !== 'next' && which !== 'following') return single(today + (ahead || (/coming/.test(which) ? 7 : 0)), { part });
      // "Next Thursday" is the one in next week. Say so when this week still has one.
      const day = monday + 7 + (target + 6) % 7;
      return single(day, { part, ...(ahead && day - (today + ahead) === 7 ? { nearer: today + ahead } : {}) });
    }],
  ];
  const found = [];
  for (const [pattern, read] of rules) {
    text = text.replace(new RegExp(`(?<![\\w§/-])(?:${pattern})(?![\\w/-])`, 'g'), (...match) => {
      const range = read(match);
      if (!range) return match[0];
      found.push(range);
      return '§' + String.fromCharCode(96 + found.length);
    });
  }
  const range = mark => found[mark.charCodeAt(0) - 97], isToday = mark => range(mark).from === today && range(mark).to === today;
  // "Monday, December 21" is one day, and the written date is the sure one.
  text = text.replace(/§([a-z]) (?=§([a-z]))/g, (whole, a, b) => range(b).exact && !range(a).exact && range(a).from === range(a).to ? '' : whole)
    // "Today is December 7", "as of today": the assistant's own note, not a day that was asked for.
    .replace(/§([a-z]) is §([a-z])/g, (whole, a, b) => isToday(a) && isToday(b) ? '' : whole)
    .replace(/\b(?:before|prior to|as of|after|since) §([a-z])/g, (whole, a) => isToday(a) ? '' : whole).replace(/\s+/g, ' ').trim();
  text = text.replace(/\b(?:the )?week (of|after|before|following) (?:the )?§([a-z])/g, (whole, side, a) => {
    const { from, to } = range(a), monday = from - (from + 3) % 7;
    found.push(side === 'of' ? { from: monday, to: monday + 6 } : side === 'before' ? { from: from - 7, to: from - 1 } : { from: to + 1, to: to + 7 });
    return '§' + String.fromCharCode(96 + found.length);
  }).replace(/(?:\b(?:from|between) )?§([a-z]) (?:to|through|thru|until|till|and|or|-) §([a-z])/g, (whole, a, b) => {
    if (range(b).from < range(a).from) return whole;
    found.push({ from: range(a).from, to: range(b).to });
    return '§' + String.fromCharCode(96 + found.length);
  }).replace(/\b(?:until|till|through|thru) §([a-z])/g, (whole, a) => {
    if (range(a).to < today) return whole;
    found.push({ from: today, to: range(a).to });
    return '§' + String.fromCharCode(96 + found.length);
    // "Before Friday", "after Christmas" (two weeks of it), "since Monday"
  }).replace(/\b(before|prior to|after|since) §([a-z])/g, (whole, side, a) => {
    const { from, to } = range(a), stretch = side === 'since' ? { from, to: today } : side === 'after' ? { from: to + 1, to: past && to < today ? today : to + 14 }
      : { from: past || from <= today ? from - 14 : today, to: from - 1 };
    if (stretch.from > stretch.to) return whole;
    found.push(stretch);
    return '§' + String.fromCharCode(96 + found.length);
  });
  let named = [...text.matchAll(/§([a-z])/g)].map(([, mark]) => range(mark));
  if (named.some(item => item.exact)) named = named.filter(item => item.exact || item.from !== item.to);
  // "This week on Thursday" is one day. "Monday, Friday" is not a range we may guess.
  const narrow = named.sort((a, b) => (a.to - a.from) - (b.to - b.from))[0] ?? null;
  if (named.some(item => item.from > narrow.from || item.to < narrow.to)) return null;
  let range1 = narrow, part;
  // "Is my afternoon free", "Thursday, in the afternoon", "which mornings am I free next week"
  text = text.replace(/\b(?:in )?(my|the|what|which|any|free|open) (morning|afternoon|evening)s?\b/, (whole, which, named) => {
    const own = /^(?:my|the)$/.test(which);
    part = named;
    if (range1 || own) range1 = { ...(range1 ?? single(today)), part };
    return own ? 'my' : which;
  });
  // "Over the weekend", "early tomorrow", "this coming Thursday", "the week between Christmas and New Year"
  return { text: text.replace(/§[a-z]/g, '§').replace(/\b(?:over|during|in|within|early|late|this|the week) (?=§|lunch|dinner)|\bduring the day\b/g, '').replace(/\s+/g, ' ').trim(), range: range1, part };
}

const HOUR = 3_600_000;
const TIME = '(\\d{1,2})(?::(\\d{2}))? ?(am(?! i\\b)|pm)?|(noon|midday)';
function timeOf([hour, minute, half, noon], late = false) {
  if (noon) return 12 * HOUR;
  let value = Number(hour);
  if (value > 23 || Number(minute ?? 0) > 59 || half && (value > 12 || value < 1)) return null;
  if (half) value = value % 12 + (half === 'pm' ? 12 : 0);
  // Without am or pm: 1 to 6 is the afternoon, and later hours too when it is about the evening.
  else if (value >= 1 && value <= (late ? 11 : 6)) value += 12;
  return value * HOUR + Number(minute ?? 0) * 60_000;
}

/** A time or a stretch of time in the question, in milliseconds after midnight. */
function readTimes(text, late) {
  const both = new RegExp(`(?:\\b(?:from|between|at) )?(?<![\\w:/-])(?:${TIME}) ?(?:to|and|until|till|-) ?(?:${TIME})(?![\\w:/-])`).exec(text);
  if (both) {
    const until = timeOf(both.slice(5, 9), late), shared = both.slice(1, 5);
    if (!shared[2] && both[7] && Number(shared[0]) < Number(both[5]) && Number(both[5]) !== 12) shared[2] = both[7];
    const at = timeOf(shared, late);
    if (at !== null && until !== null && at < until) return { text: text.replace(both[0], ' '), at, until };
  }
  const one = new RegExp(`\\b(at|around|after|before|from|until|till|by) (?:${TIME})(?![\\w:/-])|(?<![\\w:/-])(?:(\\d{1,2})(?::(\\d{2}))? ?(am(?! i\\b)|pm)|(\\d{1,2}):(\\d{2})|(noon|midday))(?![\\w:/-])`).exec(text);
  if (!one) return { text };
  const time = timeOf(one[1] ? one.slice(2, 6) : [one[6] ?? one[9], one[7] ?? one[10], one[8], one[11]], late);
  if (time === null) return { text };
  const rest = text.replace(one[0], ' ');
  if (one[1] === 'after' || one[1] === 'from') return { text: rest, at: time, until: 24 * HOUR };
  if (/before|until|till|by/.test(one[1] ?? '')) return { text: rest, at: 0, until: time };
  return { text: rest, at: time, until: null };
}

// Questions without a calendar word that can still only mean the day itself.
const DAY_ONLY = new RegExp(['(?:whats|what is) (?:on|left|happening|going on|planned|scheduled|coming up|lined up)(?: for)?(?: me)?(?: for| on)? §',
  '(?:what(?: else)?|do|did|have) ?(?:do|did|have|will)? (?:i|we) (?:have|got)(?: (?:anything|something|things|plans|stuff))?(?: else)?(?: (?:going on|on|planned|scheduled|coming up|lined up|booked|left))?(?: for| on)? §',
  '(?:what )?(?:am i|are we|was i|were we) doing(?: (?:anything|something))?(?: for| on)? §', '(?:(?:what are|whats|show me|do i have) )?(?:my |any )?plans(?: for| on)? §', '(?:is there )?(?:anything|something)(?: else)?(?: (?:going on|on|planned|scheduled|coming up|booked))?(?: for me)?(?: for| on)? §',
  '(?:whats|what is) on (?:the )?(?:deck|tap|docket)(?: for)?(?: me)? §', '(?:(?:when|what time) )?(?:am i|are we) (?:done|finished|off)(?: (?:for|with|on) (?:the day|§))?(?: §)?',
  '(?:when|what time) (?:does|do|is) (?:my|the|our|§)(?: (?:day|§))?(?: §)? (?:end|start|begin|finish|over)(?: §)?',
  '(?:do|did|will) (?:i|we) have § off', 'where (?:do|should|am) (?:i|we) (?:need to |have to |supposed to )?(?:be|go)(?: §)?', '(?:do|am) i (?:have to|need to|supposed to) be (?:anywhere|somewhere)(?: §)?',
  '(?:how|what)s?(?: (?:does|do|did|is|was|will))? (?:§|(?:my|the|our) (?:day|§)(?: §)?) (?:look|looking|shaping up)(?: like)?(?: §)?', '(?:whats |what is |show me |give me |(?:walk|run|take) me through )?my (?:day|§)(?: §)?',
].map(pattern => `(?:${pattern})`).join('|').replace(/^/, '^(?:').replace(/$/, ')$'));

/** The words of a name or a subject that an event can be recognised by. */
function searchWords(words) {
  const kept = words.filter(word => word && !TITLES.has(word) && !NOBODY.has(word));
  return kept.some(word => !GROUP.has(word)) ? kept.filter(word => !GROUP.has(word)) : kept;
}
export const nameWords = text => searchWords(fold(text).split(/[^\p{L}\p{N}]+/u)).slice(0, 6);

const heading = word => word[0].toUpperCase() + word.slice(1);
const MANY = /^(?:whats|what is|hows|how is|show me|give me)? ?§(?: like| looking| look like)?$/;

/** @param {string} question
 * @param {number} today the owner's local day, counted from 1970-01-01
 * @param {string} [owner] the owner's name, for "what does Jane have today"
 * @returns {null | {kind:'days'|'next'|'last'|'free', from:number, to:number, span?:string, part?:string, rest?:boolean, nearer?:number, clash?:boolean,
 *   at:number|null, until:number|null, words:string[], person:boolean, name:string|null, soft:boolean}}
 * `soft` means the calendar is only one place this could be: with no event
 * that names it, the question belongs to the ordinary reading. */
export function calendarQuestion(question, today, owner = '') {
  if (typeof question !== 'string' || !question.trim() || question.length > 240) return null;
  let text = clean(question, owner);
  if (!text || OTHER.test(text.replace(SUBJECT, '$1')) || COMMAND.test(text)) return null;
  // "My week" is this week, unless the question says which one.
  const own = /^(?:.* )?my (?:week|weekend|month)$/.test(text);
  if (!/\b(?:this|next|last) (?:week|weekend|month)\b/.test(text)) text = text.replace(/\b(?:my|the|our) (week|weekend|month)\b(?! (?:of|after|before|between|from|following)\b)/g, 'this $1');
  const past = /\b(?:was|were|did|had|met|saw|since)\b/.test(text);
  const dates = readDates(text, today, past);
  if (!dates) return null;
  const { range } = dates;
  const times = readTimes(dates.text, range?.part === 'evening' || /\bdinner\b/.test(text));
  const shown = SHOW.exec(text)?.[1];
  if (shown === 'see' || shown && !range && times.at === undefined) return null;
  const clash = CLASH.test(times.text);
  CLASH.lastIndex = 0;
  const line = times.text.replace(CLASH, ' ').replace(/\s+/g, ' ').trim(), words = line.split(' ');
  // "Who do I call about the lease" asks for the right person, not for a call that is planned.
  if (!range && /^whom? (?:do|can|could) (?:i|we) (?:call|see|(?:talk|speak) (?:to|with)) (?:about|regarding)\b/.test(line)) return null;
  // "Tomorrow what do I have" is "what do I have tomorrow".
  const dayOnly = DAY_ONLY.test(line) || DAY_ONLY.test(line.replace(/^§ (?!.*§)(.+)$/, '$1 §')) || !range && times.at !== undefined && DAY_ONLY.test(line + ' §');
  // "What is left today", "what meetings are left this week"
  const left = range && /\b(?:left|remaining)\b/.test(line) && range.from <= today && range.to >= today;
  const plan = (kind, extra) => ({ kind, from: today, to: today, at: null, until: null, words: [], person: false, name: null, soft: false,
    ...(range ?? {}), ...(left ? { from: today, rest: true, ...(range.span ? { span: 'the rest of ' + range.span.replace(/^the rest of /, '') } : {}) } : {}), ...(clash ? { clash } : {}), ...(times.at !== undefined ? { at: times.at, until: times.until } : {}), ...extra });
  const soon = range ? {} : { to: today + 6, span: 'the next 7 days', ...(dates.part ? { part: dates.part } : {}) };

  // "How is this month looking" is as likely to be about money.
  const length = range ? range.to - range.from : 0;
  if (dayOnly && length > (/look|shaping/.test(line) ? 13 : 62)) return null;
  if (dayOnly || own && MANY.test(line) || range && range.to > range.from && /^(?:whats|what is|hows|how is) /.test(line) && MANY.test(line) ||
      !range && /^(?:(?:whats|what is|hows|how is|how does|what does|show me|(?:walk|run|take) me through) )?my day(?: like| look(?:ing)?(?: like)?)?$/.test(line))
    return plan(times.at === undefined ? 'days' : 'free');
  if (/^(?:whats|what is) next(?: for me| up)?(?: §)?$/.test(line)) return plan('next');
  if (times.at !== undefined && /^(?:does|would|will|is|do) § (?:still )?(?:work|ok|okay|good|fine)(?: (?:for|with) (?:me|us))?$/.test(line)) return plan('free');
  // "What is my 2pm"
  if (times.until === null && /^(?:whats|what is|is|wheres|where is|whos|who is) my(?: §)?(?: with)?(?: still(?: on| happening| going on)?)?(?: §)?$/.test(line)) return plan('free');
  if (/^(?:whats|what is) coming up(?: for me)?$/.test(line)) return plan('days', soon);

  // Every word has to be placed. A word nobody knows is only a name or a
  // subject, and only where a name or a subject can stand.
  const seen = { calendar: false, event: false, call: false, thing: false, free: false, vague: false, met: false, loose: false, talk: false };
  const mine = /\b(?:i|im|ive|my|me|we|our|(?:free|open) (?:slots?|hours?|time|spots?))\b|^how busy|^(?:what|which|any) (?:slots?|times?|openings?|gaps?|hours?|days?)\b|^(?:(?:what|which) are|any) (?:free|open) §|^(?:free|busy|available) (?:on |for )?§|^§ (?:free|busy|available)$/.test(line), asked = [], named = [];
  let person = false, open = [];
  const topic = [];
  const listed = /^(?:is|are) ([^§]+?) on (?:my|the|our) calendar\b/.exec(line)?.[1].split(' ');
  if (listed?.every(word => !FILL.has(word) && !VAGUE.has(word) && !EVENT.has(word)) && listed.length < 5) {
    asked.push(...listed);
    words.splice(1, listed.length);
    person = true;
  }
  const name = (i, stop) => {
    const found = [];
    while (words[i + 1] && words[i + 1] !== '§' && !TURN.has(words[i + 1]) && !stop(words[i + 1])) found.push(words[++i]);
    return { i, kept: searchWords(found) };
  };
  for (let i = 0; i < words.length; i++) {
    const word = words[i], before = words[i - 1] ?? '';
    if (word === '§') { if (open.length) return null; continue; }
    if (CALENDAR.has(word)) {
      if (open.length) return null;
      seen.calendar = true;
    } else if (NAMING.has(word) && (word === 'with' || seen.calendar || seen.event || seen.call || seen.met || seen.talk)) {
      const read = name(i, next => EVENT.has(next) || NAME_ENDS.has(next));
      if (open.length || word !== 'with' && !read.kept.length || read.kept.length > 4) return null;
      i = read.i;
      if (!read.kept.length) continue;
      if (word === 'with') person = true;
      (word === 'with' ? asked : topic).push(...read.kept);
      // "With Dana at Harbor". What was said to Dana about something is in the saved calls.
      if (/^(?:at|from)$/.test(words[i + 1] ?? '') && words[i + 2] && words[i + 2] !== '§') {
        const place = name(i + 1, next => FILL.has(next));
        i = place.i;
        asked.push(...place.kept);
      }
      if (words[i + 1] === 'or' || past && /^(?:with|about)$/.test(words[i + 1] ?? '')) return null;
    } else if ((MEET.has(word) || TALK.has(word)) && !(word === 'visit' && /\bmy (?:last |next )?visit\b/.test(line)) && /^(?:am|are|was|were|did|do|i|we|last|ever|next|can|could|to)$/.test(before)) {
      seen[TALK.has(word) ? 'talk' : 'met'] = true;
      const read = name(i, next => NAMING.has(next) || CALENDAR.has(next) || EVENT.has(next) || FILL.has(next) && !TITLES.has(next));
      if (open.length || read.kept.length > 4 || read.kept.some(next => MEASURE.has(next))) return null;
      // One sees and visits many things, and a business meets more than people.
      seen.loose ||= /^(?:see|saw|vis)/.test(word) || read.kept.length > 0 && /\bwe\b/.test(line);
      i = read.i;
      asked.push(...read.kept);
      person ||= read.kept.length > 0;
    } else if (EVENT.has(word) || NAMED.has(word)) {
      seen[NAMED.has(word) ? 'thing' : /^(?:call|zoom)/.test(word) ? 'call' : 'event'] = true;
      asked.push(...open);
      open = [];
      if (NAMED.has(word)) named.push(word);
    // "Are we open Friday" and "when did I open the account" are not about free time.
    } else if (FREE.has(word) && !open.length && !(word === 'open' && (past || /\bwe\b/.test(line))) && (mine || seen.calendar || /^(?:is|are) §/.test(line))) seen.free = true;
    // "Am I free Thursday at 2 for the budget review": what for does not change the answer.
    else if (word === 'for' && seen.free && before !== 'openings') while (words[i + 1] && words[i + 1] !== '§') i++;
    else if (VAGUE.has(word)) seen.vague = true;
    else if (TITLES.has(word) || FILL.has(word)) { if (open.length) return null; }
    else if (TURN.has(word)) return null;
    else open.push(word);
  }
  const first = words.includes('first'), next = words.includes('next') || first && !range, last = words.some(word => /^(?:last|latest|previous|recent)$/.test(word));
  const when = /\b(?:when|whens|what time)\b/.test(line), event = seen.event || seen.call || seen.thing;
  const asks = range || times.at !== undefined || clash || seen.calendar || ASKING.test(line);
  // "Mesa Coffee", "tax class", "founder call": a few words that could name anything.
  if (!asks && !/\b(?:meetings?|appointments?|reservations?|bookings?)\b/.test(line) || open.length && seen.free) return null;
  // "Dentist appointment", "do I see Dana", "where is the workshop": only an event of that name makes it one.
  let soft = !asks || !seen.calendar && !seen.event && !seen.call && (seen.loose || seen.thing && !/\b(?:my|our|next|last)\b/.test(line));
  if (open.length) {
    // "When is my next haircut": the calendar decides whether that is an event.
    const start = words.indexOf(open[0]), end = words.indexOf(open.at(-1));
    if (!when || !/\b(?:my|the|our)(?: next)?$/.test(words.slice(0, start).join(' ')) || open.length > 3 ||
        words.slice(end + 1).some(word => word !== '§') || open.some(word => NOT_ON_CALENDAR.has(word))) return null;
    asked.push(...open);
    soft = true;
  }
  // "What do I have with Dana this week", "what is coming up with Dana"
  const planned = range || /\b(?:coming up|upcoming|planned|scheduled|booked)\b/.test(line);
  if (person && planned && !seen.vague && !seen.calendar && !event && !seen.met && !seen.talk && /^what/.test(line)) seen.vague = soft = true;
  // A day or a week is listed whole. Over a longer stretch only the lunches are wanted.
  if (!person && named.length && (next || last || when || (range ? length > 7 : !seen.event && !seen.call))) asked.push(...named);
  const search = [...asked, ...topic], who = (person ? asked.map(heading) : asked).join(' '), what = topic.join(' ');
  const extra = { words: search, person, soft, name: who && what ? `${who} (${what})` : who || what || null };

  // "What did we see last month" is not about a person.
  if (seen.loose && !search.length && !event && !seen.calendar && !/\bwhom?\b/.test(line)) return null;
  if (/\b(?:have|got) (?:any |some )?(?:free )?time\b|\bcan (?:i|we) (?:meet|talk|speak)\b/.test(line) ||
      /\bcan (?:i|we) (?:see|call|do|take)\b/.test(line) && (when || times.at !== undefined || !asked.length)) seen.free = true;
  // Whoever the owner wants to see, the question is whether the time is free.
  if (seen.free || times.at !== undefined && (event || seen.calendar || seen.vague || seen.met) && !next && !last && !when && !search.length)
    return plan('free', times.at === undefined && /\bwhens?\b/.test(line) ? soon : {});
  // Two things at the same time: the whole day or week shows it.
  if (clash) return plan(times.at === undefined ? 'days' : 'free', soon);
  if (!seen.calendar && !event && !seen.met && !seen.talk && !soft && !(seen.vague && planned && search.length)) return null;
  // The last phone or video call is answered from the call itself.
  if (past && first || (past || last && !range) && (seen.talk || seen.call && !seen.event && !seen.thing)) return null;
  if (range && !(last && !next && search.length && range.from === today && length === 0)) return next && !past ? plan('next', extra) : plan('days', extra);
  if (last || past && (when || /\b(?:how long|ever)\b/.test(line) || seen.met && person)) return next ? null : plan('last', extra);
  if (past || /^how many\b/.test(line)) return null;
  return next || when || seen.met || seen.talk || search.length ? plan('next', extra) : plan('days', { ...extra, ...soon });
}

const FIELDS = new Set(['from', 'to', 'with', 'find', 'free', 'at', 'until', 'time_zone']);
function clockOf(text) {
  const [, hour, minute] = /^(\d{1,2}):(\d{2})$/.exec(String(text)) ?? [], time = (Number(hour) * 60 + Number(minute)) * 60_000;
  return Number(minute) < 60 && time <= 24 * HOUR ? time : null;
}

/** The same question in exact fields, as the desktop tool sends it. Both sides
 * read it here, so a wrong field is explained before anything is asked for.
 * @returns {{error: string} | {plan: object}} */
export function calendarRequest(args, today) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { error: 'Send the fields as one JSON object.' };
  const given = key => args[key] !== undefined && args[key] !== null && args[key] !== '';
  if (Object.keys(args).some(key => !FIELDS.has(key))) return { error: `Use only these fields: ${[...FIELDS].filter(key => key !== 'time_zone').join(', ')}.` };
  if (given('find') && args.find !== 'next' && args.find !== 'last') return { error: 'find is next or last.' };
  if (given('free') && typeof args.free !== 'boolean') return { error: 'free is true or false.' };
  const from = given('from') ? dayNumber(args.from) : today, to = given('to') ? dayNumber(args.to) : from;
  if (from === null || to === null) return { error: 'from and to are local days written as YYYY-MM-DD.' };
  if (to < from || to - from > 400) return { error: 'to is the same day as from or later, at most 400 days.' };
  const at = given('at') ? clockOf(args.at) : null, until = given('until') ? clockOf(args.until) : null;
  if (given('at') && at === null || given('until') && (at === null || until === null || until <= at)) return { error: 'at and until are local times written as HH:MM (24 hours), with until later than at.' };
  const words = given('with') && typeof args.with === 'string' && args.with.length <= 120 ? nameWords(args.with) : [];
  if (given('with') && !words.length) return { error: 'with is a name or a few words.' };
  return { plan: { kind: args.find || (at !== null || args.free === true ? 'free' : 'days'), from, to, at, until, words, person: true, soft: false,
    name: words.length ? args.with.replace(/[\p{C}"<>[\]\s]+/gu, ' ').trim() : null } };
}
