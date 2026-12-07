import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { legacyAnswerSelfcheckMigration } from '../../operations/migration-ledger.mjs';

const oracle = `SELECT doc_uid,source,title FROM documents
  WHERE deleted_at IS NULL AND source IN ('gmail','drive')
  ORDER BY coalesce(document_date,ingested_at) DESC, ingested_at DESC, doc_uid LIMIT 1`;

test('marker-only citation retains the exact winner when cheap existing-index prefixes disagree', async t => {
  const f = fixture(t);
  // Recreate the marker-only schema-95 state before testing both index states.
  f.db.exec("DROP INDEX IF EXISTS idx_documents_answer_selfcheck_newest");
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  // Recent imports can contain much older documents. A bounded prefix of the
  // ingestion index cannot certify the most recent document date.
  for (let i = 0; i < 128; i++) f.run(`INSERT INTO documents
    (doc_uid,source,source_id,title,document_date,ingested_at,content_hash)
    VALUES (?,?,?,?,?,?,?)`, 'recent-import-' + i, 'drive', String(i), 'Synthetic archive', 1, 20_000_000 + i, String(i));
  for (const [id, source, dated, ingested, deleted] of [
    ['z-tie', 'drive', 10_000_000, 5, null],
    ['a-tie', 'gmail', 10_000_000, 5, null],
    ['older-ingest-tie', 'gmail', 10_000_000, 4, null],
    ['undated', 'gmail', null, 9_000_000, null],
    ['zero-date', 'gmail', 0, 50_000_000, null],
    ['deleted', 'drive', 90_000_000, 90_000_000, 90_000_001],
    ['other-source', 'upload', 100_000_000, 100_000_000, null],
  ]) f.run(`INSERT INTO documents
    (doc_uid,source,source_id,title,document_date,ingested_at,deleted_at,content_hash)
    VALUES (?,?,?,?,?,?,?,?)`, id, source, id, 'Synthetic witness', dated, ingested, deleted, id);
  assert.equal(f.db.prepare(oracle).get().doc_uid, 'a-tie');
  const prefix = f.db.prepare(`SELECT doc_uid FROM documents INDEXED BY idx_documents_ingested
    WHERE deleted_at IS NULL AND source IN ('gmail','drive') ORDER BY ingested_at DESC LIMIT 64`).all();
  assert.equal(prefix.length, 64, 'bounded alternative reached a nonempty candidate set');
  assert.equal(prefix.some(row => row.doc_uid === 'a-tie'), false);
  const datedOnly = f.db.prepare(`SELECT doc_uid FROM documents INDEXED BY idx_documents_date
    WHERE deleted_at IS NULL AND source IN ('gmail','drive') ORDER BY document_date DESC LIMIT 1`).get();
  assert.equal(datedOnly.doc_uid, 'z-tie', 'dropping the tie sort changes the witness');
  const plan = f.db.prepare('EXPLAIN QUERY PLAN ' + oracle).all();
  assert.ok(plan.some(row => /TEMP B-TREE FOR ORDER BY/.test(row.detail)), 'marker-only exact query still requires its sort');
  for (const indexed of [false, true]) {
    if (indexed) f.db.exec(legacyAnswerSelfcheckMigration({ version: 95, name: '0095_answer_selfcheck_newest', checksum: '1c11caea347f1440' }, '12c8854557fec522').sql);
    let retrieved = 0;
    const result = await answerSelfcheck(f.env, { now: () => Date.parse('2026-12-05T19:00:00Z'), question: 1,
      retrieve: async newest => { retrieved++; assert.equal(newest.doc_uid, 'a-tie'); return true; } });
    assert.equal(retrieved, 1, 'the real newest-citation path reached retrieval');
    assert.equal(result.document, true);
    assert.doesNotMatch(JSON.stringify(result), /a-tie|Synthetic witness/);
  }
});
