import { readMicrosoftCloudToken } from './microsoft-consent.js';
import { initialOutlookCursor, OUTLOOK_CURSOR_FORMAT } from './outlook-refresh-protocol.js';
import { sourceState, enrollRefreshSources } from './refresh-store.js';
import { prepare, openWriter, commit } from './commit-boundary.js';
const unavailable=()=>{throw new Error('Microsoft source preparation is incomplete.');};
const guard=(sql,...args)=>prepare(`INSERT INTO refresh_run_lock(id) VALUES(CASE WHEN ${sql}
 THEN 1 ELSE json_extract('{}','microsoft-enrollment') END) ON CONFLICT(id) DO NOTHING`).bind(...args);
export async function microsoftCloudAuthority(env) {
 const row=await env.DB.prepare("SELECT * FROM microsoft_cloud_connections WHERE tenant_id='primary'").first();
 const install=await env.DB.prepare('SELECT client_slug,installed_at FROM install_state WHERE id=1').first();
 if(!row?.token_sealed || row.last_error || !row.account_id || !install?.client_slug || !install.installed_at ||
   row.client_id!==env.MICROSOFT_CLIENT_ID)unavailable();
 return {row,install,binding:JSON.stringify({v:1,account:row.account_id,tenant:env.MICROSOFT_TENANT_ID,
   client:row.client_id,installation:[install.client_slug,install.installed_at]})};
}
async function preparation(env){
 const {row,install,binding}=await microsoftCloudAuthority(env),token=await readMicrosoftCloudToken(env);
 if(token?.consent_state!==row.state_hash || token.account_id!==row.account_id)unavailable();
 const saved=await env.DB.prepare("SELECT kind FROM sources WHERE name='outlook'").first();
 const current=await sourceState(env,'outlook');
 if(saved && (!current || saved.kind!=='microsoft'))unavailable();
 if(current && (current.kind!=='microsoft' || current.mode!=='cloud' || current.binding!==binding ||
   current.cursor_format!==OUTLOOK_CURSOR_FORMAT || current.bridge_version!==OUTLOOK_CURSOR_FORMAT))unavailable();
 const guards=[guard(`EXISTS(SELECT 1 FROM microsoft_cloud_connections WHERE tenant_id='primary' AND state_hash=? AND token_sealed=? AND account_id=?)
  AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)`,row.state_hash,row.token_sealed,row.account_id,install.client_slug,install.installed_at),
 current?guard("EXISTS(SELECT 1 FROM refresh_sources WHERE source='outlook' AND binding=? AND mode='cloud')",binding):guard("NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source='outlook')")];
 if(!saved)guards.push(prepare("INSERT INTO sources(name,kind,status,created_at,stale_reason) VALUES('outlook','microsoft','pending',strftime('%Y-%m-%dT%H:%M:%fZ','now'),'OUTLOOK_REFRESH_PENDING')"));
 return {current,guards,binding};
}
export async function microsoftCloudEnrollmentStatus(env){
 try {const {current}=await preparation(env);
 const source=await env.DB.prepare("SELECT status,stale_reason,last_ingest_at FROM sources WHERE name='outlook'").first();
 return {enrolled:Boolean(current),state:current?'enrolled':'prepared',sources:[{kind:'outlook',enrolled:Boolean(current),
   status:source?.status??'pending',missing:source?.stale_reason??null,last_ingest_at:source?.last_ingest_at??null}]};
 }catch{return {enrolled:false,state:'needs_preparation',sources:[]};}
}
export async function enrollMicrosoftCloudSources(env){
 const p=await preparation(env);
 if(p.current){
  const writer=await openWriter(env,{family:'ingest',writeClass:'record'}),id=crypto.randomUUID();
  await commit(env,writer,{writeClass:'record',identity:{kind:'microsoft-resume',id},revision:{id,order:0},idempotencyKey:id,
   statements:[...p.guards,prepare(`UPDATE refresh_sources SET generation=generation+1,lease_id=NULL,lease_actor=NULL,expires_at=0,
    attempts=0,next_attempt_at=0,next_cloud_at=0,outcome='resumed' WHERE source='outlook' AND binding=? AND mode='cloud'`).bind(p.binding)]});
 }
 if(!p.current)await enrollRefreshSources(env,[{source:'outlook',kind:'microsoft',binding:p.binding,mode:'cloud',
 cursor:initialOutlookCursor(),cursorFormat:OUTLOOK_CURSOR_FORMAT,bridgeVersion:OUTLOOK_CURSOR_FORMAT}],p.guards);
 const result=await microsoftCloudEnrollmentStatus(env);if(!result.enrolled)unavailable();return result;
}
