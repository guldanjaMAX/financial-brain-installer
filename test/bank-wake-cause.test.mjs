import test from "node:test";
import assert from "node:assert/strict";
import { refreshDailyBankFeed } from "../operations/bank-feed-daily.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { collectLocalHelpEvidence, buildHelpEvidence } from "../help-evidence.mjs";
import { collectHelpBundle } from "../help-bundle-data.mjs";

for(const [step,problem,code] of [
  ["status",401,"AUTH_DENIED"],["sync",429,"RATE_LIMITED"],["sync",503,"REMOTE_UNAVAILABLE"],
  ["sync","ENETUNREACH","NETWORK_UNREACHABLE"],["sync","cut","EXTRACTION_FAILED"],
  ["health",403,"REMOTE_PERMISSION_DENIED"],["sync","receipt","EXTRACTION_FAILED"]
]) test("bank laptop keeps "+step+" "+problem+" through Help and then recovers",async()=>{
  let time=Date.parse("2026-12-09T10:01:00Z"), day=0;
  const log=[], calls=[];
  const plan={ready:true,enabled:true,identity:{id:"v1-banktest"},max_runtime_minutes:45,
    sources:[{key:"bank_feed",enabled:true,class:"server-managed",owner:"worker-cron",status:"skipped"}]};
  const run=()=>runDailyRefresh({plan,now:()=>new Date(time),scheduledInvocation:true,
    runSource:async()=>assert.fail("only the bank is due"),acquireLock:()=>({assertOwned(){},release(){}}),readFreshness:async()=>({}),writeFailureLog:row=>log.push(row),
    runBankFeed:()=>refreshDailyBankFeed({base:"https://fixture.invalid",now:()=>time,request:async url=>{
      const part=url.split("/").at(-1);
      calls.push([day,part]);
      if(!day && part===step){
        if(problem==="cut") return new Response('{"private-marker":');
        if(problem==="receipt") return Response.json({ran:1,items:[]});
        if(typeof problem==="string") throw Object.assign(new Error("private-marker"),{code:problem});
        return new Response("private-marker",{status:problem});
      }
      return Response.json(part==="sync"?{ran:0,items:[]}:part==="health"?{status:"ok"}:{configured:true,connections:[]});
    }})});
  const result=await run();
  assert.ok(calls.some(([,name])=>name===step));
  assert.equal(result.sources[0].status,"partial");
  assert.equal(log.length,1);
  assert.equal(log[0].source,"bank_activity");
  assert.equal(log[0].issue_code,code);
  assert.equal(log[0].http_status,typeof problem==="number"?problem:undefined);
  assert.equal(Date.parse(log[0].observed_at),time);
  for(const sources of [[],[{name:"bank_activity",kind:"bank_activity",state:"ok"}]]){
    const help=collectLocalHelpEvidence({checkup:{sources},daily:{enabled:true,reasonEvidence:{issues:log}},now:time});
    const sealed=collectHelpBundle(help,time), note=buildHelpEvidence(help,time);
    assert.equal(sealed.sources[0].issue_code,code);
    assert.equal(Date.parse(sealed.sources[0].last_attempt_at),time);
    assert.ok(note.includes("Reason source 1: "+code));
    assert.doesNotMatch(JSON.stringify([note,sealed,result,log]),/private-marker/);
  }
  for(day=1;day<=2;day++){
    time+=86400000;
    assert.equal((await run()).sources[0].status,"complete");
    assert.equal(calls.filter(([d,p])=>d===day && p==="sync").length,1);
    assert.equal(log.length,1);
  }
});

test("a recovered health check leaves no current warning",async()=>{
  let checks=0;
  const result=await refreshDailyBankFeed({base:"https://fixture.invalid",now:()=>Date.parse("2026-12-09T10:01:00Z"),
    request:async url=>{
      if(url.endsWith("/health") && ++checks===1) return new Response(null,{status:503});
      return Response.json(url.endsWith("/sync") ? {ran:0,items:[]} :
        url.endsWith("/health") ? {status:"ok"} : {configured:true,connections:[]});
    }});
  assert.equal(checks,2);
  assert.equal(result.complete,true);
  assert.equal(result.issue_code,undefined);
});
