import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { walk, prepare } from "../ingest/run.mjs";
import { makeOcrCallback, requestIngestBatch } from "../brain.mjs";
import * as drive from "../connectors/google-drive.mjs";
import { syncMicrosoftGraph } from "../connectors/microsoft-graph.mjs";
import { microsoftFileSkipBeforeDownload } from "../connectors/microsoft-week1-rules.mjs";
import { extract } from "../ingest/extract.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==", "base64");
const transcription = "Synthetic receipt for the Copper Finch fixture. Total paid was 83.45 dollars on December 12.";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

const heic=readFileSync(new URL("./fixtures/ocr-solid-square.heic",import.meta.url));
const tiff=readFileSync(new URL("./fixtures/ocr-two-pages.tiff",import.meta.url));
// Both files were generated from solid-colour squares with Pillow and libheif.
for (const [ext, bytes, mime, pages] of [["png",png,"image/png",1],["jpg",jpeg,"image/jpeg",1],
  ["heic",heic,"image/heic",1],["tiff",tiff,"image/tiff",2]]) {
  test(ext + " from local, Google and Microsoft keeps its own searchable identity and original", async t => {
    const f = await createProductFixture();
    t.after(() => f.close());
    f.raw("INSERT INTO source_original_id_key_state VALUES ('primary', lower(hex(randomblob(32))))");
    const folder = mkdtempSync(join(tmpdir(), "folder-photo-"));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    let calls = 0;
    f.env.AI.run = async (model, input) => {
      if (model.includes("bge")) return { data: [[0.1,0.2,0.3]] };
      calls++;
      const url=input.messages.at(-1).content.at(-1).image_url.url;
      if (["png","jpg"].includes(ext)) assert.equal(url,"data:"+mime+";base64,"+bytes.toString("base64"));
      else assert.match(url,/^data:image\/jpeg;base64,\/9j\//);
      return { response: transcription };
    };
    const post = (url, options) => f.post(new URL(url).pathname, JSON.parse(options.body), Object.fromEntries(new Headers(options.headers)));
    const ocr = makeOcrCallback({base:"https://brain.invalid", adminKey:f.env.ADMIN_KEY, httpImpl:post});
    const name = "fixture." + ext;
    writeFileSync(join(folder, name), bytes);
    const local = await prepare(walk(folder).files[0], { sourceName:"local-fixture", ocr });
    const fromDrive = await drive.toEnvelope(async () => "fixture", { id:"item", name:"without suffix",
      mimeType:mime, size:bytes.length }, { ocr }, { fetchImpl:async () => new Response(bytes) });
    const fromMicrosoft = await syncMicrosoftGraph({ accessToken:"fixture", driveIds:["fixture"],
      includePersonalDrive:false, mailFolderIds:[], includeCalendar:false, ocr,
      fetchImpl:async url => {
        const path = new URL(url);
        if (path.pathname.endsWith("/root/delta")) return Response.json({value:[{id:"photo",name,
          size:bytes.length,file:{mimeType:mime},"@microsoft.graph.downloadUrl":"https://fixture.sharepoint.com/photo"}],
          "@odata.deltaLink":"https://graph.microsoft.com/v1.0/drives/fixture/root/delta?x=1"});
        if (path.hostname === "fixture.sharepoint.com") return new Response(bytes);
        throw new Error("unexpected synthetic Graph request: " + path.pathname);
      }});
    const docs = [local.envelope, fromDrive.envelope, fromMicrosoft.documents[0]];
    assert.equal(calls,3*pages);
    for (const doc of docs) {
      assert.equal(doc.content,Array(pages).fill(transcription).join("\n\n"));
      assert.equal(doc.metadata.ocr.pages_read,pages);
      assert.equal(doc.text_reliable, false);
      assert.equal(doc.text_source, "ocr");
    }
    const deliver = batch => requestIngestBatch({base:"https://brain.invalid", adminKey:f.env.ADMIN_KEY,
      docs:batch, fetchImpl:post, attempts:1});
    const result = JSON.parse((await deliver(docs)).raw);
    assert.equal(result.created, 3, result.error || result.code || result.results?.map(x => x.error).join(" "));
    for (const row of result.results) {
      assert.equal(row.original_sha256, digest(bytes));
      assert.equal(f.first("SELECT content_base64 FROM folder_photo_originals WHERE doc_uid=?", row.doc_uid).content_base64, bytes.toString("base64"));
      assert.ok(f.first("SELECT 1 FROM chunks_fts f JOIN chunks c ON c.id=f.rowid WHERE chunks_fts MATCH 'Finch' AND c.doc_uid=?", row.doc_uid));
    }
    const replay = JSON.parse((await deliver(docs)).raw);
    assert.equal(replay.unchanged, 3);
    assert.ok(replay.results.every(row => row.original_sha256 === digest(bytes)));
  });
}

test("HEIC and TIFF are identified and PNG opt-outs, damaged photos and size limits are explicit", async () => {
  for (const type of ["heic","tiff"]) {
    const file = { name:"example." + type, mimeType:"image/" + type };
    assert.equal(drive.triage(file).download, true);
    assert.equal(microsoftFileSkipBeforeDownload(file), null);
  }
  const ocr = makeOcrCallback({httpImpl:() => assert.fail("no model call")});
  assert.equal((await extract(png,"example.png")).code, "photo_ocr_off");
  assert.equal((await extract(png,"wrong.jpg",{ocr})).code, "photo_unreadable");
  assert.equal((await extract(Buffer.alloc(8*1024*1024+1),"large.png",{ocr})).code, "photo_too_large");
});

test("a daily budget hold stays retryable and never becomes a permanent file skip", async () => {
  const ocr = makeOcrCallback({httpImpl:async () => Response.json({llm_cap_exceeded:true},{status:429})});
  await assert.rejects(extract(png,"receipt.png",{ocr,ocrDocument:{source:"fixture",sourceItemId:"1"}}),
    e => e.llm_cap_exceeded && e.retryable && /midnight UTC/.test(e.message));
});


test("a camera-sized JPEG keeps every original byte, stale workers cannot settle it, and deletion removes its parts",async t => {
  const f=await createProductFixture(); t.after(()=>f.close());
  const comment=Buffer.alloc(64*1024-1,42);
  comment.set([255,254,255,253]); // Valid JPEG COM segment. The length includes its two length bytes.
  const bytes=Buffer.concat([jpeg.subarray(0,2),...Array(52).fill(comment),jpeg.subarray(2)]);
  const post=(url,options)=>f.post(new URL(url).pathname,JSON.parse(options.body),Object.fromEntries(new Headers(options.headers)));
  f.env.AI.run=async (model,input)=>{
    if(model.includes("bge"))return {data:[[.1,.2,.3]]};
    const uri=input.messages.at(-1).content.at(-1).image_url.url;
    assert.ok(uri.length<4_000_000);return {response:transcription};
  };
  const ocr=makeOcrCallback({base:"https://brain.invalid",adminKey:f.env.ADMIN_KEY,httpImpl:post});
  const result=await drive.toEnvelope(async()=>"fixture",{id:"large",name:"camera.jpg",mimeType:"image/jpeg",size:bytes.length},
    {ocr},{fetchImpl:async()=>new Response(bytes)});
  const doc=result.envelope;
  assert.equal(doc.photo_original.sha256,digest(bytes));
  const send=(fetchImpl,docs=[doc])=>requestIngestBatch({base:"https://brain.invalid",adminKey:f.env.ADMIN_KEY,docs,fetchImpl,attempts:1});
  const body=JSON.parse((await send(post)).raw);
  assert.ok(body.results,body.error || body.code);
  const receipt=body.results[0];
  assert.equal(receipt.original_sha256,digest(bytes));
  const parts=f.rows("SELECT content_base64 FROM folder_photo_originals WHERE doc_uid=? ORDER BY part",receipt.doc_uid);
  assert.ok(parts.length>1);
  assert.ok(Buffer.from(parts.map(r=>r.content_base64).join(""),"base64").equals(bytes));
  await assert.rejects(send(async()=>Response.json({results:[{source_id:doc.source_id,source_type:doc.source_type,status:"created"}]})),/original photo/i);
  f.raw("UPDATE documents SET deleted_at='2026-12-12' WHERE doc_uid=?",receipt.doc_uid);
  assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals WHERE doc_uid=?",receipt.doc_uid).n,0);
});

test("an over-limit TIFF is set aside before any model call", async () => {
  const ocr=makeOcrCallback({maxPages:1,httpImpl:()=>assert.fail("model called")});
  assert.equal((await extract(tiff,"fixture.tif",{ocr})).code,"photo_page_limit");
});

test("OneDrive stores each accepted original before a cap hold and commits delta only after the remaining photo",async t=>{
  const {runProviderConnector}=await import("../connectors/provider-runtime.mjs");
  const f=await createProductFixture();t.after(()=>f.close());
  const receipts=[], acks=[];let state=null, limit=true, modelCalls=0;
  f.env.AI.run=async model=>model.includes("bge")?{data:[[.1,.2,.3]]}:(modelCalls++,{response:transcription});
  const post=(url,options)=>f.post(new URL(url).pathname,JSON.parse(options.body),Object.fromEntries(new Headers(options.headers)));
  const ocr=makeOcrCallback({base:"https://brain.invalid",adminKey:f.env.ADMIN_KEY,httpImpl:(url,options)=>{
    if(limit && JSON.parse(options.body).image_media_type==="image/jpeg")return Response.json({llm_cap_exceeded:true},{status:429});
    return post(url,options);
  }});
  const remote=async input=>{
    const url=new URL(input);
    if(url.hostname==="fixture.sharepoint.com") return new Response(url.pathname==="/one"?png:jpeg);
    assert.equal(url.hostname,"graph.microsoft.com");
    assert.ok(url.pathname.endsWith("/root/delta"));
    return Response.json({value:[["one","png","image/png"],["two","jpg","image/jpeg"]].map(([id,ext,mimeType])=>({
      id,name:id+"."+ext,file:{mimeType},"@microsoft.graph.downloadUrl":"https://fixture.sharepoint.com/"+id})),
      "@odata.deltaLink":"https://graph.microsoft.com/v1.0/drives/d/root/delta?delta=next"});
  };
  const run=()=>runProviderConnector({provider:"microsoft",source:"microsoft",kind:"microsoft",
    base:"https://brain.invalid",adminKey:f.env.ADMIN_KEY,resolveAccess:async()=>({accessToken:"fixture"}),
    loadState:()=>state,saveState:next=>{state=next;},listStoredFamilies:async()=>new Set(),
    sync:args=>syncMicrosoftGraph({...args,driveIds:["d"],includePersonalDrive:false,includeCalendar:false,
      mailFolderIds:[],ocr,fetchImpl:remote}),
    sendBatch:args=>requestIngestBatch({...args,fetchImpl:post,attempts:1}),
    acknowledgePhoto:async ids=>{assert.ok(ids.length);acks.push(...ids);},
    postReceipt:async(_base,_key,receipt)=>{receipts.push(receipt);}});
  await assert.rejects(run(),error=>error.llm_cap_exceeded);
  assert.equal(state,null);
  assert.equal(f.first("SELECT count(DISTINCT doc_uid) n FROM folder_photo_originals").n,1);
  assert.match(receipts.at(-1).detail,/midnight UTC/);
  assert.equal(receipts.at(-1).docs_added,1);
  limit=false;const result=await run();
  assert.equal(result.cursor_advanced,true);
  assert.equal(result.tally.created,1);assert.equal(result.tally.unchanged,1);
  assert.equal(f.first("SELECT count(DISTINCT doc_uid) n FROM folder_photo_originals").n,2);
  assert.equal(modelCalls,2);
  assert.equal(new Set(acks).size,2);
});

test("OneDrive's daily cap is visible in local health without advancing its provider cursor",async t => {
  const {cmdIngestProvider,localUnreadInputHealth}=await import("../brain.mjs");
  const {ocrSpendHoldError,OCR_SPEND_HOLD}=await import("../ingest/ocr-spend.mjs");
  const dir=mkdtempSync(join(tmpdir(),"onedrive-hold-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,"brain.manifest.json");
  const manifest={client:{slug:"fixture"},brain:{domain:"brain.invalid"},corpora:{microsoft:{enabled:true}}};
  writeFileSync(path,JSON.stringify(manifest));
  let held=true;
  const run=()=>cmdIngestProvider(manifest,path,{from:"microsoft"},{withSourceIngestLock:async(_input,fn)=>fn({assertOwned(){}}),
    resolveBaseUrl:async()=>"https://brain.invalid",resolveAdminKey:()=>"synthetic",
    runtime:{runProviderConnector:async()=>{
      if(held)throw ocrSpendHoldError();
      return {tally:{created:1,updated:0,unchanged:0},removed:0,outcome:{kind:"completed"},cursor_advanced:true};
    }}});
  await assert.rejects(run(),e=>e.llm_cap_exceeded);
  assert.deepEqual(localUnreadInputHealth(path),[OCR_SPEND_HOLD]);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(dir,".brain-ingest-microsoft.json"))),"sync_token"),false);
  held=false; await run(); assert.deepEqual(localUnreadInputHealth(path),[]);
});