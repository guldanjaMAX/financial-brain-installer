import test from "node:test";
import assert from "node:assert/strict";
import {createProductFixture} from "./product-contract-fixture.mjs";
import {documentAnswerHasRefusal} from "../src/lib/document-answer-reading.js";
const now = Date.parse("2026-12-10T15:00:00Z");

for(const [kind,label,phrase] of [
  ["gmail","email","Gmail"],["drive","Drive","Google Drive"],["calendar","calendar","calendar"],
  ["microsoft","OneDrive","OneDrive"],["imessage","iMessage","iMessage"],
  ["upload","local folder","local folder"],["granola","Granola","Granola"],
  ["custom_api","store sales","store sales"],["bank_activity","bank activity","bank activity"]
]) test(kind+" scopes one coverage note to a failed source even without a hit",async t=>{
  t.mock.method(Date,"now",()=>now);
  const f=await createProductFixture({env:{BRAIN_TIMEZONE:"UTC"}});
  t.after(()=>f.close());
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,expected_refresh_seconds,last_complete_sweep_at,stale_reason) VALUES (?,?,?,?,?,?,?,?)",
    "records",kind,"error","2026-12-01T00:00:00Z","2026-12-09T12:00:00Z",86400,"2026-12-09T12:00:00Z","NETWORK_UNREACHABLE");
  f.raw("INSERT INTO source_events(source_name,event,at,detail) VALUES ('records','error',?,'private_marker')",
    new Date(now).toISOString());
  const headers={...await f.ownerHeaders(),Origin:"https://brain.invalid"};
  const ask=async q=>{
    const res=await f.post("/api/rag/think",{q},headers);
    assert.equal(res.status,200);
    const body=await res.json();
    assert.ok(body.answer && body.answer_contract);
    assert.equal(documentAnswerHasRefusal(body.answer),false);
    assert.equal(body.confidence,undefined);
    assert.doesNotMatch(body.answer,/confidence|\d+%|private_marker|NETWORK_UNREACHABLE/iu);
    return body;
  };
  const question="Find the latest needlefixture update in my "+phrase;
  assert.equal(f.first("SELECT COUNT(*) AS n FROM sources WHERE status='error'").n,1);
  const miss=await ask(question);
  assert.ok(miss.source_coverage_note?.includes(label));
  assert.equal(miss.answer.split(miss.source_coverage_note).length,2);
  for(const unrelated of ["Find the latest needlefixture maintenance guide",
    kind==="gmail" ? "Find the latest needlefixture meeting in my calendar about Gmail"
      : "Find the latest needlefixture email in Gmail about "+phrase]){
    assert.equal((await ask(unrelated)).source_coverage_note,undefined);
  }
  f.raw("UPDATE sources SET status='ready',last_ingest_at=?,last_complete_sweep_at=?,stale_reason=NULL",
    new Date(now).toISOString(),new Date(now).toISOString());
  assert.equal(f.first("SELECT COUNT(*) AS n FROM sources WHERE status='ready'").n,1);
  assert.equal((await ask(question)).source_coverage_note,undefined);
});
