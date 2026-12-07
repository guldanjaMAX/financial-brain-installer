import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,start,slice,scope,catchup,indexed,promote} from './fixtures/drive-history.mjs';
test('managed Drive captures an anchor before a durable walk, accepts canonical parts and catches up',async t=>{
 const f=await fixture(t);let result,error;try{result=await start(f);}catch(e){error=e;}
 assert.equal(f.requests.filter(x=>x==='history-start').length,1,'real owner enrollment decision reached');
 assert.ifError(error);assert.equal(result.source,'drive');
 assert.equal(f.first("SELECT scope FROM sources WHERE name='drive'").scope,JSON.stringify(f.scope));
 const r=await slice(f);assert.equal(r.loaded,1,JSON.stringify({r,cursor:f.row().cursor,calls:f.calls,requests:f.requests}));assert.equal(r.inventoryComplete,true);assert.equal(r.catchupComplete,true);
 assert.ok(f.calls.findIndex(x=>x.path.endsWith('/startPageToken'))<f.calls.findIndex(x=>x.path==='/drive/v3/files'));
 assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='drive'").n,1);
 assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,1);assert.equal(f.row().mode,'laptop');
});
test('three days off retains the exact pending suffix and canonical replay creates no embedding debt',async t=>{
 const f=await fixture(t);await start(f);await slice(f,{maxUnits:2});const pending=f.row().cursor;
 assert.deepEqual(JSON.parse(pending).pending.ids,['f1']);f.advance(3*86400000);await slice(f);
 assert.equal(f.calls.filter(x=>x.path==='/drive/v3/files').length,1);assert.equal((await f.client.historyProgress('drive')).loaded,1);
 await catchup(f);f.delta([{fileId:'f1',file:f.files.get('f1')}],'covered_3');await slice(f);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,1);assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,1);
});
test('a rejected folder page token relists that folder while retaining accepted records',async t=>{
 const f=await fixture(t);let rejects=0,lists=0;
 f.override(u=>{if(u.pathname==='/drive/v3/files'){lists++;if(u.searchParams.get('pageToken')==='stale'&&rejects++===0)return new Response(null,{status:400});
 return Response.json({files:[f.files.get('f1')],...(lists===1?{nextPageToken:'stale'}:{})});}});
 await start(f);await slice(f,{maxUnits:3});assert.equal((await f.client.historyProgress('drive')).loaded,1);
 await slice(f);await slice(f);const r=await f.client.historyProgress('drive');assert.equal(rejects,1);assert.equal(r.catchupComplete,true);assert.equal(r.loaded,1);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,1);assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,1);
});
test('five rate limits persist Retry-After across invocations and recover without starting over',async t=>{
 const f=await fixture(t);await start(f);f.failure(429);
 for(let i=0;i<5;i++){await slice(f);const n=f.calls.length;await slice(f);assert.equal(f.calls.length,n);assert.ok(f.row().next_attempt_at>=f.clock()+600000);f.advance(600001);}
 assert.equal(f.calls.length,5);f.failure(null);assert.equal((await slice(f)).loaded,1);
});
test('wrong local account is checked after claim and before anchor, and blocks progress',async t=>{
 const f=await fixture(t);await start(f);f.cloudAccount('other_account');await slice(f);
 assert.equal(f.calls.length,1);assert.ok(f.requests.includes('claim'));assert.equal(JSON.parse(f.row().cursor).phase,'anchor');
});
for(const mode of ['path','name','private','id'])test(`reviewed ${mode} exclusions are enforced before extraction`,async t=>{
 const reviewed={...scope,...(mode==='path'?{exclude_paths:['Reviewed/Evidence.txt']}:mode==='name'?{exclude_name_parts:['Evidence']}:mode==='private'?{private_path_prefixes:['evidence']}:{exclude_file_ids:['f1']})};
 const f=await fixture(t,reviewed);await start(f);const r=await slice(f);assert.equal(r.loaded,0);assert.equal(r.excluded,1);
 assert.ok(f.calls.some(x=>x.path==='/drive/v3/files'));if(mode==='id')assert.equal(f.calls.filter(x=>x.path==='/drive/v3/files/f1').length,0);assert.equal(f.first('SELECT count(*) n FROM documents').n,0);assert.equal(r.catchupComplete,true);
});
for(const alias of [false,true])test(`My Drive ${alias?'root alias is recursive':'root-file opt-in is shallow'}`,async t=>{
 const f=await fixture(t,{...scope,root_folder_ids:alias?['root']:[],include_my_drive_root_files:!alias});
 f.files.set('root_real',{id:'root_real',name:'My Drive',mimeType:'application/vnd.google-apps.folder',parents:[],trashed:false,version:'1'});
 f.files.get('f1').parents=['root_real'];f.files.set('child',{id:'child',name:'Child',mimeType:'application/vnd.google-apps.folder',parents:['root_real'],trashed:false,version:'1'});
 f.files.set('f2',{...f.files.get('f1'),id:'f2',parents:['child']});
 f.override(u=>u.pathname==='/drive/v3/files/root'?Response.json(f.files.get('root_real')):null);
 await start(f);await slice(f);const r=await slice(f);assert.equal(r.loaded,alias?2:1);assert.equal(r.catchupComplete,true);
 assert.equal(f.calls.filter(x=>x.path==='/drive/v3/files').length,alias?2:1);
});
test('folder move rewalks all reviewed roots and refreshes descendant paths without duplicate records',async t=>{
 const f=await fixture(t);f.files.set('sub',{id:'sub',name:'Before',mimeType:'application/vnd.google-apps.folder',parents:['approved'],trashed:false,version:'1'});f.files.get('f1').parents=['sub'];
 await start(f);await slice(f);await slice(f);assert.equal((await f.client.historyProgress('drive')).loaded,1);
 f.files.get('sub').name='After';f.files.get('sub').version='2';f.delta([{fileId:'sub',file:f.files.get('sub')}],'covered_3');
 let delivered=false;f.override(u=>{if(u.pathname.endsWith('/changes')){const changes=delivered?[]:[{fileId:'sub',file:f.files.get('sub')}];delivered=true;return Response.json({changes,newStartPageToken:delivered?'covered_3':'covered_2'});}});
 await catchup(f);await slice(f);await slice(f);await slice(f);
 const r=await f.client.historyProgress('drive');assert.equal(r.blocked,0);assert.equal(r.unreconciled,0);assert.equal(r.catchupComplete,true);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,1);assert.match(f.first("SELECT meta FROM documents WHERE source='drive'").meta,/After/);
 assert.ok(JSON.parse(f.row().cursor).epoch>1);
});
test('a removed folder retains its unseen descendants as explicit reconciliation obligations',async t=>{
 const f=await fixture(t);f.files.set('sub',{id:'sub',name:'Before',mimeType:'application/vnd.google-apps.folder',parents:['approved'],trashed:false,version:'1'});f.files.get('f1').parents=['sub'];
 await start(f);await slice(f);await slice(f);f.files.delete('sub');f.files.delete('f1');
 let sent=false;f.override(u=>{if(u.pathname.endsWith('/changes')){const changes=sent?[]:[{fileId:'sub',removed:true}];sent=true;return Response.json({changes,newStartPageToken:'covered_3'});}});
 await catchup(f);await slice(f);await slice(f);const r=await f.client.historyProgress('drive');assert.equal(r.blocked,1);assert.equal(r.phase,'coverage_pending');
 indexed(f);await assert.rejects(()=>promote(f));assert.ok(f.requests.includes('history-promote'));assert.equal(f.first('SELECT count(*) n FROM documents').n,1);
});
test('promotion checks the cloud account, exact saved parts, scope and lease; lost response resolves idempotently',async t=>{
 const f=await fixture(t);await start(f);await slice(f);indexed(f);
 const old=await f.client.read('drive'),held=await f.client.claimLaptop('drive',old);await assert.rejects(()=>promote(f));await f.client.finishLaptop('drive',held,{failed:false});
 f.cloudAccount('other_account');await assert.rejects(()=>promote(f));assert.ok(f.calls.filter(x=>x.path.endsWith('/about')).length>=2);
 f.cloudAccount('account_fixture');const expected=await f.client.read('drive'),r=await f.client.promoteHistory('drive',{expected});assert.equal(r.mode,'cloud');
 assert.deepEqual(await f.client.promoteHistory('drive',{expected}),r);
 assert.throws(()=>f.raw("UPDATE documents SET title='stale' WHERE source='drive'"),/REFRESH_LEASE_REQUIRED/);
 await assert.rejects(()=>f.client.coverLaptop('drive',held,{from:held.cursor,type:'catchup'}));assert.ok(f.requests.filter(x=>x==='unit').length>=5);
});
test('cloud runner continues a promoted Drive source with the PC absent and the same reviewed scope',async t=>{
 const f=await fixture(t);await start(f);await slice(f);indexed(f);await promote(f);
 f.files.set('f2',{...f.files.get('f1'),id:'f2'});f.delta([{fileId:'f2',file:f.files.get('f2')}],'covered_3');
 const {runCloudRefresh}=await import('../worker/src/lib/refresh-runner.js');const r=await runCloudRefresh(f.env);
 assert.equal(r.failed,0);assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='drive'").n,2);
 assert.equal(JSON.parse(f.row().cursor).feed,'covered_3');assert.equal(f.row().mode,'cloud');
});
test('partial extraction and unsupported content remain obligations while later healthy files continue',async t=>{
 const f=await fixture(t);f.files.set('f2',{...f.files.get('f1'),id:'f2'});await start(f);
 const {createLocalDriveHistoryReader}=await import('../operations/drive-history-load-run.mjs');
 const read=createLocalDriveHistoryReader({manifest:{},readToken:async()=>({access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000}),now:f.clock,
 extract:async file=>({envelope:{source_type:'drive',source_id:file.id,title:file.name,content:'Synthetic service cost is USD 42 for December 2026.',text_reliable:true,...(file.id==='f1'?{partial_flags:{unread_pages:true}}:{}),metadata:{}}})});
 const r=await slice(f,{read});assert.equal(r.loaded,1);assert.equal(r.blocked,1);indexed(f);await assert.rejects(()=>promote(f));assert.ok(f.requests.includes('history-promote'));
});
test('normal inventory reports durable omissions and never certifies an incomplete baseline',async t=>{
 const f=await fixture(t);f.files.set('f2',{...f.files.get('f1'),id:'f2'});await start(f);await slice(f,{maxUnits:2});
 const {sourceInventory}=await import('../worker/src/lib/store-d1.js');
 let inventory=await sourceInventory(f.env,{now:f.clock()}),row=inventory.rows.find(x=>x.source_id==='drive');
 assert.equal(row.receipt.complete_history_through,null);assert.equal(row.receipt.latest_run.walk_complete,false);
 f.files.delete('f1');await slice(f);inventory=await sourceInventory(f.env,{now:f.clock()});row=inventory.rows.find(x=>x.source_id==='drive');
 assert.equal(row.receipt.latest_run.docs_failed,1);assert.equal(row.freshness.state,'indexing');assert.equal(row.receipt.content_pending_count,1);assert.match(row.freshness.reason,/Catching up/);assert.equal(row.receipt.complete_history_through,null);
});
test('nonadjacent overlapping roots preserve the highest reviewed path for exclusions',async t=>{
 const f=await fixture(t,{...scope,root_folder_ids:['approved','sub'],exclude_paths:['Reviewed/Middle/Leaf/Evidence.txt']});
 f.files.set('middle',{id:'middle',name:'Middle',mimeType:'application/vnd.google-apps.folder',parents:['approved'],trashed:false,version:'1'});
 f.files.set('sub',{id:'sub',name:'Leaf',mimeType:'application/vnd.google-apps.folder',parents:['middle'],trashed:false,version:'1'});f.files.get('f1').parents=['sub'];
 await start(f);for(let i=0;i<4;i++)await slice(f);const r=await f.client.historyProgress('drive');assert.equal(r.loaded,0);assert.equal(r.excluded,1);assert.equal(r.catchupComplete,true);
});
test('wrong cloud account after promotion cannot read file content or advance the covered feed',async t=>{
 const f=await fixture(t);await start(f);await slice(f);indexed(f);await promote(f);f.cloudAccount('other_account');
 f.files.set('f2',{...f.files.get('f1'),id:'f2'});f.delta([{fileId:'f2',file:f.files.get('f2')}],'covered_3');const feed=JSON.parse(f.row().cursor).feed;
 const {runCloudRefresh}=await import('../worker/src/lib/refresh-runner.js');const r=await runCloudRefresh(f.env);
 assert.equal(r.failed,1);assert.ok(f.calls.filter(x=>x.path.endsWith('/about')).length>=3);assert.equal(f.first("SELECT count(*) n FROM documents WHERE source='drive'").n,1);assert.equal(JSON.parse(f.row().cursor).feed,feed);
});
test('internal history entry starts Drive from the exact manifest scope and runs its managed slice',async t=>{
 const f=await fixture(t);const {historyLoadMain}=await import('../operations/history-load-run.mjs');
 const manifest={corpora:{google_drive:{enabled:true,...scope}},safety:{private_path_prefixes:[]}};
 const options={readManifest:()=>manifest,clientFactory:async()=>f.client,write:()=>{}};
 const r=await historyLoadMain(['start','fixture.json','--source','drive','--drive-account','account_fixture','--writers-quiescent'],options);
 assert.equal(r.source,'drive');assert.equal(f.row().mode,'laptop');
 const {createLocalDriveHistoryReader}=await import('../operations/drive-history-load-run.mjs');
 let readers=0;
 await historyLoadMain(['run','fixture.json'],{...options,driveReaderFactory:()=>{readers++;return createLocalDriveHistoryReader({manifest,now:f.clock,readToken:async()=>({access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000}),extract:async file=>({envelope:{source_type:'drive',source_id:file.id,content:'Synthetic service cost is USD 42 for December 2026.',text_reliable:true,metadata:{}}})});}});
 assert.equal(readers,1);assert.equal((await f.client.historyProgress('drive')).loaded,1);
});
test('an individual permission gap is a durable obligation while later healthy files continue',async t=>{
 const f=await fixture(t);f.files.set('f2',{...f.files.get('f1'),id:'f2'});await start(f);
 f.override(u=>u.pathname==='/drive/v3/files/f1'?Response.json({error:{errors:[{reason:'insufficientFilePermissions'}]}},{status:403}):null);
 const r=await slice(f);assert.equal(r.blocked,1);assert.equal(r.loaded,1);assert.ok(f.calls.some(x=>x.path==='/drive/v3/files/f2'));assert.equal(r.catchupComplete,true);
});
test('a cloud quota response saves Retry-After in D1 and a new invocation cannot hot-loop it',async t=>{
 const f=await fixture(t);await start(f);await slice(f);indexed(f);await promote(f);f.failure(429);
 const {runCloudRefresh}=await import('../worker/src/lib/refresh-runner.js');await runCloudRefresh(f.env);const n=f.calls.length;
 assert.ok(f.row().next_attempt_at>=f.clock()+600000);await runCloudRefresh(f.env);assert.equal(f.calls.length,n);assert.ok(n>0);
});
test('scope drift during local extraction rolls back the entire proposed file transaction',async t=>{
 const f=await fixture(t);await start(f);await slice(f,{maxUnits:2});const before=f.row().cursor;
 const {createLocalDriveHistoryReader}=await import('../operations/drive-history-load-run.mjs');let decisions=0;
 const read=createLocalDriveHistoryReader({manifest:{},readToken:async()=>({access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000}),now:f.clock,
 extract:async file=>{decisions++;f.raw("UPDATE google_cloud_connections SET state_hash=?",'b'.repeat(43));return {envelope:{source_type:'drive',source_id:file.id,content:'Synthetic service cost is USD 42 for December 2026.',metadata:{}}};}});
 await slice(f,{read});assert.equal(decisions,1);assert.equal(f.row().cursor,before);assert.equal(f.first('SELECT count(*) n FROM documents').n,0);assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,0);assert.ok(f.requests.filter(x=>x==='unit').length>=3);
});
test('current part damage blocks promotion even when progress counts and indexing are green',async t=>{
 const f=await fixture(t);await start(f);await slice(f);indexed(f);
 assert.throws(()=>f.raw("DELETE FROM chunks WHERE source='drive'"),/REFRESH_LEASE_REQUIRED/);f.sqlite.exec('DROP TRIGGER refresh_fence_chunks_delete');f.raw("DELETE FROM chunks WHERE source='drive'");
 await assert.rejects(()=>promote(f));assert.ok(f.requests.includes('history-promote'));assert.equal(f.row().mode,'laptop');
});
test('new changes immediately before promotion reopen PC catchup rather than inventing a fresh checkpoint',async t=>{
 const f=await fixture(t);await start(f);await slice(f);indexed(f);f.files.set('f2',{...f.files.get('f1'),id:'f2'});f.delta([{fileId:'f2',file:f.files.get('f2')}],'covered_3');
 const r=await promote(f);assert.equal(r.phase,'catchup');assert.equal(f.row().mode,'laptop');assert.equal(JSON.parse(f.row().cursor).feed,'covered_2');
 await slice(f);assert.equal(f.first('SELECT count(*) n FROM documents').n,2);
});
test('an unavailable reviewed folder cannot starve another reviewed root or certify completeness',async t=>{
 const f=await fixture(t,{...scope,root_folder_ids:['missing','approved']});await start(f);await slice(f);await slice(f);
 const r=await f.client.historyProgress('drive');assert.equal(r.loaded,1);assert.equal(r.blocked,1);assert.equal(r.phase,'coverage_pending');
 assert.ok(f.calls.some(x=>x.path==='/drive/v3/files/missing'));assert.ok(f.calls.some(x=>x.path==='/drive/v3/files/f1'));
});
test('promotion re-resolves My Drive root-file scope instead of trusting a laptop-supplied root identity',async t=>{
 const f=await fixture(t,{...scope,root_folder_ids:[],include_my_drive_root_files:true});
 const folder=id=>({id,name:'My Drive',mimeType:'application/vnd.google-apps.folder',parents:[],trashed:false,version:'1'});
 f.files.set('wrong_root',folder('wrong_root'));f.override(u=>u.pathname==='/drive/v3/files/root'?Response.json(folder('real_root')):null);
 await start(f);const owned=await f.client.claimLaptop('drive',await f.client.read('drive'));
 await f.client.coverLaptop('drive',owned,{from:owned.cursor,type:'anchor',result:{token:'anchor_1',rootId:'wrong_root'}});await f.client.finishLaptop('drive',owned,{failed:false});
 await slice(f);indexed(f);await assert.rejects(()=>promote(f));assert.ok(f.calls.some(x=>x.path==='/drive/v3/files/root'));assert.equal(f.row().mode,'laptop');
});
test('reviewed adoption normalizes equivalent legacy scope defaults and reconciles canonical identities',async t=>{
 const f=await fixture(t);f.raw("INSERT INTO sources(name,kind,status,created_at,scope,sync_cursor) VALUES('drive','drive','ready','2026-12-01',?,'legacy-token')",JSON.stringify({root_folder_ids:['approved']}));
 f.raw("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta) VALUES('drive:f1','drive','f1','Synthetic prior record',?,'prior','{}')",f.clock());
 await assert.rejects(()=>start(f));assert.ok(f.requests.includes('history-start'));
 const result=await f.client.startHistory('drive',{accountId:'account_fixture',scope:f.scope,writersQuiescent:true,reconcileExisting:true});assert.equal(result.blocked,1);
 assert.equal(JSON.parse(f.row().cursor).phase,'anchor','the legacy token is not string-copied');await slice(f);
 assert.equal((await f.client.historyProgress('drive')).blocked,0);assert.equal(f.first('SELECT count(*) n FROM documents').n,1);assert.equal(f.first('SELECT count(*) n FROM chunks').n,1);
});
test('a selected shared folder proves scope without permission to its unreviewed parent',async t=>{
 const f=await fixture(t);f.files.get('approved').parents=['unavailable_parent'];await start(f);const r=await slice(f);
 assert.equal(r.loaded,1);assert.equal(r.blocked,0);assert.equal(f.calls.filter(x=>x.path==='/drive/v3/files/unavailable_parent').length,0);
});
test('provider metadata missing its revision cannot certify a raced content read',async t=>{
 const f=await fixture(t);delete f.files.get('f1').version;await start(f);await slice(f);
 assert.ok(f.calls.some(x=>x.path==='/drive/v3/files'));assert.equal(f.first('SELECT count(*) n FROM documents').n,0);assert.equal((await f.client.historyProgress('drive')).catchupComplete,false);
});
test('every Drive history acceptance suite participates in the real ordered launcher',async()=>{
 const {TEST_COMMANDS,POST_LAUNCHER_TEST_COMMANDS}=await import('../scripts/run-test-chain.mjs');
 const files=['test/drive-history-load.test.mjs','test/drive-history-crash.test.mjs','test/drive-history-raw.test.mjs'];
 for(const file of files) {assert.ok(POST_LAUNCHER_TEST_COMMANDS.some(c=>c.split(' ').includes(file)),'the projection decision is registered');assert.equal(TEST_COMMANDS.filter(c=>c.split(' ').includes(file)).length,1,file);}
});

for(const key of ['part_of','family_of'])test(`a legacy base carrying ${key} stays a reconciliation obligation`,async t=>{
 const f=await fixture(t);
 f.raw("INSERT INTO sources(name,kind,status,created_at,scope) VALUES('drive','drive','ready','2026-12-01',?)",JSON.stringify(f.scope));
 f.raw("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta) VALUES('drive:f1','drive','f1','Synthetic prior record',?,'prior',?)",f.clock(),JSON.stringify({[key]:'other'}));
 await f.client.startHistory('drive',{accountId:'account_fixture',scope:f.scope,writersQuiescent:true,reconcileExisting:true});
 const r=await slice(f);assert.ok(f.calls.some(x=>x.path==='/drive/v3/files/f1'),'the actual scope/read/admission decision was reached');
 assert.equal(r.loaded,0);assert.equal(r.blocked,1);assert.equal(f.first("SELECT content_hash FROM documents WHERE doc_uid='drive:f1'").content_hash,'prior');
});
test('an unmarked legacy physical part cannot gain a second base record',async t=>{
 const f=await fixture(t);f.raw("INSERT INTO sources(name,kind,status,created_at,scope) VALUES('drive','drive','ready','2026-12-01',?)",JSON.stringify(f.scope));
 f.raw("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta) VALUES('drive:f1#part0','drive','f1#part0','Synthetic prior part',?,'prior','{}')",f.clock());
 await f.client.startHistory('drive',{accountId:'account_fixture',scope:f.scope,writersQuiescent:true,reconcileExisting:true});
 const r=await slice(f);assert.ok(f.calls.some(x=>x.path==='/drive/v3/files/f1'));
 assert.equal(r.loaded,0);assert.equal(f.first('SELECT count(*) n FROM documents').n,1);assert.equal(f.first("SELECT 1 n FROM documents WHERE doc_uid='drive:f1'"),null);
});

for(const scenario of ['blocked','indexing'])test(`Drive keeps later healthy changes moving while ${scenario} obligations remain`,async t=>{
 const f=await fixture(t);f.files.set('f2',{...f.files.get('f1'),id:'f2'});await start(f);
 const {createLocalDriveHistoryReader}=await import('../operations/drive-history-load-run.mjs');
 const read=createLocalDriveHistoryReader({manifest:{},now:f.clock,readToken:async()=>({access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000}),
 extract:async file=>({envelope:{source_type:'drive',source_id:file.id,content:'Synthetic service cost is USD 42 for December 2026.',text_reliable:true,metadata:{},...(scenario==='blocked'&&file.id==='f1'?{partial_flags:{missing_pages:true}}:{})}})});
 let r=await slice(f,{read});const loaded=scenario==='blocked'?1:2;assert.equal(r.loaded,loaded);assert.equal(r.phase,scenario==='blocked'?'coverage_pending':'indexing');
 f.files.set('f3',{...f.files.get('f2'),id:'f3'});f.delta([{fileId:'f3',file:f.files.get('f3')}],'covered_3');r=await slice(f,{read});
 assert.equal(f.requests.filter(x=>x==='claim').length,2);assert.ok(f.calls.some(x=>x.path==='/drive/v3/files/f3'));assert.equal(r.loaded,loaded+1);assert.equal(r.blocked,scenario==='blocked'?1:0);
 assert.equal(f.first('SELECT count(*) n FROM documents').n,loaded+1);assert.equal(f.first('SELECT count(*) n FROM vector_outbox').n,loaded+1);
});

import {historyLoadMain} from '../operations/history-load-run.mjs';
import {createLocalDriveHistoryReader} from '../operations/drive-history-load-run.mjs';
import {enrollRefreshSource} from '../worker/src/lib/refresh-store.js';
import {gmailRefreshBinding} from '../worker/src/lib/gmail-refresh.js';
import {GMAIL_CURSOR_FORMAT,GMAIL_BRIDGE_VERSION,gmailRefreshCursor} from '../worker/src/lib/gmail-refresh-protocol.js';
import {driveRefreshBinding,DRIVE_CURSOR_FORMAT,initialDriveCursor} from '../worker/src/lib/drive-refresh.js';
async function legacy(f,kind,mode) {
 const raw=JSON.stringify(kind==='gmail'?{since:null}:f.scope);
 f.raw('INSERT INTO sources(name,kind,status,created_at,scope,sync_cursor) VALUES(?,?,\'ready\',\'2026-12-01\',?,?)',kind,kind,raw,kind==='gmail'?'100':null);
 if(kind==='drive')f.raw("INSERT INTO drive_source_accounts(source,account_id,grant_generation) VALUES('drive','account_fixture',1)");
 await enrollRefreshSource(f.env,{source:kind,kind,mode,binding:kind==='gmail'?await gmailRefreshBinding(f.env,{source:kind,mailbox:'fixture@example.invalid',since:null}):await driveRefreshBinding(f.env,kind,raw),cursorFormat:kind==='gmail'?GMAIL_CURSOR_FORMAT:DRIVE_CURSOR_FORMAT,bridgeVersion:kind==='gmail'?GMAIL_BRIDGE_VERSION:DRIVE_CURSOR_FORMAT,cursor:kind==='gmail'?gmailRefreshCursor('100'):initialDriveCursor()});
}
const manifest={operations:{cloud_google_enabled:true},corpora:{gmail:{enabled:true,since:null},google_drive:{enabled:true,...scope}},safety:{private_path_prefixes:[]}};
for(const kind of ['gmail','drive'])for(const mode of ['cloud','laptop'])test(`existing ${kind} ${mode} executor does not block the other new history job`,async t=>{
 const f=await fixture(t);await legacy(f,kind,mode);const other=kind==='gmail'?'drive':'gmail';
 if(other==='drive')await start(f);else await f.client.startHistory('gmail',{mailbox:'fixture@example.invalid',since:null,writersQuiescent:true});
 let legacyReads=0,newReads=0,error;
 const gmailReader=async({operation,id})=>{if(kind==='gmail'){legacyReads++;throw Error('legacy reader must remain untouched');}newReads++;return operation==='profile'?{mailbox:'fixture@example.invalid',historyId:'100'}:operation==='inventory'?{ids:['m1'],nextPageToken:null}:operation==='history'?{ids:[],deletedIds:[],historyId:'200',continuation:null,hasMore:false}:{envelope:{source_type:'gmail',source_id:id,content:'Synthetic service cost is USD 42 for December 2026.',metadata:{labels:['INBOX']},text_reliable:true}};};
 const driveReader=()=>{if(kind==='drive'){legacyReads++;throw Error('legacy reader must remain untouched');}newReads++;return createLocalDriveHistoryReader({manifest,now:f.clock,readToken:async()=>({access_token:'fixture',scope:'https://www.googleapis.com/auth/drive.readonly',expires_at:f.clock()+3600000}),extract:async file=>({envelope:{source_type:'drive',source_id:file.id,content:'Synthetic service cost is USD 42 for December 2026.',metadata:{},text_reliable:true}})});};
 try{await historyLoadMain(['run','fixture.json'],{readManifest:()=>manifest,clientFactory:async()=>f.client,readerFactory:()=>gmailReader,driveReaderFactory:driveReader,write:()=>{}});}catch(e){error=e;}
 assert.ok(f.requests.includes('read'),'the real managed-state decision was reached');assert.ifError(error);assert.equal(legacyReads,0);assert.ok(newReads>0);assert.equal((await f.client.historyProgress(other)).loaded,1);
 const row=f.first('SELECT mode,generation FROM refresh_sources WHERE source=?',kind);assert.equal(row.mode,mode);assert.equal(row.generation,1);
});
test('a changed Gmail date floor prevents local history reads before a new scope is approved',async t=>{
 const f=await fixture(t);await f.client.startHistory('gmail',{mailbox:'fixture@example.invalid',since:null,writersQuiescent:true});let readers=0;
 const changed={corpora:{gmail:{enabled:true,since:'2026-12-01'}}};let rejected=false;
 try{await historyLoadMain(['run','fixture.json'],{readManifest:()=>changed,clientFactory:async()=>f.client,readerFactory:()=>{readers++;return async({operation})=>operation==='profile'?{mailbox:'fixture@example.invalid',historyId:'100'}:operation==='inventory'?{ids:[],nextPageToken:null}:{ids:[],deletedIds:[],historyId:'200',continuation:null,hasMore:false};},write:()=>{}});}catch{rejected=true;}
 assert.ok(f.requests.includes('read'));assert.equal(rejected,true);assert.equal(readers,0);assert.equal(f.first("SELECT generation FROM refresh_sources WHERE source='gmail'").generation,1);
});
test('a disabled Gmail corpus is not loaded by the internal default run',async t=>{
 const f=await fixture(t);await f.client.startHistory('gmail',{mailbox:'fixture@example.invalid',since:null,writersQuiescent:true});let readers=0,manifestReads=0;
 await historyLoadMain(['run','fixture.json'],{readManifest:()=>{manifestReads++;return {corpora:{gmail:{enabled:false}}};},clientFactory:async()=>f.client,readerFactory:()=>{readers++;return async({operation})=>operation==='profile'?{mailbox:'fixture@example.invalid',historyId:'100'}:operation==='inventory'?{ids:[],nextPageToken:null}:{ids:[],deletedIds:[],historyId:'200',continuation:null,hasMore:false};},write:()=>{}});
 assert.equal(manifestReads,1,'the actual enabled-corpus dispatch decision was reached');assert.equal(readers,0);assert.equal(f.requests.filter(x=>x==='claim').length,0);
});

test('the promoted typed Drive cloud reader keeps permission and extraction debt calm while later files arrive',async t=>{
 const f=await fixture(t);await start(f);await slice(f);indexed(f);await promote(f);
 f.files.set('f2',{...f.files.get('f1'),id:'f2',mimeType:'image/png'});
 f.files.set('f3',{...f.files.get('f1'),id:'f3'});
 f.files.set('f4',{...f.files.get('f1'),id:'f4'});
 f.delta([{fileId:'f1',removed:true},{fileId:'f2',file:f.files.get('f2')},{fileId:'f3',file:f.files.get('f3')},{fileId:'f4',file:f.files.get('f4')}],'covered_3');
 f.override(u=>u.pathname.endsWith('/f1')?new Response(null,{status:404}):u.pathname.endsWith('/f3')?new Response(null,{status:403}):null);
 f.advance(900000);
 for(let i=0;i<4;i++){const work=[];await f.worker.scheduled({},f.env,{waitUntil:p=>work.push(p)});assert.equal(work.length,1);await Promise.all(work);if(JSON.parse(f.row().cursor).phase==='ready' && JSON.parse(f.row().cursor).feed==='covered_3')break;f.advance(5000);}
 assert.ok(f.calls.some(c=>c.path.endsWith('/f3')),'individual permission decision reached');
 assert.ok(f.calls.some(c=>c.path.endsWith('/f4')),'later healthy cloud read reached');
 assert.deepEqual(f.rows("SELECT source_id FROM documents WHERE source='drive' ORDER BY source_id").map(r=>r.source_id),['f1','f4']);
 const {sourceInventory}=await import('../worker/src/lib/store-d1.js');const row=(await sourceInventory(f.env,{now:f.clock()})).rows.find(r=>r.name==='drive');
 assert.equal(row.receipt.content_pending_count,3);assert.equal(row.receipt.latest_run.walk_complete,false);
 assert.equal(row.freshness.state,'indexing');assert.match(row.freshness.reason,/Catching up.*3 files/i);
 assert.ok(f.rows("SELECT obligation FROM refresh_history_items WHERE source='drive' AND state='blocked'").every(r=>/DRIVE_(CLOUD|HISTORY)_/.test(r.obligation)));
});
