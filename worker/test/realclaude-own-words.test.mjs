// A real Claude rewrote "did i get any email yesterday" into a long order with dates,
// places to look and how to answer. The Brain knew the short question and not the long
// one. The tool now asks for the owner's own words. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');

test('ask wants the words of the owner, and the examples it gives are answered', async t => {
  const f = await ownerApp(t, { now: NOW });
  f.source('gmail', 'gmail'); f.source('calendar', 'calendar');
  await f.save([
    { source_type: 'gmail', source_id: 'offer', title: 'Roof offer', occurred_at: '2026-12-23T01:40:00.000Z', date_source: 'gmail_internal',
      content: 'From: Renata Cole <renata@roofs.invalid>\nDate: 2026-12-23T01:40:00.000Z\nSubject: Roof offer\n\nWe can start on January 11.', metadata: { extracted_as: 'gmail' } },
    { source_type: 'calendar', source_id: 'c1', title: 'Dentist — 2026-12-24', occurred_at: '2026-12-24T00:00:00.000Z', date_source: 'calendar:event_start',
      content: 'Meeting: Dentist\nWhen: Thursday, 24 December 2026 (2026-12-24), 9:00 AM to 10:00 AM (America/Phoenix)\nCalendar: primary',
      metadata: { category: 'calendar', start: '2026-12-24T09:00:00-07:00', end: '2026-12-24T10:00:00-07:00' } }]);
  const words = (await f.tools()).find(tool => tool.name === 'ask').inputSchema.properties.question.description;
  assert.match(words, /^The owner's own words, short and unchanged/);
  assert.match(words, /Do not add a date, places to look, or how to answer/);
  const [, mail] = /for example: ([^.]+)\./.exec(words), [, , day] = /"([^"]+)" becomes "([^"]+)"/.exec(words);
  assert.match(await f.tool('ask', { question: mail }), /^You got 1 email yesterday, Tuesday, December 22/);
  assert.match(await f.tool('ask', { question: day }), /Dentist/);
});
