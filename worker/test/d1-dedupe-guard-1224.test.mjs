import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { cleanupDuplicates } from '../src/lib/dedupe-cleanup.js';

// The daily removes exact copies. D1 stops at 100 nested conditions and Node's
// SQLite at 1,000, so only workerd's own D1 can say that this cleanup runs.
const STATE = `SELECT d.doc_uid,json_extract(d.meta,'$.duplicate_of') AS copy_of,d.document_date,d.zone,
  (SELECT count(*) FROM chunks c WHERE c.doc_uid=d.doc_uid) AS chunks,
  (SELECT count(*) FROM vector_outbox v WHERE v.op='delete' AND v.chunk_uid LIKE d.doc_uid||'#%') AS queued
  FROM documents d ORDER BY d.doc_uid`;

function seed(f) {
  let at = 0;
  const add = (id, { text = 'same', date = null, title = null, zone = null, chunks = 2, saved = ++at, meta = '{}' } = {}) => {
    const uid = 'drive:' + id;
    f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,content_hash,ingested_at,document_date,zone,meta)
      VALUES (?,'drive',?,?,?,?,?,?,?)`, uid, id, title, text, saved, date, zone, meta);
    for (let i = 0; i < chunks; i++) f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,source,text,vector_id,document_date,zone)
      VALUES (?,?,?,'drive',?,?,?,?)`, `${uid}#${i}`, uid, i, `Synthetic ${text} ${i}`, `v:${uid}#${i}`, date, zone);
  };
  // Ties: eight copies saved in the same instant. The lowest id stays.
  for (let i = 0; i < 8; i++) add('tie-' + i, { saved: 1 });
  // Doubles with a date and a title, saved one after another.
  for (let i = 0; i < 6; i++) add('dated-' + i, { text: 'dated', date: Date.parse('2026-10-01'), title: 'Copy ' + i });
  // Nulls and near copies that must stay: another date, zone, length or text, and no usable metadata.
  add('other-date', { text: 'dated', date: Date.parse('2026-10-02') });
  add('other-zone', { zone: 'private' });
  add('longer', { chunks: 3 });
  add('single', { text: 'alone' });
  add('no-meta', { meta: null });
}

async function finish(env, query) {
  const passes = [];
  for (let i = 0; i < 12; i++) passes.push(await cleanupDuplicates(env, { confirm: true }));
  return { passes, state: await query() };
}

test('the daily duplicate cleanup runs on workerd D1 and leaves the same documents as Node', async t => {
  const f = await createProductFixture();
  t.after(() => f.close());
  seed(f);
  const run = nativeD1Fixture(t, f.sqlite, `
    import { cleanupDuplicates } from './worker/src/lib/dedupe-cleanup.js';
    const finish = ${finish};
    export default { async test(_, env) {
      await seedDatabase(env);
      const done = await finish(env, async () => (await env.DB.prepare(${JSON.stringify(STATE)}).all()).results);
      console.log('DONE' + JSON.stringify(done) + 'END');
    } };`, { STORAGE: 'd1' });
  assert.equal(run.status, 0, run.output.slice(-1500));
  const native = JSON.parse(/DONE(\{.*\})END/s.exec(run.output)[1]);
  const node = await finish(f.env, async () => f.rows(STATE).map(row => ({ ...row })));
  assert.deepEqual(native, node);
  const copies = native.state.filter(row => row.copy_of);
  assert.ok(copies.length >= 8, 'copies were really removed');
  assert.ok(copies.every(row => row.chunks === 0 && row.queued === 2));
  assert.equal(native.state.find(row => row.doc_uid === 'drive:tie-0').chunks, 2);
  for (const id of ['other-date', 'other-zone', 'longer', 'single'])
    assert.equal(native.state.find(row => row.doc_uid === 'drive:' + id).copy_of, null, id);
});
