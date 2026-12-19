// Run from the repository root after npm ci. No Cloudflare credentials required.
// Measures the named SQL stages, not complete HTTP requests or provider calls.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { searchKeyword, sourceFreshnessSql, sourceInventorySql } from '../src/lib/store-d1.js';

const schema = new DatabaseSync(':memory:');
for (const file of readdirSync('migrations/d1').sort().filter(x => x.endsWith('.sql'))) {
  schema.exec(readFileSync('migrations/d1/' + file, 'utf8'));
}
// Copy only the tables and indexes needed by these reads. Seed the external
// content FTS index explicitly, without running write-side lifecycle triggers.
const tables = new Set(('documents chunks chunks_fts sources source_events sync_runs custom_api_jobs ' +
  'document_source_inventory custom_api_current_jobs custom_api_document_versions ' +
  'memory_supersessions document_access_documents install_state corpus_stats').split(' '));
const ddl = schema.prepare("SELECT tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index') ORDER BY type DESC").all()
  .filter(row => tables.has(row.tbl_name)).map(row => row.sql);
schema.close();
const runtime = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response()}}',
  compatibilityDate: '2026-05-01', d1Databases: ['DB'] }));
try {
  const db = await runtime.getD1Database('DB');
  const series = n => 'WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<' + n + ') ';
  const setup = [...ddl,
    "INSERT INTO sources(name,kind,status,created_at) VALUES ('mail','gmail','ready','2026-01-01'),('files','upload','ready','2026-01-01')",
    series(12000) + "INSERT INTO documents(doc_uid,source,source_id,ingested_at,content_hash) SELECT 'd'||i,CASE WHEN i%4=0 THEN 'files' ELSE 'mail' END,i,i,'h'||i FROM seq",
    series(36000) + "INSERT INTO chunks(id,chunk_uid,doc_uid,chunk_ix,text,source) SELECT i,'c'||i,'d'||((i+2)/3),(i-1)%3,'invoice payment received '||i,CASE WHEN ((i+2)/3)%4=0 THEN 'files' ELSE 'mail' END FROM seq",
    "INSERT INTO chunks_fts(rowid,text,title) SELECT id,text,title FROM chunks",
    series(16000) + "INSERT INTO source_events(source_name,event,at,detail) SELECT CASE WHEN i%4=0 THEN 'files' ELSE 'mail' END,'ingest',i,'{}' FROM seq",
    series(12000) + "INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at) SELECT 'r'||i,'mail','daily',i,i+1 FROM seq",
  ];
  for (let i = 0; i < setup.length; i += 25) {
    await db.batch(setup.slice(i, i+25).map(sql => db.prepare(sql)));
  }

  // Daily scheduling uses source-families mode=freshness. It pages events
  // and runs independently and sends zero as the document page size.
  const daily = async label => {
    const sql = sourceInventorySql({ includeCurrentCustomApi:true, includeFailureEvidence:true,
      includeProviderCheck:true, includeGmailSetAside:true, bounded:true, pagedReceipts:true });
    const pages = [];
    for (const [events,runs] of [[0,0],[5000,5000],[10000,10000],[15000,12000]]) {
      const result = await db.prepare(sql).bind(10001,0,0,events,runs).all();
      assert.equal(result.results.length,2);
      pages.push(result.meta.rows_read);
    }
    console.log(label, JSON.stringify({pages, rows_read:pages.reduce((a,b)=>a+b,0)}));
  };
  await daily('daily_baseline');
  if (process.argv.includes('--indexes')) {
    const sql = readFileSync(new URL('./d1-load-indexes.sql', import.meta.url), 'utf8');
    for (const ddl of sql.split(';').filter(s => s.trim())) await db.prepare(ddl).run();
  }
  if (process.argv.includes('--indexes')) await daily('daily_indexed');
  let reads = [];
  const capture = async statement => {
    const r = await statement.all();
    assert(Number.isSafeInteger(r.meta.rows_read));
    reads.push(r.meta.rows_read);
    return r;
  };
  const DB = { prepare(sql) {
    const prepared = db.prepare(sql);
    const wrap = s => ({ all: () => capture(s), first: async () => (await capture(s)).results[0] });
    return { ...wrap(prepared), bind: (...params) => wrap(prepared.bind(...params)) };
  } };
  const metrics = {};
  async function run(name, fn, expected) {
    reads = [];
    const rows = await fn();
    assert.equal(rows.length, expected);
    metrics[name] = { statements: reads, rows_read: reads.reduce((a,b) => a+b,0) };
    console.log(name, JSON.stringify(metrics[name]));
  }
  for (const [name, options] of Object.entries({
    search: {}, think: { boundThinkText: true }, filtered: { filters: { source: 'files' } },
    recovery: { readPlan: 'bounded_keyword' }
  })) {
    await run(name, () => searchKeyword({DB}, 'payment', {limit:100, ...options}), 100);
  }
  const details = { ordered:true, includeDetails:true, includeGmailSetAside:true };
  for (const [name, options] of Object.entries({
    health: {includeCustomApiJobs:true}, mcp_health: details, connector: details,
    storage_diagnostic: { ...details, includeStorageCounts:true }
  })) {
    await run(name, async () => (await capture(db.prepare(sourceFreshnessSql(options)))).results, 2);
  }
} finally { await runtime.dispose(); }
