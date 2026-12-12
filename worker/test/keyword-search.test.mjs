import test from 'node:test';
import assert from 'node:assert/strict';
import { searchKeyword } from '../src/lib/store-d1.js';
import { differentialCases, hideEarlyKeywordRows, keywordFixture, oldKeyword } from './fixtures/keyword-search.mjs';

for (const zoneCount of [97, 98]) {
  test(`keyword candidate query preserves the ${zoneCount + 2}-binding scope budget`, async () => {
    const f = keywordFixture(1000, { maxBindings: 100 });
    try {
      const zones = ['books', ...Array.from({ length: zoneCount - 1 }, (_, i) => `zone-${i}`)];
      for (const zone of zones.slice(1)) {
        f.db.prepare('INSERT INTO sources VALUES(?,?,?)').run(`source-${zone}`, 'upload', zone);
      }
      const options = { limit: 5, scope: { zones } };
      const expected = oldKeyword(f.db, '"payment"', options);
      assert.equal(expected.length, 5, 'old full-query control returns real rows');
      assert.deepEqual(await searchKeyword(f.env, 'payment', options), expected);
      const attempts = f.calls.filter(call => /chunks_fts MATCH/.test(call.sql));
      assert.ok(attempts.some(call => /keyword_candidates/.test(call.sql)), 'bounded FTS decision reached');
      assert.ok(attempts.every(call => call.params.length === zoneCount + 2), 'no extra candidate binding');
      assert.ok(attempts.every(call => !call.bindingRefused), 'D1 variable ceiling accepted every attempt');
    } finally { f.db.close(); }
  });
}

test('keyword candidates stay differential with the full FTS query', async () => {
  const f = keywordFixture();
  try { assert.equal(await differentialCases(searchKeyword, f), 24); }
  finally { f.db.close(); }
});

test('sparse narrowing ranks one eligible page and unfiltered fallback preserves exact rows', async () => {
  const f = keywordFixture();
  try {
    const filtered = { limit: 40, filters: { source: 'sparse' } };
    const expected = oldKeyword(f.db, '"payment"', filtered);
    assert.equal(expected.length, 20);
    assert.deepEqual(await searchKeyword(f.env, 'payment', filtered), expected);
    const attempts = () => f.calls.filter(call => /chunks_fts MATCH/.test(call.sql));
    assert.equal(attempts().length, 1, 'a sparse source reaches one ranked statement');
    assert.match(attempts()[0].sql, /keyword_candidates AS MATERIALIZED \([\s\S]*?MATCH \?1[\s\S]*?c\.source = \?3[\s\S]*?ORDER BY score, rowid LIMIT \?2/);

    f.db.prepare("UPDATE chunks SET chunk_ix=1 WHERE source='sparse' AND id <= ?").run(f.count - 15);
    f.db.exec(`UPDATE documents SET meta='{"brain_retained_ingest":1,"brain_active_chunk_count":1}' WHERE source='sparse';`);
    f.calls.length = 0;
    const shortPage = { ...filtered, limit: 5 };
    const lateVisible = oldKeyword(f.db, '"payment"', shortPage);
    assert.equal(lateVisible.length, 5);
    assert.deepEqual(await searchKeyword(f.env, 'payment', shortPage), lateVisible);
    assert.equal(attempts().length, 2, 'hidden revisions trigger one exact eligible page within the same source');
    f.db.exec("UPDATE chunks SET chunk_ix=0 WHERE source='sparse'");

    hideEarlyKeywordRows(f.db);
    f.calls.length = 0;
    const unfiltered = { limit: 40 };
    const exact = oldKeyword(f.db, '"payment"', unfiltered);
    assert.equal(exact.length, 20);
    assert.deepEqual(await searchKeyword(f.env, 'payment', unfiltered), exact);
    assert.equal(attempts().length, 2, 'one fast page plus one exact eligible page');
    assert.match(attempts()[1].sql, /ORDER BY score, rowid LIMIT \?2/);
  } finally { f.db.close(); }
});

test('bounded recovery drives corpus lookups from one unranked 400-row FTS page', async () => {
  const f = keywordFixture();
  try {
    f.db.exec('ANALYZE');
    const options = { limit: 40, filters: { source: 'bulk' }, readPlan: 'bounded_keyword' };
    assert.equal((await searchKeyword(f.env, 'payment', options)).length, 40);
    const attempts = f.calls.filter(call => /chunks_fts MATCH/.test(call.sql));
    assert.equal(attempts.length, 1);
    const [{ sql, params }] = attempts;
    assert.match(sql, /MATCH \?1 LIMIT 400/);
    assert.doesNotMatch(sql, /bm25/);
    const plan = f.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail);
    const page = plan.findIndex(detail => /\bSCAN top\b/.test(detail));
    assert.ok(page >= 0);
    assert.ok(plan.findIndex(detail => /\bSEARCH c\b.*(?:rowid|INTEGER PRIMARY KEY)/.test(detail)) > page, plan.join('\n'));
    assert.ok(plan.findIndex(detail => /\bSEARCH d\b.*doc_uid=\?/.test(detail)) > page, plan.join('\n'));
  } finally { f.db.close(); }
});

test('zero survivors on a filtered request use one exact eligible page', async () => {
  const f = keywordFixture(400);
  try {
    const hidden = await searchKeyword(f.env, 'payment', { limit: 5, filters: { source: 'absent-source' } });
    assert.deepEqual(hidden, []);
    const attempts = f.calls.filter(call => /chunks_fts MATCH/.test(call.sql));
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].rows, 1, 'the zero-match sentinel is not returned as a retrieval row');
    assert.match(attempts[0].sql, /ORDER BY score, rowid LIMIT \?2/);
    const visible = await searchKeyword(f.env, 'payment', { limit: 5 });
    assert.equal(visible.length, 5, 'same corpus and query have positive visible control');
  } finally { f.db.close(); }
});

test('nonpositive SQLite limits preserve the full-query contract', async () => {
  const f = keywordFixture(1000);
  try {
    for (const limit of [-1, 0]) {
      const options = { limit };
      const actual = await searchKeyword(f.env, 'payment', options);
      const expected = oldKeyword(f.db, '"payment"', options);
      assert.equal(actual.length, expected.length, 'SQLite limit retains its full result count');
      assert.deepEqual(actual, expected);
      assert.ok(f.calls.some(call => /chunks_fts MATCH/.test(call.sql)), 'real LIMIT decision reached');
    }
  } finally { f.db.close(); }
});

test('legacy retry removes memory authority only before schema 37 and keeps API rows hidden', async () => {
  for (const version of [36, 37]) {
    const f = keywordFixture(1000);
    try {
      f.db.exec(`DROP TABLE memory_supersessions; DROP TABLE custom_api_current_jobs;
        DROP TABLE custom_api_document_versions; UPDATE install_state SET schema_version=${version}`);
      const options = { limit: 5 };
      if (version === 36) {
        const actual = await searchKeyword(f.env, 'invoice', options);
        assert.deepEqual(actual, oldKeyword(f.db, '"invoice"', options, { memory: false, pointers: false }));
        assert.ok(actual.length > 0, 'legacy control reads actual rows');
      } else {
        await assert.rejects(searchKeyword(f.env, 'invoice', options), /memory_supersessions/);
      }
      assert.ok(f.calls.some(call => /schema_version FROM install_state/.test(call.sql)), 'legacy schema decision reached');
      assert.ok(f.calls.some(call => /chunks_fts MATCH/.test(call.sql)), 'actual FTS read attempted');
    } finally { f.db.close(); }
  }
});
