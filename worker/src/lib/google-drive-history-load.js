import {legacyHistoryProgress} from './google-history-load.js';
import {gmailAuthority} from './gmail-refresh.js';
import {gmailDigest} from './gmail-refresh-protocol.js';
import {readGoogleCloudToken,googleCloudAccessToken} from './google-consent.js';
import {readFile} from './cloud-drive-reader.js';
import {createDriveHistoryReader} from './drive-history-reader.js';
import {createDriveHistoryAdapter,driveHistoryAuthority} from './drive-history.js';
import {DRIVE_HISTORY_FORMAT,DRIVE_HISTORY_BRIDGE,DRIVE_ORIGINS,driveHistoryError,driveId,reviewedDriveScope,initialDriveHistoryCursor,parseDriveHistoryCursor,resolvedDriveRoots} from './drive-history-protocol.js';
import {sourceState,enrollRefreshSources,saveRefreshState,acquireSource,completeUnit,releaseSource} from './refresh-store.js';
import {prepare} from './commit-boundary.js';
import {activeChunkSql} from './retained-ingest.js';
import {normalizeLocalDriveScope,sameDriveScope} from './drive-source-scope.js';
const guard=(sql,...args)=>prepare(`INSERT INTO refresh_run_lock(id) VALUES(CASE WHEN ${sql} THEN 1 ELSE json_extract('{}','refresh-fence') END) ON CONFLICT(id) DO NOTHING`).bind(...args);
// Delay importing the budget until execution: refresh-runner registers Drive.
async function budgetFor(options={}) {const {createRefreshBudget}=await import('./refresh-runner.js');return createRefreshBudget(options);}
export function cloudDriveHistoryReader(env,row,{now=Date.now,readToken}={}) {
 const b=JSON.parse(row.binding);
 const token=readToken??(async({budget})=>{
 const acquired=await googleCloudAccessToken(env,{expectedStateHash:b.consent,transport:(url,opts)=>budget.request(url,opts,{metadata:true})});
 if(acquired.code)throw Object.assign(driveHistoryError(),{retryAfter:acquired.retryAfter});
 const value=await readGoogleCloudToken(env);if(value?.consent_state!==b.consent||value.access_token!==acquired.accessToken)throw driveHistoryError();return value;
 });
 return createDriveHistoryReader({now,readToken:token,extract:async(file,{scope,rootId,budget})=>{
 const roots=resolvedDriveRoots(scope,rootId);if(scope.include_my_drive_root_files&&!roots.includes(rootId))roots.push(rootId);
 let retryHint=null;
 const r=await readFile(file.id,{approvedFolderIds:roots,excludedFileIds:scope.exclude_file_ids,sourceName:row.source},
 {now,readGoogleCloudToken:()=>token({budget}),transport:async(url,opts)=>{retryHint=null;const response=await budget.request(url,opts,{metadata:!new URL(url).searchParams.has('alt')&&!new URL(url).pathname.endsWith('/export')});if(!response.ok)retryHint=response.headers.get('Retry-After');return response;}});
 if(r.code)throw Object.assign(driveHistoryError(),{retryAfter:r.retryAfter??retryHint});return r;
 }});
}
export async function startDriveHistory(env,{source,accountId,scope:input,writersQuiescent,reconcileExisting=false,localDrivePolicy}) {
 if(env.CLOUD_GOOGLE_ENABLED!=='1'||source!=='drive'||writersQuiescent!==true||!driveId(accountId)||typeof reconcileExisting!=='boolean')throw driveHistoryError();
 const scope=reviewedDriveScope(input),current=await gmailAuthority(env),binding=JSON.stringify({v:1,source,installation:current.installation,consent:current.state_hash,account:await gmailDigest(accountId),scope});
 if(current.drive_account_id!==accountId || !Number.isSafeInteger(current.grant_generation) || current.grant_generation<1)throw driveHistoryError();
 const existing=await sourceState(env,source);
 if(existing) {
 if(existing.binding!==binding||!await env.DB.prepare('SELECT 1 present FROM refresh_history_loads WHERE source=? AND binding=?').bind(source,binding).first())throw driveHistoryError();
 return driveHistoryProgress(env,source);
 }
 const saved=await env.DB.prepare("SELECT kind,status,sync_cursor,scope,stale_reason FROM sources WHERE name='drive'").first();
 const adopting=saved?.scope===null && reconcileExisting;
 // Compare the original proof to the laptop record, then fence both that
 // snapshot and the independently authenticated cloud generation at commit.
 const account=(!saved || reconcileExisting) ? await env.DB.prepare("SELECT account_id,grant_generation FROM drive_source_accounts WHERE source='drive'").first() : null;
 if(account && (account.account_id!==accountId || !Number.isSafeInteger(account.grant_generation) ||
 account.grant_generation<1 || account.grant_generation>current.grant_generation))throw driveHistoryError();
 if(adopting) {
 const proof=normalizeLocalDriveScope(localDrivePolicy);
 if(proof.account_id!==accountId ||
 account?.grant_generation!==proof.grant_generation || !sameDriveScope(proof.scope,scope))throw driveHistoryError();
 }
 if(saved&&(saved.kind!=='drive'||!adopting&&!sameDriveScope(saved.scope,scope)||!reconcileExisting&&(saved.status!=='pending'||saved.sync_cursor!==null||saved.stale_reason!==null)))throw driveHistoryError();
 const guards=[guard(`NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source='drive') AND (?1 OR NOT EXISTS(SELECT 1 FROM documents WHERE source='drive'))
 AND ((?3 IS NULL AND NOT EXISTS(SELECT 1 FROM sources WHERE name='drive')) OR EXISTS(SELECT 1 FROM sources WHERE name='drive' AND kind='drive' AND scope IS ?2 AND status IS ?3 AND sync_cursor IS ?4 AND stale_reason IS ?5))
 AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=?6 AND installed_at=?7)
 AND EXISTS(SELECT 1 FROM google_cloud_connections WHERE tenant_id='primary' AND state_hash=?8 AND token_sealed IS NOT NULL AND scopes=?9 AND client_id=?10 AND redirect_uri=?11
 AND drive_account_id=?12 AND grant_generation=?13)
 AND ((?14 IS NULL AND NOT EXISTS(SELECT 1 FROM drive_source_accounts WHERE source='drive'))
   OR EXISTS(SELECT 1 FROM drive_source_accounts WHERE source='drive' AND account_id=?12 AND grant_generation=COALESCE(?14,?13)))`,
 Number(reconcileExisting),saved?.scope??null,saved?.status??null,saved?.sync_cursor??null,saved?.stale_reason??null,current.client_slug,current.installed_at,current.state_hash,current.scopes,env.GOOGLE_CLIENT_ID,env.GOOGLE_OAUTH_REDIRECT_URI,accountId,current.grant_generation,account?.grant_generation??null),
 prepare(`INSERT INTO sources(name,kind,status,created_at,scope,stale_reason) VALUES('drive','drive','error',strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'),?,'DRIVE_CHECKPOINT_PENDING')
 ON CONFLICT(name) DO UPDATE SET status='error',stale_reason='DRIVE_CHECKPOINT_PENDING',scope=excluded.scope`).bind(JSON.stringify(scope))];
 await enrollRefreshSources(env,[{source,kind:'drive',binding,cursorFormat:DRIVE_HISTORY_FORMAT,bridgeVersion:DRIVE_HISTORY_BRIDGE,cursor:initialDriveHistoryCursor(),mode:'laptop'}],guards,[],
 [prepare("INSERT INTO drive_source_accounts(source,account_id,grant_generation) VALUES('drive',?,?) ON CONFLICT(source) DO UPDATE SET grant_generation=excluded.grant_generation").bind(accountId,current.grant_generation),
 prepare("INSERT INTO refresh_history_loads(source,job_id,binding,started_at) VALUES('drive',?,?,?)").bind(crypto.randomUUID(),binding,Date.now()),
 prepare("INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) SELECT 'drive',source_id,0,'blocked','DRIVE_HISTORY_RECONCILE_PENDING' FROM documents WHERE source='drive' AND deleted_at IS NULL GROUP BY source_id")]);
 return driveHistoryProgress(env,source);
}
export async function driveHistoryProgress(env,source='drive') {
 const row=await sourceState(env,source),job=await env.DB.prepare('SELECT * FROM refresh_history_loads WHERE source=?').bind(source).first();
 if(!job){const legacy=legacyHistoryProgress(row,source);if(legacy)return legacy;}
 if(!row||!job)throw driveHistoryError();
 const c=parseDriveHistoryCursor(row.cursor);
 const counts=await env.DB.prepare(`SELECT count(*) inventoried,COALESCE(sum(state='loaded'),0) loaded,COALESCE(sum(state='pending'),0) pending,
 COALESCE(sum(state='blocked'),0) blocked,COALESCE(sum(state='excluded'),0) excluded,COALESCE(sum(epoch<>?),0) unreconciled FROM refresh_history_items WHERE source=?`).bind(c.epoch,source).first();
 const index=await env.DB.prepare("SELECT vector_projection_status status,(SELECT count(*) FROM vector_outbox) pending FROM install_state WHERE id=1").first();
 const phase=c.phase!=='ready'?c.phase:counts.blocked||counts.pending||counts.unreconciled?'coverage_pending':index?.status!=='verified'||index.pending?'indexing':row.next_attempt_at>row.progress_now?'retry':row.mode==='cloud'?'cloud':'ready';
 return {code:'history',source,phase,...counts,indexPending:index?.pending??null,indexVerified:index?.status==='verified',inventoryComplete:job.baseline_done===1,catchupComplete:job.catchup_done===1,retryAt:row.next_attempt_at,mode:row.mode,generation:row.generation};
}
export async function promoteDriveHistory(env,source,expected) {
 if(env.CLOUD_GOOGLE_ENABLED!=='1'||source!=='drive'||!expected)throw driveHistoryError();
 const row=await sourceState(env,source),job=await env.DB.prepare("SELECT * FROM refresh_history_loads WHERE source='drive'").first();if(!row||!job||expected.source!==source||expected.binding!==job.binding)throw driveHistoryError();
 const {b,scope,guard:authorization}=await driveHistoryAuthority(env,row);
 const receipt=()=>({code:'promoted',source,mode:'cloud',binding:job.binding,generation:job.promoted_generation,cursor:job.cloud_cursor,cursorFormat:DRIVE_HISTORY_FORMAT,bridgeVersion:DRIVE_HISTORY_BRIDGE});
 if(job.promoted_generation!==null) {
 if(expected.cursor!==job.promote_cursor||expected.generation!==job.promote_from_generation||row.mode!=='cloud'||row.generation<job.promoted_generation)throw driveHistoryError();return receipt();
 }
 if(row.mode!=='laptop'||row.cursor_format!==DRIVE_HISTORY_FORMAT||row.bridge_version!==DRIVE_HISTORY_BRIDGE||row.binding!==expected.binding||row.generation!==expected.generation||row.cursor!==expected.cursor||row.expires_at>row.progress_now||(await driveHistoryProgress(env)).phase!=='ready')throw driveHistoryError();
 const budget=await budgetFor(),sb=budget.source(DRIVE_ORIGINS),reader=cloudDriveHistoryReader(env,row),c=parseDriveHistoryCursor(row.cursor);let page;
 try {
 if(await gmailDigest(await reader.account(sb))!==b.account)throw driveHistoryError();
 if((scope.root_folder_ids.includes('root')||scope.include_my_drive_root_files) && await reader.resolveRoot(sb)!==c.rootId)throw driveHistoryError();
 page=await reader({operation:'changes',cursor:c,scope,budget:sb});
 } catch(error) {
 if(error.code==='DRIVE_HISTORY_PENDING'&&!error.status&&!error.retryAfter)throw error;
 const owned=await acquireSource(env,row,'laptop');if(!owned)throw driveHistoryError();
 const n=Date.now(),v=error.retryAfter,delay=/^\d+$/.test(v??'')?Number(v)*1000:Date.parse(v)-n;
 await releaseSource(env,owned,{failed:true,retryAt:Math.min(Number.MAX_SAFE_INTEGER,Math.ceil(n+Math.max(5000,Number.isFinite(delay)?delay:300000)))});return driveHistoryProgress(env);
 } finally {budget.close();}
 if(page.changes.length||!page.terminal) {
 const owned=await acquireSource(env,row,'laptop');if(!owned)throw driveHistoryError();let failed=true;
 try {const unit=await createDriveHistoryAdapter({env,row:owned}).fromLaptop({from:owned.cursor,type:'catchup'},{cursor:owned.cursor});await completeUnit(env,owned,{...unit,cursor:owned.cursor});failed=false;}
 finally{await releaseSource(env,owned,{failed});}return driveHistoryProgress(env);
 }
 const cloudCursor=JSON.stringify({...c,feed:page.next,sequence:c.sequence+1});parseDriveHistoryCursor(cloudCursor);
 // An expired laptop lease may remain after a process exit. Its generation
 // cannot write after this guarded promotion replaces the lease.
 await saveRefreshState(env,[guard(`EXISTS(SELECT 1 FROM refresh_sources WHERE source='drive' AND binding=?1 AND cursor=?2 AND generation=?3 AND mode='laptop'
 AND expires_at<=CAST(unixepoch('subsec')*1000 AS INTEGER) AND next_attempt_at<=CAST(unixepoch('subsec')*1000 AS INTEGER))
 AND EXISTS(SELECT 1 FROM refresh_history_loads WHERE source='drive' AND baseline_done=1 AND catchup_done=1 AND promoted_generation IS NULL)
 AND NOT EXISTS(SELECT 1 FROM refresh_history_items WHERE source='drive' AND (state IN ('pending','blocked') OR epoch<>?4))
 AND NOT EXISTS(SELECT 1 FROM refresh_history_items h WHERE h.source='drive' AND h.state='loaded' AND NOT EXISTS(
 SELECT 1 FROM documents d WHERE d.source='drive' AND d.source_id=h.item_id AND d.content_hash=h.content_hash AND d.deleted_at IS NULL AND h.expected_chunks>0
 AND h.expected_chunks=(SELECT count(*) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
 AND 0=(SELECT min(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
 AND h.expected_chunks-1=(SELECT max(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})))
 AND NOT EXISTS(SELECT 1 FROM vector_outbox) AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND vector_projection_status='verified')`,row.binding,row.cursor,row.generation,c.epoch),
 prepare('INSERT INTO refresh_commit_guard VALUES(?,?,?)').bind(source,row.generation,'history-promote'),
 prepare("UPDATE refresh_sources SET lease_id='history-promote',lease_actor='laptop',expires_at=CAST(unixepoch('subsec')*1000 AS INTEGER)+150000 WHERE source='drive'"),
 authorization,
 prepare("UPDATE sources SET status='ready',stale_reason=NULL,sync_cursor=?,last_complete_sweep_at=strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'),last_ingest_at=strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch') WHERE name='drive'").bind(page.next),
 prepare(`UPDATE refresh_sources SET mode='cloud',generation=generation+1,cursor=?,lease_id=NULL,lease_actor=NULL,expires_at=0,attempts=0,next_attempt_at=0,next_cloud_at=0,outcome='promoted' WHERE source='drive'`).bind(cloudCursor),
 prepare("UPDATE refresh_history_loads SET promote_cursor=?,promote_from_generation=?,promoted_generation=?,cloud_cursor=? WHERE source='drive'").bind(row.cursor,row.generation,row.generation+1,cloudCursor),
 prepare("DELETE FROM refresh_commit_guard WHERE source='drive'")]);
 const done=await sourceState(env,source),saved=await env.DB.prepare("SELECT * FROM refresh_history_loads WHERE source='drive'").first();
 if(done.mode!=='cloud'||done.generation!==row.generation+1||done.cursor!==cloudCursor||saved.promoted_generation!==done.generation)throw driveHistoryError();Object.assign(job,saved);return receipt();
}
