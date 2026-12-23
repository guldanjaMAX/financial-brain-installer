import { PREVIOUS_VERSION } from "./helpers/package-version.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdLoad, loadSourceRegistry } from "../brain.mjs";
import { runDailyRefresh } from "../operations/daily-refresh-run.mjs";
import { appendDailySourceFailure, readDailyObservation, observeDailyRun } from "../operations/daily-refresh-observation.mjs";
import { buildHelpEvidence, collectLocalHelpEvidence, validHelpEvidence } from "../help-evidence.mjs";
import { collectHelpBundle } from "../help-bundle-data.mjs";

const identity = {id:"v1-0123456789abcdef"};
const start = Date.parse("2026-12-12T00:59:00Z");
for (const [key, name, kind, failure, code, extra={}] of [
  ["gmail","gmail","gmail",{status:429},"RATE_LIMITED"],
  ["google_drive","drive","drive",{status:403},"REMOTE_PERMISSION_DENIED"],
  ["microsoft","onedrive","onedrive",{status:401},"AUTH_DENIED"],
  ["imessage","imessage","imessage",{status:503},"REMOTE_UNAVAILABLE"],
  ["upload","files_b","upload",{code:"EIO"},"EXTRACTION_FAILED"],
  ["upload","files_b","upload",{code:"ENOSPC"},"INSTALL_DRIVE_SPACE_LOW"],
  ["upload","files_b","upload",{code:"storage_full"},"INDEX_WRITE_FAILED",{stops:true}],
  ["upload","files_b","upload",{code:"ENOTFOUND"},"NETWORK_UNREACHABLE",{progressFails:true}],
  ["upload","files_b","upload",{code:"EPERM"},"INPUT_REFUSED",{both:true}],
]) test("daily " + key + " retains " + code, async t => {
  const home = mkdtempSync(join(tmpdir(),"local-reason-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const path = join(home,"manifest.json");
  writeFileSync(path,JSON.stringify({manifest_version:1,client:{slug:"fixture",display_name:"Fixture",timezone:"America/Phoenix"},
    brain:{version:PREVIOUS_VERSION,domain:"fixture.invalid",worker_name:"fixture"},
    infrastructure:{cloudflare:{account_id:"acct",storage:"d1"}},corpora:{[key]:{enabled:true}}}));
  const names = key==="upload" ? ["files_a",name] : [name];
  let clock=start, day=0;
  const now=()=>new Date(clock), calls=[], lines=[], inventory={};
  const plan={ready:true,enabled:true,identity,manifest_path:path,max_runtime_minutes:45,
    sources:[{key,run_key:key,source_names:names,class:"machine-pull",owner:"daily-task",status:"ready"}]};
  const registry={[key]:{...loadSourceRegistry()[key],legs:()=>names.map(source=>({source,run:async()=>{
    calls.push(source);
    clock+=120000;
    if (!day && (source===name || extra.both)) throw Object.assign(new Error("private-marker"),source===name ? failure : {code:"EIO"});
    const at=now().toISOString();
    inventory[source]={kind,status:"ready",state:"ok",last_successful_run_at:at,latest_run:{outcome:"completed",
      walk_complete:true,started_at:at,finished_at:at,docs_added:1,docs_refused:0,docs_failed:0}};
    return {sent:{created:1}};
  }}))}};
  const run=()=>observeDailyRun(identity,beginObservation=>runDailyRefresh({plan,now,scheduledInvocation:true,beginObservation,
    acquireLock:()=>({assertOwned(){},release(){}}),readCheckpoint:()=>null,readFreshness:async()=>structuredClone(inventory),
    progressStore:{read:()=>null,write(){if (!day && extra.progressFails) throw Object.assign(new Error("write failed"),{code:"ENOSPC"});}},
    runSource:()=>cmdLoad(path,{lifecycleLockHeld:true,allowPartialRefresh:true,dailyNow:now,flags:{only:key},log:s=>lines.push(s),
      registry,probes:{[key]:()=>({connected:true})}}),
    writeFailureLog:record=>appendDailySourceFailure(identity,record,{home}),
  }),{home,now});
  if (extra.stops || extra.progressFails) await assert.rejects(run(),e=>e.code===(extra.stops?"storage_full":"ENOSPC"));
  else await run();
  assert.deepEqual(calls,names);
  const issues=readDailyObservation(identity,{home}).source_failures??[];
  const failed=issues.find(i=>i.source===name);
  assert.equal(failed?.issue_code,code);
  assert.equal(failed.observed_at,now().toISOString());
  assert.equal(failed.http_status,failure.status);
  if (extra.both) assert.equal(issues.find(i=>i.source==="files_a")?.issue_code,"EXTRACTION_FAILED");
  else assert.equal(issues.length,1,JSON.stringify(issues));
  const check=at=>collectLocalHelpEvidence({home,now:clock,checkup:{sources:[{name,kind,state:"ok",last_attempt_code:"CHECK_OK",
    last_attempt_at:at,last_good_run_at:at}]},daily:{enabled:true,reasonEvidence:{issues,last_attempt_at:new Date(start).toISOString()}}});
  const help=check(new Date(start+30000).toISOString());
  const note=buildHelpEvidence(help,clock), sealed=collectHelpBundle(help,clock);
  assert.equal(sealed.sources[0].issue_code,code);
  assert.equal(sealed.sources[0].last_attempt_at,failed.observed_at);
  assert.ok(note.includes("Reason source 1: "+(code==="INSTALL_DRIVE_SPACE_LOW"?"INDEX_WRITE_FAILED":code)+" | last attempt 2026-12-12T01Z"));
  assert.ok(validHelpEvidence(note));
  assert.doesNotMatch(JSON.stringify([lines,issues,note,sealed]),/private-marker|files_a_private/);
  for(day=1;day<=2;day++){
    clock=start+day*86400000;
    const result=await run();
    assert.equal(result.sources[0].status,"complete",JSON.stringify(result.sources));
    assert.equal(calls.length,names.length*(day+1));
    assert.equal(readDailyObservation(identity,{home}).source_failures,undefined);
    assert.equal(check(now().toISOString()).sources[0].last_attempt_code,"CHECK_OK");
  }
});

test("a direct runner exception cannot place ordinary private prose in the journal", async () => {
  let reached=0;
  const logged=[];
  const result=await runDailyRefresh({plan:{ready:true,enabled:true,identity,max_runtime_minutes:45,
    sources:[{key:"upload",run_key:"upload",source_names:["upload"],class:"machine-pull",owner:"daily-task",status:"ready"}]},
    now:()=>new Date(start),acquireLock:()=>({assertOwned(){},release(){}}),readFreshness:async()=>({}),
    runSource:async()=>{reached++;throw new Error("the private-marker was here");},writeFailureLog:row=>logged.push(row)});
  assert.equal(reached,1);
  assert.equal(logged.length,1);
  assert.equal(logged[0].issue_code,"UNKNOWN");
  assert.doesNotMatch(JSON.stringify([result,logged]),/private-marker/);
});
