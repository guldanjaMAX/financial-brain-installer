import {createRefreshBudget} from '../worker/src/lib/refresh-runner.js';
import {gmailDigest} from '../worker/src/lib/gmail-refresh-protocol.js';
import {DRIVE_HISTORY_FORMAT,DRIVE_HISTORY_BRIDGE,DRIVE_ORIGINS,driveHistoryError,parseDriveHistoryCursor,reviewedDriveScope} from '../worker/src/lib/drive-history-protocol.js';
import {createDriveHistoryReader} from '../worker/src/lib/drive-history-reader.js';
import {localDriveTokenReader} from './drive-refresh-bridge.mjs';
import {durableRetryAt} from './history-load-run.mjs';
export function createLocalDriveHistoryReader({manifest,readToken,loadStore,extract,now=Date.now}={}) {
 let connector;
 const token=readToken??localDriveTokenReader({manifest,loadStore,now});
 return createDriveHistoryReader({readToken:token,now,extract:extract??(async(file,{source,path,budget})=>{
 // The existing PC extractor remains authoritative for PDF, Office and native
 // Google exports. No import or local credential lookup precedes the lease.
 connector??=await import('../connectors/google-drive.mjs');
 const r=await connector.toEnvelope(async()=> (await token({budget})).access_token,file,{sourceName:source,pathOf:()=>path},
 {attempts:1,deferQuota:true,requestTimeoutMs:15000,deadlineAt:now()+90000,now,fetchImpl:(url,opts)=>budget.request(String(url),opts,{metadata:false})});
 return r;
 })});
}
export async function runDriveHistorySlice({client,source='drive',read,now=Date.now,maxUnits=20,limits,transport,monotonicNow,power=()=>({onBattery:false}),verifyParts=true,pollChanges=false}={}) {
 if(!client||typeof read!=='function'||!Number.isSafeInteger(maxUnits)||maxUnits<1||maxUnits>20)throw driveHistoryError();
 const state=await client.read(source);if(state.mode==='cloud')return client.historyProgress(source);
 if(state.cursorFormat!==DRIVE_HISTORY_FORMAT||state.bridgeVersion!==DRIVE_HISTORY_BRIDGE)throw driveHistoryError();
 if(power().onBattery)return {...await client.historyProgress(source),pause:'battery'};
 if(state.leased||state.retryAt>now())return client.historyProgress(source);
 let retryHint=null;
 const budget=createRefreshBudget({limits,now:monotonicNow,transport:async(...args)=>{retryHint=null;const response=await (transport??globalThis.fetch)(...args);if(!response.ok)retryHint=response.headers.get('Retry-After');return response;}});let owned,failed=false,retryAt=0;
 try {
 owned=await client.claimLaptop(source,state);let cursor=owned.cursor;const sb=budget.source(DRIVE_ORIGINS),binding=JSON.parse(state.binding),scope=reviewedDriveScope(binding.scope);
 if(typeof read.account!=='function'||await gmailDigest(await read.account(sb))!==binding.account)throw driveHistoryError();
 let opened=0;
 if(parseDriveHistoryCursor(cursor).phase==='ready') {
 const progress=await client.historyProgress(source);
 if(pollChanges||progress.blocked>0||progress.pending>0||progress.unreconciled>0||progress.phase==='indexing') {
 budget.check();cursor=(await client.coverLaptop(source,owned,{from:cursor,type:'catchup'})).cursor;opened=1;
 }
 }
 for(let i=opened;i<maxUnits;i++) {
 budget.check();if(power().onBattery)break;const c=parseDriveHistoryCursor(cursor);if(c.phase==='ready')break;
 const id=c.pending?.ids[0],type=id?'file':c.phase==='anchor'?'anchor':c.phase==='walk'?'walk':'changes';
 const result=await budget.timed(()=>read({operation:type,id,cursor:c,scope,budget:sb,source}));
 const proposal={from:cursor,type:result.unavailable?'folder-unavailable':result.reset?'reset':type,...(id?{id}:{}),...(result.reset?{}:{result})};
 const covered=await client.coverLaptop(source,owned,proposal);cursor=covered.cursor;
 if(type==='file'&&covered.coverage==='loaded'&&verifyParts) {const proof=await client.verifyHistoryParts(source,[result.envelope]);if(proof?.parts?.length!==1)throw driveHistoryError();}
 if(covered.complete)break;
 }
 } catch(e){if(e.code!=='budget'){failed=true;retryAt=durableRetryAt({retryAfter:e.retryAfter??retryHint},now());}}
 finally{budget.close();if(owned)await client.finishLaptop(source,owned,{failed,retryAt});}
 return client.historyProgress(source);
}
