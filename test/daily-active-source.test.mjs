import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { dailyObservationStatus } from "../operations/daily-refresh-observation.mjs";
import { collectLocalHelpEvidence, buildHelpEvidence } from "../help-evidence.mjs";

const identity={id:"v1-restart"}, start="2026-12-14T02:00:00.000Z";
function scratch(t){
  const home=fs.mkdtempSync(join(tmpdir(),"restart-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return {home,now:()=>new Date(start)};
}

for(const [name,signal] of [["drive",9],["bank_activity",15]]) test("a terminated "+name+" run retains its active source",async t=>{
  const opts=scratch(t);
  const path=join(opts.home,"manifest.json");
  fs.writeFileSync(path,"{}");
  const bank=name==="bank_activity";
  const plan={ready:true,enabled:true,identity,manifest_path:path,max_runtime_minutes:45,
    sources:[bank ? {key:"bank_feed",enabled:true,class:"server-managed",owner:"worker-cron",status:"skipped"} :
      {key:"google_drive",source_names:[name],run_key:"google_drive",class:"machine-pull",owner:"daily-task",status:"ready"}]};
  const check=runtime=>dailyObservationStatus(plan,{enabled:false},runtime,true,opts);
  let calls=0,live,dead,uncertain,updated=false;
  const capture=async()=>{
    calls++;
    live=check({known:true,running:true});
    dead=check({known:true,running:false,signal});
    uncertain=check({known:false,running:false});
    updated=true;
    return {complete:true};
  };
  await runDailyRefreshCli(path,{...opts,brainModule:{},buildPlan:async()=>plan,
    acquireLock:()=>({assertOwned(){},release(){}}),readUpdateTransaction:()=>null,
    runSource:capture,runBankFeed:capture,readFreshness:async()=>updated?{drive:{last_successful_run_at:start}}:{},
    silent:true,readCheckpoint:()=>null});
  assert.equal(calls,1);
  assert.equal(live.last_result,"running");
  assert.equal(live.source_issues,undefined);
  assert.equal(uncertain.source_issues,undefined);
  assert.equal(dead.last_result,"failed");
  assert.match(dead.last_error_line,new RegExp("signal "+signal));
  assert.equal(dead.source_issues?.[0].source,name);
  assert.equal(dead.source_issues[0].observed_at,start);
  assert.equal(dead.source_issues[0].issue_code,"COMMAND_FAILED");
  const help=collectLocalHelpEvidence({home:opts.home,checkup:{sources:[{name,kind:name}]},
    daily:{reasonEvidence:{issues:dead.source_issues}},now:Date.parse(start)});
  assert.match(buildHelpEvidence(help,Date.parse(start)),/Reason source 1: COMMAND_FAILED/);
  assert.equal(check({known:true,running:false,exit_code:0}).source_issues,undefined);
});
