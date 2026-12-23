
import { googleContentObligation, googlePendingSql, driveContentObligation } from './google-content-debt.js';
import {DRIVE_HISTORY_FORMAT} from './drive-history-protocol.js';
import {createDriveHistoryAdapter} from './drive-history.js';
import {cloudDriveHistoryReader} from './google-drive-history-load.js';
/** Scoped Drive producer for the fenced runner and its owner-key laptop bridge.
 * Provider responses are never checkpoints until their canonical record/debt
 * writes commit with that exact cursor. No ambient credential or model calls.
 */
import { driveAccountIdOK } from './drive-account-identity.js';
import { installationAuthority } from './gmail-refresh.js';
import * as drive from './cloud-drive-reader.js';
import { readGoogleCloudToken, googleCloudAccessToken, googleScopesAreReadonly } from './google-consent.js';
import { providerAuthCode } from './provider-signin.js';
import { prepare } from './commit-boundary.js';
import { prepareRefreshDocument } from './store.js';
import { RetainedIngestAdmissionError } from './retained-ingest.js';
import { DRIVE_CHECKPOINT_PENDING, DRIVE_FOLDER_REVIEW_PENDING } from './source-receipt.js';
import { scanEnvelope, sanitizeEnvelope } from './secret-scan.js';
import { withFirstPartySourceProvenance } from './provenance-receipt.js';
import { driveFolderWork, validDriveWork } from './drive-folder-work.js';

export const DRIVE_CURSOR_FORMAT='drive-refresh-v1';
const FOLDER='application/vnd.google-apps.folder';
const ORIGIN='https://www.googleapis.com';
const fail=()=>{throw Object.assign(new Error('Drive refresh remains incomplete; its saved checkpoint is retained.'),{code:'drive_incomplete'});};
const idOK=s=>typeof s==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(s) && s!=='root';
const tokenOK=s=>typeof s==='string' && s.length>0 && s.length<=8192 && !/[\s\u0000-\u001f\u007f]/.test(s);
const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))),b=>b.toString(16).padStart(2,'0')).join('');
const encode=s=>JSON.stringify(s);
export const initialDriveCursor=()=>encode({v:1,phase:'start',feed:null,folders:[],position:0,window:null});
export function parseDriveScope(raw) {
  let s;try{s=JSON.parse(raw);}catch{fail();}
  const keys=['root_folder_ids','exclude_file_ids','include_my_drive_root_files','exclude_paths','exclude_name_parts','private_path_prefixes'];
  if(!s || Object.keys(s).some(k=>!keys.includes(k)) || !Array.isArray(s.root_folder_ids) ||
    !s.root_folder_ids.length || s.root_folder_ids.length>100 || !s.root_folder_ids.every(idOK) ||
    new Set(s.root_folder_ids).size!==s.root_folder_ids.length ||
    s.include_my_drive_root_files!==undefined && s.include_my_drive_root_files!==false ||
    ['exclude_paths','exclude_name_parts','private_path_prefixes'].some(k=>s[k]!==undefined && (!Array.isArray(s[k]) || s[k].length)) ||
    s.exclude_file_ids!==undefined && (!Array.isArray(s.exclude_file_ids) || s.exclude_file_ids.length>1000 || !s.exclude_file_ids.every(idOK)))fail();
  if(s.root_folder_ids.some(id=>s.exclude_file_ids?.includes(id)))fail();
  return {roots:[...s.root_folder_ids],excluded:[...(s.exclude_file_ids??[])]};
}
export async function driveRefreshBinding(env,source,rawScope,identity) {
  parseDriveScope(rawScope);
  identity ??= await env.DB.prepare('SELECT account_id FROM drive_source_accounts WHERE source=?').bind(source).first();
  if(!driveAccountIdOK(identity?.account_id))fail();
  const configuration=await hash(JSON.stringify(['drive-refresh-v1',source,env.GOOGLE_CLIENT_ID??'',env.GOOGLE_OAUTH_REDIRECT_URI??'',rawScope]));
  return JSON.stringify({v:2,account_id:identity.account_id,configuration});
}
function cursorOf(raw) {
  let s;try{s=JSON.parse(raw);}catch{fail();}
  const keys=s && Object.keys(s).filter(key=>key!=='firstLoad').sort().join(',');
  if(!s || !['feed,folders,phase,position,v,window','feed,folders,phase,position,review,v,window',
    'feed,folders,phase,position,review,v,window,work'].includes(keys) || s.v!==1 ||
    !['start','walk','delta'].includes(s.phase) || !Number.isSafeInteger(s.position) || s.position<0 ||
    !Array.isArray(s.folders) || s.folders.length>256 ||
    s.folders.some(f=>!f || Object.keys(f).sort().join(',')!==(s.firstLoad?'id,page,root':'id,page') || !idOK(f.id) ||
      f.page!==null && !tokenOK(f.page) || s.firstLoad && !idOK(f.root)) ||
    Object.hasOwn(s,'firstLoad') && (!Number.isSafeInteger(s.firstLoad) || s.firstLoad<1 || s.firstLoad>100 || s.phase==='start') ||
    s.firstLoad && new Set(s.folders.map(f=>f.root)).size>s.firstLoad ||
    s.phase==='start' && (s.feed!==null || s.folders.length || s.position!==0) ||
    s.phase!=='start' && !tokenOK(s.feed) || s.phase==='walk' && !s.folders.length || s.phase==='delta' && s.folders.length ||
    s.review!==undefined && (s.phase!=='delta' || !['pending','gap'].includes(s.review)) ||
    s.work!==undefined && (!s.review || !validDriveWork(s.work,s.position)))fail();
  const w=s.window;
  if(w!==null && (!w || typeof w.id!=='string' || !/^[a-f0-9-]{36}$/.test(w.id) ||
    !Number.isSafeInteger(w.startedAt) || w.startedAt<0 || typeof w.baseline!=='boolean' || typeof w.complete!=='boolean' ||
    ['seen','added','updated','unchanged'].some(k=>!Number.isSafeInteger(w[k]) || w[k]<0)))fail();
  return s;
}
export function addedDriveRootsCursor(raw, previous, next) {
  const prior = parseDriveScope(previous), approved = parseDriveScope(next);
  const added = approved.roots.filter(id=>!prior.roots.includes(id));
  if(!added.length || prior.roots.some(id=>!approved.roots.includes(id)) ||
    JSON.stringify([...new Set(prior.excluded)].sort())!==JSON.stringify([...new Set(approved.excluded)].sort()))return null;
  const s=cursorOf(raw);
  if(s.phase==='start')return raw;
  // Finish any retained folder reconciliation before changing its authority.
  if(s.phase!=='delta' || s.review || s.work)return null;
  return encode({...s,phase:'walk',folders:added.map(id=>({id,page:null,root:id})),firstLoad:added.length,
    window:s.window?.complete ? null : s.window});
}
export function driveFirstLoadStatus(raw) {
  const s=cursorOf(raw);
  if(!s.firstLoad)return null;
  const done=s.firstLoad-new Set(s.folders.map(f=>f.root)).size;
  const counts=s.window?.baseline ? ` (${s.window.seen} files checked)` : '';
  return `Drive first load ${done} of ${s.firstLoad} approved folder selections checked${counts}.`;
}
/** The Worker selects the next durably queued folder job and certifies coverage.
 * The laptop predicts the feed, baseline walk and position and checks the codec. */
export function sameDriveProgress(expected,covered,expectedComplete,coveredComplete) {
  try {
    const {window:a,work:x,review:l,...left}=cursorOf(expected),{window:b,work:y,review:r,...right}=cursorOf(covered);
    return JSON.stringify(left)===JSON.stringify(right) &&
      (coveredComplete===undefined || b?.complete===coveredComplete && (!coveredComplete || expectedComplete && !y && !r));
  } catch {return false;}
}
function acceptedProof(read,scope,id) {
  const p=read?.folderProof;
  if(read?.outcome!=='ok' || read.envelope?.source_id!==id || !p || !scope.roots.includes(p.rootFolderId) ||
    !Array.isArray(p.path) || !p.path.length || p.path.length>32 ||
    p.path.at(-1)?.id!==p.rootFolderId || new Set(p.path.map(n=>n?.id)).size!==p.path.length ||
    p.path.some((n,i)=>!idOK(n?.id) || scope.excluded.includes(n.id) || typeof n.version!=='string' ||
      !/^\d{1,30}$/.test(n.version) || !Array.isArray(n.parents) || !n.parents.every(id=>id==='root' || idOK(id)) || i+1<p.path.length && !n.parents.includes(p.path[i+1]?.id)))fail();
}
// Both execution locations produce the same small proposal language. The
// Worker validates it again; no SQL, source identity, or arbitrary cursor is
// accepted from the laptop. Owners already hold ordinary ingest authority.
function transition(raw,p,scope) {
  if(!p || p.from!==raw || Object.keys(p).some(k=>!['from','kind','token','page','read','keep'].includes(k)))fail();
  const s=cursorOf(raw);let id=null,read=null,complete=false,folderEvent=null;
  const work=s.work;
  let fileReview=null;
  if((work?'folderWork':s.phase)!==p.kind)fail();
  s.position++;if(!Number.isSafeInteger(s.position))fail();
  if(work) {
    delete s.work;
    if(work.kind==='file' && p.read?.outcome==='ok') {id=work.id;read=p.read;}
  } else if(s.phase==='start') {
    if(!tokenOK(p.token))fail();
    s.feed=p.token;s.phase='walk';s.folders=scope.roots.map(id=>({id,page:null}));
  } else if(s.phase==='walk') {
    const page=p.page;if(!page || Object.keys(page).some(k=>!['entry','nextPageToken'].includes(k)) ||
      page.nextPageToken!==null && !tokenOK(page.nextPageToken))fail();
    const current=s.folders[0],entry=page.entry;
    if(page.nextPageToken===current.page && page.nextPageToken!==null)fail();
    if(entry!==null) {
      if(!idOK(entry?.id) || !Array.isArray(entry.parents) || !entry.parents.includes(current.id) || entry.trashed!==false)fail();
      if(!scope.excluded.includes(entry.id)) {
        if(entry.mimeType===FOLDER) {
          // An approved root listed under another approved root is not queued
          // again: the first walk queued every root and an added-folder walk
          // queued each new one, so it is covered once in its own right.
          if(!scope.roots.includes(entry.id)) {
            if(s.folders.some(f=>f.id===entry.id))fail();
            s.folders.push({id:entry.id,page:null,...(s.firstLoad?{root:current.root}:{})});
          }
        } else {id=entry.id;read=p.read;}
      }
    }
    if(page.nextPageToken===null)s.folders.shift();else current.page=page.nextPageToken;
    if(s.folders.length>256)fail();
    if(!s.folders.length)s.phase='delta';
    // Baseline completion alone cannot claim current coverage: consume the
    // change window captured BEFORE enumeration on this or the next run.
  } else {
    const page=p.page;
    if(!page || Object.keys(page).some(k=>!['changes','nextCursor','complete'].includes(k)) ||
      !Array.isArray(page.changes) || page.changes.length>1 || !tokenOK(page.nextCursor) ||
      page.complete!==undefined && typeof page.complete!=='boolean' || page.complete===false && page.nextCursor===s.feed)fail();
    const event=page.changes[0];
    if(event) {
      if(!idOK(event.fileId))fail();
      if(event.outcome==='folder' || event.outcome==='not_read' && event.reason==='source_unavailable')folderEvent=event;
      else if(!scope.excluded.includes(event.fileId)) {
        if(s.review && (event.outcome==='file_review' || event.outcome==='changed' &&
          p.read?.outcome!=='ok' && !['TokenExpired','TokenUnavailable','RateLimited'].includes(p.read?.code))) {
          fileReview=event.fileId;
        } else if(event.outcome==='changed'){id=event.fileId;read=p.read;}
        else if(['not_read','out_of_scope'].includes(event.outcome)){id=event.fileId;read=event;}
        else fail();
      }
    }
    s.feed=page.nextCursor;complete=page.complete!==false && !folderEvent && !fileReview;
  }
  const additive=p.kind==='walk' && Boolean(s.firstLoad);
  if(Object.hasOwn(p,'keep') && (!additive || !id || p.keep!==true || read!==undefined))fail();
  if(complete)delete s.firstLoad;
  if(id && !p.keep) {
    if(read?.outcome==='ok')acceptedProof(read,scope,id);
    else if(!['not_read','out_of_scope'].includes(read?.outcome) || read.fileId!==id ||
      read.outcome==='not_read' && !['source_unavailable','file_unavailable','permission_denied','trashed','folder_metadata',
      'shortcut_not_followed','unsupported_type','download_limit','binary_content','extraction_incomplete','extraction_failed',
      'scanned_pdf','extracted_text_limit','no_readable_text'].includes(read.reason))fail();
  }
  return {state:s,id,read,complete,folderEvent,fileReview,work,additive};
}
export function createDriveProducer({source,scope,readToken,hasStored,now=Date.now,grantGeneration}) {
  return {origins:[ORIGIN],async nextProposal({cursor,budget,context}) {
    const s=cursorOf(cursor);
    const {work}=s;
    const started=performance.now();
    let requests=0;
    const deps={readGoogleCloudToken:()=>readToken({budget}),transport:(url,opts)=>{
      // Leave time for the checkpoint and the next feed turn even on a slow subtree.
      if(work && (++requests>40 || performance.now()-started>15_000)) throw Error('Folder request bound reached');
      const uri=new URL(url);
      return budget.request(url,opts,{metadata:!uri.searchParams.has('alt') && !uri.pathname.endsWith('/export'),scopedPermission:!!work || !!s.review && !uri.pathname.endsWith('/changes')});
    },now};
    const policy={approvedFolderIds:scope.roots,excludedFileIds:scope.excluded,sourceName:source};
    budget.page();const p={from:cursor,kind:work?'folderWork':s.phase};
    if(work) {
      const currentGrant=grantGeneration??context?.driveGrantGeneration;
      if(currentGrant===work.grant || currentGrant===undefined) {
        if(work.kind==='folder')p.page=await drive.listFolder({folderId:work.id,pageToken:work.page,...policy},deps);
        if(work.kind==='file' && !work.removed && !scope.excluded.includes(work.id))p.read=await drive.readFile(work.id,policy,deps);
      }
    } else if(s.phase==='start') {
      const r=await drive.startCursor(deps);if(r.code)fail();p.token=r.startCursor;
    } else if(s.phase==='walk') {
      const f=s.folders[0];p.page=await drive.listFolder({folderId:f.id,pageToken:f.page},deps);
      if(p.page.code)fail();
      const e=p.page.entry;
      if(e && e.mimeType!==FOLDER && !scope.excluded.includes(e.id)) {
        if(s.firstLoad && await hasStored?.(e.id))p.keep=true;
        else p.read=await drive.readFile(e.id,{approvedFolderIds:scope.roots,excludedFileIds:scope.excluded,sourceName:source},deps);
      }
    } else {
      p.page=await drive.listChanges({cursor:s.feed,approvedFolderIds:scope.roots,excludedFileIds:scope.excluded,pageSize:1,maxPages:1,
        accountForItems:true,deferScopedFailures:!!s.review},deps);
      if(p.page.code)fail();
      const e=p.page.changes[0];
      if(e?.outcome==='changed' && !scope.excluded.includes(e.fileId))p.read=await drive.readFile(e.fileId,{approvedFolderIds:scope.roots,excludedFileIds:scope.excluded,sourceName:source},deps);
    }
    const plan=transition(cursor,p,scope);
    return {proposal:p,nextCursor:encode(plan.state),complete:plan.complete,
      textBytes:new TextEncoder().encode(plan.read?.envelope?.content??'').length,chunks:0};
  }};
}

/** Runner/laptop registration: built from the claimed row ({env,row}); the
 * pre-claim call lets an incomplete family index stand down before any claim. */
export function driveRefreshRegistration(options={}) {
  const build=({env,row})=>driveRefreshFactory(row,env,options);
  return Object.assign(build,{preClaim:build});
}

export async function driveRefreshFactory(row,env,{readToken,now=Date.now}={}) {
  if (row.cursor_format === DRIVE_HISTORY_FORMAT) return createDriveHistoryAdapter({env,row,reader:cloudDriveHistoryReader(env,row,{readToken,now})});
  const saved=await env.DB.prepare('SELECT kind,scope FROM sources WHERE name=?').bind(row.source).first();
  if(saved?.kind!=='drive')fail();
  // An incomplete historical family projection cannot prove a base identity
  // is unique. Stand down before claiming a source until maintenance finishes.
  const familyIndex=await env.DB.prepare('SELECT complete FROM document_family_index_state WHERE id=1').first();
  if(familyIndex?.complete!==1)fail();
  const identity=await env.DB.prepare('SELECT account_id,grant_generation FROM drive_source_accounts WHERE source=?').bind(row.source).first();
  if(!driveAccountIdOK(identity?.account_id) || !Number.isSafeInteger(identity.grant_generation) || identity.grant_generation<1)fail();
  const scope=parseDriveScope(saved.scope),installation=await installationAuthority(env);
  let binding;
  if(row.mode==='laptop') {
    // Return retains the account-bound cursor, not a dependency on cloud OAuth
    // settings. The local reader verifies its actual Google user after claim.
    const bound=JSON.parse(row.binding);
    if(bound?.v!==2 || bound.account_id!==identity.account_id || !/^[a-f0-9]{64}$/.test(bound.configuration) ||
      Object.keys(bound).sort().join(',')!=='account_id,configuration,v')fail();
    binding=row.binding;
  } else binding=await driveRefreshBinding(env,row.source,saved.scope,identity);
  if(row.binding!==binding || row.cursor_format!==DRIVE_CURSOR_FORMAT || row.bridge_version!==DRIVE_CURSOR_FORMAT)fail();
  const folderQueue=driveFolderWork(env,{source:row.source,binding},identity.grant_generation);
  async function storedFamily(id) {
    const uid=row.source+':'+id;
    return env.DB.prepare(`SELECT
      (SELECT doc_uid FROM document_family_index WHERE family_doc_uid=?1 AND live=1 AND doc_uid<>?1 ORDER BY doc_uid LIMIT 1) AS member,
      (SELECT doc_uid FROM documents WHERE doc_uid>=?2 AND doc_uid<?3 ORDER BY doc_uid LIMIT 1) AS part,
      (SELECT meta FROM documents WHERE doc_uid=?1) AS meta,
      EXISTS(SELECT 1 FROM owner_removals WHERE family_uid=?1 AND restored_at IS NULL) AS removed`)
      .bind(uid,uid+'#part',uid+'#paru').first();
  }
  const keepFamily = family => Boolean(family?.member || family?.part || family?.meta != null || family?.removed);
  async function authorized(budget) {
    if(row.mode!=='cloud')fail();
    const before=await env.DB.prepare("SELECT token_sealed,state_hash,drive_account_id,grant_generation FROM google_cloud_connections WHERE tenant_id='primary'").first();
    if(!before?.token_sealed || before.drive_account_id!==identity.account_id || before.grant_generation!==identity.grant_generation)fail();
    let accessToken;
    if(!readToken) {
      const acquired=await googleCloudAccessToken(env,{expectedStateHash:before.state_hash,transport:(url,options)=>budget.request(url,options,{metadata:true})});
      if(acquired.code || !acquired.accessToken) {
        const code=providerAuthCode(acquired,'drive');
        if(code)throw Object.assign(new Error('Google sign-in is required.'),{providerAuthCode:code});
        fail();
      }
      accessToken=acquired.accessToken;
    }

    const token=await (readToken??(()=>readGoogleCloudToken(env)))();
    if(token?.drive_account_id!==identity.account_id || token?.grant_generation!==identity.grant_generation || !tokenOK(token?.access_token) || !Number.isSafeInteger(token.expires_at) || token.expires_at<=now() || accessToken && accessToken!==token.access_token ||
      !googleScopesAreReadonly(token.scope))fail();
    const after=await env.DB.prepare("SELECT token_sealed FROM google_cloud_connections WHERE tenant_id='primary'").first();
    if(!after?.token_sealed || !accessToken && before.token_sealed!==after.token_sealed)fail();
    return {token,sealed:after.token_sealed};
  }
  async function settleWork(plan,p,guards,at,issue) {
    const work=plan.work,turn=plan.state.position;
    const saved=await folderQueue.current(work);
    if(!saved)fail();
    let next=null,entries=[];
    if(work.grant!==identity.grant_generation) {
      issue='grant_changed';
    } else if(work.kind==='history') {
      const page=await folderQueue.history(work);
      entries=page.entries;
      next=page.page;
    } else if(work.kind==='folder') {
      const page=p.page;
      if(page?.outcome!=='out_of_scope') {
        if(!page || page.code) {
          issue='folder_unavailable';
          // An expired list token is never substituted for the feed token.
          if(page?.code!=='CursorExpired' && page?.reason!=='provider_rejected_request')next=work.page;
        } else {
          if(Object.keys(page).some(k=>!['entry','nextPageToken'].includes(k)) ||
            page.nextPageToken!==null && (!tokenOK(page.nextPageToken) || page.nextPageToken===work.page))fail();
          const e=page.entry;
          if(e!==null && (!idOK(e?.id) || e.id===work.id || e.trashed!==false || !e.parents?.includes(work.id)))fail();
          if(e && !scope.excluded.includes(e.id))entries=[[e.mimeType===FOLDER?'folder':'file',e.id]];
          next=page.nextPageToken;
        }
      }
    }
    if(entries.length)guards.push(folderQueue.enqueue(entries,work.event,saved.event_token,at,turn));
    guards.push(folderQueue.advance(work,{page:next,issue,now:at,turn}));
  }

  async function prepareFile(plan,p,guards) {
    const {work}=plan;
    const fileId=work?.kind==='file'?work.id:plan.id;
    if(!fileId || work && work.grant!==identity.grant_generation)return {};
    const uid=row.source+':'+fileId;
    const removed=!!await env.DB.prepare('SELECT 1 FROM owner_removals WHERE family_uid=? AND restored_at IS NULL').bind(uid).first();
    const matches=removed?'EXISTS':'NOT EXISTS';
    guards.push(prepare(`/* drive_owner_removal_guard */ INSERT INTO sources(name,kind,status,created_at)
      VALUES(CASE WHEN ${matches}(SELECT 1 FROM owner_removals WHERE family_uid=?2 AND restored_at IS NULL)
        THEN ?1 ELSE json_extract('{}','refresh-fence') END,'drive','pending','1970-01-01')
      ON CONFLICT(name) DO NOTHING`).bind(row.source,uid));
    if(removed)return {};
    if(plan.additive && keepFamily(await storedFamily(fileId)))return {kept:true};
    if(p.keep)fail();
    if(work && (!plan.id || plan.read.preserveExisting)) {
      const retained=await env.DB.prepare(`SELECT 1 FROM document_family_index
        WHERE family_doc_uid=? AND live=1 LIMIT 1`).bind(uid).first();
      if(p.read?.outcome==='out_of_scope' || scope.excluded.includes(fileId)) {
        return retained?{issue:'outside_approved_folders'}:{};
      }
      return p.read?.reason==='shortcut_not_followed' && !retained?{}:{issue:'file_unavailable'};
    }
    if(plan.read?.outcome!=='ok') {
      const prior=await env.DB.prepare('SELECT 1 n FROM documents WHERE source=? AND source_id=? AND deleted_at IS NULL').bind(row.source,fileId).first();
      return {obligation:plan.read?.outcome==='out_of_scope' && !prior?null:driveContentObligation(plan.read?.reason??'out_of_scope')};
    }

    const family=await env.DB.prepare(`SELECT
      (SELECT doc_uid FROM document_family_index WHERE family_doc_uid=?1 AND live=1 AND doc_uid<>?1 ORDER BY doc_uid LIMIT 1) AS member,
      (SELECT doc_uid FROM documents WHERE doc_uid>=?2 AND doc_uid<?3 ORDER BY doc_uid LIMIT 1) AS part,
      (SELECT meta FROM documents WHERE doc_uid=?1) AS meta`).bind(uid,uid+'#part',uid+'#paru').first();
    let priorMeta;
    try {priorMeta=JSON.parse(family?.meta??'{}');} catch {priorMeta={part_of:true};}
    if(family?.member || family?.part || Object.hasOwn(priorMeta??{},'part_of') || Object.hasOwn(priorMeta??{},'family_of')) {
      return {issue:'family_review',obligation:'DRIVE_CLOUD_RECONCILE_PENDING'};
    }
    const e=plan.read.envelope;
    if(e.source_type!==row.source || e.source_id!==fileId)fail();
    if(scanEnvelope(e).shouldRefuse)return {issue:'file_unavailable',obligation:'DRIVE_CLOUD_EXTRACTION_PENDING'};
    const obligation=Object.keys(e.partial_flags??{}).length || plan.read.preserveExisting?'DRIVE_CLOUD_EXTRACTION_PENDING':null;
    if(obligation && await env.DB.prepare('SELECT 1 n FROM documents WHERE source=? AND source_id=? AND deleted_at IS NULL').bind(row.source,fileId).first())return {obligation};
    // Rebuild the released-reader metadata from its checked proof before the
    // canonical writer applies provenance and the retained-document boundary.
    const metadata={};
    for(const key of ['platform','drive_id','mime','extracted_as','extraction_note','file_owner']) {
      if(Object.hasOwn(e.metadata??{},key))metadata[key]=e.metadata[key];
    }
    const {rootFolderId,path}=plan.read.folderProof;
    metadata.root_folder_ids=[rootFolderId];
    metadata.parent_folder_id=path[0].id;
    metadata.folder_proof={rootFolderId,path:path.map(({id,parents,version})=>({id,parents,version}))};
    const envelope=sanitizeEnvelope(withFirstPartySourceProvenance({
      source_type:row.source,source_id:fileId,title:e.title,content:e.content,content_hash:e.content_hash,
      occurred_at:e.occurred_at,date_source:e.date_source,date_reliable:e.date_reliable,uri:e.uri,
      ...(e.partial_flags?{partial_flags:e.partial_flags}:{}),metadata,
    },{textSource:'native',textReliable:e.text_reliable===true}));
    try {
      const built=await prepareRefreshDocument(env,envelope);
      // A document above the runner's per-item admission limit remains a review
      // item, allowing the next feed checkpoint to proceed.
      if(work && built.chunks>20)return {issue:'family_review',obligation:'DRIVE_CLOUD_RECONCILE_PENDING'};
      return {built,envelope,obligation};
    } catch(error) {
      if(work && error instanceof RetainedIngestAdmissionError)return {issue:'family_review',obligation:'DRIVE_CLOUD_RECONCILE_PENDING'};
      throw error;
    }
  }

  async function build(p,state,auth) {
    const plan=transition(state.cursor,p,scope);
    const at=now(),iso=new Date(at).toISOString();
    // Sealed guards may not name refresh ownership tables, so this fence uses
    // the existing source row as its no-op sink (same pattern as Gmail).
    const authorization=row.mode==='laptop'
      ? prepare(`/* drive_laptop_authorization_guard */ INSERT INTO sources(name,kind,status,created_at)
        SELECT CASE WHEN EXISTS(SELECT 1 FROM sources WHERE name=?1 AND kind='drive' AND scope=?2)
          AND EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=?3 AND installed_at=?4)
          AND EXISTS(SELECT 1 FROM drive_source_accounts WHERE source=?1 AND account_id=?5 AND grant_generation=?6)
          THEN ?1 ELSE json_extract('{}','refresh-fence') END,'drive','pending','1970-01-01'
        ON CONFLICT(name) DO NOTHING`).bind(row.source,saved.scope,installation.client_slug,installation.installed_at,identity.account_id,identity.grant_generation)
      : prepare(`/* drive_authorization_guard */ INSERT INTO sources(name,kind,status,created_at)
      SELECT CASE WHEN EXISTS(SELECT 1 FROM sources WHERE name=?1 AND kind='drive' AND scope=?2)
        AND EXISTS(SELECT 1 FROM google_cloud_connections WHERE tenant_id='primary' AND token_sealed=?3 AND drive_account_id=?5 AND grant_generation=?6)
        AND EXISTS(SELECT 1 FROM drive_source_accounts WHERE source=?1 AND account_id=?5 AND grant_generation=?6)
        AND CAST(unixepoch('subsec')*1000 AS INTEGER)<?4 THEN ?1 ELSE json_extract('{}','refresh-fence') END,
        'drive','pending',strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch')
      ON CONFLICT(name) DO NOTHING`).bind(row.source,saved.scope,auth.sealed,auth.token.expires_at,identity.account_id,identity.grant_generation);
    const guards=[authorization];
    const previous=cursorOf(state.cursor);
    const window=previous.window && !previous.window.complete ? {...previous.window} : {
      id:crypto.randomUUID(),startedAt:at,baseline:previous.phase!=='delta',complete:false,
      seen:0,added:0,updated:0,unchanged:0,
    };
    const {work}=plan;
    if(plan.folderEvent) {
      // Folder events have no descendant feed guarantee. Retain uncertainty
      // until the existing bounded folder queue reads each affected item.
      guards.push(prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation)
        SELECT ?1,source_id,0,'blocked','DRIVE_CLOUD_RECONCILE_PENDING' FROM documents
        WHERE source=?1 AND deleted_at IS NULL AND (source_id=?2 OR
          json_type(CASE WHEN json_valid(meta) THEN meta ELSE '{}' END,'$.folder_proof.path') IS NOT 'array' OR
          EXISTS(SELECT 1 FROM json_each(CASE WHEN json_valid(meta) THEN json_extract(meta,'$.folder_proof.path') ELSE '[]' END)
            WHERE json_extract(value,'$.id')=?2)) GROUP BY source_id
        ON CONFLICT(source,item_id) DO UPDATE SET state='blocked',obligation=excluded.obligation`).bind(row.source,plan.folderEvent.fileId));
      if(plan.folderEvent.reason==='source_unavailable') {
        // A removal can name a file that no longer has metadata to read.
        guards.push(prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation)
          SELECT ?1,?2,0,'blocked','DRIVE_CLOUD_CURRENT_STATE_PENDING'
          WHERE EXISTS(SELECT 1 FROM documents WHERE source=?1 AND source_id=?2 AND deleted_at IS NULL)
          ON CONFLICT(source,item_id) DO UPDATE SET state='blocked',obligation=excluded.obligation`).bind(row.source,plan.folderEvent.fileId));
      }
    }
    const {built,envelope,issue,obligation,kept}=await prepareFile(plan,p,guards);
    const itemId=work?.kind==='file'?work.id:plan.id;
    if(itemId && !kept)guards.push(googleContentObligation(row.source,itemId,obligation??
      (issue==='outside_approved_folders'||issue==='family_review'?'DRIVE_CLOUD_RECONCILE_PENDING':issue?'DRIVE_CLOUD_CURRENT_STATE_PENDING':null)));
    if(kept) {window.seen++;window.unchanged++;}
    if(built) {
      window.seen++;
      if(built.action==='unchanged')window.unchanged++;
      else if(built.action==='updated')window.updated++;
      else window.added++;
    }

    if(work)await settleWork(plan,p,guards,at,issue);
    if(p.kind==='delta') {
      const event=plan.folderEvent;
      if(event) {
        const entries=[['history',event.fileId]];
        if(!scope.excluded.includes(event.fileId) && (event.outcome==='folder' || scope.roots.includes(event.fileId))) {
          entries.push(['folder',event.fileId]);
        }
        guards.push(folderQueue.enqueue(entries,previous.position,previous.feed,at,plan.state.position,true));
      }
      if(plan.fileReview)guards.push(folderQueue.enqueue([['file',plan.fileReview]],previous.position,previous.feed,at,plan.state.position,true));
      const next=await folderQueue.pick(at,event?.fileId??plan.fileReview??'',!!plan.fileReview);
      if(next)plan.state.work=next;
      if(event || plan.fileReview || next || await folderQueue.pending()) {
        plan.complete=false;
        plan.state.review=await folderQueue.gap()?'gap':'pending';
      } else delete plan.state.review;
    } else if(issue && issue!=='grant_changed')plan.state.review='gap';
    window.complete=plan.complete;plan.state.window=window;
    // The ordinary inventory and daily runner consume these same receipts.
    // Partial windows remain visibly pending across leases and restarts. Only
    // the terminal, wholly covered window earns a successful provider check.
    const pending=googlePendingSql('?1');
    guards.push(prepare(`UPDATE sources SET status=CASE WHEN ${pending}>0 THEN 'pending' WHEN ?2 THEN 'ready' ELSE 'indexing' END,
      stale_reason=CASE WHEN ?5 THEN 'DRIVE_FOLDER_REVIEW_PENDING' WHEN ${pending}>0 THEN 'GOOGLE_CONTENT_PENDING' WHEN ?2 THEN NULL ELSE 'DRIVE_CHECKPOINT_PENDING' END,
      last_ingest_at=CASE WHEN ?2 AND ${pending}=0 THEN ?3 ELSE last_ingest_at END,
      last_complete_sweep_at=CASE WHEN ?4 AND ${pending}=0 THEN ?3 ELSE last_complete_sweep_at END
      WHERE name=?1 AND kind='drive'`).bind(row.source,Number(plan.complete),iso,Number(plan.complete && window.baseline),Number(plan.state.review==='gap')));
    const runPending=googlePendingSql('?2');
    guards.push(prepare(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,
      files_seen,docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,provider_check_complete,error)
      VALUES(?1,?2,?3,?4,?5,?6 AND ${runPending}=0,?7,?8,?9,?10,0,${runPending},1,?6,
        CASE WHEN ${runPending}>0 THEN 'GOOGLE_CONTENT_PENDING' END) ON CONFLICT(run_id) DO UPDATE SET finished_at=excluded.finished_at,
      walk_complete=excluded.walk_complete,files_seen=excluded.files_seen,docs_added=excluded.docs_added,
      docs_updated=excluded.docs_updated,docs_unchanged=excluded.docs_unchanged,docs_failed=excluded.docs_failed,
      error=excluded.error,provider_check_complete=excluded.provider_check_complete`)
      .bind(window.id,row.source,window.baseline?'sweep':'incremental',window.startedAt,plan.complete?at:null,
        Number(plan.complete),window.seen,window.added,window.updated,window.unchanged));
    const unit={nextCursor:encode(plan.state),complete:plan.complete,checkpoint:true,guards};
    if(!built || built.action==='unchanged')return unit;
    const event=await hash(p.from);
    return {...unit,item:{id:plan.id+':'+event,revision:'1',order:1,payloadHash:await hash(encode(envelope)),
      textBytes:new TextEncoder().encode(envelope.content).length,chunks:built.chunks,
      statements:built.refreshWrites.slice(0,-1),debt:built.refreshWrites.slice(-1)}};
  }
  return {binding,cursorFormat:DRIVE_CURSOR_FORMAT,bridgeVersion:DRIVE_CURSOR_FORMAT,origins:[ORIGIN,'https://oauth2.googleapis.com'],
    proposalContext:{driveGrantGeneration:identity.grant_generation,driveScope:scope},
    async next(args) {
      const auth=await authorized(args.budget);
      const producer=createDriveProducer({source:row.source,scope,readToken:()=>auth.token,now,grantGeneration:identity.grant_generation,
        hasStored:async id=>keepFamily(await storedFamily(id))});
      const result=await producer.nextProposal(args);
      return build(result.proposal,{cursor:args.cursor},auth);
    },
    async fromLaptop(proposal,state) {return build(proposal,state,row.mode==='laptop'?null:await authorized());},
  };
}
