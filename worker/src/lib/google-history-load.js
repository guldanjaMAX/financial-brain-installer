import { readMailboxProfile, listChangePage } from './cloud-gmail-reader.js';
import { gmailDigest } from './gmail-refresh-protocol.js';
import { activeChunkSql } from './retained-ingest.js';
import { gmailRefreshBinding, gmailAuthority, authorizationGuard } from './gmail-refresh.js';
import { gmailRefreshError, GMAIL_CURSOR_FORMAT, GMAIL_BRIDGE_VERSION } from './gmail-refresh-protocol.js';
import { HISTORY_CURSOR_FORMAT, HISTORY_BRIDGE_VERSION, initialHistoryCursor, parseHistoryCursor, cloudCursorFromHistory } from './gmail-history-protocol.js';
import { createGmailHistoryAdapter } from './gmail-history.js';
import { sourceState, enrollRefreshSources, saveRefreshState, acquireSource, completeUnit, releaseSource } from './refresh-store.js';
import { prepare } from './commit-boundary.js';
import {gmailAttachmentFamilyCurrentSql} from './gmail-attachment-state.js';
import {GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED,googlePendingSql,gmailPendingSql,gmailUnreadSql} from './google-content-debt.js';
const guard=(sql,...args)=>prepare(`INSERT INTO refresh_run_lock(id) VALUES(CASE WHEN ${sql}
  THEN 1 ELSE json_extract('{}','refresh-fence') END) ON CONFLICT(id) DO NOTHING`).bind(...args);
export async function startGmailHistory(env,{source,mailbox,since=null,writersQuiescent}) {
  if(env.CLOUD_GOOGLE_ENABLED!=='1' || source!=='gmail' || writersQuiescent!==true)throw gmailRefreshError();
  const binding=await gmailRefreshBinding(env,{source,mailbox,since}),existing=await sourceState(env,source);
  if(existing) {
    if(existing.binding!==binding || !await env.DB.prepare('SELECT 1 present FROM refresh_history_loads WHERE source=? AND binding=?').bind(source,binding).first())throw gmailRefreshError();
    return historyLoadProgress(env,source);
  }
  const current=await gmailAuthority(env);
  const registered=await env.DB.prepare('SELECT kind,status,sync_cursor,scope,stale_reason FROM sources WHERE name=?').bind(source).first();
  if(registered && (registered.kind!=='gmail' || registered.status!=='pending' || registered.sync_cursor!==null || registered.stale_reason!==null ||
    registered.scope!==null && registered.scope!==JSON.stringify({since}) || registered.scope===null && since!==null))throw gmailRefreshError();
  const guards=[guard(`NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source=?) AND NOT EXISTS(SELECT 1 FROM documents WHERE source=?)
    AND (NOT EXISTS(SELECT 1 FROM sources WHERE name=?3) OR EXISTS(SELECT 1 FROM sources WHERE name=?3
      AND kind='gmail' AND status='pending' AND sync_cursor IS NULL AND stale_reason IS NULL AND scope IS ?4))`,source,source,source,registered?.scope??null)];
  // This source insertion runs before managed enrollment creates the D1 fence.
  guards.push(prepare(`INSERT INTO sources(name,kind,status,created_at,scope,stale_reason) VALUES(?,'gmail','error',
    strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'),?,'GMAIL_HISTORY_PENDING') ON CONFLICT(name) DO UPDATE SET status='error',stale_reason='GMAIL_HISTORY_PENDING',scope=excluded.scope`).bind(source,JSON.stringify({since})));
  guards.push(authorizationGuard(env,{source,mode:'cloud'},current));
  await enrollRefreshSources(env,[{source,kind:'gmail',binding,cursorFormat:HISTORY_CURSOR_FORMAT,bridgeVersion:HISTORY_BRIDGE_VERSION,
    cursor:initialHistoryCursor(),mode:'laptop'}],guards,[],[prepare('INSERT INTO refresh_history_loads(source,job_id,binding,started_at) VALUES(?,?,?,?)').bind(source,crypto.randomUUID(),binding,Date.now())]);
  return historyLoadProgress(env,source);
}
// A managed daily source predating history jobs retains its existing owner.
// This is not a baseline or promotion receipt and carries no coverage counts.
export function legacyHistoryProgress(row,source) {
  const known=row && row.source===source && row.kind===source && ['cloud','laptop'].includes(row.mode) &&
    (source==='gmail' && row.cursor_format===GMAIL_CURSOR_FORMAT && row.bridge_version===GMAIL_BRIDGE_VERSION ||
     source==='drive' && row.cursor_format==='drive-refresh-v1' && row.bridge_version==='drive-refresh-v1');
  return known?{code:'history',source,phase:'not_history',legacyManaged:true,mode:row.mode,generation:row.generation,retryAt:row.next_attempt_at}:null;
}
export async function historyLoadProgress(env,source) {
  const row=await sourceState(env,source),job=await env.DB.prepare('SELECT * FROM refresh_history_loads WHERE source=?').bind(source).first();
  if(!job) {const legacy=legacyHistoryProgress(row,source);if(legacy)return legacy;}
  if(!row || !job)throw gmailRefreshError();
  const c=row.cursor_format===HISTORY_CURSOR_FORMAT?parseHistoryCursor(row.cursor):null;
  const counts=await env.DB.prepare(`SELECT count(*) inventoried,COALESCE(sum(state='loaded'),0) loaded,
    COALESCE(sum(state='pending'),0) pending,COALESCE(sum(state='blocked'),0) blocked,
    COALESCE(sum(state='blocked' AND obligation=?3),0) accounted_attachment_skips,
    COALESCE(sum(state='excluded'),0) excluded,COALESCE(sum(?2>0 AND epoch<>?2),0) unreconciled
    FROM refresh_history_items WHERE source=?1`).bind(source,c?.epoch??0,GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED).first();
  const index=await env.DB.prepare("SELECT vector_projection_status status,(SELECT count(*) FROM vector_outbox) pending FROM install_state WHERE id=1").first();
  const phase=job.promoted_generation!==null?(row.mode==='cloud'?'cloud':'returned'):c.phase!=='ready'?c.phase:
    counts.blocked>counts.accounted_attachment_skips || counts.pending || counts.unreconciled?'coverage_pending':index?.status!=='verified' || index.pending>0?'indexing':row.next_attempt_at>row.progress_now?'retry':'ready';
  return {code:'history',source,phase,...counts,indexPending:index?.pending??null,indexVerified:index?.status==='verified',
    inventoryComplete:job.baseline_done===1,catchupComplete:job.catchup_done===1,
    retryAt:row.next_attempt_at,mode:row.mode,generation:row.generation};
}
async function reopenHistory(env,row,type) {
  const owned=await acquireSource(env,row,'laptop');if(!owned)throw gmailRefreshError();
  let failed=true;
  try {
    const unit=await createGmailHistoryAdapter({env,row:owned}).fromLaptop({from:owned.cursor,type},{cursor:owned.cursor});
    await completeUnit(env,owned,{...unit,cursor:owned.cursor});failed=false;
  } finally {await releaseSource(env,owned,{failed});}
  return historyLoadProgress(env,row.source);
}
async function deferHistoryVerification(env,row,result) {
  const owned=await acquireSource(env,row,'laptop');if(!owned)throw gmailRefreshError();
  const now=Date.now(),value=result.retryAfter;
  const delay=typeof value==='string' && /^\d+$/.test(value)?Number(value)*1000:Date.parse(value)-now;
  const retryAt=Math.min(Number.MAX_SAFE_INTEGER,Math.ceil(now+Math.max(5000,Number.isFinite(delay)?delay:300000)));
  await releaseSource(env,owned,{failed:true,retryAt});return historyLoadProgress(env,row.source);
}
export async function promoteGmailHistory(env,source,expected) {
  if(env.CLOUD_GOOGLE_ENABLED!=='1' || source!=='gmail' || !expected)throw gmailRefreshError();
  const row=await sourceState(env,source),job=await env.DB.prepare('SELECT * FROM refresh_history_loads WHERE source=?').bind(source).first();
  if(!row || !job || expected.source!==source || expected.binding!==job.binding)throw gmailRefreshError();
  const current=await gmailAuthority(env),bound=JSON.parse(job.binding);
  if(bound.installation!==current.installation || bound.consent!==current.state_hash)throw gmailRefreshError();
  const receipt=()=>({code:'promoted',source,mode:'cloud',binding:job.binding,generation:job.promoted_generation,cursor:job.cloud_cursor,
    cursorFormat:GMAIL_CURSOR_FORMAT,bridgeVersion:GMAIL_BRIDGE_VERSION});
  if(job.promoted_generation!==null) {
    if(expected.cursor!==job.promote_cursor || expected.generation!==job.promote_from_generation || row.mode!=='cloud' || row.generation<job.promoted_generation)throw gmailRefreshError();
    return receipt();
  }
  if(row.mode!=='laptop' || row.cursor_format!==HISTORY_CURSOR_FORMAT || row.bridge_version!==HISTORY_BRIDGE_VERSION ||
    row.binding!==expected.binding || row.generation!==expected.generation || row.cursor!==expected.cursor)throw gmailRefreshError();
  const c=parseHistoryCursor(row.cursor);let cloudCursor=cloudCursorFromHistory(row.cursor);
  if((await historyLoadProgress(env,source)).phase!=='ready' || row.expires_at>row.progress_now)throw gmailRefreshError();
  let retryHint=null;
  const transport=async(...args)=>{retryHint=null;const response=await globalThis.fetch(...args);if(!response.ok)retryHint=response.headers.get('Retry-After');return response;};
  const deps={env,expectedConsent:bound.consent,transport};
  const profile=await readMailboxProfile(deps);
  if(profile.code)return deferHistoryVerification(env,row,{...profile,retryAfter:profile.retryAfter??retryHint});
  if(await gmailDigest(profile.mailbox)!==bound.mailbox)throw gmailRefreshError();
  const page=await listChangePage({cursor:c.history,pageSize:100},deps);
  if(page.code==='CursorExpired')return reopenHistory(env,row,'expired');
  if(page.code && page.reason==='history_page_fanout')return reopenHistory(env,row,'catchup');
  if(page.code)return deferHistoryVerification(env,row,{...page,retryAfter:page.retryAfter??retryHint});
  if(page.messageIds.length || page.nextPageToken!==null)return reopenHistory(env,row,'catchup');
  if(BigInt(page.nextCursor)<BigInt(profile.historyId))return deferHistoryVerification(env,row,{});
  cloudCursor=JSON.stringify({...JSON.parse(cloudCursor),history:page.nextCursor});
  // This read proves only the separately authorized cloud account. Its current
  // profile marker MUST NOT replace the baseline's covered history checkpoint.
  // Only an empty, complete history page can extend that checkpoint here;
  // changed or expired history reopens a fenced PC job and leaves coverage missing.
  await saveRefreshState(env,[guard(`EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND binding=? AND cursor=? AND generation=?
      AND mode='laptop' AND expires_at<=CAST(unixepoch('subsec')*1000 AS INTEGER)
      AND next_attempt_at<=CAST(unixepoch('subsec')*1000 AS INTEGER))
    AND EXISTS(SELECT 1 FROM refresh_history_loads WHERE source=? AND baseline_done=1 AND catchup_done=1 AND promoted_generation IS NULL)
    AND NOT EXISTS(SELECT 1 FROM refresh_history_items WHERE source=? AND (state='pending' OR epoch<>?
      OR state='blocked' AND COALESCE(obligation,'')<>?))
    AND NOT EXISTS(SELECT 1 FROM refresh_history_items h WHERE h.source=? AND h.state IN ('loaded','blocked') AND NOT EXISTS(
      SELECT 1 FROM documents d WHERE d.source=h.source AND d.source_id=h.item_id AND d.content_hash=h.content_hash AND d.deleted_at IS NULL
      AND h.expected_chunks>0 AND h.expected_chunks=(SELECT count(*) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
      AND 0=(SELECT min(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
      AND h.expected_chunks-1=(SELECT max(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
      AND ${gmailAttachmentFamilyCurrentSql('d',{allowSkipped:true})}))
    AND NOT EXISTS(SELECT 1 FROM vector_outbox)
    AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND vector_projection_status='verified')
    AND EXISTS(SELECT 1 FROM sources WHERE name='gmail' AND kind='gmail' AND stale_reason='GMAIL_HISTORY_PENDING' AND scope=?)
    AND EXISTS(SELECT 1 FROM google_cloud_connections WHERE tenant_id='primary' AND state_hash=? AND token_sealed IS NOT NULL
      AND scopes=? AND client_id=? AND redirect_uri=?)
    AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)`,source,row.binding,row.cursor,row.generation,
      source,source,c.epoch,GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED,source,JSON.stringify({since:bound.since}),bound.consent,current.scopes,env.GOOGLE_CLIENT_ID,env.GOOGLE_OAUTH_REDIRECT_URI,current.client_slug,current.installed_at),
    prepare(`INSERT INTO refresh_commit_guard VALUES(?,?,?)`).bind(source,row.generation,'history-promote'),
    // The canonical status needs the same valid lease capability as item writes.
    prepare("UPDATE refresh_sources SET lease_id='history-promote',lease_actor='laptop',expires_at=CAST(unixepoch('subsec')*1000 AS INTEGER)+150000 WHERE source=?").bind(source),
    prepare(`UPDATE sources SET status=CASE WHEN ${gmailPendingSql('?2')}>0 THEN 'pending' ELSE 'ready' END,
      stale_reason=CASE WHEN ${gmailPendingSql('?2')}>0 THEN 'GOOGLE_CONTENT_PENDING' END,sync_cursor=?1,
      last_complete_sweep_at=CASE WHEN ${googlePendingSql('?2')}=0 THEN strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch') ELSE last_complete_sweep_at END,
      cursor_updated_at=strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'),
      last_ingest_at=CASE WHEN ${gmailPendingSql('?2')}=0 THEN strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch') ELSE last_ingest_at END
      WHERE name=?2 AND kind='gmail' AND stale_reason='GMAIL_HISTORY_PENDING'`).bind(page.nextCursor,source),
    prepare(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,provider_check_complete,
      files_seen,docs_added,docs_refused,docs_failed,metrics_version,refusal_reason)
      SELECT ?1,?2,'sweep',?3,CAST(unixepoch('subsec')*1000 AS INTEGER),COALESCE(sum(state='blocked'),0)=0,1,count(*),
        COALESCE(sum(state='loaded' OR state='blocked' AND obligation=?4),0),0,${gmailPendingSql('?2')},1,${gmailUnreadSql('?2')}
      FROM refresh_history_items WHERE source=?2`).bind('gmail-history:'+job.job_id,source,job.started_at,GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED),
    prepare(`UPDATE refresh_sources SET mode='cloud',generation=generation+1,cursor=?,cursor_format=?,bridge_version=?,
      lease_id=NULL,lease_actor=NULL,expires_at=0,attempts=0,next_attempt_at=0,next_cloud_at=0,outcome='promoted' WHERE source=?`)
      .bind(cloudCursor,GMAIL_CURSOR_FORMAT,GMAIL_BRIDGE_VERSION,source),
    prepare(`UPDATE refresh_history_loads SET promote_cursor=?,promote_from_generation=?,promoted_generation=?,cloud_cursor=? WHERE source=?`)
      .bind(row.cursor,row.generation,row.generation+1,cloudCursor,source),
    prepare('DELETE FROM refresh_commit_guard WHERE source=?').bind(source)]);
  const saved=await sourceState(env,source),done=await env.DB.prepare('SELECT * FROM refresh_history_loads WHERE source=?').bind(source).first();
  if(saved.mode!=='cloud' || saved.generation!==row.generation+1 || saved.cursor!==cloudCursor || done.promoted_generation!==saved.generation)throw gmailRefreshError();
  Object.assign(job,done);return receipt();
}
