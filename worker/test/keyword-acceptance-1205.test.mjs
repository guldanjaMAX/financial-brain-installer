import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { CURRENT_VERSION } from '../../test/helpers/package-version.mjs';

const fullScale = process.env.KWFIX_FULL_SCALE === '1';
const chunkCount = fullScale ? 1_905_411 : 2_048;
const stamp = '2026-12-05T19:00:00Z';
const stale = '2026-11-17T19:00:00Z';

test('natural saved question with two pending vectors against native D1', async t => {
  const f = fixture(t);
  f.account('account-a');
  f.account('account-b', { kind: 'savings' });
  f.account('new-empty', { kind: 'savings' });
  for (const name of ['account-a', 'account-b']) f.coverage(name, '2026-09-01', '2026-12-04');
  f.row('income', 'account-a', 24680, { day: '2026-11-29', payee: 'Synthetic payer' });
  f.row('purchase', 'account-b', 1000, { day: '2026-11-30', direction: 'outflow' });
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at,schema_version,gate_version,vector_projection_status,vector_projection_bootstrap_base_count) VALUES (1,'fixture',?,'2026-01-01',89,4,'pending',?)", CURRENT_VERSION, chunkCount);
  for (const [name, kind] of [['mailbox','gmail'], ['files','drive']]) f.run(
    "INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES (?,?,'ready',?,?,?,86400)",
    name, kind, stale, stale, stale);
  f.run("INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_reliable,ingested_at,content_hash) VALUES ('witness','files','witness','Quokka billing record',?,1,?,'witness')",
    Date.parse(stale), Date.parse(stale));
  f.run("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date) VALUES ('witness-chunk','witness',0,'Quokka billing record records that the client is active and billing is monthly.','files','Quokka billing record',?)", Date.parse(stale));
  const run = await nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import worker from './worker/src/index.js';
    import { Acceptance, answerResponseContractDiagnostic } from './acceptance.mjs';


    export default { async test(_, env) {
      Date.now = () => Date.parse('${stamp}');
      await seedDatabase(env);
      const count = ${chunkCount};
      const version = ${JSON.stringify(CURRENT_VERSION)};
      const date = Date.parse('${stale}');
      const docCount = Math.ceil((count - 1) / 10);
      for (let start = 0; start < docCount; start += 10000) {
        await env.DB.prepare(
          "WITH RECURSIVE ids(n) AS (VALUES(CAST(? AS INTEGER)) UNION ALL SELECT n+1 FROM ids WHERE n<?) " +
          "INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_reliable,ingested_at,content_hash) " +
          "SELECT 'archive-'||n, CASE n%2 WHEN 0 THEN 'mailbox' ELSE 'files' END, 'archive-'||n, 'Synthetic archive', ?, 1, ?, 'archive-'||n FROM ids"
        ).bind(start, Math.min(start + 9999, docCount - 1), date, date).run();
      }
      assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM documents').first()).n, docCount + 1);
      for (let start = 0; start < count - 1; start += 10000) {
        await env.DB.prepare(
          "WITH RECURSIVE ids(n) AS (VALUES(CAST(? AS INTEGER)) UNION ALL SELECT n+1 FROM ids WHERE n<?) " +
          "INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date) " +
          "SELECT 'chunk-'||n,d.doc_uid,n%10,'The client is still going through routine review',d.source,d.title,d.document_date FROM ids " +
          "JOIN documents d ON d.doc_uid=('archive-'||CAST(n/10 AS INTEGER))"
        ).bind(start, Math.min(start + 9999, count - 2)).run();
      }
      assert.equal((await env.DB.prepare('SELECT count(id) AS n FROM chunks').first()).n, count);
      assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM fin_accounts').first()).n, 3);
      assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM fin_transactions WHERE account_slug='new-empty'").first()).n, 0);
      await env.DB.prepare("INSERT INTO vector_outbox(chunk_uid,vector_id,op,queued_at) VALUES ('chunk-0','chunk-0','upsert',?),('chunk-1','chunk-1','upsert',?)").bind(Date.now()-1000,Date.now()-1000).run();
      let vectorQueries=0, readinessCalls=0;
      env.VECTORIZE = { describe: async () => {readinessCalls++;return {vectorCount:count};},
        query: async () => {vectorQueries++;return {matches:[{id:'witness-chunk',score:0.99}]};} };
      env.AI = { run: async (model) => {
        if (model.includes('bge-base')) return { data: [[1, 0]] };
        throw new Error('model unavailable in offline fixture');
      } };
      const base = 'https://brain.invalid';
      let thought;
      const fetchImpl = async (url, init) => {
        assert.equal(new URL(url).origin, base);
        const response = await worker.fetch(new Request(url, { ...init, redirect: 'manual' }), env, {});
        assert.ok(response.status < 300 || response.status >= 400, 'direct Worker fixture never redirects');
        if(new URL(url).pathname==='/api/rag/think')thought=await response.clone().json();
        return response;
      };
      const manifest = { brain: { version }, infrastructure: { cloudflare: { storage: 'd1' } }, safety: { daily_llm_spend_cap_usd: 1 } };
      const question = 'What is going on with billing with Quokka? Are they still a client?';
      const started = performance.now();
      const response = await fetchImpl(base+'/api/rag/unified',{method:'POST',headers:{'X-Admin-Key':env.ADMIN_KEY,'Content-Type':'application/json'},body:JSON.stringify({q:question,limit:5,rerank:0})});
      const body = await response.json();
      const directMs=performance.now()-started;
      console.log(JSON.stringify({phase:'direct',chunks:count,status:response.status,hits:body.results?.length,
        keyword_errors:body.timing?.stages.keyword.errors,keyword_calls:body.timing?.stages.keyword.calls,
        stages:body.timing?.stages,
        vector_queries:vectorQueries,readiness_calls:readinessCalls,ms:directMs,degraded:body.degraded,reason:body.degraded_reason}));
      assert.equal(response.status,200);
      assert.ok(body.results?.some(row=>row.title==='Quokka billing record'),'natural question returns the document');
      assert.equal(body.timing.stages.keyword.errors,0);
      assert.ok(body.timing.stages.keyword.calls>0);
      assert.ok(vectorQueries>0,'native vector hydration was reached');
      assert.equal(body.degraded_reason,'projection-catching-up','coverage remains disclosed');
      assert.match(body.meaning_search?.line,/Meaning search is available/);
      assert.ok(body.gaps.some(gap=>/new or updated text/.test(gap.detail)),'partial coverage stays explicit');
      const suite = new Acceptance({base,adminKey:env.ADMIN_KEY,manifest,expectVersion:version,fetchImpl,
        tolerateStaleSources:true,transientRetrievalAsWarnings:true,retrievalRetry:{attempts:0}});
      const summary=await suite.run({probes:[question],installState:{schema_version:89,gate_version:4,product_version:version}});
      const saved=summary.results.find(row=>row.name.startsWith('probe: '));
      console.log(JSON.stringify({phase:'acceptance',chunks:count,passed:summary.passed,probe:saved,
        failures:summary.results.filter(row=>row.status==='fail'),readiness:summary.results.find(row=>row.name==='semantic index is query-ready')}));
      assert.equal(saved?.status,'pass','full acceptance gets a document for the saved question');
      assert.equal(summary.passed,true,'small backlog permits answers with warnings, never exact readiness');
      assert.equal(summary.results.find(row=>row.name==='semantic index is query-ready')?.status,'warn');
      assert.equal(answerResponseContractDiagnostic(thought),null);
      assert.ok(thought.confidence.percent<100,'partial coverage cannot claim complete evidence');
      assert.doesNotMatch(thought.answer,/Confidence:|\\b(?:High|Medium|Low)\\s*\\(?\\d+%/i);

      let releaseReadiness;
      const heldReadiness=new Promise(resolve=>{releaseReadiness=resolve;});
      env.VECTORIZE.describe=()=>{readinessCalls++;return heldReadiness;};
      env.VECTORIZE.query=async()=>({matches:[]});
      const slowStarted=performance.now();
      const slowResponse=await fetchImpl(base+'/api/rag/unified',{method:'POST',headers:{'X-Admin-Key':env.ADMIN_KEY,'Content-Type':'application/json'},body:JSON.stringify({q:question,limit:5,rerank:0})});
      const slowBody=await slowResponse.json();
      releaseReadiness({vectorCount:count});
      console.log(JSON.stringify({phase:'stalled-readiness',chunks:count,ms:performance.now()-slowStarted,
        hits:slowBody.results?.length,stages:slowBody.timing?.stages}));
      assert.ok(slowBody.results?.some(row=>row.title==='Quokka billing record'));
      assert.equal(slowBody.timing.stages.keyword.errors,0);
      assert.equal(slowBody.timing.stages.projection_readiness.calls,1);
      assert.equal(slowBody.timing.stages.projection_readiness.errors,1,'stalled probe ends with an explicit readiness timeout');
      assert.equal(slowBody.degraded_reason,'projection-incomplete');


    } };
  `, { STORAGE: 'd1', BRAIN_TIMEZONE: 'America/Phoenix', ADMIN_KEY: crypto.randomUUID() }, { timeout: fullScale ? 600_000 : 120_000, plugins:[{
    name:'native-check-baseline', setup(build) {
      build.onLoad({filter:/[/\\]operations[/\\]check-policy\.mjs$/},args=>({
        // workerd has no host filesystem. Inline the exact checked-in policy,
        // preserving every real check identity and decision in Acceptance.
        contents:readFileSync(args.path,'utf8').replace(
          "JSON.parse(readFileSync(new URL('./check-baseline.json', import.meta.url), 'utf8'))",
          JSON.stringify(JSON.parse(readFileSync(new URL('../../operations/check-baseline.json',import.meta.url),'utf8')))),
        loader:'js',resolveDir:fileURLToPath(new URL('../../operations/',import.meta.url)),
      }));
    }
  }]});
  t.diagnostic(run.output);
  assert.equal(run.status, 0, run.error || run.signal || 'native D1 acceptance');
});
