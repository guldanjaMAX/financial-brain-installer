import { deferGmailItem, gmailRefreshError, parseGmailBinding, gmailRefreshCursor, validGmailAttachmentPosition,
  initialGmailAttachmentPosition, advanceGmailAttachmentPosition } from './gmail-refresh-protocol.js';
export const HISTORY_CURSOR_FORMAT='gmail-history-v1';
export const HISTORY_BRIDGE_VERSION='gmail-raw-history-v1';
export const historyId=x=>typeof x==='string' && /^\d{1,20}$/.test(x);
export const messageId=x=>typeof x==='string' && /^[A-Za-z0-9_-]{1,256}$/.test(x);
const token=x=>x===null || typeof x==='string' && x.length>0 && x.length<=8192 && x.trim()===x;
export function initialHistoryCursor() {
  return JSON.stringify({v:1,phase:'anchor',epoch:1,sequence:0,anchor:null,history:null,pageToken:null,pending:null,continuation:null});
}
export function parseHistoryCursor(raw) {
  if(typeof raw!=='string' || raw.length>65536)throw gmailRefreshError();
  const c=JSON.parse(raw);
  if(Object.keys(c).sort().join(',')!=='anchor,continuation,epoch,history,pageToken,pending,phase,sequence,v' || c.v!==1 ||
    !['anchor','inventory','catchup','ready'].includes(c.phase) || !Number.isSafeInteger(c.epoch) || c.epoch<1 ||
    !Number.isSafeInteger(c.sequence) || c.sequence<0 || c.sequence>Number.MAX_SAFE_INTEGER-1000 ||
    !token(c.pageToken) || c.phase!=='anchor' && (!historyId(c.anchor) || !historyId(c.history)) ||
    c.phase==='anchor' && (c.anchor!==null || c.history!==null || c.pending!==null || c.pageToken!==null || c.continuation!==null))throw gmailRefreshError();
  if(c.pending!==null && (!Array.isArray(c.pending.ids) || c.pending.ids.length<1 || c.pending.ids.length>100 ||
    c.pending.ids.some(x=>!messageId(x)) || new Set(c.pending.ids).size!==c.pending.ids.length ||
    !token(c.pending.nextPageToken) || !['inventory','catchup'].includes(c.phase)))throw gmailRefreshError();
  if(c.pending&&Object.hasOwn(c.pending,'attachments')&&!validGmailAttachmentPosition(c.pending.attachments))throw gmailRefreshError();
  return c;
}
export function transitionHistory(proposal,raw) {
  if(proposal?.from!==raw)throw gmailRefreshError();
  const c=parseHistoryCursor(raw);c.sequence++;
  if(proposal.type==='anchor' && c.phase==='anchor' && historyId(proposal.history)) {
    c.anchor=proposal.history;c.history=proposal.history;c.phase='inventory';
  } else if(proposal.type==='retry' && c.phase==='ready' && Array.isArray(proposal.ids) && proposal.ids.length>0 && proposal.ids.length<=100 && proposal.ids.every(messageId)) {
    c.phase='catchup';c.pending={ids:proposal.ids,nextPageToken:null,history:c.history,continuation:null,more:false};
  } else if(proposal.type==='catchup' && c.phase==='ready' && !c.pending) {
    c.phase='catchup';c.continuation=null;c.pageToken=null;
  } else if(proposal.type==='expired' && ['catchup','ready'].includes(c.phase) && !c.pending) {
    Object.assign(c,JSON.parse(initialHistoryCursor()),{sequence:c.sequence,epoch:c.epoch+1});
  } else if(proposal.type==='page' && ['inventory','catchup'].includes(c.phase) && !c.pending) {
    const p=proposal.page;
    if(!p || !Array.isArray(p.ids) || p.ids.length>100 || p.ids.some(x=>!messageId(x)) ||
      new Set(p.ids).size!==p.ids.length || !token(p.nextPageToken))throw gmailRefreshError();
    if(c.phase==='inventory' && p.nextPageToken!==null && p.nextPageToken===c.pageToken)throw gmailRefreshError();
    if(c.phase==='catchup' && (!historyId(p.history) || BigInt(p.history)<BigInt(c.history)))throw gmailRefreshError();
    c.pending={ids:p.ids,nextPageToken:p.nextPageToken,history:p.history??null,continuation:p.continuation??null,more:p.more===true};
  } else if(proposal.type==='defer') {
    deferGmailItem(c,proposal);
  } else if(proposal.type==='message' && c.pending && !c.pending.attachments && proposal.id===c.pending.ids[0]) {
    if(proposal.result?.outcome==='loaded'&&proposal.result.envelope?.metadata?.gmail_attachment_manifest?.length&&!proposal.result.attachmentsComplete)
      c.pending.attachments=initialGmailAttachmentPosition(proposal.result);
    else c.pending.ids.shift();
  } else if(proposal.type==='attachment'&&c.pending?.attachments) {
    if(advanceGmailAttachmentPosition(c.pending.attachments,proposal.result)){delete c.pending.attachments;c.pending.ids.shift();}
  }
  else throw gmailRefreshError();
  if(c.pending?.ids.length===0) {
    const p=c.pending;c.pending=null;
    if(c.phase==='inventory') {
      c.pageToken=p.nextPageToken;if(p.nextPageToken===null)c.phase='catchup';
    } else {
      c.history=p.history;c.continuation=p.continuation;
      if(c.continuation===null && !p.more)c.phase='ready';
    }
  }
  const nextCursor=JSON.stringify(c);parseHistoryCursor(nextCursor);
  return {nextCursor,complete:c.phase==='ready',sequence:c.sequence,checkpoint:true};
}
export function cloudCursorFromHistory(raw) {
  const c=parseHistoryCursor(raw);if(c.phase!=='ready')throw gmailRefreshError();
  return JSON.stringify({...JSON.parse(gmailRefreshCursor(c.history)),sequence:c.sequence});
}
export function validateHistoryBinding(raw) {return parseGmailBinding(raw);}
