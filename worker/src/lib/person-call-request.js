import { oneEditApart } from './retrieval-expansion.js';
/**
 * Recognise "my last call with Casey" and the everyday ways to say it.
 *
 * Such a question is about time. Ranked search reads it as words, so an old
 * note that repeats "last call with Casey" beats the call saved this morning.
 * This module only recognises the request. person-calls.js compares the saved
 * calls by their start time.
 *
 * The rule is grammar, not a list of allowed sentences: a call word tied to a
 * recency word, a day or a person. An appointment, an invoice or a "call
 * center" returns null and keeps ordinary search. A name is a guess until a
 * saved call shows it. `sure` marks the names that the sentence introduces
 * ("with Casey") apart from words that are merely left over.
 */
const set = text => new Set(text.split(/\s+/));

const CALL = set('call calls meeting meetings mtg mtgs interview interviews huddle huddles standup standups');
// These name other things too, so they need a person or a recency word.
const APP = set('zoom zooms facetime');
const TALK = set('chat chats conversation conversations convo session sessions discussion discussions sync syncs talk cal time');
const TEXT = set('text texts imessage imessages sms whatsapp');
const RECENT = set('last latest newest recent previous');
const NOT_CALL_AFTER = set(`center centre centers option options sheet sheets log logs list waiting forwarding tracking button number
  numbers plan plans rate rates script scripts room rooms link links invite invites invitation invitations request requests template
  templates invoice invoices bill bills billing charge charges payment payments receipt receipts subscription subscriptions cost costs
  fee fees account accounts price prices pricing refund refunds password app license settings connection connector rail zone zones
  sync synced sign login outage error errors install upgrade of`);
const NOT_CALL_BEFORE = set('margin capital roll curtain earnings next upcoming first earliest every');
const MET = set('met spoke spoken talked chatted discussed called texted messaged saw seen');
const MEET = set('meet meeting speak talk chat discuss call text message see zoom facetime');
const SETTLED = set('decide decided agree agreed cover covered');
const SAID = set(`say said tell told mention mentioned want wanted need needed ask asked agree agreed promise promised decide decided think
  thought suggest suggested propose proposed offer offered share shared explain explained describe described commit committed report
  reported quote quoted request requested raise raised give gave send sent`);
const HELPER = set('did does do has had have was were would time');
const JOIN = set('and plus');
const SELF = set('i me myself we us you');
const OWNED = set('my our the a an your his their');
const TITLE = set('mr mrs ms miss dr prof');
const DAY_NAMES = 'sunday monday tuesday wednesday thursday friday saturday'.split(' ');
const MONTH_NAMES = 'january february march april may june july august september october november december'.split(' ');
const DATE_WORDS = set([...DAY_NAMES, ...MONTH_NAMES, ...[...DAY_NAMES, ...MONTH_NAMES].map(name => name.slice(0, 3)),
  'today tonight yesterday tomorrow morning afternoon evening night noon day days week weeks weekend month months year years quarter ago date dates'].join(' '));
// Words around a call in a question or a search line. Whatever is left over
// may be a name, and is only believed when a saved call shows it.
const COMMON = set(`about action actions after agenda all also am any anyone anything are around as at attended be been before being between both
  brief briefly bullet bullets but by came can catch come commitment commitments concern concerns could deal decision decisions detail details done due
  during each else ever everyone everybody exact exactly few find follow followup followups for from full get go going good guest guests happen
  happened he her here hers highlight highlights him how idea ideas if important in info into is issue issues it item items its join joined just
  key know lately least let list long look main make made many may maybe memo minutes more most much new no nobody not note notes now of off on one
  ones only open or other out outcome outcomes over overview own owner owners owns participant participants past people person place please point
  points present problem problems pull question questions quick quickly raw re read recap recently record recorded recording recordings regarding
  remind responsible result results she should show since so some somebody someone something speaker speakers status step steps still subject
  summaries summarise summarize summarized summary take takeaway takeaways task tasks than that them then there these they thing things this
  those through to todo todos together topic topics transcript transcripts under up update updates use very vs well what whats when where
  which while who whom whose why will with without word words work yes yet answer another assigned attendee attendees two three four five
  six seven eight nine ten couple next to-do to-dos dos follow-up follow-ups ups assignment assignments homework deliverable deliverables left
  got receive received unread`);
const GROUP = set('team teams company folks guys group office side client clients people person firm');
// Services and assistants are connected to a Brain. Nobody meets them on a call.
const SERVICE = set('google gmail drive onedrive outlook dropbox quickbooks stripe plaid notion slack hubspot claude chatgpt gpt codex zoom granola otter teams');
const NUMBER = { two: 2, couple: 2, three: 3, few: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const APPOINTMENT = /\b(?:tomorrow|upcoming|next (?:call|meeting|zoom|week|month|time|mon|tues|wednes|thurs|fri|satur|sun)|(?:re)?schedule[ds]?|calendar|book|set up|arrange|cancel|prep(?:are)?|still on|do(?:es)? [a-z' ]{1,30}have(?! (?:from|to)\b)|have i got|am i|are we|is there|are there|when(?:'s| is)|what time is|will i|should i)\b/;
const MONEY = /\b(?:how much|pay|paid|spend|spent|costs?|charged?|balance|invoices?|owed?|revenue|refund(?:ed)?)\b/;
const COUNTING = /\b(?:how many|how often|number of)\b/;
// What somebody has to do because of a call. It stands in the notes, or at the end.
const STEPS = /\b(?:(?:have|need|got|supposed|left) to do|(?:should|must|do) i do|next steps?|action (?:items?|points?)|to[- ]?dos?|follow[- ]?ups?|tasks?|assign(?:ed|ments?)|homework|deliverables?|promised?|commit(?:ted|ments?)|agreed?|agreements?)\b/;
const CONTENT = /\b(?:decided?|decisions?|discuss(?:ed)?|talk(?:ed)?|sa(?:id|y)|agreed?|summar(?:y|ies|i[sz]e)|recap|notes?|transcripts?|action items?|next steps?|follow ?ups?|takeaways?|happened|cover(?:ed)?|(?:key|main) points?|important|was|were|did|had)\b/;

export const foldName = value => String(value ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
export const nameWords = value => foldName(value).match(/[\p{L}\p{N}]+/gu) || [];

/* ------------------------------------------------------------ local days */

export function callTimeZone(value) {
  if (!value) return null;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: String(value) }).resolvedOptions().timeZone; } catch { return null; }
}
export const localDay = (ms, timeZone) => new Intl.DateTimeFormat('en-CA', {
  timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
export const addDays = (day, amount) => new Date(Date.parse(day + 'T00:00:00Z') + amount * 86_400_000).toISOString().slice(0, 10);
export const longDay = day => new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(Date.parse(day + 'T12:00:00Z'));
const capital = word => word[0].toUpperCase() + word.slice(1);
export function realDay(year, month, day) {
  const key = [String(year).padStart(4, '0'), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
  const time = Date.parse(key + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === key ? key : null;
}
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const monthNumber = name => MONTH_NAMES.findIndex(full => full.startsWith(name.slice(0, 3))) + 1;

/** The local days a question names, as inclusive YYYY-MM-DD keys. */
function askedDays(text, today, { nearOnly = false } = {}) {
  const days = (start, end, label) => start && end ? { start, end, label } : null;
  const back = amount => addDays(today, -amount);
  const amount = value => NUMBER[value] || Number(value);
  const [year, thisMonth] = today.split('-').map(Number);
  const weekday = new Date(today + 'T00:00:00Z').getUTCDay();
  const monday = back((weekday + 6) % 7);
  const wholeMonth = (y, n, label) => days(realDay(y, n, 1), addDays(n === 12 ? realDay(y + 1, 1, 1) : realDay(y, n + 1, 1), -1), label);
  let m;
  if (/\b(?:today|tonight|this (?:morning|afternoon|evening))\b/.test(text)) return days(today, today, 'today');
  if (/\b(?:yesterday|last night)\b/.test(text)) return days(back(1), back(1), 'yesterday');
  if ((m = /\b(\d{1,3}|two|three|four|five|six|seven|a) (day|week)s? ago\b/.exec(text))) {
    const span = (m[1] === 'a' ? 1 : amount(m[1])) * (m[2] === 'week' ? 7 : 1), near = m[2] === 'week' ? 3 : 0;
    return days(back(span + near), back(span - near), m[0]);
  }
  if ((m = /\b(?:last|past|previous) (\d{1,3}|two|three|four|five|six|seven|few|couple(?: of)?) (day|week|month)s?\b/.exec(text))) {
    return days(back(amount(m[1].split(' ')[0]) * { day: 1, week: 7, month: 31 }[m[2]]), today, 'in the ' + m[0]);
  }
  if (/\bthis week\b/.test(text)) return days(monday, today, 'this week');
  if (/\blast week\b/.test(text)) return days(addDays(monday, -7), addDays(monday, -1), 'last week');
  if (/\bpast week\b/.test(text)) return days(back(7), today, 'in the past week');
  if (/\bthis month\b/.test(text)) return wholeMonth(year, thisMonth, 'this month');
  if (/\blast month\b/.test(text)) return thisMonth === 1 ? wholeMonth(year - 1, 12, 'last month') : wholeMonth(year, thisMonth - 1, 'last month');
  if ((m = /\b(last )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/.exec(text))) {
    const ago = (weekday - DAY_NAMES.indexOf(m[2]) + 7) % 7 || (m[1] ? 7 : 0);
    return days(back(ago), back(ago), 'on ' + capital(m[2]));
  }
  // "The December 5 invoice on our last call" dates the invoice, not the call.
  if (nearOnly) return null;
  const pastYear = (n, d) => realDay(year, n, d) <= today ? year : year - 1;
  const oneDay = (y, n, d) => { const key = realDay(y, n, d); return key && days(key, key, 'on ' + longDay(key)); };
  if ((m = /\b(20\d\d)-(\d\d)-(\d\d)\b/.exec(text))) return oneDay(+m[1], +m[2], +m[3]);
  if ((m = new RegExp(`\\b${MONTH}\\.? (\\d{1,2})(?:st|nd|rd|th)?\\b(?:,? (20\\d\\d))?`).exec(text))) {
    return oneDay(+(m[3] || pastYear(monthNumber(m[1]), +m[2])), monthNumber(m[1]), +m[2]);
  }
  if ((m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?(?: of)? ${MONTH}\\b(?:,? (20\\d\\d))?`).exec(text))) {
    return oneDay(+(m[3] || pastYear(monthNumber(m[2]), +m[1])), monthNumber(m[2]), +m[1]);
  }
  if ((m = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}|\d\d))?\b/.exec(text))) {
    const [n, d] = +m[1] > 12 ? [+m[2], +m[1]] : [+m[1], +m[2]];
    return oneDay(m[3] ? (m[3].length === 2 ? 2000 : 0) + +m[3] : pastYear(n, d), n, d);
  }
  if ((m = new RegExp(`\\b(?:in|during) ${MONTH}\\b(?:,? (20\\d\\d))?`).exec(text))) {
    const n = monthNumber(m[1]);
    return wholeMonth(+(m[2] || (n <= thisMonth ? year : year - 1)), n, 'in ' + capital(MONTH_NAMES[n - 1]));
  }
  return null;
}

/* ------------------------------------------------------------ the words */

function plainText(query) {
  return query.normalize('NFKC').replace(/[‘’`´]/g, "'").replace(/[“”]/g, '"')
    // Today's date, added by an assistant, is not the day of the call.
    .replace(/\(?\b(?:as of|today is|today's date is|current date(?: is|:)?|it is now)\s+(?:today|now|(?:\w+day,?\s+)?(?:[a-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+20\d\d)?|20\d\d-\d\d-\d\d|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?))\)?/gi, ' . ')
    .replace(/\b(?:1\s?[:-]\s?1s?|(?:one|1)[ -]on[ -](?:one|1)s?|(?:catch|sync|stand|sit)[ -]?(?:up|down)s?|caught up|check[ -]?ins?)\b/gi, 'meeting')
    .replace(/\b(?:phone|video|voice|conference|zoom|teams|skype|facetime|whatsapp|google meet)\s+(?:call|meeting|chat|conversation|session)(s?)\b/gi, 'call$1')
    .replace(/\b(?:text|imessage|sms|whatsapp)\s+(?:message|thread|conversation|chat)(s?)\b/gi, 'text$1')
    .replace(/\bw(?:\/\s*|\s+(?=\p{L}))/giu, 'with ');
}

function tokens(text) {
  const list = [];
  let edge = true, comma = false;
  for (const [raw] of text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'@._+-]*|\S/gu)) {
    if (!/^[\p{L}\p{N}]/u.test(raw)) {
      if (/[,&/+<>]/.test(raw)) comma = true; else edge = true;
      continue;
    }
    const end = /[.'_+-]*$/.exec(raw)[0], kept = raw.slice(0, raw.length - end.length), owned = /'s$/i.test(kept);
    let word = foldName(owned ? kept.slice(0, -2) : kept);
    if (/^m\w{4,6}g$/.test(word) && oneEditApart(word, 'meeting')) word = 'meeting';
    if (TITLE.has(word)) continue;
    list.push({ word, owned, edge, comma, cap: /^\p{Lu}/u.test(raw), accent: /[^\x00-\x7f]/.test(kept) });
    edge = end.includes('.') && kept.length > 1;
    comma = false;
  }
  return list;
}

const isDate = word => DATE_WORDS.has(word) || /^\d/.test(word);
const isNoun = word => CALL.has(word) || APP.has(word) || TALK.has(word) || TEXT.has(word);
const PLAIN = [COMMON, RECENT, OWNED, SELF, JOIN, HELPER, MET, MEET, SETTLED, SAID];
const isPlain = word => isDate(word) || isNoun(word) || PLAIN.some(words => words.has(word));
const isTopic = word => /^(?:about|regarding|re|where)$/.test(word || '');
const FILLER = [COMMON, RECENT, OWNED, SELF, JOIN, HELPER, MET, MEET, SETTLED];

/** "About the new roof": the words that name the topic, up to `end`. */
function topicWords(list, start, people) {
  const spoken = people.flatMap(item => item.words), words = new Set();
  let end = start;
  for (let i = start; i < list.length && !list[i].edge && words.size < 4; i++) {
    const { word } = list[i];
    // "The offer" is a thing, although "they offer" is what somebody said. A
    // word with an accent can be saved in more than one way, so it is left out.
    if (list[i].accent || isDate(word) || FILLER.some(set => set.has(word)) || (SAID.has(word) && !/^(?:offer|quote|request|report|share|promise|raise)$/.test(word))) continue;
    for (const part of nameWords(word)) if (/^[a-z0-9]{2,24}$/.test(part) && !spoken.includes(part)) { words.add(part); end = i; }
  }
  return { words: [...words], end };
}

/** Read "Casey Rowe, Riley and my accountant" from its first word. */
function namesFrom(list, start) {
  const people = [];
  let words = [], sure = true;
  const keep = () => { if (words.length) people.push({ words, sure }); words = []; sure = true; };
  for (let i = start; i < list.length && people.length < 3; i++) {
    const { word, owned, edge, comma, cap } = list[i];
    if (i > start && edge) break;
    if (comma || JOIN.has(word)) keep();
    if (JOIN.has(word) || SELF.has(word) || word === 'both') continue;
    if (!words.length && OWNED.has(word)) { sure = false; continue; }
    // Will, May and Mark are names after "with". Only a capital shows it later.
    const named = !isPlain(word) || (!words.length && ((cap && !edge) || (i === start && /^(?:will|may|june|april|august)$/.test(word))));
    if (!named || words.length === 4 || (words.length && GROUP.has(word))) break;
    words.push(...nameWords(word.split('@')[0]));
    if (owned) break;
  }
  keep();
  return people;
}

/** Read the name that ends at `end`, as in "Casey Rowe's last call". */
function namesBefore(list, end) {
  const words = [];
  let i = end;
  for (; i >= 0 && words.length < 4; i--) {
    if (isPlain(list[i].word) || (i < end && (list[i].owned || list[i + 1].edge || list[i + 1].comma))) break;
    words.unshift(...nameWords(list[i].word));
  }
  return words.length ? [{ words, sure: !OWNED.has(list[i]?.word) || list[end].owned }] : [];
}

/** "Casey and I", "did Casey say", "what Casey said", "Casey's concerns". */
function subjects(list) {
  const first = found => found.length ? found : null;
  for (let i = 0; i < list.length; i++) {
    const { word, owned } = list[i];
    let found = null;
    if (SELF.has(word)) {
      found = (JOIN.has(list[i + 1]?.word) && first(namesFrom(list, i + 2))) ||
        (JOIN.has(list[i - 1]?.word) && first(namesBefore(list, i - 2)));
    } else if (HELPER.has(word) && list[i + 1] && !list[i + 1].edge && !SELF.has(list[i + 1].word)) {
      let end = i + 1;
      while (end < list.length && end <= i + 5 && (OWNED.has(list[end].word) || JOIN.has(list[end].word) || !isPlain(list[end].word))) end++;
      if (end < list.length) found = first(namesFrom(list.slice(0, end), i + 1));
    } else if ((SAID.has(word) || MET.has(word)) && i > 0 && !list[i].edge) {
      // "The file called budget" names a file, not a caller.
      found = word === 'called' && list[i + 1] && !isPlain(list[i + 1].word) ? null : first(namesBefore(list, i - 1));
    }
    if (!found && owned && !isPlain(word)) found = first(namesBefore(list, i));
    if (found) return found;
  }
  return [];
}

/** Leftover words of a search line. Believed only when a saved call shows them. */
function leftovers(list) {
  const people = [];
  let words = [];
  for (const item of [...list, null]) {
    const usable = item && !isPlain(item.word) && !SERVICE.has(item.word) && !GROUP.has(item.word);
    if (words.length && (!usable || item.edge || item.comma)) { people.push({ words: words.slice(0, 4), sure: false }); words = []; }
    if (usable) words.push(...nameWords(item.word));
  }
  return people.slice(0, 3);
}

/* ------------------------------------------------------------ the request */

/** A call word with what stands around it: "my last two calls with Casey". */
function callPhrase(list, searchLine) {
  const at = i => list[i]?.word;
  for (let i = 0; i < list.length; i++) {
    const word = at(i);
    // "The call of duty" is a name. "The call of this morning" is a call.
    const dated = at(i + 1) === 'of' && list.slice(i + 2, i + 4).some(item => isDate(item.word));
    if (!isNoun(word) || (NOT_CALL_AFTER.has(at(i + 1)) && !dated) || NOT_CALL_BEFORE.has(at(i - 1))) continue;
    let recent = false, linked = false, count = 0, j = i - 1;
    const qualifiers = [];
    for (; j >= 0 && i - j <= 5 && !list[j + 1].edge && !list[j + 1].comma; j--) {
      const before = at(j);
      if (RECENT.has(before) && !DATE_WORDS.has(at(j + 1))) { recent = linked = true; continue; }
      if (NUMBER[before] || /^(?:[2-9]|10)$/.test(before)) { count = NUMBER[before] || Number(before); continue; }
      if (OWNED.has(before) || /^(?:most|very|this|that|of)$/.test(before)) { linked = linked || OWNED.has(before); continue; }
      if (list[j].owned || isPlain(before)) break;
      qualifiers.unshift(before);
    }
    const near = j >= 0 && i - j <= 5 && !list[j + 1].edge ? list[j] : null;
    // "Did I last call Casey" and "did Casey call me" are verbs. The contact
    // rule below reads those.
    const day = Boolean(near && isDate(near.word));
    if (MEET.has(word) && ((near && SELF.has(near.word)) || SELF.has(at(i + 1)) ||
      (!linked && !day && list.slice(0, i).some(item => /^(?:did|have|has|had)$/.test(item.word))))) continue;
    let link = -1;
    for (let k = i + 1; k < list.length && k <= i + 7 && !list[k].edge; k++) {
      if (/^(?:with|between)$/.test(at(k)) || (k === i + 1 && /^(?:from|to)$/.test(at(k)))) { link = k; break; }
      if (!isPlain(at(k)) || isTopic(at(k))) break;
    }
    let people = link > 0 ? namesFrom(list, link + 1) : [];
    if (!people.length && near?.owned && !isPlain(near.word)) people = namesBefore(list, j);
    let next = people.length && link > 0 ? link + 1 : i + 1;
    if (people.length && link > 0) {
      const spoken = people.flatMap(person => person.words);
      while (next < list.length && !list[next].edge && (JOIN.has(at(next)) || OWNED.has(at(next)) || SELF.has(at(next)) ||
        nameWords(at(next).split('@')[0]).some(part => spoken.includes(part)))) next++;
    }
    // Beside a person it picks the newest call with that person about it.
    const topicAt = isTopic(at(next)) && !list[next].edge && list[next + 1] && !list[next + 1].edge ? next + 1 : 0;
    if (topicAt && !recent && !day) return { topic: true };
    if (!people.length && at(i + 1) === 'for' && !list[i + 1].edge && !recent) continue;
    if (!people.length && !CALL.has(word) && !TEXT.has(word) && !(APP.has(word) && (recent || searchLine)) && !(word === 'time' && recent)) continue;
    if (TEXT.has(word) && !recent && !linked && !/s$/.test(word)) continue;
    return { kind: TEXT.has(word) ? 'text' : 'call', people, qualifiers, recent, count, topicAt, time: word === 'time',
      plural: /s$/.test(word) && word !== 'sms', linked: linked || day || people.length > 0, which: /^(?:what|which|all|any)$/.test(near?.word) };
  }
  return null;
}

/** "When did I last speak to Casey?" has a contact verb and no call word. */
function contactPhrase(list, lower, today, lastTime) {
  const at = i => list[i]?.word;
  const helped = /\b(?:did|have|has|had)\b/.test(lower), days = askedDays(lower, today);
  const asksWhen = text => lastTime || /\b(?:when|how long|what day|last|recently|lately|ever|have i|have we)\b/.test(text);
  const timed = Boolean(days) || asksWhen(lower);
  for (let i = 0; i < list.length; i++) {
    const word = at(i);
    // "The call center" has a noun. "Did I call Casey" has the verb.
    const verb = MEET.has(word) && !OWNED.has(at(i - 1)) && !NOT_CALL_AFTER.has(at(i + 1));
    const contact = MET.has(word) || (verb && (helped || lastTime));
    if (!contact && !SETTLED.has(word)) continue;
    const link = [1, 2].map(step => i + step).find(k => /^(?:with|to)$/.test(at(k)) && (k === i + 1 || /^(?:up|about|on)$/.test(at(i + 1))));
    let people = link ? namesFrom(list, link + 1) : [];
    if (!people.length) people = subjects(list);
    if (!people.length && contact && !/^discuss/.test(word) && [1, 2, 3].some(step => SELF.has(at(i - step)))) people = namesFrom(list, i + 1);
    const later = list.findIndex((item, k) => k > i && item.word === 'with');
    if (!people.length && later > 0) people = namesFrom(list, later + 1);
    // "Who texted me today" names nobody and asks for the texts of a day.
    if (!people.length && days && /^(?:text|texted|messaged)$/.test(word) && /^(?:me|us)$/.test(at(i + 1))) {
      return { kind: 'text', people, qualifiers: [], recent: false, count: 0, linked: true, plural: true, topicAt: 0 };
    }
    if (!people.length) continue;
    // "Talked to Casey about the lease" is a topic. "What did we talk about" is not.
    const topic = /^discuss/.test(word) ? i : list.findIndex((item, k) => k > i && isTopic(item.word));
    const topicAt = topic >= 0 && list[topic + 1] && (OWNED.has(at(topic + 1)) || !isPlain(at(topic + 1))) ? topic + 1 : 0;
    // "About the last invoice" dates the invoice, not the talk.
    if (topicAt && !askedDays(lower, today, { nearOnly: true }) && !asksWhen(list.slice(0, topic).map(item => item.word).join(' '))) return { topic: true };
    // Without a day or "last", only "what did Casey and I talk about" is about time.
    if (!timed && !(helped && list.slice(i + 1).every(item => isPlain(item.word) || people.some(person => person.words.includes(item.word))))) continue;
    if (SETTLED.has(word) && !days && !lastTime && !/\b(?:last|recently|lately)\b/.test(lower)) continue;
    // A visit is often not a call, so nothing may be said to be missing.
    if (/^(?:see|saw|seen)$/.test(word)) people = people.map(person => ({ ...person, sure: false }));
    return { kind: /^(?:text|texted|message|messaged)$/.test(word) ? 'text' : 'call', people, qualifiers: [], recent: true, count: 1, linked: true, topicAt,
      dated: !lastTime && !/\b(?:last|latest|recently|lately)\b/.test(lower) };
  }
  return null;
}

/**
 * @returns {null | {kind:'call'|'text', people:{words:string[],sure:boolean}[], about:string[], recent:boolean,
 *   line:boolean, count:number, days:null|{start:string,end:string,label:string}}}
 * `recent` means that the newest call, or a named day, is what was asked for.
 * `about` has the topic words that stand behind the person: "with Casey about the roof".
 * `line` marks a bare search line such as "Casey Rowe call notes". It asks for
 * the newest call only when every word that is left over is a person.
 */
export function personCallRequest(query, { now = Date.now(), timeZone = null, owner = null, source = null, dated = false } = {}) {
  if (typeof query !== 'string' || !query.trim() || query.length > 400 || !Number.isFinite(now)) return null;
  // "Yesterdays meeting", as it is typed on a phone.
  const text = plainText(query).replace(/\b(yesterday|today|tonight)s\b/gi, "$1's"), lower = text.toLowerCase(), list = tokens(text);
  if (!list.length || list.length > 60 || COUNTING.test(lower) || /^(?:draft|write|send|reply|compose|email)$/.test(list[0].word)) return null;
  const today = localDay(now, timeZone), lastTime = /\blast time\b/.test(lower);
  // A desktop assistant may ask for the day's conversations before it
  // knows which of them have replies. Compare both writers on that read.
  const textList = dated && list.every(item => /^(?:messages?|conversations?|texts?|imessages?|sms|received|incoming|outgoing|sent)$/.test(item.word)) &&
    (/\b(?:texts?|imessages?|sms)\b/.test(lower) || /^(?:imessages?|messages?|sms)$/i.test(source));
  if (textList || (/\b(?:texts?|texted|imessages?|sms)\b/.test(lower) && !/\b(?:about|regarding|from (?!yesterday|today|last|this))/.test(lower) &&
    /\b(?:unanswered|unreplied|(?:haven't|didn't|not|never|no|need|needs|without|yet to) (?:a |my |been )?(?:reply|replied|respond|responded|response|answer|answered|text back))\b/.test(lower))) {
    return { kind:'text', review:'replies', people:[], about:[], count:1, days:askedDays(lower, today), recent:true };
  }
  const question = /^(?:what|when|who|which|where|how|did|do|does|have|has|is|are|was|were|can|could|please|tell|show|summari[sz]e|give|recap)$/.test(list[0].word);
  const searchLine = !question && list.length <= 12;

  let found = callPhrase(list, searchLine);
  if (found?.topic) return null;
  if (!found || found.time || (!found.people.length && !found.recent)) {
    const contact = contactPhrase(list, lower, today, lastTime);
    if (contact?.topic) return null;
    found = contact || (found?.time && !found.people.length ? null : found);
  }
  if (!found && /zoom|granola|meeting|transcript|otter|fireflies|fathom|(?:^|[_-])calls?\b/i.test(source || '')) {
    found = { kind: 'call', people: [], qualifiers: [], recent: /\b(?:last|latest|newest|recent)\b/.test(lower), count: 1, linked: false };
  }
  if (!found) return null;
  if (lastTime) found.recent = true;
  const steps = found.kind === 'call' && STEPS.test(lower);
  // "What should I do after yesterday's meeting" comes from a call that is over.
  const fromCall = steps && /\b(?:from|after)\b/.test(lower);
  // An appointment is a calendar question unless the past is asked for too.
  if ((APPOINTMENT.test(lower) && !fromCall || MONEY.test(lower)) && !found.recent) return null;

  let { people } = found;
  const { topicAt } = found;
  if (!people.length) people = subjects(topicAt ? list.slice(0, topicAt) : list);
  // "Last call about the lease" asks for a topic, and ranking finds topics.
  if (topicAt && !people.length) return null;
  if (!people.length && found.qualifiers.length) people = [{ words: found.qualifiers.slice(0, 4), sure: false }];
  if (!people.length) people = leftovers(list);

  // The owner is on nearly every call, so the owner's own name selects nothing.
  // "What did Casey and I discuss on December 21" dates the talk itself.
  const about = topicAt ? topicWords(list, topicAt, people) : null;
  const when = about ? list.filter((_, i) => i < topicAt || i > about.end).map(item => item.word).join(' ') : lower;
  const mine = nameWords(owner), days = askedDays(when, today, { nearOnly: Boolean(about) || (found.recent && !found.dated) });
  if (people.length && people.every(person => person.words.every(word => SERVICE.has(word)))) return null;
  people = people.map(person => {
    const rest = person.words.filter(word => !mine.includes(word));
    if (rest.length === person.words.length) return person;
    if (!rest.length) return person.words.length === 1 && people.length === 1 && person.sure && mine.length > 1 ? { ...person, notOwner: true } : null;
    // "Casey Rowe Morgan" is a name beside the owner's. "Morgan Lee" is a person.
    return !person.sure || rest.length > 1 ? { ...person, words: rest } : { ...person, spare: rest };
  }).filter(Boolean);
  if (!people.length) {
    // Without a person it must be about calls that took place: a day that is
    // over, or words about the past. "My meetings today" asks for the calendar.
    // Texts are never an appointment, so their day is enough: "any texts last night".
    if (found.kind === 'text' ? !found.recent && !days
      : !found.recent && !(days && (found.linked || found.which || fromCall) && (days.end < today || CONTENT.test(lower) || fromCall && days.end <= today))) return null;
  } else if (!found.linked && !found.recent && !days && question && !people.some(person => person.sure)) return null;
  const count = found.count || (/\b(?:second|2nd|next)[ -]to[ -]last\b|\bbefore (?:the )?last\b/.test(lower) ? 2 : found.plural ? (days ? 5 : 3) : 1);
  return { kind: found.kind, people: people.slice(0, 3), about: about?.words || [], count: Math.min(count, 5), days, steps, line: searchLine && !found.plural,
    recent: Boolean(found.recent || days || (!found.plural && found.linked && (question || people.some(person => person.sure)))) };
}
