/**
 * Is this a question that the arrival times of the saved mail answer? "What is
 * my newest email", "what mail did I get today", "how many emails did I get
 * yesterday", "any new mail from Quartz", "did Quartz write back".
 *
 * This is a closed word list, never a model. Every word has to be one we know,
 * or be part of the one name after "from". One other word ("about the lease",
 * "address", "invoice") means the question is about what the mail says, and
 * ordinary search keeps it.
 */
import { calendarDay, localMidnight, parseCanonicalEvidenceDate, retrievalTimeWindow, retrievalTimeZone, zonedParts } from './query-intent.js';

// Twelve rereads fit the shared 2 MB text and 24 MB screening budgets even
// if every candidate consumes its full 160 KB and 1 MB respectively.
export const NEWEST_MAIL_WINDOW = 12;

/** The caller means mail in general, not the registered name of one source. */
export const mailChannel = source => /^(?:e-?mails?|mails?|inbox|gmail|outlook)$/i.exec(source || '')?.[0].toLowerCase() ?? null;

const words = text => text.split(' ').filter(Boolean);
const list = text => words(text.replace(/\s+/g, ' '));
const MONTHS = list('january february march april may june july august september october november december');
const DAYS = list('sunday monday tuesday wednesday thursday friday saturday');
const NUMBERS = { one:1, two:2, three:3, four:4, five:5, six:6, seven:7, eight:8, nine:9, ten:10, eleven:11, twelve:12, couple:2, few:5 };
const KNOWN = new Set(list(`a all already am an and any anybody anyone anything are arrive arrived as ask at back brain bring by came can check claude come coming could date day
  did do does each earlier email emailed emails ever every everything far fetch find for from get getting give gmail got gotten had has have hello hey hi i im in inbox incoming
  into is it its ive just landed last lately latest let like list look looking mail mailbox mailed mails me message messages miss missed most my name new newest now of ok okay on
  open or our out outlook person please pull read received receive receiving recent recently right saved see sender show since single so somebody someone stuff subject tell thank thanks
  that the there these they thing things this those time to too top up us was we were what whats when which who whos with would yet you your`));
// Words Claude adds when it asks for the list ("List each email with sender,
// subject and a short summary"). They say how to show it, not what to find.
const LISTING = new Set(list(`a about all also an and any arrive arrived as at brief briefly by cite clear content contents date dates day details did do does each email emails
  every exact first for from full give he i if in include included including is it its know line list me message messages most my name names newest of on one or order owner please
  provide received recent say says sender senders sent she short show snippet so sort sorted subject subjects summaries summarize summary tell that the their them then there they
  this time times to user want wants was were what when which who whom with`));
// "And sent?" is another question. "Who sent it" is not.
const listing = text => words(text).every(word => LISTING.has(word)) && (!/\bsent\b/.test(text) || /\b(?:who|whom|when)\b/.test(text));
// The question wants the words of an email, not only who sent it.
const CONTENT = /\b(?:says?|about|summar(?:y|ies|ize)|contents?|snippet)\b/;
// Common typing slips. A name after "from" keeps its own spelling.
const DAY_SLIPS = new Map(Object.entries({ todays:'today', tody:'today', todya:'today', toady:'today', tdoay:'today', '2day':'today', yesterdays:'yesterday',
  yesturday:'yesterday', yesterdy:'yesterday', yesteday:'yesterday', yestarday:'yesterday', yestrday:'yesterday', ysterday:'yesterday', yesterdya:'yesterday', yestersay:'yesterday',
  mondays:'monday', tuesdays:'tuesday', wednesdays:'wednesday', thursdays:'thursday', fridays:'friday', saturdays:'saturday', sundays:'sunday',
  wensday:'wednesday', wednsday:'wednesday', wedensday:'wednesday', tusday:'tuesday', teusday:'tuesday', thurday:'thursday', thrusday:'thursday', saterday:'saturday' }));
const SLIPS = new Map(Object.entries({ wat:'what', wats:'whats', wht:'what', whts:'whats', waht:'what', hwat:'what', whta:'what', whast:'whats', whtas:'whats', wahts:'whats',
  wich:'which', hwo:'how', teh:'the', hte:'the', pls:'please', plz:'please',
  thx:'thanks', u:'you', newist:'newest', lastest:'latest', latist:'latest', recieve:'receive', recieved:'received', recived:'received', mial:'mail', mials:'mails', msg:'message',
  msgs:'messages', emsil:'email', emaik:'email', gmai:'gmail', meny:'many', mnay:'many', manny:'many' }));
const dayWord = word => DAY_SLIPS.get(word) ?? (word.length > 7 && oneSlip(word, 'yesterday') ? 'yesterday' : word);
const REPAIR = list('email emails gmail newest latest recent recently received receive inbox outlook message messages mailbox morning evening afternoon');
/** One swapped, lost or extra letter. Never another letter: "massage" is not "message". */
function oneSlip(typed, word) {
  const at = [...word].findIndex((letter, i) => letter !== typed[i]);
  if (typed.length === word.length)
    return at >= 0 && typed[at] === word[at + 1] && typed[at + 1] === word[at] && typed.slice(at + 2) === word.slice(at + 2);
  if (Math.abs(typed.length - word.length) !== 1) return false;
  const [long, short] = typed.length > word.length ? [typed, word] : [word, typed];
  const cut = [...long].findIndex((letter, i) => letter !== short[i]);
  return long.slice(cut + 1) === short.slice(cut);
}

// "Hey", "ok so", "can you check if". The question starts after it.
const OPENING = new RegExp(`^(?:(?:hey|hi|hello|so|and|ok|okay|well|also|please|(?:claude|brain)(?= (?:any|are|can|could|did|do|has|have|how|is|show|what|whats|when|which|who)\\b)) )+`);
const ASIDE = /^(?:(?:(?:can|could|would|do|did) you (?:please )?)?(?:check|find out|know|let me know|look|see|tell me) (?=(?:if|whether|did|didnt|has|hasnt|have|havent|how|what|whats|when|whens|which|who)\b))?(?:(?:if|whether) )?/;
// "Newest first", "from any date", "if there are any". It can stand before a day as well.
const withoutTail = text => text
  .replace(/ (?:(?:sorted|ordered|listed) )?(?:by (?:date|time) )?(?:from )?(?:the )?(?:newest|latest|most recent)(?: ones?)? (?:first|to (?:the )?oldest)$/, '')
  .replace(/\b((?:newest|latest|most recent) (?:emails?|mails?|messages?)) first$/, '$1')
  .replace(/ (?:(?:for|at|on|from) )?(?:any|all) (?:dates?|times?)$| (?:at all|if any|if there (?:is|are) (?:one|any))$/, '');
const MAIL_TALK = /\b(?:e?mails?|e?mailed|gmail|messages?|inbox|mailbox|write|wrote|written|repl(?:y|ied)|respond(?:ed)?|answer(?:ed)?|back)\b/;
/** The sentences in lower case and known spelling. Marks inside an address stay. */
function sentencesOf(question) {
  const text = question.normalize('NFKC').toLowerCase().replace(/[\u0000-\u001f\uE000]/g, ' ').replace(/[’‘`´]/g, "'").replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim()
    // "Quartz's latest email" is a request for mail from Quartz.
    .replace(/((?:[\p{L}\d.&-]+ ){0,3}[\p{L}\d.&-]+)'s ((?:newest|latest|last|most recent) (?:e-?)?(?:mails?|messages?))\b/gu, (whole, before, what) => {
      const name = words(before).filter((word, i, all) => all.slice(i).every(w => w !== 's' && !KNOWN.has(w) && !DAY_SLIPS.has(w + 's') && !TOPIC.test(w)));
      return name.length ? `${words(before).slice(0, -name.length).join(' ')} ${what} from ${name.join(' ')}` : whole;
    })
    .replace(/\b(what|who|when|where|how|there|it|that|here|let|today|yesterday)'s\b/g, '$1s').replace(/n't\b/g, 'nt')
    .replace(/\b(i|we|you|they)'(ve|m|d|ll|re)\b/g, '$1$2').replace(/'s\b(?= )/g, '').replace(/'/g, ' ')
    .replace(/\be[- ]mail/g, 'email').replace(/\bg[- ]mail/g, 'gmail').replace(/\bin[- ]box\b/g, 'inbox').replace(/\bmail box\b/g, 'mailbox')
    .replace(/\bhow(many|much)\b/g, 'how $1').replace(/\bdate ?\/ ?time\b/g, 'date').replace(/ -+ (?=\p{L})(?!(?:to|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec))/gu, '. ')
    .replace(/\b(dr|mr|mrs|ms|st|jr|sr|inc|co|ltd|llc|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\.(?= )/g, '$1')
    .replace(/(?<![\p{L}\d])(\p{L})\.(?= )/gu, '$1');
  // A dot inside a name ("J. Smith"), an address or a time does not end a sentence.
  return text.split(/[?!;]+|\.(?= |$)/).map(part => withoutTail(part.replace(/[,:()"“”*]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/\b(?:i |we )?(?:would like|want|wanna|need|id like)(?: you)? to (?:see|know|read|check)\b/g, ' ')
    .replace(/\bsen[dt] (?:to )?(?:me|us) (?:an?|any|some)(?: new)? (?:messages?|reply|replies|response|answer)\b/g, 'wrote me')
    .replace(/\bsen[dt] (?:to )?(?:me|us)\b(?: (?:an?|any|some)(?: new)? (?:emails?|mails?)\b)?/g, 'emailed me')
    .replace(/\bto (?:me|us|my (?:inbox|gmail|outlook|email|mailbox))\b/g, 'me'))
    .replace(/\s+/g, ' ').trim().replace(OPENING, '').replace(ASIDE, '')).filter(Boolean);
}

/** The same sentence without its instructions ("with sender, subject and a short summary"). */
function withoutListing(sentence) {
  const all = words(sentence);
  const cut = all.findIndex((word, i) => i > 0 && i < all.length - 1 && /^(?:with|including|include|showing|plus|and|by|sorted|ordered)$/.test(word) &&
    listing(all.slice(i + 1).join(' ')) && MAIL_TALK.test(repair(all.slice(0, i).join(' '))));
  return cut < 0 ? { text:sentence, read:false } : { text:all.slice(0, cut).join(' '), read:CONTENT.test(all.slice(cut).join(' ')) };
}

function repair(text) {
  let name = false;
  return words(text).map((word, i, all) => {
    if (all[i - 1] === 'from' && word !== 'my') name = true;
    if (name || KNOWN.has(word) || word.startsWith('\uE000')) return word;
    return SLIPS.get(word) || word.length > 3 && REPAIR.find(known => oneSlip(word, known)) || word;
  }).join(' ');
}

const MONTH = `(${MONTHS.map(name => `${name}|${name.slice(0, 3)}`).join('|')}|sept)`;
const DAY = `(${DAYS.join('|')})`;
const monthIndex = name => MONTHS.findIndex(month => month.startsWith(name.slice(0, 3)));

/** Every date or time in the sentence. A mark and a number stand for each while the rest is read. */
function readDates(text, now, zone) {
  const local = zonedParts(now, zone), dates = [];
  const start = (year, month, day) => localMidnight(calendarDay(year, month, day), zone);
  const days = (year, month, day, count = 1) => ({ start:start(year, month, day), end:start(year, month, day + count) });
  const near = shift => days(local.year, local.month, local.day + shift);
  const hours = (day, from, to) => ({ start:day.start + from * 3600000, end:day.start + to * 3600000 });
  const part = (day, name) => ({ ...(name === 'morning' ? hours(day, 0, 12) : name === 'afternoon' ? hours(day, 12, 17) : hours(day, 17, 24)), part:name });
  const exact = (year, month, day) => {
    // A day without a year is the last one that has already come.
    let y = year ? Number(String(year).padStart(4, '20')) : local.year;
    if (!year && start(y, month, day) > now) y--;
    const real = new Date(Date.UTC(y, month - 1, day));
    return real.getUTCMonth() === month - 1 && real.getUTCDate() === day ? { ...days(y, month, day), exact:true } : null;
  };
  const mark = (pattern, read) => {
    text = text.replace(pattern, (...match) => {
      const range = read(...match);
      return range ? `\uE000${dates.push(range) - 1}` : match[0];
    });
  };
  mark(/\b(20\d\d)-(\d\d)-(\d\d)(?:t[\d:.]+z?)?(?![\d-])/g, (_, y, m, d) => exact(y, Number(m), Number(d)));
  mark(new RegExp(`\\b${MONTH} (\\d{1,2})(?:st|nd|rd|th)?(?: (20\\d\\d))?\\b`, 'g'), (_, m, d, y) => exact(y, monthIndex(m) + 1, Number(d)));
  mark(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH}(?: (20\\d\\d))?\\b`, 'g'), (_, d, m, y) => exact(y, monthIndex(m) + 1, Number(d)));
  mark(/\b(\d{1,2})\/(\d{1,2})(?:\/((?:20)?\d\d))?\b/g, (_, m, d, y) => Number(m) > 12 ? exact(y, Number(d), Number(m)) : exact(y, Number(m), Number(d)));
  mark(/\b(?:the )?day before yesterday\b/g, () => near(-2));
  mark(/\b(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve) days ago\b/g, (_, count) => near(-(NUMBERS[count] ?? Number(count))));
  mark(/\b(today|yesterday)(?: (morning|afternoon|evening|night))?\b/g, (_, day, name) => {
    const range = near(day === 'today' ? 0 : -1);
    return name ? part(range, name) : range;
  });
  mark(/\bthis (morning|afternoon|evening)\b/g, (_, name) => part(near(0), name));
  mark(/\btonight\b/g, () => part(near(0), 'evening'));
  mark(/\blast night\b/g, () => ({ start:hours(near(-1), 17, 24).start, end:hours(near(0), 5, 5).start, part:'night' }));
  mark(new RegExp(`\\b(last |this |past )?${DAY}\\b(?= \uE000|$| (?:${[...KNOWN].join('|')})\\b)`, 'g'), (_, which, day) => {
    const today = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay();
    const back = (today - DAYS.indexOf(day) + 7) % 7;
    return near(-(which === 'last ' && !back ? 7 : back));
  });
  mark(/\b(?:(?:this|last|past|over the|the) )?weekend\b/g, () => {
    const back = (new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay() + 1) % 7;
    return days(local.year, local.month, local.day - back, 2);
  });
  mark(/\b(?:the )?(?:last|past) (?:(\d{1,3}|[a-z]+) )?(?:of )?(hours?|minutes?)\b/g, (whole, count, unit) => {
    const n = count === undefined ? 1 : NUMBERS[count] ?? Number(count);
    return n > 0 ? { start:now - n * (unit.startsWith('hour') ? 3600000 : 60000), end:now + 1, words:whole.replace(/^the /, '') } : null;
  });
  mark(/\b(?:the )?(this|last|past)(?: (\d{1,3}|[a-z]+))?(?: of)? (days?|weeks?|months?)\b/g, (_, which, count, unit) => {
    const n = count === undefined ? 0 : NUMBERS[count] ?? Number(count);
    if (Number.isNaN(n) || !n && /^day/.test(unit)) return null;
    // "The past week" is the last seven days. "Last week" is Monday to Sunday.
    return retrievalTimeWindow(n || which === 'past' ? `last ${n || 1} ${unit}` : `${which} ${unit}`, { now, timeZone:zone });
  });
  mark(/\b(this|last) year\b/g, (_, which) => {
    const y = local.year - (which === 'last' ? 1 : 0);
    return { start:start(y, 1, 1), end:start(y + 1, 1, 1) };
  });
  mark(new RegExp(`\\b(from )?(in |during |of |for |since |last |this )?${MONTH}(?: (20\\d\\d))?\\b`, 'g'), (_, from, before, name, y) => {
    const m = monthIndex(name) + 1;
    // "May" and "march" are words, and "mail from April" can be a person.
    if (from && !y && /^(?:apr|april|may|june?|aug|august)$/.test(name)) return null;
    if (!from && !before && !y && !new RegExp(`${name}$`).test(text)) return null;
    let year = Number(y || local.year);
    if (!y && start(year, m, 1) > now) year--;
    return { start:start(year, m, 1), end:start(year, m + 1, 1), since:before === 'since ' };
  });
  mark(/\b(?:in|during|for|from|since) (20\d\d)\b/g, (_, y) => ({ start:start(Number(y), 1, 1), end:start(Number(y) + 1, 1, 1) }));

  const ranges = [];
  const until = near(1).start;
  const take = (pattern, join) => { text = text.replace(pattern, (...match) => { ranges.push(join(match)); return ' '; }); };
  const at = i => dates[Number(i)];
  take(/(?:\b(?:between|from) )?\uE000(\d+) (?:to|through|thru|until|till|and|or|-) \uE000(\d+)/g, ([, a, b]) => ({ ...at(a), end:Math.max(at(a).end, at(b).end), start:Math.min(at(a).start, at(b).start) }));
  take(/(?:\b(?:from|since|between) )?\uE000(\d+) (?:to|until|till|through|and) now\b/g, ([, a]) => ({ start:at(a).start, end:until }));
  take(/\bsince \uE000(\d+)/g, ([, a]) => ({ start:at(a).start, end:until, since:true }));
  take(/(?:\b(?:on|for|from|during|in|of|at|dated|over) )?\uE000(\d+)/g, ([, a]) => at(a).since ? { start:at(a).start, end:until } : at(a));
  if (!ranges.length) return { text, range:null };
  // Claude often restates the day: "today, December 21, 2026 (from 2026-12-21
  // to 2026-12-21)". The written date wins over a word such as "today".
  const written = ranges.filter(range => range.exact);
  const [range, ...others] = written.length ? written : ranges;
  const same = others.every(other => other.start === range.start && other.end === range.end);
  const joined = same ? range : { start:Math.max(...ranges.map(r => r.start)), end:Math.min(...ranges.map(r => r.end)) };
  if (joined.start >= joined.end) return { text, range:null, conflict:true };
  const { start:from, end, part:name, words:spoken } = joined;
  return { text:text.replace(/\s+/g, ' ').trim(), range:{ start:from, end, ...(name ? { part:name } : {}), ...(spoken ? { words:spoken } : {}) } };
}

/** The dates Claude passes beside the question. A day means the owner's own day. */
function filterRange({ from, to }, zone) {
  const DAY_ONLY = /^\d{4}-\d\d-\d\d$/;
  const localDay = (instant, shift) => {
    const day = new Date(instant);
    return localMidnight(calendarDay(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate() + shift), zone);
  };
  // The desktop connector turns a day into the edges of the UTC day when that
  // is the wider side. Those edges stand for the day itself.
  const wholeDay = instant => instant % 86400000 === 0;
  const start = parseCanonicalEvidenceDate(from || null), last = parseCanonicalEvidenceDate(to || null);
  if (start === null && last === null) return null;
  return {
    start:start === null ? 1 : wholeDay(start) ? localDay(start, 0) : start,
    end:last === null ? Date.UTC(10_000, 0, 1) : DAY_ONLY.test(to) ? localDay(last, 1) : wholeDay(last + 1) || wholeDay(last + 1000) ? localDay(last, 1) : last + 1,
  };
}

const NAME = '(?<name>[\\p{L}\\d][\\p{L}\\d@.&+_-]*(?: [\\p{L}\\d&][\\p{L}\\d@.&+_-]*){0,4}?)';
const MAILED = 'email|emailed|mail|mailed|sen[dt] (?:an?|any|some|another)(?: new)? (?:emails?|mails?)';
const WROTE = `(?<verb>write|wrote|written|reply|replied|respond|responded|answer|answered|get back|got back|gotten back|come back|came back|sen[dt] (?:an?|any|some|another)(?: new)? (?:messages?|reply|replies|response|answer)|${MAILED})`;
const AFTER = '(?<after>(?: (?:back|to|with|me|us|my|our|the|last|newest|latest|email|emails|mail|mails|message|messages|yet|already|again|by|an|a|any|new|from|on|recently|lately))*)';
const EVER = '(?:(?:ever|never|already|finally|just|last|recently|still|even|really|actually|also|not) )*';
const WROTE_BACK = [
  new RegExp(`^(?<ask>how many|what|which|any) (?:new )?(?:emails?|mails?|messages?|(?<times>times)) (?:did|has|have) ${NAME} ${EVER}${WROTE}${AFTER}$`, 'u'),
  new RegExp(`^(?:did|has|have|didnt|hasnt|havent) ${NAME} ${EVER}${WROTE}${AFTER}$`, 'u'),
  new RegExp(`^(?:(?:when|what time)(?: (?:did|was|has|is))?(?: the last time)?|whens(?: the last time)?|(?:whats )?the last time) (?:that )?${NAME} ${EVER}${WROTE}${AFTER}$`, 'u'),
  new RegExp(`^(?<words>whats?) (?:did|has|have) ${NAME} ${EVER}${WROTE}${AFTER}(?: about)?$`, 'u'),
  new RegExp(`^${NAME} ${EVER}(?<verb>write back|wrote back|got back|get back)${AFTER}$`, 'u'),
];
// Nobody is called "she" or "the bank". Those need the rest of the conversation.
const NO_NAME = /^(?:i|we|you|he|she|they|it|him|her|them|his|their|this|that|these|those|the|an?|my|our|your|me|us|any|all|no|new|last|people|who|whom|what|anyone|anybody|someone|somebody|everyone|everybody|nobody|gmail|outlook|email|mail|yesterday|today|earlier|later)\b/;
const TOPIC = /\b(?:have|has|had|havent|hasnt|didnt|not|do|you|can|could|would|know|check|hey|about|regarding|re|with|for|on|in|before|after|since|containing|sen[dt]|give|gave|made|got|invoice|spend|paid|to|and|or|but|if|because|when|where|why|how|that|did|does|is|was|say|said|it|my|me|please|thanks|ago|days|weeks?|months?|hours?|minutes?)\b/;
// A From line often leaves out "Dr" or "LLC".
const nameOf = name => /\p{L}/u.test(name) && !NO_NAME.test(name) && !TOPIC.test(name)
  ? name.replace(/^(?:dr|mr|mrs|ms|miss|prof) (?=.)/, '').replace(/(?<=.) (?:inc|llc|ltd|co|corp|company|gmbh)$/, '') : null;

const NOUN = '(?:emails?|mails?|gmail|messages?)(?! (?:me|us|back)\\b)';
// "What does my newest email say" asks for that email and for its words.
const WORDS_OF = [
  new RegExp(`^whats?(?: (?:does|do|did|is|are|was|were))? (.*\\b${NOUN}\\b.*?) (?:say|says|said|saying|about)$`),
  new RegExp(`^whats?(?: (?:is|are|was|were))? in (.*\\b(?:newest|latest|last|most recent) ${NOUN}\\b.*)$`),
  /^(.+?) (?:and )?whats?(?: (?:does|do|did|is|are|was|were))? (?:it|they|that|this|each(?: one)?) (?:say|says|said|about)$/,
  /^(?:(?:please|can you|could you|would you|will you) )*(?:(?:give|show|send|tell|get) (?:me )?)?(?:an? |the )?(?:(?:quick|short|brief) )*(?:summarize|summarise|sum up|summary(?: of)?|recap(?: of)?|overview(?: of)?) (.+)$/,
  /^(.+?) (?:summary|summarized|recap)$/,
  new RegExp(`^(?:(?:can|could|would|will) you )?tell (?:me|us) (?:more |all )?about (.*\\b(?:newest|latest|last|most recent) ${NOUN}\\b.*)$`),
];

// "What came in today?" says no mail word and no money word. Over a day or two
// it asks what arrived. A sum, a sender or a longer time stays open. The day
// is already read here, and it takes the "in" before it along.
const ARRIVED = /^(?:(?:show|tell|give) (?:me )?)?(?:(?:did|has) )?(?:what|whats|anything|everything|something)(?: (?:all|new|has|have|just|that))* (?:came|come|arrived?)(?: in)?(?: for (?:me|us))?$/;

/** What one sentence asks about saved mail, or null when it asks for something else. */
function readSentence(sentence, now, zone) {
  let { text, read } = withoutListing(sentence);
  text = words(text).map(dayWord).join(' ').replace(/\b(?:go|look|run) (?:through|over)\b/, 'show');
  if (/^(?:email|mail|send) (?:me|us|this|it|that)\b(?! (?:morning|afternoon|evening|week|weekend|month|year)\b)/.test(text)) return null;
  const dated = readDates(text, now, zone);
  if (dated.conflict) return null;
  let { range } = dated;
  text = withoutTail(dated.text.replace(/ (?:please|thanks|thank you)$/, ''));
  // The noun: a check in the post is not "check my mail". "Is my inbox up to
  // date" asks how the loading goes.
  if (/\b(?:the|a|an|my|that|this|your|any) check\b|\byou (?:have|got|get|know) my (?:gmail|email|mail|inbox)$|\bup to date$/.test(text)) return null;
  // "The last email Quartz sent me" asks for mail from Quartz.
  text = text.replace(new RegExp(`\\b(emails?|mails?|messages?) (?:that |which )?${NAME} ${EVER}(?:emailed|mailed|wrote)(?: me| us)?$`, 'u'),
    (whole, noun, name) => nameOf(name) ? `${noun} from ${name}` : whole)
    // "Has Quartz written back or sent any email".
    .replace(new RegExp(` or (?:(?:has|have|did) )?${WROTE}(?= |$)`, 'u'), '');

  let sender = null, wroteBack = false, reply = false;
  for (const pattern of WROTE_BACK) {
    const match = pattern.exec(text);
    if (!match || sender) continue;
    const { ask, times, words:wanted, name, verb, after } = match.groups, mailed = new RegExp(`^(?:${MAILED})$`).test(verb);
    // "How many times did Quartz answer" can be about calls.
    if (times && !mailed) continue;
    // "Did Quartz email the lease" is about the lease. "Email me" is about mail.
    if (/^e?mail/.test(verb) && after && !/\b(?:me|us|back|yet|again|already|recently|lately)\b/.test(after)) continue;
    // "What did Quartz write" can be about anything.
    if (wanted && !mailed && !/^(?:repl|respond|answer)/.test(verb) && !/\b(?:me|us|back)\b/.test(verb + after)) continue;
    if (!nameOf(name)) continue;
    sender = nameOf(name);
    wroteBack = true;
    reply = !mailed || /\bback\b/.test(after);
    read ||= Boolean(wanted);
    text = ask ? `${ask} emails` : '';
    // "Did Quartz answer my email from yesterday" asks for anything since then.
    if (range && /\bmy\b/.test(after)) range = { start:range.start, end:Math.max(range.end, readDates('today', now, zone).range.end) };
  }
  for (const [i, pattern] of WORDS_OF.entries()) {
    const match = !sender && pattern.exec(text);
    if (match) { text = (i > 2 ? 'show ' : '') + match[1]; read = true; break; }
  }
  text = repair(text);
  read ||= /^(?:(?:can|could|would|will) you |please )*(?:read|open)\b/.test(text);
  const asksCount = /\b(?:how many|how much|number of|amount of|count|total)\b/.test(text);
  text = text.replace(/\b(?:how many|how much|(?:the )?(?:total )?(?:number|amount) of|(?:a )?count(?: of)?|(?:the )?total)\b/g, ' ');
  const mailWord = /\b(?:mails?|emails?|emailed|mailed|gmail|inbox|mailbox)\b|\bmy outlook\b/.test(text);
  const provider = /\bgmail\b/.test(text) ? 'gmail' : /\boutlook\b/.test(text) ? 'microsoft' : null;
  const mostRecently = /\bmost recently\b/.test(text);
  // "Who emailed me the most" asks for a ranking.
  if (/\bmost\b(?! recent)/.test(text)) return null;
  const inbox = /\binbox\b/.test(text);
  if (!sender) {
    const replies = /\b(?:hear|heard) back\b|\b(?:any|an?|the|get|got) (?:reply|replies|response|answer)\b/.test(text);
    text = text.replace(/(?: (?:yet|please|already|lately|recently|again|back|at all|newest first|(?:in|on|by|from) (?:my )?(?:gmail|outlook|inbox|email|mailbox|mail)))+$/, '')
      .replace(/\b(?:from|in|on|of) (?:my )?(?:gmail|outlook|inbox|mailbox)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const match = /\bfrom ([\p{L}\d][\p{L}\d@._+&-]*(?: [\p{L}\d@._+&-]+){0,4})$/u.exec(text);
    if (match) {
      // "Mail from me" is what the owner sent.
      if (/^(?:me|us|myself)$/.test(match[1])) return null;
      sender = nameOf(match[1]);
      if (!sender && words(match[1]).some(word => !KNOWN.has(word))) return null;
      if (sender) text = text.slice(0, match.index);
    }
    if (sender && replies) { wroteBack = reply = true; text = text.replace(/\b(?:hear|heard|reply|replies|response|answer)\b/g, ' '); }
  }
  const rest = words(text), numbers = rest.filter(word => Object.hasOwn(NUMBERS, word) || /^[1-9]\d{0,2}$/.test(word));
  if (numbers.length > 1 || rest.some(word => !KNOWN.has(word) && !['unread', ...numbers].includes(word))) return null;
  const plural = /\b(?:emails|mails|messages)\b/.test(text), unread = rest.includes('unread');
  const cameIn = /\b(?:did (?:i|we) (?:get|receive)|have (?:i|we) (?:got|gotten|received)|came|come|arrived?|received)\b/.test(text);
  const arrived = !sender && !asksCount && Boolean(range) && range.end - range.start <= 3 * 86400000 && ARRIVED.test(text.trim());
  // "What is my email" asks for an address. "Check my email" asks for mail.
  const looks = cameIn || /\b(?:check|show|list|see|read|open|pull|look|any|anything|got|have)\b.*\b(?:mails?|emails?|inbox|gmail|mailbox)\b/.test(text) || /\bgive\b.*\b(?:mails|emails)\b/.test(text) || inbox && !/^(?:what|whats) (?:is )?my inbox$/.test(text) ||
    /\b(?:who|anyone|anybody|someone|somebody|miss|missed)\b.*\b(?:emailed|mailed|emails?|mail)\b|\b(?:emails?|mail)\b.*\b(?:miss|missed)\b/.test(text) ||
    /^(?:(?:what|whats) (?:are|were) )?(?:my |the )?(?:emails|mails|(?:gmail|outlook) (?:emails?|mails?|messages))$/.test(text.trim());
  return {
    provider, sender, inbox, range, asksCount, mailWord:mailWord || wroteBack, plural, unread, looks, cameIn, arrived, reply, read,
    fresh:unread || mostRecently || /\b(?:newest|latest|last|recent|recently|new|just)\b/.test(text),
    one:(mostRecently || /\b(?:newest|latest|last|most recent)\b/.test(text)) && !plural && !asksCount,
    asked:numbers.length ? NUMBERS[numbers[0]] ?? Number(numbers[0]) : null,
  };
}

const GREETING = /^(?:(?:hello|hey|hi|ok|okay|please|thanks|thank you|claude|brain)(?: |$))+$/;
/** "Did Quartz write back? Show the latest email from Quartz." is one question. */
function together(all, now) {
  const same = (key, id = value => value) => new Set(all.map(one => one[key]).filter(Boolean).map(id)).size < 2;
  if (!same('provider') || !same('sender', name => name.toLowerCase()) || !same('range', range => `${range.start} ${range.end}`)) return null;
  const first = key => all.find(one => one[key])?.[key] ?? null, any = key => all.some(one => one[key]);
  const range = first('range');
  // The newest mail of all is in today's list, and never in yesterday's.
  if (range && range.end <= now && all.some(one => one.one && !one.range)) return null;
  return { provider:first('provider'), sender:first('sender'), range, asked:first('asked'), one:all.every(one => one.one),
    ...Object.fromEntries(['inbox', 'asksCount', 'mailWord', 'plural', 'unread', 'looks', 'cameIn', 'arrived', 'reply', 'read', 'fresh'].map(key => [key, any(key)])) };
}

/**
 * null for any other question. Otherwise which saved mail to read by its
 * arrival time: { provider, sender, inbox, range, count, all, limit, asked,
 * unread, reply, read }. `all` asks for a whole period, `count` for a number
 * and `read` for the words of the mail. `unsaid` marks "what came in today":
 * nobody said mail, so the answer says that it is only the mail.
 */
export function mailQuestion(query, { now = Date.now(), timeZone = 'UTC', source, from, to } = {}) {
  const question = String(query ?? '');
  if (!question.trim() || question.length > 400) return null;
  const zone = retrievalTimeZone(timeZone), channel = mailChannel(source);
  // After finding a sender, desktop search often sends just their display
  // name and address with a date bound. Do not turn a general contact or
  // topic search into a mailbox query.
  const named = from && (!source || channel) &&
    /^(\p{Lu}[\p{L}'’-]+)(?: \p{Lu}[\p{L}'’.-]*){1,4} ([\w.+-]+@[\w.-]+\.[a-zA-Z]{2,})$/u.exec(question.trim());
  if (named && named[2].split('@')[0].toLowerCase().includes(named[1].toLowerCase())) {
    const range = filterRange({ from, to }, zone);
    if (range && range.start < range.end) return {
      provider:{ gmail:'gmail', outlook:'microsoft' }[channel] ?? null, sender:named[2], inbox:channel === 'inbox',
      range, count:false, all:false, limit:1, asked:null, unread:false, reply:false, read:false,
    };
  }
  const sentences = sentencesOf(question).filter(sentence => !GREETING.test(sentence));
  if (!sentences.length) sentences.push('');
  const instructions = sentences.filter((sentence, i) => i && listing(sentence));
  const facts = sentences.filter(sentence => !instructions.includes(sentence)).map(sentence => readSentence(sentence, now, zone));
  const ask = facts.every(Boolean) ? together(facts, now) : null;
  if (!ask || !ask.mailWord && !channel && !ask.arrived) return null;
  const { inbox, asksCount, unread, fresh, one, asked, reply } = ask;
  const provider = ask.provider ?? { gmail:'gmail', outlook:'microsoft' }[channel] ?? null;
  // Say the name back the way it was typed, "O'Brien" and not "o brien". A
  // comma means more than one name.
  let { sender } = ask;
  const spelled = sender?.split(/[^\p{L}\p{M}\d]+/u).filter(Boolean).join("(?:['’]s)?[^\\p{L}\\p{M}\\d]{1,3}");
  if (spelled) sender = new RegExp(`(?<![\\p{L}\\d])${spelled}(?![\\p{L}\\d])`, 'iu').exec(question.normalize('NFKC'))?.[0] ?? sender;
  if (sender?.includes(',')) return null;

  const limits = filterRange({ from, to }, zone);
  if (limits?.start >= limits?.end) return null;
  let { range } = ask;
  if (limits) {
    const both = range && { ...range, start:Math.max(range.start, limits.start), end:Math.min(range.end, limits.end) };
    range = !both || both.start >= both.end ? limits : both.start === range.start && both.end === range.end ? range : { start:both.start, end:both.end };
  }
  if (!fresh && !range && !sender && !ask.looks && !channel) return null;
  // "How many new emails do I have" and "how many emails came in" mean today's.
  // "How many emails do I have" does not.
  if (asksCount && !range && !sender) {
    if (!fresh && !ask.cameIn) return null;
    range = readDates('today', now, zone).range;
  }
  const all = Boolean(range) && !one && !asked && !asksCount;
  const limit = asksCount ? 3 : asked ? Math.min(asked, NEWEST_MAIL_WINDOW) : all ? NEWEST_MAIL_WINDOW
    : ask.plural || !fresh && !sender || channel && !ask.mailWord && !one ? 5 : 1;
  return { provider, sender, inbox, range, count:asksCount, all, limit, asked, unread, reply,
    read:ask.read || instructions.some(sentence => CONTENT.test(sentence)), ...(ask.mailWord || channel ? {} : { unsaid:true }) };
}
