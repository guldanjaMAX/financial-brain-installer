/** Files attached to Outlook mail, read in the cloud after the mail itself is
 * saved: newest mail first, one file at a time, with the size, type and safety
 * rules of Gmail. A scan or a picture gets a note with its name; its words are
 * read only by a computer. The mail's own record says how far its files are, so
 * the saved position stays small and an earlier version can still read it. */
import {nextItemRetry} from './item-retry.js';
import {prepare,preparedPayloadDigest} from './commit-boundary.js';
import {prepareD1RefreshDocument,chunkGeometry} from './store.js';
import {restampFirstPartySourceProvenance} from './provenance-receipt.js';
import {EMAIL_ATTACHMENT_LIMITS,attachmentIsExcluded,attachmentPreflightStatus,extractEmailAttachments} from './email-attachments.js';
import {extractGmailAttachment} from './gmail-attachment-extract.js';
import {attachmentParts,ATTACHMENT_STAGED_MAX_BYTES} from './gmail-attachment-state.js';
import {gmailRemovalGuard} from './gmail-attachment-refresh.js';
import {gmailDigest} from './gmail-refresh-protocol.js';

// After a day the mail comes first again, also when files still wait.
const TURN_MS=86_400_000;
const MAILS=40,TRIES=3;
// Saving one part of a file needs less than this. Without that room the file is not even fetched.
const ROOM=60;
const whole=value=>Number.isSafeInteger(value)&&value>=0;
const part=file=>({filename:file.name,mimeType:file.type??'',size:file.size,disposition:file.inline?'inline':'attachment'});
const patch=(parent,change)=>prepare(`/* outlook_files_progress */ UPDATE documents SET meta=json_patch(meta,?2)
  WHERE doc_uid=?1 AND deleted_at IS NULL`).bind('outlook:'+parent,JSON.stringify(change));

/** `since`: when all mail was in. `mails`: the next mails, newest first. `at`: the file in the first of them. `misses`: files in a row that did not come. */
export const startOutlookFiles=since=>({since,mails:[],at:0,part:0,parts:0,missed:false,misses:0});
export const validOutlookFiles=files=>[files?.since,files?.at,files?.part,files?.parts,files?.misses].every(whole)&&typeof files.missed==='boolean'&&
  Array.isArray(files.mails)&&files.mails.length<=MAILS&&files.mails.every(id=>typeof id==='string'&&id.length<=1024);

/** Mail that is saved again, for example because the owner opened it, keeps what is known about its files. */
export async function markOutlookFiles(env,envelope) {
  const files=envelope?.metadata?.attachments;
  if(!files?.length)return;
  const list=(await gmailDigest(JSON.stringify(files))).slice(0,16);
  // Only logos and signatures: there is nothing to read.
  if(files.every(file=>attachmentIsExcluded(part(file)))) {
    Object.assign(envelope.metadata,{attachment_files:{list,read:list},attachments_omitted:false,attachment_contents_read:true});
    return;
  }
  const saved=await env.DB.prepare(`SELECT json_extract(meta,'$.attachment_files.read') AS list,
    json_extract(meta,'$.attachment_files') AS progress,json_extract(meta,'$.attachments_omitted') AS omitted
    FROM documents WHERE doc_uid=? AND deleted_at IS NULL`).bind('outlook:'+envelope.source_id).first();
  const progress=saved?.progress?JSON.parse(saved.progress):null;
  Object.assign(envelope.metadata,{attachment_files:progress?.list===list?progress:{list},...(saved?.list===list?{attachments_omitted:!!saved.omitted,attachment_contents_read:!saved.omitted}:{})});
}

/** Mail with files nobody looked at yet, or that did not come on an earlier day. */
const waiting=(env,since)=>env.DB.prepare(`/* outlook_files_waiting */ SELECT substr(d.source_id,17) AS id FROM documents d
  WHERE d.source='outlook' AND d.deleted_at IS NULL AND json_extract(d.meta,'$.workload')='outlook' AND json_array_length(d.meta,'$.attachments')>0
    AND json_extract(d.meta,'$.attachment_files.read') IS NOT COALESCE(json_extract(d.meta,'$.attachment_files.list'),'first')
    AND json_extract(d.meta,'$.attachment_files.tried') IS NOT ?1
    AND NOT EXISTS(SELECT 1 FROM owner_removals r WHERE r.family_uid=d.doc_uid AND r.restored_at IS NULL)
    AND COALESCE((SELECT json_extract(s.meta,'$.microsoft_status') FROM documents s
      WHERE s.doc_uid='outlook:status:'||d.source_id AND s.deleted_at IS NULL),'active')='active'
  ORDER BY d.document_date DESC,d.source_id LIMIT ${MAILS}`).bind(since).all();

/** The files of one mail that are in the Brain completely, with their status. */
async function saved(env,parent) {
  const {results=[]}=await env.DB.prepare(`SELECT d.source_id,json_extract(d.meta,'$.attachment.status') AS status
    FROM document_family_index i JOIN documents d ON d.doc_uid=i.doc_uid WHERE i.declared_family_uid=? AND d.deleted_at IS NULL`).bind('outlook:'+parent).all();
  const files=new Map(),pieces=new Map();
  for(const row of results) {
    const [name,piece]=row.source_id.split('#part'),of=Number(piece?.split('of')[1]??1);
    pieces.set(name+of,(pieces.get(name+of)??0)+1);
    if(pieces.get(name+of)===of)files.set(name,row.status);
  }
  return files;
}

/** The record of one file: the same words and the same checks as for Gmail, under Outlook's own name. */
async function record({id,file,name,at,meta,bytes,status}) {
  const received=Date.parse(meta.original_received_at??''),delivery={sourceName:'outlook',messageId:'outlook:message:'+id,sender:meta.sender??null,
    sentAt:meta.original_sent_at??null,receivedAt:Number.isFinite(received)?new Date(received).toISOString():null,uri:'outlook://message/'+encodeURIComponent(id)};
  const read=async missingStatus=>(await extractEmailAttachments([{...part(file),mimePartPath:'1.'+(at+1),content:bytes??new Uint8Array(),declaredSize:file.size,
    ...(missingStatus?{missingStatus}:{})}],delivery,{reader:extractGmailAttachment}))[0].envelope;
  let got;
  try{got=await read(status);}catch{got=await read('unreadable');}
  if(new TextEncoder().encode(JSON.stringify(got)).length>ATTACHMENT_STAGED_MAX_BYTES)got=await read('text_limit');
  // Outlook has no mail part numbers, and page marks inside the text belong to Gmail records.
  const {extracted_as:_kind,category:_category,attachment:{mime_part_path:_path,locations:_marks,...attachment},...metadata}=got.metadata;
  return restampFirstPartySourceProvenance({...got,source_id:name,date_source:got.date_reliable?'provider':'none',
    content:got.content.replace('This attachment format is not read by Gmail','This type of file is not read')
      .replace('The attachment has no text layer; its contents are missing until OCR is available.', 'This attachment is a scan. I saved its name, but I could not read the words on its pages.'),
    metadata:{...metadata,workload:'outlook_attachment',message_id:id,attachment_id:file.id,attachment}},{textSource:got.text_source,textReliable:got.text_reliable});
}

/** Whether earlier runs were cut off right here. A run that ended by itself, for example without room, says so in its own record. */
function cutOff(row) {
  try{return !JSON.parse(row.progress_receipt).no_progress_count;}catch{return false;}
}

/** One reader for one run. `encode` writes the position, `receipt` what the owner sees. */
export function createOutlookFiles({env,row,encode,receipt}) {
  let long=null; // the parts of a long file that are not saved yet; a later run reads the file again
  /** One step, or null when it is time to look for new mail. `first`: nothing was done in this run yet. */
  return async function step({next,reader,budget,guards,first}) {
    const files=next.files;
    if(Date.now()-files.since>=TURN_MS&&!files.part){delete next.files;return null;}
    const loadedAt=files.since,done=(more=[],complete=false)=>({checkpoint:true,complete,loadedAt,nextCursor:encode(next),guards:[...guards,...more,receipt(true,complete?next.attachmentsOmitted:true,true)]});
    if(!files.mails.length) {
      let room=8000;
      files.mails=((await waiting(env,files.since)).results??[]).map(mail=>mail.id).filter(id=>(room-=id.length)>=0);
      if(!files.mails.length) {
        const unread=await env.DB.prepare(`SELECT 1 AS yes FROM documents WHERE source='outlook' AND deleted_at IS NULL AND json_extract(meta,'$.attachments_omitted')=1 LIMIT 1`).first();
        delete next.files;
        next.attachmentsOmitted=!!unread;
        return done([],true);
      }
    }
    const finished=[];
    while(files.mails.length&&finished.length<8) {
      const id=files.mails[0],parent='outlook:message:'+id;
      const mail=await env.DB.prepare(`SELECT meta,EXISTS(SELECT 1 FROM owner_removals WHERE family_uid=?1 AND restored_at IS NULL) AS removed
        FROM documents WHERE doc_uid=?1 AND deleted_at IS NULL`).bind('outlook:'+parent).first();
      if(mail&&!mail.removed) {
        const meta=JSON.parse(mail.meta),inBrain=await saved(env,parent);
        const names=await Promise.all(meta.attachments.map(async file=>attachmentIsExcluded(part(file))?null
          :'outlook:attachment:'+await gmailDigest(JSON.stringify([id,file.id]))));
        while(files.at<names.length&&(names[files.at]===null||!files.part&&inBrain.has(names[files.at])))files.at++;
        if(files.at<names.length) {
          guards=[...guards,...finished,gmailRemovalGuard('outlook',parent)];
          return one({id,parent,meta,name:names[files.at],file:meta.attachments[files.at]});
        }
        const unread=names.filter(name=>name!==null&&inBrain.get(name)!=='extracted').length;
        finished.push(patch(parent,files.missed?{attachment_files:{tried:files.since}}
          :{attachment_files:{read:meta.attachment_files?.list??'first',tried:null,failed:null},attachments_omitted:unread>0,attachment_contents_read:unread===0}));
      }
      files.mails.shift();
      Object.assign(files,{at:0,missed:false});
    }
    return done(finished);

    async function one({id,parent,meta,name,file}) {
      const mark=name.slice(-16),prior=meta.attachment_files?.failed?.[mark];
      const passBy=(counts=true)=>{
        Object.assign(files,{at:files.at+1,part:0,parts:0,missed:true,misses:files.misses+1});
        return done(counts?[patch(parent,{attachment_files:{failed:{[mark]:nextItemRetry(typeof prior==='number'?{attempts:prior}:prior,'unreadable_file',Date.now())}}})]:[]);
      };
      if(long?.name!==name) {
        let status=attachmentPreflightStatus(part(file)),bytes=null;
        // Old receipts stored a count. The limit belongs to this file,
        // not to the number of different files missed on the page.
        const tries=typeof prior==='number'?prior:prior?.attempts??0;
        if(!status&&prior?.retry_at>Date.now())return passBy(false);
        if(!status&&tries>=TRIES)status='unreadable';
        if(!status) {
          // The runs before this one ended right here without saving anything, so this file is not touched today.
          if(first&&row.attempts>=TRIES)return passBy(cutOff(row));
          try{budget.requireBytes(EMAIL_ATTACHMENT_LIMITS.fileBytes);budget.requireStatements(ROOM);}
          catch(error){if(!first)throw error;return done();}
          try{bytes=await reader.file(id,file.id,budget,EMAIL_ATTACHMENT_LIMITS.fileBytes);if(!bytes)status='fetch_missing';}
          catch(error) {
            // At the start of a run there is room for any file within the limit, so this one is bigger than it said.
            if(error.code==='response_too_large'||error.code==='budget'&&first)status='file_limit';
            else if(['budget','throttled','needs_reconnect','renew_credential','origin','clock','redirect','cursor'].includes(error.code)||
              error.retryAt || budget.providerHold)throw error;
            else return passBy();
          }
        }
        long={name,parts:attachmentParts(await record({id,file,name,at:files.at,meta,bytes,status}),chunkGeometry(env))};
        if(files.parts!==long.parts.length)Object.assign(files,{part:0,parts:long.parts.length});
      }
      const doc=long.parts[files.part],digest=await gmailDigest(JSON.stringify(['outlook-file-v1',doc]));
      const prepared=await prepareD1RefreshDocument(env,doc,{digest,observedAt:Date.now()}),statements=prepared.atomic_statements;
      Object.assign(files,{part:files.part+1,misses:0});
      if(files.part===files.parts){long=null;Object.assign(files,{at:files.at+1,part:0,parts:0});}
      if(!statements)return done();
      return {complete:false,loadedAt,nextCursor:encode(next),guards,item:{id:doc.source_id,revision:next.sequence+':'+digest,order:next.sequence,
        payloadHash:await preparedPayloadDigest(statements),textBytes:new TextEncoder().encode(doc.content).length,chunks:prepared.chunks??0,
        statements:statements.slice(0,1),debt:[...statements.slice(1),receipt(true,true,true)]}};
    }
  };
}
