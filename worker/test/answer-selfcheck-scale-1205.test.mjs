import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { archiveDocumentsSql, fullScale } from '../../test/fixtures/answer-selfcheck-scale-1205.mjs';
import { legacyAnswerSelfcheckMigration } from '../../operations/migration-ledger.mjs';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';

const stamp = '2026-12-05T19:00:00Z';
const documentCount = fullScale ? 1_905_411 : 2_048;
const name = '0095_answer_selfcheck_newest';
const marker = readFileSync(new URL(`../../migrations/d1/${name}.sql`, import.meta.url));
const checksum = createHash('sha256').update(marker).digest('hex').slice(0, 16);
const indexSql = legacyAnswerSelfcheckMigration({ version: 95, name, checksum }, '12c8854557fec522').sql;

test('native D1 verifies the newest citation and money figure with and without the ACCJOIN index', t => {
  const f = fixture(t);
  // The paired replay deliberately starts from schema 95 without migration 0097.
  f.db.exec("DROP INDEX IF EXISTS idx_documents_answer_selfcheck_newest");
  f.account('checking');
  f.account('savings', { kind: 'savings' });
  f.account('card', { kind: 'card' });
  f.row('income', 'checking', 24680, { day: '2026-11-29', payee: 'Synthetic payer' });
  for (let i = 0; i < 199; i++) {
    const day = String(i % 27 + 1).padStart(2, '0');
    const month = ['10', '11', '12'][i % 3];
    f.row('purchase-' + i, ['checking', 'savings', 'card'][i % 3], 1000 + i,
      { day: `2026-${month}-${day}`, direction: 'outflow' });
  }
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at) VALUES (1,'fixture','0.0.0','2026-01-01')");
  for (const [uid, source, documentDate, ingestedAt, deletedAt] of [
    ['a-witness', 'gmail', null, 3_000_000, null],
    ['z-same-date', 'drive', 3_000_000, 3_000_000, null],
    ['later-ingest', 'drive', 2_999_999, 4_000_000, null],
    ['deleted', 'gmail', null, 5_000_000, 6_000_000],
    ['other-source', 'message', null, 5_000_000, null],
  ]) {
    f.run(`INSERT INTO documents(doc_uid,source,source_id,title,uri,document_date,ingested_at,deleted_at,content_hash)
      VALUES (?,?,?,?,?,?,?,?,?)`, uid, source, uid, uid === 'a-witness' ? 'Quantized citation witness' : 'Synthetic archive',
      'https://example.invalid/doc', documentDate, ingestedAt, deletedAt, uid);
  }
  f.run(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title)
    VALUES ('witness-chunk','a-witness',0,'Synthetic text','gmail','Quantized citation witness')`);

  const run = nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import worker from './worker/src/index.js';
    import { handleMcp } from './worker/src/lib/mcp-endpoint.js';

    export default { async test(_, env) {
      Date.now = () => Date.parse('${stamp}');
      await seedDatabase(env);
      // Bulk-load synthetic archive rows before rebuilding the document schema
      // objects. The measured query runs with the entire schema restored.
      const { results: documentObjects } = await env.DB.prepare(
        "SELECT type,name,sql FROM sqlite_schema WHERE tbl_name='documents' AND type IN ('index','trigger') AND sql IS NOT NULL"
      ).all();
      await env.DB.batch(documentObjects.map(({ type, name }) => env.DB.prepare('DROP ' + type + ' "' + name + '"')));
      const archiveRows = ${documentCount - 5};
      for (let start = 1; start <= archiveRows; start += 100_000) {
        await env.DB.prepare(${JSON.stringify(archiveDocumentsSql)})
          .bind(start, Math.min(start + 99_999, archiveRows)).run();
      }
      assert.ok(!documentObjects.some(({ name }) => name === 'idx_documents_answer_selfcheck_newest'));
      await env.DB.batch(documentObjects.map(({ sql }) => env.DB.prepare(sql)));
      assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM documents').first()).n, ${documentCount});

      const mcp = new URL('https://brain.invalid/mcp');
      const money = await handleMcp(env, new Request(mcp, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
          name: 'brain_money_query', arguments: { sql:
            "SELECT currency,SUM(income_minor) AS figure FROM txn WHERE posted_on BETWEEN '2026-11-01' AND '2026-11-30' GROUP BY currency"
          },
        } }),
      }), mcp, { grant: { profile: 'librarian' } });
      assert.equal(money.status, 200);
      const reply = JSON.parse((await money.json()).result.content[0].text);
      assert.deepEqual(reply.rows, [{ currency: 'USD', figure: 24680 }]);

      const prepare = env.DB.prepare.bind(env.DB);
      let citation;
      env.DB.prepare = sql => {
        const statement = prepare(sql);
        if (/ORDER BY coalesce\\(document_date,\\s*ingested_at\\)/.test(sql)) {
          const all = statement.all.bind(statement);
          statement.all = async () => {
            const result = await all();
            citation = { rows: result.meta.rows_read, duration: result.meta.duration, doc: result.results[0]?.doc_uid };
            return result;
          };
        }
        return statement;
      };
      for (const indexed of [false, true]) {
        if (indexed) await prepare(${JSON.stringify(indexSql)}).run();
        citation = undefined;
        const response = await worker.fetch(new Request('https://brain.invalid/api/admin/brain/answer-selfcheck', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Admin-Key': env.ADMIN_KEY },
          body: JSON.stringify({ question: 1 }),
        }), env, {});
        assert.equal(response.status, 200);
        const receipt = await response.json();
        console.log(JSON.stringify({ documents: ${documentCount}, indexed, citation, receipt }));
        assert.equal(citation?.doc, 'a-witness', 'exact newest live Gmail or Drive document, including ties');
        if (indexed) assert.ok(citation.rows <= 32, 'indexed newest-document read examined ' + citation.rows + ' rows');
        assert.equal(receipt.document, true);
        assert.equal(receipt.money[0].pass, true);
        assert.equal(receipt.money[0].difference, 'none');
      }
    } };
  `, { STORAGE: 'd1', BRAIN_TIMEZONE: 'America/Phoenix', ADMIN_KEY: crypto.randomUUID() }, {
    timeout: fullScale ? 600_000 : 120_000,
  });
  t.diagnostic(run.output);
  assert.equal(run.status, 0, run.error || run.signal || 'native D1 self-check');
});
