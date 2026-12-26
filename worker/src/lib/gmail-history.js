import {holdRead,dueReads} from './refresh-item-retry.js';
import {historyChunks} from './dedupe.js';
import { prepare, preparedPayloadDigest } from './commit-boundary.js';
import { prepareD1RefreshDocument, expectedD1ContentHash, chunkText, chunkGeometry } from './store.js';
import { maskMailEnvelope, sanitizeEnvelope, scanEnvelope } from './secret-scan.js';
import { restampFirstPartySourceProvenance } from './provenance-receipt.js';
import { gmailLabelDecision } from './gmail-policy.js';
import { gmailDigest, parseGmailBinding, gmailRefreshError } from './gmail-refresh-protocol.js';
import { gmailAuthority, authorizationGuard } from './gmail-refresh.js';
import { HISTORY_CURSOR_FORMAT, HISTORY_BRIDGE_VERSION, parseHistoryCursor, transitionHistory } from './gmail-history-protocol.js';
import {gmailAttachmentContext,publicAttachmentContext,attachmentProofGuard} from './gmail-attachment-state.js';
import {buildGmailAttachmentUnit} from './gmail-attachment-refresh.js';
import {GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED} from './google-content-debt.js';
const guard=(predicate,...args)=>prepare(`INSERT INTO sources(name,kind,status,created_at) VALUES(CASE WHEN ${predicate}
  THEN 'gmail' ELSE json_extract('{}','refresh-fence') END,'gmail','error','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(...args);
export function createGmailHistoryAdapter({env,row}) {
  const binding=parseGmailBinding(row.binding);
  if(row.mode!=='laptop' || row.kind!=='gmail' || binding.source!==row.source)throw gmailRefreshError();
  return {binding:row.binding,cursorFormat:HISTORY_CURSOR_FORMAT,bridgeVersion:HISTORY_BRIDGE_VERSION,
    async proposalContext(cursor) {
      const c=parseHistoryCursor(cursor);
      return c.pending?publicAttachmentContext(await gmailAttachmentContext(env,row.source,c.pending.ids[0],c.pending.attachments)):null;
    },
    async fromLaptop(proposal,state) {
      const current=await gmailAuthority(env);
      if(current.installation!==binding.installation || current.state_hash!==binding.consent)throw gmailRefreshError();
      const c=parseHistoryCursor(state.cursor);
      if(proposal?.type==='retry') {
        if(Object.keys(proposal).sort().join(',')!=='from,type')throw gmailRefreshError();
        const rows=await env.DB.prepare("SELECT item_id FROM refresh_history_items WHERE source=? AND state='blocked' ORDER BY item_id LIMIT 100").bind(row.source).all();
        proposal={...proposal,ids:(rows.results??[]).map(x=>x.item_id)};
      }
      if(proposal?.type==='page' && c.phase==='catchup' && Array.isArray(proposal.page?.ids) && proposal.page.ids.length<100) {
        const ids=[...proposal.page.ids];
        for(const id of await dueReads(env,row.source,Date.now()))if(ids.length<100&&!ids.includes(id))ids.push(id);
        proposal={...proposal,page:{...proposal.page,ids}};
      }
      let next=transitionHistory(proposal,state.cursor),n=parseHistoryCursor(next.nextCursor);
      const guards=[authorizationGuard(env,{...row,mode:'cloud'},current)];
      const tail=[];
      if(proposal.type==='retry') {
        guards.push(prepare("UPDATE refresh_history_items SET state='pending',obligation=NULL WHERE source=?1 AND item_id IN (SELECT value FROM json_each(?2))").bind(row.source,JSON.stringify(proposal.ids)));
        tail.push(prepare('UPDATE refresh_history_loads SET catchup_done=0 WHERE source=?').bind(row.source));
      }
      if(proposal.type==='page') {
        const key=JSON.stringify(c.phase==='inventory'?c.pageToken:[c.history,c.continuation]);
        guards.push(prepare('INSERT INTO refresh_history_pages(source,epoch,phase,page_key) VALUES(?,?,?,?)')
          .bind(row.source,c.epoch,c.phase,key));
        // One JSON bind avoids both the D1 bind limit and a 500-statement page.
        guards.push(prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state)
          SELECT ?1,value,?2,'pending' FROM json_each(?3) WHERE 1
          ON CONFLICT(source,item_id) DO UPDATE SET epoch=excluded.epoch,state='pending',
          obligation=CASE WHEN obligation GLOB '*ITEM_CLOUD_RETRY*' THEN obligation END`)
          .bind(row.source,c.epoch,JSON.stringify(proposal.page.ids)));
      }
      if(proposal.type==='catchup')tail.push(prepare('UPDATE refresh_history_loads SET catchup_done=0 WHERE source=?').bind(row.source));
      if(proposal.type==='expired') {
        tail.push(prepare('UPDATE refresh_history_loads SET baseline_done=0,catchup_done=0 WHERE source=?').bind(row.source));
        // A fresh complete inventory will see anything newly eligible. Prior
        // exclusions without canonical data have nothing to reconcile; retained
        // data still needs explicit reconciliation, even if its receipt is wrong.
        tail.push(prepare(`UPDATE refresh_history_items SET epoch=? WHERE source=? AND state='excluded'
          AND NOT EXISTS(SELECT 1 FROM documents d WHERE d.source=refresh_history_items.source
            AND d.source_id=refresh_history_items.item_id AND d.deleted_at IS NULL)`).bind(n.epoch,row.source));
      }
      const phaseTail=()=>[
        ...(c.phase==='inventory'&&n.phase==='catchup'?[prepare('UPDATE refresh_history_loads SET baseline_done=1 WHERE source=?').bind(row.source)]:[]),
        ...(n.phase==='ready'?[prepare('UPDATE refresh_history_loads SET catchup_done=1 WHERE source=? AND baseline_done=1').bind(row.source)]:[])];
      if(proposal.type==='defer') {
        const id=c.pending.ids[0];
        guards.push(guard("EXISTS(SELECT 1 FROM refresh_history_items WHERE source=? AND item_id=? AND epoch=? AND state=?)",
          row.source,id,c.epoch,c.pending.attachments?'blocked':'pending'));
        guards.push(await holdRead(env,row.source,id,c.pending.attachments?'attachment':'message',Date.now()));
        return {...next,coverage:'blocked',guards:[...guards,...phaseTail()]};
      }
      if(proposal.type==='attachment') {
        const id=c.pending.ids[0];
        guards.push(guard("EXISTS(SELECT 1 FROM refresh_history_items WHERE source=? AND item_id=? AND epoch=? AND state='blocked')",row.source,id,c.epoch));
        return buildGmailAttachmentUnit({env,row,cursor:state.cursor,proposal,next,guards:[...guards,...phaseTail()],receipts:()=>[],observedAt:Date.now(),
          completion:({obligation,outcomes,unfinished,body})=>{
            const accounted=obligation==='GMAIL_CLOUD_ATTACHMENTS_PENDING'&&!unfinished&&!body&&
              outcomes.length===c.pending.attachments.total&&outcomes.every(x=>x?.complete===true);
            return [prepare(`UPDATE refresh_history_items SET state=?,obligation=CASE
              WHEN ?2='GMAIL_CLOUD_ATTACHMENTS_PENDING' AND obligation GLOB '*ITEM_CLOUD_RETRY*' THEN obligation ELSE ?2 END WHERE source=? AND item_id=? AND epoch=?`)
              .bind(obligation?'blocked':'loaded',accounted?GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED:obligation,row.source,id,c.epoch)];
          }});
      }
      if(proposal.type!=='message')return {...next,guards:[...guards,...tail,...phaseTail()]};
      const id=proposal.id,result=proposal.result;
      guards.push(guard(`EXISTS(SELECT 1 FROM refresh_history_items WHERE source=? AND item_id=? AND epoch=? AND state='pending')`,row.source,id,c.epoch));
      if(!result || !['loaded','excluded','blocked'].includes(result.outcome))throw gmailRefreshError();
      let outcome=result.outcome,envelope,hash=null,prepared,expectedChunks=null;
      if(outcome==='loaded') {
        let incoming=maskMailEnvelope(result.envelope);
        // Validate original identity before a safety placeholder can replace
        // its fields. Withholding content never grants new identity authority.
        if(incoming?.source_type!==row.source||incoming.source_id!==id||incoming.source_original_receipt||
          incoming.metadata?.part_of||incoming.metadata?.family_of||incoming.metadata?.part_count||
          typeof incoming.content!=='string'||!gmailLabelDecision(incoming.metadata?.labels,{since:binding.since,
            internalDate:incoming.occurred_at?String(Date.parse(incoming.occurred_at)):null}).allowed)throw gmailRefreshError();
        const manifest=incoming?.metadata?.gmail_attachment_manifest;
        if(manifest) {
          if(!Array.isArray(manifest)||!manifest.length||manifest.length>1000||!manifest.every(x=>/^1(?:\.[1-9][0-9]*)*$/.test(x?.mimePartPath??'')))throw gmailRefreshError();
          const prior=await gmailAttachmentContext(env,row.source,id,null),md=incoming.metadata;
          if(result.attachmentsComplete) {
            if(!prior?.complete||prior.meta.gmail_attachment_revision!==md.gmail_attachment_revision)throw gmailRefreshError();
            const proofs=prior.meta.gmail_attachment_outcomes.flatMap(x=>x.proofs);
            if(proofs.length)guards.push(attachmentProofGuard(row.source,proofs));
          }
          md.gmail_attachment_outcomes=prior?.meta.gmail_attachment_revision===md.gmail_attachment_revision?prior.meta.gmail_attachment_outcomes??[]:[];
          md.gmail_attachment_body_pending=!!incoming.partial_flags?.body_parts_unreadable;
          if(scanEnvelope(incoming).shouldRefuse) {
            const delivery=scanEnvelope({source_type:'gmail',content:JSON.stringify(md.gmail_attachment_context)}).shouldRefuse
              ?{sender:'withheld sender',sentAt:null,receivedAt:incoming.occurred_at,uri:incoming.uri}:md.gmail_attachment_context;
            incoming={source_type:row.source,source_id:id,title:'Email body withheld for credential safety',
              content:'The email body was withheld by the credential safety check; attachment readings are accounted for separately.',
              occurred_at:incoming.occurred_at,date_source:incoming.date_source,date_reliable:incoming.date_reliable,uri:incoming.uri,
              metadata:{category:row.source,extracted_as:'gmail',labels:md.labels,gmail_attachment_manifest:manifest,
                gmail_attachment_revision:md.gmail_attachment_revision,gmail_attachment_context:delivery,
                gmail_attachment_outcomes:md.gmail_attachment_outcomes,gmail_attachment_body_pending:true}};
          }
        }
        if(incoming?.source_type!==row.source || incoming.source_id!==id || incoming.source_original_receipt ||
          incoming.metadata?.part_of || incoming.metadata?.family_of || incoming.metadata?.part_count ||
          typeof incoming.content!=='string' || new TextEncoder().encode(incoming.content).length>450000 ||
          !gmailLabelDecision(incoming.metadata?.labels,{since:binding.since,
            internalDate:incoming.occurred_at?String(Date.parse(incoming.occurred_at)):null}).allowed)throw gmailRefreshError();
        envelope=restampFirstPartySourceProvenance(sanitizeEnvelope(incoming),{textSource:'native',textReliable:incoming===result.envelope&&incoming.text_reliable===true});
        if(scanEnvelope(envelope).shouldRefuse || Object.keys(incoming.partial_flags??{}).some(k=>
          !manifest||!['attachments_omitted','attachments_omitted_count','body_parts_unreadable'].includes(k)))outcome='blocked';
        // An owner removal or legacy structural family is an explicit coverage
        // obligation; a baseline must never resurrect or duplicate it.
        const conflict=await env.DB.prepare(`SELECT 1 present FROM owner_removals WHERE family_uid=?1 AND restored_at IS NULL
          UNION ALL SELECT 1 FROM documents WHERE source=?2 AND source_id<>?3 AND (json_extract(meta,'$.part_of') IN (?1,?3) OR json_extract(meta,'$.family_of') IN (?1,?3))
          AND (?4=0 OR NOT COALESCE((json_extract(meta,'$.extracted_as')='gmail_attachment' AND json_extract(meta,'$.family_of')=?1
            AND json_extract(meta,'$.attachment.parent_message_id')=?3 AND substr(source_id,1,length(?3)+5)=?3||'#mime'),0)) LIMIT 1`)
          .bind(row.source+':'+id,row.source,id,Number(!!manifest)).first();
        if(conflict)outcome='blocked';
        if(outcome==='loaded') {
          guards.push(guard(`NOT EXISTS(SELECT 1 FROM owner_removals WHERE family_uid=? AND restored_at IS NULL)`,row.source+':'+id));
          expectedChunks=chunkText(envelope.content,{header:envelope.title?'['+envelope.title+']':'',...chunkGeometry(env)}).length;
          if(expectedChunks>20)outcome='blocked';
          if(outcome==='loaded') {
          if(manifest) {
            const md=envelope.metadata;
            guards.push(prepare(`UPDATE documents SET meta=json_set(meta,'$.gmail_attachment_manifest',json(?3),
              '$.gmail_attachment_revision',?4,'$.gmail_attachment_context',json(?5),'$.gmail_attachment_outcomes',json(?6),
              '$.gmail_attachment_body_pending',json(?7)) WHERE source=?1 AND source_id=?2 AND deleted_at IS NULL`)
              .bind(row.source,id,JSON.stringify(md.gmail_attachment_manifest),md.gmail_attachment_revision,
                JSON.stringify(md.gmail_attachment_context),JSON.stringify(md.gmail_attachment_outcomes),JSON.stringify(md.gmail_attachment_body_pending)));
          }
          hash=await expectedD1ContentHash(env,envelope);
          prepared=await prepareD1RefreshDocument(env,envelope,{digest:await gmailDigest(JSON.stringify([HISTORY_BRIDGE_VERSION,state.cursor,envelope])),observedAt:Date.now()});
          }
        }
      }
      if(outcome==='excluded') {
        // Policy/delete evidence cannot erase a retained record. Keep it visible
        // for the existing reviewed removal/reconciliation flow.
        const prior=await env.DB.prepare('SELECT 1 present FROM documents WHERE source=? AND source_id=? AND deleted_at IS NULL').bind(row.source,id).first();
        if(prior)outcome='blocked';
        else guards.push(guard('NOT EXISTS(SELECT 1 FROM documents WHERE source=? AND source_id=? AND deleted_at IS NULL)',row.source,id));
      }
      if(outcome!=='loaded'&&n.pending?.attachments) {
        next=transitionHistory({...proposal,result:{...result,outcome}},state.cursor);n=parseHistoryCursor(next.nextCursor);
      }
      const md=envelope?.metadata;
      const attachmentMissing=md?.gmail_attachment_manifest&&(!result.attachmentsComplete||
        md.gmail_attachment_outcomes.some(x=>!['extracted','inline_excluded'].includes(x.status)));
      const obligation=attachmentMissing?(result.attachmentsComplete&&!md.gmail_attachment_body_pending
        ?GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED:'GMAIL_CLOUD_ATTACHMENTS_PENDING'):md?.gmail_attachment_body_pending?'GMAIL_CLOUD_BODY_PENDING'
        :outcome==='blocked'?'GMAIL_HISTORY_CONTENT_PENDING':null;
      const coverage=obligation?'blocked':outcome;
      const receipt=prepare(`UPDATE refresh_history_items SET state=?,content_hash=?,expected_chunks=?,obligation=CASE
        WHEN ?4='GMAIL_CLOUD_ATTACHMENTS_PENDING' AND obligation GLOB '*ITEM_CLOUD_RETRY*' THEN obligation ELSE ?4 END WHERE source=? AND item_id=? AND epoch=?`)
        .bind(coverage,hash,expectedChunks,obligation,row.source,id,c.epoch);
      if(outcome==='loaded')tail.unshift(guard(`EXISTS(SELECT 1 FROM documents d WHERE d.source=? AND d.source_id=? AND d.content_hash=?
        AND d.deleted_at IS NULL AND ?4>0 AND ${historyChunks("?4","d")})`,row.source,id,hash,expectedChunks));
      // A canonical accepted-part proof and the obligation receipt are in the
      // same item transaction, after text/chunks/outbox finalization.
      const statements=prepared?.atomic_statements;
      if(!statements)return {...next,coverage,guards:[...guards,...tail,...phaseTail(),receipt]};
      return {...next,coverage,guards,item:{id,revision:String(n.sequence)+':'+hash,order:n.sequence,
        payloadHash:await preparedPayloadDigest(statements),textBytes:new TextEncoder().encode(envelope.content).length,chunks:prepared.chunks,
        statements:statements.slice(0,1),debt:[...statements.slice(1),...tail,...phaseTail(),receipt]}};
    }};
}
