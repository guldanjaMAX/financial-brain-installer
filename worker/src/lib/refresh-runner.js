import { sourceRetryPermitted, SOURCE_PROGRESS_ACTION } from './source-progress-policy.js';
import { plaidRefreshRegistration } from './plaid-refresh.js';
import { driveRefreshRegistration } from './drive-refresh.js';
import { acquireRun, releaseRun, acquireSource, releaseSource, sourceState, completeUnit, retryEligibleSql } from './refresh-store.js';
import { providerAuthCode } from './provider-signin.js';
import { gmailRefreshFailureCode } from './gmail-refresh-failure.js';
export { enrollRefreshSource, returnRefreshToLaptop } from './refresh-store.js';

export const REFRESH_LIMITS=Object.freeze({items:20,sourceItems:10,pages:2,requests:100,sourceRequests:50,
  bytes:16*1024*1024,itemBytes:8*1024*1024,metadataBytes:1024*1024,textBytes:1_000_000,
  chunks:200,itemChunks:20,statements:200,batchStatements:100,admitMs:105_000,abortMs:110_000,totalMs:120_000,requestMs:15_000});
const stop=code=>Object.assign(new Error('Refresh deferred.'),{code});
const receipt=(code,counts={})=>({code,committed:0,replayed:0,failed:0,...counts});

export function createRefreshBudget({limits={},now=()=>performance.now(),transport=globalThis.fetch}={}) {
  const cap={...REFRESH_LIMITS};
  for(const [key,value] of Object.entries(limits)) {
    if(!Object.hasOwn(cap,key) || !Number.isSafeInteger(value) || value<1 || value>cap[key]) throw stop('limits');
    cap[key]=value;
  }
  const started=now(),controller=new AbortController();
  if(!Number.isFinite(started) || started<0) throw stop('clock');
  let last=started;
  function elapsed() {
    const current=now();
    if(!Number.isFinite(current) || current<last) throw stop('clock');
    last=current;return current-started;
  }
  cap.abortMs=Math.min(cap.abortMs,cap.totalMs);
  cap.admitMs=Math.min(cap.admitMs,cap.abortMs);
  cap.requestMs=Math.min(cap.requestMs,cap.abortMs);
  const counts={items:0,pages:0,requests:0,bytes:0,chunks:0,statements:0};
  let closed=false,finalizing=false,exhausted=false;
  function check() { if(closed || exhausted && !finalizing || controller.signal.aborted || elapsed()>=cap.admitMs) throw stop('budget'); }
  function statements(n) {
    if(elapsed()>=cap.totalMs) throw stop('budget');
    // The source finalizer can need eleven statements; the invocation lease
    // release needs four more. Both must fit after admission stops.
    if(!Number.isSafeInteger(n) || n<1 || n>cap.batchStatements || counts.statements+n>cap.statements-(finalizing?0:15)) {
      exhausted=true;throw stop('budget');
    }
    counts.statements+=n;
  }
  function wrapDB(db) {
    function wrap(s) { return {bind:(...a)=>wrap(s.bind(...a)),
      first:async(...a)=>{statements(1);return s.first(...a);},
      all:async()=>{statements(1);return s.all();},
      _statement:s}; }
    return {prepare:sql=>wrap(db.prepare(sql)),batch:async ss=>{statements(ss.length);return db.batch(ss.map(s=>s._statement));}};
  }
  function source(origins=[]) {
    let items=0,pages=0,requests=0,providerHold=null;
    return Object.freeze({signal:controller.signal,
      get providerHold() { return providerHold; },
      check,
      requireStatements(n) {
        check();
        if(!Number.isSafeInteger(n)||n<1||counts.statements+n>cap.statements-15)throw stop('budget');
      },
      requireBytes(n) {
        check();
        if(!Number.isSafeInteger(n)||n<0||counts.bytes+n>cap.bytes)throw stop('budget');
      },
      page() {check();if(pages>=cap.pages) throw stop('budget');pages++;counts.pages++;},
      admit(item) {
        check();if(items>=cap.sourceItems || counts.items>=cap.items) throw stop('budget');
        if(!Number.isSafeInteger(item?.textBytes) || item.textBytes<0 || item.textBytes>cap.textBytes ||
          !Number.isSafeInteger(item?.chunks) || item.chunks<0 || item.chunks>cap.itemChunks || counts.chunks+item.chunks>cap.chunks ||
          (item.statements?.length||0)+(item.debt?.length||0)+7>cap.batchStatements) throw stop('budget');
        items++;counts.items++;counts.chunks+=item.chunks;
      },
      canAdmit() {check();return items<cap.sourceItems && counts.items<cap.items;},
      async request(url,options={}, {metadata=false,scopedPermission=false,base64=false}={}) {
        check();const parsed=new URL(url);
        if(parsed.protocol!=='https:' || !origins.includes(parsed.origin) || parsed.username || parsed.password) throw stop('origin');
        if(base64&&(parsed.origin!=='https://gmail.googleapis.com'||!/^\/gmail\/v1\/users\/me\/messages\/[A-Za-z0-9_-]+\/attachments\/[A-Za-z0-9_%-]+$/.test(parsed.pathname)))throw stop('origin');
        if(requests>=cap.sourceRequests || counts.requests>=cap.requests) throw stop('budget');
        requests++;counts.requests++;
        return timed(async signal=>{
          const response=await transport(parsed.href,{...options,redirect:'manual',signal});
          if(response.redirected || response.status>=300 && response.status<400) {void response.body?.cancel().catch(()=>{});throw stop('redirect');}
          if(response.status===429 || response.status>=500 && response.headers.has('Retry-After')) providerHold={hold:'provider_cooldown',retryAfter:response.headers.get('Retry-After')};
          else if(response.status===401 || response.status===403 && !scopedPermission) providerHold={hold:'authorization'};
          const reader=response.body?.getReader();const chunks=[];let length=0;
          try {if(reader) for(;;) {
            const {done,value}=await reader.read();if(done) break;
            length+=value.byteLength;counts.bytes+=value.byteLength;
            const itemLimit=base64?Math.ceil(cap.itemBytes*4/3)+4096:cap.itemBytes;
            if(length>itemLimit || metadata && length>cap.metadataBytes || counts.bytes>cap.bytes) throw stop('budget');
            if(signal.aborted) throw stop('timeout');chunks.push(value);
          }} finally {if(reader){void reader.cancel().catch(()=>{});reader.releaseLock();}}
          const body=new Uint8Array(length);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.length;}
          return new Response([204,205,304].includes(response.status)?null:body,{status:response.status,headers:response.headers});
        },Math.min(cap.requestMs,cap.abortMs-elapsed()));
      },
    });
  }
  async function timed(fn,milliseconds=cap.abortMs-elapsed()) {
    check();if(milliseconds<=0) throw stop('budget');
    const abort=new AbortController();let timer;
    const onAbort=()=>abort.abort();controller.signal.addEventListener('abort',onAbort,{once:true});
    try {return await Promise.race([fn(abort.signal),new Promise((_,reject)=>{
      timer=setTimeout(()=>{abort.abort();reject(stop('timeout'));},milliseconds);
    })]);} finally {clearTimeout(timer);controller.signal.removeEventListener('abort',onAbort);}
  }
  return {counts,cap,check,source,wrapDB,timed,get exhausted(){return exhausted;},finish(){finalizing=true;},resume(){finalizing=false;},close(){closed=true;controller.abort();}};
}

function deferredProgress(row) {
  let progress;
  try { progress=JSON.parse(row.progress_receipt); } catch { return null; }
  return sourceRetryPermitted(progress,row.progress_now) ? null : progress;
}

export async function runRefreshSource(env,source,actor,adapter,options={}) {
  if(!['cloud','laptop'].includes(actor)) throw stop('actor');
  if(actor==='cloud' && env.CLOUD_GOOGLE_ENABLED!=='1' && env.CLOUD_MICROSOFT_ENABLED!=='1') return receipt('off');
  const ownBudget=!options.budget;
  const budget=options.budget??createRefreshBudget(options);
  const scoped={...env,DB:budget.wrapDB(env.DB)};
  let owned,sourceBudget,failed=false,decisionHold=null,authCode=null,checked=false,retryAt=0,failureCode=null,committing=false;
  const result=receipt('partial');
  try {
    budget.check();const row=await sourceState(scoped,source,true);
    if(row?.storageWait) return receipt("storage_wait");
    if(!row) return receipt('unmanaged');
    if(actor==='cloud' && (row.kind==='microsoft' ? env.CLOUD_MICROSOFT_ENABLED!=='1' : env.CLOUD_GOOGLE_ENABLED!=='1')) return receipt('off');
    if(row.mode!==actor) return receipt('not_owner');
    const progress=deferredProgress(row);
    if (progress) return receipt(progress.reason_code,{progress,reason:SOURCE_PROGRESS_ACTION});
    if(!adapter) return receipt('binding');
    // A factory may stand down before the source is claimed (Drive: incomplete
    // family index); the adapter itself is always built from the claimed row.
    if(typeof adapter==='function' && typeof adapter.preClaim==='function') await adapter.preClaim({env:scoped,row});
    if(typeof adapter!=='function' && (row.binding!==adapter.binding || row.cursor_format!==adapter.cursorFormat || row.bridge_version!==adapter.bridgeVersion)) return receipt('binding');
    owned=await acquireSource(scoped,row,actor);
    if(!owned) return receipt('busy');
    if(typeof adapter==='function')adapter=await adapter({env:scoped,row:owned});
    if(!adapter || row.binding!==adapter.binding || row.cursor_format!==adapter.cursorFormat || row.bridge_version!==adapter.bridgeVersion)return receipt('binding');
    sourceBudget=budget.source(adapter.origins);
    let cursor=owned.cursor;
    while(sourceBudget.canAdmit()) {
      const unit=await budget.timed(signal=>adapter.next({cursor,budget:sourceBudget,signal}));
      budget.check();
      if(!unit || typeof unit.complete!=='boolean' || (!unit.item && unit.complete!==true && !unit.guards?.length && unit.checkpoint!==true)) throw stop('adapter');
      if(unit.item) sourceBudget.admit({...unit.item,statements:[...unit.item.statements,...(unit.guards??[])]});
      committing=true;
      const coverage={};
      const outcome=await completeUnit(scoped,owned,{cursor,...unit},coverage);
      committing=false;
      if(outcome==='committed') result.committed++;
      if(outcome==='replayed' || outcome==='superseded') result.replayed++;
      cursor=unit.nextCursor;
      if(unit.loadedAt)checked=true;
      if(unit.complete){result.code=coverage.waiting?'partial':'complete';checked=true;break;}
    }
    return result;
  } catch(error) {
    if(!owned) throw error;
    // Credential/read adapters may sanitize a metered D1 exception. The local
    // budget remains authoritative; exhaustion is not a provider failure.
    const bounded=error.code==='budget' || budget.exhausted;
    decisionHold=!bounded && ['unreadable','deletion_review','authorization'].includes(error.progressHold)?{hold:error.progressHold}:null;
    failed=!bounded;
    authCode=bounded?null:providerAuthCode(error,owned.kind);
    failureCode=['needs_reconnect','renew_credential','throttled','not_found','provider_unavailable','content_safety','no_readable_body','cursor'].includes(error.code)?error.code:'refresh_failed';
    if(owned.kind==='gmail' && actor==='cloud') failureCode=gmailRefreshFailureCode(
      committing && !['budget','fenced','conflict','cursor'].includes(error.code)
        ? 'GMAIL_REFRESH_WRITE_PENDING' : error.sourceIssueCode);
    // A 503 keeps its failure identity without losing the provider's cooldown.
    retryAt=['throttled','provider_unavailable'].includes(error.code) && Number.isSafeInteger(error.retryAt)?error.retryAt:0;
    result.code=bounded?'budget':['timeout','fenced','conflict','cursor'].includes(error.code)?error.code:'retry';
    result.failed=failed?1:0;
    return result;
  } finally {
    // Finalization has reserved D1 capacity and never clears a successor lease.
    if(owned) {
      budget.finish();
      try {result.progress=await releaseSource(scoped,owned,{failed,authCode,checked:checked&&!failed,trackProgress:true,retryAt,failureCode,...(sourceBudget?.providerHold??decisionHold)});
        if(result.progress?.reason_code==='stalled'){result.code='stalled';result.reason=SOURCE_PROGRESS_ACTION;}} finally {if(ownBudget) budget.close();else budget.resume();}
    } else if(ownBudget) budget.close();
  }
}

export async function runCloudRefresh(env,{adapters={drive:driveRefreshRegistration(),plaid:plaidRefreshRegistration()},...options}={}) {
  const googleEnabled=env.CLOUD_GOOGLE_ENABLED==='1',microsoftEnabled=env.CLOUD_MICROSOFT_ENABLED==='1';
  if(!googleEnabled && !microsoftEnabled && env.BANK_FEED_PROVIDER!=='plaid') return receipt('off');
  if(env.STORAGE!=='d1' || !env.DB?.prepare || env.VECTOR_DRAIN_MODE==='paused-for-upgrade') return receipt('paused');
  // Plaid owns its existing bounded Item lease/window and ledger transaction.
  // It runs independently of Google consent and never uses document cursors.
  let plaid;
  try { if(adapters.plaid?.run) plaid=await adapters.plaid.run(env); }
  catch { plaid={ran:0,items:[],unavailable:true}; }
  const result=googleEnabled || microsoftEnabled
    ? await runDocumentCloudRefresh(env,{adapters,...options}) : receipt(plaid?'complete':'off',{sources:0});
  if(!plaid) return result;
  const failed=plaid.unavailable?1:plaid.items.filter(item=>!item.ok).length;
  return {...result,code:failed || plaid.health_attention>0 ? 'partial'
    : ['off','unmanaged'].includes(result.code)?'complete':result.code,
    failed:result.failed+failed,sources:(result.sources||0)+plaid.ran,plaid};
}

async function runDocumentCloudRefresh(env,{adapters,...options}) {
  const budget=createRefreshBudget(options),scoped={...env,DB:budget.wrapDB(env.DB)};
  let lease;
  const result=receipt('complete',{sources:0});
  try {
    lease=await acquireRun(scoped);if(!lease) return receipt('busy');
    if(env.GOOGLE_CLOUD_SOURCES) {
      const {reconcileApprovedDriveRoots}=await import('./google-cloud-enroll.js');
      await reconcileApprovedDriveRoots(scoped);
    }
    // Filter provider switches, cooldowns and active leases before allocating slots.
    const kinds = Object.keys(adapters).filter(kind => kind !== 'plaid' && adapters[kind] &&
      (kind === 'microsoft' ? env.CLOUD_MICROSOFT_ENABLED === '1' : env.CLOUD_GOOGLE_ENABLED === '1'));
    const now = "CAST(unixepoch('subsec')*1000 AS INTEGER)";
    const rows = kinds.length ? await scoped.DB.prepare(`SELECT source,kind,receipt AS progress_receipt,${now} AS progress_now
      FROM refresh_sources LEFT JOIN refresh_progress USING(source)
      WHERE mode='cloud' AND next_cloud_at<=${now} AND next_attempt_at<=${now} AND expires_at<=${now}
      AND kind IN (${kinds.map(() => '?').join(',')})
      AND ${retryEligibleSql}
      ORDER BY COALESCE(last_attempt_at,0),source`).bind(...kinds).all() : { results: [] };
    for(const row of rows.results??[]) {
      if(result.sources===2) break;
      // Re-enrollment resets the attempt clocks but preserves the progress deadline.
      if(deferredProgress(row)) continue;
      budget.check();
      const next=await runRefreshSource(env,row.source,'cloud',adapters[row.kind],{budget});
      if(next.code==='storage_wait') continue;
      result.sources++;
      result.committed+=next.committed;result.replayed+=next.replayed;result.failed+=next.failed;
      if(next.code!=='complete') result.code='partial';
    }
    if(result.sources===0) result.code='unmanaged';
    return {...result,usage:{...budget.counts}};
  } catch(error) {
    return {...result,code:error.code==='budget'?'budget':'unavailable',failed:result.failed+1};
  } finally {
    budget.finish();
    try {if(lease) await releaseRun(scoped,lease);} finally {budget.close();}
  }
}
