// "when is the harbor kickoff" got January 7 from the calendar. A mail of two days ago asks
// to move it to January 12, and nobody looked there. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const event = (id, title, day, from, to) => ({ source_type: 'calendar', source_id: id, title: `${title} — ${day}`, occurred_at: `${day}T00:00:00.000Z`, date_source: 'calendar:event_start',
  content: `Meeting: ${title}\nWhen: ${day}, ${from} to ${to} (America/Phoenix)\nCalendar: primary`,
  metadata: { category: 'calendar', start: `${day}T${from}:00-07:00`, end: `${day}T${to}:00-07:00` } });

test('one named event sends the assistant to the messages too, a day does not', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('calendar', 'calendar');
  await f.save([event('k', 'Harbor Foods kickoff', '2027-01-07', '10:00', '11:00'), event('d', 'Dentist', '2026-12-24', '09:00', '10:00'), event('o', 'Harbor Foods lunch', '2026-12-01', '12:00', '13:00')]);
  const kickoff = await f.tool('ask', { question: 'when is the harbor kickoff' });
  assert.match(kickoff, /"Harbor Foods kickoff" on Thursday, January 7, 2027/);
  assert.match(kickoff, /use search once for "Harbor Foods kickoff": a newer email, text or call can ask for another day or time/);
  for (const question of ['what do i have tomorrow', 'when was my last lunch with harbor']) assert.doesNotMatch(await f.tool('ask', { question }), /use search once/, question);
});
