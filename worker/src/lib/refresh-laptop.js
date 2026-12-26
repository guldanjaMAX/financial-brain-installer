import { savedTextRefresh } from './saved-texts.js';
import {createDriveHistoryAdapter} from './drive-history.js';
import {DRIVE_HISTORY_FORMAT} from './drive-history-protocol.js';
import { acquireSource, sourceState, completeUnit, releaseSource, exactText } from './refresh-store.js';
import { createGmailHistoryAdapter } from './gmail-history.js';
import { HISTORY_CURSOR_FORMAT } from './gmail-history-protocol.js';
import { createRefreshBudget } from './refresh-runner.js';

export const LAPTOP_REFRESH_ROUTE='/api/admin/brain/refresh-laptop';
const sameAdapter=(row,adapter)=>adapter && adapter.binding===row.binding && adapter.cursorFormat===row.cursor_format && adapter.bridgeVersion===row.bridge_version;
const publicState=row=>({source:row.source,kind:row.kind,binding:row.binding,cursor:row.cursor,
  cursorFormat:row.cursor_format,bridgeVersion:row.bridge_version,generation:row.generation});
const proposalContext=async(adapter,cursor)=>typeof adapter.proposalContext==='function'
  ?await adapter.proposalContext(cursor):adapter.proposalContext;

// An owner-key-only protocol, not a SQL endpoint. The reviewed Worker adapter
// prepares each unit from bounded JSON; the laptop never supplies SQL or debt.
export async function handleLaptopRefresh(env,request,adapters) {
  const respond=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store, max-age=0'}});
  if(env.VECTOR_DRAIN_MODE==='paused-for-upgrade')return respond({code:'paused'},503);
  if(request.method!=='POST') return respond({code:'method'},405);
  if(env.STORAGE!=='d1' || !env.DB?.prepare) return respond({code:'unavailable'},503);
  const budget=createRefreshBudget(),scoped={...env,DB:budget.wrapDB(env.DB)};
  try {
    const bytes=await budget.timed(async signal=>{
      const reader=request.body?.getReader();if(!reader)throw new TypeError('missing body');
      const cancel=()=>{void reader.cancel().catch(()=>{});};
      signal.addEventListener('abort',cancel,{once:true});
      let length=0;const parts=[];
      try {for(;;){const {done,value}=await reader.read();if(signal.aborted)throw new TypeError('body timeout');if(done)break;
        length+=value.byteLength;if(length>1024*1024)throw Object.assign(new Error('body limit'),{code:'too_large'});parts.push(value);}}
      finally {signal.removeEventListener('abort',cancel);cancel();reader.releaseLock();}
      const result=new Uint8Array(length);let offset=0;for(const part of parts){result.set(part,offset);offset+=part.byteLength;}
      return result;
    },15_000);
    const body=JSON.parse(new TextDecoder().decode(bytes));
    // Native Messages stays on the Mac. Its one-time title repair has no
    // cloud cursor or adapter, and must never enter the ownership protocol.
    if(body?.source==='imessage' && ['text-page','text-members'].includes(body.action))
      return await savedTextRefresh(scoped,body,respond);
    if(!body || !exactText(body.source,256) || !['claim','unit','finish'].includes(body.action) ||
      Object.keys(body).some(k=>!['source','action','expected','leaseId','generation','proposal','failed','retryAt'].includes(k))) return respond({code:'invalid'},400);
    const row=await sourceState(scoped,body.source,body.action!=='finish');
    if(row?.storageWait) return respond({code:"storage_wait"},409);
    const registration=row?.cursor_format===DRIVE_HISTORY_FORMAT?createDriveHistoryAdapter:row?.cursor_format===HISTORY_CURSOR_FORMAT?createGmailHistoryAdapter:row&&adapters[row.kind];
    const adapter=typeof registration==='function'?await registration({env:scoped,row}):registration;
    if(!row || !sameAdapter(row,adapter) || typeof adapter.fromLaptop!=='function') return respond({code:'bridge_required'},409);
    if(row.mode!=='laptop') return respond({code:'not_owner'},409);
    if(body.action==='claim') {
      const state=publicState(row);
      if(!body.expected || Object.keys(state).some(k=>body.expected[k]!==state[k])) return respond({code:'binding'},409);
      const owned=await acquireSource(scoped,row,'laptop');if(!owned)return respond({code:'busy'},409);
      return respond({code:'claimed',...publicState(owned),leaseId:owned.lease_id,
        ...(adapter.proposalContext?{proposalContext:await proposalContext(adapter,owned.cursor)}:{})});
    }
    if(!exactText(body.leaseId,256) || !Number.isSafeInteger(body.generation) || row.generation!==body.generation ||
      row.lease_id!==body.leaseId || row.lease_actor!=='laptop') return respond({code:'fenced'},409);
    if(body.action==='finish') {
      if(typeof body.failed!=='boolean' || body.retryAt!==undefined && (!Number.isSafeInteger(body.retryAt) || body.retryAt<0))return respond({code:'invalid'},400);
      budget.finish();await releaseSource(scoped,row,{failed:body.failed,retryAt:body.retryAt??0});
      return respond({code:'released'});
    }
    // No environment, transport or lease capability enters the pure builder.
    // Current provider authorization/scope predicates belong in its prepared
    // payload, in the same transaction as the source-generation guard.
    const unit=await budget.timed(()=>adapter.fromLaptop(body.proposal,publicState(row)));
    if(!unit || typeof unit.complete!=='boolean' || (!unit.item && !unit.complete && !unit.guards?.length && unit.checkpoint!==true))return respond({code:'invalid'},400);
    if(unit.item)budget.source().admit({...unit.item,statements:[...unit.item.statements,...(unit.guards??[])]});
    const coverage={};
    const outcome=await completeUnit(scoped,row,{...unit,cursor:row.cursor},coverage);
    return respond({code:'covered',outcome,cursor:unit.nextCursor,complete:unit.complete,...(coverage.waiting?{waiting:true}:{}),
      ...(unit.coverage?{coverage:unit.coverage}:{}),
      ...(adapter.proposalContext?{proposalContext:await proposalContext(adapter,unit.nextCursor)}:{})});
  } catch(error) {if(error.code==='too_large')return respond({code:'too_large'},413);return respond({code:['fenced','conflict','cursor','budget'].includes(error.code)?error.code:'unavailable'},409);}
  finally {budget.close();}
}
