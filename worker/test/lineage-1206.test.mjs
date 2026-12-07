import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';
import { discoverDocumentSuccessors } from '../src/lib/document-successors.js';

test('materialized thread keys preserve the exact JSON string-type requirement', async t => {
  const f=fixture(t);
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at,schema_version,gate_version) VALUES (1,'fixture','0.4.40','2026-12-01',95,4)");
  f.run("INSERT INTO sources(name,kind,status,created_at) VALUES ('records','upload','ready','2026-12-01')");
  for(const [id,date] of [['seed',1],['neighbor',2]]) {
    f.run(`INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_reliable,ingested_at,content_hash,meta)
      VALUES (?,'records',?,'Synthetic memo',?,1,?,?, '{}')`,id,id,date,date,id);
    f.run("INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title) VALUES (?,?,0,'A synthetic statement.','records','Synthetic memo')",'chunk-'+id,id);
  }
  for(const [seed,neighbor,linked] of [[['one'],['one'],false],[{key:'one'},{key:'one'},false],
    ['one','one',true],['one',' one',false],['["one"]',['one'],true]]) {
    f.run("UPDATE documents SET meta=? WHERE doc_uid='seed'",JSON.stringify({thread_id:seed}));
    f.run("UPDATE documents SET meta=? WHERE doc_uid='neighbor'",JSON.stringify({thread_id:neighbor}));
    const before=f.calls.length;
    const rows=await discoverDocumentSuccessors(f.env,[{doc_uid:'seed'}]);
    assert.ok(f.calls.slice(before).some(sql=>/successor-discovery/.test(sql)),'typed identities reached real SQL');
    assert.equal(rows.some(row=>row.doc_uid==='neighbor'),linked);
  }
  f.run("UPDATE documents SET meta=? WHERE doc_uid='seed'",JSON.stringify({thread_id:'standalone'}));
  const [seed] = await discoverDocumentSuccessors(f.env,[{doc_uid:'seed'}]);
  assert.equal(seed.selection.reason,'no_verified_successor_found','a complete physical page needs no truncation caution');
});

test('exact corrections outside the container page remain discoverable; an unread tail is never certified absent', async t => {
  const f=fixture(t);
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at,schema_version,gate_version) VALUES (1,'fixture','0.4.40','2026-12-01',95,4)");
  f.run("INSERT INTO sources(name,kind,status,created_at) VALUES ('records','upload','ready','2026-12-01')");
  for(let i=0;i<550;i++) {
    f.run(`INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_reliable,ingested_at,content_hash,meta)
      VALUES (?,'records',?,'Synthetic memo',?,1,?,?,?)`, 'doc-'+i,String(i),i,i,'hash-'+i,
      JSON.stringify({thread_id:'thread-'+i}));
    f.run(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title) VALUES (?,?,0,'A synthetic statement.','records','Synthetic memo')`,'chunk-'+i,'doc-'+i);
  }
  f.run(`INSERT INTO memory_supersessions(predecessor_doc_uid,successor_doc_uid,predecessor_content_hash,successor_content_hash,channel,created_at)
    VALUES ('doc-0','doc-1','hash-0','hash-1','local_mcp',1)`);
  f.run("UPDATE documents SET meta=? WHERE doc_uid='doc-549'",JSON.stringify({thread_id:'thread-2'}));
  f.run("UPDATE documents SET meta='{}' WHERE doc_uid='doc-4'");
  const rows=await discoverDocumentSuccessors(f.env,[{doc_uid:'doc-0'},{doc_uid:'doc-2'},{doc_uid:'doc-3'},{doc_uid:'doc-4'}]);
  assert.ok(f.calls.some(sql=>/successor-discovery/.test(sql)),'real SQL received nonempty seeds');
  assert.equal(rows.find(r=>r.doc_uid==='doc-0').selection.newer_record.id,'doc-1');
  assert.equal(rows.find(r=>r.doc_uid==='doc-0').selection.reason,'verified_correction');
  assert.equal(rows.find(r=>r.doc_uid==='doc-2').selection.newer_record.id,'doc-549');
  assert.equal(rows.find(r=>r.doc_uid==='doc-3').selection.reason,'discovery_unavailable');
  assert.equal(rows.find(r=>r.doc_uid==='doc-3').selection.complete,false);
  assert.equal(rows.find(r=>r.doc_uid==='doc-4').selection.reason,'no_verified_successor_found');
  assert.ok(rows.every(row=>!('_discovery_container_required' in row) && !('_discovery_page_exhaustive' in row)),
    'private SQL receipt stays internal');
});

test('successor discovery deadline preserves screened unified results and a qualified five-part answer', async t => {
  const f = await createProductFixture();
  t.after(() => f.close());
  const now = Date.parse('2026-12-06T11:00:00Z');
  t.mock.method(Date, 'now', () => now);
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('records','upload','ready','2026-12-01')");
  for (let i=0;i<5;i++) {
    f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta)
      VALUES (?, 'records', ?, 'Synthetic memo', ?, ?, '{}')`, 'memo-'+i, String(i), now, 'hash-'+i);
    f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title)
      VALUES (?, ?, 0, 'The cobalt project is active.', 'records', 'Synthetic memo')`, 'chunk-'+i,'memo-'+i);
  }
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  let reached=0, screened=0, release;
  const held = new Promise(resolve => {release=resolve;});
  f.env.DB.prepare = sql => {
    if (/sensitive-screen-window|WITH authorized AS MATERIALIZED/.test(sql)) screened++;
    const wrap = s => ({...s, bind:(...args)=>wrap(s.bind(...args)), all:async()=> {
      if (!/successor-discovery/.test(sql)) return s.all();
      reached++;
      await held;
      return s.all();
    }});
    return wrap(prepare(sql));
  };
  const run = f.post('/api/rag/unified',{q:'cobalt',limit:5,rerank:0},{'X-Admin-Key':f.env.ADMIN_KEY});
  let timer;
  try {
    const response = await Promise.race([run,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2500);})]);
    assert.equal(reached,1,'nonempty authorized candidates reached the held discovery query');
    assert.ok(response,'optional discovery must end before the request budget');
    const body = await response.json();
    assert.ok(screened>0,'stored-record admission actually ran');
    assert.equal(body.results.length,5,'all readable screened matches survive');
    assert.ok(body.results.every(row=>row.selection?.reason==='discovery_unavailable'));
    assert.ok(body.confidence.percent<100);
    assert.match(body.answer,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    assert.match(body.answer,/newer|discovery|related/i);
    assert.doesNotMatch(body.answer,/Confidence:|\b(?:High|Medium|Low)\s*\(?\d+%/i);
  } finally {clearTimeout(timer);release();await run;}
});

test('native D1 threaded corpus bounds successor work and exercises real keyword query shapes', t => {
  const f = fixture(t);
  f.run("INSERT INTO install_state(id,client_slug,product_version,installed_at,schema_version,gate_version) VALUES (1,'fixture','0.4.40','2026-12-01',95,4)");
  const chunks = process.env.LINEAGE_FULL_SCALE === '1' ? 1_905_585 : 10_000;
  const docs = Math.ceil(chunks/10);
  const run = nativeD1Fixture(t,f.db,`
    import assert from 'node:assert/strict';
    import { searchKeyword, search, coverageGapReport } from './worker/src/lib/store-d1.js';
    import { discoverDocumentSuccessors } from './worker/src/lib/document-successors.js';
    export default {async test(_,env) {
      Date.now=()=>Date.parse('2026-12-06T11:00:00Z');
      await seedDatabase(env);
      await env.DB.prepare("INSERT INTO sources(name,kind,status,created_at) VALUES ('records','upload','ready','2026-12-01')").run();
      for(let start=0;start<${docs};start+=10000) await env.DB.prepare(
        "WITH RECURSIVE ids(n) AS (VALUES(CAST(? AS INTEGER)) UNION ALL SELECT n+1 FROM ids WHERE n<?) "+
        "INSERT INTO documents(doc_uid,source,source_id,title,document_date,date_reliable,ingested_at,content_hash,meta) "+
        "SELECT 'doc-'||n,'records','item-'||n,'Synthetic meeting',n,1,n,'hash-'||n,"+
        "json_object('thread_id','thread-'||n,'family_of','family-'||n,'sender','Synthetic Sender','participants','Synthetic Attendee','status','confirmed') FROM ids"
      ).bind(start,Math.min(start+9999,${docs}-1)).run();
      for(let start=0;start<${chunks};start+=10000) await env.DB.prepare(
        "WITH RECURSIVE ids(n) AS (VALUES(CAST(? AS INTEGER)) UNION ALL SELECT n+1 FROM ids WHERE n<?) "+
        "INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title,document_date) "+
        "SELECT 'chunk-'||n,'doc-'||CAST(n/10 AS INTEGER),n%10,'invoice payment received, project event Monday, Synthetic Sender','records','Synthetic meeting',CAST(n/10 AS INTEGER) FROM ids"
      ).bind(start,Math.min(start+9999,${chunks}-1)).run();
      assert.equal((await env.DB.prepare('SELECT count(*) n FROM chunks').first()).n,${chunks});
      assert.equal((await env.DB.prepare('SELECT count(*) n FROM documents').first()).n,${docs});
      let discoveryReads=0, discoveryRows=0, keywordReads=0, keywordErrors=0;
      const prepare=env.DB.prepare.bind(env.DB);
      env.DB.prepare=sql=>{
        const wrap=s=>({bind:(...args)=>wrap(s.bind(...args)),first:()=>s.first(),run:()=>s.run(),all:async()=>{
          const started=performance.now();
          try {
            const result=await s.all();
            if(/successor-discovery/.test(sql)) {
              discoveryReads++;discoveryRows+=result.meta.rows_read;
              const plan=await prepare('EXPLAIN QUERY PLAN '+sql).bind(JSON.stringify(Array.from({length:50},(_,i)=>'doc-'+i))).all();
              console.log(JSON.stringify({stage:'successor',ms:performance.now()-started,rows_read:result.meta.rows_read,sql_bytes:new TextEncoder().encode(sql).length,plan:plan.results.map(row=>row.detail)}));
            }
            if(/chunks_fts MATCH/.test(sql)) {keywordReads++;console.log(JSON.stringify({stage:'keyword',ms:performance.now()-started,rows_read:result.meta.rows_read,sql_bytes:new TextEncoder().encode(sql).length}));}
            return result;
          } catch(error) {if(/chunks_fts MATCH/.test(sql))keywordErrors++;throw error;}
        }});return wrap(prepare(sql));
      };
      const rows=Array.from({length:50},(_,i)=>({doc_uid:'doc-'+i,text:'invoice payment received'}));
      const found=await discoverDocumentSuccessors(env,rows,{question:'Synthetic Sender'});
      assert.equal(discoveryReads,1,'real nonempty successor SQL was executed');
      assert.equal(found.length,50);
      // This is a work bound, not a machine-speed assertion. COMBO8 walks the
      // threaded corpus for every seed despite LIMIT 101 on matching output.
      const bounded=discoveryRows<200000;
      for(const query of ['Synthetic Sender','project event Monday','invoice payment received',
        'What happened with the project event on Monday?']) {
        const matches=await searchKeyword(env,query,{limit:50});assert.equal(matches.length,50);
      }
      const coverage=await coverageGapReport(env);
      assert.equal(coverage.unavailable,false,'registered source status is readable at scale');
      console.log(JSON.stringify({chunks:${chunks},documents:${docs},discoveryReads,discoveryRows,keywordReads,keywordErrors,coverage_unavailable:coverage.unavailable}));
      assert.equal(keywordErrors,0);
      assert.ok(bounded,'successor work must be bounded independently of corpus size: '+discoveryRows);
    }};
  `,{}, {timeout:600000});
  t.diagnostic(run.output);
  assert.equal(run.status,0,run.error||run.signal||run.output);
});
