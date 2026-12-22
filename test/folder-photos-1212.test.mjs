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
import { scanPdf } from "./fixtures/scan-pdf.mjs";
import { unreadInputDecision } from "../ingest/unread-inputs.mjs";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from("/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==", "base64");
const transcription = "Synthetic receipt for the Copper Finch fixture. Total paid was 83.45 dollars on December 12.";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

const heic=readFileSync(new URL("./fixtures/ocr-solid-square.heic",import.meta.url));
const tiff=readFileSync(new URL("./fixtures/ocr-two-pages.tiff",import.meta.url));
// Both files were generated from solid-colour squares with Pillow and libheif.
for (const [ext, bytes, mime, pages] of [["png",png,"image/png",1],["jpg",jpeg,"image/jpeg",1],
  ["heic",heic,"image/heic",1],["tiff",tiff,"image/tiff",2]]) {
  test(ext + " from local, Google and Microsoft keeps its own searchable identity and original reference", async t => {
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
      const stored = JSON.parse(f.first("SELECT meta FROM documents WHERE doc_uid=?", row.doc_uid).meta);
      assert.equal(stored.ocr.original_binary_sha256,digest(bytes));
      assert.equal(stored.ocr.original_byte_count,bytes.length);
      assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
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
  assert.equal((await extract(Buffer.alloc(40*1024*1024+1),"large.png",{ocr})).code, "photo_too_large");
});

const MiB = 1024 * 1024;
function cameraJpeg(size) {
  // Reuse the fixture's standard Huffman tables. Each 16x16 MCU is four
  // neutral Y blocks and two neutral chroma blocks, all DC deltas zero.
  const header = Buffer.from(jpeg.subarray(0, jpeg.indexOf(Buffer.from([255,218])) + 14));
  const frame = header.indexOf(Buffer.from([255,192]));
  header.writeUInt16BE(6000,frame+5);
  header.writeUInt16BE(8000,frame+7);
  const pixels = Buffer.alloc(500*375*4,Buffer.from([0x28,0xa2,0x8a,0]));
  const parts = [header.subarray(0,2)];
  for (let n=size-header.length-pixels.length-2; n>0;) {
    const comment = Buffer.alloc(Math.min(n,65535),42);
    comment.set([255,254]);
    comment.writeUInt16BE(comment.length-2,2);
    parts.push(comment);
    n-=comment.length;
  }
  return Buffer.concat([...parts,header.subarray(2),pixels,jpeg.subarray(-2)]);
}

function largeHeic() {
  const free = Buffer.alloc(20*MiB-heic.length);
  free.writeUInt32BE(free.length);
  free.write("free",4);
  return Buffer.concat([heic,free]);
}

for (const [name,mime,make] of [["camera.jpg","image/jpeg",()=>cameraJpeg(12*MiB)],["camera.heic","image/heic",largeHeic]]) {
  test(name+" over 8 MiB uses bounded OCR and a confirmed source reference on Drive and disk",async t=>{
    const bytes=make(), sha=digest(bytes);
    const folder=mkdtempSync(join(tmpdir(),"photo-ref-"));
    t.after(()=>rmSync(folder,{recursive:true,force:true}));
    writeFileSync(join(folder,name),bytes);
    const f=await createProductFixture();
    t.after(()=>f.close());
    f.raw("INSERT INTO source_original_id_key_state VALUES ('primary', lower(hex(randomblob(32))))");
    const post=(url,options)=>f.post(new URL(url).pathname,JSON.parse(options.body),Object.fromEntries(new Headers(options.headers)));
    let calls=0;
    f.env.AI.run=async (model,input)=>{
      if (model.includes("bge")) return {data:[[.1,.2,.3]]};
      calls++;
      const uri=input.messages.at(-1).content.at(-1).image_url.url;
      assert.match(uri,/^data:image\/jpeg;base64,\/9j\//);
      assert.ok(uri.length<4_000_000);
      if (mime==="image/jpeg") {
        const page=Buffer.from(uri.split(",")[1],"base64");
        const frame=page.indexOf(Buffer.from([255,192]));
        assert.deepEqual([page.readUInt16BE(frame+7),page.readUInt16BE(frame+5)],[3000,2250]);
      }
      return {response:transcription};
    };
    const auth={base:"https://brain.invalid",adminKey:f.env.ADMIN_KEY};
    const ocr=makeOcrCallback({...auth,httpImpl:post});
    const remote=await drive.toEnvelope(async()=>"fixture",{id:"camera",name,mimeType:mime,size:bytes.length},
      {ocr},{fetchImpl:async()=>new Response(bytes)});
    assert.ok(remote.envelope,remote.skip?.reason);
    const local=await prepare(walk(folder).files[0],{sourceName:"local",ocr});
    assert.ok(local.envelope,local.skip?.reason);
    const docs=[remote.envelope,local.envelope];
    assert.equal(calls,2);
    for (const [i,doc] of docs.entries()) {
      assert.equal(doc.source_id,i ? name : "camera");
      assert.equal(doc.content,transcription);
      assert.deepEqual(doc.photo_original,{media_type:mime,sha256:sha,reference:{source_id:doc.source_id,size_bytes:bytes.length}});
      assert.ok(JSON.stringify(doc).length<10000);
    }
    const send=async()=>JSON.parse((await requestIngestBatch({...auth,docs,fetchImpl:post,attempts:1})).raw);
    const result=await send();
    assert.equal(result.created,2);
    for (const row of result.results) {
      assert.equal(row.original_sha256,sha);
      const saved=f.first("SELECT source_id,meta FROM documents WHERE doc_uid=?",row.doc_uid);
      assert.equal(saved.source_id,row.source_id);
      const receipt=JSON.parse(saved.meta).ocr;
      assert.equal(receipt.original_binary_sha256,sha);
      assert.equal(receipt.original_byte_count,bytes.length);
      assert.equal(receipt.original_media_type,mime);
    }
    assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
    assert.equal((await send()).unchanged,2);
    for (const change of [
      doc=>{doc.photo_original.reference.source_id="other";},
      doc=>{doc.metadata.part_of=doc.source_id;doc.source_id="other";},
      doc=>{doc.photo_original.content_base64="AAAA";},
      doc=>{doc.photo_original.media_type="image/png";},
      doc=>{doc.metadata.ocr.original_binary_sha256="0".repeat(64);},
      doc=>{doc.metadata.ocr.original_byte_count=doc.photo_original.reference.size_bytes=0;},
      doc=>{doc.metadata.ocr.original_byte_count=doc.photo_original.reference.size_bytes=40*MiB+1;},
    ]) {
      const bad=structuredClone(remote.envelope);
      change(bad);
      assert.equal((await f.post("/api/admin/brain/ingest/batch",{docs:[bad]},{"X-Admin-Key":f.env.ADMIN_KEY})).status,400);
    }
    // A smaller replacement can have the same OCR text. Its receipt
    // must supersede the prior reference even when the text hash matches.
    const small=mime==="image/jpeg" ? jpeg : heic;
    const replacement=await drive.toEnvelope(async()=>"fixture",{id:"camera",name,mimeType:mime,size:small.length},
      {ocr:makeOcrCallback({...auth,httpImpl:async()=>Response.json({text:transcription})})},
      {fetchImpl:async()=>new Response(small)});
    const update=JSON.parse((await requestIngestBatch({...auth,docs:[replacement.envelope],fetchImpl:post,attempts:1})).raw);
    assert.equal(update.updated,1);
    const saved=JSON.parse(f.first("SELECT meta FROM documents WHERE doc_uid='drive:camera'").meta).ocr;
    assert.equal(saved.original_binary_sha256,digest(small));
    assert.equal(saved.original_byte_count,small.length);
    assert.equal(saved.original_media_type,mime);
    assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
  });
}

test("15 MiB scan reaches the existing PDF reader from Drive and disk",async t=>{
  const scan=scanPdf();
  const xref=scan.indexOf("xref");
  const tail=scan.subarray(xref).toString().replace("startxref\n"+xref,"startxref\n"+(15*MiB));
  const bytes=Buffer.concat([scan.subarray(0,xref),Buffer.alloc(15*MiB-xref,32),Buffer.from(tail)]);
  const folder=mkdtempSync(join(tmpdir(),"large-scan-"));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  writeFileSync(join(folder,"scan.pdf"),bytes);
  const ocr=Object.assign(async()=>({text:transcription+" The balance was paid in full."}),{model:"@cf/test/ocr",maxPages:40});
  const remote=await drive.toEnvelope(async()=>"fixture",{id:"scan",name:"scan.pdf",mimeType:"application/pdf",size:bytes.length},
    {ocr},{fetchImpl:async()=>new Response(bytes)});
  assert.ok(remote.envelope,remote.skip?.reason);
  const local=await prepare(walk(folder).files[0],{sourceName:"local",ocr});
  for (const doc of [remote.envelope,local.envelope]) {
    assert.equal(doc.metadata.extracted_as,"pdf");
    assert.equal(doc.text_source,"ocr");
    assert.ok(doc.content.includes(transcription));
    assert.equal(doc.photo_original,undefined);
  }
});

test("40 MiB is inclusive, 45 MiB stays too_large, and the actual Drive stream is bounded",async t=>{
  const folder=mkdtempSync(join(tmpdir(),"photo-limit-"));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const bytes=Buffer.alloc(45*MiB);
  writeFileSync(join(folder,"huge.png"),bytes);
  const file={id:"huge",name:"huge.png",mimeType:"image/png",size:bytes.length};
  const skip=walk(folder).skipped[0];
  assert.equal(unreadInputDecision({skip}).reason,"too_large");
  assert.match(skip.reason,/40MB/);
  assert.equal(drive.triage({...file,size:40*MiB}).download,true);
  assert.equal(drive.triage({...file,size:40*MiB+1}).skipCode,"download_limit");
  for (const size of [bytes.length,1]) {
    const result=await drive.toEnvelope(async()=>"fixture",{...file,size},{},
      {fetchImpl:async()=>{assert.equal(size,1);return new Response(bytes)}});
    assert.equal(result.skip.code,"download_limit");
    assert.equal(unreadInputDecision(result).reason,"too_large");
  }
});

test("exactly 8 MiB uses a reference and a larger mismatched image never reaches OCR",async()=>{
  const ocr=makeOcrCallback({httpImpl:async()=>Response.json({text:transcription})});
  const bytes=Buffer.alloc(8*MiB);
  bytes.set(jpeg);
  const doc=await extract(bytes,"inline.jpg",{ocr,ocrDocument:{source:"drive",sourceItemId:"fixture"}});
  assert.deepEqual(doc.photo_original,{media_type:"image/jpeg",sha256:digest(bytes),reference:{source_id:"fixture",size_bytes:bytes.length}});
  const mismatch=await extract(largeHeic(),"wrong.jpg",{ocr:{photo:makeOcrCallback({httpImpl:()=>assert.fail("model called")}).photo}});
  assert.equal(mismatch.code,"photo_unreadable");
});

test("a daily budget hold stays retryable and never becomes a permanent file skip", async () => {
  const ocr = makeOcrCallback({httpImpl:async () => Response.json({llm_cap_exceeded:true},{status:429})});
  await assert.rejects(extract(png,"receipt.png",{ocr,ocrDocument:{source:"fixture",sourceItemId:"1"}}),
    e => e.llm_cap_exceeded && e.retryable && /midnight UTC/.test(e.message));
});


test("a camera-sized JPEG keeps a verified reference and stale workers cannot settle it",async t => {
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
  assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
  await assert.rejects(send(async()=>Response.json({results:[{source_id:doc.source_id,source_type:doc.source_type,status:"created"}]})),/original photo/i);
  f.raw("UPDATE documents SET deleted_at='2026-12-12' WHERE doc_uid=?",receipt.doc_uid);
  assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals WHERE doc_uid=?",receipt.doc_uid).n,0);
});

test("an over-limit TIFF is set aside before any model call", async () => {
  const ocr=makeOcrCallback({maxPages:1,httpImpl:()=>assert.fail("model called")});
  assert.equal((await extract(tiff,"fixture.tif",{ocr})).code,"photo_page_limit");
});

test("OneDrive stores each accepted reference before a cap hold and commits delta only after the remaining photo",async t=>{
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
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE json_extract(meta,'$.ocr.original_binary_sha256') IS NOT NULL").n,1);
  assert.match(receipts.at(-1).detail,/midnight UTC/);
  assert.equal(receipts.at(-1).docs_added,1);
  limit=false;const result=await run();
  assert.equal(result.cursor_advanced,true);
  assert.equal(result.tally.created,1);assert.equal(result.tally.unchanged,1);
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE json_extract(meta,'$.ocr.original_binary_sha256') IS NOT NULL").n,2);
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

test("a local signature mismatch needs a readable copy but a failed decoder needs a retry", async t => {
  const folder = mkdtempSync(join(tmpdir(), "folder-photo-type-"));
  t.after(() => rmSync(folder, {recursive:true, force:true}));
  writeFileSync(join(folder, "wrong.tiff"), png);
  writeFileSync(join(folder, "real.png"), png);
  let calls = 0;
  const reader = makeOcrCallback({httpImpl:() => assert.fail("unexpected model call")});
  const ocr = { photo: async (bytes, type, identity) => {
    calls++;
    return type === "image/png" ? {code:"photo_unreadable", error:"decoder failed"} :
      reader.photo(bytes, type, identity);
  }};
  const decisions = {};
  for (const file of walk(folder).files) {
    const result = await prepare(file, {sourceName:"local", ocr});
    assert.equal(result.skip.code, "photo_unreadable");
    decisions[file.name] = unreadInputDecision(result).reason;
  }
  assert.equal(calls, 2);
  assert.equal(decisions["real.png"], "extraction_failed");
  assert.equal(decisions["wrong.tiff"], "unsupported");
});
