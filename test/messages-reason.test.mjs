import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeImessageCaptureProof, readImessageCaptureProof, imessageCaptureFailureReason, imessageFailureDetail } from "../operations/imessage-capture-proof.mjs";
import { buildHelpEvidence, collectLocalHelpEvidence, validHelpEvidence } from "../help-evidence.mjs";
import { collectHelpBundle } from "../help-bundle-data.mjs";

const last="2026-12-10T01:00:00.000Z", failed="2026-12-11T01:00:00.000Z";
for(const [reason,code] of [
  ["full_disk_access_denied","INPUT_REFUSED"],["chat_db_missing","INPUT_REFUSED"],
  ["chat_db_unreadable","EXTRACTION_FAILED"],["capture_transport_failed","NETWORK_UNREACHABLE"],
  ["capture_http_429","RATE_LIMITED"],["capture_http_503","REMOTE_UNAVAILABLE"],
  ["capture_response_invalid","EXTRACTION_FAILED"]
]) test("scheduled Messages proof retains "+reason+" without moving last capture",t=>{
  const home=mkdtempSync(join(tmpdir(),"message-reason-"));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const manifestPath=join(home,"manifest.json");
  let stamp=last;
  const write=proof=>writeImessageCaptureProof(manifestPath,proof,{now:()=>new Date(stamp)});
  write({complete:true,last_captured_at:last});
  const previous=readImessageCaptureProof(manifestPath);
  const error=Object.assign(new Error("private-marker"),{reason});
  stamp=failed;
  write({complete:false,reason:imessageCaptureFailureReason(error),failure_detail:imessageFailureDetail(error)});
  const proof=readImessageCaptureProof(manifestPath);
  assert.notEqual(proof.id,previous.id);
  assert.equal(proof.reason,reason);
  assert.equal(proof.last_captured_at,last);
  assert.equal(proof.observed_at,failed);
  const good={kind:"imessage",name:"imessage",state:"ok",last_good_run_at:last,last_attempt_at:last,last_attempt_code:"CHECK_OK"};
  const collect=sources=>collectLocalHelpEvidence({home,manifestPath,manifest:{corpora:{imessage:{enabled:true}}},
    now:Date.parse(stamp),checkup:{sources}});
  for(const sources of [[good],[],[{...good,name:"another_source"},good]]){
    const help=collect(sources), now=Date.parse(stamp);
    const note=buildHelpEvidence(help,now), sealed=collectHelpBundle(help,now);
    const index=sealed.sources.length;
    assert.ok(note.includes("Reason source "+index+": "+code+" | last attempt 2026-12-11T01Z"));
    assert.equal(validHelpEvidence(note),true);
    assert.equal(sealed.sources.at(-1).issue_code,code);
    assert.equal(sealed.sources.at(-1).capture_reason,reason);
    assert.equal(sealed.sources.at(-1).last_attempt_at,failed);
    assert.equal(help.diagnostics.messages[0].source,index);
    if(index===2) assert.equal(sealed.sources[0].issue_code,"CHECK_OK");
    assert.doesNotMatch(JSON.stringify([proof,note,sealed]),/private-marker/);
  }
  for(const day of [12,13]){
    stamp="2026-12-"+day+"T01:00:00.000Z";
    write({complete:true,last_captured_at:null});
    assert.equal(readImessageCaptureProof(manifestPath).last_captured_at,last);
    assert.equal(collect([good]).diagnostics.messages[0].helper,"completed");
    assert.equal(collect([good]).sources[0].last_attempt_code,"CHECK_OK");
  }
});

test("unknown capture text never reaches either representation of Help",()=>{
  let calls=0;
  const now=Date.parse(failed);
  const check=collectLocalHelpEvidence({manifestPath:join(tmpdir(),"fixture.json"),now,
    manifest:{corpora:{imessage:{enabled:true}}},checkup:{sources:[]},
    readJson(){calls++;return {complete:false,observed_at:failed,reason:"capture_http_401 private-marker"};}});
  assert.equal(calls,1);
  const bundle=collectHelpBundle(check,now);
  assert.equal(bundle.sources[0].capture_reason,"capture_unverified");
  assert.doesNotMatch(JSON.stringify([bundle,buildHelpEvidence(check,now)]),/private-marker/);
});
