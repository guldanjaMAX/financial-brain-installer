import { readBankStatus } from './bank-feed-status.mjs';
import { simpleFinNoAnswerLine } from '../worker/src/lib/cloud-sync-status.js';

import { sourceReceiptIssueCode } from '../worker/src/lib/source-receipt.js';

export function bankRequestFailure(error) {
  const status=error?.status;
  const issue_code=error instanceof SyntaxError ? 'EXTRACTION_FAILED'
    : ['timeout','connection','unresolved'].includes(error?.transport) ? 'NETWORK_UNREACHABLE'
    : sourceReceiptIssueCode({code:error?.code,name:error?.name,status});
  return issue_code==='INGEST_FAILED' ? {} : {issue_code,
    ...(Number.isInteger(status) && status>=400 && status<=599 ? {http_status:status} : {})};
}

const BANK_SLICE_TIMEOUT_MS = 120_000;
const DAILY_BANK_TOTAL_BUDGET_MS = 20 * 60_000;

/** Read with the laptop clock before waking the bounded Worker path. A missing
 * cron cannot suppress the warning; a zero-work receipt cannot prove recovery. */
export async function refreshDailyBankFeed({base,adminKey,request,maxSlices=32,now=Date.now,deadline=Infinity}) {
  const stopAt=Math.min(deadline,now()+DAILY_BANK_TOTAL_BUDGET_MS);
  const remaining=()=>stopAt-now();
  let failure={};
  const remember=error=>{
    if(error?.transport==='timeout' && remaining()<1) return;
    const observed=bankRequestFailure(error);
    if(observed.issue_code) failure=observed;
  };
  const readStatus=()=>readBankStatus({base,adminKey,now,daily:true,onHealthError:remember,request:(url,options,limits)=>{
    const timeoutMs=Math.min(limits.timeoutMs,Math.floor(remaining()));
    if(timeoutMs<=0) throw new Error('bank_time_budget_exhausted');
    return request(url,options,{...limits,timeoutMs});
  }});
  let ran=0;
  let complete=true;
  let wakeFailed=false;
  let paused=false;
  let initial;
  try {initial=await readStatus();}
  catch (error) {remember(error);complete=false;}
  const overdue_detected=initial?.connections.filter(bank=>bank.overdue).length || 0;
  // The day of the next try when SimpleFIN did not answer and nothing else is wrong. Then the owner has nothing to do.
  const nextTry=(status,finished)=>{
    const open=status?.connections.filter(bank=>bank.needs_attention) || [];
    if(!finished || paused || status?.configured!==true || status.worker_status!=='ok' || !open.length || !open.every(bank=>bank.try_again)) return null;
    return open.every(bank=>bank.try_again==='today') ? 'today' : 'tomorrow';
  };
  const finish=(status,finished,budgetSpent=false,again=nextTry(status,finished))=>{
    const checked=complete && finished && status?.configured===true && status?.worker_status==='ok' &&
    !status.connections.some(bank=>bank.needs_attention);
    return {ran,...(checked ? {} : failure),complete:checked,overdue_detected,
    ...(budgetSpent ? {reason_code:'bank_time_budget_exhausted'} : {}),
    ...(again ? {try_again:again} : {}),
    message:again ? simpleFinNoAnswerLine(again) : [overdue_detected ? `${overdue_detected} overdue bank connection(s) detected by daily refresh.` : '',
      budgetSpent ? 'The bank check used its time budget.' : '',
      status?.worker_status==='paused-for-upgrade' ? 'Your Brain is being updated. Your banks are checked after that.' : '',
      status && !['ok','paused-for-upgrade'].includes(status.worker_status) ? 'Your Brain did not answer the bank check. Say "Help with my Brain" in Claude.' : '',
      status?.configured===false ? 'Your bank connection is not set up in your Brain. Say "Help with my Brain" in Claude.' : '',
      wakeFailed ? 'Your bank update did not finish. Open Connections in your Brain to see which bank needs you.' : '',
      !status && !budgetSpent ? 'Your banks could not be checked. Open Connections in your Brain.' : '',
      ...(status?.connections.filter(bank=>bank.needs_attention).map(bank=>bank.health_line) || [])].filter(Boolean).join(' ') || 'Bank connections checked.',
    bank_status:status || null};
  };
  if(initial?.worker_status==='paused-for-upgrade') return finish(initial,false);
  for(let slice=0;slice<maxSlices;slice++) {
    // Give each sync its full request timeout without borrowing time from other sources.
    if(remaining()<BANK_SLICE_TIMEOUT_MS) return finish(initial,false,true);
    let result;
    try {
      const response=await request(`${base}/api/bank-feed/sync`,{
        method:'POST',redirect:'error',headers:{'X-Admin-Key':adminKey,'Content-Type':'application/json'},
        body:JSON.stringify({daily:true,max_items:10}),
      },{timeoutMs:BANK_SLICE_TIMEOUT_MS,what:'the scheduled bank sync'});
      if(!response.ok) throw Object.assign(new Error('bank_sync_unavailable'),{status:response.status});
      result=await response.json();
      if(!Number.isSafeInteger(result?.ran) || result.ran<0 || !Array.isArray(result.items) || result.items.length!==result.ran)
        throw Object.assign(new Error('bank_sync_receipt_incomplete'),{code:'EXTRACTION_FAILED'});
    } catch (error) {
      remember(error);
      // Keep the independent observation when a missing secret, upgrade pause
      // or transport outage also prevents the wake. Never turn it into success.
      if(remaining()<=0) return finish(initial,false,true);
      complete=false;wakeFailed=true;
      return finish(initial,false);
    }
    ran+=result.ran;
    if(result.paused) {complete=false;paused=true;}
    if(result.health_attention>0 || result.items.some(item=>item.ok===false || item.partial)) complete=false;
    if(result.ran===0 || result.paused) {
      if(remaining()<1) return finish(initial,false,true);
      let after;
      try {after=await readStatus();} catch (error) {remember(error);complete=false;}
      if(remaining()<=0 || (!after && remaining()<1)) return finish(after || initial,false,true);
      return finish(after,true);
    }
  }
  return finish(initial,false);
}
