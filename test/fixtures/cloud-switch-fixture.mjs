import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createProductFixture} from '../../worker/test/product-contract-fixture.mjs';
import {createWorker} from '../../worker/src/index.js';
import {createRefreshClient,cmdCloudRefresh} from '../../operations/refresh-ownership.mjs';
import {planLoad} from '../../brain.mjs';
import {planDailyRefresh} from '../../operations/daily-refresh-plan.mjs';
import {runDailyRefreshCli} from '../../operations/daily-refresh-run.mjs';
import {sourceInventory} from '../../worker/src/lib/store-d1.js';
import {syntheticIndex} from './cloud-switch-index.mjs';
const BASE='https://brain.invalid',EPOCH=Date.parse('2026-12-08T18:00:00-07:00');
export const driveScope={root_folder_ids:['approved'],exclude_file_ids:[]};
const folder={id:'approved',name:'Synthetic folder',mimeType:'application/vnd.google-apps.folder',parents:[],version:'1',trashed:false};
export const file=id=>({id,name:'Synthetic cloud file',mimeType:'text/plain',parents:['approved'],version:'1',trashed:false,createdTime:'2026-12-08T12:00:00Z'});
const mail=id=>({id,labelIds:['INBOX'],internalDate:String(EPOCH),payload:{mimeType:'text/plain',headers:[{name:'Subject',value:'Synthetic cloud mail'}],
 body:{data:Buffer.from('Synthetic cloud mail says the December service cost is USD 42.').toString('base64url')}}});
export async function fixture(t,{kinds=['gmail','drive'],mailCount=2,existingDrive=false,localConnected=true}={}){
 let clock=EPOCH;t.mock.method(Date,'now',()=>clock);
 const prepared={...(kinds.includes('gmail')?{gmail:{mailbox:'fixture@example.invalid',history_id:'100',since:null,baseline_reviewed:true,writers_quiescent:true}}:{}),
 ...(kinds.includes('drive')?{drive:{scope:driveScope,writers_quiescent:true}}:{})};
 const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1',GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1',GOOGLE_CLIENT_ID:'fixture-client',
 GOOGLE_CLIENT_SECRET:'fixture-secret',GOOGLE_TOKEN_SEAL_KEY:Buffer.alloc(32,7).toString('base64'),
 GOOGLE_OAUTH_REDIRECT_URI:BASE+'/api/oauth/google/callback',GOOGLE_CLOUD_SOURCES:JSON.stringify(prepared)}});
 t.after(()=>f.close());f.sqlite.function('unixepoch',{varargs:true},()=>clock/1000);
 syntheticIndex(f.env,()=>clock);
 f.raw('UPDATE document_family_index_state SET complete=1 WHERE id=1');
 if(kinds.includes('gmail'))f.raw("INSERT INTO sources(name,kind,status,created_at,sync_cursor,last_complete_sweep_at,scope) VALUES('gmail','gmail','ready','2026-12-08','100','2026-12-08',?)",JSON.stringify({since:null}));
 if(existingDrive){
  f.raw("INSERT INTO sources(name,kind,status,created_at,sync_cursor,scope) VALUES('drive','drive','ready','2026-12-08','legacy-retained',?)",JSON.stringify(driveScope));
  f.raw("INSERT INTO drive_source_accounts VALUES('drive','00000000000000000001',1)");
 }
 const calls=[],files=new Map([folder,file('d1'),file('d2')].map(v=>[v.id,v])),control={pause:null,mailCount,history:'200',drivePage:'delta0',nextDrivePage:'delta1',changes:[]};
 const transport=async(input,options={})=>{
  const u=new URL(input);calls.push({path:u.pathname,query:Object.fromEntries(u.searchParams)});
  if(control.pause)await control.pause(u);
  if(u.href==='https://oauth2.googleapis.com/token')return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',expires_in:7200,
   scope:'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly'});
  if(u.pathname==='/drive/v3/about')return Response.json({user:{permissionId:'00000000000000000001'}});
  if(u.origin==='https://gmail.googleapis.com'){
   if(u.pathname.endsWith('/profile'))return Response.json({emailAddress:'fixture@example.invalid',historyId:control.history});
   if(u.pathname.endsWith('/history'))return Response.json({historyId:control.history,history:u.searchParams.get('startHistoryId')===control.history?[]:[{messagesAdded:Array.from({length:control.mailCount},(_,i)=>({message:{id:'m'+(i+1)}}))}]});
   return Response.json(mail(u.pathname.split('/').at(-1)));
  }
  assert.equal(u.origin,'https://www.googleapis.com');
  if(u.pathname.endsWith('/changes/startPageToken'))return Response.json({startPageToken:control.drivePage});
  if(u.pathname.endsWith('/changes'))return Response.json({changes:control.changes,newStartPageToken:control.nextDrivePage});
  if(u.pathname.endsWith('/files')){
   const n=Number(u.searchParams.get('pageToken')??0),ids=['d1','d2'];
   return Response.json({files:[files.get(ids[n])],...(n===0?{nextPageToken:'1'}:{})});
  }
  if(u.searchParams.get('alt')==='media')return new Response('Synthetic cloud file says the December hosting cost is USD 84.');
  return files.has(u.pathname.split('/').at(-1))?Response.json(files.get(u.pathname.split('/').at(-1))):new Response(null,{status:404});
 };
 t.mock.method(globalThis,'fetch',transport);
 const worker=createWorker({driveRefresh:{transport}}),owner={...await f.ownerHeaders(),Origin:BASE};
 const request=(path,{method='GET',headers=owner,body}={})=>worker.fetch(new Request(BASE+path,{method,headers,...(body?{body:JSON.stringify(body)}:{})}),f.env,{waitUntil(){}});
 const start=await request('/api/oauth/google/start',{method:'POST'});assert.equal(start.status,200);
 const auth=new URL((await start.json()).authorization_url);
 assert.deepEqual(auth.searchParams.get('scope').split(' '),['https://www.googleapis.com/auth/gmail.readonly','https://www.googleapis.com/auth/drive.readonly']);
 const callback=await request('/api/oauth/google/callback?'+new URLSearchParams({state:auth.searchParams.get('state'),code:'fixture-code'}),
  {headers:{Cookie:start.headers.get('Set-Cookie').split(';')[0]}});assert.equal(callback.status,303);
 assert.equal(calls.filter(c=>c.path==='/token').length,1,'real sealed consent exchange reached');
 const enroll=()=>request('/api/oauth/google/enroll',{method:'POST'});
 const response=await enroll(),enrollment=await response.json();
 if(!existingDrive){assert.equal(response.status,200);assert.equal(enrollment.enrolled,true);}
 const client=createRefreshClient({base:BASE,adminKey:f.env.ADMIN_KEY,request:(url,opts)=>worker.fetch(new Request(url,opts),f.env,{waitUntil(){}})});
 const home=mkdtempSync(join(tmpdir(),'cloud-switch-')),path=join(home,'brain.json'),localRuns=[],probes=[];
 const manifest={brain:{domain:'brain.invalid'},operations:{cloud_google_enabled:true,daily_refresh:{enabled:true,timezone:'America/Phoenix'}},
 corpora:{...(kinds.includes('gmail')?{gmail:{enabled:true}}:{}),...(kinds.includes('drive')?{google_drive:{enabled:true,...driveScope}}:{}),calendar:{enabled:true}}};
 writeFileSync(path,JSON.stringify(manifest));
 const buildPlan=(m=manifest,p=path)=>planDailyRefresh({m,manifestPath:p,platform:'linux',principal:'fixture',localTimezone:'America/Phoenix',existingSchedulerOwners:[],planLoadFn:planLoad,
  planLoadOptions:{probes:Object.fromEntries(['gmail','google_drive','calendar'].map(key=>[key,()=>{probes.push(key);return {connected:key==='calendar'||localConnected,reason:'synthetic local grant absent'};}]))}});
 let localCheck=false;
 const readFreshness=async()=>({calendar:{last_successful_run_at:localCheck?new Date(clock).toISOString():new Date(clock-1000).toISOString()},
  ...Object.fromEntries((await sourceInventory(f.env,{now:clock})).rows.map(r=>[r.name,{kind:r.kind,last_successful_run_at:r.receipt.last_successful_run_at,latest_run:r.receipt.latest_run}]))});
 const daily=(extra={})=>runDailyRefreshCli(path,{home,platform:'linux',principal:'fixture',silent:true,buildPlan,
  brainModule:{cmdLoad(_p,opts){localRuns.push(opts.flags.only);localCheck=true;return {status:'complete'};}},refreshClient:client,
  gmailRefreshAccess:{transport,tokenProvider:async()=>{throw Error('cloud Gmail opened local credential');},loadStore:()=>assert.fail('host credential')},
  driveRefresh:{transport,readToken:async()=>{throw Error('cloud Drive opened local credential');}},
  readUpdateTransaction:()=>null,acquireLock:()=>({assertOwned(){},release(){}}),now:()=>new Date(clock),lockNow:()=>0,
  writeReceipt(){},writeFailureLog(){},readFreshness,...extra});
 const tick=async()=>{const work=[];await worker.scheduled({},f.env,{waitUntil:p=>work.push(p)});assert.equal(work.length,1);await Promise.all(work);};
 const state=source=>f.first('SELECT * FROM refresh_sources WHERE source=?',source);
 return {...f,worker,client,owner,manifest,path,home,buildPlan,daily,localRuns,probes,calls,transport,tick,request,enroll,initialEnrollmentStatus:response.status,
  state,files,control,advance:ms=>clock+=ms,clock:()=>clock,
  docs:()=>f.rows('SELECT doc_uid,source,source_id,title,document_date,date_source,date_reliable,text_reliable,meta FROM documents ORDER BY doc_uid'),
  returnSource:source=>cmdCloudRefresh(['return',path,'--source',source],{readManifest:()=>manifest,clientFactory:()=>client,write(){}})};
}
