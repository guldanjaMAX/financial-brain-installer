/**
 * The words of an answer about saved mail: what came in, when, and when the
 * mailbox was last loaded. Every time is on the owner's own clock.
 *
 * Mail that could not be read and checked yet is named by the time it came in
 * and by nothing else: its sender or its subject can hold the very thing the
 * safety check keeps back. Mail that the finished check keeps back is counted,
 * without its time.
 */
import { documentRecordTitle, markerSafe } from './document-answer-reading.js';
import { googleContentNotice } from './google-content-debt.js';
import { NEWEST_MAIL_WINDOW, mailChannel } from './mail-question.js';
import { retrievalTimeZone, zonedParts } from './query-intent.js';

const PROVIDER = { gmail:'Gmail', microsoft:'Outlook' };
const HEADER = /^(?:From|To|Cc|Date|Received|Subject|Outlook folder|Attachments(?: \(contents not read\))?):/i;

/** A screened message in two parts: its header lines and its own words. */
function partsOf(row) {
  const notice = googleContentNotice(row.google_content_obligation), prefix = `[${row.title}]\n\n`;
  let text = row.snippet || '';
  if (notice && text.startsWith(notice + '\n')) text = text.slice(notice.length + 1);
  if (text.startsWith(prefix)) text = text.slice(prefix.length);
  // Outlook mail can start with a short note about its attachments.
  const note = row.source_kind === 'microsoft' && !HEADER.test(text) ? text.slice(0, 220).indexOf('\n\nOutlook folder: ') : -1;
  if (note > 0) text = text.slice(note + 2);
  const head = text.slice(0, 4096).split(/\r?\n\r?\n/, 1)[0], headers = head.split(/\r?\n/);
  return headers.every(line => HEADER.test(line)) ? { headers, body:text.slice(head.length) } : { headers:[], body:text };
}

/**
 * The sender in the opening block of a screened message. A quoted reply, the
 * body and private metadata must not supply one.
 */
export function mailFrom(row) {
  const from = partsOf(row).headers.filter(line => /^From:/i.test(line));
  return from.length === 1 && from[0].length <= 512 ? from[0].slice(5).trim().replace(/^<([^<>]+)>$/, '$1') || null : null;
}

export const mailWords = row => partsOf(row).body.replace(/\s+/g, ' ').trim();
// The answer quotes this much of one email when the question asks what it
// says, and only the first words of each when it shows several.
const SAYS_MAX = 1_000, STARTS_MAX = 100;

// A question about a whole period or a number. "The newest one from today" is
// not: it asks for one mail.
const wholePeriod = status => Boolean(status.ask.count || status.ask.range) && !status.missed;

/**
 * Saved mail that belongs in this answer and cannot be read yet. For "my
 * newest email" that is only the mail that came in with the one shown or
 * after it.
 */
export function mailNotReady(status, rows) {
  if (status.failed) return { times:[], count:0 };
  const shown = rows.map(row => Date.parse(row.ts)).filter(Number.isFinite);
  if (wholePeriod(status) || !shown.length) return { times:status.waiting, count:status.waitingTotal };
  const oldest = Math.min(...shown);
  return { times:status.waiting.filter(mail => mail.time >= oldest),
    count:(status.waitingAfter[oldest] ?? 0) + status.waiting.filter(mail => mail.time === oldest).length };
}

export function mailGaps(status, setAside) {
  const gaps = [];
  const add = (type, detail) => gaps.push({ type, detail, missing:detail });
  if (status.failed) add('gmail_receipt_lookup_failed', 'The saved mail could not be put in order of arrival. A newer email may exist.');
  if (status.missed) add('gmail_receipt_missing', 'No saved email matches the day or the sender in the question. The newest saved email is shown instead.');
  if (status.missingDate) add('gmail_receipt_missing', 'Some saved emails have no time that can be trusted, so one of them could be newer.');
  if (status.missingLabels) add('gmail_receipt_missing', 'Some saved emails do not say if they were sent to you or by you.');
  if (status.tied && !setAside) add('gmail_receipt_tie', status.moreTies
    ? 'More than two emails came in at the same time. This answer may not show them all.' : 'Two emails came in at the same time.');
  if (setAside) add('gmail_receipt_withheld', 'Some saved emails could not be shown, so a newer one may exist.');
  return gaps;
}

const number = value => value.toLocaleString('en-US');
const emails = (count, kind = '') => `${number(count)} ${kind}${count === 1 ? 'email' : 'emails'}`;
const are = count => count === 1 ? 'is' : 'are';
const them = count => count === 1 ? 'it' : 'them';
const series = items => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
const latestFirst = (a, b) => b.time - a.time;
/** Words from a message or a question stay inside their quotes, and a "[2]" in them never looks like a source. */
function quoted(value, max) {
  const letters = [...String(value).replace(/\s+/g, ' ').trim().replaceAll('"', "'").replace(/\[(\d+)\]/g, '($1)')];
  return markerSafe(JSON.stringify(letters.length > max ? letters.slice(0, max - 1).join('') + '…' : letters.join('')));
}

/** Times the way the owner reads a clock. */
export function ownerClock(timeZone, now = Date.now()) {
  const zone = retrievalTimeZone(timeZone);
  const format = options => {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone:zone, ...options });
    return time => formatter.format(time).replace(/\s/g, ' ');
  };
  const hour = format({ hour:'numeric', minute:'2-digit' });
  const weekday = format({ weekday:'long', month:'long', day:'numeric' });
  const month = format({ month:'long', year:'numeric' });
  const short = format({ weekday:'short', month:'short', day:'numeric' });
  const dayOf = time => {
    const { year, month:m, day } = zonedParts(time, zone);
    return Date.UTC(year, m - 1, day);
  };
  const year = time => {
    const own = new Date(dayOf(time)).getUTCFullYear();
    return own === new Date(dayOf(now)).getUTCFullYear() ? '' : `, ${own}`;
  };
  const near = time => ({ 0:'today', 86400000:'yesterday' })[dayOf(now) - dayOf(time)];
  const written = time => weekday(time) + year(time);
  const day = time => near(time) ? `${near(time)}, ${written(time)}` : written(time);
  const on = time => (near(time) ? '' : 'on ') + day(time);
  const midnight = time => {
    const parts = zonedParts(time, zone);
    return !parts.hour && !parts.minute && !parts.second;
  };
  return {
    hour, at:time => `${on(time)}, at ${hour(time)}`, brief:time => `${short(time)}${year(time)}, ${hour(time)}`,
    sameDay:(a, b) => dayOf(a) === dayOf(b),
    // Several times read as "today, Monday, December 21, at 1:23 PM and 12:54 PM".
    times(all) {
      const days = new Map();
      for (const time of all.slice(0, 5)) days.set(dayOf(time), [...days.get(dayOf(time)) || [], time]);
      return series([...days.values()].map(times => `${on(times[0])}, at ${series(times.map(hour))}`));
    },
    period({ start, end, part, words }) {
      if (words) return `during the ${words}`;
      if (start <= 1) return `up to ${day(end - 1)}`;
      const last = Math.min(end - 1, Math.max(now, start)), a = zonedParts(start, zone), b = zonedParts(end, zone);
      const months = (b.year - a.year) * 12 + b.month - a.month;
      if (midnight(start) && midnight(end) && a.day === 1 && b.day === 1 && (months === 1 || months === 12 && a.month === 1))
        return `during ${months === 1 ? month(start) : a.year}`;
      if (part === 'night') return `last night, ${written(start)}`;
      if (end > Date.UTC(9000, 0, 1)) return `since ${day(start)}`;
      if (dayOf(start) !== dayOf(last)) return `between ${day(start)}, and ${day(last)}`;
      if (part) return near(start) ? `${near(start) === 'today' ? 'this' : 'yesterday'} ${part}, ${written(start)}` : `${on(start)}, in the ${part}`;
      return midnight(start) && (midnight(end) || end > now) ? on(start) : `between ${hour(start)} and ${hour(end)} ${on(start)}`;
    },
    note:zone === 'UTC' ? 'Times are in world time (GMT), because your Brain does not know your time zone yet.' : '',
  };
}

// The owner has to see how old the saved mail is: mail that came in after the
// last load is in the mailbox, not here.
function loadLines({ mailboxes }, clock) {
  if (!mailboxes?.length) return [];
  const label = box => {
    const own = PROVIDER[box.kind];
    const alone = own && mailboxes.filter(other => other.kind === box.kind).length === 1;
    return mailboxes.length === 1 ? 'Mail' : alone ? own : `${own || 'The mailbox'} ${quoted(box.name, 60)}`;
  };
  const known = mailboxes.filter(box => box.loaded), unknown = mailboxes.filter(box => !box.loaded);
  const times = [...new Set(known.map(box => clock.at(box.loaded)))], ahead = known.some(box => box.ahead);
  const loaded = `was last ${ahead && known.every(box => box.whole) ? 'fully ' : ''}loaded`;
  const lines = times.length === 1 && !unknown.length ? [`Mail ${loaded} ${times[0]}.`]
    : known.map(box => `${label(box)} ${loaded} ${clock.at(box.loaded)}.`);
  if (known.length) lines.push(ahead ? 'Some newer mail is here too, but maybe not all of it.' : 'Anything that came in after that is not here yet.');
  if (unknown.length) lines.push(`I can't tell when ${series(unknown.map(box => label(box).replace(/^(?:Mail$|The )/, start => start.toLowerCase())))} was last loaded, so newer mail may be missing.`);
  return [lines.join(' '), mailboxes.some(box => box.filling) ? 'More mail is still being loaded, so some of it is not here yet.' : ''];
}

const whereAsked = ({ inbox, provider }) => inbox ? ' in your inbox' : provider ? ` in ${PROVIDER[provider]}` : '';

/** The mail of a day or another period: how many came in, and the newest of them. */
function periodLines(status, mail, clock, now) {
  const { range, sender, count, all } = status.ask, place = whereAsked(status.ask);
  const from = sender ? ` from ${quoted(sender, 80)}` : '';
  const total = `${status.capped ? 'at least ' : ''}${emails(status.total)}${from}`;
  const lines = [range ? `${status.mine ? 'You got' : 'I can see'} ${total}${place} ${clock.period(range)}, counting the mail saved here.`
    : `I found ${total} saved${place || ' here'}.`];
  const hidden = mail.held + mail.changed;
  if (range && sender?.includes('@') && !count && !all && status.ask.limit === 1) {
    lines.unshift(...newestLines(status, mail, clock, `The newest saved email${from}${place} ${clock.period(range)}`));
  } else if (!count && !all && status.ask.limit === 1) lines.push(...newestLines(status, mail, clock, 'The newest one'));
  else {
    // Mail that cannot be read yet keeps its place in the list. A plain number
    // needs only a few examples.
    const oldest = Math.min(...mail.shown.map(one => one.time));
    const complete = mail.shown.length + hidden + mail.unreadCount >= status.total;
    const between = count ? [] : mail.unread.filter(one => complete || one.time >= oldest);
    const list = [...mail.shown, ...between].sort(latestFirst);
    const oneDay = range && list.every(one => clock.sameDay(one.time, range.start)) && clock.sameDay(range.start, Math.min(range.end - 1, Math.max(now, range.start)));
    if (list.length && list.length + hidden < status.total)
      lines.push(hidden || mail.unread.some(one => one.time >= oldest && !between.includes(one)) ? 'The newest ones I can show:'
        : list.length === 1 ? 'The newest of them:' : `The newest ${number(list.length)} of them:`);
    for (const one of list) lines.push(`- ${oneDay ? clock.hour(one.time) : clock.brief(one.time)}: ${one.text || (one.unsaved ? 'the text is not saved here' : 'not ready to read yet')}`);
    const rest = mail.unreadCount - between.length;
    if (rest > 0) lines.push(`${number(rest)} ${between.length ? 'more ' : ''}of them ${are(rest)} not ready to read yet.`);
    lines.push(...hiddenLines(mail, 'of them'),
      mail.strangers.count ? `${emails(mail.strangers.count, 'more ')}${range ? ' from that time' : ''} ${unknownSender(mail.strangers.count)}` : '');
  }
  return lines;
}

const unknownSender = count => `${are(count)} not ready to read yet, so I can't tell who sent ${them(count)}.`;
// These have no times: the finished check keeps them private, or they changed
// after the list was made.
const hiddenLines = ({ held, changed }, which) => [
  held ? `${number(held)} ${which === 'newer' ? `newer ${held === 1 ? 'email' : 'emails'}` : which} ${are(held)} kept private by the safety check.` : '',
  changed ? `${number(changed)} ${which === 'newer' ? `newer ${changed === 1 ? 'email' : 'emails'}` : which} changed while I was looking. Please ask again in a minute.` : ''];

/** One mail, or the last few: which is the newest, and what stands before it. */
function newestLines(status, mail, clock, what) {
  const { shown, unread, held, changed, strangers } = mail;
  const main = shown.filter(one => !one.outside), outside = shown.find(one => one.outside);
  const top = main[0] ?? outside;
  const newer = top ? unread.filter(one => one.time > top.time) : unread;
  const newerCount = top ? mail.unreadAfter(top.time) : mail.unreadCount;
  const tried = held + changed + newerCount;
  const blocked = one => one.unsaved ? "I can't show it. Its text is not saved here." : "I can't show it yet. Its text is not ready.";
  const lines = [];
  if (newerCount && !held && !changed) {
    lines.push(`${what} came in ${clock.at(newer[0].time)}, but ${blocked(newer[0])}`);
    if (top) lines.push(`The newest one I can read is ${top.text}. It came in ${clock.at(top.time)}.`);
    if (newerCount > 1) lines.push(notReadyLine(newerCount, newer, clock, top ? 'newer ' : ''));
    if (!top && newer.some(one => !one.unsaved)) lines.push('Please ask again in a few minutes.');
  } else if (!top) {
    lines.push(`I checked ${emails(tried, 'saved ')}.` + (held === tried
      ? ` The safety check keeps ${them(held)} private, so I can't show ${them(held)} here.` : ` I can't show ${tried === 1 ? 'it' : 'any of them'} just now.`));
    if (held < tried) lines.push(...hiddenLines(mail, 'of them'), newerCount ? notReadyLine(newerCount, newer, clock) : '');
  } else {
    lines.push(status.tied && main.length === 2 && main[0].time === main[1].time
      ? `${main[0].text} and ${main[1].text} tie for newest. Both came in ${clock.at(top.time)}.${status.moreTies ? ' More emails came in at that same time.' : ''}`
      : `${tried ? what.replace(/(email|one)\b/, '$1 I can read') : what} came in ${clock.at(top.time)}: ${top.text}.`);
    lines.push(...hiddenLines(mail, status.ask.limit > 1 && main.length > 1 ? 'of the newest emails' : 'newer'),
      newerCount ? notReadyLine(newerCount, newer, clock, 'newer ') : '');
  }
  const together = top ? unread.filter(one => one.time === top.time).length : 0;
  if (together) lines.push(`${emails(together, 'more ')} came in at that same time, but ${are(together)} not ready yet.`);
  if (outside && outside !== top) lines.push(`A newer email outside the inbox came in ${clock.at(outside.time)}: ${outside.text}.`);
  if (strangers.count) lines.push(`${emails(strangers.count)}${top ? ' that came in since then' : ''} ${unknownSender(strangers.count)}`);
  const older = main.length > 1 && !status.tied ? [...main.slice(1), ...unread.filter(one => one.time < top.time)].sort(latestFirst) : [];
  if (older.length) lines.push('Before that:', ...older.map(one => `- ${clock.brief(one.time)}: ${one.text || 'not ready to read yet'}`));
  return lines;
}

function saysLines([doc, ...others]) {
  if (others.length) return ['This shows only how each email starts. Ask me about one of them to hear more.'];
  return [doc.says ? `Email [${doc.n}] ${[...doc.says].length > SAYS_MAX ? 'starts like this' : 'says'}: ${quoted(doc.says, SAYS_MAX)}` : `Email [${doc.n}] has no words of its own.`];
}

function notReadyLine(count, times, clock, which = '') {
  const named = Math.min(count, times.length, 5);
  return `${emails(count, which)} ${are(count)} not ready yet. ${count > named ? `The newest ${number(named)}` : count === 1 ? 'It' : 'They'} came in ${clock.times(times.map(one => one.time))}.`;
}

/**
 * { lead, footer, waiting }. `docs` are the messages that passed every check,
 * numbered. Without a footer the caller keeps its own reading of them under
 * the lead, because their order of arrival is not known.
 */
export function mailAnswer(status, docs, { now = Date.now(), timeZone } = {}) {
  if (status.failed) return { waiting:0, footer:docs.length ? null : mailFooter(status, docs),
    lead:`I could not look up your mail by time just now. Please ask again in a minute.${docs.length ? ' The saved emails below have words from your question. A newer one may exist.' : ''}` };
  // Nobody can say which mail is in the inbox if it was saved without labels.
  const inbox = status.ask.inbox, unfiled = docs.some(doc => doc.unfiled) || wholePeriod(status) && status.missingLabels;
  if (inbox && unfiled) status = { ...status, ask:{ ...status.ask, inbox:false } };
  const clock = ownerClock(timeZone, now), { ask, missed } = status;
  const person = status.sender.length > 0, ready = mailNotReady(status, docs), late = status.unfinished || [];
  const long = docs.length > 5 ? 80 : 120;
  const mail = {
    shown:docs.map(doc => ({ time:Date.parse(doc.ts), outside:doc.outsideInbox,
      text:`${quoted(documentRecordTitle(doc).replace(/ \(part \d+ of \d+\)$/, part => /#part\d+of\d+$/.test(doc.ref || '') ? '' : part), long)} [${doc.n}]` +
        (doc.mailFrom ? ` from ${quoted(doc.mailFrom, long)}` : ' (sender not saved)') +
        (ask.read && docs.length > 1 && doc.says ? `, starting ${quoted(doc.says, STARTS_MAX)}` : '') })).sort(latestFirst),
    unread:[...(person ? [] : ready.times), ...late.map(time => ({ time }))].sort(latestFirst),
    unreadCount:(person ? 0 : ready.count) + late.length,
    unreadAfter:time => (person ? 0 : status.waitingAfter[time] ?? 0) + late.filter(other => other > time).length,
    strangers:person ? ready : { times:[], count:0 },
    held:status.held || 0, changed:status.changed || 0,
  };
  const undated = docs.length > 0 && !status.dated;
  const nothing = !docs.length && !mail.unreadCount && !mail.held && !mail.changed;
  const lines = [];
  if (missed) {
    lines.push(`I found no saved email${whereAsked(ask)}${missed.sender ? ` from ${quoted(missed.sender, 80)}` : ''}${missed.range ? ` that came in ${clock.period(missed.range)}` : ''}.`);
    if (missed.sender && missed.waiting) lines.push(`${emails(missed.waiting, missed.range ? '' : 'saved ')}${missed.range ? ' from that time' : ''} ${unknownSender(missed.waiting)}`);
  }
  if (undated) lines.push("I can't tell when this mail came in, so I can't say which email is the newest.");
  else if (wholePeriod(status) && status.total) lines.push(...periodLines(status, mail, clock, now));
  else if (nothing) {
    const source = status.mailFilters.source;
    const narrowed = source && !mailChannel(source) || Object.keys(status.mailFilters).some(key => !['source', 'from', 'to'].includes(key));
    if (!narrowed && status.mailboxes) lines.push(`No email is saved here yet${status.mailboxes.length ? '' : `, and I don't see a connected ${PROVIDER[ask.provider] || 'mailbox'}`}.`);
    else if (!missed) lines.push('I found no saved email there.');
  } else if (missed?.sender) {
    // The question was about one person. The newest mail there is only shows
    // how far the saved mail goes.
    const [top] = mail.shown;
    if (top) lines.push(`The newest one ${mail.unreadCount + mail.held + mail.changed + mail.strangers.count ? 'I can read ' : ''}from ${person ? quoted(ask.sender, 80) : 'anybody'} came in ${clock.at(top.time)}: ${top.text}.`);
  } else {
    const from = person ? ` from ${quoted(ask.sender, 80)}` : '';
    const place = docs.some(doc => doc.outsideInbox) && docs.length > 1 ? ' in the inbox' : whereAsked(ask);
    lines.push(...newestLines(status, mail, clock, missed ? 'The newest one' : `${status.mine && !person ? 'Your' : 'The'} newest saved email${from}${place}`));
  }
  if (ask.read && !missed && docs.length) lines.push(...saysLines(docs));
  if (ask.asked > NEWEST_MAIL_WINDOW) lines.push(`I can show ${NEWEST_MAIL_WINDOW} emails at a time.`);
  if (ask.reply) lines.push(`I looked at email only, not at texts or calls${docs.length && person ? ", and I can't tell if this answers your last email" : ''}.`);
  if (ask.unsaid) lines.push('This is only your mail. Texts, calls, files and your bank are not in it.');
  if (ask.unread) lines.push("I can't see which emails you have already opened.");
  if (status.missingDate) lines.push('Some saved emails have no time I can trust, so one of them could be newer.');
  if (unfiled) lines.push(`${docs.length === 1 && !wholePeriod(status) ? "I can't tell if this email" : "For some of this mail I can't tell if it"} ${inbox ? 'is in your inbox' : 'was sent to you or by you'}.`);
  lines.push(...loadLines(status, clock), nothing && !status.mailboxes?.some(box => box.loaded) ? '' : clock.note);
  return { lead:lines.filter(Boolean).join('\n'), footer:undated ? null : mailFooter(status, docs), waiting:ready.count };
}

function mailFooter(status, docs) {
  const boxes = status.mailboxes || [];
  const names = [...new Set(boxes.map(box => PROVIDER[box.kind] || 'your other mailbox'))];
  const read = docs.length ? number(docs.length) : 'none';
  return `\n\nCoverage: Mail saved in your Brain${names.length ? ` from ${series(names)}` : ''}. ` +
    (!status.failed && wholePeriod(status) && status.total ? `I counted ${emails(status.total)} and read ${read}.` : `I read ${docs.length ? emails(docs.length) : 'no email'}.`) +
    `\nMissing or counted twice: Mail that came in after the last load.${boxes.some(box => box.kind === 'gmail') ? " Gmail's ads, social and forum mail and spam are not saved here." : ''}` +
    `${boxes.length > 1 ? ' An email that is in two mailboxes counts twice.' : ''}` +
    `\nEstimates: None.${docs.length ? ' The times come from the mailbox itself.' : ''}` +
    `\nHow to check: Open ${names.length === 1 && boxes[0].kind !== 'imap' ? names[0] : 'your mailbox'} and compare the newest emails there.`;
}
