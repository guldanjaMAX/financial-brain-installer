import assert from 'node:assert/strict';
import test from 'node:test';
import { createProductFixture } from './product-contract-fixture.mjs';
import { createQueryTiming, measureQueryStage, projectQueryTiming } from '../src/lib/query-timing.js';
import { createMcpQueryTiming } from '../../components/brain-mcp-timing.mjs';

const ANCHOR = Date.parse('2026-12-06T11:00:00Z');
const PRIVATE = 'synthetic_private_payload_314159265';
const KINDS = ['d1_overloaded', 'd1_timeout', 'd1_sql_error', 'd1_bind_limit',
  'vectorize_error', 'aborted', 'deadline', 'network', 'unknown'];

async function routeFixture(t) {
  t.mock.method(Date, 'now', () => ANCHOR);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  t.mock.method(console, 'warn', () => {});
  const f = await createProductFixture();
  t.after(() => f.close());
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('records','upload','ready','2026-12-01')");
  for (let i = 0; i < 5; i++) {
    f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta)
      VALUES (?, 'records', ?, 'Synthetic memo', ?, ?, '{}')`, 'memo-'+i, String(i), ANCHOR, 'hash-'+i);
    f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source,title)
      VALUES (?, ?, 0, 'The cobalt project is active.', 'records', 'Synthetic memo')`, 'chunk-'+i, 'memo-'+i);
  }
  f.raw("UPDATE install_state SET vector_projection_status='verified', vector_projection_bootstrap_base_count=5");
  const counts = { keyword: 0, exactNote: 0, hydration: 0, outbox: 0, state: 0, screening: 0, query: 0, describe: 0 };
  const faults = new Set();
  f.env.VECTORIZE.query = async () => {
    counts.query++;
    if (faults.has('query')) throw new Error('VECTORIZE_ERROR: '+PRIVATE);
    return { matches: Array.from({length:5}, (_, i) => ({id:'chunk-'+i, score:0.9})) };
  };
  f.env.VECTORIZE.describe = async () => { counts.describe++; return { vectorCount: 5 }; };
  const prepare = f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare = sql => {
    const stage = /chunks_fts MATCH/.test(sql) ? 'keyword'
      : /d\.doc_uid=\?1 OR d\.title=\?1/.test(sql) ? 'exactNote'
      : /WHERE c\.chunk_uid IN/.test(sql) ? 'hydration'
      : /WITH bounded AS MATERIALIZED/.test(sql) ? 'outbox'
      : /vector_projection_mutation_id AS mutation_id/.test(sql) ? 'state'
      : /sensitive-screen-window|WITH authorized AS MATERIALIZED/.test(sql) ? 'screening' : null;
    const wrap = statement => ({ ...statement,
      bind: (...args) => wrap(statement.bind(...args)),
      ...Object.fromEntries(['all', 'first'].map(method => [method, async () => {
        if (stage) counts[stage]++;
        if (stage === 'keyword' && faults.delete('keyword-timeout')) throw new Error('D1_ERROR: query timed out');
        if (faults.has(stage)) throw Object.assign(new Error('D1_ERROR: overloaded; '+PRIVATE+'; '+sql), {code:7429});
        return statement[method]();
      }])),
    });
    return wrap(prepare(sql));
  };
  const request = async () => {
    for (const key of Object.keys(counts)) counts[key] = 0;
    const response = await f.post('/api/rag/unified', {q:'cobalt',limit:5,rerank:0}, {'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status, 200, 'real unified route completed');
    return response.json();
  };
  return {f, faults, counts, request};
}

for (const readiness of ['outbox', 'state']) test(`shared D1 admission failure reaches both keyword plans, hydration and readiness ${readiness}`, async t => {
  const { faults, counts, request } = await routeFixture(t);
  const control = await request();
  assert.equal(control.results.length, 5, 'healthy control has real SQLite evidence');
  assert.ok(counts.screening > 0, 'healthy control reaches mandatory stored-record screening');
  assert.equal(counts.exactNote, 1, 'healthy search checks for an exact note');
  faults.add('keyword'); faults.add('hydration'); faults.add(readiness);
  const body = await request();
  assert.equal(counts.keyword, 2, 'ordinary SQL and bounded recovery both reached');
  assert.equal(counts.exactNote, 0, 'bounded recovery must not add a note lookup');
  // SEARCHSPEED-1224: a 7429 refusal ran nothing, so the stage asks once more.
  assert.equal(counts.hydration, 2, 'successful vector provider reached D1 hydration and its one repeat');
  assert.equal(counts.query, 1); assert.equal(counts.describe, 1);
  assert.equal(counts.outbox, 1); assert.equal(counts.state, readiness === 'state' ? 1 : 0);
  assert.equal(body.results.length, 0, 'no fabricated evidence after both authoritative reads fail');
  assert.equal(body.retrieval_coverage.state, 'failed');
  for (const [stage, calls, errors] of [['keyword',2,2],['vector',1,1],['projection_readiness',1,1],['vector_query',1,0]]) {
    assert.equal(body.timing.stages[stage].calls,calls,stage);
    assert.equal(body.timing.stages[stage].errors,errors,stage);
  }
  for (const stage of ['keyword','vector','projection_readiness'])
    assert.deepEqual(body.timing.stages[stage].error_kinds,['d1_overloaded'],stage);
  const serialized=JSON.stringify(body.timing);
  assert.equal(serialized.includes(PRIVATE),false);
  assert.equal(serialized.includes('SELECT'),false,'SQL does not enter diagnostics');
  faults.clear();
  const recovered=await request();
  assert.equal(recovered.results.length,5,'same binding recovers; no poisoned cached failure');
});

for (const failed of [['keyword','outbox'],['hydration','outbox'],['outbox'],['query']])
  test(`independent failure ${failed.join('+')} keeps screened evidence and its five-part caution`, async t => {
    const { faults, counts, request }=await routeFixture(t);
    failed.forEach(stage=>faults.add(stage));
    const body=await request();
    for(const stage of failed) assert.ok(counts[stage]>0,stage+' failure decision reached');
    assert.ok(counts.screening>0,'mandatory stored-record screening reached');
    assert.equal(body.results.length,5,'readable independent modality survives');
    assert.match(body.answer,/Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
    assert.doesNotMatch(body.answer,/Confidence:|\b(?:High|Medium|Low)\s*\(?\d+%/i);
    assert.ok(body.confidence.percent<100,'internal assessment retains incomplete evidence');
    for(const stage of ['keyword','vector','projection_readiness']) {
      if(body.timing.stages[stage].errors) assert.ok(body.timing.stages[stage].error_kinds.length>0);
    }
  });

test('mandatory stored-text failure still sets aside every reached candidate',async t=>{
  const {faults,counts,request}=await routeFixture(t);
  const control=await request(); assert.equal(control.results.length,5);
  faults.add('screening');
  const body=await request();
  assert.ok(counts.screening>0,'failed screening decision was reached');
  assert.equal(body.results.length,0);
  assert.ok(body.gaps.some(g=>g.type==='sensitive_screening_incomplete'));
});

test('timing classifies bounded primitives only, deduplicates fixed kinds, and rethrows original errors',async()=>{
  const timing=createQueryTiming({route:'unified',now:()=>0});
  const cases=[
    ['d1_overloaded',{code:7429,message:PRIVATE}],
    ['d1_timeout',{message:'D1_ERROR: query timed out '+PRIVATE}],
    ['d1_sql_error',{message:'D1_ERROR: no such table: '+PRIVATE}],
    ['d1_bind_limit',{message:'D1_ERROR: too many SQL variables '+PRIVATE}],
    ['vectorize_error',{name:'VectorizeError',message:PRIVATE}],
    ['aborted',{name:'AbortError',message:PRIVATE}],
    ['deadline',{name:'TimeoutError',message:PRIVATE}],
    ['network',{code:'ECONNRESET',message:PRIVATE}],
    ['unknown',{name:PRIVATE,message:PRIVATE,code:PRIVATE}],
    ['unknown',true],
  ];
  let reached=0;
  for(const [kind,failure] of cases) {
    const one=createQueryTiming({route:'unified',now:()=>0});
    for(let i=0;i<2;i++) {
      await assert.rejects(measureQueryStage(one,'keyword',async()=>{reached++;throw failure;}),err=>err===failure);
      assert.throws(()=>measureQueryStage(timing,'keyword',()=>{throw failure;}),err=>err===failure);
    }
    assert.deepEqual(one.finish().stages.keyword.error_kinds,[kind]);
  }
  assert.equal(reached,cases.length*2,'every injected rejection reached measured code');
  const receipt=timing.finish();
  assert.equal(receipt.stages.keyword.errors,cases.length*2);
  assert.deepEqual(receipt.stages.keyword.error_kinds,KINDS,'fixed vocabulary order bounds aggregate to nine entries');
  assert.equal(JSON.stringify(receipt).includes(PRIVATE),false);
  for(const key of ['name','message','code','cause']) {
    const failure=Object.defineProperty({},key,{get(){throw new Error(PRIVATE);}});
    const guarded=createQueryTiming({route:'unified',now:()=>0});
    assert.throws(()=>measureQueryStage(guarded,'vector',()=>{throw failure;}),err=>err===failure);
    assert.deepEqual(guarded.finish().stages.vector.error_kinds,['unknown']);
  }
  const incomplete=createQueryTiming({route:'unified',now:()=>0});
  incomplete.start('coverage');
  assert.deepEqual(incomplete.finish('error').stages.coverage.error_kinds,['unknown']);
});

test('projected timing and MCP retain closed kinds, strip content carriers, and accept old receipts',async()=>{
  const timing=createQueryTiming({route:'unified',now:()=>0});
  assert.throws(()=>measureQueryStage(timing,'keyword',()=>{throw new Error('D1_ERROR: overloaded '+PRIVATE);}));
  const receipt=timing.finish();
  const untrusted=structuredClone(receipt);
  untrusted.stages.keyword.error_kinds=['d1_overloaded',PRIVATE,'d1_overloaded',{message:PRIVATE}];
  untrusted.stages.keyword.error=PRIVATE;
  const projected=projectQueryTiming(untrusted);
  assert.deepEqual(projected.stages.keyword.error_kinds,['d1_overloaded']);
  assert.equal(JSON.stringify(projected).includes(PRIVATE),false);
  assert.deepEqual(projectQueryTiming(receipt),receipt);
  const old=structuredClone(receipt);
  for(const stage of Object.values(old.stages)) delete stage.error_kinds;
  assert.deepEqual(projectQueryTiming(old),old,'older version-1 receipts remain accepted');
  const trace=createMcpQueryTiming({route:'mcp.brain_search',now:()=>0});
  let calls=0;
  await trace.backend(async()=>{calls++;return {timing:untrusted,results:[]};});
  const mcp=trace.finish();
  assert.equal(calls,1); assert.equal(mcp.backend.length,1,'projection actually reached wrapper');
  assert.deepEqual(mcp.backend[0].stages.keyword.error_kinds,['d1_overloaded']);
  assert.equal(JSON.stringify(mcp).includes(PRIVATE),false);
  const oversized=structuredClone(receipt);
  oversized.stages.keyword.error_kinds=Array(100).fill(PRIVATE);
  assert.equal(projectQueryTiming(oversized),null,'oversized remote diagnostics are rejected');
});

test('a short D1 overload clears before the single bounded fallback', async t => {
  const { faults, counts, request } = await routeFixture(t);
  const waits = [];
  const original = globalThis.setTimeout;
  faults.add('keyword');
  t.mock.method(globalThis, 'setTimeout', (resolve, delay, ...args) => {
    if (delay >= 150 && delay <= 350) {
      waits.push(delay);
      faults.delete('keyword');
      return queueMicrotask(resolve);
    }
    return original(resolve, delay, ...args);
  });
  const body = await request();
  assert.equal(counts.keyword, 2);
  assert.equal(body.retrieval_coverage.state, 'completed');
  assert.equal(waits.length, 1);
  assert.equal(counts.exactNote, 0);
  assert.equal(body.retrieval_coverage.relevant_coverage, 'unknown');
  assert.ok(body.results.length);
});

test('keyword timeout switches plans without overload backoff', async t => {
  const { faults, counts, request } = await routeFixture(t);
  const original = globalThis.setTimeout;
  const waits = [];
  t.mock.method(globalThis, 'setTimeout', (resolve, delay, ...args) => {
    if (delay >= 150 && delay < 1000) waits.push(delay);
    return original(resolve, delay, ...args);
  });
  faults.add('keyword-timeout');
  const body = await request();
  assert.deepEqual(waits, []);
  assert.equal(counts.keyword, 2);
  assert.deepEqual(body.retrieval_coverage.attempted, ['standard', 'bounded_keyword']);
  assert.equal(body.retrieval_coverage.state, 'completed');
  assert.equal(body.retrieval_coverage.relevant_coverage, 'unknown');
});
