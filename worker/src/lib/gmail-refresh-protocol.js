import { EMAIL_ATTACHMENT_LIMITS } from './email-attachments.js';
import { normalizeGmailSince } from './gmail-policy.js';
import { listChangePage, readMailboxProfile, readMessage, readAttachment } from './cloud-gmail-reader.js';
import { providerAuthCode } from './provider-signin.js';
import { gmailProviderFailureCode } from './gmail-refresh-failure.js';

export const GMAIL_CURSOR_FORMAT='gmail-refresh-v1';
export const GMAIL_BRIDGE_VERSION='gmail-native-v1';
export const GMAIL_ORIGINS=Object.freeze(['https://gmail.googleapis.com','https://oauth2.googleapis.com']);
export const gmailRefreshError=(reason, progressHold = typeof reason === 'string' ? reason : undefined)=>Object.assign(
  new Error('Gmail refresh is incomplete. Its saved checkpoint is retained.'),
  {code:'gmail_incomplete',sourceIssueCode:gmailProviderFailureCode(reason),...(['unreadable','authorization'].includes(progressHold)?{progressHold}:{}),
    ...(providerAuthCode(reason,'gmail') ? {providerAuthCode:providerAuthCode(reason,'gmail')} : {})});
const history=value=>typeof value==='string' && /^\d{1,20}$/.test(value);
const runId=value=>typeof value==='string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const token=value=>value===null || typeof value==='string' && value.trim().length>0 && value.length<=4096;
const exactKeys=(value,keys)=>value && typeof value==='object' && !Array.isArray(value) &&
  Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));

export function validGmailAttachmentPosition(a) {
  return exactKeys(a,['index','total','part','parts','bytes','count','revision'])&&
    [a.index,a.total,a.part,a.parts,a.bytes,a.count].every(Number.isSafeInteger)&&
    a.total>=1&&a.total<=1000&&a.index>=0&&a.index<a.total&&a.parts>=0&&a.parts<=1000&&a.part>=0&&
    (a.part===0?a.parts===0:a.part<a.parts)&&a.bytes>=0&&a.bytes<=24*1024*1024+1&&a.count>=0&&a.count<=1000&&
    /^[a-f0-9]{64}$/.test(a.revision??'');
}
export function initialGmailAttachmentPosition(result) {
  const manifest=result?.envelope?.metadata?.gmail_attachment_manifest;
  if(!Array.isArray(manifest)||!manifest.length||manifest.length>1000||
    !/^[a-f0-9]{64}$/.test(result.envelope.metadata.gmail_attachment_revision??''))throw gmailRefreshError();
  return {index:0,total:manifest.length,part:0,parts:0,bytes:0,count:0,revision:result.envelope.metadata.gmail_attachment_revision};
}
export function advanceGmailAttachmentPosition(a,r) {
  if(!Number.isSafeInteger(r?.partCount)||r.partCount<0||r.partCount>1000||!Number.isSafeInteger(r.size)||r.size<0)throw gmailRefreshError();
  if(a.part===0) {
    a.bytes=Math.min(24*1024*1024+1,a.bytes+r.size);a.count+=Number(r.counted===true);
    if(r.partCount>1){a.parts=r.partCount;a.part=1;}else a.index++;
  } else {
    if(r.partCount!==a.parts)throw gmailRefreshError();
    if(++a.part===a.parts){a.index++;a.part=0;a.parts=0;}
  }
  return a.index===a.total;
}

export async function gmailDigest(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,'0')).join('');
}
export function gmailRefreshCursor(historyId) {
  if(!history(historyId))throw gmailRefreshError();
  return JSON.stringify({v:1,history:historyId,sequence:0,active:false,pageToken:null,seenTokens:[],pending:null,run:null});
}
export function parseGmailCursor(raw) {
  if(typeof raw!=='string' || raw.length>65536)throw gmailRefreshError();
  const c=JSON.parse(raw);
  if(!exactKeys(c,['v','history','sequence','active','pageToken','seenTokens','pending','run']) || c.v!==1 || !history(c.history) ||
    !Number.isSafeInteger(c.sequence) || c.sequence<0 || c.sequence>Number.MAX_SAFE_INTEGER-1000 || typeof c.active!=='boolean' ||
    !token(c.pageToken) || !Array.isArray(c.seenTokens) || c.seenTokens.length>20 ||
    c.seenTokens.some(x=>x===null || !token(x)) || new Set(c.seenTokens).size!==c.seenTokens.length ||
    !c.active && (c.pending!==null || c.pageToken!==null || c.seenTokens.length || c.run!==null) ||
    c.active && (!exactKeys(c.run,['id','sequence','startedAt']) || !runId(c.run.id) || !Number.isSafeInteger(c.run.sequence) || c.run.sequence<1 ||
      !Number.isSafeInteger(c.run.startedAt) || c.run.startedAt<0))throw gmailRefreshError();
  if(c.pending!==null) {
    const p=c.pending;
    if(!c.active || !(exactKeys(p,['ids','nextPageToken','endHistory','observedAt']) || exactKeys(p,['ids','nextPageToken','endHistory','observedAt','attachments'])) || !Array.isArray(p.ids) || p.ids.length<1 || p.ids.length>100 ||
      p.ids.some(id=>typeof id!=='string' || !/^[A-Za-z0-9_-]{1,256}$/.test(id)) || new Set(p.ids).size!==p.ids.length ||
      !token(p.nextPageToken) || !history(p.endHistory) || BigInt(p.endHistory)<BigInt(c.history) ||
      !Number.isSafeInteger(p.observedAt) || p.observedAt<0)throw gmailRefreshError();
    if(p.attachments) {
      if(!validGmailAttachmentPosition(p.attachments))throw gmailRefreshError();
    } else if(Object.hasOwn(p,'attachments'))throw gmailRefreshError();
  }
  return c;
}
export function parseGmailBinding(raw) {
  const b=JSON.parse(raw);
  if(!exactKeys(b,['v','source','installation','consent','mailbox','since']) || b.v!==1 ||
    typeof b.source!=='string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(b.source) ||
    ![b.installation,b.mailbox].every(x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x)) ||
    typeof b.consent!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(b.consent) || normalizeGmailSince(b.since)!==b.since)throw gmailRefreshError();
  return b;
}

// Only a failed item read with a known identity can be deferred. Never
// translate a page, a credential failure, a throttle or a budget into a skip.
export const gmailItemFault = result => result?.cursor_blocking === true ||
  (result?.reason === 'provider_unavailable' && result.itemRead === true) ||
  ['invalid_response','invalid_message','response_too_large','timeout','invalid_attachment',
   'attachment_identity_changed','attachment_size_changed','attachment_policy_changed'].includes(result?.reason);

export function deferGmailItem(c,proposal) {
  if (!c.pending || !exactKeys(proposal,['from','type']) || c.pending.attachments?.part) throw gmailRefreshError();
  // Keep the manifest incomplete. In particular no child proof or typed
  // terminal omission is invented for this position.
  if (c.pending.attachments && ++c.pending.attachments.index < c.pending.attachments.total) return;
  delete c.pending.attachments;
  c.pending.ids.shift();
}

// The same read-only proposal codec runs in the Worker and on the laptop.
// Message identities live in D1; no fetched message text enters the cursor.
export function createGmailProposalReader({binding,sourceName,deps,verifyMailbox=true}) {
  const bound=parseGmailBinding(binding);let verified=false;
  let filesLeft=EMAIL_ATTACHMENT_LIMITS.files;
  if(bound.source!==sourceName)throw gmailRefreshError();
  return async({cursor,budget,context,loadContext})=>{
    const c=parseGmailCursor(cursor);
    if(!c.active)return {from:cursor,type:'start',observedAt:Date.now(),runId:crypto.randomUUID()};
    if(verifyMailbox && !verified) {
      const profile=await readMailboxProfile(deps(budget));
      if(profile.code)throw gmailRefreshError(profile,profile.code==='TokenExpired'?'authorization':undefined);
      if(await gmailDigest(profile.mailbox)!==bound.mailbox)throw gmailRefreshError('authorization');
      verified=true;
    }
    if(!c.pending) {
      budget.page();
      const page=await listChangePage({cursor:c.history,pageToken:c.pageToken,pageSize:10},deps(budget));
      if(page.code || page.nextPageToken!==null && c.seenTokens.includes(page.nextPageToken))throw gmailRefreshError(page);
      const retryIds=context?.attachmentRetryIds??[];
      if(!Array.isArray(retryIds)||retryIds.length>2||retryIds.some(id=>typeof id!=='string'||!/^[A-Za-z0-9_-]{1,256}$/.test(id)))throw gmailRefreshError();
      page.messageIds=[...new Set([...page.messageIds,...retryIds])].slice(0,100);
      return {from:cursor,type:'page',page,observedAt:Date.now()};
    }
    if(c.pending.attachments) {
      // A staged continuation writes already scanned text without reading a new file.
      if(c.pending.attachments.part===0 && !context?.retained && !context?.removed && filesLeft--<=0)
        throw Object.assign(new Error('Attachment work will continue on the next refresh.'),{code:'budget'});
      const result=await readAttachment(c.pending.ids[0],c.pending.attachments,context,{...deps(budget),sourceName,policy:{since:bound.since}});
      if(!budget.providerHold && gmailItemFault(result))return {from:cursor,type:'defer'};
      if(result.code)throw gmailRefreshError(result);
      return {from:cursor,type:'attachment',result};
    }
    const result=context?.removed?{outcome:'excluded',source_id:c.pending.ids[0],source_type:sourceName,reason:'owner_removed'}:
      await readMessage(c.pending.ids[0],{...deps(budget),sourceName,policy:{since:bound.since}});
    if(result.envelope?.metadata?.gmail_attachment_manifest&&!context&&loadContext)context=await loadContext();
    if(context?.complete&&context.meta.gmail_attachment_revision===result.envelope?.metadata?.gmail_attachment_revision)
      result.attachmentsComplete=true;
    // A missing label/date cannot certify the end of a history walk.
    // When there are siblings, keep this ID in the blocked-item ledger
    // so that its policy check does not hold up the rest of the page.
    if(result.cursor_blocking && c.pending.ids.length===1 && c.pending.nextPageToken===null)
      throw gmailRefreshError(result,'unreadable');
    if(!budget.providerHold && gmailItemFault(result))return {from:cursor,type:'defer'};
    if(result.code || result.cursor_blocking)throw gmailRefreshError(result,
      result.cursor_blocking ? 'unreadable' : undefined);
    return {from:cursor,type:'message',result};
  };
}

export function transitionGmailProposal(proposal,cursor) {
  if(proposal?.from!==cursor)throw gmailRefreshError();
  const c=parseGmailCursor(cursor);c.sequence++;
  if(proposal.type==='start' && !c.active) {
    if(!exactKeys(proposal,['from','type','observedAt','runId']) || !runId(proposal.runId) || !Number.isSafeInteger(proposal.observedAt) || proposal.observedAt<0)throw gmailRefreshError();
    c.active=true;c.run={id:proposal.runId,sequence:c.sequence,startedAt:proposal.observedAt};
  } else if(proposal.type==='page' && c.active && !c.pending) {
    if(!exactKeys(proposal,['from','type','page','observedAt']))throw gmailRefreshError();
    const p=proposal.page;
    if(!exactKeys(p,['messageIds','nextPageToken','nextCursor']) || !Array.isArray(p.messageIds) || p.messageIds.length>100 ||
      !token(p.nextPageToken) || !history(p.nextCursor) || BigInt(p.nextCursor)<BigInt(c.history) ||
      !Number.isSafeInteger(proposal.observedAt) || proposal.observedAt<0 ||
      p.nextPageToken!==null && (p.nextPageToken===c.pageToken || c.seenTokens.includes(p.nextPageToken)))throw gmailRefreshError();
    c.pending={ids:p.messageIds,nextPageToken:p.nextPageToken,endHistory:p.nextCursor,observedAt:proposal.observedAt};
  } else if(proposal.type==='defer') {
    deferGmailItem(c,proposal);
  } else if(proposal.type==='message' && c.pending) {
    if(!exactKeys(proposal,['from','type','result']))throw gmailRefreshError();
    const manifest=proposal.result?.envelope?.metadata?.gmail_attachment_manifest;
    if(manifest?.length && !proposal.result.attachmentsComplete) {
      if(c.pending.attachments)throw gmailRefreshError();
      c.pending.attachments=initialGmailAttachmentPosition(proposal.result);
    } else c.pending.ids=c.pending.ids.slice(1);
  } else if(proposal.type==='attachment'&&c.pending?.attachments) {
    if(!exactKeys(proposal,['from','type','result']))throw gmailRefreshError();
    if(advanceGmailAttachmentPosition(c.pending.attachments,proposal.result)){delete c.pending.attachments;c.pending.ids=c.pending.ids.slice(1);}
  } else throw gmailRefreshError();
  let complete=false;
  if(c.pending?.ids.length===0) {
    const p=c.pending;
    if(p.nextPageToken===null) {
      c.history=p.endHistory;c.active=false;c.pageToken=null;c.seenTokens=[];c.run=null;complete=true;
    } else {
      c.pageToken=p.nextPageToken;c.seenTokens.push(p.nextPageToken);
      if(c.seenTokens.length>20)throw gmailRefreshError();
    }
    c.pending=null;
  }
  const nextCursor=JSON.stringify(c);parseGmailCursor(nextCursor);
  return {nextCursor,complete,sequence:c.sequence,history:c.history};
}
