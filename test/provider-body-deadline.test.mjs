import test from 'node:test';
import assert from 'node:assert/strict';
import {providerJson,providerBytes} from '../connectors/provider-sync.mjs';

for (const [read,status] of [[providerJson,200],[providerJson,503],[providerBytes,200]]) {
  test('Microsoft '+read.name+' stops an incomplete '+status+' stream after headers',async t=>{
    t.mock.timers.enable({apis:['setTimeout']});
    let start,release,cancelled=0;
    const entered=new Promise(resolve=>{start=resolve;});
    const body=new ReadableStream({
      pull(controller) {
        release=()=>{try{controller.close();}catch{/* already cancelled */}};
        start();
      },
      cancel(){cancelled++;}
    },{highWaterMark:0});
    const pending=read('microsoft','https://example.invalid/',{
      fetchImpl:async()=>new Response(body,{status}),attemptTimeoutMs:100,maxAttempts:1,
      nowImpl:()=>Date.parse('2026-12-01T00:00:00Z'),
    }).catch(error=>error);
    await entered;
    t.mock.timers.tick(101);
    await new Promise(resolve=>setImmediate(resolve));
    release();
    const error=await pending;
    assert.equal(cancelled,1);
    assert.equal(error.code,'timeout');
    assert.equal(error.status,status);
  });
}
