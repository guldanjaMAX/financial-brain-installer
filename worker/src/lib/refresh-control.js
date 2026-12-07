import { driveFirstLoadStatus } from './drive-refresh.js';
import { validSourceProgress } from './source-progress-policy.js';
import {startDriveHistory,promoteDriveHistory,driveHistoryProgress} from './google-drive-history-load.js';
import { startGmailHistory, promoteGmailHistory, historyLoadProgress } from './google-history-load.js';
import { returnRefreshToLaptop, sourceState, exactText } from './refresh-store.js';

export const REFRESH_CONTROL_ROUTE='/api/admin/brain/refresh-owner';
export async function handleRefreshControl(env,request) {
  const respond=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
  if(!env.DB?.prepare || env.STORAGE!=='d1') return respond({code:'unavailable'},503);
  try {
    const url=new URL(request.url);let source,body;
    if(request.method==='GET') source=url.searchParams.get('source');
    else if(request.method==='POST') {
      // A bounded request reader cannot buffer arbitrary administrative input.
      const reader=request.body?.getReader();let text='',bytes=0;
      if(!reader) return respond({code:'invalid'},400);
      try {for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.length;if(bytes>131072)return respond({code:'invalid'},413);text+=new TextDecoder().decode(value);}}
      finally {void reader.cancel().catch(()=>{});reader.releaseLock();}
      body=JSON.parse(text);if(!['return','history-start','history-progress','history-promote'].includes(body.action) || Object.keys(body).some(k=>!['source','action','input','expected'].includes(k))) return respond({code:'invalid'},400);
      if(body.action==='return') {
        if(bytes>2048)return respond({code:'invalid'},413);
        if(Object.hasOwn(body,'input') || Object.hasOwn(body,'expected'))return respond({code:'invalid'},400);
      } else if(env.VECTOR_DRAIN_MODE==='paused-for-upgrade' && body.action!=='history-progress')return respond({code:'paused'},503);
      source=body.source;
    } else return respond({code:'method'},405);
    if(!exactText(source,256)) return respond({code:'invalid'},400);
    if(body?.action==='history-start')return respond(await (source==='drive'?startDriveHistory:startGmailHistory)(env,{...body.input,source}));
    if(body?.action==='history-progress')return respond(await (source==='drive'?driveHistoryProgress:historyLoadProgress)(env,source));
    if(body?.action==='history-promote')return respond(await (source==='drive'?promoteDriveHistory:promoteGmailHistory)(env,source,body.expected));
    const row=request.method==='POST'?await returnRefreshToLaptop(env,source):await sourceState(env,source);
    if(!row) return respond({code:'unmanaged'});
    // Private control responses carry the opaque checkpoint for compatible
    // laptop bridges, never provider credentials or a live lease capability.
    let progress; try { progress=JSON.parse(row.progress_receipt); } catch {}
    const history = ['gmail-history-v1','drive-history-v1'].includes(row.cursor_format);
    let firstLoad; try { if(row.kind==='drive')firstLoad=driveFirstLoadStatus(row.cursor); } catch {}
    return respond({...(validSourceProgress(progress)?{progress}:{}),...(firstLoad?{first_load:firstLoad}:{}),code:'verified',source:row.source,kind:row.kind,mode:row.mode,generation:row.generation,
      cursor:row.cursor,cursorFormat:row.cursor_format,bridgeVersion:row.bridge_version,
      leased:row.lease_id!==null && (!history || row.expires_at>row.progress_now),binding:row.binding,retryAt:row.next_attempt_at});
  } catch {return respond({code:'unavailable'},503);}
}
