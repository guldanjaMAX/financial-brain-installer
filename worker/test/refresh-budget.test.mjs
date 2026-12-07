import test from 'node:test';
import assert from 'node:assert/strict';
import { createRefreshBudget } from '../src/lib/refresh-runner.js';
const origin='https://fixture.invalid';
for(const [name,limits,bytes] of [['requests',{requests:1},1],['source requests',{sourceRequests:1},1],['bytes',{bytes:2},3],['item bytes',{itemBytes:2},3],['metadata bytes',{metadataBytes:2},3]]) {
  test(`transport counts and stops ${name} at its real decision`,async()=>{
    let calls=0;const budget=createRefreshBudget({limits,now:()=>0,transport:async()=>{calls++;return new Response(new Uint8Array(bytes));}});
    const source=budget.source([origin]);
    if(name.includes('requests')) {
      await source.request(origin);await assert.rejects(source.request(origin),{code:'budget'});assert.equal(calls,1);
    } else {await assert.rejects(source.request(origin,{}, {metadata:true}),{code:'budget'});assert.equal(calls,1);}
    assert.equal(budget.counts.requests,calls);budget.close();
  });
}
test('shared source transport allowance cannot be reset by another source or retry',async()=>{
  let calls=0;const budget=createRefreshBudget({limits:{requests:2},now:()=>0,transport:async()=>{calls++;return new Response('ok');}});
  await budget.source([origin]).request(origin);await budget.source([origin]).request(origin);
  await assert.rejects(budget.source([origin]).request(origin),{code:'budget'});assert.equal(calls,2);budget.close();
});
test('provider timeout aborts the request and releases the invocation',async()=>{
  let calls=0,signal;const budget=createRefreshBudget({limits:{requestMs:1},now:()=>0,transport:async(_url,options)=>{calls++;signal=options.signal;return new Promise(()=>{});}});
  await assert.rejects(budget.source([origin]).request(origin),{code:'timeout'});assert.equal(calls,1);assert.equal(signal.aborted,true);budget.close();
});
test('unreviewed origin is rejected before protected request, healthy origin is positive control',async()=>{
  let calls=0;const budget=createRefreshBudget({now:()=>0,transport:async()=>{calls++;return new Response('ok');}}),source=budget.source([origin]);
  await assert.rejects(source.request('https://other.invalid'),{code:'origin'});assert.equal(calls,0);
  await source.request(origin);assert.equal(calls,1);budget.close();
});
test('budget overrides may only lower fixed ceilings',()=>{
  assert.throws(()=>createRefreshBudget({limits:{items:21}}),{code:'limits'});
  assert.throws(()=>createRefreshBudget({limits:{paidCalls:1}}),{code:'limits'});
  assert.equal(createRefreshBudget({limits:{items:1}}).cap.items,1);
});
test('a lowered total deadline and an invalid monotonic clock cannot bypass admission',()=>{
  let tick=0;const budget=createRefreshBudget({limits:{totalMs:1},now:()=>tick});
  budget.check();tick=1;assert.throws(()=>budget.check(),{code:'budget'});budget.close();
  assert.throws(()=>createRefreshBudget({now:()=>NaN}),{code:'clock'});
});

test('D1 exhaustion stays observable after a reader sanitizes its exception and still permits finalization',async()=>{
  let reads=0;
  const budget=createRefreshBudget({limits:{statements:20},now:()=>0});
  const db=budget.wrapDB({prepare(){return {first:async()=>{reads++;return null;}};}});
  for(let i=0;i<5;i++)await db.prepare('SELECT 1').first();
  await assert.rejects(db.prepare('SELECT 1').first(),{code:'budget'});
  assert.equal(reads,5,'metered read decision reached before the blocked read');
  assert.equal(budget.exhausted,true);assert.throws(()=>budget.check(),{code:'budget'});
  budget.finish();await db.prepare('SELECT 1').first();assert.equal(reads,6);
  budget.close();
});

import { prepare, preparedPayloadDigest } from '../src/lib/commit-boundary.js';
test('prepared replay digests bind actual binary bytes across ArrayBuffer and typed views',async()=>{
  const make=value=>[prepare('INSERT INTO fixture VALUES(?)').bind(value)];
  const a=new Uint8Array([1,2]),b=new Uint8Array([1,3]);
  assert.notEqual(await preparedPayloadDigest(make(a.buffer)),await preparedPayloadDigest(make(b.buffer)));
  assert.equal(await preparedPayloadDigest(make(a.buffer)),await preparedPayloadDigest(make(a)));
});
