import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { answerSelfcheck } from '../src/lib/answer-selfcheck.js';
import { legacyAnswerSelfcheckMigration } from '../../operations/migration-ledger.mjs';

const indexName = 'idx_documents_answer_selfcheck_newest';
const legacy = legacyAnswerSelfcheckMigration({ version: 95, name: '0095_answer_selfcheck_newest',
  checksum: '1c11caea347f1440' }, '12c8854557fec522');
for (const originalIndex of [false, true]) test(`schema-95 ${originalIndex ? 'original' : 'marker'} upgrade bounds the exact citation read`, async t => {
  const f = fixture(t, { throughSchema: 95 });
  f.db.exec(`DROP INDEX IF EXISTS ${indexName}`);
  if (originalIndex) f.db.exec(legacy.sql);
  f.account('deposit');
  f.row('receipt', 'deposit', 24680, { day: '2026-11-29', payee: 'Synthetic payer' });
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  for (const [uid, source, dated, ingested, deleted] of [
    ['z-tie', 'drive', 30, 20, null], ['a-tie', 'gmail', null, 30, null],
    ['late-import', 'drive', 1, 999, null], ['zero-date', 'gmail', 0, 1000, null],
    ['deleted', 'gmail', 9999, 9999, 9999], ['other', 'upload', 9999, 9999, null],
  ]) f.run(`INSERT INTO documents(doc_uid,source,source_id,title,document_date,ingested_at,deleted_at,content_hash)
    VALUES (?,?,?,'Synthetic witness',?,?,?,?)`, uid, source, uid, dated, ingested, deleted, uid);
  const before = f.db.prepare('SELECT * FROM documents ORDER BY doc_uid').all();
  // Replay only the pending numbered migrations over a populated schema-95 DB.
  f.applyMigrations();
  let retrieved = 0;
  const result = await answerSelfcheck(f.env, { question: 1, now: () => Date.parse('2026-12-05T19:00:00Z'),
    retrieve: async newest => { retrieved++; assert.equal(newest.doc_uid, 'a-tie'); return true; } });
  assert.equal(retrieved, 1, 'real citation decision reached exact witness retrieval');
  assert.equal(result.document, true);
  assert.equal(result.money[0].pass, true, 'independent comparison and money engine both ran');
  const executed = f.calls.filter(sql => /ORDER BY coalesce\(document_date,ingested_at\)/.test(sql)).at(-1);
  assert.ok(executed, 'real newest-document SQL was prepared');
  const plan = f.db.prepare('EXPLAIN QUERY PLAN ' + executed).all();
  assert.ok(plan.some(row => row.detail.includes(indexName)), 'numbered upgrade must install the ordering index');
  assert.ok(!plan.some(row => /TEMP B-TREE/.test(row.detail)), 'exact lookup must not sort the corpus');
  assert.deepEqual(f.db.prepare('SELECT * FROM documents ORDER BY doc_uid').all(), before);
  assert.deepEqual(f.applyMigrations(), [], 'repeat upgrade has no pending migrations');
  assert.equal(f.db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='index' AND name=?").get(indexName).n, 1);
});
