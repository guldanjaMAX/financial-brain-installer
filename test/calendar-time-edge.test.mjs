import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdLoad } from "../brain.mjs";
import { acquireSourceIngestLock } from "../operations/source-ingest-lock.mjs";
import { createTokenProvider } from "../connectors/google-auth.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const allowances = [0.5, 1, 15_000, 29_500];
const events = ["first", "second"].map(id => ({
  id, status:"confirmed", summary:"Offline event", updated:"2026-12-01T12:00:00Z",
  start:{dateTime:"2026-12-03T12:00:00Z"}, end:{dateTime:"2026-12-03T13:00:00Z"},
}));

async function calendar(t, edge, left) {
  const items = edge.includes("proof")
    ? Array.from({length:26},(_,i)=>({...events[0],id:"event"+i})) : events;
  const home = mkdtempSync(join(tmpdir(), "calendar-budget-"));
  const manifest = join(home, "fixture.json");
  const state = join(home, ".brain-ingest-calendar.json");
  writeFileSync(manifest, JSON.stringify({ client:{slug:"fixture"}, brain:{domain:"brain.invalid"},
    calendar:{maxRetries:0}, corpora:{calendar:{enabled:true}} }));
  const db = await createProductFixture();
  t.after(() => { db.close(); rmSync(home, {recursive:true,force:true}); });
  t.mock.timers.enable({apis:["Date"], now:NOW});
  t.mock.method(console, "log", () => {});
  const warnings = [];
  t.mock.method(console, "warn", line => warnings.push(line));
  const calls = [], sent = [], receipts = [];
  let end = NOW + left, hit = 0, seed = edge.includes("proof");
  const expire = where => {
    if (seed || edge !== where || hit) return false;
    hit++;
    t.mock.timers.setTime(Math.ceil(end));
    return true;
  };
  const timeout = () => { throw new DOMException("offline", "TimeoutError"); };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    assert.ok(init.signal instanceof AbortSignal);
    if (path.endsWith("/token")) {
      calls.push("token");
      if (expire("token")) timeout();
      expire("before list");
      return Response.json({access_token:"synthetic", expires_in:3600});
    }
    if (path.endsWith("/events")) {
      calls.push("list");
      if (expire("list")) timeout();
      if (expire("next page")) return Response.json({items:[],nextPageToken:"next"});
      expire("before send");
      return Response.json({items,nextSyncToken:"finished"});
    }
    assert.equal(new URL(url).hostname,"brain.invalid");
    if (path.endsWith("/source-receipt")) receipts.push(JSON.parse(init.body));
    if (path.endsWith("/ingest")) {
      sent.push(JSON.parse(init.body).source_id);
      if (expire("rejection")) return Response.json({}, {status:403});
    }
    const response = await db.worker.fetch(new Request(url,init),db.env,{waitUntil(){}});
    if (seed && sent.length === 25) t.mock.timers.setTime(Math.ceil(end));
    if (path.endsWith("/ingest") && sent.length === 1) {
      if (expire("lost reply")) timeout();
      expire("second send");
    }
    if (path.endsWith("/ingest") && sent.length === 2) expire("save");
    if (path.endsWith("/source-receipt") && receipts.at(-1).status==="indexing") expire("before proof");
    if (path.endsWith("/ingest-part-proof")) {
      calls.push("proof");
      if (expire("proof")) timeout();
    }
    return response;
  });
  const run = () => cmdLoad(manifest, { flags:{only:"calendar"}, log(){}, lifecycleLockHeld:true,
    probes:{calendar:()=>({connected:true})}, sourceIngestLockOptions:{home},
    resolveBaseUrl:()=> { calls.push("start"); return "https://brain.invalid"; },resolveAdminKey:()=>db.env.ADMIN_KEY,
    getAccessToken:createTokenProvider({clientId:"fixture",refreshToken:"synthetic"}),
    allowPartialRefresh:true, ingestDeadlineAt:end,
    calendarSharedRecordSleep:async ms=>{
      assert.equal(ms,left);
      assert.ok(expire("lease"));
    } });
  if (seed) {
    await run().catch(()=>{});
    assert.equal(sent.length,25);
    calls.length = 0;
    seed = false;
    end = Date.now()+left;
  }
  expire("before token");
  const held=edge==="lease" ? acquireSourceIngestLock({sourceName:"gmail",sharedRecord:"provider:google",home}) : null;
  const first = await run().catch(error=>({error})).finally(()=>held?.release());
  assert.equal(hit,1,edge+" reached");
  if (edge.includes("proof")) assert.equal(sent.length,25);
  if (["second send","lost reply"].includes(edge))
    assert.equal(sent.length,1,"only the first delivery reached the database");
  if (edge==="before send") assert.equal(sent.length,0);
  if (edge==="lease") assert.deepEqual(calls,[]);
  else {
    assert.equal(calls[0],"start");
    assert.equal(calls.filter(x=>x==="token").length,edge==="before token"?0:1);
    assert.equal(calls.filter(x=>x==="list").length,["before token","token","before list"].includes(edge)?0:1);
  }
  if (edge === "rejection") {
    assert.equal(sent.length,1);
    assert.ok(first.error || first.failed, "an actual rejection must stay visible");
    assert.equal(existsSync(state),false);
    return;
  }
  if (edge !== "save") {
    assert.equal(existsSync(state) && !!JSON.parse(readFileSync(state)).primary?.sync_token,false);
    const deferred = first.more_history && !first.failed && first.entries.some(row=>row.budget_continuation);
    end = Date.now()+60_000;
    const resumed = await run();
    assert.deepEqual(sent,items.map(({id})=>"gcal:primary:"+id),"no duplicate after an interrupted window");
    assert.ok(deferred,
      "the daily must see a continuation, not a failed or verified load");
    assert.ok(receipts.slice(0,-1).every(r=>r.status!=="error" && !r.provider_check_complete && !r.complete_sweep));
    assert.doesNotMatch(warnings.join(" "),/failed|could not finish/i);
    assert.equal(resumed.loaded,1);
    assert.equal(resumed.partial,0);
  } else assert.equal(first.loaded,1);
  assert.equal(JSON.parse(readFileSync(state)).primary.sync_token,"finished");
  assert.deepEqual(sent,items.map(({id})=>"gcal:primary:"+id));
  assert.equal(receipts.at(-1).provider_check_complete,true);
  assert.equal(db.first("SELECT count(*) AS n FROM documents").n,items.length);
}

test("Calendar rejection coinciding with expiry is still a failure",t=>calendar(t,"rejection",1));

for (const edge of ["before token","token","before list","list","next page","before send","second send","lost reply","save","before proof","proof"])
  for (const left of allowances) test("Calendar "+edge+" with "+left+"ms", t=>calendar(t,edge,left));

for (const left of allowances) test("Calendar lease expires with "+left+"ms",t=>calendar(t,"lease",left));
