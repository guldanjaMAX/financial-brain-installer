// How owners and Claude ask about saved mail. Every line is one way to ask,
// and the heading says what it has to mean.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mailQuestion } from '../src/lib/mail-question.js';

// Monday, December 21, 2026, 1:53 PM in Arizona.
const now = Date.parse('2026-12-21T13:53:00-07:00');
const local = time => new Date(time - 7 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ').replace(' 00:00', '');

/** One line for a request: "newest 1", "all 2026-12-21 to 2026-12-22", "count 2026-12-20 to 2026-12-21, from Quartz". */
function meaning(question, beside) {
  const request = mailQuestion(question, { now, timeZone:'America/Phoenix', ...beside });
  if (!request) return 'another question';
  const { range, sender, provider, inbox, reply, read, unread } = request;
  return [(request.count ? 'count' : request.all ? 'all' : 'newest ' + request.limit) + (range ? ` ${local(range.start)} to ${range.end > now * 2 ? 'the end' : local(range.end)}` : ''),
    sender && 'from ' + sender, provider, inbox && 'inbox', reply && 'reply', read && 'read', unread && 'unread'].filter(Boolean).join(', ');
}
const check = groups => {
  for (const [expected, questions] of Object.entries(groups)) {
    for (const question of questions.split('\n').map(line => line.trim()).filter(Boolean)) assert.equal(meaning(question), expected, question);
  }
};
const TODAY = '2026-12-21 to 2026-12-22', YESTERDAY = '2026-12-20 to 2026-12-21';

test('the newest email, asked short, long, misspelled or in another order', () => check({
  'newest 1':`whats my newest email
    newest email?
    NEWEST E-MAIL!!!
    newest e mail
    whats teh newest email
    whast my newest email
    whats the newest thing in my email
    bring up my latest email
    hey so can you check if there is any new mail
    newst email
    neweset emaill
    lastest email
    latest mail
    most recent mail i got
    what was the last email I got
    what's the last email I've gotten
    what time did my last email come in
    when was my last email
    who is my newest email from
    who emailed me last
    who was the last person to email me
    did i just get an email
    is there any new mail
    hey claude, whats my latest email
    could you tell me what my newest email is
    What is the single most recent email I received?
    What is the date and time of my newest email?
    What is my most recent email? Include the sender, subject, and date/time received.
    What is my newest email? Show the most recent email received, with sender, subject, and date.
    What is my newest email? Who is it from, what is the subject, and when did it arrive?
    Which email did I receive most recently? Who sent it, and when did it arrive?
    What is the most recent email received? The user wants to know their newest email, including sender, subject and when it arrived.
    newest email - sender and subject`,
  'newest 1, gmail':`newset emial in my gmail??
    newest gmail
    g mail newest
    What was the most recent message received in Gmail?`,
  'newest 1, microsoft':`newest outlook email
    newest email in my outlook`,
  'newest 1, inbox':`what is the latest message in my inbox?
    what's new in my inbox`,
  'newest 1, gmail, inbox':'What is the newest email in my Gmail inbox? Give the sender, subject, date and time.',
  'newest 5':`latest emails
    check my email
    do i have any emails
    most recent emails received, newest first
    Show my latest emails with who sent them and when they arrived.
    Hi Claude. List my emails.
    did i get mail
    what mail did i get
    what emails came in
    give me my emails`,
  'newest 5, gmail':'gmail messages',
  'newest 3':`newest three emails
    latest 3 emails with sender and subject`,
  'newest 12':'last 20 emails',
  'newest 5, unread':'any unread emails',
}));

test('the mail of a day or another period', () => check({
  ['all ' + TODAY]:`what mail did i get today
    what mail did I get todya
    any mail today?
    mail today?
    todays emails
    emials today
    emails recieved today
    who emailed me today
    what emails have come in today
    what emails did i miss today
    all emails received today, newest first
    What email did I receive today, December 21, 2026? List each email with sender, subject and time.
    Did I receive any emails today (2026-12-21)? List them all with sender and subject.
    What emails did I get today? What is the newest one?
    go through my emails from today
    can you tell me what mail i got today`,
  ['all ' + TODAY + ', inbox']:`what came into my inbox today
    What emails arrived in my inbox on December 21, 2026?`,
  ['all ' + YESTERDAY]:`emails yesturday
    yesterday's emails
    mail of yesterday
    show me yesterday's email
    email received 2026-12-20
    emails on sunday`,
  ['newest 1 ' + YESTERDAY]:'last email yesterday',
  ['count ' + YESTERDAY]:`how many emails did i get yesterday
    how many emails yesturday
    hwo many emials did i get yesterday
    how mnay emials did i get yesterady
    howmany emails did i get yesterday
    can you check how many emails i got yesterday
    how much mail did i get yesterday
    number of emails received yesterday
    how many e-mails did I get on Dec 20th
    how many emails did I get on Sunday, December 20, 2026?
    How many emails did I receive yesterday, December 20, 2026 (from 2026-12-20 to 2026-12-20)?
    How many emails came in on 2026-12-20? Give the total count.`,
  ['count ' + TODAY]:`how many new emails do i have
    how many emails did i get
    how many emails came in
    What is my newest email? How many emails did I get today?`,
  'all 2026-12-21 to 2026-12-21 12:00':`any new email this morning?
    mail this morning`,
  'all 2026-12-20 17:00 to 2026-12-21 05:00':'emails last night',
  'all 2026-12-20 17:00 to 2026-12-22':'emails from last night to now',
  'all 2026-12-19 to 2026-12-20':`emails from 2 days ago
    emails the day before yesterday`,
  'all 2026-12-19 to 2026-12-21':'emails over the weekend',
  'all 2026-12-18 to 2026-12-22':'emails since friday',
  'all 2026-12-14 to 2026-12-21':'mail from last week',
  'count 2026-12-01 to 2027-01-01':'how many emails did i get this month',
  'count 2026-11-01 to 2026-12-01':'how many emails did i get in november',
  'all 2026-12-01 to 2026-12-06':`emails between december 1 and december 5
    emails 2026-12-01 to 2026-12-05
    emails December 1 – December 5`,
  'all 2026-12-20 to 2026-12-22':'emails today or yesterday',
  'newest 1 2025-01-01 to 2026-01-01':'newest email from 2025',
}));

test('mail from one person', () => check({
  'newest 1, from Quartz':`any new mail from Quartz
    latest email from Quartz
    any mail from Quartz thanks
    did Quartz send an email
    has Quartz emailed me
    when did Quartz last email me
    what was the last email Quartz sent me
    most recent email from Quartz, any date
    did i get anything from Quartz by email
    the last email Quartz ever sent me
    show me the email Quartz just sent me
    whats the last time Quartz emailed me
    do you know when Quartz last emailed me
    any email from Quartz at all recently`,
  'newest 1, from Quartz, reply':`did Quartz write back
    did Quartz wrote back
    Quartz wrote back?
    did dr. Quartz write back
    has Quartz replied
    did Quartz send a reply?
    did Quartz ever get back to me
    did i hear back from Quartz
    any reply from Quartz
    did Quartz reply to my last email
    did Quartz not write back
    didn't Quartz write back?
    did Quartz even answer
    has Quartz still not replied
    hey Quartz wrote back?
    ok so did Quartz write back
    can you check if Quartz wrote back
    Has Quartz written back or sent any email recently? Show the latest email from Quartz.
    Did Quartz write back to me? What is the latest email from Quartz?`,
  'newest 5, from Quartz':'Any new emails from Quartz? List most recent emails from Quartz with dates and subjects.',
  "newest 1, from O'Brien, reply":"did O'Brien write back",
  "newest 1, from Angie's List":"any mail from Angie's List",
  'newest 1, from J. Smith':'any mail from J. Smith',
  'newest 1, from Quartz Roofing':`latest email from Quartz Roofing LLC
    show me Quartz Roofing's last email`,
  'newest 1, from quartz@example.invalid':'show me the newest email from quartz@example.invalid',
  // Names that look like a typing slip, a day or a month stay names.
  'newest 1, from Emil':'any mail from Emil',
  'newest 1, from Gail':'any mail from Gail',
  'newest 1, from May':'any mail from May',
  'newest 1, from Frida, reply':'did Frida write back',
  ['all ' + TODAY + ', from Quartz']:`any emails from today from Quartz
    did Quartz email me today
    any email from Quartz at all today
    emails from Quartz newest first today`,
  ['all ' + YESTERDAY + ', from Quartz']:'emails from Quartz yesterday',
  'all 2026-12-20 to 2026-12-22, from Quartz, reply':'has Quartz answered my email from yesterday',
  'count 2026-12-21 to 2026-12-28, from Quartz':'how many emails did Quartz send me this week',
  'count, from Quartz':`how many emails from Quartz
    how many emails has Quartz sent me
    how many times did Quartz email me`,
}));

test('what an email says', () => check({
  'newest 1, read':`what does my newest email say
    what is my newest email about?
    What is my newest email, and what does it say?
    what's in my latest email
    tell me about my newest email
    summarize my newest email
    read me my last email`,
  'newest 1, inbox, read':'Show the most recent email received in my inbox, with sender, subject, and a brief summary of what it says.',
  'newest 1, from Quartz, read':'what did Quartz email me',
  'newest 1, from Quartz, reply, read':'Did Quartz write back? What did he say?',
  ['all ' + TODAY + ', read']:`summarize my emails from today
    Give me a summary of today's emails
    What email did I receive today? List each email with sender, subject and a short summary.`,
  'all 2026-12-14 to 2026-12-21, read':'summarize my emails from last week',
}));

test('any other question stays with ordinary search', () => check({ 'another question':`
    newest emails about the roof invoice today
    newest email from Quartz about the roof
    who emailed me about the lease
    what does the pdf attached to the newest email from Quartz say? give me the total and the file name
    find the spreadsheet Quartz emailed me and tell me whats on the first tab
    which email attachments could you not read
    did the invoice Quartz emailed me in november get paid, and from which account
    my brain is not working, my email is behind since dec 3
    how up to date is my email
    is my inbox up to date?
    are my newest emails up to date
    is my email connected
    email me the newest report
    reply to my last email
    delete my newest email
    emails i sent today
    did i send an email today
    did i email Quartz
    last email I sent
    newest email from me
    emails from me today
    mail this to Quartz
    how do i get my email
    how many times did Quartz answer
    do you know Quartz wrote back
    How many emails did I get today? And sent?
    what is my email
    what is my email address
    how many emails do i have
    who emailed me the most this month
    oldest email
    newest email and text
    newest text from Quartz
    last call with Quartz
    did Quartz pay me back
    did Quartz send the invoice
    did Quartz call or email me
    did she write back
    did the bank write back
    did Quartz write back? did Topaz write back?
    emails from Quartz, Topaz
    What is my newest email? How many did I get yesterday?
    did i get my check in the mail
    how much did the email marketing cost
    what's on my calendar today
    whats the outlook today
    how much did I spend today
    email about the lease from two weeks ago
    email
    ` }));

test('the source and the days that Claude passes beside the question', () => {
  const day = { from:'2026-12-20', to:'2026-12-20' };
  for (const [question, beside, expected] of [
    ['email', { source:'email' }, 'newest 5'],
    ['*', { source:'email' }, 'newest 5'],
    ['newest', { source:'gmail' }, 'newest 1, gmail'],
    ['newest email', { source:'gmail-work' }, 'newest 1'],
    ['from Quartz', { source:'gmail' }, 'newest 5, from Quartz, gmail'],
    ['what did i get today', { source:'email' }, 'all ' + TODAY],
    ['emails received', { source:'email', ...day }, 'all ' + YESTERDAY],
    ['inbox message', { source:'gmail', ...day }, 'all ' + YESTERDAY + ', gmail, inbox'],
    // The desktop connector widens a day to the edges of the UTC day.
    ['email', { from:'2026-12-20T00:00:00.000Z', to:'2026-12-21T06:59:59.999Z' }, 'all ' + YESTERDAY],
    ['how many emails did i get', day, 'count ' + YESTERDAY],
    ['newest email', { from:'2026-12-01' }, 'newest 1 2026-12-01 to the end'],
    ['email', {}, 'another question'],
    ['roof', { source:'email' }, 'another question'],
    ['newest', { source:'imessage' }, 'another question'],
    ['is my email up to date', { source:'email' }, 'another question'],
  ]) assert.equal(meaning(question, beside), expected, question + ' ' + JSON.stringify(beside));
  assert.equal(mailQuestion('newest email '.repeat(40), { now }), null);
});

test('a day runs from midnight to midnight where the owner lives, also when the clocks change', () => {
  const hours = (question, timeZone, at) => {
    const { start, end } = mailQuestion(question, { now:Date.parse(at), timeZone }).range;
    return [new Date(start).toISOString(), (end - start) / 3_600_000];
  };
  assert.deepEqual(hours('emails yesterday', 'America/New_York', '2026-03-09T09:00:00-04:00'), ['2026-03-08T05:00:00.000Z', 23]);
  assert.deepEqual(hours('emails yesterday', 'America/New_York', '2026-11-02T09:00:00-05:00'), ['2026-11-01T04:00:00.000Z', 25]);
  assert.deepEqual(hours('emails today', 'Asia/Kolkata', '2026-12-21T22:00:00Z'), ['2026-12-21T18:30:00.000Z', 24]);
  assert.deepEqual(hours('emails today', undefined, '2026-12-21T22:00:00Z'), ['2026-12-21T00:00:00.000Z', 24]);
});

test('no question can stop the reader, whatever it is made of', () => {
  // "@5" once looked like the reader's own mark for a date.
  for (const question of ['lunch @5 with Quartz', '@0', 'what is due @30 days', 'emails @1 today', '12/45/2026 99/99', "'s 's", '$& $1 ( [ \\', '\u0000'])
    assert.equal(mailQuestion(question, { now, timeZone:'America/Phoenix' }), null, question);
  assert.equal(meaning('any mail from sam@123.example today'), 'all ' + TODAY + ', from sam@123.example');
  assert.equal(meaning('newest \uE0003 emails'), 'newest 3');
  assert.equal(meaning('newest email', { from:'9999-12-31' }), 'newest 1 9999-12-31 to the end');
  assert.equal(meaning('newest email', { from:'2026-12-21', to:'2026-12-20' }), 'another question');
  const parts = `did quartz write back email emails from newest today yesterday @5 @ # 2026-12-21 12/20 dec 20 since between and to last the 3 0 -1 days week month may o'brien
    's " ( ) [1] \\ $& { } ... ? ! : \uE000 \u0001 \u202E É 中文 how many what did i get inbox gmail my me constructor __proto__ say about with sender if can you tell`.split(/\s+/);
  let seed = 7;
  const next = size => (seed = (seed * 1103515245 + 12345) % 2147483648) % size;
  for (let i = 0; i < 3_000; i++) {
    const question = Array.from({ length:1 + next(14) }, () => parts[next(parts.length)]).join(' ');
    const request = mailQuestion(question, { now, timeZone:'America/Phoenix' });
    if (request?.range) assert.ok(request.range.start < request.range.end, question);
  }
});
