import test from 'node:test';
import assert from 'node:assert/strict';
import { vectorReadiness, search } from '../src/lib/store-d1.js';
import { keywordFixture } from './fixtures/keyword-search.mjs';

const now=Date.parse('2026-12-05T19:00:00Z');
function readinessFixture({expected=1_905_411,actual=expected,pending=2,age=1000,status='pending',capped=false}={}) {
  let describes=0,reads=0;
  return {get calls(){return {describes,reads};},env:{
    VECTORIZE:{describe:async()=>{describes++;return {vectorCount:actual};}},
    DB:{prepare:()=>({first:async()=>{reads++;return {schema_version:95,outbox_generation:0,
      projection_status:status,bootstrap_epoch:0,expected_vectors:expected,live_vectors:expected};}})},
  },options:{now,outbox:{pending,submitted:0,pending_is_capped:capped,oldest_queued_at:now-age}}};
}

test('query readiness is graded while exact readiness stays false',async()=>{
  const f=readinessFixture();
  const result=await vectorReadiness(f.env,f.options);
  assert.deepEqual(f.calls,{describes:1,reads:1},'provider and D1 decision reached');
  assert.equal(result.ready,false);
  assert.equal(result.reason,'vector_work_queued');
  assert.equal(result.query_ready,true);
});

for(const [label,options] of [
  ['large pending queue',{pending:501}], ['large shortfall',{actual:1_900_000}],
  ['missing age',{age:NaN}],['old queue',{age:86400000}],['future queue',{age:-1}],
  ['bootstrap',{status:'bootstrap_required'}],['small mostly missing index',{expected:10,actual:1}],
  ['no vectors',{expected:10,actual:0}],['over the proportional bound',{expected:1000,pending:2}],
])test(`graded readiness rejects ${label}`,async()=>{
  const f=readinessFixture(options),result=await vectorReadiness(f.env,f.options);
  assert.deepEqual(f.calls,{describes:1,reads:1});
  assert.equal(result.query_ready,false);
  assert.equal(result.ready,false);
});

test('readiness cannot hold a completed lexical search past its query budget',async t=>{
  const f=keywordFixture(40);t.after(()=>f.db.close());
  let release,describes=0,vectorQueries=0;
  const held=new Promise(resolve=>{release=resolve;});
  f.env.VECTORIZE={describe:()=>{describes++;return held;},query:async()=>{vectorQueries++;return {matches:[]};}};
  const warnings=[];t.mock.method(console,'warn',line=>warnings.push(JSON.parse(line)));
  const run=search(f.env,{query:'invoice',embedding:[1,0],now});
  let timer;
  try {
    const completed=await Promise.race([run.then(result=>({result})),new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3500);})]);
    assert.equal(describes,1,'the stalled readiness decision was reached once, without retry');
    assert.equal(vectorQueries,1,'semantic query was attempted independently');
    assert.ok(f.calls.some(c=>/chunks_fts MATCH/.test(c.sql)),'real FTS completed');
    assert.ok(completed,'search must leave the readiness wait within its budget');
    assert.ok(completed.result.results.length>0,'usable lexical evidence survives timeout');
    assert.equal(completed.result.degraded_reason,'projection-incomplete');
    assert.equal(warnings.filter(w=>w.stage==='projection_readiness').length,1);
  } finally {clearTimeout(timer);release({vectorCount:40});await run;}
});
