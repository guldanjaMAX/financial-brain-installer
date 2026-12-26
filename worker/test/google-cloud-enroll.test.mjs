import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
const BASE='https://brain.invalid',PREFIX='/api/oauth/google';
const epoch=Date.parse('2026-12-03T12:00:00Z');
const plan={gmail:{mailbox:'fixture@example.invalid',history_id:'123',baseline_reviewed:true,writers_quiescent:true},
 drive:{scope:{root_folder_ids:['approved'],exclude_file_ids:['excluded']},writers_quiescent:true}};
async function fixture(t,beforeConsent=()=>{}){
 t.mock.method(Date,'now',()=>epoch);
 const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1',GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1',
 GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:'fixture-secret',GOOGLE_TOKEN_SEAL_KEY:Buffer.alloc(32,7).toString('base64'),
 GOOGLE_OAUTH_REDIRECT_URI:BASE+PREFIX+'/callback',GOOGLE_CLOUD_SOURCES:JSON.stringify(plan)}});t.after(()=>f.close());
 f.sqlite.function('unixepoch',{varargs:true},()=>epoch/1000);
 const owner={...await f.ownerHeaders(),Origin:BASE};
 f.raw("INSERT INTO sources(name,kind,status,created_at,sync_cursor,scope) VALUES('gmail','gmail','ready','2026-12-03','123',?)",JSON.stringify({since:null}));
 let provider=0, account='00000000000000000001';
 t.mock.method(globalThis,'fetch',async url=>{if(new URL(url).pathname.endsWith('/profile'))return Response.json({emailAddress:plan.gmail.mailbox,historyId:'456'});if(new URL(url).pathname==='/drive/v3/about')return Response.json({user:{permissionId:account}});provider++;return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',
  token_type:'Bearer',scope:'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly',expires_in:3600});});
 const call=(path,{method='GET',headers=owner}={})=>f.worker.fetch(new Request(BASE+PREFIX+path,{method,headers}),f.env,{});
 await beforeConsent(f);
 const started=await call('/start',{method:'POST'});assert.equal(started.status,200,'consent start reached');
 const state=new URL((await started.json()).authorization_url).searchParams.get('state');
 await call('/callback?state='+state+'&code=fixture-code',{headers:{Cookie:started.headers.get('Set-Cookie').split(';')[0]}});
 assert.equal(provider,1,'fixture exercised real consent and sealed persistence');
 return {...f,owner,call,provider:()=>provider,account:value=>{account=value;}};
}
test('owner enrols prepared Gmail and scoped Drive atomically through the real router; replay preserves progress',async t=>{
 const f=await fixture(t);
 let response=await f.call('/enroll',{method:'POST'});assert.equal(response.status,200);
 const body=await response.json();assert.equal(body.enrolled,true);assert.deepEqual(body.sources.map(s=>s.kind),['gmail','drive']);
 assert.equal(f.rows('SELECT * FROM refresh_sources').length,2);
 assert.equal(f.first("SELECT scope FROM sources WHERE name='drive'").scope,JSON.stringify(plan.drive.scope));
 f.raw("UPDATE refresh_sources SET cursor='fixture-progress',generation=2 WHERE source='gmail'");
 response=await f.call('/enroll',{method:'POST'});assert.equal(response.status,200);
 assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='gmail'").cursor,'fixture-progress');
 const status=await (await f.call('/status')).json();assert.equal(status.connected,true);assert.equal(status.enrollment.enrolled,true);
 assert.ok(!JSON.stringify(status).includes('fixture-access'));assert.equal(f.provider(),1,'enrolment never calls provider');
});
for(const change of ['baseline','writers','scope','consent','pause'])test(`${change} cannot enrol any source`,async t=>{
 const f=await fixture(t);const next=structuredClone(plan);
 if(change==='baseline')f.raw("UPDATE sources SET sync_cursor='124' WHERE name='gmail'");
 if(change==='writers')next.drive.writers_quiescent=false;
 if(change==='scope')next.drive.scope.root_folder_ids=['root'];
 if(change==='consent')f.raw('DELETE FROM google_cloud_connections');
 if(change==='pause')f.env.VECTOR_DRAIN_MODE='paused-for-upgrade';
 f.env.GOOGLE_CLOUD_SOURCES=JSON.stringify(next);
 const status=await f.call('/status');assert.equal(status.status,200,'owner status decision reached');
 // With no accepted sign-in the status stops at the sign-in itself and names no source.
 if(change!=='pause')assert.equal((await status.json()).enrollment.state,change==='consent'?'needs_sign_in':'needs_preparation','source preparation decision reached');
 const r=await f.call('/enroll',{method:'POST'});assert.ok(r.status>=400);assert.equal(f.rows('SELECT * FROM refresh_sources').length,0);
 assert.equal(f.provider(),1);
});
test('enrolment excludes anonymous, admin and cross-origin requests',async t=>{
 const f=await fixture(t);assert.equal((await f.call('/status')).status,200);
 for(const headers of [{},{'X-Admin-Key':f.env.ADMIN_KEY},{...f.owner,Origin:'https://other.invalid'}]){
  const r=await f.call('/enroll',{method:'POST',headers});assert.ok([401,403].includes(r.status));
 }
 assert.equal(f.rows('SELECT * FROM refresh_sources').length,0);
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200,'green authorized decision control');
});

test('an interrupted enrollment rolls back both sources and all intermediate source writes',async t=>{
 const f=await fixture(t);let batches=0;
 const batch=f.env.DB.batch.bind(f.env.DB);
 f.env.DB.batch=async statements=>{batches++;return batch(statements);};
 f.control.failOn=/INSERT INTO refresh_sources/;
 assert.equal((await f.call('/enroll',{method:'POST'})).status,503);
 assert.ok(batches>0,'enrollment commit decision reached');
 assert.equal(f.rows('SELECT * FROM refresh_sources').length,0);
 assert.equal(f.first("SELECT * FROM sources WHERE name='drive'"),null);
 f.control.failOn=null;
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
});

test('a failed new consent cannot enrol using an earlier successful grant',async t=>{
 const f=await fixture(t);
 const started=await f.call('/start',{method:'POST'});assert.equal(started.status,200);
 const state=new URL((await started.json()).authorization_url).searchParams.get('state');
 await f.call('/callback?state='+state+'&error=access_denied',{headers:{Cookie:started.headers.get('Set-Cookie').split(';')[0]}});
 assert.equal(f.first('SELECT claimed FROM google_cloud_connections').claimed,1,'new consent denial was consumed');
 assert.equal((await f.call('/enroll',{method:'POST'})).status,503);
 assert.equal(f.rows('SELECT * FROM refresh_sources').length,0);assert.equal(f.provider(),1);
});

test('a reviewed legacy baseline can supply its private checkpoint when older source receipts omit it',async t=>{
 const f=await fixture(t);f.raw("UPDATE sources SET sync_cursor=NULL,scope=NULL WHERE name='gmail'");
 assert.equal(f.first("SELECT status FROM sources WHERE name='gmail'").status,'ready','retained baseline receipt exists');
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 assert.equal(JSON.parse(f.first("SELECT cursor FROM refresh_sources WHERE source='gmail'").cursor).history,plan.gmail.history_id);
});

test('a real scoped session cannot enrol or open the Google owner task page',async t=>{
 const f=await fixture(t);const {createGrant}=await import('../src/lib/auth-store.js');
 await createGrant(f.env,{grantId:'cap_fixture',displayName:'Synthetic grant',capabilities:['ask','administer'],expiresAt:epoch+60000,createdBy:'owner'});
 const headers={...await f.ownerHeaders({grantId:'cap_fixture'}),Origin:BASE};
 const {ownerSessionPrincipal}=await import('../src/lib/owner-auth.js');
 assert.equal((await ownerSessionPrincipal(new Request(BASE+'/app',{headers}),f.env)).kind,'grant','scoped decision point reached');
 assert.equal((await f.call('/enroll',{method:'POST',headers})).status,401);
 const page=await f.worker.fetch(new Request(BASE+'/app?view=access&google=manage',{headers:{Cookie:headers.Cookie}}),f.env,{});
 assert.equal(page.status,303);assert.equal(f.rows('SELECT * FROM refresh_sources').length,0);
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200,'green owner control');
});

test('a plan changed between preparation and commit is fenced before either source enrolls',async t=>{
 const f=await fixture(t);const batch=f.env.DB.batch.bind(f.env.DB);let reached=0;
 f.env.DB.batch=async statements=>{reached++;f.raw("UPDATE sources SET sync_cursor='124' WHERE name='gmail'");return batch(statements);};
 assert.equal((await f.call('/enroll',{method:'POST'})).status,503);
 assert.equal(reached,1,'transaction decision reached after preparation');
 assert.equal(f.rows('SELECT * FROM refresh_sources').length,0);assert.equal(f.first("SELECT * FROM sources WHERE name='drive'"),null);
});

for (const sameMailbox of [true,false]) test(`reconnect preserves the cursor and proves the same reviewed mailbox: ${sameMailbox}`,async t=>{
 const f=await fixture(t);
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 f.raw("UPDATE refresh_sources SET cursor='retained-progress',attempts=3,outcome='held' WHERE source='gmail'");
 const before=f.first("SELECT * FROM refresh_sources WHERE source='gmail'");
 let profiles=0,exchanges=0;
 t.mock.method(globalThis,'fetch',async url=>{
  if(new URL(url).pathname==='/drive/v3/about')return Response.json({user:{permissionId:'00000000000000000001'}});
  if(new URL(url).pathname.endsWith('/profile')){profiles++;return Response.json({emailAddress:sameMailbox?plan.gmail.mailbox:'different@example.invalid',historyId:'456'});}
  exchanges++;return Response.json({access_token:'new-fixture-access',refresh_token:'new-fixture-refresh',token_type:'Bearer',
   scope:'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly',expires_in:3600});
 });
 const start=await f.call('/start',{method:'POST'});
 const state=new URL((await start.json()).authorization_url).searchParams.get('state');
 await f.call('/callback?state='+state+'&code=fixture-code',{headers:{Cookie:start.headers.get('Set-Cookie').split(';')[0]}});
 assert.equal(exchanges,1,'a real new consent exchange completed');
 assert.equal((await(await f.call('/status')).json()).enrollment.state,'reconnect_ready');
 const response=await f.call('/enroll',{method:'POST'});
 assert.equal(profiles,1,'the account identity decision was reached before rebind');
 const after=f.first("SELECT * FROM refresh_sources WHERE source='gmail'");
 assert.equal(after.cursor,before.cursor,'no baseline or provider position is reset');
 if(sameMailbox){assert.equal(response.status,200);assert.equal(after.attempts,0);assert.ok(after.generation>before.generation);assert.notEqual(after.binding,before.binding);}
 else {assert.equal(response.status,503);assert.deepEqual(after,before,'another mailbox cannot adopt the saved cursor');}
});

async function reconnect(f) {
 const r=await f.call('/start',{method:'POST'});assert.equal(r.status,200,'reconnect start reached');
 const state=new URL((await r.json()).authorization_url).searchParams.get('state');
 const callback=await f.call('/callback?state='+state+'&code=fixture-reconnect',{headers:{Cookie:r.headers.get('Set-Cookie').split(';')[0]}});
 assert.equal(callback.status,303);return (await f.call('/status')).json();
}
test('Drive identity: same account reconnect advances the grant and retains folders and checkpoints',async t=>{
 const f=await fixture(t);f.env.GOOGLE_CLOUD_SOURCES=JSON.stringify({drive:plan.drive});assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 assert.equal((await bindLaptop(f,'drive-local')).status,200);
 f.raw("UPDATE refresh_sources SET cursor=? WHERE source='drive'",JSON.stringify({v:1,phase:'delta',feed:'fixture-change-checkpoint',folders:[],position:17,window:null}));
 const before=f.first("SELECT * FROM refresh_sources WHERE source='drive'");
 const folders=f.first("SELECT scope FROM sources WHERE name='drive'").scope;
 const status=await reconnect(f);assert.equal(f.provider(),2,'second real consent exchange reached');
 assert.equal(status.connected,true);assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const after=f.first("SELECT * FROM refresh_sources WHERE source='drive'");
 assert.equal(after.cursor,before.cursor);assert.equal(after.binding,before.binding);
 assert.equal(f.first("SELECT scope FROM sources WHERE name='drive'").scope,folders);
 const identity=f.first("SELECT * FROM drive_source_accounts WHERE source='drive'");
 assert.equal(identity.account_id,'00000000000000000001');assert.equal(identity.grant_generation,2);
 assert.equal((await bindLaptop(f,'drive-local')).status,200,'only the managed Drive advances');
});
test('Drive identity: selecting a second account cannot replace the first account even for the same folders',async t=>{
 const f=await fixture(t);f.env.GOOGLE_CLOUD_SOURCES=JSON.stringify({drive:plan.drive});assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const before=f.first('SELECT token_sealed FROM google_cloud_connections').token_sealed;
 const source=f.first("SELECT * FROM refresh_sources WHERE source='drive'");
 f.account('00000000000000000002');const status=await reconnect(f);
 assert.equal(f.provider(),2,'second account reached real consent exchange');
 assert.ok(f.first('SELECT token_sealed FROM google_cloud_connections').token_sealed===before,'old grant must remain authoritative');
 assert.deepEqual(f.first("SELECT * FROM refresh_sources WHERE source='drive'"),source);
 assert.equal(status.issue,'drive_account_mismatch');assert.match(status.message,/different Google account/i);
 assert.equal((await f.call('/enroll',{method:'POST'})).status,409);
});

test('Drive identity: reconnect upgrades a schema-88 binding from the verified old grant without resetting progress',async t=>{
 const f=await fixture(t);f.env.GOOGLE_CLOUD_SOURCES=JSON.stringify({drive:plan.drive});assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const legacy=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(['drive-refresh-v1','drive',f.env.GOOGLE_CLIENT_ID,f.env.GOOGLE_OAUTH_REDIRECT_URI,JSON.stringify(plan.drive.scope)])))).toString('hex');
 const cursor=JSON.stringify({v:1,phase:'delta',feed:'fixture-retained-feed',folders:[],position:17,window:null});
 f.raw("UPDATE refresh_sources SET binding=?,cursor=? WHERE source='drive'",legacy,cursor);
 f.raw('DELETE FROM drive_source_accounts');f.raw('UPDATE google_cloud_connections SET drive_account_id=NULL,grant_generation=0');
 const status=await reconnect(f);assert.equal(f.provider(),2,'legacy reconnect reached provider exchange');assert.equal(status.connected,true);
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='drive'").cursor,cursor);
 assert.equal(JSON.parse(f.first("SELECT binding FROM refresh_sources WHERE source='drive'").binding).account_id,'00000000000000000001');
});
test('Drive identity: disconnect cannot erase which account owns retained Drive progress',async t=>{
 const f=await fixture(t);f.env.GOOGLE_CLOUD_SOURCES=JSON.stringify({drive:plan.drive});assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const before=f.first("SELECT * FROM refresh_sources WHERE source='drive'");
 assert.equal((await f.call('/disconnect',{method:'POST'})).status,200);
 assert.equal(f.rows('SELECT * FROM drive_source_accounts').length,1,'account ownership survives disconnect');
 f.account('00000000000000000002');const status=await reconnect(f);assert.equal(f.provider(),2);
 assert.equal(status.connected,false);assert.equal(status.issue,'drive_account_mismatch');assert.deepEqual(f.first("SELECT * FROM refresh_sources WHERE source='drive'"),before);
 f.account('00000000000000000001');const restored=await reconnect(f);assert.equal(restored.connected,true);assert.equal(restored.issue,undefined);
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);assert.equal(f.first('SELECT grant_generation FROM drive_source_accounts').grant_generation,2);
});
test('Drive identity: a token swap and source-generation update roll back together on failed persistence',async t=>{
 const f=await fixture(t);f.env.GOOGLE_CLOUD_SOURCES=JSON.stringify({drive:plan.drive});assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const before=f.first('SELECT token_sealed FROM google_cloud_connections').token_sealed;
 const binding=f.first('SELECT * FROM drive_source_accounts');f.control.failOn=/UPDATE drive_source_accounts/;
 await reconnect(f);assert.equal(f.provider(),2,'replacement consent exchange completed');
 assert.ok(f.first('SELECT token_sealed FROM google_cloud_connections').token_sealed===before);
 assert.deepEqual(f.first('SELECT * FROM drive_source_accounts'),binding);
});

test('Drive identity: recovery keeps source ownership but never restores a live Google grant',async()=>{
 const {RECOVERY_DURABLE_TABLES,recoveryExportTables,V048_RECOVERY_DURABLE_TABLES}=await import('../../operations/cloudflare-recovery-adapter.mjs');
 assert.ok(RECOVERY_DURABLE_TABLES.includes('drive_source_accounts'));
 assert.ok(recoveryExportTables([{version:94}]).includes('drive_source_accounts'));
 assert.ok(!recoveryExportTables([{version:88}]).includes('drive_source_accounts'));
 assert.ok(!V048_RECOVERY_DURABLE_TABLES.includes('drive_source_accounts'));
 assert.ok(!recoveryExportTables([{version:94}]).includes('google_cloud_connections'));
});

test('Drive identity: schema 94 retains legacy source bytes without inventing account ownership',async t=>{
 const {readFileSync}=await import('node:fs');
 const f=await createProductFixture({migrationThrough:88});t.after(()=>f.close());
 f.raw("INSERT INTO sources(name,kind,status,created_at,sync_cursor,scope) VALUES('drive','drive','ready','2026-12-01','fixture-checkpoint',?)",JSON.stringify(plan.drive.scope));
 const before=f.first("SELECT * FROM sources WHERE name='drive'");
 for(const sql of f.splitStatements(readFileSync(new URL('../../migrations/d1/0094_drive_account_identity.sql',import.meta.url),'utf8')))f.sqlite.exec(sql);
 assert.deepEqual(f.first("SELECT * FROM sources WHERE name='drive'"),before);assert.equal(f.rows('SELECT * FROM drive_source_accounts').length,0);
 f.raw("INSERT INTO drive_source_accounts VALUES('drive','00000000000000000001',1)");
 assert.throws(()=>f.raw("UPDATE drive_source_accounts SET account_id='00000000000000000002' WHERE source='drive'"),/DRIVE_ACCOUNT_IMMUTABLE/);
 assert.equal(f.first('SELECT account_id FROM drive_source_accounts').account_id,'00000000000000000001');
});

test('Drive identity: same-account reconnect preserves both sources in the prepared combined Google plan',async t=>{
 const f=await fixture(t);assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const before=f.rows('SELECT source,cursor FROM refresh_sources ORDER BY source');
 await reconnect(f);assert.equal(f.provider(),2,'replacement consent decision reached');
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 assert.deepEqual(f.rows('SELECT source,cursor FROM refresh_sources ORDER BY source'),before);
});

test('Drive identity: a second computer cannot attach an existing named Drive to another Google user',async t=>{
 const f=await createProductFixture();t.after(()=>f.close());
 const owner={'X-Admin-Key':f.env.ADMIN_KEY};
 assert.equal((await f.post('/api/admin/brain/source-register',{source:'drive-local',kind:'drive'},owner)).status,200,'real owner source registration decision reached');
 const bind=(source,account_id)=>f.post('/api/admin/brain/drive-account',{source,account_id,grant_generation:1},owner);
 assert.equal((await bind('drive-local','00000000000000000001')).status,200);
 const before=f.first("SELECT * FROM drive_source_accounts WHERE source='drive-local'");
 const refused=await bind('drive-local','00000000000000000002');assert.equal(refused.status,409);assert.match((await refused.json()).message,/different Google account/);
 assert.deepEqual(f.first("SELECT * FROM drive_source_accounts WHERE source='drive-local'"),before);
 assert.equal((await bind('drive-second','00000000000000000002')).status,200);
 assert.equal(f.rows('SELECT DISTINCT account_id FROM drive_source_accounts').length,2);
});

test('Drive identity: local account admission checks authorization, exact identifiers and enrollment ownership',async t=>{
 const f=await fixture(t);assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const body={source:'drive',account_id:'00000000000000000001',grant_generation:1};
 assert.equal((await f.post('/api/admin/brain/drive-account',body)).status,401,'anonymous request reaches route authorization');
 const headers={'X-Admin-Key':f.env.ADMIN_KEY};
 for(const invalid of [{...body,source:' drive'}, {...body,account_id:'00000000000000000001 '},{...body,grant_generation:0}])assert.equal((await f.post('/api/admin/brain/drive-account',invalid,headers)).status,400);
 const before=f.first("SELECT * FROM drive_source_accounts WHERE source='drive'");
 assert.equal((await f.post('/api/admin/brain/drive-account',body,headers)).status,409,'managed source must use its fenced bridge');
 assert.deepEqual(f.first("SELECT * FROM drive_source_accounts WHERE source='drive'"),before);
});
test('Drive identity: client verifies remote binding readback before accepting a local attachment',async t=>{
 const {bindLocalDriveSource}=await import('../../operations/drive-source-account.mjs');
 const f=await createProductFixture();t.after(()=>f.close());let calls=0;
 const identity={account_id:'00000000000000000001',grant_generation:2};
 const args={base:'https://brain.invalid',adminKey:f.env.ADMIN_KEY,source:'drive-local',identity,
 request:(url,options)=>{calls++;return f.worker.fetch(new Request(url,options),f.env,{});}};
 await bindLocalDriveSource(args);assert.equal(calls,1,'real registration router reached');
 assert.equal(f.first('SELECT grant_generation FROM drive_source_accounts').grant_generation,2);
 await assert.rejects(()=>bindLocalDriveSource({...args,identity:{...identity,account_id:'00000000000000000002'}}),/different Google account/);
 await assert.rejects(()=>bindLocalDriveSource({...args,request:async()=>Response.json({source:'drive-other',bound:true,...identity})}),{code:'drive_binding_readback_unverified'});
});

test('Drive identity: a new local grant cannot invent ownership of an unbound legacy checkpoint',async t=>{
 const f=await createProductFixture();t.after(()=>f.close());
 f.raw("INSERT INTO sources(name,kind,status,created_at,sync_cursor) VALUES('drive-legacy','drive','ready','2026-12-01','fixture-retained')");
 const headers={'X-Admin-Key':f.env.ADMIN_KEY},body={source:'drive-legacy',account_id:'00000000000000000001',grant_generation:1};
 const held=await f.post('/api/admin/brain/drive-account',body,headers);assert.equal(held.status,409);
 assert.equal(f.rows('SELECT * FROM drive_source_accounts').length,0);assert.equal(f.first("SELECT sync_cursor FROM sources WHERE name='drive-legacy'").sync_cursor,'fixture-retained');
 assert.equal((await f.post('/api/admin/brain/drive-account',{...body,legacy_original:true},headers)).status,200,'verified original-grant control');
});

test('cloud Drive enrollment and two same-account reconnects ignore an existing local order-one receipt',async t=>{
 const f=await fixture(t),headers={'X-Admin-Key':f.env.ADMIN_KEY};
 assert.equal((await f.post('/api/admin/brain/drive-account',{source:'drive',account_id:'00000000000000000001',grant_generation:1},headers)).status,200);
 const receipts=f.rows('SELECT * FROM commit_receipts');
 assert.ok(receipts.some(r=>r.revision_order===1),'real local order-one receipt exists before cloud enrollment');
 for(let i=0;i<2;i++)assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const before=f.first("SELECT cursor,binding FROM refresh_sources WHERE source='drive'");
 for(let i=0;i<2;i++) {
   const started=await f.call('/start',{method:'POST'});
   assert.equal(started.status,200);
   const state=new URL((await started.json()).authorization_url).searchParams.get('state');
   await f.call('/callback?state='+state+'&code=fixture-code',{headers:{Cookie:started.headers.get('Set-Cookie').split(';')[0]}});
   assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
   const saved=f.first("SELECT cursor,binding FROM refresh_sources WHERE source='drive'");
   assert.deepEqual(saved,before,'cloud reconnect retains exact Drive binding and progress');
 }
 assert.equal(f.provider(),3,'both new grants exercised real consent publication');
 assert.equal(f.first("SELECT grant_generation FROM drive_source_accounts WHERE source='drive'").grant_generation,3);
 for(const receipt of receipts)assert.ok(f.rows('SELECT * FROM commit_receipts').some(r=>r.idempotency_key===receipt.idempotency_key && r.revision_key===receipt.revision_key));
});

const retainedAccount='00000000000000000001';
const bindLaptop=(f,source)=>f.post('/api/admin/brain/drive-account',
 {source,account_id:retainedAccount,grant_generation:1},{'X-Admin-Key':f.env.ADMIN_KEY});

for(const state of ['retained','named','binding only'])test('failed cloud switch preserves laptop Drive: '+state,async t=>{
 const source=state==='named'?'drive-local':'drive';
 const f=await fixture(t,async brain=>{
  if(state==='named')assert.equal((await bindLaptop(brain,'drive')).status,200);
  assert.equal((await bindLaptop(brain,source)).status,200);
  if(state!=='binding only')brain.raw(`INSERT INTO sources(name,kind,status,created_at,sync_cursor,scope)
   VALUES(?,'drive','error','2026-12-01','retained',NULL)`,source);
 });
 assert.equal(f.first('SELECT grant_generation FROM google_cloud_connections').grant_generation,2);
 const before=f.seen.sql.length;
 // The ordinary route holds a retained Drive. Abort fresh enrollment at its ownership write.
 f.control.failOn=/INSERT INTO refresh_sources/;
 assert.equal((await f.call('/enroll',{method:'POST'})).status,503);
 f.control.failOn=null;
 assert.ok(f.seen.sql.slice(before).some((q,i)=>state==='retained'
  ? q.includes('FROM sources WHERE name=?') && f.seen.binds[before+i][0]==='drive'
  : q.includes('INSERT INTO refresh_sources')));
 let reads=0;
 t.mock.method(globalThis,'fetch',async()=>{reads++;throw Error('unexpected provider read');});
 for(let i=0;i<2;i++){
  const work=[],start=f.seen.sql.length;
  await f.worker.scheduled({},f.env,{waitUntil:p=>work.push(p)});
  assert.equal(work.length,1);await Promise.all(work);
  assert.ok(f.seen.sql.slice(start).some(q=>q.includes("WHERE mode='cloud'")));
 }
 assert.equal(reads,0);assert.equal(f.rows('SELECT * FROM refresh_sources').length,0);
 const connected=(await bindLaptop(f,source)).status;
 assert.equal((await f.call('/disconnect',{method:'POST'})).status,200);
 assert.equal(f.first('SELECT 1 FROM google_cloud_connections'),null);
 assert.deepEqual([connected,(await bindLaptop(f,source)).status],[200,200]);
 assert.equal(f.first('SELECT grant_generation FROM drive_source_accounts WHERE source=?',source).grant_generation,1);
 const saved=f.first('SELECT scope,sync_cursor FROM sources WHERE name=?',source);
 if(state==='binding only')assert.equal(saved,null);
 else {assert.equal(saved.scope,null);assert.equal(saved.sync_cursor,'retained');}
});

for(const route of ['enroll','history-start'])test('a binding without a source hands off only at '+route,async t=>{
 const f=await fixture(t,async brain=>assert.equal((await bindLaptop(brain,'drive')).status,200));
 assert.equal((await bindLaptop(f,'drive')).status,200);
 const result=route==='enroll'?await f.call('/enroll',{method:'POST'}):
  await f.post('/api/admin/brain/refresh-owner',{action:route,source:'drive',
   input:{accountId:retainedAccount,scope:plan.drive.scope,writersQuiescent:true}},{'X-Admin-Key':f.env.ADMIN_KEY});
 assert.equal(result.status,200);
 assert.equal(f.first("SELECT mode FROM refresh_sources WHERE source='drive'").mode,route==='enroll'?'cloud':'laptop');
 assert.equal(f.first("SELECT grant_generation FROM drive_source_accounts WHERE source='drive'").grant_generation,2);
});

test('a new enrollment preserves a newer laptop generation racing its commit',async t=>{
 const f=await fixture(t,async brain=>assert.equal((await bindLaptop(brain,'drive')).status,200));
 const batch=f.env.DB.batch.bind(f.env.DB);let attempts=0;
 f.env.DB.batch=async statements=>{
  if(statements.some(s=>s.sql.includes('INSERT INTO refresh_sources'))){
   attempts++;
   f.raw("UPDATE drive_source_accounts SET grant_generation=3 WHERE source='drive'");
  }
  return batch(statements);
 };
 assert.equal((await f.call('/enroll',{method:'POST'})).status,503);
 assert.equal(attempts,1);
 assert.equal(f.first("SELECT grant_generation FROM drive_source_accounts WHERE source='drive'").grant_generation,3);
 assert.equal(f.first("SELECT 1 FROM sources WHERE name='drive'"),null);
 assert.equal(f.first('SELECT 1 FROM refresh_sources'),null);
});

async function localBeforeConsent(t,{status='error',scoped=false}={}) {
 const f=await fixture(t,brain=>{
  brain.raw("INSERT INTO sources(name,kind,status,created_at,sync_cursor,scope) VALUES('drive','drive',?,'2026-12-01','retained',?)",
   status,scoped?JSON.stringify(plan.drive.scope):null);
  brain.raw("INSERT INTO drive_source_accounts VALUES('drive',?,1)",retainedAccount);
 });
 assert.equal(f.first("SELECT grant_generation FROM google_cloud_connections").grant_generation,2);
 const account=()=>f.first("SELECT grant_generation FROM drive_source_accounts WHERE source='drive'").grant_generation;
 const local=()=>f.post('/api/admin/brain/drive-account',{source:'drive',account_id:retainedAccount,grant_generation:1},{'X-Admin-Key':f.env.ADMIN_KEY});
 const history=(generation=1)=>f.post('/api/admin/brain/refresh-owner',{source:'drive',action:'history-start',
  input:{accountId:retainedAccount,scope:plan.drive.scope,writersQuiescent:true,reconcileExisting:true,
   localDrivePolicy:{account_id:retainedAccount,grant_generation:generation,policy_fingerprint:'a'.repeat(64),scope:plan.drive.scope}}},
  {'X-Admin-Key':f.env.ADMIN_KEY});
 return {...f,account,local,history};
}
for(const status of ['error','ready'])test('first consent admits retained NULL scope from the original '+status+' laptop proof',async t=>{
 const f=await localBeforeConsent(t,{status});
 const res=await f.history();assert.equal(res.status,200);
 assert.equal((await res.json()).mode,'laptop');assert.equal(f.account(),2);
 assert.equal(f.first("SELECT sync_cursor FROM sources WHERE name='drive'").sync_cursor,'retained');
 assert.equal(f.first("SELECT count(*) n FROM refresh_history_loads").n,1);
});
test('a rejected NULL scope proof and disconnect leave the original laptop usable',async t=>{
 const f=await localBeforeConsent(t);
 const before=f.seen.sql.length;
 assert.equal((await f.history(2)).ok,false);
 assert.ok(f.seen.sql.slice(before).some(q=>q.includes('FROM drive_source_accounts')));
 assert.equal(f.first("SELECT count(*) n FROM refresh_sources").n,0);
 assert.equal((await f.call('/disconnect',{method:'POST'})).status,200);
 assert.equal((await f.local()).status,200);assert.equal(f.account(),1);
});
test('an existing reviewed scope also defers account handoff until the guarded history start',async t=>{
 const f=await localBeforeConsent(t,{scoped:true});
 assert.equal((await f.local()).status,200);assert.equal(f.account(),1);
 assert.equal((await f.history()).status,200);assert.equal(f.account(),2);
});
for(const race of ['generation','source','grant','abort'])test('retained Drive admission preserves the laptop on '+race+' conflict',async t=>{
 const f=await localBeforeConsent(t);
 const batch=f.env.DB.batch.bind(f.env.DB);let reached=0;
 f.env.DB.batch=async statements=>{
  if(statements.some(s=>s.sql.includes('INSERT INTO refresh_history_loads'))) {
   reached++;
   if(race==='generation')f.raw("UPDATE drive_source_accounts SET grant_generation=3 WHERE source='drive'");
   if(race==='source')f.raw("UPDATE sources SET sync_cursor='moved' WHERE name='drive'");
   if(race==='grant')f.raw('DELETE FROM google_cloud_connections');
   if(race==='abort')f.sqlite.exec("CREATE TRIGGER abort_job BEFORE INSERT ON refresh_history_loads BEGIN SELECT RAISE(ABORT,'stop'); END");
  }
  return batch(statements);
 };
 assert.equal((await f.history()).ok,false);assert.equal(reached,1);
 assert.equal(f.account(),race==='generation'?3:1);
 assert.equal(f.first("SELECT scope FROM sources WHERE name='drive'").scope,null);
 assert.equal(f.first("SELECT count(*) n FROM refresh_sources").n,0);
 assert.equal(f.first("SELECT count(*) n FROM refresh_history_loads").n,0);
});
test('a cloud grant cannot lower an already newer local generation',async t=>{
 const f=await localBeforeConsent(t);
 f.raw("UPDATE drive_source_accounts SET grant_generation=3 WHERE source='drive'");
 const before=f.seen.sql.length;assert.equal((await f.history(3)).ok,false);
 assert.ok(f.seen.sql.slice(before).some(q=>q.includes('FROM drive_source_accounts')));
 assert.equal(f.account(),3);assert.equal(f.first("SELECT count(*) n FROM refresh_sources").n,0);
});
