import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture} from './helpers/gmail-batch-fixture.mjs';
import {listMessagePage} from '../connectors/gmail.mjs';
const NOW=Date.parse('2026-12-02T12:00:00Z');
test('an odd daily allowance reaches the actual Gmail page request',async t=>{
 t.mock.timers.enable({apis:['Date'],now:NOW});
 await fixture(async f=>{
  let lists=0,tokens=0,fetches=0;
  f.options={dailyRecent:true,ingestNowMs:()=>NOW,ingestDeadlineAt:NOW+60001};
  f.messagePage=(_,args)=>{
   lists++;
   assert.equal(args.opts.deadlineAt,NOW+30000.5);
   return listMessagePage(async()=>{tokens++;return ''},{...args,opts:{...args.opts,
    sleep:async()=>{},attempts:1,fetchImpl:async(_url,init)=>{
     fetches++;assert.ok(init.signal);
     return Response.json({messages:[{id:'new'}]});
    }}});
  };
  const run=await f.once();
  assert.equal(lists,1);
  assert.equal(tokens,1);
  assert.equal(fetches,1);
  assert.ok(!run.error);
  assert.ok(f.remoteParts.has('new'));
 });
});
test('a short third of the remaining budget gives one request, an expired budget gives none',async()=>{
 for(const remaining of [1000/3,0.5,0,-1]){
  let tokens=0,fetches=0;
  const request=listMessagePage(async()=>{tokens++;return ''},{opts:{attempts:1,now:()=>NOW,deadlineAt:NOW+remaining,
    fetchImpl:async()=>{fetches++;return Response.json({messages:[]})}}});
  if(remaining>0){
   const item=await request.catch(error=>({reason:error.reason,code:error.cause?.code}));
   assert.equal(tokens,1);
   assert.equal(fetches,1,JSON.stringify(item));
   assert.deepEqual(item.ids,[]);
  }else{
   await assert.rejects(request,error=>error.reason==='requestDeadline');
   assert.equal(tokens+fetches,0);
  }
 }
});
