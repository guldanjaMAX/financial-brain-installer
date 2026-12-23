import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendDailyObservation, appendDailySourceFailure, readDailyObservation } from "../operations/daily-refresh-observation.mjs";

const identity={id:"v1-restart"}, start="2026-12-14T02:00:00.000Z", next="2026-12-15T02:00:00.000Z";
const running={started_at:start,completed_at:null,result:"running",error:null};
const done={started_at:next,completed_at:next,result:"complete",error:null};
const error={source:"drive",issue_code:"RATE_LIMITED",observed_at:start,detail:"Provider throttled the read."};
function scratch(t){
  const home=fs.mkdtempSync(join(tmpdir(),"restart-"));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  return {home,now:()=>new Date(start)};
}

test("a short write cannot silently lose a daily failure",t=>{
  const opts=scratch(t);
  appendDailyObservation(identity,running,opts);
  const original=fs.writeSync;
  let short=0;
  try {
    fs.writeSync=(fd,data,...rest)=>{
      if(Buffer.isBuffer(data) && !short && data.includes("source_failure")){
        short++;
        return original(fd,data,0,23);
      }
      return original(fd,data,...rest);
    };
    syncBuiltinESMExports();
    appendDailySourceFailure(identity,error,opts);
  } finally { fs.writeSync=original;syncBuiltinESMExports(); }
  assert.equal(short,1);
  assert.equal(readDailyObservation(identity,opts).source_failures?.[0].issue_code,"RATE_LIMITED");
});

test("a torn final line does not hide an earlier failure or break tomorrow's journal",t=>{
  const opts=scratch(t);
  const paths=appendDailyObservation(identity,running,opts);
  appendDailySourceFailure(identity,error,opts);
  fs.appendFileSync(paths.log_path,'{"schema_version":1,"started_at":"2026-12');
  assert.ok(fs.readFileSync(paths.log_path,"utf8").endsWith("2026-12"));
  const stopped=readDailyObservation(identity,opts);
  assert.equal(stopped.unreadable,true);
  assert.equal(stopped.source_failures?.[0].issue_code,"RATE_LIMITED");
  appendDailyObservation(identity,{...running,started_at:next},opts);
  appendDailyObservation(identity,done,opts);
  assert.equal(readDailyObservation(identity,opts).record?.result,"complete");
  assert.ok(fs.readFileSync(paths.log_path,"utf8").includes("RATE_LIMITED"));
  fs.appendFileSync(paths.log_path,'{"schema_version":1,\n');
  appendDailyObservation(identity,done,opts);
  assert.equal(readDailyObservation(identity,opts).unreadable,true,"closed corruption remains unsafe");
});

test("a torn next start cannot make yesterday's completed record current",t=>{
  const opts=scratch(t);
  const paths=appendDailyObservation(identity,done,opts);
  fs.appendFileSync(paths.log_path,'{"sch');
  assert.ok(fs.readFileSync(paths.log_path,"utf8").endsWith('{"sch'));
  assert.equal(readDailyObservation(identity,opts).record,null);
  appendDailyObservation(identity,{...running,started_at:next},opts);
  assert.equal(readDailyObservation(identity,opts).record.result,"running");
});
