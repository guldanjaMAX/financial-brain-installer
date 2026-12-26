import {prepare,preparedPayloadDigest} from './commit-boundary.js';
import {prepareD1RefreshDocument,expectedD1ContentHash,chunkText,chunkGeometry} from './store.js';
import {maskMailEnvelope,scanEnvelope,sanitizeEnvelope} from './secret-scan.js';
import {restampFirstPartySourceProvenance} from './provenance-receipt.js';
import {googleContentObligation} from './google-content-debt.js';
import {gmailDigest,gmailRefreshError} from './gmail-refresh-protocol.js';
import {EMAIL_ATTACHMENT_LIMITS,attachmentIsExcluded} from './email-attachments.js';
import {gmailAttachmentContext,attachmentParts,attachmentStatuses,attachmentProofGuard,
  attachmentMetadataStatement,ATTACHMENT_STAGED_MAX_BYTES} from './gmail-attachment-state.js';

export function gmailRemovalGuard(source,id,removed=false) {
  return prepare(`/* gmail_owner_removal_guard */ INSERT INTO sources(name,kind,status,created_at)
    VALUES(CASE WHEN ${removed?'EXISTS':'NOT EXISTS'}(SELECT 1 FROM owner_removals WHERE family_uid=?2 AND restored_at IS NULL)
      THEN ?1 ELSE json_extract('{}','gmail-owner-removal') END,'gmail','pending','1970-01-01') ON CONFLICT(name) DO NOTHING`).bind(source,source+':'+id);
}

/** One physical child and its current readback, staged remainder, omission
 * accounting and cursor enter the existing lease/epoch-fenced transaction. */
export async function buildGmailAttachmentUnit({env,row,cursor,proposal,next,guards,receipts,observedAt,completion}) {
  const c=JSON.parse(cursor),position=c.pending.attachments,id=c.pending.ids[0],result=proposal.result;
  const context=await gmailAttachmentContext(env,row.source,id,position);
  if(!context||!result||!attachmentStatuses.has(result.status))throw gmailRefreshError();
  guards.push(gmailRemovalGuard(row.source,id,context.removed));
  if(context.removed)return {...next,guards:[...guards,
    ...(completion?completion({obligation:'GMAIL_HISTORY_CONTENT_PENDING',outcomes:[],unfinished:false,body:true,removed:true}):[googleContentObligation(row.source,id,null)]),...receipts(null)]};
  if(!context.descriptor||!context.meta)throw gmailRefreshError();
  const excluded=attachmentIsExcluded(context.descriptor);
  if(position.part===0&&!result.removed&&result.counted!==!excluded&&result.status!=='inline_excluded')throw gmailRefreshError();
  const outcomes=[...(context.meta.gmail_attachment_outcomes??[])];
  if(result.retained) {
    if(!context.retained||position.part!==0||result.partCount!==0||result.status!==context.outcome.status||result.size!==context.outcome.size)throw gmailRefreshError();
    if(context.outcome.proofs.length)guards.push(attachmentProofGuard(row.source,context.outcome.proofs));
    return {...next,guards:[...guards,...completionStatements(),...receipts(null)]};
  }
  let envelope,parts,staged=null;
  if(position.part>0) {
    if(!result.staged||result.envelope||result.status!==context.stagedStatus||result.size!==context.stagedSize)throw gmailRefreshError();
    envelope=context.stagedPart;
    staged=context.meta.gmail_attachment_staged;
  } else {
    if(result.staged||result.partCount<0||!Number.isSafeInteger(result.size)||result.size<0)throw gmailRefreshError();
    const descriptor=context.descriptor;
    if(result.status==='inline_excluded') {
      if(!excluded||result.envelope||result.partCount!==0)throw gmailRefreshError();
      outcomes[position.index]={status:result.status,size:0,proofs:[],complete:true};
      return {...next,guards:[...guards,attachmentMetadataStatement(row.source,context.anchor,outcomes,null),...completionStatements(),...receipts(null)]};
    }
    const incoming=maskMailEnvelope(result.envelope),attachment=incoming?.metadata?.attachment;
    if(incoming?.source_type!==row.source||incoming.source_id!==id+'#mime'+descriptor.mimePartPath||
      incoming.metadata?.family_of!==row.source+':'+id||incoming.metadata?.part_of||incoming.source_original_receipt||
      attachment?.parent_message_id!==id||attachment.mime_part_path!==descriptor.mimePartPath||attachment.status!==result.status||
      typeof incoming.content!=='string'||new TextEncoder().encode(JSON.stringify(incoming)).length>ATTACHMENT_STAGED_MAX_BYTES||
      scanEnvelope(incoming).shouldRefuse)throw gmailRefreshError();
    if(['extracted','incomplete'].includes(result.status)&&result.size>EMAIL_ATTACHMENT_LIMITS.fileBytes)throw gmailRefreshError();
    const safe=restampFirstPartySourceProvenance(sanitizeEnvelope(incoming),{textSource:'native',textReliable:result.status==='extracted'&&incoming===result.envelope&&incoming.text_reliable===true});
    parts=attachmentParts(safe,chunkGeometry(env));
    if(parts.length!==result.partCount||!parts.length)throw gmailRefreshError();
    envelope=parts[0];
    if(parts.length>1)staged={index:position.index,parts,status:result.status,size:result.size};
    outcomes[position.index]={status:result.status,size:result.size,proofs:[],complete:false};
  }
  const chunks=chunkText(envelope.content,{header:envelope.title?'['+envelope.title+']':'',...chunkGeometry(env)}).length;
  if(chunks<1||chunks>20)throw gmailRefreshError();
  const hash=await expectedD1ContentHash(env,envelope);
  const proofs=[...(outcomes[position.index]?.proofs??[])];
  if(proofs.length!==position.part)throw gmailRefreshError();
  proofs.push({source_id:envelope.source_id,hash,chunks});
  const last=position.part+1===result.partCount;
  outcomes[position.index]={status:result.status,size:result.size,proofs,complete:last};
  if(last)staged=null;
  const digest=await gmailDigest(JSON.stringify(['gmail-attachment-v1',cursor,envelope]));
  const prepared=await prepareD1RefreshDocument(env,envelope,{digest,observedAt});
  const tail=[attachmentProofGuard(row.source,proofs),attachmentMetadataStatement(row.source,context.anchor,outcomes,staged),...completionStatements(),...receipts(prepared.action)];
  const statements=prepared.atomic_statements;
  if(!statements)return {...next,guards:[...guards,...tail]};
  return {...next,guards,item:{id:envelope.source_id,revision:String(next.sequence)+':'+digest,order:next.sequence,
    payloadHash:await preparedPayloadDigest([...statements,...tail]),textBytes:new TextEncoder().encode(envelope.content).length,chunks,
    statements:statements.slice(0,1),debt:[...statements.slice(1),...tail]}};

  function completionStatements() {
    const pending=JSON.parse(next.nextCursor).pending?.attachments;
    const unfinished=!!pending || outcomes.length!==position.total || Array.from(outcomes).some(x=>!x?.complete);
    const missing=outcomes.some(x=>!x||!x.complete||!['extracted','inline_excluded'].includes(x.status));
    const body=context.meta.gmail_attachment_body_pending;
    const obligation=unfinished?'GMAIL_CLOUD_ATTACHMENTS_PENDING':body?(!completion&&context.withheld?'GMAIL_CLOUD_BODY_RECHECKED':'GMAIL_CLOUD_BODY_PENDING'):missing?'GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED':null;
    return completion?completion({obligation,outcomes,unfinished,body}):[googleContentObligation(row.source,id,obligation)];
  }
}
