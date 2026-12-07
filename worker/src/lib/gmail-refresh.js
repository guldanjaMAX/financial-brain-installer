import { googleContentObligation, googlePendingSql } from './google-content-debt.js';
import { prepare, preparedPayloadDigest } from './commit-boundary.js';
import { prepareD1RefreshDocument, chunkText, chunkGeometry } from './store.js';
import { sanitizeEnvelope, scanEnvelope } from './secret-scan.js';
import { restampFirstPartySourceProvenance } from './provenance-receipt.js';
import { gmailLabelDecision, normalizeGmailSince } from './gmail-policy.js';
import { googleScopesAreReadonly } from './google-consent.js';
import { GMAIL_CURSOR_FORMAT, GMAIL_BRIDGE_VERSION, GMAIL_ORIGINS, gmailDigest, gmailRefreshCursor,
  parseGmailCursor, parseGmailBinding, createGmailProposalReader, transitionGmailProposal, gmailRefreshError } from './gmail-refresh-protocol.js';
export { GMAIL_CURSOR_FORMAT, GMAIL_BRIDGE_VERSION, gmailRefreshCursor };

export async function installationAuthority(env) {
  const row=await env.DB.prepare('SELECT client_slug,installed_at FROM install_state WHERE id=1').first();
  if(!row?.client_slug || !row.installed_at)throw gmailRefreshError();
  return {...row,installation:await gmailDigest(JSON.stringify([row.client_slug,row.installed_at]))};
}
async function authority(env) {
  const row=await env.DB.prepare(`SELECT i.client_slug,i.installed_at,c.state_hash,c.scopes,c.client_id,c.redirect_uri,
    c.token_sealed IS NOT NULL AS connected,c.last_auth_code,c.drive_account_id,c.grant_generation
    FROM install_state i CROSS JOIN google_cloud_connections c
    WHERE i.id=1 AND c.tenant_id='primary'`).first();
  if(!row?.connected || !row.client_slug || !row.installed_at || row.client_id!==env.GOOGLE_CLIENT_ID ||
    row.redirect_uri!==env.GOOGLE_OAUTH_REDIRECT_URI ||
    !googleScopesAreReadonly(row.scopes))throw gmailRefreshError({providerAuthCode:row?.last_auth_code});
  const installation=await gmailDigest(JSON.stringify([row.client_slug,row.installed_at]));
  return {...row,installation};
}

export { authority as gmailAuthority };

/** Reviewed enrollment helper; no enrollment or ownership change is implicit. */
export async function gmailRefreshBinding(env,{source,mailbox,since=null}) {
  if(typeof source!=='string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(source) || source==='owner-notes' ||
    typeof mailbox!=='string' || mailbox.length>320 || !/^[^\s@]+@[^\s@]+$/.test(mailbox))throw gmailRefreshError();
  const current=await authority(env);
  return JSON.stringify({v:1,source,installation:current.installation,consent:current.state_hash,
    mailbox:await gmailDigest(mailbox),since:normalizeGmailSince(since)});
}

export function authorizationGuard(env,row,current) {
  if(row.mode==='laptop') {
    // The owner-key-only local reader verifies its own Gmail scope and exact
    // mailbox. A cloud disconnect must not revoke that independent local grant.
    // Installation/source/lease/removal fences still apply to every proposal.
    return prepare(`/* gmail_laptop_authorization_guard */ INSERT INTO sources(name,kind,status,created_at)
      VALUES(CASE WHEN EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=?2 AND installed_at=?3)
        AND NOT EXISTS(SELECT 1 FROM sources WHERE name=?1 AND kind<>'gmail')
        THEN ?1 ELSE json_extract('{}','gmail-installation') END,'gmail','pending',strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'))
      ON CONFLICT(name) DO NOTHING`).bind(row.source,current.client_slug,current.installed_at);
  }
  // This statement fails the entire item/checkpoint transaction if consent,
  // installation, scope or source kind changed while a provider read waited.
  return prepare(`/* gmail_authorization_guard */ INSERT INTO sources(name,kind,status,created_at)
    VALUES(CASE WHEN EXISTS(SELECT 1 FROM install_state WHERE id=1 AND client_slug=?2 AND installed_at=?3)
      AND EXISTS(SELECT 1 FROM google_cloud_connections WHERE tenant_id='primary' AND state_hash=?4
        AND token_sealed IS NOT NULL AND scopes=?5 AND client_id=?6 AND redirect_uri=?7)
      AND NOT EXISTS(SELECT 1 FROM sources WHERE name=?1 AND kind<>'gmail')
      THEN ?1 ELSE json_extract('{}','gmail-authorization') END,'gmail','pending',strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'))
    ON CONFLICT(name) DO NOTHING`).bind(row.source,current.client_slug,current.installed_at,current.state_hash,
      current.scopes,env.GOOGLE_CLIENT_ID,env.GOOGLE_OAUTH_REDIRECT_URI);
}
function sourceReceipt(source,complete,history) {
  const pending=googlePendingSql('?1');
  return prepare(`INSERT INTO sources(name,kind,status,created_at,stale_reason,last_ingest_at,sync_cursor,cursor_updated_at)
    VALUES(?1,'gmail',CASE WHEN ?2 THEN 'ready' ELSE 'error' END,strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch'),
      CASE WHEN ?2 THEN NULL ELSE 'GMAIL_REFRESH_PENDING' END,
      CASE WHEN ?2 THEN strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch') END,CASE WHEN ?2 THEN ?3 END,
      CASE WHEN ?2 THEN strftime('%Y-%m-%dT%H:%M:%fZ',unixepoch('subsec'),'unixepoch') END)
    ON CONFLICT(name) DO UPDATE SET
      status=CASE WHEN ${pending}>0 THEN 'pending' WHEN ?2 AND (sources.stale_reason IN ('GMAIL_REFRESH_PENDING','GOOGLE_CONTENT_PENDING') OR sources.stale_reason IS NULL) THEN 'ready' ELSE 'error' END,
      stale_reason=CASE WHEN ${pending}>0 THEN 'GOOGLE_CONTENT_PENDING' WHEN ?2 AND sources.stale_reason IN ('GMAIL_REFRESH_PENDING','GOOGLE_CONTENT_PENDING') THEN NULL
        WHEN NOT ?2 AND sources.stale_reason IS NULL THEN
          CASE WHEN sources.status='error' THEN 'INGEST_FAILED' ELSE 'GMAIL_REFRESH_PENDING' END ELSE sources.stale_reason END,
      last_ingest_at=CASE WHEN ?2 AND ${pending}=0 THEN excluded.last_ingest_at ELSE sources.last_ingest_at END,
      sync_cursor=CASE WHEN ?2 THEN excluded.sync_cursor ELSE sources.sync_cursor END,
      cursor_updated_at=CASE WHEN ?2 THEN excluded.cursor_updated_at ELSE sources.cursor_updated_at END
    WHERE sources.kind='gmail'`).bind(source,Number(complete),history);
}

function runReceipt(source,run,{complete=false,action=null,message=false}={}) {
  const pending=googlePendingSql('?2');
  return prepare(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,files_seen,
      docs_added,docs_updated,docs_unchanged,docs_refused,docs_failed,metrics_version,provider_check_complete,error)
    VALUES(?1,?2,'incremental',?3,CASE WHEN ?4 THEN CAST(unixepoch('subsec')*1000 AS INTEGER) END,?4 AND ${pending}=0,?5,?6,?7,?8,0,${pending},1,?4,
      CASE WHEN ${pending}>0 THEN 'GOOGLE_CONTENT_PENDING' WHEN ?4 THEN NULL ELSE 'GMAIL_REFRESH_PENDING' END)
    ON CONFLICT(run_id) DO UPDATE SET finished_at=excluded.finished_at,walk_complete=excluded.walk_complete,
      provider_check_complete=excluded.provider_check_complete,error=excluded.error,docs_failed=excluded.docs_failed,
      files_seen=sync_runs.files_seen+excluded.files_seen,docs_added=sync_runs.docs_added+excluded.docs_added,
      docs_updated=sync_runs.docs_updated+excluded.docs_updated,docs_unchanged=sync_runs.docs_unchanged+excluded.docs_unchanged`)
    .bind('gmail-v1:'+run.id,source,run.startedAt,Number(complete),Number(message),
      Number(action==='created'),Number(action==='updated'),Number(action==='unchanged'));
}

export function createGmailRefreshAdapter({env,row}) {
  const bound=parseGmailBinding(row.binding);
  if(row.kind!=='gmail' || bound.source!==row.source || row.source==='owner-notes' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(row.source))throw gmailRefreshError();
  const read=createGmailProposalReader({binding:row.binding,sourceName:row.source,
    deps:budget=>({env,expectedConsent:bound.consent,transport:(url,options)=>budget.request(url,options,
      {metadata:/\/(history|profile|token)$/.test(new URL(url).pathname)})})});
  async function build(proposal,state) {
    const cursor=state.cursor,c=parseGmailCursor(cursor),next=transitionGmailProposal(proposal,cursor);
    const run=c.run??JSON.parse(next.nextCursor).run;
    const receipts=action=>[sourceReceipt(row.source,next.complete,next.history),
      runReceipt(row.source,run,{complete:next.complete,action,message:proposal.type==='message'})];
    if(proposal.type==='start')return {...next,guards:receipts(null)};
    const current=row.mode==='laptop'?await installationAuthority(env):await authority(env);
    if(current.installation!==bound.installation || row.mode!=='laptop' && current.state_hash!==bound.consent)throw gmailRefreshError();
    const guards=[authorizationGuard(env,row,current)];
    if(proposal.type!=='message')return {...next,guards:[...guards,...receipts(null)]};
    const id=c.pending.ids[0],result=proposal.result;
    if(!result || !['ok','removed','excluded','unsupported'].includes(result.outcome))throw gmailRefreshError();
    if(result.outcome!=='ok') {
      if(result.source_id!==id || result.source_type!==row.source || result.cursor_blocking)throw gmailRefreshError();
      // Provider removal is current-state uncertainty, not deletion authority.
      // Keep canonical history and durably account for the event before moving.
      const prior=await env.DB.prepare('SELECT 1 AS present FROM documents WHERE source=? AND source_id=? AND deleted_at IS NULL').bind(row.source,id).first();
      const obligation=result.outcome==='unsupported'?'GMAIL_CLOUD_BODY_PENDING'
        :result.outcome==='removed'||prior?'GMAIL_CLOUD_CURRENT_STATE_PENDING':null;
      guards.push(googleContentObligation(row.source,id,obligation));
      return {...next,guards:[...guards,...receipts(null)]};
    }
    const incoming=result.envelope;
    if(incoming?.source_type!==row.source || incoming.source_id!==id || incoming.source_original_receipt ||
      incoming.metadata?.part_of || incoming.metadata?.family_of || incoming.metadata?.part_count ||
      !gmailLabelDecision(incoming.metadata?.labels,{since:bound.since,
        internalDate:incoming.occurred_at?String(Date.parse(incoming.occurred_at)):null}).allowed ||
      Object.keys(incoming.partial_flags??{}).some(k=>!['attachments_omitted','attachments_omitted_count','body_parts_unreadable'].includes(k)))throw gmailRefreshError();
    const omission=incoming.partial_flags?.attachments_omitted?'GMAIL_CLOUD_ATTACHMENTS_PENDING'
      :incoming.partial_flags?.body_parts_unreadable?'GMAIL_CLOUD_BODY_PENDING':null;
    guards.push(googleContentObligation(row.source,id,omission));
    const envelope=restampFirstPartySourceProvenance(sanitizeEnvelope(incoming),{textSource:'native',textReliable:!omission && incoming.text_reliable===true});
    if(scanEnvelope(envelope).shouldRefuse || new TextEncoder().encode(envelope.content).length>1_000_000 ||
      chunkText(envelope.content,{header:envelope.title?'['+envelope.title+']':'',...chunkGeometry(env)}).length>20) {
      guards.push(googleContentObligation(row.source,id,'GMAIL_CLOUD_CONTENT_PENDING'));
      return {...next,guards:[...guards,...receipts(null)]};
    }
    const removed=await env.DB.prepare('SELECT 1 AS removed FROM owner_removals WHERE family_uid=? AND restored_at IS NULL').bind(row.source+':'+id).first();
    const allow=removed?'EXISTS':'NOT EXISTS';
    guards.push(prepare(`/* gmail_owner_removal_guard */ INSERT INTO sources(name,kind,status,created_at)
      VALUES(CASE WHEN ${allow}(SELECT 1 FROM owner_removals WHERE family_uid=?2 AND restored_at IS NULL)
        THEN ?1 ELSE json_extract('{}','gmail-owner-removal') END,'gmail','pending','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(row.source,row.source+':'+id));
    if(removed)return {...next,guards:[...guards,...receipts(null)]};
    const retained=await env.DB.prepare(`SELECT
      EXISTS(SELECT 1 FROM documents WHERE source=?1 AND source_id=?2 AND deleted_at IS NULL) AS present,
      EXISTS(SELECT 1 FROM document_family_index WHERE family_doc_uid=?3 AND live=1 AND doc_uid<>?3)
        OR EXISTS(SELECT 1 FROM documents WHERE doc_uid>=?4 AND doc_uid<?5)
        OR EXISTS(SELECT 1 FROM documents WHERE doc_uid=?3 AND (json_type(meta,'$.part_of') IS NOT NULL OR json_type(meta,'$.family_of') IS NOT NULL)) AS family`)
      .bind(row.source,id,row.source+':'+id,row.source+':'+id+'#part',row.source+':'+id+'#paru').first();
    if(retained?.family || omission && retained?.present) {
      if(retained?.family)guards.push(googleContentObligation(row.source,id,omission??'GMAIL_CLOUD_CONTENT_PENDING'));
      return {...next,guards:[...guards,...receipts(null)]};
    }
    const textBytes=new TextEncoder().encode(envelope.content).length;
    if(textBytes>1_000_000)throw gmailRefreshError();
    const digest=await gmailDigest(JSON.stringify([GMAIL_BRIDGE_VERSION,cursor,envelope]));
    const prepared=await prepareD1RefreshDocument(env,envelope,{digest,observedAt:c.pending.observedAt});
    if(!prepared.atomic_statements)return {...next,guards:[...guards,...receipts('unchanged')]};
    // Keep canonical order: open the document revision, then queue old-vector
    // deletions before replacing chunks, queue new vectors and finalize text.
    // Both lists and the source/run receipts enter ONE fenced transaction.
    const statements=prepared.atomic_statements;
    return {...next,guards,item:{id,revision:String(next.sequence)+':'+digest,order:next.sequence,payloadHash:await preparedPayloadDigest(statements),
      textBytes,chunks:prepared.chunks,statements:statements.slice(0,1),debt:[...statements.slice(1),...receipts(prepared.action)]}};
  }
  return {binding:row.binding,cursorFormat:GMAIL_CURSOR_FORMAT,bridgeVersion:GMAIL_BRIDGE_VERSION,origins:GMAIL_ORIGINS,
    async next({cursor,budget}) {
      // The coordinator has acquired both leases before this first read.
      if(parseGmailCursor(cursor).active) {
        const current=await authority(env);
        if(current.installation!==bound.installation || current.state_hash!==bound.consent)throw gmailRefreshError();
      }
      return build(await read({cursor,budget}),{cursor});
    },fromLaptop:build};
}

export const GMAIL_REFRESH_ADAPTERS=Object.freeze({gmail:createGmailRefreshAdapter});
