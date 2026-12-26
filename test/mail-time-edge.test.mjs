import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { cmdIngestRemote, credentialScannerFingerprint } from "../brain.mjs";
import { gmailPolicyFingerprint } from "../connectors/gmail.mjs";
import { createTokenProvider } from "../connectors/google-auth.mjs";
import { saveState } from "../ingest/run.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { backfillSourceFamilyIndex } from "../worker/src/lib/source-family-index.js";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";

const SLOT = new Date(2026,11,22,14,15,1).getTime();
const allowances = [0.5,1,15_000,29_500];

async function mailbox(t) {
  t.mock.timers.enable({apis:["Date"],now:SLOT});
  t.mock.method(console,"log",()=>{});
  t.mock.method(console,"warn",()=>{});
  const home = mkdtempSync(join(tmpdir(),"mail-time-"));
  const path = join(home,"fixture.json");
  const statePath = join(home,".brain-ingest-gmail.json");
  const lifecycle = isolatedLifecycleOptions(home);
  mkdirSync(lifecycle.machineLockRoot,{recursive:true});
  const db = await createProductFixture({env:{BRAIN_TIMEZONE:"UTC",INGEST_VERSION:{id:"fixture-runtime"}}});
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  assert.equal((await backfillSourceFamilyIndex(db.env)).complete,true);
  const m = {client:{slug:"fixture"},brain:{domain:"brain.invalid"},corpora:{gmail:{enabled:true}},
    safety:{credential_scanner:{enabled:true},ocr:{enabled:false}}};
  writeFileSync(path,JSON.stringify(m));
  writeFileSync(join(home,".brain-admin-key"),db.env.ADMIN_KEY,{mode:0o600});
  const fingerprint = credentialScannerFingerprint(true);
  saveState(statePath,{version:1,done:{},skipped:{},history_id:"100",credential_scanner_fingerprint:fingerprint,
    gmail_policy_fingerprint:gmailPolicyFingerprint({credentialScannerFingerprint:fingerprint})});
  const x = {calls:[],sent:[],receipts:[],state:()=>JSON.parse(readFileSync(statePath)),home,path,lifecycle,m,db};
  const raw = Buffer.from("From: test@example.invalid\r\nSubject: Offline\r\n\r\nA synthetic body with enough ordinary words to index safely.").toString("base64url");
  t.mock.method(globalThis,"fetch",async (url,init)=>{
    const endpoint = new URL(url);
    const route = endpoint.pathname.split("/").at(-1);
    x.calls.push(route);
    assert.ok(init.signal instanceof AbortSignal);
    const body = {id:"abc1",threadId:"abc2",historyId:"101",internalDate:String(SLOT),labelIds:["INBOX"],raw};
    if (route==="source-receipt") x.receipts.push(JSON.parse(init.body));
    if (route==="batch") x.sent.push(...JSON.parse(init.body).docs.map(d=>d.source_id));
    const early=await x.before?.(route,init);
    if (early) return early;
    let response;
    if (route==="token") response=Response.json({access_token:"synthetic",expires_in:3600});
    else if (route==="messages") response=Response.json({messages:[{id:body.id}]});
    else if (route===body.id) response=Response.json(body);
    else if (route==="history") response=Response.json({historyId:"101",history:endpoint.searchParams.get("startHistoryId")==="100"
      ? [{id:"101",messagesAdded:[{message:{id:body.id}}]}] : []});
    else {
      assert.equal(endpoint.hostname,"brain.invalid");
      response=await db.worker.fetch(new Request(url,init),db.env,{waitUntil(){}});
    }
    await x.after?.(route);
    return response;
  });
  x.run = (options={}) => cmdIngestRemote(m,path,{from:"gmail"},{
    sourceIngestLockOptions:{home}, resolveBaseUrl:async()=>"https://brain.invalid", resolveAdminKey:()=>db.env.ADMIN_KEY,
    getAccessToken:createTokenProvider({clientId:"fixture",refreshToken:"synthetic"}),
    deferGmailRemovals:true,allowPartialRefresh:true,ingestDeadlineAt:Date.now()+120_000,
    ...options});
  return x;
}

for (const edge of ["before token","token","before list","messages","quota"]) {
  test("half-hour mail yields without a failure wait at "+edge,async t=>{
    const {runMailRefresh,buildMailRefreshTask}=await import("../operations/mail-refresh.mjs");
    const x=await mailbox(t);
    let hit=0,entries=0;
    const settings={home:x.home,uid:501,now:Date.now,lockOptions:x.lifecycle,
      brainModule:{cmdIngestRemote:(_manifest,_path,_flags,turn)=>{
        entries++;
        const expire=where=>{
          if (edge==="quota" && !hit && where==="messages") {
            hit++;
            return new Response("{}",{status:429,headers:{"Retry-After":"600"}});
          }
          if (hit || edge!==where) return;
          hit++;
          t.mock.timers.setTime(turn.ingestDeadlineAt);
          if (where==="token" || where==="messages") throw new DOMException("offline","TimeoutError");
        };
        x.before=expire;
        x.after=route=>{if(route==="token") expire("before list");};
        expire("before token");
        return x.run(turn);
      }}};
    settings.expectedHash=buildMailRefreshTask(x.m,x.path,settings).definition_hash;
    const first=await runMailRefresh(x.path,settings);
    assert.equal(entries,1);
    assert.equal(hit,1);
    assert.equal(x.state().history_id,"100");
    assert.equal(x.sent.length,0);
    assert.equal(first.result,edge==="quota"?"slow_down":"stepped_aside");
    t.mock.timers.setTime(SLOT+30*60_000);
    const next=await runMailRefresh(x.path,settings);
    assert.equal(entries,2);
    assert.equal(next.result,"saved",x.calls.join(","));
    assert.deepEqual(x.sent,["abc1"]);
    assert.equal(x.state().history_id,"100","a supplementary pass cannot move history");
  });
}

for (const edge of ["before token","token","before list","history","source-families","before read","read","before send","batch","proof","save"]) {
  for (const left of allowances) test("daily Gmail "+edge+" with "+left+"ms",async t=>{
    const x=await mailbox(t);
    const end=SLOT+left;
    let hit=0,reads=0;
    const expire=where=>{
      if (hit || edge!==where) return;
      hit++;
      t.mock.timers.setTime(Math.ceil(end));
      if (["token","history","source-families","read","batch","proof"].includes(where))
        throw new DOMException("offline","TimeoutError");
    };
    x.before=route=>{
      if (route==="abc1") { reads++; expire("read"); }
      if (["token","history","source-families"].includes(route)) expire(route);
    };
    x.after=route=>{
      if (route==="token") expire("before list");
      if (route==="source-families") expire("before read");
      if (route==="abc1" && reads===2) expire("before send");
      if (route==="batch") expire("batch");
      if (route==="ingest-part-proof") {expire("proof");expire("save");}
    };
    expire("before token");
    const first=await x.run({dailyRecent:false,gmailAttachmentTurn:{fresh:0,old:0},ingestDeadlineAt:end}).catch(error=>({error}));
    assert.ok(x.calls.length>0);
    const noDispatch=left<1 && ["batch","save","proof"].includes(edge);
    if (noDispatch) {
      assert.equal(reads,2);
      assert.equal(x.sent.length,0,"less than one whole millisecond cannot start a batch");
    } else assert.equal(hit,1,"edge reached: "+x.calls.join(","));
    if (edge==="before token") assert.equal(x.calls.includes("token"),false);
    const state=x.state();
    if (edge!=="save" || noDispatch) assert.equal(state.history_id,"100");
    x.before=x.after=null;
    const resumed=await x.run({dailyRecent:false});
    assert.equal(x.state().history_id,"101");
    assert.equal(resumed.held_for_retry,0);
    assert.deepEqual(x.sent,["abc1"],"only one physical send across the pause");
    assert.ok(!first.error,"daily returned a failure instead of preserving the window");
    if (edge!=="save" || noDispatch) {
      assert.ok(first.more_history && !first.cause && !first.gmail_window_stalled,"normal pause");
      assert.equal(x.receipts[1]?.provider_check_complete,false);
      assert.equal(x.receipts[1]?.status,"ready","a timed window must not publish a failed receipt");
    }
  });
}

test("a timed out batch with no remote write stays pending and is sent on resume",async t=>{
  const x=await mailbox(t);
  let attempts=0;
  x.before=route=>{
    if (route!=="batch") return;
    attempts++;
    t.mock.timers.setTime(SLOT+15_000);
    throw new DOMException("offline","TimeoutError");
  };
  const result=await x.run({ingestDeadlineAt:SLOT+15_000});
  assert.equal(attempts,1);
  assert.equal(result.more_history,true);
  assert.equal(x.state().history_id,"100");
  assert.equal(x.db.first("SELECT count(*) AS n FROM documents").n,0);
  x.before=null;
  await x.run();
  assert.equal(x.state().history_id,"101");
  assert.equal(x.db.first("SELECT count(*) AS n FROM documents").n,1);
  assert.equal(x.sent.length,2);
});

for (const stage of [""," body"]) for (const left of allowances)
test("saved mail audit"+stage+" times out with "+left+"ms",async t=>{
  const x=await mailbox(t);
  await x.run({dailyRecent:false});
  assert.equal(x.state().history_id,"101");
  const end=Date.now()+left;
  let hit=0;
  x.before=route=>{
    if (route!=="ingest-part-proof" || hit) return;
    if (stage) return new Response(new ReadableStream({pull(controller) {
      hit++;
      t.mock.timers.setTime(Math.ceil(end));
      controller.error(new DOMException("offline","AbortError"));
    }},{highWaterMark:0}));
    hit++;
    t.mock.timers.setTime(Math.ceil(end));
    throw new DOMException("offline","TimeoutError");
  };
  const turn=await x.run({dailyRecent:false,ingestDeadlineAt:end});
  assert.equal(hit,1,x.calls.join(","));
  const receipt=x.receipts.at(-1);
  x.before=null;
  await x.run({dailyRecent:false});
  assert.deepEqual(x.sent,["abc1"]);
  assert.equal(x.receipts.at(-1).provider_check_complete,true);
  assert.equal(turn.gmail_progress_deferred,true);
  assert.equal(turn.complete,false);
  assert.equal(turn.cause,undefined);
  assert.equal(turn.gmail_window_stalled,false);
  assert.equal(turn.gmail_budget_state,"pending");
  assert.equal(receipt.provider_check_complete,false);
  assert.equal(receipt.status,"ready");
});

for (const left of allowances) test("saved mail read inherits its proof timer with "+left+"ms left",async t=>{
  const x=await mailbox(t);
  await x.run({dailyRecent:false});
  const timers=[];
  // Make the clock drive timeout signals too. Fetch observes only the signal
  // which actually made it through the HTTP layer to the transport.
  t.mock.method(AbortSignal,"timeout",ms=>{
    assert.ok(Number.isInteger(ms) && ms>=0);
    const controller=new AbortController();
    timers.push({controller,expires:Date.now()+ms});
    return controller.signal;
  });
  let checked=0,aborted=false;
  x.before=(route,init)=>{
    if (route!=="ingest-part-proof" || checked) return;
    checked++;
    t.mock.timers.setTime(SLOT+Math.ceil(left));
    for (const {controller,expires} of timers) if (expires<=Date.now())
      controller.abort(new DOMException("offline","TimeoutError"));
    aborted=init.signal.aborted;
    init.signal.throwIfAborted();
  };
  const turn=await x.run({dailyRecent:false,gmailAttachmentTurn:{fresh:0,old:0},ingestDeadlineAt:SLOT+left*3});
  assert.equal(checked,1);
  assert.ok(timers.some(timer=>timer.expires===SLOT+Math.ceil(left)));
  assert.equal(aborted,true,"HTTP must preserve the shorter proof timer");
  assert.ok(!turn.complete && turn.gmail_progress_deferred && !turn.cause);
  x.before=null;
  await x.run({dailyRecent:false});
  assert.deepEqual(x.sent,["abc1"]);
  assert.equal(x.receipts.at(-1).provider_check_complete,true);
});

for (const left of allowances) for (const edge of ["before read","read","send","batch","proof","save"])
test("half-hour delivery "+edge+" at "+left+"ms",async t=>{
  const {runMailRefresh,buildMailRefreshTask}=await import("../operations/mail-refresh.mjs");
  const x=await mailbox(t);
  let hit=0,entries=0,reads=0;
  const registered=await x.db.post("/api/admin/brain/source-register",{source:"gmail",kind:"gmail"},
    {"X-Admin-Key":x.db.env.ADMIN_KEY});
  assert.equal(registered.ok,true);
  const settings={home:x.home,uid:501,now:Date.now,lockOptions:x.lifecycle,
    brainModule:{cmdIngestRemote:(_manifest,_path,_flags,turn)=>{
      if (++entries>1) return x.run(turn);
      const end=Date.now()+left;
      const expire=where=>{
        if (hit || edge!==where) return;
        hit++;
        t.mock.timers.setTime(Math.ceil(end));
        if (["read","batch","proof"].includes(where)) throw new DOMException("offline","TimeoutError");
      };
      x.before=route=>{if (route==="abc1") {reads++;expire("read");}};
      x.after=route=>{
        if (route==="messages") expire("before read");
        if (route==="abc1" && reads===2) expire("send");
        if (route==="batch") expire("batch");
        if (route==="ingest-part-proof") {expire("proof");expire("save");}
      };
      return x.run({...turn,ingestDeadlineAt:end,gmailAttachmentTurn:{fresh:0,old:0}});
    }}};
  settings.expectedHash=buildMailRefreshTask(x.m,x.path,settings).definition_hash;
  const first=await runMailRefresh(x.path,settings);
  assert.equal(entries,1);
  if (left<2 && ["batch","save","proof"].includes(edge)) {
    assert.equal(reads,2);
    assert.equal(x.sent.length,0);
  } else assert.equal(hit,1,x.calls.join(","));
  assert.equal(x.state().history_id,"100");
  x.before=x.after=null;
  const count=x.sent.length;
  t.mock.timers.setTime(SLOT+30*60_000);
  const next=await runMailRefresh(x.path,settings);
  assert.equal(entries,2);
  assert.ok(["saved","idle"].includes(next.result),next.result);
  assert.deepEqual(x.sent,["abc1"]);
  assert.equal(x.state().history_id,"100");
  // The existing slow-mailbox contract reports the number saved so far,
  // including zero for a saved window before the first accepted message.
  if (edge==="before read") assert.equal(first.result,"idle");
  else {
    assert.equal(first.result,"saved");
    const acknowledged=left>=2 && ["proof","save"].includes(edge);
    assert.equal(first.saved,acknowledged?1:0);
    assert.equal(count,acknowledged || left>=2 && edge==="batch"?1:0);
    if (!acknowledged) {
      assert.equal(x.receipts[1]?.status,"ready");
      assert.equal(x.receipts[1]?.provider_check_complete,false);
    }
  }
});
