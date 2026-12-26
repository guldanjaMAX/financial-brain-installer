import test from 'node:test';
import assert from 'node:assert/strict';
test('the cloud budget retains explicit server cooldowns independently of isolated item failure codes',async()=>{
  const {createRefreshBudget}=await import('../worker/src/lib/refresh-runner.js');
  let calls=0;
  const budget=createRefreshBudget({now:()=>1,transport:async()=>{
    calls++;
    return new Response(null,{status:500,headers:{'Retry-After':'1800'}});
  }});
  try {
    const scope=budget.source(['https://fixture.invalid']);
    await scope.request('https://fixture.invalid/record');
    assert.equal(calls,1);
    assert.deepEqual(scope.providerHold,{hold:'provider_cooldown',retryAfter:'1800'});
  } finally { budget.close(); }
});
