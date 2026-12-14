import { driveContentObligation } from './google-content-debt.js';
import {prepare,preparedPayloadDigest} from './commit-boundary.js';
import {prepareD1RefreshDocument,expectedD1ContentHash,chunkText,chunkGeometry} from './store.js';
import {activeChunkSql} from './retained-ingest.js';
import {sanitizeEnvelope,scanEnvelope} from './secret-scan.js';
import {restampFirstPartySourceProvenance} from './provenance-receipt.js';
import {gmailAuthority,installationAuthority} from './gmail-refresh.js';
import {gmailDigest} from './gmail-refresh-protocol.js';
import {DRIVE_HISTORY_FORMAT,DRIVE_HISTORY_BRIDGE,DRIVE_FOLDER,driveId,driveToken,driveHistoryError,reviewedDriveScope,driveRootsToWalk,parseDriveHistoryCursor,validateDriveProof} from './drive-history-protocol.js';
const enc=JSON.stringify;
const guard=(sql,...args)=>prepare(`INSERT INTO sources(name,kind,status,created_at) VALUES(CASE WHEN ${sql} THEN 'drive' ELSE json_extract('{}','refresh-fence') END,'drive','error','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(...args);
export {guard as driveHistoryGuard};
export async function driveHistoryAuthority(env,row) {
 const b=JSON.parse(row.binding),current=await gmailAuthority(env),scope=reviewedDriveScope(b.scope);
 if(b.v!==1 || b.source!=='drive' || row.source!=='drive' || row.kind!=='drive' || b.installation!==current.installation || b.consent!==current.state_hash ||
 !driveId(current.drive_account_id) || b.account!==await gmailDigest(current.drive_account_id) ||
 !Number.isSafeInteger(current.grant_generation) || current.grant_generation<1 || JSON.stringify(scope)!==JSON.stringify(b.scope))throw driveHistoryError();
 const familyIndex=await env.DB.prepare('SELECT complete FROM document_family_index_state WHERE id=1').first();if(familyIndex?.complete!==1)throw driveHistoryError();
 const saved=await env.DB.prepare("SELECT scope FROM sources WHERE name='drive' AND kind='drive'").first();if(saved?.scope!==enc(scope))throw driveHistoryError();
 return {b,scope,current,guard:guard(`EXISTS(SELECT 1 FROM sources WHERE name='drive' AND kind='drive' AND scope=?)
 AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)
 AND EXISTS(SELECT 1 FROM drive_source_accounts WHERE source='drive' AND account_id=? AND grant_generation=?)
 AND EXISTS(SELECT 1 FROM google_cloud_connections WHERE tenant_id='primary' AND state_hash=? AND token_sealed IS NOT NULL AND scopes=? AND client_id=? AND redirect_uri=? AND drive_account_id=? AND grant_generation=?)`,
 enc(scope),current.client_slug,current.installed_at,current.drive_account_id,current.grant_generation,b.consent,current.scopes,
 env.GOOGLE_CLIENT_ID,env.GOOGLE_OAUTH_REDIRECT_URI,current.drive_account_id,current.grant_generation)};
}
async function laptopAuthority(env,row) {
 // A laptop lease alone is insufficient. Require the prior promotion or
 // the explicit return of this exact unfinished job, including at commit.
 const returned=`EXISTS(SELECT 1 FROM refresh_history_pages WHERE source='drive'
   AND epoch=0 AND phase='drive-laptop-return' AND page_key=h.job_id)`;
 const job=row.mode==='laptop' && await env.DB.prepare(`SELECT binding,job_id,promoted_generation,
   ${returned} AS returned FROM refresh_history_loads h WHERE source='drive'`).first();
 const local=job?.promoted_generation===null && job.returned===1;
 if(!job || job.binding!==row.binding || !local && (!Number.isSafeInteger(job.promoted_generation) || job.promoted_generation<1))return driveHistoryAuthority(env,row);
 const b=JSON.parse(row.binding),scope=reviewedDriveScope(b.scope),current=await installationAuthority(env);
 const identity=await env.DB.prepare("SELECT account_id,grant_generation FROM drive_source_accounts WHERE source='drive'").first();
 if(b.v!==1 || b.source!=='drive' || row.source!=='drive' || row.kind!=='drive' || b.installation!==current.installation ||
   !driveId(identity?.account_id) || b.account!==await gmailDigest(identity.account_id) ||
   !Number.isSafeInteger(identity.grant_generation) || identity.grant_generation<1 || JSON.stringify(scope)!==JSON.stringify(b.scope))throw driveHistoryError();
 const familyIndex=await env.DB.prepare('SELECT complete FROM document_family_index_state WHERE id=1').first();
 const saved=await env.DB.prepare("SELECT scope FROM sources WHERE name='drive' AND kind='drive'").first();
 if(familyIndex?.complete!==1 || saved?.scope!==enc(scope))throw driveHistoryError();
 return {scope,guard:guard(`EXISTS(SELECT 1 FROM sources WHERE name='drive' AND kind='drive' AND scope=?)
   AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=? AND installed_at=?)
   AND EXISTS(SELECT 1 FROM drive_source_accounts WHERE source='drive' AND account_id=? AND grant_generation=?)
   AND EXISTS(SELECT 1 FROM refresh_history_loads h WHERE source='drive' AND binding=? AND
     ${local?`job_id=? AND promoted_generation IS NULL AND ${returned}`:'promoted_generation=?'})`,
   enc(scope),current.client_slug,current.installed_at,identity.account_id,identity.grant_generation,row.binding,local?job.job_id:job.promoted_generation)};
}
export function createDriveHistoryAdapter({env,row,reader}) {
 async function build(p,state) {
 const {scope,guard:authorization}=await laptopAuthority(env,row);
 if(!p || p.from!==state.cursor || Object.keys(p).some(k=>!['from','type','result','id'].includes(k)))throw driveHistoryError();
 const c=parseDriveHistoryCursor(state.cursor),old=structuredClone(c);c.sequence++;
 const guards=[authorization],tail=[];let coverage;
 async function seed() {
 const folders=driveRootsToWalk(scope,c.rootId);c.folder=folders[0];c.phase='walk';c.pending=null;c.restart++;
 guards.push(prepare(`INSERT INTO refresh_history_pages(source,epoch,phase,page_key) SELECT 'drive',?1,'drive-folder',value FROM json_each(?2) WHERE 1 ON CONFLICT DO NOTHING`).bind(c.epoch,enc(folders.map(f=>enc([f.id,f.shallow])))));
 tail.push(prepare("UPDATE refresh_history_loads SET baseline_done=0,catchup_done=0 WHERE source='drive'"));
 // Prior exclusions with no canonical copy do not imply removal work. Every
 // retained loaded record must be seen and revalidated in the new epoch.
 tail.push(prepare(`UPDATE refresh_history_items SET epoch=? WHERE source='drive' AND state='excluded' AND NOT EXISTS(SELECT 1 FROM documents d WHERE d.source='drive' AND d.source_id=item_id AND d.deleted_at IS NULL)`).bind(c.epoch));
 }
 async function settle() {
 const pending=c.pending;if(!pending || pending.ids.length)return;
 c.pending=null;
 if(c.phase==='walk') {
 if(pending.next!==null){c.folder.page=pending.next;return;}
 const done=enc([c.folder.id,c.folder.shallow]);
 guards.push(prepare("DELETE FROM refresh_history_pages WHERE source='drive' AND epoch=? AND phase='drive-folder' AND page_key=?").bind(c.epoch,done));
 guards.push(prepare("INSERT INTO refresh_history_pages VALUES('drive',?,'drive-folder-done',?) ON CONFLICT DO NOTHING").bind(c.epoch,done));
 const q=await env.DB.prepare("SELECT page_key FROM refresh_history_pages WHERE source='drive' AND epoch=? AND phase='drive-folder' AND page_key<>? ORDER BY page_key LIMIT 1").bind(c.epoch,done).first();
 const candidates=[...(q?[JSON.parse(q.page_key)]:[]),...(p.type==='walk'?(p.result.files??[]).filter(f=>f.mimeType===DRIVE_FOLDER&&!old.folder.shallow&&!scope.exclude_file_ids.includes(f.id)).map(f=>[f.id,false]):[])];
 const available=[];
 for(const f of candidates) {
 if(f[0]===old.folder.id)continue;
 const seen=await env.DB.prepare("SELECT 1 n FROM refresh_history_pages WHERE source='drive' AND epoch=? AND phase='drive-folder-done' AND page_key=?").bind(c.epoch,enc(f)).first();
 if(!seen)available.push(f);
 }
 available.sort((a,b)=>enc(a).localeCompare(enc(b)));const f=available[0];
 c.folder=f?{id:f[0],shallow:f[1],page:null}:null;
 if(!f){c.phase='catchup';tail.push(prepare("UPDATE refresh_history_loads SET baseline_done=1 WHERE source='drive'"));}
 } else {
 c.feed=pending.next;
 if(pending.reconcile){c.epoch++;c.anchor=c.feed;await seed();}
 else if(pending.terminal){c.phase='ready';tail.push(prepare("UPDATE refresh_history_loads SET catchup_done=1 WHERE source='drive' AND baseline_done=1"));
 tail.push(prepare("UPDATE refresh_history_items SET state='blocked',obligation='DRIVE_HISTORY_RECONCILE_PENDING',epoch=? WHERE source='drive' AND epoch<>?").bind(c.epoch,c.epoch));}
 }
 }
 if(p.type==='anchor' && c.phase==='anchor') {
 if(!driveToken(p.result?.token) || p.result.rootId!==null&&!driveId(p.result.rootId))throw driveHistoryError();
 c.anchor=p.result.token;c.feed=p.result.token;c.rootId=p.result.rootId;await seed();
 } else if(p.type==='folder-unavailable' && c.phase==='walk' && !c.pending) {
 guards.push(prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation) VALUES('drive',?,?,'blocked','DRIVE_HISTORY_FOLDER_PENDING')
 ON CONFLICT(source,item_id) DO UPDATE SET epoch=excluded.epoch,state='blocked',obligation=excluded.obligation`).bind(c.folder.id,c.epoch));
 c.pending={ids:[],next:null,terminal:true,reconcile:false};
 } else if(p.type==='reset' && c.phase==='walk' && !c.pending && c.folder.page!==null) {
 c.folder.page=null;c.restart++;
 } else if(p.type==='catchup' && c.phase==='ready' && !c.pending) {
 c.phase='catchup';tail.push(prepare("UPDATE refresh_history_loads SET catchup_done=0 WHERE source='drive'"));
 } else if(p.type==='retry' && c.phase==='ready' && !c.pending) {
 const folderDebt=await env.DB.prepare("SELECT 1 n FROM refresh_history_items WHERE source='drive' AND state='blocked' AND obligation='DRIVE_HISTORY_FOLDER_PENDING' LIMIT 1").first();
 if(folderDebt){c.epoch++;c.anchor=c.feed;await seed();}
 else {
 const ids=(await env.DB.prepare("SELECT item_id FROM refresh_history_items WHERE source='drive' AND state='blocked' ORDER BY item_id LIMIT 50").all()).results.map(x=>x.item_id);
 if(!ids.length)throw driveHistoryError();c.phase='catchup';c.pending={ids,next:c.feed,terminal:false,reconcile:false};
 guards.push(prepare("UPDATE refresh_history_items SET state='pending',obligation=NULL WHERE source='drive' AND item_id IN (SELECT value FROM json_each(?))").bind(enc(ids)));
 }
 } else if(p.type==='walk' && c.phase==='walk' && !c.pending) {
 const r=p.result;if(!r || !Array.isArray(r.files)||r.files.length>50||r.next!==null&&!driveToken(r.next)||r.next!==null&&r.next===c.folder.page ||
 r.files.some(f=>!driveId(f?.id)||!Array.isArray(f.parents)||!f.parents.includes(c.folder.id)||f.trashed!==false||typeof f.mimeType!=='string') || new Set(r.files.map(f=>f.id)).size!==r.files.length)throw driveHistoryError();
 guards.push(prepare("UPDATE refresh_history_items SET state='excluded',obligation=NULL,epoch=? WHERE source='drive' AND item_id=? AND obligation='DRIVE_HISTORY_FOLDER_PENDING' AND NOT EXISTS(SELECT 1 FROM documents WHERE source='drive' AND source_id=item_id AND deleted_at IS NULL)").bind(c.epoch,c.folder.id));
 guards.push(prepare("INSERT INTO refresh_history_pages VALUES('drive',?,'drive-page',?)").bind(c.epoch,enc([c.folder.id,c.folder.page,c.restart])));
 const folders=r.files.filter(f=>f.mimeType===DRIVE_FOLDER&&!c.folder.shallow&&!scope.exclude_file_ids.includes(f.id));
 guards.push(prepare(`INSERT INTO refresh_history_pages(source,epoch,phase,page_key) SELECT 'drive',?1,'drive-folder',value FROM json_each(?2)
 WHERE NOT EXISTS(SELECT 1 FROM refresh_history_pages WHERE source='drive' AND epoch=?1 AND phase='drive-folder-done' AND page_key=value) ON CONFLICT DO NOTHING`).bind(c.epoch,enc(folders.map(f=>enc([f.id,false])))));
 c.pending={ids:r.files.filter(f=>f.mimeType!==DRIVE_FOLDER).map(f=>f.id),next:r.next,terminal:r.next===null,reconcile:false};
 } else if(p.type==='changes' && c.phase==='catchup' && !c.pending) {
 const r=p.result;if(!r||!Array.isArray(r.changes)||r.changes.length>50||!driveToken(r.next)||typeof r.terminal!=='boolean'||r.next===c.feed&&(!r.terminal||r.changes.length)||r.changes.some(e=>!driveId(e?.fileId)))throw driveHistoryError();
 const reconcile=r.changes.some(e=>e.removed===true||e.file?.mimeType===DRIVE_FOLDER);
 const ids=[];
 for(const e of r.changes) {
 if(e.file?.mimeType===DRIVE_FOLDER)continue;
 if(e.removed===true && await env.DB.prepare("SELECT 1 n FROM refresh_history_pages WHERE source='drive' AND phase='drive-folder-done' AND json_extract(page_key,'$[0]')=? LIMIT 1").bind(e.fileId).first())continue;
 ids.push(e.fileId);
 }
 c.pending={ids:[...new Set(ids)],next:r.next,terminal:r.terminal,reconcile};
 } else if(p.type==='file' && c.pending && c.pending.ids[0]===p.id) {
 c.pending.ids.shift();
 } else throw driveHistoryError();
 if(['walk','changes'].includes(p.type)) {
 guards.push(prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state) SELECT 'drive',value,?1,'pending' FROM json_each(?2) WHERE 1
 ON CONFLICT(source,item_id) DO UPDATE SET epoch=excluded.epoch,state='pending',obligation=NULL`).bind(c.epoch,enc(c.pending.ids)));
 }
 await settle();
 const next={nextCursor:enc(c),complete:c.phase==='ready',checkpoint:true};parseDriveHistoryCursor(next.nextCursor);
 const settled=`NOT EXISTS(SELECT 1 FROM refresh_history_items WHERE source='drive' AND (state IN ('pending','blocked') OR epoch<>?2))`;
// A promoted source returned to the PC may clear stale status only after
 // the same complete, settled provider check. Initial PC loading stays held.
 const receipts=()=>[
 prepare(`UPDATE sources SET status=CASE WHEN EXISTS(SELECT 1 FROM refresh_history_items WHERE source='drive' AND state='blocked') THEN 'pending' WHEN ?1 AND ${settled} AND (?3='cloud' OR EXISTS(SELECT 1 FROM refresh_history_loads WHERE source='drive' AND promoted_generation IS NOT NULL)) THEN 'ready' ELSE 'error' END,
 stale_reason=CASE WHEN ?1 AND ${settled} AND (?3='cloud' OR EXISTS(SELECT 1 FROM refresh_history_loads WHERE source='drive' AND promoted_generation IS NOT NULL)) THEN NULL WHEN EXISTS(SELECT 1 FROM refresh_history_items WHERE source='drive' AND state='blocked') THEN 'GOOGLE_CONTENT_PENDING' ELSE 'DRIVE_CHECKPOINT_PENDING' END,
 last_ingest_at=CASE WHEN ?1 AND ${settled} THEN strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch') ELSE last_ingest_at END WHERE name='drive'`).bind(Number(next.complete),c.epoch,row.mode),
 prepare(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,provider_check_complete,files_seen,docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,error)
 SELECT 'drive-history:'||job_id,'drive','incremental',?1,CASE WHEN ?2 THEN ?1 END,?2 AND ${settled.replaceAll('?2','?3')},?2,
 (SELECT count(*) FROM refresh_history_items WHERE source='drive'),
 (SELECT count(*) FROM refresh_history_pages WHERE source='drive' AND epoch=?3 AND phase='drive-created'),
 (SELECT count(*) FROM refresh_history_pages WHERE source='drive' AND epoch=?3 AND phase='drive-updated'),
 (SELECT count(*) FROM refresh_history_pages WHERE source='drive' AND epoch=?3 AND phase='drive-unchanged'),0,
 (SELECT count(*) FROM refresh_history_items WHERE source='drive' AND (state IN ('pending','blocked') OR epoch<>?3)),1,
 CASE WHEN ?2 AND ${settled.replaceAll('?2','?3')} THEN NULL WHEN EXISTS(SELECT 1 FROM refresh_history_items WHERE source='drive' AND state='blocked') THEN 'GOOGLE_CONTENT_PENDING' ELSE 'DRIVE_CHECKPOINT_PENDING' END FROM refresh_history_loads WHERE source='drive'
 ON CONFLICT(run_id) DO UPDATE SET started_at=excluded.started_at,finished_at=excluded.finished_at,walk_complete=excluded.walk_complete,provider_check_complete=excluded.provider_check_complete,
 files_seen=excluded.files_seen,docs_added=excluded.docs_added,docs_updated=excluded.docs_updated,docs_unchanged=excluded.docs_unchanged,docs_failed=excluded.docs_failed,error=excluded.error`).bind(Date.now(),Number(next.complete),c.epoch)
 ];
 if(p.type!=='file')return {...next,guards:[...guards,...tail,...receipts()]};
 const r=p.result;if(!r||!['loaded','excluded','blocked'].includes(r.outcome))throw driveHistoryError();
 guards.push(guard("EXISTS(SELECT 1 FROM refresh_history_items WHERE source='drive' AND item_id=? AND epoch=? AND state='pending')",p.id,old.epoch));
 coverage=r.outcome;let envelope,hash=null,expectedChunks=null,prepared;
 if(coverage==='loaded') {
 const incoming=r.envelope,path=validateDriveProof(scope,old.rootId,r.file,r.proof);
 if(r.file.id!==p.id||incoming?.source_type!=='drive'||incoming.source_id!==p.id||incoming.source_original_receipt||incoming.metadata?.part_of||incoming.metadata?.family_of||incoming.metadata?.part_count||typeof incoming.content!=='string')throw driveHistoryError();
 envelope=restampFirstPartySourceProvenance(sanitizeEnvelope({...incoming,metadata:{...incoming.metadata,platform:'drive',drive_id:p.id,folder:path||null,top_folder:path.split('/')[0]||null,root_folder_ids:[r.proof.rootFolderId],parent_folder_id:r.file.parents[0]??null,folder_proof:r.proof}}),{textSource:'native',textReliable:incoming.text_reliable===true});
 if(new TextEncoder().encode(envelope.content).length>450000||scanEnvelope(envelope).shouldRefuse||Object.keys(incoming.partial_flags??{}).length||incoming.metadata?.extraction_incomplete)coverage='blocked';
 const conflict=await env.DB.prepare(`SELECT 1 present FROM owner_removals WHERE family_uid=?1 AND restored_at IS NULL
 UNION ALL SELECT 1 FROM documents WHERE source='drive' AND source_id<>?2 AND (json_extract(meta,'$.part_of') IN (?1,?2) OR json_extract(meta,'$.family_of') IN (?1,?2))
 UNION ALL SELECT 1 FROM document_family_index WHERE family_doc_uid=?1 AND live=1 AND doc_uid<>?1
 UNION ALL SELECT 1 FROM documents WHERE doc_uid=?1 AND (json_type(meta,'$.part_of') IS NOT NULL OR json_type(meta,'$.family_of') IS NOT NULL)
 UNION ALL SELECT 1 FROM documents WHERE doc_uid>=?3 AND doc_uid<?4 LIMIT 1`).bind('drive:'+p.id,p.id,'drive:'+p.id+'#part','drive:'+p.id+'#paru').first();
 if(conflict)coverage='blocked';
 if(coverage==='loaded') {
 expectedChunks=chunkText(envelope.content,{header:envelope.title?'['+envelope.title+']':'',...chunkGeometry(env)}).length;
 if(expectedChunks<1||expectedChunks>20)coverage='blocked';
 else {
 guards.push(guard("NOT EXISTS(SELECT 1 FROM owner_removals WHERE family_uid=? AND restored_at IS NULL)",'drive:'+p.id));
 hash=await expectedD1ContentHash(env,envelope);prepared=await prepareD1RefreshDocument(env,envelope,{digest:await gmailDigest(enc([DRIVE_HISTORY_BRIDGE,state.cursor,envelope])),observedAt:Date.now()});
 }
 }
 }
 if(coverage==='excluded') {
 const prior=await env.DB.prepare("SELECT 1 present FROM documents WHERE source='drive' AND source_id=? AND deleted_at IS NULL").bind(p.id).first();
 if(prior)coverage='blocked';else guards.push(guard("NOT EXISTS(SELECT 1 FROM documents WHERE source='drive' AND source_id=? AND deleted_at IS NULL)",p.id));
 }
 if(coverage==='loaded') {
 tail.push(prepare("DELETE FROM refresh_history_pages WHERE source='drive' AND epoch=? AND phase IN ('drive-created','drive-updated','drive-unchanged') AND page_key=?").bind(old.epoch,p.id));
 tail.push(prepare("INSERT INTO refresh_history_pages VALUES('drive',?,?,?)").bind(old.epoch,'drive-'+prepared.action,p.id));
 }
 const receipt=prepare("UPDATE refresh_history_items SET state=?,content_hash=?,expected_chunks=?,obligation=? WHERE source='drive' AND item_id=?")
 .bind(coverage,hash,expectedChunks,coverage==='blocked'?(row.mode==='cloud'?driveContentObligation(r.reason):'DRIVE_HISTORY_CONTENT_PENDING'):null,p.id);
 if(coverage==='loaded')tail.unshift(guard(`EXISTS(SELECT 1 FROM documents d WHERE d.source='drive' AND d.source_id=? AND d.content_hash=? AND d.deleted_at IS NULL
 AND ?3>0 AND ?3=(SELECT count(*) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
 AND 0=(SELECT min(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')})
 AND ?3-1=(SELECT max(ch.chunk_ix) FROM chunks ch WHERE ch.doc_uid=d.doc_uid${activeChunkSql('ch','d')}))`,p.id,hash,expectedChunks));
 const statements=prepared?.atomic_statements;
 if(!statements)return {...next,coverage,guards:[...guards,...tail,receipt,...receipts()]};
 return {...next,coverage,guards,item:{id:p.id,revision:String(c.sequence)+':'+hash,order:c.sequence,payloadHash:await preparedPayloadDigest(statements),
 textBytes:new TextEncoder().encode(envelope.content).length,chunks:prepared.chunks,statements:statements.slice(0,1),debt:[...statements.slice(1),...tail,receipt,...receipts()]}};
 }
 return {binding:row.binding,cursorFormat:DRIVE_HISTORY_FORMAT,bridgeVersion:DRIVE_HISTORY_BRIDGE,origins:['https://www.googleapis.com','https://oauth2.googleapis.com'],fromLaptop:build,
 async next({cursor,budget}) {
 await driveHistoryAuthority(env,row);
 if(!reader?.account || await gmailDigest(await reader.account(budget))!==JSON.parse(row.binding).account)throw driveHistoryError();
 const c=parseDriveHistoryCursor(cursor),scope=reviewedDriveScope(JSON.parse(row.binding).scope);
 if((scope.root_folder_ids.includes('root')||scope.include_my_drive_root_files) && await reader.resolveRoot(budget)!==c.rootId)throw driveHistoryError();
 const id=c.pending?.ids[0],type=c.phase==='ready'?'catchup':id?'file':c.phase==='anchor'?'anchor':c.phase==='walk'?'walk':'changes';
 if(type==='catchup')return build({from:cursor,type},{cursor});
 const r=await reader({cursor:c,operation:type==='file'?'file':type,scope,budget,id,source:row.source});
 return build({from:cursor,type:r.unavailable?'folder-unavailable':r.reset?'reset':type,...(id?{id}:{}),...(r.reset?{}:{result:r})},{cursor});
 }};
}
