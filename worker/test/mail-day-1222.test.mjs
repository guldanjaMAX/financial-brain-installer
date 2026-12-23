import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';

// A made-up tenant writes at 6:22 in the evening of December 12 in Phoenix. In UTC that is already December 13.
const EVENING = '2026-12-13T01:22:00.000Z', NOON = '2026-12-12T19:00:00.000Z';
const record = (date_source, occurred_at) => ({ source_type: 'post', source_id: 'rent', title: 'December rent', occurred_at, date_source, date_reliable: true,
  content: 'Subject: December rent\nFixture Tenant will be late with the December rent and can pay on December 28.',
  text_source: 'native', text_reliable: true, metadata: { extracted_as: 'gmail', evidence_lineage: { version: 1, kind: 'source_record' } } });
async function answer(t, zone, doc) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: zone, AI: { async run(model) { return String(model).includes('bge-') ? { data: [[0.1, 0.2, 0.3]] } : { response: '' }; } } } });
  t.after(() => f.close());
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('post','gmail','ready','2026-01-01')");
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [doc] }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.deepEqual((await saved.json()).results.map(r => r.status), ['created']);
  const reply = await f.post('/api/rag/think', { q: 'what did Fixture Tenant say about the December rent' }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(reply.status, 200);
  const body = await reply.json();
  assert.match(body.answer, /can pay on December 28/, 'the mail itself is found');
  return body.answer;
}
const day = text => /As of (\d{4}-\d{2}-\d{2})/.exec(text)?.[1];

for (const source of ['gmail_internal', 'imap_internaldate', 'message_date_header', 'mbox:date_header'])
  test(`an evening mail keeps the owner's day (${source})`, async t => assert.equal(day(await answer(t, 'America/Phoenix', record(source, EVENING))), '2026-12-12'));
test('an early mail east of London keeps the owner\'s day', async t =>
  assert.equal(day(await answer(t, 'Asia/Tokyo', record('gmail_internal', '2026-12-11T22:30:00.000Z'))), '2026-12-12'));
test('a mail at noon stays on its day', async t => assert.equal(day(await answer(t, 'America/Phoenix', record('gmail_internal', NOON))), '2026-12-12'));
test('a record that has only a day is not moved', async t =>
  assert.equal(day(await answer(t, 'America/Phoenix', { ...record('content', '2026-12-13T00:00:00.000Z'), metadata: {} })), '2026-12-13'));
for (const zone of ['', 'Not/AZone'])
  test(`without a usable time zone the day in UTC stays (${zone || 'none'})`, async t => assert.equal(day(await answer(t, zone, record('gmail_internal', EVENING))), '2026-12-13'));
