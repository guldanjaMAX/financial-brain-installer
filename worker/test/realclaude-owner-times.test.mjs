// A real Claude read "Date: 2026-12-23T01:40:00.000Z" to an owner in Phoenix as
// "Dec 23, 1:40 AM UTC". The mail came on December 22 at 6:40 PM. All names are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerApp } from './helpers/owner-app.mjs';

const NOW = Date.parse('2026-12-23T17:30:00Z');
const FILE = 'attachment Roof offer.pdf in email from Renata Cole on 2026-12-23';
const mail = { source_type: 'gmail', source_id: 'roof', title: 'Roof offer', occurred_at: '2026-12-23T01:40:00.000Z', date_source: 'gmail_internal',
  content: 'From: Renata Cole <renata@roofs.invalid>\nTo: owner@shop.invalid\nDate: 2026-12-23T01:40:00.000Z\nSubject: Roof offer\n\nThe roof offer is attached. We can start on January 11.',
  metadata: { extracted_as: 'gmail' } };
const file = { source_type: 'gmail', source_id: 'roof#mime1.2', title: FILE, occurred_at: '2026-12-23T01:40:00.000Z', date_source: 'gmail_internal',
  content: `${FILE}\nThe attachment text was read.\n\nRoof offer. Total $9,400.00.`, metadata: { extracted_as: 'gmail_attachment' } };
const text = { source_type: 'texts', source_id: 'luis', title: 'Luis Ortega · 2026-12-22', occurred_at: '2026-12-23T03:05:00.000Z', date_source: 'migration:conversation_session_start',
  content: 'Conversation: Luis Ortega\nPlatform: WhatsApp\nDate: 2026-12-22\nMessages: 1\n\n[2026-12-23T03:05:00.000Z] Luis Ortega: The new barista can start January 4.' };
const lease = { source_type: 'files', source_id: 'lease', title: 'Shop lease.txt', occurred_at: '2023-09-01T00:00:00.000Z', date_source: 'content',
  content: 'Shop lease. Roof repairs are paid by the landlord. The lease starts September 1, 2023.' };

async function brain(t, zone = 'America/Phoenix') {
  const f = await ownerApp(t, { now: NOW, env: { BRAIN_TIMEZONE: zone } });
  f.source('gmail', 'gmail'); f.source('texts', 'whatsapp'); f.source('files', 'upload');
  await f.save([mail, file, text, lease]);
  return f;
}
const noWorldTime = reply => assert.doesNotMatch(reply, /2026-12-23T0[13]|on 2026-12-23/);

test('search gives the day and the time of the owner', async t => {
  const f = await brain(t), reply = await f.tool('search', { query: 'roof' }), rows = JSON.parse(reply).results;
  assert.equal(rows.find(row => row.id === 'gmail:roof').date, '2026-12-22T18:40:00-07:00');
  assert.equal(rows.find(row => row.id === 'gmail:roof#mime1.2').title, FILE.replace('2026-12-23', '2026-12-22'));
  assert.match(reply, /Date: Tue, Dec 22, 2026, 6:40 PM/);
  noWorldTime(reply);
  assert.equal(rows.find(row => row.id === 'files:lease').date, lease.occurred_at, 'a date without an hour is not moved');
});

test('fetch gives them too, and its offsets still count the saved text', async t => {
  const f = await brain(t), page = JSON.parse(await f.tool('fetch', { id: 'gmail:roof' }));
  assert.match(page.text, /\nDate: Tue, Dec 22, 2026, 6:40 PM\nSubject: Roof offer/);
  assert.equal(page.metadata.date, '2026-12-22T18:40:00-07:00');
  assert.equal(page.page.returned_chars, page.page.total_chars);
  const texts = JSON.parse(await f.tool('fetch', { id: 'texts:luis' }));
  assert.match(texts.text, /\[Tue, Dec 22, 2026, 8:05 PM\] Luis Ortega: The new barista/);
  const attached = JSON.parse(await f.tool('fetch', { id: 'gmail:roof#mime1.2' }));
  assert.match(attached.title, /on 2026-12-22$/);
  for (const reply of [page, texts, attached]) noWorldTime(JSON.stringify(reply));
});

test('ask gives them too, and a text belongs to the evening it was sent', async t => {
  const f = await brain(t), reply = await f.tool('ask', { question: 'when can the new barista start' });
  assert.match(reply, /As of 2026-12-22, the record "Luis Ortega · 2026-12-22"/);
  assert.match(reply, /\[Tue, Dec 22, 2026, 8:05 PM\] Luis Ortega/);
  noWorldTime(reply);
});

test('without a time zone the saved times stay', async t => {
  const f = await brain(t, '');
  assert.equal(JSON.parse(await f.tool('fetch', { id: 'gmail:roof' })).metadata.date, '2026-12-23T01:40:00.000Z');
});

test('only a time that belongs to the record is rewritten', async () => {
  const { ownerTimes } = await import('../src/lib/owner-times.js');
  const row = { title: 'attachment A.pdf in email from B on 2024-01-05', ts: '2026-12-23T01:40:00.000Z', date_source: 'gmail_internal', snippet: 'log 2026-12-23T01:40:00.000Z ok' };
  const own = ownerTimes({ results: [row], day: { ts: '2026-12-23T00:00:00.000Z', date_source: 'calendar:event_start' } }, 'America/Phoenix');
  assert.equal(own.results[0].title, row.title, 'a day the mail itself names, far from its arrival, stays');
  assert.equal(own.results[0].snippet, row.snippet);
  assert.equal(own.day.ts, '2026-12-23T00:00:00.000Z', 'a calendar day has no hour');
  assert.equal(ownerTimes({ ts: '2026-07-01T12:00:00Z', date_source: 'gmail_internal' }, 'Asia/Kolkata').ts, '2026-07-01T17:30:00+05:30');
});

test('the local display preserves identifiers, subsecond instants and an invalid stored date', async () => {
  const { ownerTimes } = await import('../src/lib/owner-times.js');
  const row = { id: '[2026-12-23T01:40:00.000Z]', ts: '2026-12-23T01:40:00.625Z', date_source: 'gmail_internal' };
  const own = ownerTimes(row, 'America/Phoenix');
  assert.equal(own.id, row.id);
  assert.equal(Date.parse(own.ts), Date.parse(row.ts));
  const invalid = { ...row, ts: '2026-15-01T00:00:00Z' };
  assert.deepEqual(ownerTimes(invalid, 'America/Phoenix'), invalid);
});
