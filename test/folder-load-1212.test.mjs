import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { tmpdir } from "node:os";
import { cmdFolderLoad } from "../brain.mjs";
import * as google from "../connectors/google-drive.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { scanPdf } from "./fixtures/scan-pdf.mjs";

const folder = (id,name,parent) => ({id,name,parents:parent ? [parent] : [],mimeType:google.FOLDER_MIME,trashed:false});
const folders = [folder("account","My Drive"), folder("old","Previously selected","account"),
  folder("west","West","account"),folder("east","East","account"),folder("w","Scans","west"),
  folder("e","Scans","east"),folder("secret","Excluded","account"),folder("hidden","Scans","secret")];
const key = "google_drive";
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),"folder-load-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const manifestPath = join(dir,"brain.manifest.json");
  writeFileSync(manifestPath,JSON.stringify({client:{slug:"fixture"},brain:{domain:"brain.invalid",worker_name:basename(dir).toLowerCase()},
    safety:{private_path_prefixes:["_Private"]},corpora:{google_drive:{enabled:true,root_folder_ids:["old"],exclude_file_ids:["secret"]}}}));
  const m = () => JSON.parse(readFileSync(manifestPath));
  const visited = [];
  let installed = false;
  const options = {
    home:"/Users/fixture", getAccessToken:async () => "fixture",
    lifecycleLockOptions:{home:dir,machineLockRoot:join(dir,"machine-locks"),
      lockRootOptions:{environment:{...process.env,ProgramData:join(dir,"ProgramData"),LOCALAPPDATA:join(dir,"AppData","Local")}}},
    withLifecycle:async (_input,fn) => fn({assertOwned(){}}),
    withSourceIngestLock:async (_input,fn) => fn({assertOwned(){}}),
    drive:{...google,api:async (_get,path) => {
      assert.equal(path,"/about"); return {user:{emailAddress:"fixture@example.invalid"}};
    },getFileMetadata:async (_get,id) => folders.find(x => x.id === (id === "root" ? "account" : id)),
      listFiles:async function* (_get,{query}) {
        assert.match(query,/name = 'Scans'/); yield* folders.filter(x => x.name === "Scans");
      }},
    daily:async ([action]) => {
      visited.push(action);
      if (action === "on") installed = true;
      const sources = [{key,source_names:["drive"],owner:"daily-task",status:"ready"},
        {key:"chosen_folders",source_names:(m().corpora.chosen_folders?.roots || []).map(r=>r.source),owner:"daily-task",status:"ready"}];
      return {plan:{ready:true,sources},schedule:{installed,enabled:installed,verified:installed,
        plan_matches_registered_definition:installed,registered_node_usable:true,registered_runner_usable:true,needs_refresh:false}};
    },
  };
  return {dir,manifestPath,m,options,visited,run:(argv,overrides) => cmdFolderLoad(manifestPath,argv,{...options,...overrides})};
}

test("same name returns one choice list without writing or scheduling, and removes excluded ancestry",async t => {
  const h=setup(t), before=readFileSync(h.manifestPath);
  const result=await h.run(["--name","Scans"]);
  assert.equal(result.status,"choose");
  assert.deepEqual(result.matches,[{id:"e",path:"My Drive / East / Scans"},{id:"w",path:"My Drive / West / Scans"}]);
  assert.deepEqual(readFileSync(h.manifestPath),before);
  assert.deepEqual(h.visited,[]);
  await assert.rejects(h.run(["--drive-id","hidden"]),/No matching folder/);
});

test("identically named siblings have distinct openable choices without asking the owner for IDs",async t => {
  const h=setup(t);
  const siblings=["first","second"].map((id,index)=>({...folder(id,"Scans","west"),modifiedTime:"2026-12-"+(10+index)+"T00:00:00Z"}));
  const result=await h.run(["--name","Scans"],{drive:{...h.options.drive,
    listFiles:async function*(){yield* siblings;},
    getFileMetadata:async(token,id)=>siblings.find(row=>row.id===id) ?? h.options.drive.getFileMetadata(token,id)}});
  assert.equal(result.status,"choose");
  assert.deepEqual(result.matches.map(row=>row.path),Array(2).fill("My Drive / West / Scans"));
  assert.deepEqual(result.matches.map(row=>row.open_url),siblings.map(row=>"https://drive.google.com/drive/folders/"+row.id));
  assert.ok(result.matches.every(row=>row.modified_at));
  assert.deepEqual(h.visited,[]);
});

test("a separately managed cloud Drive keeps its bound scope and writer",async t => {
  const h=setup(t), initial=h.m();
  initial.operations={cloud_google_enabled:true}; writeFileSync(h.manifestPath,JSON.stringify(initial));
  const before=readFileSync(h.manifestPath);
  const held=await h.run(["--name","Scans"],{refreshClient:{read:async source=>{
    assert.equal(source,"drive"); return {code:"verified",mode:"cloud"};
  }}});
  assert.equal(held.status,"partial");
  assert.match(held.line,/Cloud refresh manages this Drive folder list/);
  assert.deepEqual(readFileSync(h.manifestPath),before); assert.deepEqual(h.visited,[]);
  const normal=await h.run(["--name","Scans"],{refreshClient:{read:async()=>({code:"unmanaged"})}});
  assert.equal(normal.status,"choose");
});

test("desktop path verifies account and exact ancestry, appends the root once and checks native schedule after install",async t => {
  const h=setup(t);
  const path="~/Library/CloudStorage/GoogleDrive-fixture@example.invalid/My Drive/West/Scans";
  const remote=async (m,_path,flags,opts) => {
    assert.equal(flags.from,"drive"); assert.equal(opts.folderLoadId,"w");
    assert.deepEqual(m.corpora.google_drive.root_folder_ids,["old","w"]);
    assert.deepEqual(m.corpora.google_drive.exclude_file_ids,["secret"]);
    opts.folderLoadCounts.accepted("f","ocr"); opts.folderLoadCounts.accepted("p","photo");
    opts.folderLoadCounts.skipped("i","unsupported_tiff","page.tiff");
    return {complete:true};
  };
  await assert.rejects(h.run(["--path",path.replace("fixture@","another@")],{remote}),/different or unverified/);
  const result=await h.run(["--path",path],{remote});
  assert.deepEqual(h.visited,["status","on","status"]);
  assert.equal(result.line,"Loaded 2, read by scan reader 2, photos 1, set aside 1 (1 TIFF). Daily refresh will check for new files.");
  await h.run(["--drive-id","w"],{remote});
  assert.deepEqual(h.visited,["status","on","status","status"]);
  assert.deepEqual(h.m().corpora.google_drive.root_folder_ids,["old","w"]);
});

test("an unverified daily definition and a spend cap never claim a completed load",async t => {
  const h=setup(t);
  const result=await h.run(["--drive-id","w"],{
    daily:async () => ({plan:{ready:true,sources:[{key,source_names:["drive"],status:"ready",owner:"daily-task"}]},schedule:{installed:true}}),
    remote:async () => { throw Object.assign(new Error("Waiting files will retry after midnight UTC."),{llm_cap_exceeded:true}); }});
  assert.equal(result.status,"partial"); assert.match(result.line,/midnight UTC/); assert.match(result.line,/Daily refresh for this folder is unverified/);
});

test("local command walks nested fixtures, stores scan and photo reference, reports types and reuses registration",async t => {
  const h=setup(t), f=await createProductFixture();
  t.after(()=>f.close());
  f.env.INGEST_VERSION = {id:"fixture-runtime"};
  f.raw("INSERT INTO source_original_id_key_state VALUES ('primary',lower(hex(randomblob(32))))");
  const path=join(h.dir,"Cabinet"), child=join(path,"Child");
  mkdirSync(child,{recursive:true});
  writeFileSync(join(child,"invoice.txt"),"Synthetic Copper Finch receipt. The fixture invoice records a purchase on December 12 for 83.45 dollars.");
  writeFileSync(join(child,"image.heic"),"synthetic");
  writeFileSync(join(child,"paper.tiff"),"synthetic");
  const pic=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64");
  writeFileSync(join(child,"receipt.png"),pic);
  writeFileSync(join(child,"scan.pdf"),scanPdf());
  f.env.AI.run=async model=>model.includes("bge") ? {data:[[.1,.2,.3]]} :
    {response:"Copper Finch fixture receipt. Total paid 83.45 dollars on December 12. This synthetic invoice records the date, the purchaser and the amount paid."};
  t.mock.method(globalThis,"fetch",async (input,options) => {
    const req=new Request(input,options); assert.equal(new URL(req.url).hostname,"brain.invalid");
    return f.worker.fetch(req,f.env,{waitUntil(){}});
  });
  const ingestOptions={resolveBaseUrl:async () => "https://brain.invalid",resolveAdminKey:()=>f.env.ADMIN_KEY,
    reportBacklog:async()=>{},postSourceReceipt:async()=>{}};
  const result=await h.run(["--path",path],{ingestOptions,withLifecycle:undefined,withSourceIngestLock:undefined});
  assert.equal(result.line,"Loaded 3, read by scan reader 2, photos 1, set aside 2 (1 unreadable HEIC, 1 unreadable TIFF). Daily refresh will check for new files.");
  assert.equal(result.status,"complete");
  const source=h.m().corpora.chosen_folders.roots[0].source;
  assert.equal(f.first("SELECT count(*) AS n FROM documents WHERE source=? AND deleted_at IS NULL",source).n,3);
  assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
  assert.equal(f.first("SELECT json_extract(meta,'$.ocr.original_byte_count') AS bytes FROM documents WHERE json_extract(meta,'$.extracted_as')='photo'").bytes,pic.length);
  const repeat=await h.run(["--path",path],{ingestOptions});
  assert.equal(h.m().corpora.chosen_folders.roots.length,1);
  assert.match(repeat.line,/^Loaded 0,/);
});


test("real daily planner installs and verifies the saved folder using an in-memory native scheduler",async t => {
  const h=setup(t);
  const {realpathSync} = await import("node:fs");
  const {randomBytes} = await import("node:crypto");
  writeFileSync(join(h.dir,".brain-admin-key"),randomBytes(32).toString("hex"),{mode:0o600});
  const platform = process.platform === "win32" ? "win32" : "darwin";
  let registration;
  const definitionOptions={platform,home:h.dir,nodePath:process.execPath,
    brainPath:realpathSync.native(new URL("../brain.mjs",import.meta.url)),
    runnerPath:realpathSync.native(new URL("../operations/daily-refresh-run.mjs",import.meta.url))};
  const dailyOptions={platform,principal:platform === "win32" ? "sid:S-1-0-0" : "uid:501",
    localTimezone:"UTC",existingSchedulerOwners:[],probes:{google_drive:async()=>({connected:true})},
    definitionOptions,schedulerOptions:definitionOptions, syncSourceExpectations:false,readSourceInventory:async()=>({sources:[]}),
    schedulerAdapter:{read:()=>registration,install:definition=>{registration={exists:true,owned:true,enabled:true,definition};},
      remove:()=>{registration=null;}}, log(){}};
  const result=await h.run(["--drive-id","w"],{daily:undefined,dailyOptions,remote:async()=>({complete:true})});
  assert.ok(registration?.definition);
  assert.equal(result.line,"Loaded 0, read by scan reader 0, photos 0, set aside 0. Daily refresh will check for new files.");
});

test("Drive selection walks children, preserves excluded IDs, resumes its spend hold and collects the next change",async t => {
  const h=setup(t), f=await createProductFixture();
  t.after(()=>f.close());
  f.env.INGEST_VERSION={id:"fixture-runtime"};
  f.raw("UPDATE document_family_index_state SET complete=1 WHERE id=1");
  f.raw("INSERT INTO source_original_id_key_state VALUES ('primary',lower(hex(randomblob(32))))");
  const pic=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64");
  const stamp="2026-12-12T08:00:00Z";
  const item=(id,name,parent,mimeType)=>({id,name,parents:[parent],mimeType,modifiedTime:stamp,trashed:false});
  const root=folder("selected","Cabinet","account"), child=folder("child","Receipts","selected");
  const excluded=folder("secret","Excluded","selected");
  const files=[...folders.filter(x=>x.id!=="secret"),root,child,excluded,
    item("photo","Scan.png","child","image/png"),item("misc","Image.heic","child","image/heic"),
    item("hidden","hidden.txt","secret","text/plain")].filter((x,i,rows)=>rows.findLastIndex(y=>y.id===x.id)===i);
  let nextChange=null, reads=0;
  const media=[];
  f.env.AI.run=async model=>model.includes("bge")?{data:[[.1,.2,.3]]}:
    (++reads,{response:"Copper Finch fixture receipt. A synthetic purchase of 83.45 dollars on December 12."});
  t.mock.method(globalThis,"fetch",async (input,opts)=>{
    const req = new Request(input,opts), url=new URL(req.url);
    if(url.hostname==="brain.invalid") return f.worker.fetch(req,f.env,{waitUntil(){}});
    assert.equal(url.hostname,"www.googleapis.com");
    const id=decodeURIComponent(url.pathname.split("/").at(-1));
    if(id==="startPageToken")return Response.json({startPageToken:"seed"});
    if(id==="changes") {
      const end=nextChange ? "after-"+nextChange.id : "caught";
      const changes=nextChange && url.searchParams.get("pageToken") !== end ? [{fileId:nextChange.id,file:nextChange}] : [];
      return Response.json({changes,newStartPageToken:end});
    }
    if(id==="files") {
      const query=url.searchParams.get("q");
      if(query.includes("name = 'Cabinet'"))return Response.json({files:[root]});
      const parent=query.match(/'([\w-]+)' in parents/)?.[1];
      assert.ok(parent,"expected a scoped child list");assert.notEqual(parent,"secret");
      return Response.json({files:files.filter(row=>row.parents.includes(parent))});
    }
    if(url.searchParams.get("alt")==="media"){
      media.push(id);
      if(id==="photo")return new Response(pic);
      if(id==="misc")return new Response("fixture damaged HEIC");
      assert.equal(id,"later-file");
      return new Response(pic);
    }
    const row=files.find(x=>x.id===(id==="root"?"account":id));
    assert.ok(row,"fixture metadata for "+id);return Response.json(row);
  });
  const {postSourceReceipt,readSourceFreshness}=await import("../brain.mjs");
  const notes=[], trace=[];
  const ingestOptions={resolveBaseUrl:async()=>"https://brain.invalid",resolveAdminKey:()=>f.env.ADMIN_KEY,
    sourceIngestLockOptions:{home:h.dir},
    postSourceReceipt:async(base,key,body)=>{notes.push(body);await postSourceReceipt(base,key,body);},
    verifyDriveIncrementalWorker:async()=>{},write:line=>trace.push(line)};
  const options={drive:google,ingestOptions};
  const firstDay=Date.parse('2026-12-10T23:59:00Z');
  t.mock.timers.enable({apis:['Date'],now:firstDay});
  f.env.DAILY_LLM_CAP_USD="1";
  f.raw("CREATE TABLE IF NOT EXISTS llm_call_log(id INTEGER PRIMARY KEY,ts TEXT,day TEXT,label TEXT,model TEXT,status TEXT,est_cost_usd_micros INTEGER)");
  f.raw("INSERT INTO llm_call_log(ts,day,status,est_cost_usd_micros) VALUES ('2026-12-10T20:00:00Z','2026-12-10','ok',1000000)");
  const held=await h.run(["--name","Cabinet"],options);
  assert.match(held.line,/spending cap.*midnight UTC/i,trace.join("\n"));
  assert.equal(held.status,"partial");assert.equal(reads,0);
  assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
  assert.match(notes.at(-1).detail,/midnight UTC/);
  t.mock.timers.setTime(firstDay+120_000);
  const done=await h.run(["--name","Cabinet"],options);
  assert.equal(done.line,"Loaded 1, read by scan reader 1, photos 1, set aside 1 (1 unreadable HEIC). Daily refresh will check for new files.");
  assert.equal(done.status,"complete");assert.equal(reads,1);
  assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
  assert.equal(f.first("SELECT json_extract(meta,'$.ocr.original_byte_count') AS bytes FROM documents WHERE doc_uid='drive:photo'").bytes,pic.length);
  nextChange=item("later-file","late.png","child","image/png"); files.push(nextChange);
  const {buildConfiguredDailyPlan,cmdLoad,cmdIngestRemote}=await import("../brain.mjs");
  const {runDailyRefresh}=await import("../operations/daily-refresh-run.mjs");
  const {acquireBrainLifecycleLock}=await import("../operations/brain-lifecycle-lock.mjs");
  const platform=process.platform === "win32" ? "win32" : "darwin";
  const probes={google_drive:async()=>({connected:true})};
  const plan=await buildConfiguredDailyPlan(h.m(),h.manifestPath,{platform,principal:platform === "win32" ? "sid:S-1-0-0" : "uid:501",
    localTimezone:"UTC",existingSchedulerOwners:[],probes});
  assert.equal(plan.ready,true);
  t.mock.timers.setTime(firstDay+240_000);
  const daily=await runDailyRefresh({plan,platform,home:h.dir,scheduledInvocation:true,
    acquireLock:input=>acquireBrainLifecycleLock({...input,...h.options.lifecycleLockOptions}),
    runSource:(source,lease)=>cmdLoad(h.manifestPath,{...ingestOptions,probes,drive:google,getAccessToken:h.options.getAccessToken,
      flags:{only:source.run_key},lifecycleLockHeld:true,assertOwned:lease.assertOwned,allowPartialRefresh:true,log(){}}),
    readFreshness:async()=>{
      const result=await readSourceFreshness(h.manifestPath,{resolveAdminKey:()=>f.env.ADMIN_KEY});
      return Object.fromEntries(result.sources.map(row=>[row.name,{kind:row.kind,...row.receipt,state:row.freshness?.state,coverage:row.freshness?.coverage}]));
    }});
  assert.ok(daily.sources.some(row=>row.source === "drive" && row.freshness_advanced),JSON.stringify(daily.sources));
  assert.equal(f.first("SELECT count(*) AS n FROM folder_photo_originals").n,0);
  assert.equal(f.first("SELECT json_extract(meta,'$.ocr.original_byte_count') AS bytes FROM documents WHERE doc_uid='drive:later-file'").bytes,pic.length);
  // A selected root can subsequently move inside an excluded parent. A new
  // child event must re-check the full ancestry before reading its bytes.
  excluded.parents=["account"];
  root.parents=[excluded.id];
  nextChange=item("closed-file","private.txt","child","text/plain"); files.push(nextChange);
  const moved=await cmdIngestRemote(h.m(),h.manifestPath,{from:"drive"},{...ingestOptions,drive:google,getAccessToken:h.options.getAccessToken});
  assert.equal(moved.created,0);
  assert.equal(media.includes("closed-file"),false);
  assert.equal(media.includes("hidden"),false);
});

test("installed entry point emits exactly one receipt line for the selected local folder", async t => {
  const {spawnSync} = await import("node:child_process");
  const {fileURLToPath} = await import("node:url");
  const {cliTestEnvironment} = await import("./helpers/cli-test-environment.mjs");
  const h=setup(t), path=join(h.dir,"Letters");
  mkdirSync(path);
  writeFileSync(join(path,"statement.txt"),"Synthetic Copper Finch account statement. On December 12 the recorded balance was 83.45 dollars.");
  writeFileSync(h.manifestPath,JSON.stringify({client:{slug:"fixture"},brain:h.m().brain,corpora:{},
    operations:{daily_refresh:{sources:{chosen_folders:{state:"held",reason:"fixture scheduler offline"}}}}}));
  const result=spawnSync(process.execPath,["--no-warnings","--import",new URL("./fixtures/folder-load-cli-preload.mjs",import.meta.url).href,
    fileURLToPath(new URL("../brain.mjs",import.meta.url)),"folder","load",h.manifestPath,"--path",path],{
    env:cliTestEnvironment(h.dir),encoding:"utf8",timeout:45000});
  assert.equal(result.error,undefined);
  assert.equal(result.stderr.trim(),"");
  assert.equal(result.stdout.trim(),"Loaded 1, read by scan reader 0, photos 0, set aside 0. Daily refresh for this folder is unverified.");
  assert.equal(result.status,1);
});
test("local load counts earlier set-asides and confirms its first photo before the daily cap holds the next",async t => {
  const h=setup(t), f=await createProductFixture();
  t.after(()=>f.close());
  f.env.INGEST_VERSION={id:"fixture-runtime"};
  f.raw("INSERT INTO source_original_id_key_state VALUES ('primary',lower(hex(randomblob(32))))");
  f.env.DAILY_LLM_CAP_USD="0.000001";
  f.env.AI.run=async model=>model.includes("bge") ? {data:[[.1,.2,.3]]} :
    {response:"Synthetic Copper Finch receipt records 83.45 dollars paid on December 12.",usage:{prompt_tokens:12,completion_tokens:16}};
  const path=join(h.dir,"Receipts");
  mkdirSync(path);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64");
  writeFileSync(join(path,"0.heic"),"synthetic damaged image");
  writeFileSync(join(path,"1.png"),png);
  writeFileSync(join(path,"2.png"),png);
  const now=Date.parse("2026-12-10T23:59:00Z");
  t.mock.timers.enable({apis:["Date"],now});
  t.mock.method(globalThis,"fetch",async (input,options)=>{
    const request=new Request(input,options),url=new URL(request.url);
    assert.equal(url.hostname,"brain.invalid");
    const res=await f.worker.fetch(request,f.env,{waitUntil(){}});
    return res;
  });
  const ingestOptions={resolveBaseUrl:async()=>"https://brain.invalid",resolveAdminKey:()=>f.env.ADMIN_KEY,
    postSourceReceipt:async()=>{},reportBacklog:async()=>{}};
  const held=await h.run(["--path",path],{ingestOptions});
  assert.equal(held.status,"partial",held.line);
  assert.match(held.line,/^Loaded 1, read by scan reader 1, photos 1, set aside 1 \(1 unreadable HEIC\).*midnight UTC/);
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE json_extract(meta,'$.ocr.original_binary_sha256') IS NOT NULL").n,1);
  t.mock.timers.setTime(now+120_000);
  const resumed=await h.run(["--path",path],{ingestOptions});
  assert.equal(resumed.status,"complete");
  assert.match(resumed.line,/^Loaded 1, read by scan reader 1, photos 1,/);
  assert.equal(f.first("SELECT count(*) n FROM documents WHERE json_extract(meta,'$.ocr.original_binary_sha256') IS NOT NULL").n,2);
});