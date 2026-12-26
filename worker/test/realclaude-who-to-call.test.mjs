// "who do i call about the eastside lease" got "I found nothing that says eastside lease on your calendar".
// The word "call" made it a question about a planned call, although the owner asks for the right person.
// The answer stood in a saved note and in the mail. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarQuestion } from '../src/lib/calendar-question.js';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const TODAY = Math.floor(Date.UTC(2026, 11, 23) / 86_400_000);

test('who to call about something is not a question for the calendar', () => {
  for (const question of ['who do i call about the eastside lease', 'who can i call about the fridge', 'Who do we talk to about the insurance?',
    'who can i speak with about the permit', 'who do i see about a new key'])
    assert.equal(calendarQuestion(question, TODAY), null, question);
});

test('a planned call stays one', () => {
  for (const [question, kind] of [['who do i call tomorrow', 'days'], ['who do i call about the lease tomorrow', 'days'], ['who do i have a call with about the lease', 'next'],
    ['when is my call about the lease', 'next'], ['who am i meeting about the lease', 'next'], ['who do i call next', 'next']])
    assert.equal(calendarQuestion(question, TODAY)?.kind, kind, question);
});

test('ask finds the person in a saved note, although a calendar is connected', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('calendar', 'calendar');
  await f.save([{ source_type: 'calendar', source_id: 'c1', title: 'Manager call — 2026-12-28', occurred_at: '2026-12-28T00:00:00.000Z', date_source: 'calendar:event_start',
    content: 'Meeting: Manager call\nWhen: 2026-12-28, 09:00 to 09:30 (America/Phoenix)\nCalendar: primary',
    metadata: { category: 'calendar', start: '2026-12-28T09:00:00-07:00', end: '2026-12-28T09:30:00-07:00' } }]);
  await f.tool('remember', { title: 'Eastside landlord contact is Pat Garner, 555 0188', body: 'The Eastside landlord contact is now Pat Garner, phone 555 0188.', confidence: 'unverified' });
  const said = await f.tool('ask', { question: 'who do i call about the eastside lease' });
  assert.match(said, /Pat Garner, phone 555 0188/);
  assert.doesNotMatch(said, /on your calendar/);
});
