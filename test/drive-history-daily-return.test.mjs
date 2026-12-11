import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './fixtures/drive-history.mjs';
import {syntheticIndex} from './fixtures/cloud-switch-index.mjs';
import {historyLoadMain} from '../operations/history-load-run.mjs';
import {createLocalDriveHistoryReader} from '../operations/drive-history-load-run.mjs';
import {cmdCloudRefresh} from '../operations/refresh-ownership.mjs';
import {withFirstPartySourceProvenance} from '../worker/src/lib/provenance-receipt.js';
import {sourceInventory} from '../worker/src/lib/store-d1.js';
import {planLoad} from '../brain.mjs';
import {planDailyRefresh} from '../operations/daily-refresh-plan.mjs';
import {runDailyRefreshCli} from '../operations/daily-refresh-run.mjs';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
async function switched(t,{returned=true}={}){
 const f=await fixture(t);syntheticIndex(f.env,f.clock);
 f.raw("INSERT INTO sources(name,kind,status,created_at,scope,sync_cursor) VALUES('drive','drive','ready','2026-12-01',?,'legacy-token')",JSON.stringify({root_folder_ids:['approved']}));
 f.raw("INSERT INTO drive_source_accounts VALUES('drive','account_fixture',1)");
 const seeded=await f.post('/api/admin/brain/ingest',withFirstPartySourceProvenance({source_type:'drive',source_id:'f1',title:'Synthetic retained file',
  content:'Synthetic service cost is USD 42 for December 2026.',metadata:{platform:'drive'}},{textSource:'native',textReliable:true}),{'X-Admin-Key':f.env.ADMIN_KEY});
 assert.equal(seeded.status,200);
 const manifest={brain:{domain:'history.invalid'},operations:{cloud_google_enabled:true},corpora:{google_drive:{enabled:true,root_folder_ids:['approved']}},safety:{private_path_prefixes:[]}};
 let tokens=0,extracts=0;
 const readToken=async()=>{tokens++;assert.ok(f.row().lease_id,'local grant opens only after D1 claim');return {access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000};};
 // Only extraction is synthetic. The production reader verifies account,
 // provider metadata, scope ancestry and saved positions through real routes.
 const extract=async(file,{budget})=>{extracts++;const r=await budget.request('https://www.googleapis.com/drive/v3/files/'+file.id+'?alt=media',{}, {metadata:false});
  return {envelope:{source_type:'drive',source_id:file.id,title:file.name,content:await r.text(),text_reliable:true,metadata:{platform:'drive'}}};};
 const options={readManifest:()=>manifest,clientFactory:()=>f.client,write(){},driveReaderFactory:()=>createLocalDriveHistoryReader({manifest,readToken,extract,now:f.clock})};
 const tick=async()=>{const pending=[];await f.worker.scheduled({},f.env,{waitUntil:p=>pending.push(p)});await Promise.all(pending);};
 const started=await historyLoadMain(['start','synthetic.json','--source','drive','--drive-account','account_fixture','--writers-quiescent','--reconcile-existing'],options);
 assert.equal(started.blocked,1,'real retained family reconciliation is owed');
 let progress;for(let i=0;i<12;i++){progress=await historyLoadMain(['run','synthetic.json','--source','drive'],options);if(progress.phase==='cloud')break;await tick();f.advance(2000);}
 assert.equal(progress.phase,'cloud');assert.ok(extracts>0);assert.equal(f.first('SELECT count(*) n FROM documents').n,1);
 f.files.set('f2',{...f.files.get('f1'),id:'f2'});let delivered=false;
 f.override(u=>u.pathname.endsWith('/changes')?Response.json({changes:delivered?[]:(delivered=true,[{fileId:'f2',file:f.files.get('f2')}]),newStartPageToken:'covered_3'}):null);
 for(let i=0;i<12&&f.first('SELECT count(*) n FROM documents').n<2;i++){await tick();f.advance(2000);}
 assert.equal(f.first('SELECT count(*) n FROM documents').n,2,'real cloud delta committed');
 const old=f.row().cursor,home=mkdtempSync(join(tmpdir(),'history-return-')),path=join(home,'brain.json');writeFileSync(path,JSON.stringify(manifest));
 if(returned){assert.equal(await cmdCloudRefresh(['return',path,'--source','drive'],{readManifest:()=>manifest,clientFactory:()=>f.client,write(){}}),0);assert.equal(f.row().cursor,old);assert.equal(f.row().mode,'laptop');}
 tokens=0;extracts=0;
 const claims=[],client={...f.client,claimLaptop:async(source,expected)=>{claims.push(expected.cursor);return f.client.claimLaptop(source,expected);}};
 const daily=async(extra={})=>{f.advance(1000);return runDailyRefreshCli(path,{home,platform:'linux',principal:'fixture',silent:true,
  buildPlan:(m,p)=>planDailyRefresh({m,manifestPath:p,platform:'linux',principal:'fixture',existingSchedulerOwners:[],planLoadFn:planLoad,
   planLoadOptions:{probes:{google_drive:()=>({connected:true})}}}),
  brainModule:{cmdLoad(){assert.fail('managed return cannot use unfenced legacy writer');}},refreshClient:client,
  driveRefresh:{transport:f.transport,readToken,extract,loadStore:()=>assert.fail('no host credential lookup')},
  readUpdateTransaction:()=>null,acquireLock:()=>({assertOwned(){},release(){}}),now:()=>new Date(f.clock()),lockNow:()=>0,writeReceipt(){},writeFailureLog(){},
  readFreshness:async()=>Object.fromEntries((await sourceInventory(f.env,{now:f.clock()})).rows.map(r=>[r.name,{kind:r.kind,last_successful_run_at:r.receipt.last_successful_run_at,latest_run:r.receipt.latest_run}])),...extra});};
 return {...f,old,path,daily,tick,claims,tokenReads:()=>tokens,extractions:()=>extracts};
}
test('owner return preserves the old checkpoint and the next daily uses it, admits a new file and replays without duplicates',async t=>{
 const f=await switched(t);const before=f.calls.length;await f.tick();assert.equal(f.calls.length,before,'cron stands down after return');
 f.files.set('f3',{...f.files.get('f1'),id:'f3'});let sent=false;
 f.override(u=>u.pathname.endsWith('/changes')?Response.json({changes:sent?[]:(sent=true,[{fileId:'f3',file:f.files.get('f3')}]),newStartPageToken:sent?'covered_4':'covered_3'}):null);
 const result=await f.daily();assert.ok(f.requests.includes('read'),'daily reached authoritative ownership');
 assert.equal(result.sources[0].status,'complete','returned history source needs a working daily bridge');
 assert.equal(f.claims[0],f.old,'first computer claim starts at the unchanged old cloud checkpoint');
 assert.ok(f.tokenReads()>0);assert.ok(f.extractions()>0);assert.equal(f.row().mode,'laptop');
 assert.equal(f.calls.slice(before).find(c=>c.path.endsWith('/changes')).page,JSON.parse(f.old).feed,'change feed resumes the old position');
 assert.equal(f.first('SELECT count(*) n FROM documents').n,3);assert.equal(f.first('SELECT count(DISTINCT doc_uid) n FROM documents').n,3);
 assert.equal(f.first("SELECT status FROM sources WHERE name='drive'").status,'ready');
 const again=await f.daily();assert.equal(again.sources[0].status,'complete');assert.equal(f.first('SELECT count(*) n FROM documents').n,3);
 const reads=f.calls.length;await f.tick();assert.equal(f.calls.length,reads);assert.equal(f.row().mode,'laptop');
});
test('wrong computer account reaches account verification but cannot move the returned checkpoint or read files',async t=>{
 const f=await switched(t);f.cloudAccount('other_account');const before=f.calls.length;
 const result=await f.daily();assert.ok(f.claims.length>0,'real laptop claim reached');
 assert.ok(f.calls.slice(before).some(c=>c.path.endsWith('/about')),'account check reached');
 assert.equal(f.calls.slice(before).some(c=>c.path.endsWith('/changes')||c.path.includes('/files')),false);
 assert.equal(f.row().cursor,f.old);assert.equal(f.first('SELECT count(*) n FROM documents').n,2);assert.notEqual(result.sources[0].status,'complete');
});
test('changed local folder scope reaches ownership but cannot read credentials or advance a returned source',async t=>{
 const f=await switched(t);const original=await (await import('node:fs/promises')).readFile(f.path,'utf8'),m=JSON.parse(original);m.corpora.google_drive.root_folder_ids=['different'];writeFileSync(f.path,JSON.stringify(m));
 const before=f.requests.length,reads=f.calls.length;const result=await f.daily();assert.ok(f.requests.length>before,'ownership decision reached');
 assert.equal(f.tokenReads(),0);assert.equal(f.calls.length,reads);assert.equal(f.row().cursor,f.old);assert.notEqual(result.sources[0].status,'complete');
 writeFileSync(f.path,original);const control=await f.daily();
 assert.equal(control.sources[0].status,'complete','restoring the exact scope reaches the real working bridge');assert.ok(f.tokenReads()>0);
});
test('daily never opens the computer grant while retained history is cloud owned',async t=>{
 const f=await switched(t,{returned:false});const reads=f.calls.length,requests=f.requests.length;const result=await f.daily();
 assert.ok(f.requests.length>requests,'cloud ownership read reached');assert.equal(result.sources[0].reason_code,'refresh_owner_held');
 assert.equal(f.tokenReads(),0);assert.equal(f.calls.length,reads);assert.equal(f.claims.length,0);
});

for(const loss of ['grant','settings'])test(`returned Drive history daily survives cloud ${loss} removal without replaying saved files`,async t=>{
 const f=await switched(t),before=f.calls.length;
 if(loss==='grant')f.raw('DELETE FROM google_cloud_connections');
 else for(const key of ['CLOUD_GOOGLE_ENABLED','GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','GOOGLE_OAUTH_REDIRECT_URI','GOOGLE_TOKEN_SEAL_KEY','GOOGLE_OAUTH_OBSERVABILITY_REVIEWED'])delete f.env[key];
 f.files.set('f3',{...f.files.get('f1'),id:'f3'});let sent=false;
 f.override(u=>u.pathname.endsWith('/changes')?Response.json({changes:sent?[]:(sent=true,[{fileId:'f3',file:f.files.get('f3')}]),newStartPageToken:'covered_4'}):null);
 const result=await f.daily();
 assert.ok(f.requests.includes('claim'),'daily reached the authoritative laptop claim route');
 assert.equal(result.sources[0].status,'complete');
 assert.ok(f.tokenReads()>0);assert.ok(f.calls.slice(before).some(c=>c.path.endsWith('/about')),'local account verification reached');
 assert.equal(f.claims[0],f.old,'saved cloud checkpoint used without a new baseline');
 assert.equal(f.first('SELECT count(*) n FROM documents').n,3);
 assert.equal(f.first('SELECT count(DISTINCT doc_uid) n FROM documents').n,3);
 assert.equal((await f.daily()).sources[0].status,'complete');assert.equal(f.first('SELECT count(*) n FROM documents').n,3);
 const calls=f.calls.length;await f.tick();assert.equal(f.calls.length,calls);
});

for(const change of ['account_generation','installation'])test(`returned Drive history retains its commit fence for ${change} without cloud consent`,async t=>{
 const f=await switched(t);f.raw('DELETE FROM google_cloud_connections');
 const batch=f.env.DB.batch.bind(f.env.DB);let reached=0;
 f.env.DB.batch=async statements=>{
  if(statements.some(s=>s.sql.includes('promoted_generation=?'))) {
   reached++;
   if(change==='account_generation')f.raw("UPDATE drive_source_accounts SET grant_generation=grant_generation+1 WHERE source='drive'");
   else f.raw("UPDATE install_state SET installed_at='2026-12-04' WHERE id=1");
  }
  return batch(statements);
 };
 const result=await f.daily();
 assert.equal(reached,1,'the returned-history commit authorization decision was reached');
 assert.ok(f.tokenReads()>0,'the local account was verified before proposing work');
 assert.notEqual(result.sources[0].status,'complete');assert.equal(f.row().cursor,f.old);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,2);
});

test('lost daily lease after the D1 claim retains the checkpoint and releases the remote lease',async t=>{
 const f=await switched(t);const reads=f.calls.length;let stopped=0;
 const result=await f.daily({acquireLock:()=>({assertOwned(){if(f.row().lease_id){stopped++;throw new Error('synthetic daily lease lost');}},release(){}})});
 assert.ok(f.claims.length>0,'D1 laptop claim actually reached');assert.ok(stopped>0,'daily lease loss reached');
 assert.equal(f.tokenReads(),0);assert.equal(f.calls.length,reads);assert.equal(f.row().cursor,f.old);assert.equal(f.row().lease_id,null);
 assert.notEqual(result.sources[0].status,'complete');
});
