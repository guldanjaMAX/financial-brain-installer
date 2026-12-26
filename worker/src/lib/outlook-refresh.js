import {holdRead,clearRead,appendDueReads,graphItemFault,hasRetry} from './refresh-item-retry.js';
/** Outlook's covered cursor and canonical document/outbox writes share the existing source lease. */
import {prepare,preparedPayloadDigest} from './commit-boundary.js';
import {chunkGeometry,prepareD1RefreshDocument} from './store.js';
import {sanitizeEnvelope,scanEnvelope} from './secret-scan.js';
import {restampFirstPartySourceProvenance,withFirstPartySourceProvenance} from './provenance-receipt.js';
import {createOutlookReader,deltaUrl,OUTLOOK_FOLDERS,GRAPH_ORIGIN,graphId,outlookMailNotKept,shortenOutlookMail} from './cloud-outlook-reader.js';
import {microsoftStatusNotice} from './microsoft-retained-status.js';
import {OUTLOOK_CURSOR_FORMAT,initialOutlookCursor} from './outlook-refresh-protocol.js';
import {createOutlookFiles,markOutlookFiles,startOutlookFiles,validOutlookFiles} from './outlook-attachments.js';
export {OUTLOOK_CURSOR_FORMAT,initialOutlookCursor};
const fail=code=>{throw Object.assign(new Error('Outlook refresh deferred.'),{code});};
function parseCursor(serialized){
 const c=JSON.parse(serialized);
 if(c?.v!==1||!Number.isInteger(c.folder)||c.folder<0||c.folder>2||!Array.isArray(c.links)||c.links.length!==3||
  typeof c.attachmentsOmitted!=='boolean'||!Number.isSafeInteger(c.sequence)||c.sequence<0||!Number.isSafeInteger(c.rebaselines)||c.rebaselines<0)fail('cursor');
 if(!Array.isArray(c.folderIds)||c.folderIds.length!==3||c.folderIds.some(id=>id!==null&&!graphId(id)))fail('cursor');
 c.links.forEach((link,i)=>{if(link!==null&&c.folderIds[i]===null)fail('cursor');deltaUrl(OUTLOOK_FOLDERS[i],link,c.folderIds[i]??OUTLOOK_FOLDERS[i]);});
 if(c.pending){const p=c.pending;if(!Array.isArray(p.items)||p.items.length>100||!Number.isInteger(p.index)||p.index<0||p.index>p.items.length||
  !Number.isSafeInteger(p.observedAt)||Boolean(p.next)===Boolean(p.delta)||p.items.some(m=>!graphId(m?.id)||typeof m.removed!=='boolean'))fail('cursor');
  if(p.next)deltaUrl(OUTLOOK_FOLDERS[c.folder],p.next,c.folderIds[c.folder]);if(p.delta)deltaUrl(OUTLOOK_FOLDERS[c.folder],p.delta,c.folderIds[c.folder]);}
 if(c.files!==undefined&&!validOutlookFiles(c.files))fail('cursor');
 return c;
}
const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),x=>x.toString(16).padStart(2,'0')).join('');
const encode=c=>{const s=JSON.stringify(c);if(s.length>60000)fail('cursor');return s;};
async function authority(env,bound){
 const row=await env.DB.prepare("SELECT * FROM microsoft_cloud_connections WHERE tenant_id='primary'").first();
 const install=await env.DB.prepare('SELECT client_slug,installed_at FROM install_state WHERE id=1').first();
 if(!row?.token_sealed||row.last_error||row.account_id!==bound.account||row.client_id!==bound.client||env.MICROSOFT_TENANT_ID!==bound.tenant||
  env.MICROSOFT_CLIENT_ID!==bound.client||JSON.stringify([install?.client_slug,install?.installed_at])!==JSON.stringify(bound.installation))fail('needs_reconnect');
 return row;
}
function authorizationGuard(bound,consent){
 return prepare(`INSERT INTO sources(name,kind,status,created_at) VALUES(CASE WHEN
  EXISTS(SELECT 1 FROM microsoft_cloud_connections WHERE tenant_id='primary' AND state_hash=? AND account_id=? AND token_sealed IS NOT NULL AND last_error IS NULL AND client_id=?)
  AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)
  AND EXISTS(SELECT 1 FROM sources WHERE name='outlook' AND kind='microsoft')
  THEN 'outlook' ELSE json_extract('{}','microsoft-authorization') END,'microsoft','pending','1970-01-01') ON CONFLICT(name) DO NOTHING`)
 .bind(consent,bound.account,bound.client,...bound.installation);
}
/** `files`: the mail was in before; this step was about its files, and it knows whether one is still unread. */
function receipt(complete=false,attachmentsOmitted=false,files=false){
 return prepare(`UPDATE sources SET
 status=CASE WHEN ${hasRetry('outlook')} THEN 'pending' ELSE ? END,
 stale_reason=CASE WHEN ${hasRetry('outlook')} THEN 'OUTLOOK_REFRESH_PENDING' WHEN ? OR stale_reason=? THEN 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ' ELSE ? END,
 last_ingest_at=CASE WHEN ? AND NOT ${hasRetry('outlook')} THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE last_ingest_at END
 WHERE name='outlook' AND kind='microsoft'`).bind(complete?'ready':'pending',
 Number(attachmentsOmitted),files?null:'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ',complete?null:'OUTLOOK_REFRESH_PENDING',Number(complete&&!files));
}
async function statusEnvelope(id,state){
 return withFirstPartySourceProvenance({source_type:'outlook',source_id:'status:outlook:message:'+id,
  title:'Outlook provider status',content:state==='active'?'Microsoft provider status: active':microsoftStatusNotice(state),
  metadata:{workload:'retained_status',retained_source_id:'outlook:message:'+id,microsoft_status:state},
  date_reliable:false},{textSource:'native',textReliable:true});
}
export function createOutlookRefreshAdapter({env,row,accessToken,transport,now=Date.now}){
 let bound;try{bound=JSON.parse(row.binding);}catch{fail('binding');}
 if(row.source!=='outlook'||row.kind!=='microsoft'||row.mode!=='cloud'||bound?.v!==1||!Array.isArray(bound.installation)||bound.installation.length!==2)fail('binding');
 const readFiles=createOutlookFiles({env,row,encode,receipt});let steps=0;
 return {binding:row.binding,cursorFormat:OUTLOOK_CURSOR_FORMAT,bridgeVersion:OUTLOOK_CURSOR_FORMAT,
 origins:[GRAPH_ORIGIN,'https://login.microsoftonline.com'],async next({cursor,budget}){
  const c=parseCursor(cursor),next=structuredClone(c),current=await authority(env,bound);
  const guard=authorizationGuard(bound,current.state_hash),reader=createOutlookReader({env,expectedConsent:current.state_hash,accessToken,transport});
  next.sequence++;let complete=false;const guards=[guard];
  const first=steps++===0,files=c.files&&!c.pending&&c.folder===0?await readFiles({next,reader,budget,guards,first}):null;
  if(files)return files;
  if(c.folderIds[c.folder]===null){
   next.folderIds[c.folder]=await reader.folder(OUTLOOK_FOLDERS[c.folder],budget);
   return {checkpoint:true,complete:false,nextCursor:encode(next),guards:[guard,receipt(false,next.attachmentsOmitted)]};
  }
  if(!c.pending){
   let page;
   try{page=await reader.page(OUTLOOK_FOLDERS[c.folder],c.links[c.folder],budget,c.folderIds[c.folder]);}
   catch(error){
    // A 410 restarts only this folder from its initial delta. Prior documents
    // remain answerable; rebaselining is visible until a covered round ends.
    if(error.code!=='cursor_expired')throw error;
    next.links[c.folder]=null;next.rebaselines++;
    return {checkpoint:true,complete:false,nextCursor:encode(next),guards:[guard,receipt(false,next.attachmentsOmitted)]};
   }
   next.pending={...page,index:0,observedAt:now()};
   await appendDueReads(env,row.source,next,now(),c.folder);
   return {checkpoint:true,complete:false,nextCursor:encode(next),guards:[guard,receipt(false,next.attachmentsOmitted)]};
  }
  if(c.pending.index===c.pending.items.length){
   next.links[c.folder]=c.pending.next??c.pending.delta;next.pending=null;
   if(c.pending.delta){next.folder=(c.folder+1)%3;complete=next.folder===0;}
   // All mail is in. Its files are read next, and only then is this turn over.
   if(complete)next.files=startOutlookFiles(Date.now());
   return {checkpoint:true,complete:false,loadedAt:complete?next.files.since:null,nextCursor:encode(next),guards:[guard,receipt(complete,next.attachmentsOmitted)]};
  }
  const change=c.pending.items[c.pending.index],id='outlook:message:'+change.id;
  next.pending.index++;
  let envelope=null;
  if(change.removed){
   const prior=await env.DB.prepare("SELECT 1 AS present FROM documents WHERE source='outlook' AND source_id=? AND deleted_at IS NULL").bind(id).first();
   if(prior)envelope=await statusEnvelope(change.id,'removed_from_view');
  }else{
   try { envelope=await reader.message(change.id,budget); }
   catch(error) {
     if(!graphItemFault(error,budget))throw error;
     guards.push(await holdRead(env,row.source,change.id,'message',now(),c.folder));
     return {checkpoint:true,complete:false,nextCursor:encode(next),guards:[...guards,receipt(false,next.attachmentsOmitted)]};
   }
   // A copy from the sent folder must not pass for mail that came in.
   if(envelope?.metadata)envelope.metadata.folder_id=OUTLOOK_FOLDERS[c.folder];}
  guards.push(clearRead(row.source,change.id));
  if(!envelope)return {checkpoint:true,complete:false,nextCursor:encode(next),guards:[...guards,receipt(false,next.attachmentsOmitted)]};
  const removed=await env.DB.prepare('SELECT 1 AS removed FROM owner_removals WHERE family_uid=? AND restored_at IS NULL').bind('outlook:'+id).first();
  guards.push(prepare(`INSERT INTO sources(name,kind,status,created_at) VALUES(CASE WHEN ${removed?'EXISTS':'NOT EXISTS'}
   (SELECT 1 FROM owner_removals WHERE family_uid=? AND restored_at IS NULL) THEN 'outlook' ELSE json_extract('{}','outlook-owner-removal') END,
   'microsoft','pending','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind('outlook:'+id));
  if(removed)return {checkpoint:true,complete:false,nextCursor:encode(next),guards:[...guards,receipt(false,next.attachmentsOmitted)]};
  await markOutlookFiles(env,envelope);
  next.attachmentsOmitted ||= envelope.metadata?.attachments_omitted===true;
  envelope=restampFirstPartySourceProvenance(sanitizeEnvelope(envelope),{textSource:'native',textReliable:true});
  if(scanEnvelope(envelope).shouldRefuse)envelope=outlookMailNotKept(change.id,'something in it looks like a password or a key',envelope);
  // Reserve a chunk only when restoring a status alongside the mail.
  const status=!change.removed&&await env.DB.prepare("SELECT 1 AS present FROM documents WHERE source='outlook' AND source_id=? AND deleted_at IS NULL").bind('status:'+id).first();
  envelope=restampFirstPartySourceProvenance(shortenOutlookMail(envelope,chunkGeometry(env),status?19:20),{textSource:'native',textReliable:true});
  const digest=await hash(JSON.stringify(envelope));
  const prepared=await prepareD1RefreshDocument(env,envelope,{digest,observedAt:c.pending.observedAt});
  const statements=[...(prepared.atomic_statements??[])];let chunks=prepared.chunks??0,textBytes=new TextEncoder().encode(envelope.content).length;
  if(status){const active=await statusEnvelope(change.id,'active');const p=await prepareD1RefreshDocument(env,active,{digest:await hash(digest+':active'),observedAt:c.pending.observedAt});
   statements.push(...(p.atomic_statements??[]));chunks+=p.chunks??0;textBytes+=new TextEncoder().encode(active.content).length;
  }
  if(!statements.length)return {checkpoint:true,complete:false,nextCursor:encode(next),guards:[...guards,receipt(false,next.attachmentsOmitted)]};
  return {complete:false,nextCursor:encode(next),guards,item:{id:envelope.source_id,revision:String(next.sequence)+':'+digest,
   order:next.sequence,payloadHash:await preparedPayloadDigest(statements),textBytes,chunks,statements:statements.slice(0,1),debt:[...statements.slice(1),receipt(false,next.attachmentsOmitted)]}};
 }};
}
