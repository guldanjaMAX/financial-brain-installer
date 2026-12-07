/** Read-only observation and fail-closed release admission. No credential lookup. */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Acceptance } from '../acceptance.mjs';
import { runAll as doctorRunAll } from '../doctor.mjs';
import { baselineChecks, checkId, withCheckPolicy } from './check-policy.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const SHA = /^[a-f0-9]{64}$/u;
const ID = /^[a-z][a-z0-9-]*\.[a-z0-9-]{1,64}$/u;
const reasons = new Set(['CHECK_OK','CHECK_FAILED','CHECK_WARNING','NOT_CHECKED','READ_UNAVAILABLE',
  'CANARY_WRITE_FORBIDDEN','RULE_UNAVAILABLE','BASELINE_MISSING','INVALID_RESULT','TIME_BUDGET','HEALTH_CHECK_FAILED','CHECK_INCOMPLETE']);
const states = new Set(['pass','fail','warn','not_checked']);
const root = fileURLToPath(new URL('../',import.meta.url));
const fail = code => { throw Object.assign(new Error(code),{code}); };

// The only excluded control file carries admission evidence, never executable
// checks. Hash all distributable code and configuration, not Git/test state.
export function canaryBuildId(rows) {
  const seen = new Set();
  const hash = createHash('sha256').update('brain.canary.code-build.v1\0');
  for (const row of [...rows].sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    if (!row.path || seen.has(row.path) || !Buffer.isBuffer(row.bytes)) fail('CANARY_BUILD_INVALID');
    seen.add(row.path);
    hash.update(JSON.stringify([row.path,row.bytes.length,digest(row.bytes)])+'\n');
  }
  if (!seen.size) fail('CANARY_BUILD_INVALID');
  return hash.digest('hex');
}
export function installedCanaryBuildId(directory = root) {
  const pkg = JSON.parse(readFileSync(join(directory,'package.json'),'utf8'));
  const rows = [], seen = new Set();
  const visit = relative => {
    if (relative === 'operations/check-enforcement.json' || seen.has(relative)) return;
    seen.add(relative);
    const path = join(directory,relative), stat = lstatSync(path);
    if (stat.isSymbolicLink()) fail('CANARY_BUILD_INVALID');
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(`${relative.replace(/\/$/u,'')}/${name}`);
    } else if (stat.isFile()) rows.push({path:relative,bytes:readFileSync(path)});
    else fail('CANARY_BUILD_INVALID');
  };
  // Match the package allowlist; exclusions remain exclusions. The reviewed
  // bundle inventory ships with operations/. npm does not publish package-lock.
  const excluded = pkg.files.filter(x=>x.startsWith('!')).map(x=>x.slice(1));
  for (const name of ['package.json',...pkg.files.filter(x=>!x.startsWith('!'))]) {
    if (!excluded.includes(name)) visit(name.replace(/\/$/u,''));
  }
  return canaryBuildId(rows.filter(row=>!excluded.some(x=>x.startsWith('**/') ? row.path.endsWith(x.slice(3)) : row.path === x)));
}
export function brainIdentity(manifest) {
  const domain = manifest?.brain?.domain;
  if (typeof domain !== 'string' || !domain || new URL(`https://${domain}`).host !== domain) fail('CANARY_TARGET_INVALID');
  const cf = manifest.infrastructure?.cloudflare ?? {};
  return digest(JSON.stringify([domain,cf.account_id ?? null,cf.d1_database_id ?? null]));
}

const readable = new Map([
  ['/health',new Set(['GET'])], ['/api/admin/brain/documents',new Set(['GET'])],
  ['/api/admin/brain/freshness',new Set(['GET'])], ['/api/admin/brain/zones',new Set(['GET'])],
  ['/api/admin/brain/answer-selfcheck',new Set(['POST'])],
  ['/api/rag/unified',new Set(['POST'])],
]);
export function readOnlyCanaryFetch(base, fetchImpl) {
  const origin = new URL(base).origin;
  return async (input, init = {}) => {
    const url = new URL(String(input)), method = init.method ?? 'GET';
    if (url.origin !== origin || url.username || url.password || !readable.get(url.pathname)?.has(method)) fail('CANARY_WRITE_FORBIDDEN');
    return fetchImpl(url.href,{...init,redirect:'error',signal:init.signal ?? AbortSignal.timeout(20_000)});
  };
}

export async function runCanary({ buildId, brainId, rules, now = Date.now, origin = 'synthetic', budgetMs = 8*60_000 }) {
  if (!SHA.test(buildId) || !SHA.test(brainId) || !['live','synthetic'].includes(origin) || !rules?.length) fail('CANARY_INPUT_INVALID');
  const started = now(), seen = new Set(), results = [];
  for (const rule of rules) {
    if (!ID.test(rule.id) || seen.has(rule.id)) fail('CANARY_RULE_INVALID');
    seen.add(rule.id);
    let value;
    try { value = now()-started >= budgetMs ? {status:'not_checked',reason_code:'TIME_BUDGET'} : await rule.run(); }
    catch (error) { value = {status:'not_checked',reason_code:error?.code === 'CANARY_WRITE_FORBIDDEN' ? error.code : 'READ_UNAVAILABLE'}; }
    if (!states.has(value?.status) || !reasons.has(value?.reason_code)) value={status:'not_checked',reason_code:'INVALID_RESULT'};
    results.push({id:rule.id,status:value.status,reason_code:value.reason_code});
  }
  return {schema_version:1,mode:'observe',build_id:buildId,brain_id:brainId,origin,
    observed_at:new Date(started).toISOString(),clean:results.every(x=>x.status==='pass'),results};
}

/**
 * Receipts are private operator evidence. The trusted release job pins the two
 * identities separately; a receipt cannot nominate its own qualifying Brain.
 * Reject synthetic, partial, duplicate, stale-build and future observations.
 */
export function releaseCanaryGate({buildId,policy,targets,receipts,now=Date.now}) {
  const issues = [], checks = policy?.checks;
  if (!SHA.test(buildId) || !Array.isArray(checks) || checks.some(x=>!ID.test(x?.id)||!['observe','enforce'].includes(x.mode)) ||
      new Set(checks.map(x=>x.id)).size !== checks.length) return {passed:false,issues:[{reason_code:'CANARY_POLICY_INVALID'}]};
  const enforced = checks.filter(x=>x.mode==='enforce');
  if (!enforced.length) return {passed:true,issues:[]};
  if (!targets || !SHA.test(targets.founder) || !SHA.test(targets.second) || targets.founder === targets.second) {
    return {passed:false,issues:[{reason_code:'CANARY_TARGETS_REQUIRED'}]};
  }
  for (const id of [targets.founder,targets.second]) {
    const matching = (Array.isArray(receipts)?receipts:[]).filter(receipt=>receipt?.brain_id===id && receipt.build_id===buildId &&
      receipt.schema_version===1 && receipt.mode==='observe' && receipt.origin==='live' &&
      Number.isFinite(Date.parse(receipt.observed_at)) && Date.parse(receipt.observed_at)<=now() &&
      Array.isArray(receipt.results) && receipt.results.length>0 &&
      receipt.results.every(row=>ID.test(row?.id)&&states.has(row.status)&&reasons.has(row.reason_code)) &&
      new Set(receipt.results.map(row=>row.id)).size===receipt.results.length);
    // One receipt must cover the entire enforcing set. Never assemble a green
    // decision by selecting successful fragments from different failed runs.
    const clean = matching.some(receipt=>enforced.every(check=>receipt.results.some(row=>row.id===check.id && row.status==='pass' && row.reason_code==='CHECK_OK')));
    if (!clean) issues.push({reason_code:'CLEAN_REAL_BRAIN_RECEIPT_REQUIRED',brain_id:id});
  }
  return {passed:issues.length===0,issues};
}

export function readCanaryPolicy(directory = root) {
  const value=JSON.parse(readFileSync(join(directory,'operations/check-enforcement.json'),'utf8'));
  if (value.schema_version!==1 || !Array.isArray(value.checks)) fail('CANARY_POLICY_INVALID');
  const defaults=baselineChecks(), ids=new Set(defaults.map(row=>row.id));
  if (value.checks.some(row=>ids.has(row.id))) fail('CANARY_POLICY_INVALID');
  return {...value,checks:[...defaults,...value.checks]};
}

/** Actual production predicates; unexercised paths are visible and cannot certify. */
export async function observeBrain({manifest,adminKey,fetchImpl=fetch,now=Date.now,buildId=installedCanaryBuildId(),
  doctorOptions={},healthRule,checkRule,finishRules=[]}) {
  const base=`https://${manifest.brain.domain}`;
  const deadline=AbortSignal.timeout(8*60_000);
  const request=readOnlyCanaryFetch(base,(url,init)=>fetchImpl(url,{...init,signal:AbortSignal.any([init.signal,deadline])}));
  const measured=new Map();
  let activeResults;
  const unsafeDoctor=new Set(['wrangler','wrangler login','Claude Code','Codex','Google connection','Network','Windows credential protection',
    ...(process.platform==='win32'?['Install session']:[])].map(name=>checkId('doctor',name)));
  const note=row=> {
    const unavailable=unsafeDoctor.has(row.id);
    if(unavailable) row={...row,status:'skip'};
    const status = ['ok','pass'].includes(row.status)?'pass':row.status==='fail'?'fail':row.status==='warn'?'warn':'not_checked';
    // Repeated dynamic source/question checks keep their worst observation.
    const result={id:row.id,status,reason_code:unavailable?'CANARY_WRITE_FORBIDDEN':status==='pass'?'CHECK_OK':status==='fail'?'CHECK_FAILED':status==='warn'?'CHECK_WARNING':'NOT_CHECKED'};
    activeResults?.push(result);
    const rank={pass:0,warn:1,not_checked:2,fail:3};
    if (!measured.has(row.id)||rank[status]>rank[measured.get(row.id).status]) measured.set(row.id,result);
  };
  const suite=new Acceptance({base,adminKey,manifest,expectVersion:manifest.brain.version,fetchImpl:request,retrievalRetry:{attempts:0}});
  const tasks=[
    ['acceptance-reach',()=>suite.tierReach()],['acceptance-data',()=>suite.tierData()],
    ['acceptance-retrieval',()=>suite.tierRetrieval(manifest.testing?.probe_questions??[])],
    ['acceptance-safety',()=>suite.tierSafety()],['acceptance-operations',()=>suite.tierOperations(null)],
    ['doctor',()=>doctorRunAll({...doctorOptions,manifest,
      // npx may install a package; native helpers may refresh credentials.
      // No process runner or credential reader is available to this observer.
      localRun:()=>({ok:false,out:''}),networkCheck:async()=>({name:'Network',status:'warn'}),
      skipCloudflare:true,googleStorageCheck:()=>({backend:'file',exists:false}),
      googleStorageReadability:()=>({readable:false}),windowsCredentialCheck:()=>({name:'Windows credential protection',status:'warn'}),
      onResult:row=>note({id:checkId('doctor',row.name),status:
        ['wrangler','wrangler login','Claude Code','Codex','Google connection','Network','Windows credential protection'].includes(row.name)
          || row.name==='Install session' && process.platform==='win32' ? 'skip' : row.status})})],
    ['health',healthRule&&(()=>healthRule(request))],['check',checkRule&&(()=>checkRule(request))],
    ['finish',null],
  ];
  const rules=tasks.map(([id,run])=>({id:`suite.${id}`,run:async()=>{
    if (!run) return {status:'not_checked',reason_code:'RULE_UNAVAILABLE'};
    const rows=[];
    activeResults=rows;
    let returned;
    try { returned=await withCheckPolicy({observe:true,onResult:note},run); }
    finally { activeResults=null; }
    if(states.has(returned?.status)&&reasons.has(returned?.reason_code)) return returned;
    const status=rows.some(row=>row.status==='fail')?'fail':rows.some(row=>row.status==='not_checked')?'not_checked'
      :rows.some(row=>row.status==='warn')?'warn':'pass';
    return {status,reason_code:status==='pass'?'CHECK_OK':status==='fail'?'CHECK_FAILED':status==='warn'?'CHECK_WARNING':'NOT_CHECKED'};
  }}));
  rules.push(...finishRules);
  const receipt=await runCanary({buildId,brainId:brainIdentity(manifest),now,origin:'live',rules});
  // Missing baseline rows stay untested even when an earlier tier failed.
  for (const row of baselineChecks()) if (!measured.has(row.id)) measured.set(row.id,{id:row.id,status:'not_checked',reason_code:'NOT_CHECKED'});
  receipt.results.push(...measured.values());
  receipt.clean=receipt.results.every(row=>row.status==='pass');
  return receipt;
}
