import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../src/index.js';
import { search, searchKeyword } from '../src/lib/store-d1.js';
import { keywordFixture } from './fixtures/keyword-search.mjs';
import { ingestPlanStore } from '../../test/helpers/ingest-plan-store.mjs';

function library(t, source, newestLoadedFirst = false, oneBatch = false) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected network'));
  const { db, env } = ingestPlanStore();
  t.after(() => db.close());
  env.ADMIN_KEY = 'fixture-only';
  db.prepare("INSERT INTO sources(name,kind,status,created_at) VALUES(?,?,'ready','2026-01-01')").run(source, source);
  const document = db.prepare(`INSERT INTO documents(doc_uid,source,source_id,title,uri,document_date,ingested_at,content_hash)
    VALUES(?,?,?,?,'https://example.invalid/'||?,?,?,?)`);
  const chunk = db.prepare(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date)
    VALUES(?,?,0,?,?,?,?)`);
  function add(uid, title, date) {
    document.run(uid, source, uid, title, uid, date, date, uid);
    chunk.run(uid + '-chunk', uid, 'Synthetic mail body for ' + title, source, title, date);
  }
  const newest = () => add('newest', 'Synthetic invoice reminder zebra', 1.79e12);
  db.exec('BEGIN');
  if (oneBatch) {
    // One Drive batch with one time: the check asks for the lowest identity,
    // which has neither one of the oldest nor one of the newest rows.
    for (let i = 1; i <= 300; i++) add(i === 150 ? 'a-first-by-name' : 'batch' + String(i).padStart(4, '0'), 'Synthetic invoice ' + i, 1.79e12);
    db.exec('COMMIT');
    return { db, env };
  }
  if (newestLoadedFirst) newest();
  add('first', 'Dahlia invoice', 1e12);
  for (let i = 1; i <= 1200; i++) add('old' + i, 'Synthetic invoice ' + i, 1e12 + i);
  if (!newestLoadedFirst) newest();
  db.exec('COMMIT');
  return { db, env };
}

for (const [source, order, ...build] of [
  ['gmail', 'title after 1200 shared titles', false],
  ['gmail', 'title that a first load read before 1200 shared titles', true],
  ['drive', 'title after 1200 shared titles', false],
  ['drive', 'title that a first load read before 1200 shared titles', true],
  ['drive', 'title of a batch in which every file has the same time', false, true],
]) {
  test('finish can cite the newest ' + source + ' ' + order, async t => {
    const { env } = library(t, source, ...build);
    const response = await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/answer-selfcheck', {
      method: 'POST', headers: { 'X-Admin-Key': env.ADMIN_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 1 }),
    }), env, { waitUntil() {} });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).document, true);
  });
}

test('newest-first recovery stays within the full 100-binding D1 scope and excludes other zones', async t => {
  const f = keywordFixture(1200, { maxBindings: 100 });
  t.after(() => f.db.close());
  const zones = ['private', ...Array.from({ length: 97 }, (_, i) => 'other-' + i)];
  const rows = await searchKeyword(f.env, 'latest payment', { limit: 5, scope: { zones }, readPlan: 'bounded_keyword' });
  assert.equal(rows[0].doc_uid, 'bulk:1179');
  const calls = f.calls.filter(call => call.sql.includes('chunks_fts MATCH'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.length, 100);
  assert.match(calls[0].sql, /MATCH \?1 ORDER BY rowid DESC LIMIT 400/);
});

for (const [query, expected] of [['latest mail', 'newest'], ['Dahlia invoice', 'first']]) {
  test('ordinary search after a D1 overload finds ' + expected + ' within one bounded retry', async t => {
    const { db, env } = library(t, 'gmail');
    const calls = [];
    const prepare = env.DB.prepare;
    env.DB.prepare = sql => {
      if (!sql.includes('chunks_fts MATCH')) return prepare(sql);
      return { bind: (...params) => ({ all: async () => {
        calls.push({ sql, params });
        if (!sql.includes('keyword_recovery_candidates')) throw new Error('D1 DB is overloaded');
        return prepare(sql).bind(...params).all();
      } }) };
    };
    const reply = await search(env, { query, embedding: null, limit: 5, filters: { source: 'gmail' } });
    assert.equal(reply.degraded_reason, 'bounded-keyword-recovery');
    assert.equal(reply.retrieval_coverage.relevant_coverage, 'unknown');
    assert.equal(calls.length, 2);
    assert.equal(reply.results[0]?.doc_uid, expected);
    const { sql, params } = calls[1];
    assert.equal(params.length, 3);
    assert.ok(Buffer.byteLength(sql) < 100_000);
    assert.doesNotMatch(sql, /bm25/i);
    const page = sql.slice(sql.indexOf('SELECT rowid'), sql.indexOf(')', sql.indexOf('SELECT rowid')));
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + page).all(params[0]);
    assert.ok(plan.some(row => row.detail.includes('VIRTUAL TABLE INDEX')));
    assert.ok(plan.every(row => !row.detail.includes('TEMP B-TREE')), 'FTS must stream the limited page');
    assert.equal(db.prepare(page).all(params[0]).length, 400);
  });
}
