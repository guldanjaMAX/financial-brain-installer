import { bankConnectionHealth, bankSyncError } from '../worker/src/lib/bank-feed-health.js';
import { bankCurrentCheck } from '../worker/src/lib/bank-current.js';
import { bankWords } from '../worker/src/lib/bank-words.js';
import { simpleFinNumberLine } from '../worker/src/lib/cloud-sync-status.js';
import { helpHttpFields } from '../worker/src/lib/help-bank-codes.js';

const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const label = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g,' ').slice(0,120) : 'A bank';

/** Explicit projection: connection ids, raw errors and credentials never leave it. */
export function projectBankStatus(body, now, {daily=false}={}) {
  if (typeof body?.configured !== 'boolean' || !Array.isArray(body?.connections))
    throw new Error('Bank connection status could not be verified.');
  return body.connections.map(bank=>{
    const receipt=bank.health || {};
    // The Worker knows the owner's time zone. It is set only while SimpleFIN has not answered.
    const again=['today','tomorrow'].includes(receipt.try_again) ? receipt.try_again : undefined;
    const health=bankConnectionHealth({status:bank.status,connected_at:instant(bank.connected_at),
      last_attempt_at:instant(receipt.last_attempt_at),last_successful_sync_at:instant(receipt.last_successful_sync_at),data_through:receipt.data_through,
      next_due_at:instant(receipt.next_due_at || bank.next_pull_at || bank.reconciliation?.due_at),
      pending_state:receipt.pending_state || (bank.next_pull_at ? 'pending' : bank.reconciliation?.state),
      last_error_code:receipt.last_error_code,try_again:again,
      last_error_meaning:receipt.last_error_code ? bankSyncError(again ? 'simplefin_pull_unavailable' : receipt.last_error_code,receipt.last_http_status).meaning : null},now);
    const waiting=Number.isSafeInteger(bank.accounts_needing_owner) && bank.accounts_needing_owner>=0 ? bank.accounts_needing_owner : 0;
    const status=['connected','error','reauth_required','permission_revoked','removed'].includes(bank.status) ? bank.status : 'unknown';
    // Older Workers may omit state. Require both the local clock check and
    // the original receipt, before instant() can normalize a bad calendar day.
    const check=bankCurrentCheck({...bank,health:{...health,...receipt}},new Date(now).getTime());
    const current=health.state==='healthy' && check.current;
    const line=health.state==='healthy' && !current
      ? check.issue || (receipt.tie_out_reason==='tie_out_gap' ? 'Connected. '+bankWords(bank,{now:new Date(now).getTime()}).line2 : 'Bank status is not confirmed.')
      : health.status_line;
    return {bank:label(bank.institution_label) || 'A bank',status,
      // Its first load is still under way and nothing is wrong so far.
      first_load:health.state==='waiting' && waiting===0,
      last_successful_sync:daily ? health.last_successful_sync_at : instant(check.receipt),next_due:health.next_due_at,
      overdue:health.overdue,needs_sign_in:health.needs_sign_in,accounts_waiting_for_owner:waiting,
      // The daily scheduler separately verifies slot coverage and server clock
      // skew. Its wake decision must keep using operational health.
      needs_attention:daily ? health.state!=='healthy' || waiting>0 || status==='unknown' : !current,
      // Only when nothing else is wrong: the Worker asks SimpleFIN again by itself on this day.
      ...(health.try_again && !health.overdue && !waiting && status!=='unknown' ? {try_again:health.try_again} : {}),...helpHttpFields(health.last_http_status),
      health_line:[line,waiting>0 ? `Choose an owner for each account on the Connect a bank page to continue. Accounts waiting for your choice: ${waiting}.` : ''].filter(Boolean).join(' ')};
  });
}

export async function readBankStatus({base,adminKey,request,now=Date.now,onHealthError,daily=false}) {
  const get=async path=>{
    const response=await request(`${base}${path}`,{method:'GET',redirect:'error',headers:{'X-Admin-Key':adminKey}},
      {timeoutMs:30000,what:'bank connection status'});
    if(!response?.ok) throw Object.assign(new Error('Bank connection status could not be read.'),{status:response?.status});
    return response.json();
  };
  let worker_status='unavailable';
  try {
    const health=await get('/health');
    worker_status=['ok','paused-for-upgrade','storage-unavailable'].includes(health?.status) ? health.status : 'unknown';
  } catch (error) { onHealthError?.(error); }
  const body=await get('/api/bank-feed/status');
  return {worker_status,configured:body.configured,connections:projectBankStatus(body,now(),{daily})};
}

export function renderBankStatus(status) {
  const lines=[`Worker /health: ${status.worker_status}${status.worker_status==='paused-for-upgrade' ? '. Bank sync is paused until the upgrade finishes.' : ''}`];
  if(!status.configured) lines.push('Bank syncing is not configured. Saved connection status follows; ask the installer to restore the bank feed settings.');
  for(const bank of status.connections) lines.push(...[`${bank.bank} | ${bank.status} | last successful sync: ${bank.last_successful_sync || 'never'} | next due: ${bank.next_due || 'unknown'} | overdue: ${bank.overdue?'yes':'no'} | needs sign-in: ${bank.needs_sign_in?'yes':'no'} | accounts waiting for owner: ${bank.accounts_waiting_for_owner}\n${bank.health_line}`,simpleFinNumberLine(bank.http_status)].filter(Boolean));
  if(!status.connections.length) lines.push(status.configured ? 'No bank connections recorded.' : 'Bank connections are not configured.');
  return lines.join('\n');
}

export async function runBankStatusCommand({manifestPath,json=false},{loadManifest,resolveAdminKey,request,write,now}) {
  const {m}=loadManifest(manifestPath);
  const domain=m?.brain?.domain;
  let address;
  try {address=new URL(domain?.includes('://') ? domain : `https://${domain || ''}`);} catch {throw new Error('A saved Brain HTTPS address is required.');}
  if(address.protocol!=='https:' || address.username || address.password || address.port || address.pathname!=='/' || address.search || address.hash)
    throw new Error('A saved Brain HTTPS hostname is required.');
  const adminKey=resolveAdminKey(manifestPath,{ignoreEnvironment:true});
  if(!adminKey) throw new Error('No durable data-plane key is available for this manifest.');
  const status=await readBankStatus({base:address.origin,adminKey,request,now});
  write(json ? JSON.stringify(status,null,2) : renderBankStatus(status));
  return status;
}
