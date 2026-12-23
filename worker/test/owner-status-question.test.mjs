// Which sentences ask about the Brain itself. All names here are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerStatusFirst, ownerStatusQuestion } from '../src/lib/owner-status-question.js';

const all = { want: 'status', areas: null };
const area = (...areas) => ({ want: 'status', areas });
const pick = found => found && { want: found.want, areas: found.areas, ...(found.name ? { name: found.name } : {}) };

const ASKED = [
  // Everything.
  ['do you know of anything missing', all],
  ['do u know of anyting missing??', all],
  ['anything missing?', all],
  ['is anything missing in my brain', all],
  ['is anythign stuck', all],
  ['is anything stuck', all],
  ['anything stuck or behind', all],
  ['whats stuck', all],
  ['is everything up to date', all],
  ['is everything uptodate?', all],
  ['everything up to date', all],
  ['is my brain up to date', all],
  ['Is my Brain up to date?', all],
  ['is everything loaded', all],
  ['is everything loaded yet', all],
  ['Is everything loaded into my brain yet?', all],
  ['everything loaded?', all],
  ['is all my data in', all],
  ['what is still loading', all],
  ['is it still loading', all],
  ['is it done loading', all],
  ['did everything update last night', all],
  ['is everything working', all],
  ['is everything ok', all],
  ['is anything broken right now?', all],
  ['when was my brain last updated', all],
  ['when was the last update', all],
  ['last update?', all],
  ['how current is my data', all],
  ['how up to date are you', all],
  ['hey claude, is anything behind today please', all],
  ['what is missing from my data', all],
  ['whats the status of my sources', all],
  ['any problems with my brain', all],
  ['what sources are connected', all],
  ['is any of my data out of date', all],
  ['any problems?', all],
  ['status', all],
  ['check my brain', all],
  ['can you check my brain please', all],
  ['is my brain healthy', all],
  ['whats going on with my brain', all],
  ['what sources do you have', all],
  ['did the daily update run', all],
  ['do i need to sign in again', all],
  ['do i need to reconnect anything', all],
  // One source.
  ['when did my bank last update', area('bank')],
  ['when did my bnak last updaet', area('bank')],
  ['last bank update', area('bank')],
  ['bank last updated when', area('bank')],
  ['are my bank accounts up to date', area('bank')],
  ['are my accounts up to date', area('bank')],
  ['is my bank connected', area('bank')],
  ['does my bank need me to sign in', area('bank')],
  ['is the bank feed working', area('bank')],
  ['when was the last bank sync', area('bank')],
  ['why is my bank not updating', area('bank')],
  ['are all my transactions in', area('bank')],
  ['is the savings balance up to date, like when did you last check it', area('bank')],
  ['how up to date is my email', area('mail')],
  ['how current is my gmail', area('mail')],
  ['is my e-mail behind', area('mail')],
  ['my email is not syncing', area('mail')],
  ['how is my email coming along', area('mail')],
  ['do i need to log back in to my email', area('mail')],
  ['when did you last check my email', area('mail')],
  ['when was my email last checked', area('mail')],
  ['is my calender up to date', area('calendar')],
  ['is my outlook calendar syncing', area('calendar')],
  ['can you see my calendar', area('calendar')],
  ['when was google drive last loaded', area('files')],
  ['are my files still loading', area('files')],
  ['do you have access to my texts', area('texts')],
  ['are my texts coming in', area('texts')],
  ['is my email and calendar up to date', area('mail', 'calendar')],
  // Bank months.
  ['which bank accounts have months with no rows this year', { want: 'months', areas: ['bank'] }],
  ['which months are missing', { want: 'months', areas: null }],
  ['what bank months are missing', { want: 'months', areas: ['bank'] }],
  ['are there gaps in my bank history', { want: 'months', areas: ['bank'] }],
  ['do i have every month for all my bank accounts', { want: 'months', areas: ['bank'] }],
  ['any holes in my bank data', { want: 'months', areas: ['bank'] }],
  ['how many months of bank data do you have', { want: 'months', areas: ['bank'] }],
  ['what months do i have for my bank accounts', { want: 'months', areas: ['bank'] }],
  // What could not be read.
  ['wich files couldnt you read', { want: 'unread', areas: ['files'] }],
  ['which files could you not read', { want: 'unread', areas: ['files'] }],
  ['what files cant you open', { want: 'unread', areas: ['files'] }],
  ['which email attachments could you not read', { want: 'unread', areas: ['mail'] }],
  ['what attachments couldn’t you open?', { want: 'unread', areas: null }],
  ['which files did you skip', { want: 'unread', areas: ['files'] }],
  ['list the files that failed to load', { want: 'unread', areas: ['files'] }],
  ['which files are too big', { want: 'unread', areas: ['files'] }],
  ['what could you not read', { want: 'unread', areas: null }],
  ['anything you couldnt read', { want: 'unread', areas: null }],
  ['did you read all my files', { want: 'unread', areas: ['files'] }],
  ['which emails could you not read', { want: 'unread', areas: ['mail'] }],
  ['what did you skip', { want: 'unread', areas: null }],
  ['which receipts couldnt you read', { want: 'unread', areas: null }],
  // Plain totals.
  ['how many files do i have', { want: 'count', areas: ['files'] }],
  ['how many flies do i have', { want: 'count', areas: ['files'] }],
  ['how many documents are in my brain', { want: 'count', areas: ['files'] }],
  ['number of files', { want: 'count', areas: ['files'] }],
  ['count my files', { want: 'count', areas: ['files'] }],
  ['how many emails do you have', { want: 'count', areas: ['mail'] }],
  ['how many texts do you have in total', { want: 'count', areas: ['texts'] }],
  // One name the reader has to look up.
  ['when did chase last update', { want: 'status', areas: null, name: 'chase' }],
  ['is my amex card up to date', { want: 'status', areas: ['bank'], name: 'amex' }],
  ['when did my account ending 1234 last update', { want: 'status', areas: ['bank'], name: '1234' }],
  ['which months are missing for wells fargo', { want: 'months', areas: null, name: 'wells fargo' }],
  // The way an assistant rewrites it.
  ['Is anything missing, stuck, or behind in my Brain? When did each source last update?', all],
  ['For each connected source (bank, email, calendar, files), when was the last successful update in local time, and is anything missing or stuck?',
    area('bank', 'mail', 'calendar', 'files')],
  ['List the files that could not be read and the reason for each.', { want: 'unread', areas: ['files'] }],
];

test('plain, short, misspelled and rewritten status questions are all recognised', () => {
  const wrong = ASKED.map(([q, want]) => [q, pick(ownerStatusQuestion(q)), want])
    .filter(([, got, want]) => JSON.stringify(got) !== JSON.stringify(want));
  assert.deepEqual(wrong, []);
});

// Every one of these is about something else, and must keep its own answer.
const NOT_ASKED = [
  'what tax forms am i missing', 'am i missing anything for my tax return', 'is everything up to date with the lease',
  'which invoices are missing', 'are there missing payments this year', 'which clients are behind on rent',
  'am i behind on anything', 'is my roof repair behind schedule', 'is anything due today',
  'which emails are unread', 'how many unread emails do i have', 'which emails have i not read',
  'how many emails did i get yesterday', 'how many emails did i get from dana', 'what mail did i get today',
  'what is my newest email', 'when was my last email from dana', 'when is my last meeting today',
  'which calls did i miss', 'what is on my calendar today', 'is my calendar free on friday',
  'how much did i spend last month', 'what is my current bank balance', 'did the rent payment go through',
  'which files mention the roof', 'which files about the roof could you not read', 'find the file from dana',
  'show me my files', 'how many files did dana send me', 'how many bank accounts do i have',
  'update my brain', 'update my bank', 'help with my brain', 'load this folder into my brain',
  'check my brain for the lease', 'how do i sign in to my brain', 'do i need to sign anything', 'which contracts do i need to sign',
  'my health report', 'any problems with the roof', 'what is going on with the garden project', 'which receipts are missing',
  'which invoices from dana could you not read', 'number of invoices from dana', 'count my files from dana', 'what did you skip at lunch',
  'is there an update for my brain', 'any updates on the house', 'when did i last update my will',
  'when were the returns filed', 'what stock do i own', 'what is the status of the house purchase',
  'is anything stuck and how much did i spend on rent', 'was the meeting good', 'what did i say on my last call',
  'is my credit card current', 'is my car loan current', 'did my rent check clear', 'is everything ready for closing',
  'what changed since yesterday', 'what am i missing on the garden proposal', 'is my insurance current with the bank loan',
  'what do i pay for every month by account', 'how many months of savings do i have', 'how many months of reserve do i have',
  'show me every month for all my bank accounts', 'which months for card ending 4242', 'is my credit up to date', 'is my business up to date',
  '', '   ', 'x'.repeat(700),
];

test('questions about anything else are left alone', () => {
  const wrong = NOT_ASKED.map(q => [q, ownerStatusQuestion(q)]).filter(([, found]) => found && !found.name);
  assert.deepEqual(wrong, []);
  // A sentence with one strange name may come back, but only with that name:
  // the reader answers it only when a saved bank or source has it.
  for (const q of NOT_ASKED) assert.ok(!ownerStatusQuestion(q)?.name || ownerStatusQuestion(q).name.length > 2, q);
});

test('a list of accounts stays with the money tools, which also have the balances', () => {
  for (const q of ['show me all my bank accounts and when each one was last updated', 'list my accounts with the last update', 'what are all my bank accounts and when did each last sync']) {
    const found = ownerStatusQuestion(q);
    assert.equal(found?.want, 'status', q);
    assert.equal(ownerStatusFirst(found, true), false, q);
    assert.equal(ownerStatusFirst(found, false), true, 'without money tools it is all there is');
  }
  for (const q of ['are my bank accounts up to date', 'my bank accounts up to date?', 'is anything wrong with my bank accounts', 'which bank accounts have months with no rows this year']) assert.equal(ownerStatusFirst(ownerStatusQuestion(q), true), true, q);
});

test('a year in the question travels with it', () => {
  assert.equal(ownerStatusQuestion('which bank months are missing in 2025').year, 2025);
  assert.equal(ownerStatusQuestion('which bank months are missing last year').year, -1);
  assert.equal(ownerStatusQuestion('which bank months are missing').year, undefined);
});

test('strange input never throws', () => {
  for (const q of [null, undefined, 7, {}, ['is anything stuck'], '\u0000\u202E', '??', '...', 'є'.repeat(50)]) {
    assert.equal(ownerStatusQuestion(q), null);
  }
});
