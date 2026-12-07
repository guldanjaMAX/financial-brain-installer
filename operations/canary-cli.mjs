import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brainIdentity, installedCanaryBuildId, observeBrain } from './real-brain-canary.mjs';

export function parseCanaryArgs(argv) {
  const out={};
  for(let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if(arg==='--json' && !out.json) out.json=true;
    else if(arg==='--receipt' && !out.receipt && argv[i+1] && !argv[i+1].startsWith('-')) out.receipt=resolve(argv[++i]);
    else if(!arg.startsWith('-') && !out.manifestPath) out.manifestPath=resolve(arg);
    else throw new Error('CANARY_ARGUMENTS_INVALID');
  }
  if(!out.manifestPath) throw new Error('CANARY_MANIFEST_REQUIRED');
  return out;
}

/** A canary never resolves a control-plane address or opens an auth ceremony. */
export async function runCanaryCli(argv, {resolveKey,loadManifest=path=>({m:JSON.parse(readFileSync(path,'utf8'))}),
  fetchImpl,now,buildId,health,check,write=console.log}={}) {
  const args=parseCanaryArgs(argv);
  const {m}=loadManifest(args.manifestPath);
  brainIdentity(m); // validate the target before any credential read
  const key=resolveKey(args.manifestPath,{ignoreEnvironment:true});
  if(typeof key!=='string'||!key) throw new Error('CANARY_ACCESS_UNAVAILABLE');
  const receipt=await observeBrain({manifest:m,adminKey:key,fetchImpl,now,buildId:buildId??installedCanaryBuildId(),
    healthRule:health&&(request=>health(args.manifestPath,m,key,request)),checkRule:check&&(request=>check(args.manifestPath,m,key,request))});
  const json=JSON.stringify(receipt,null,2)+'\n';
  if(args.receipt) writeFileSync(args.receipt,json,{flag:'wx',mode:0o600});
  if(args.json) write(json.trimEnd());
  else {
    write(`Canary observed ${receipt.results.length} rules. Nothing in the Brain was changed.`);
    for(const row of receipt.results.filter(row=>row.status!=='pass')) write(`${row.id}: ${row.status} [${row.reason_code}]`);
    write(`Receipt: ${receipt.build_id}; Brain: ${receipt.brain_id}; ${receipt.observed_at}`);
    write(receipt.clean?'Every observed rule passed.':'Some rules would fail or could not be checked. This receipt cannot approve those rules.');
  }
  return receipt;
}
