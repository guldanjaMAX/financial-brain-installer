import { UNREAD_REASONS } from './unread-inputs.js';
import { prepare } from './commit-boundary.js';
import { keptCopyPart, keptCopyWords } from './kept-copies.js';

export const GOOGLE_CONTENT_PENDING = 'GOOGLE_CONTENT_PENDING';
export const GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED = 'GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED';

// Reuse the managed-history item ledger. An accounted provider event can be
// covered, but its missing content cannot disappear in a later quiet window.
// These inert statements must share the source fence and covered cursor batch.
export function googleContentObligation(source, id, obligation) {
  return obligation
    ? prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation)
        VALUES(?,?,0,'blocked',?) ON CONFLICT(source,item_id) DO UPDATE SET
        state='blocked',obligation=CASE WHEN excluded.obligation='GMAIL_CLOUD_ATTACHMENTS_PENDING'
          AND refresh_history_items.obligation GLOB '*ITEM_CLOUD_RETRY*' THEN refresh_history_items.obligation ELSE excluded.obligation END`).bind(source,id,obligation)
    : prepare(`DELETE FROM refresh_history_items WHERE source=? AND item_id=?
        AND state='blocked' AND (obligation GLOB '*_CLOUD_*' OR obligation='GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED')`).bind(source,id);
}

export const googlePendingSql = source =>
  `(SELECT count(*) FROM refresh_history_items WHERE source=${source} AND state='blocked')`;

// An accounted file still needs a coverage note, but has no remaining
// provider work. Produce the existing content-free unread-input wire shape
// in the same transaction as the final child, including on quiet checks.
export const gmailPendingSql = source =>
  `(SELECT count(*) FROM refresh_history_items WHERE source=${source} AND state='blocked'
    AND obligation IS NOT 'GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED')`;
export function gmailUnreadSql(source) {
  const counts = UNREAD_REASONS.map(reason => reason === 'attachment' ? 'count(*)' : '0');
  return `(SELECT CASE WHEN count(*)>0 THEN 'unread_inputs_v1:' ||
    json_object('counts',json_array(${counts.join(',')}),'retrying',0,'review',count(*),'previous',NULL) END
    FROM refresh_history_items WHERE source=${source} AND state='blocked' AND obligation='GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED')`;
}

export function googleContentNotice(obligation) {
  if (!obligation) return '';
  const missing = /ATTACHMENTS/.test(obligation) ? 'Attachment text is missing.'
    : /BODY/.test(obligation) ? 'A complete readable message body is missing.'
    : /CURRENT_STATE|REMOV|RECONCILE|PERMISSION|FOLDER/.test(obligation)
      ? 'The retained record is historical; its current provider state is unverified.'
      : 'A complete current file reading is missing; retained text is historical.';
  return `[Google content pending] ${missing}`;
}

export function withGoogleContentNotice(text, obligation) {
  const notice=googleContentNotice(obligation),value=String(text??'');
  return notice && !value.startsWith(notice) ? notice+'\n'+value : value;
}

// Targets have already passed the caller's document authorization. Read only
// their closed obligation codes, never sibling text, identities or filenames.
// With `kept` the same read also says which files are saved copies that the
// owner kept after the file left the Drive.
export async function attachGoogleContentDebt(env, rows, { kept=false }={}) {
  const targets=rows.filter(r=>['gmail','drive'].includes(r.source_kind));
  if(!targets.length)return rows;
  const byId=new Map(), copies=new Map();
  for(let offset=0;offset<targets.length;offset+=80) {
    const batch=targets.slice(offset,offset+80), part=kept?keptCopyPart(batch):null;
    const read=async part=>env.DB.prepare(`/* google_content_status */ SELECT d.doc_uid,h.obligation${part?',NULL AS ingested_at,NULL AS listed_at,NULL AS gone':''}
        FROM documents d JOIN refresh_history_items h ON h.source=d.source AND h.state='blocked'
        AND h.item_id=CASE WHEN json_valid(d.meta) AND json_extract(d.meta,'$.extracted_as')='gmail_attachment'
          AND json_type(d.meta,'$.attachment.parent_message_id')='text'
          AND json_extract(d.meta,'$.family_of')=d.source||':'||json_extract(d.meta,'$.attachment.parent_message_id')
          AND substr(d.source_id,1,length(json_extract(d.meta,'$.attachment.parent_message_id'))+5)=json_extract(d.meta,'$.attachment.parent_message_id')||'#mime'
          THEN json_extract(d.meta,'$.attachment.parent_message_id')
          WHEN json_valid(d.meta) AND json_type(d.meta,'$.part_of')='text'
          THEN CASE WHEN substr(json_extract(d.meta,'$.part_of'),1,length(d.source)+1)=d.source||':'
            THEN substr(json_extract(d.meta,'$.part_of'),length(d.source)+2) ELSE json_extract(d.meta,'$.part_of') END
          ELSE d.source_id END
        WHERE d.doc_uid IN (${batch.map(()=>'?').join(',')}) AND d.deleted_at IS NULL${part?'\n        UNION ALL '+part.sql:''}`)
        .bind(...batch.map(r=>r.doc_uid),...part?[part.value]:[]).all();
    try {
      // Without the tables of the saved copies this stays the read it always was.
      const result=await read(part).catch(error=>{
        if(!part||!/no such (?:table|column)/.test(String(error?.message)))throw error;
        return read(null);
      });
      for(const row of result.results??[])
        if(row.listed_at)copies.set(row.doc_uid,keptCopyWords(row,env.BRAIN_TIMEZONE));
        else byId.set(row.doc_uid,row.obligation);
    } catch(error) {
      // Old schemas have no cloud debt. An unavailable current-schema read is
      // uncertainty, never permission to certify retained evidence as current.
      if(!/no such table: refresh_history_items/.test(String(error?.message)))
        for(const row of batch)byId.set(row.doc_uid,'GOOGLE_CURRENT_STATE_PENDING');
    }
  }
  return rows.map(row=>copies.get(row.doc_uid)?{...row,kept_copy:copies.get(row.doc_uid)}:row)
    .map(row=>byId.has(row.doc_uid)?{...row,google_content_obligation:byId.get(row.doc_uid),
    text:withGoogleContentNotice(row.text,byId.get(row.doc_uid))}:row);
}

export async function attachGoogleContentCounts(env, rows) {
  const result=[];
  for(const row of rows) {
    if(row.stale_reason!==GOOGLE_CONTENT_PENDING){result.push(row);continue;}
    let count;
    try {count=await env.DB.prepare(`SELECT count(*) n FROM refresh_history_items WHERE source=? AND state='blocked' AND obligation IS NOT 'GMAIL_HISTORY_ATTACHMENTS_ACCOUNTED'`)
      .bind(row.name).first();} catch { /* metadata failure cannot discard an otherwise supported answer */ }
    const measured=Number.isSafeInteger(count?.n)&&count.n>=0;
    result.push({...row,content_pending_count:measured?count.n:null,
      ...(!measured?{content_pending_unavailable:true}:{})});
  }
  return result;
}

export function googleContentSummary(source) {
  const count=Number.isSafeInteger(source.content_pending_count)?source.content_pending_count:null;
  const label=source.kind==='gmail'?(count===1?'message':'messages'):(count===1?'file':'files');
  return `Catching up${count===null?'':`: ${count} ${label}`}. Missing content or current provider state is still being accounted for. Healthy updates continue.`;
}

export function driveContentObligation(reason) {
  return ['source_unavailable','file_unavailable','trashed','out_of_scope','current_state_unverified'].includes(reason)
    ? 'DRIVE_CLOUD_CURRENT_STATE_PENDING'
    : reason==='permission_denied'?'DRIVE_CLOUD_PERMISSION_PENDING':'DRIVE_CLOUD_EXTRACTION_PENDING';
}
