import test from "node:test";
import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {readFinishedBrain,refreshDailyBankFeed} from "../brain.mjs";

const start=Date.UTC(2026,11,9);
const allowances=[0.5,1,15_000,29_500];
const manifest={brain:{domain:"brain.invalid"},corpora:{gmail:{enabled:true},bank_feed:{enabled:true}}};
const fixture=()=>["offline","fixture"].join("-");

for (const stage of ["health","status"]) for (const left of allowances)
test("daily bank expiry in final "+stage+" with "+left+"ms",async t=>{
  let time=start, pending=9, sent=0, hit=0, checking=false;
  const stop=start+20*60_000;
  const run=()=>refreshDailyBankFeed(null,{manifest,resolveAdminKey:fixture,
    resolveBaseUrl:async()=>"https://brain.invalid",now:()=>time});
  const calls=[];
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(new URL(url).hostname,"brain.invalid");
    assert.ok(init.signal instanceof AbortSignal);
    const key=new URL(url).pathname.split("/").at(-1);
    calls.push(key);
    if (key==="sync") {
      if (pending) {
        time+=119_999;
        sent++;
        pending--;
        return Response.json({ran:1,items:[{ok:true}]});
      }
      if (!checking) {
        checking=true;
        time=stop-left;
      }
      return Response.json({ran:0,items:[]});
    }
    if (checking && time<stop && key===stage) {
      hit++;
      time=stop;
      throw new DOMException("offline","TimeoutError");
    }
    return Response.json(key==="health"?{status:"ok"}:{configured:true,connections:[]});
  });
  const first=await run();
  assert.equal(first.ran,9);
  assert.equal(calls.filter(c=>c==="sync").length,10);
  assert.equal(hit,left<1?0:1);
  assert.equal(first.complete,false);
  time=stop+1;
  assert.equal((await run()).complete,true);
  assert.equal(sent,9);
  assert.equal(first.reason_code,"bank_time_budget_exhausted");
  assert.equal(first.issue_code,undefined);
  assert.equal(first.message,"The bank check used its time budget.");
});

test("bank request timeout before the daily cutoff still reports an outage",async t=>{
  let reads=0;
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.ok(init.signal instanceof AbortSignal);
    if (url.endsWith("/health")) return Response.json({status:"ok"});
    if (url.endsWith("/sync")) return Response.json({ran:0,items:[]});
    if (++reads===2) throw new DOMException("offline","TimeoutError");
    return Response.json({configured:true,connections:[]});
  });
  const result=await refreshDailyBankFeed(null,{manifest,resolveAdminKey:fixture,
    resolveBaseUrl:async()=>"https://brain.invalid",now:()=>start});
  assert.equal(reads,2);
  assert.equal(result.complete,false);
  assert.equal(result.issue_code,"NETWORK_UNREACHABLE");
  assert.equal(result.reason_code,undefined);
});

const readers={
  daily:()=>({plan:{enabled:true,ready:true},schedule:{installed:true,enabled:true,verified:true,
    plan_matches_registered_definition:true,registered_node_usable:true,registered_runner_usable:true}}),
  sources:()=>({complete:true,sources:[{name:"gmail",kind:"gmail",registered:true,
    receipt:{first_stored_ingest_at:new Date(start).toISOString()}}]}),
  claude:()=>({reachable:true}),
};
for (const left of allowances) test("update bank retry has "+left+"ms left",async t=>{
  const home=mkdtempSync(join(tmpdir(),"bank-edge-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const path=join(home,"fixture.json");
  writeFileSync(path,JSON.stringify(manifest));
  let time=start, waits=0, reads=0, resume=false;
  const end=start+120_000;
  const run=()=>readFinishedBrain(path,{afterUpdate:true,finishedBrainReaders:readers,
    selfcheckOptions:{resolveKey:fixture}, updateReadRetryOptions:{now:()=>time,
      sleep:async ms=>{waits++;time+=ms;if (waits===2) time=end-left;}}});
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    assert.equal(new URL(url).hostname,"brain.invalid");
    assert.equal(init.method,"GET");
    assert.ok(init.signal instanceof AbortSignal);
    reads++;
    if (!resume) {
      if (reads<3) time+=30_000;
      else time=end;
      throw new DOMException("offline","TimeoutError");
    }
    return Response.json({update_selfcheck:[
      {connection_ref:"fixture",state:"connected",opens:true,code:"BANK_ACCESS_READABLE"}]});
  });
  const turn=await run();
  assert.equal(waits,2);
  assert.equal(turn.finish_state,"not_finished");
  assert.deepEqual(turn.missing.map(item=>item.code),["bank_unchecked"]);
  const dispatched=reads;
  resume=true;
  time=end+1;
  assert.equal((await run()).finish_state,"passed");
  assert.equal(reads,dispatched+1);
  assert.equal(dispatched,left<1?2:3,"one whole millisecond is required for an HTTP timeout");
});
