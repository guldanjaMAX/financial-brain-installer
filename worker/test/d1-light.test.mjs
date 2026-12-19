import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { searchKeyword } from '../src/lib/store-d1.js';
import { keywordFixture, candidateLimit, oldKeyword } from './fixtures/keyword-search.mjs';

test('a hundred broad hits need at most 800 speculative candidates', async () => {
  const f = keywordFixture(1800);
  try {
    const options = { limit: 100 };
    assert.deepEqual(await searchKeyword(f.env, 'payment', options), oldKeyword(f.db, '"payment"', options));
    assert.equal(candidateLimit(f.calls.find(c => c.sql.includes('keyword_candidates'))), 800);
  } finally { f.db.close(); }
});

test('optional indexes are restartable and lifecycle order follows insertion', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE source_events(id INTEGER PRIMARY KEY,source_name,event,at,detail);
      CREATE TABLE sync_runs(source,started_at,finished_at);
      INSERT INTO source_events VALUES (1,'a','retired',100,NULL),(2,'a','ingest',50,NULL),(3,'a','zone',200,NULL);`);
    const ddl = readFileSync(new URL('d1-load-indexes.sql', import.meta.url),'utf8');
    db.exec(ddl);
    db.exec(ddl);
    const sql = "SELECT MAX(id) FROM source_events WHERE source_name='a' AND event IN ('retired','unretired','ingest','error','registered','forget')";
    assert.equal(db.prepare(sql).get()['MAX(id)'], 2);
    assert.match(db.prepare('EXPLAIN QUERY PLAN ' + sql).get().detail, /idx_source_lifecycle_id/);
  } finally { db.close(); }
});
