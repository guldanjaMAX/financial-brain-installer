// "What mail did I get today" lists the day, and every receipt time is given in the owner's own time. Made-up mail only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { mailQuestion } from '../src/lib/mail-question.js';

const now = Date.parse('2026-12-21T20:53:00Z');
async function mailbox(t, times, { timeZone = 'America/Denver', runs = [] } = {}) {
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: timeZone } });
  t.after(() => f.close());
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES ('inbox','gmail','ready','2026-01-01',?,?,86400)", new Date(now).toISOString(), new Date(now).toISOString());
  for (const [i, [finished, error]] of runs.entries()) f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,files_seen,docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,error)
    VALUES (?,'inbox','incremental',?,?,?,1,1,0,0,0,0,1,?)`, 'run' + i, Date.parse(finished) - 60000, Date.parse(finished), error ? 0 : 1, error || null);
  const docs = times.map((at, i) => ({ source_type: 'inbox', source_id: 'm' + i, title: 'Parcel ' + i, content: `From: Sender ${i} <s${i}@example.invalid>\nSubject: Parcel ${i}\n\nSaved text ${i}.`,
    occurred_at: at, date_source: 'gmail_internal', date_reliable: true, text_source: 'native', text_reliable: true,
    metadata: { category: 'inbox', labels: ['INBOX'], extracted_as: 'gmail', evidence_lineage: { version: 1, kind: 'source_record' } } }));
  const post = async (path, body) => { const r = await f.post('/api/' + path, body, { 'X-Admin-Key': f.env.ADMIN_KEY }); assert.equal(r.status, 200); return r.json(); };
  for (let i = 0; i < docs.length; i += 10) await post('admin/brain/ingest/batch', { docs: docs.slice(i, i + 10) });
  return async (q, full = false) => {
    const body = await post('rag/think', { q });
    return full ? body : body.answer;
  };
}
// Denver is seven hours behind UTC in December: its December 21 runs from 07:00Z to 07:00Z.
const DAY = ['2026-12-21T06:59:00.000Z', '2026-12-21T07:01:00.000Z', '2026-12-21T15:30:00.000Z', '2026-12-21T19:05:00.000Z'];

test('mail of today is listed in full, and no message of the evening before', async t => {
  const ask = await mailbox(t, DAY);
  for (const q of ['what mail did I get today', 'did I get any mail today?', 'email today']) {
    const answer = await ask(q);
    for (const title of ['Parcel 1', 'Parcel 2', 'Parcel 3']) assert.ok(answer.includes(title), `${q}: ${title}`);
    assert.doesNotMatch(answer, /Parcel 0/);
  }
});
test('a question for the newest message still names one', async t => {
  const answer = await (await mailbox(t, DAY))('what is my newest email today');
  assert.match(answer, /Parcel 3/); assert.doesNotMatch(answer, /Parcel [012]/);
});
test("a receipt time is in the owner's time, with the stored instant beside it", async t => {
  const { answer, citations } = await (await mailbox(t, DAY))('what is my newest email', true);
  assert.match(answer, /came in today, Monday, December 21, at 12:05 PM: "Parcel 3" \[1\]/);
  assert.equal(citations[0].ts, DAY[3]);
  assert.doesNotMatch(answer, /UTC|confidence/i);
});
test('an owner on UTC reads the instant once', async t => {
  const { answer, citations } = await (await mailbox(t, DAY, { timeZone: 'UTC' }))('what is my newest email', true);
  assert.match(answer, /came in today, Monday, December 21, at 7:05 PM: "Parcel 3"/);
  assert.equal(citations[0].ts, DAY[3]);
  assert.equal(answer.match(/7:05 PM/g)?.length, 1);
  assert.doesNotMatch(answer.split("\n")[0], /your time/);
  assert.match(answer, /^Times are in world time \(GMT\), because your Brain does not know your time zone yet\.$/m);
});
test('a long day says that more mail may have arrived', async t => {
  const answer = await (await mailbox(t, Array.from({ length: 14 }, (_, i) => `2026-12-21T15:${10 + i}:00.000Z`)))('what mail did I get today');
  assert.match(answer, /Parcel 13/); assert.match(answer, /You got 14 emails today/);
  assert.match(answer, /The newest 12 of them:/);
  assert.equal(answer.match(/^- .*"Parcel /gm)?.length, 12);
  assert.match(answer, /Mail that came in after the last load/);
});
test('a stated number and a named month keep their meaning', () => {
  assert.equal(mailQuestion('three emails today', { now }).limit, 3);
  assert.equal(mailQuestion('latest email in December', { now }).limit, 1);
});

test('the answer says when mail was last read, and a failed try does not count as a read', async t => {
  const answer = await (await mailbox(t, DAY, { runs: [['2026-12-21T19:20:00Z'], ['2026-12-21T20:20:00Z', 'NETWORK_UNREACHABLE']] }))('what is my newest email');
  assert.match(answer, /Mail was last loaded today, Monday, December 21, at 12:20 PM\. Anything that came in after that is not here yet\./);
  assert.doesNotMatch(answer, /1:20 PM|1:53 PM/);
});
test('a saved load time alone is not called a finished mailbox check', async t => {
  assert.match(await (await mailbox(t, DAY))('what is my newest email'), /Mail was last loaded today, Monday, December 21, at 1:53 PM/);
  assert.doesNotMatch(await (await mailbox(t, DAY))('what is my newest email'), /Mail was last read/);
});
