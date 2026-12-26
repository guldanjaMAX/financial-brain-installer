import {prepare} from './commit-boundary.js';
import {nextItemRetry} from './item-retry.js';

// Managed refresh already has a per-source ledger for blocked items. Use
// epoch zero for live reads. Never replace a proof or a provider cursor with
// the payload. All changes are inert until completeUnit commits the fence.
const retry = "state='blocked' AND obligation GLOB '{\"kind\":\"ITEM_CLOUD_RETRY\",*'";
const retained = `NOT EXISTS(SELECT 1 FROM owner_removals r WHERE r.restored_at IS NULL
  AND r.family_uid=refresh_history_items.source||':'||refresh_history_items.item_id)`;
// Correlated with the source row being advanced in the same fenced batch.
export const sourceHasRetry = `EXISTS(SELECT 1 FROM refresh_history_items
  WHERE source=refresh_sources.source AND ${retry} AND ${retained})`;
export function hasRetry(source) {
  if (!['outlook','outlook-calendar','calendar'].includes(source)) throw new TypeError('Invalid receipt source');
  return `EXISTS(SELECT 1 FROM refresh_history_items WHERE source='${source}' AND ${retry} AND ${retained})`;
}

export async function holdRead(env,source,id,reason,now,folder=null) {
  // A history replay reopens its row as pending before attempting the read.
  const row=await env.DB.prepare(`SELECT obligation FROM refresh_history_items WHERE source=? AND item_id=?
    AND obligation GLOB '*ITEM_CLOUD_RETRY*'`)
    .bind(source,id).first();
  const prior=row ? JSON.parse(row.obligation) : null;
  const {attempts,retry_at}=nextItemRetry(prior,reason,now);
  const record={kind:'ITEM_CLOUD_RETRY',folder,waiting_since:prior?.waiting_since ?? now,attempts,retry_at,reason};
  return prepare(`INSERT INTO refresh_history_items(source,item_id,epoch,state,obligation)
    VALUES(?,?,0,'blocked',?) ON CONFLICT(source,item_id) DO UPDATE SET
    state='blocked',obligation=excluded.obligation`).bind(source,id,JSON.stringify(record));
}
export function clearRead(source,id) {
  return prepare(`DELETE FROM refresh_history_items WHERE source=? AND item_id=? AND ${retry}`).bind(source,id);
}
export async function dueReads(env,source,now,folder=null) {
  const rows=await env.DB.prepare(`SELECT item_id FROM refresh_history_items WHERE source=? AND ${retry}
    AND ${retained} AND json_extract(obligation,'$.folder') IS ? AND json_extract(obligation,'$.retry_at')<=?
    ORDER BY json_extract(obligation,'$.retry_at'),item_id LIMIT 2`).bind(source,folder,now).all();
  return (rows.results??[]).map(r=>r.item_id);
}
export async function retryCounts(env) {
  const rows=await env.DB.prepare(`SELECT source,count(*) AS n FROM refresh_history_items WHERE ${retry} AND ${retained} GROUP BY source`).all();
  return new Map((rows.results??[]).map(r=>[r.source,r.n]));
}

export function graphItemFault(error,budget) {
  return !budget.providerHold && !error.retryAt &&
    ['provider_response','response_too_large','attachment_metadata_incomplete','timeout','provider_unavailable'].includes(error.code);
}

// Limit the extra work and preserve provider order. Never evict new changes
// to fit the size limit of a persisted page.
export async function appendDueReads(env,source,next,now,folder=null) {
  const page=next.pending;
  if (page.next || page.items.length>=100) return;
  for(const id of await dueReads(env,source,now,folder)) {
    if(page.items.some(item=>item.id===id))continue;
    page.items.push({id,removed:false,cancelled:false});
    if(JSON.stringify(next).length>60000){page.items.pop();break;}
    if(page.items.length===100)break;
  }
}
