import { sourceRetryPermitted } from './source-progress-policy.mjs';
import { readFileSync } from 'node:fs';
import { renderCliCommands } from './cli-guidance.mjs';

const failure=()=>Object.assign(new Error('Refresh ownership could not be verified. Keep this source held and retry the ownership check.'),{code:'REFRESH_OWNERSHIP_UNVERIFIED'});
export function createRefreshClient({base,adminKey,request=fetch}) {
  const origin=new URL(base);
  if(origin.protocol!=='https:' || origin.username || origin.password || !adminKey) throw failure();
  const url=new URL('/api/admin/brain/refresh-owner',origin);
  async function call(source,action,extra={}) {
    const target=new URL(url);if(!action) target.searchParams.set('source',source);
    const response=await request(target.href,{method:action?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(15_000),
      headers:{'X-Admin-Key':adminKey,'Content-Type':'application/json'},
      ...(action?{body:JSON.stringify({source,action,...extra})}:{})});
    if(!response.ok) throw failure();const body=await response.json();
    if(action?.startsWith('history-')) {
      if(body?.source!==source || !['history','promoted'].includes(body.code))throw failure();
      return body;
    }
    if(body?.code==='unmanaged' && !action) return body;
    if(body?.code!=='verified' || body.source!==source || !['cloud','laptop'].includes(body.mode) ||
      !Number.isSafeInteger(body.generation) || body.generation<1 || typeof body.leased!=='boolean' ||
      !['cursor','cursorFormat','bridgeVersion','binding','kind'].every(k=>typeof body[k]==='string')) throw failure();
    return body;
  }
  async function laptop(source,action,extra={}) {
    const target=new URL('/api/admin/brain/refresh-laptop',origin);
    const payload={source,action,...extra};
    const json=JSON.stringify(payload);if(new TextEncoder().encode(json).length>1024*1024)throw failure();
    const response=await request(target.href,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15_000),
      headers:{'X-Admin-Key':adminKey,'Content-Type':'application/json'},body:json});
    if(!response.ok)throw failure();const body=await response.json();
    if(action==='claim') {
      if(body?.code!=='claimed' || body.source!==source || typeof body.leaseId!=='string' || !body.leaseId ||
        !Number.isSafeInteger(body.generation) || body.generation<1 ||
        !['kind','binding','cursor','cursorFormat','bridgeVersion'].every(k=>typeof body[k]==='string'))throw failure();
    } else if(action==='unit') {
      if(body?.code!=='covered' || !['checkpoint','committed','replayed','superseded'].includes(body.outcome) ||
        typeof body.cursor!=='string' || typeof body.complete!=='boolean')throw failure();
    } else if(body?.code!=='released')throw failure();
    return body;
  }
  return {read:source=>call(source),
    startHistory:(source,input)=>call(source,'history-start',{input}),
    historyProgress:source=>call(source,'history-progress'),
    promoteHistory:(source,{expected})=>call(source,'history-promote',{expected}),
    async verifyHistoryParts(source,envelopes) {
      const {readCurrentIngestParts}=await import('./ingest-part-proof.mjs');
      return readCurrentIngestParts({base:origin.origin,adminKey,source,envelopes,request});
    },
    claimLaptop:(source,expected)=>laptop(source,'claim',{expected}),
    coverLaptop:(source,owned,proposal)=>laptop(source,'unit',{leaseId:owned.leaseId,generation:owned.generation,proposal}),
    finishLaptop:(source,owned,{failed,retryAt=0})=>laptop(source,'finish',{leaseId:owned.leaseId,generation:owned.generation,failed,
      ...(retryAt ? {retryAt} : {})}),
    async returnToLaptop(source) {
    const changed=await call(source,'return'),saved=await call(source);
    if(changed.mode!=='laptop' || changed.leased || saved.mode!=='laptop' || saved.leased ||
      ['source','generation','cursor','cursorFormat','bridgeVersion','binding','kind'].some(k=>saved[k]!==changed[k])) throw failure();
    return saved;
  }};
}
export async function configuredRefreshClient(manifestPath,manifest,{resolveKey,request}={}) {
  if(!manifest.brain?.domain) throw failure();
  const key=await (resolveKey??(await import('../brain.mjs')).resolveAdminKey)(manifestPath);
  return createRefreshClient({base:'https://'+manifest.brain.domain,adminKey:key,request});
}

// A managed source MUST NOT fall through to the older unfenced loader. Lanes
// that supply provider adapters also supply the exact cursor bridge here.
export function laptopOwnershipRunner({client,bridges={},bridgeFactory,legacy,now=Date.now}) {
  return async(source,lease)=>{
    if(!['gmail','google_drive','calendar'].includes(source.run_key)) return legacy(source,lease);
    const names=source.source_names?.length?source.source_names:[source.run_key==='google_drive'?'drive':source.run_key];
    const states=[];
    for(const name of names) {
      lease.assertOwned();
      if(Number.isFinite(lease.deadlineAt) && now()>=lease.deadlineAt) throw failure();
      states.push(await client.read(name));lease.assertOwned();
    }
    if(states.every(state=>state.code==='unmanaged')) return legacy(source,lease);
    if(states.some(state=>state.mode==='cloud' || state.leased)) return {refresh_owner_deferred:true,owner_code:'cloud_owner'};
    // A legacy grouped loader would also write its managed members. Keep the
    // whole group visible and held until an exact grouped bridge is supplied.
    if(names.length!==1) return {refresh_owner_deferred:true,owner_code:'cursor_bridge_required'};
    const state=states[0];
    if (!sourceRetryPermitted(state.progress,now())) return {refresh_owner_deferred:true,owner_code:'source_progress',progress:state.progress};
    const registered=bridges[state.kind];
    const bridge=registered
      ? (typeof registered==='function'?await registered(state):registered)
      : await bridgeFactory?.(state);
    if(!bridge || bridge.cursorFormat!==state.cursorFormat || bridge.bridgeVersion!==state.bridgeVersion || bridge.binding!==state.binding) {
      return {refresh_owner_deferred:true,owner_code:'cursor_bridge_required'};
    }
    // The bridge must acquire the authoritative D1 laptop lease, use this typed
    // cursor and commit under that lease. A status read alone grants no write.
    return bridge.run({source,state,lease});
  };
}
export async function cmdCloudRefresh(args,{readManifest=p=>JSON.parse(readFileSync(p,'utf8')),clientFactory=configuredRefreshClient,
  write=console.log,...options}={}) {
  if(args.length!==4 || args[0]!=='return' || args[2]!=='--source' || !args[1] || !args[3]) {
    write(renderCliCommands('Usage: brain cloud-refresh return <manifest> --source <source>'));return 1;
  }
  try {
    const manifest=await readManifest(args[1]);
    const client=await clientFactory(args[1],manifest,options);
    await client.returnToLaptop(args[3]);
    write('Laptop refresh ownership verified. The saved checkpoint is preserved; a compatible daily run still needs to be verified.');
    return 0;
  } catch {write('Laptop refresh ownership is unverified. Keep the source held and retry this return command.');return 1;}
}
