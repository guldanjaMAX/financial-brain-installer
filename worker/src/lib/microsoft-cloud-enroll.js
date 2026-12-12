import { OUTLOOK_ATTACHMENT_NOTE } from './cloud-sync-status.js';
import { readMicrosoftCloudToken, hasMicrosoftCalendarScope } from './microsoft-consent.js';
import { initialOutlookCursor, OUTLOOK_CURSOR_FORMAT } from './outlook-refresh-protocol.js';
import { OUTLOOK_CALENDAR_SOURCE, OUTLOOK_CALENDAR_CURSOR_FORMAT, initialOutlookCalendarCursor } from './outlook-calendar-protocol.js';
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
 const calendar=hasMicrosoftCalendarScope(token.scope);
 const specs=[{source:'outlook',format:OUTLOOK_CURSOR_FORMAT,initial:initialOutlookCursor,pending:'OUTLOOK_REFRESH_PENDING'},
  ...(calendar?[{source:OUTLOOK_CALENDAR_SOURCE,format:OUTLOOK_CALENDAR_CURSOR_FORMAT,initial:initialOutlookCalendarCursor,pending:'OUTLOOK_CALENDAR_REFRESH_PENDING'}]:[])];
 const guards=[guard(`EXISTS(SELECT 1 FROM microsoft_cloud_connections WHERE tenant_id='primary' AND state_hash=? AND token_sealed=? AND account_id=?)
  AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)`,row.state_hash,row.token_sealed,row.account_id,install.client_slug,install.installed_at)];
 for(const spec of specs){
  const saved=await env.DB.prepare('SELECT kind FROM sources WHERE name=?').bind(spec.source).first();
  const current=await sourceState(env,spec.source);spec.current=current;
  if(saved && (!current || saved.kind!=='microsoft'))unavailable();
  if(current && (current.kind!=='microsoft' || current.mode!=='cloud' || current.binding!==binding ||
    current.cursor_format!==spec.format || current.bridge_version!==spec.format))unavailable();
  guards.push(current?guard("EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND binding=? AND mode='cloud')",spec.source,binding):guard('NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source=?)',spec.source));
  if(!saved)guards.push(prepare("INSERT INTO sources(name,kind,status,created_at,stale_reason) VALUES(?,'microsoft','pending',strftime('%Y-%m-%dT%H:%M:%fZ','now'),?)").bind(spec.source,spec.pending));
 }
 return {specs,guards,binding,calendar};
}
export async function microsoftCloudEnrollmentStatus(env){
 try {const {specs,calendar}=await preparation(env);
 const sources=[];
 for(const spec of specs){
  const source=await env.DB.prepare('SELECT status,stale_reason,last_ingest_at FROM sources WHERE name=?').bind(spec.source).first();
  const expectedNote=source?.stale_reason==='OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ';
  const pending=['OUTLOOK_REFRESH_PENDING','OUTLOOK_CALENDAR_REFRESH_PENDING'].includes(source?.stale_reason);
  const error=spec.current?.last_failure_code ?? (source?.status==='error'&&!expectedNote&&!pending ? source.stale_reason||'refresh_failed' : null);
  sources.push({kind:spec.source,enrolled:Boolean(spec.current),status:source?.status??'pending',
   error_code:error,paused:Number(spec.current?.attempts)>=3||spec.current?.outcome==='held',
   missing:source?.stale_reason==='OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ'?null:source?.stale_reason??null,
   ...(source?.stale_reason==='OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ'?{note:OUTLOOK_ATTACHMENT_NOTE}:{}),last_ingest_at:source?.last_ingest_at??null});
 }
 if(!calendar)sources.push({kind:OUTLOOK_CALENDAR_SOURCE,enrolled:false,status:'needs_reconnect',missing:'MICROSOFT_CALENDAR_SCOPE_MISSING',last_ingest_at:null});
 const enrolled=specs.every(s=>s.current);
 return {enrolled,state:enrolled?'enrolled':'prepared',sources};
 }catch{return {enrolled:false,state:'needs_preparation',sources:[]};}
}
export async function enrollMicrosoftCloudSources(env){
 const p=await preparation(env),inputs=[],resume=[];
 for(const spec of p.specs){
  if(spec.current)resume.push(prepare(`UPDATE refresh_sources SET generation=generation+1,lease_id=NULL,lease_actor=NULL,expires_at=0,
   attempts=0,next_attempt_at=0,next_cloud_at=0,outcome='resumed' WHERE source=? AND binding=? AND mode='cloud'`).bind(spec.source,p.binding));
  else inputs.push({source:spec.source,kind:'microsoft',binding:p.binding,mode:'cloud',cursor:spec.initial(),cursorFormat:spec.format,bridgeVersion:spec.format});
 }
 if(inputs.length)await enrollRefreshSources(env,inputs,[...p.guards,...resume]);
 else {
  const writer=await openWriter(env,{family:'ingest',writeClass:'record'}),id=crypto.randomUUID();
  await commit(env,writer,{writeClass:'record',identity:{kind:'microsoft-resume',id},revision:{id,order:0},idempotencyKey:id,statements:[...p.guards,...resume]});
 }
 const result=await microsoftCloudEnrollmentStatus(env);if(!result.enrolled)unavailable();return result;
}
