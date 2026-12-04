import test from 'node:test';
import {fileURLToPath} from 'node:url';
const runtimeRoot=process.env.BANK_RUNTIME_ROOT || fileURLToPath(new URL('../../../../',import.meta.url));
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';

import {join,dirname} from 'node:path';
import {Readable} from 'node:stream';
import {validatePlaidReturnAddress} from '../../../../operations/bank-feed-owner-secrets.mjs';
import {saveBankKeys as saveRaw,readInput} from '../source/setup-exe/bank-key-runner.mjs';
const absentDaily={runtimeURL:new URL('file:///fixture/brain.mjs'),scheduler:{},schedulerOptions:{adapter:{read:()=>({exists:false})}},
 lifecycle:{withBrainLifecycleLock:async(options,task)=>task({assertOwned:()=>true})}};
const saveBankKeys=(product,manifest,host,input,progress)=>saveRaw(product,manifest,host,input,progress,absentDaily);
const clientId='TESTONLY-client',secret='TESTONLY-secret';
const redirectUri='https://brain.example.invalid/app/connect/bank',linkToken='TESTONLY-link-token';
const input=(environment='sandbox')=>({clientId,secret,environment,registered:true});
function fixture(feed={enabled:false}){
 const dir=mkdtempSync(join(dirname(fileURLToPath(import.meta.url)),'.bank-keys-')),manifest=join(dir,'manifest.json'),calls=[];
 const original={brain:{domain:'brain.example.invalid'},corpora:{bank_feed:feed},client:{slug:'fixture'}};
 writeFileSync(manifest,JSON.stringify(original));
 const product={validatePlaidReturnAddress:pair=>validatePlaidReturnAddress({...pair,fetchImpl:async()=>{
   calls.push('check');return Response.json({link_token:linkToken});}}),
  writeManifestAtomically(p,m){calls.push('write');writeFileSync(p,JSON.stringify(m));},
  async withManifestCloudflareControl(p,fn,opts){calls.push('control');assert.equal(opts.interactive,false);return fn();},
  async cmdDeploy(){calls.push('deploy');},
  async cmdConnectBank(p,flags,opts){calls.push('save');assert.equal(flags['replace-keys'],true);assert.equal(opts.open,false);
   assert.equal(await opts.readSecret('client'),clientId);assert.equal(await opts.readSecret('secret'),secret);
   assert.ok(!JSON.stringify(process.argv).includes(secret));return {provider:'plaid',secrets_written:['BANK_FEED_CLIENT_ID','BANK_FEED_SECRET']};}};
 return {manifest,calls,product,original,clean:()=>rmSync(dir,{recursive:true,force:true})};
}
test('bounded stdin refuses empty/invalid keys at the reached validation boundary',async()=>{
 for(const pair of [{...input(),secret:''},{...input(),clientId:'a b'},{...input(),secret:clientId}])await assert.rejects(readInput(Readable.from([JSON.stringify(pair)])),/BANK_INPUT_INVALID/);
 await assert.rejects(readInput(Readable.from(['x'.repeat(2049)])),/BANK_INPUT_INVALID/);
 assert.deepEqual(await readInput(Readable.from([JSON.stringify(input())])),input());
});
for(const environment of ['sandbox','production'])test(`explicit owner save enables, deploys, saves exactly once in ${environment}`,async()=>{
 const f=fixture();try{const result=await saveBankKeys(f.product,f.manifest,'brain.example.invalid',input(environment));
 assert.equal(result.outcome,'saved');assert.deepEqual(f.calls,['check','control','write','deploy','save']);
 const feed=JSON.parse(readFileSync(f.manifest)).corpora.bank_feed;assert.equal(feed.enabled,true);assert.equal(feed.provider,'plaid');assert.equal(feed.environment,environment);
 assert.ok(!readFileSync(f.manifest,'utf8').includes(secret));assert.ok(!JSON.stringify(result).includes(secret));}finally{f.clean();}
});
test('deploy failure stops before key save and rolls local configuration back',async()=>{
 const f=fixture();try{f.product.cmdDeploy=async()=>{f.calls.push('deploy-failed');throw Error(secret);};
 const result=await saveBankKeys(f.product,f.manifest,'brain.example.invalid',input());
 assert.equal(result.outcome,'deploy-failed');assert.deepEqual(f.calls,['check','control','write','deploy-failed','write']);
 assert.deepEqual(JSON.parse(readFileSync(f.manifest)),f.original);assert.ok(!JSON.stringify(result).includes(secret));}finally{f.clean();}
});
test('existing production connection is not silently switched to sandbox',async()=>{
 const f=fixture({enabled:true,provider:'plaid',environment:'production',registered_redirect_uris:['https://brain.example.invalid/app/connect/bank']});
 try{const result=await saveBankKeys(f.product,f.manifest,'brain.example.invalid',input());assert.equal(result.outcome,'environment-conflict');assert.deepEqual(f.calls,[]);}finally{f.clean();}
});
test('partial key failure leaves enabled deployment for a complete-pair retry and never opens',async()=>{
 const f=fixture();try{f.product.cmdConnectBank=async()=>{f.calls.push('save-failed');throw Error(secret);};
 const result=await saveBankKeys(f.product,f.manifest,'brain.example.invalid',input());
 assert.equal(result.outcome,'save-failed');assert.deepEqual(f.calls,['check','control','write','deploy','save-failed']);
 assert.equal(JSON.parse(readFileSync(f.manifest)).corpora.bank_feed.enabled,true);assert.ok(!JSON.stringify(result).includes(secret));}finally{f.clean();}
});

test('real cmdConnectBank proves the selected environment, requires wrapping key and reads back both writes',async()=>{
 const {pathToFileURL}=await import('node:url');
 const runtime=await import(pathToFileURL(runtimeRoot+'/brain.mjs'));
 for(const environment of ['sandbox','production']) {
  const f=fixture();const writes=[],fetches=[];let inventories=0,saveCalls=0;
  try{
   const product={...f.product,validatePlaidReturnAddress:pair=>runtime.validatePlaidReturnAddress({...pair,
    fetchImpl:async(url,request)=>{fetches.push(url);const body=JSON.parse(request.body);
     assert.equal(body.redirect_uri,redirectUri);assert.equal(body.webhook,'https://brain.example.invalid/api/webhooks/plaid');
     assert.deepEqual(body.products,['transactions']);assert.deepEqual(body.transactions,{days_requested:730});
     assert.equal(body.client_id,clientId);assert.equal(body.secret,secret);return Response.json({link_token:linkToken});}}),
    cmdConnectBank:async(p,flags,opts)=>{saveCalls++;
    return runtime.cmdConnectBank(p,flags,{...opts,env:{},
     listWorkerSecretNames:async()=>{inventories++;return ['BANK_FEED_WRAPPING_KEY_V2',...writes.map(([name])=>name)];},
     putWorkerSecret:async(name,text)=>{writes.push([name,text]);},
     plaidFetchImpl:async(url,request)=>{fetches.push(url);assert.equal(JSON.parse(request.body).client_id,clientId);assert.equal(JSON.parse(request.body).secret,secret);
      return {ok:true,json:async()=>({institutions:[]})};}});
   }};
   const receipt=await saveBankKeys(product,f.manifest,'brain.example.invalid',input(environment));
   assert.equal(receipt.outcome,'saved');assert.equal(saveCalls,1);assert.equal(inventories,2);
   assert.deepEqual(writes,[['BANK_FEED_CLIENT_ID',clientId],['BANK_FEED_SECRET',secret]]);
   assert.deepEqual(fetches,[`https://${environment}.plaid.com/link/token/create`,`https://${environment}.plaid.com/institutions/get`]);
   assert.deepEqual(JSON.parse(readFileSync(f.manifest)).corpora.bank_feed.registered_redirect_uris,[redirectUri]);
   assert.ok(!JSON.stringify(receipt).includes(linkToken));
  }finally{f.clean();}
 }
});

test('Plaid must accept the exact URI before writes, even when locally recorded, and a retry checks again',async()=>{
 const {pathToFileURL}=await import('node:url');
 const runtime=await import(pathToFileURL(runtimeRoot+'/brain.mjs'));
 for(const previouslyRecorded of [false,true]) {
  const f=fixture(previouslyRecorded ? {enabled:true,provider:'plaid',environment:'sandbox',registered_redirect_uris:[redirectUri]} : undefined);
  let requests=0,accepted=false;
  try {
   const product={...f.product,validatePlaidReturnAddress:pair=>runtime.validatePlaidReturnAddress({...pair,
    fetchImpl:async(url,request)=>{
     requests++;
     assert.equal(url,'https://sandbox.plaid.com/link/token/create');
     assert.equal(JSON.parse(request.body).redirect_uri,redirectUri);
     return accepted ? Response.json({link_token:linkToken}) : Response.json({error_code:'INVALID_FIELD',
      error_message:`redirect_uri is not registered: ${redirectUri} ${secret}`},{status:400});
    }})};
   const before=readFileSync(f.manifest);
   const progress=[];
   const rejected=await saveBankKeys(product,f.manifest,'brain.example.invalid',input(),stage=>progress.push(stage));
   assert.deepEqual(rejected,{outcome:'return-address-not-registered',daily:{state:'attention',nextRun:null}});
   assert.equal(requests,1,'Plaid URI decision reached');
   assert.deepEqual(progress,['checking']);assert.deepEqual(f.calls,[]);assert.deepEqual(readFileSync(f.manifest),before);
   accepted=true;
   assert.deepEqual(await saveBankKeys(product,f.manifest,'brain.example.invalid',input()),{outcome:'saved',daily:{state:'attention',nextRun:null}});
   assert.equal(requests,2,'retry reached Plaid again');
   assert.deepEqual(f.calls,previouslyRecorded ? ['control','deploy','save'] : ['control','write','deploy','save']);
  }finally{f.clean();}
 }
});

test('wrong secret, unreachable Plaid and malformed replies stop at preflight with distinct fixed receipts',async()=>{
 for(const [expected,reply] of [
  ['invalid-keys',()=>Response.json({error_code:'INVALID_API_KEYS'},{status:400})],
  ['plaid-unreachable',()=>{throw Error(secret);}],
  ['plaid-check-failed',()=>new Response('malformed '+secret)],
 ]) {
  const f=fixture();let requests=0;
  try {
   f.product.validatePlaidReturnAddress=pair=>validatePlaidReturnAddress({...pair,fetchImpl:async url=>{
    requests++;assert.equal(url,'https://production.plaid.com/link/token/create');return reply();}});
   assert.deepEqual(await saveBankKeys(f.product,f.manifest,'brain.example.invalid',input('production')),{outcome:expected,daily:{state:'attention',nextRun:null}});
   assert.equal(requests,1,'provider decision reached');assert.deepEqual(f.calls,[]);
   assert.deepEqual(JSON.parse(readFileSync(f.manifest)),f.original);
  }finally{f.clean();}
 }
});

test('a hostname changed during Plaid preflight cannot deploy the new manifest, even if previously recorded',async()=>{
 const {pathToFileURL}=await import('node:url');
 const runtime=await import(pathToFileURL(runtimeRoot+'/brain.mjs'));
 for(const enabled of [false,true]) {
  const f=fixture({enabled,provider:'plaid',environment:'sandbox',registered_redirect_uris:[redirectUri]});
  try {
   const changed=structuredClone(f.original);changed.brain.domain='new-brain.example.invalid';
   f.product.writeManifestAtomically=runtime.writeManifestAtomically;
   let requests=0;
   f.product.validatePlaidReturnAddress=pair=>validatePlaidReturnAddress({...pair,fetchImpl:async()=>{
    requests++;writeFileSync(f.manifest,JSON.stringify(changed));return Response.json({link_token:linkToken});}});
   const receipt=await saveBankKeys(f.product,f.manifest,'brain.example.invalid',input());
   assert.deepEqual(receipt,{outcome:'unavailable',daily:{state:'attention',nextRun:null}});assert.equal(requests,1,'old address reached Plaid');
   assert.deepEqual(f.calls,[]);assert.deepEqual(JSON.parse(readFileSync(f.manifest)),changed);
  }finally{f.clean();}
 }
});

test('real custody rejects missing wrapping key before collecting or writing provider keys',async()=>{
 const {pathToFileURL}=await import('node:url');const runtime=await import(pathToFileURL(runtimeRoot+'/brain.mjs'));
 const f=fixture();let list=0,reads=0,writes=0;
 try{const product={...f.product,cmdConnectBank:(p,flags,opts)=>runtime.cmdConnectBank(p,flags,{...opts,env:{},
  listWorkerSecretNames:async()=>{list++;return [];},readSecret:async()=>{reads++;throw Error('unexpected');},putWorkerSecret:async()=>{writes++;}})};
 const receipt=await saveBankKeys(product,f.manifest,'brain.example.invalid',input());
 assert.equal(receipt.outcome,'save-failed');assert.equal(list,1,'real inventory decision reached');assert.equal(reads,0);assert.equal(writes,0);
 }finally{f.clean();}
});

test('real key rejection does not PUT either value after validator decision is reached',async()=>{
 const {pathToFileURL}=await import('node:url');const runtime=await import(pathToFileURL(runtimeRoot+'/brain.mjs'));
 const f=fixture();let fetches=0,writes=0;
 try{const product={...f.product,cmdConnectBank:(p,flags,opts)=>runtime.cmdConnectBank(p,flags,{...opts,env:{},
 listWorkerSecretNames:async()=>['BANK_FEED_WRAPPING_KEY_V2'],putWorkerSecret:async()=>{writes++;},
 plaidFetchImpl:async()=>{fetches++;return {ok:false,status:400,json:async()=>({error_code:'INVALID_API_KEYS'})};}})};
 const receipt=await saveBankKeys(product,f.manifest,'brain.example.invalid',input());assert.equal(receipt.outcome,'invalid-keys');assert.equal(fetches,1);assert.equal(writes,0);
 }finally{f.clean();}
});

test('stdin child suppresses import, provider and exception text; only fixed codes return',async()=>{
 const {spawnSync}=await import('node:child_process');const {fileURLToPath}=await import('node:url');
 const f=fixture();try{
 const module=join(f.manifest,'..','fake-product.mjs');
 const {mkdirSync}=await import('node:fs');const operations=join(f.manifest,'..','operations');mkdirSync(operations);
 writeFileSync(join(operations,'brain-lifecycle-lock.mjs'),'export const withBrainLifecycleLock=async(o,task)=>task({assertOwned:()=>true});');
 writeFileSync(join(operations,'daily-refresh-scheduler.mjs'),'export const createNativeDailyRefreshAdapter=()=>({read:()=>({exists:false})});');
 writeFileSync(module,`import {writeFileSync} from 'node:fs';
 console.log('TESTONLY-secret');process.stderr.write('TESTONLY-secret');
 export async function validatePlaidReturnAddress(pair){
  if(pair.redirectUri!=='${redirectUri}')throw Error('bad');console.log('${linkToken}');return 'validated';}
 export async function withManifestCloudflareControl(p,fn,o){if(o.interactive!==false)throw Error('bad');return fn();}
 export function writeManifestAtomically(p,m){writeFileSync(p,JSON.stringify(m));}
 export async function cmdDeploy(){console.warn('TESTONLY-secret');}
 export async function cmdConnectBank(p,flags,o){if(await o.readSecret('id')!=='TESTONLY-client'||await o.readSecret('secret')!=='TESTONLY-secret')throw Error('bad');
 if(JSON.stringify(process.argv).includes('TESTONLY-secret')||JSON.stringify(process.env).includes('TESTONLY-secret'))throw Error('bad');
 process.stdout.write('TESTONLY-secret');return {provider:'plaid',secrets_written:['BANK_FEED_CLIENT_ID','BANK_FEED_SECRET']};}`);
 const child=spawnSync(process.execPath,[fileURLToPath(new URL('../source/setup-exe/bank-key-runner.mjs',import.meta.url)),module,f.manifest,'brain.example.invalid'],{
 input:JSON.stringify(input()),encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH,HOME:process.env.HOME,USERPROFILE:process.env.HOME,BRAIN_NO_WRANGLER_LOGIN:'1'}});
 assert.equal(child.status,0);assert.equal(child.stderr,'');
 assert.deepEqual(child.stdout.trim().split('\n').map(JSON.parse),[{stage:'checking'},{stage:'configuring'},{stage:'deploying'},{stage:'saving'},{outcome:'saved',daily:{state:'attention',nextRun:null}}]);
 assert.ok(!child.stdout.includes(secret));assert.ok(!child.stdout.includes(linkToken));assert.ok(!readFileSync(f.manifest,'utf8').includes(secret));
 }finally{f.clean();}
});

test('actual atomic writer and every durable backup remain free of bank values',async()=>{
 const {pathToFileURL}=await import('node:url');const {readdirSync}=await import('node:fs');
 const runtime=await import(pathToFileURL(runtimeRoot+'/brain.mjs'));const f=fixture();
 try{let writes=0;const product={...f.product,writeManifestAtomically:(p,m,opts)=>{writes++;
  return runtime.writeManifestAtomically(p,m,{...opts,now:()=>new Date('2026-12-03T17:00:00Z')});}};
 const receipt=await saveBankKeys(product,f.manifest,'brain.example.invalid',input());assert.equal(receipt.outcome,'saved');assert.equal(writes,1);
 const files=readdirSync(dirname(f.manifest));assert.ok(files.length>=2,'real manifest and backup writes reached');
 for(const file of files){const bytes=readFileSync(join(dirname(f.manifest),file),'utf8');assert.ok(!bytes.includes(secret));assert.ok(!bytes.includes(clientId));}
 }finally{f.clean();}
});

test('rollback cannot overwrite a manifest edited during a failed deployment',async()=>{
 const {pathToFileURL}=await import('node:url');const runtime=await import(pathToFileURL(runtimeRoot+'/brain.mjs'));const f=fixture();let deploy=0,saves=0;
 try{const product={...f.product,writeManifestAtomically:(p,m,opts)=>runtime.writeManifestAtomically(p,m,{...opts,now:()=>new Date('2026-12-03T17:00:00Z')}),
 cmdDeploy:async()=>{deploy++;const current=JSON.parse(readFileSync(f.manifest));current.client.slug='changed-fixture';writeFileSync(f.manifest,JSON.stringify(current));throw Error('TESTONLY-failure');},
 cmdConnectBank:async()=>{saves++;throw Error('unexpected');}};
 const receipt=await saveBankKeys(product,f.manifest,'brain.example.invalid',input());assert.equal(deploy,1,'failed deployment and rollback decision reached');assert.equal(receipt.outcome,'deploy-uncertain');assert.equal(saves,0);
 assert.equal(JSON.parse(readFileSync(f.manifest)).client.slug,'changed-fixture');
 }finally{f.clean();}
});

test('unconfirmed save receipt cannot become a green success',async()=>{
 const f=fixture();let saves=0;try{f.product.cmdConnectBank=async()=>{saves++;return {provider:'plaid',secrets_written:['BANK_FEED_CLIENT_ID']};};
 const receipt=await saveBankKeys(f.product,f.manifest,'brain.example.invalid',input());assert.equal(saves,1,'save decision reached');assert.equal(receipt.outcome,'save-failed');
 }finally{f.clean();}
});
test('actual daily-only child reaches installed scheduler and emits a complete newline-delimited receipt',async()=>{
 const {spawnSync}=await import('node:child_process');const {mkdirSync}=await import('node:fs');
 const f=fixture();try{
 const module=join(f.manifest,'..','fake-repair-product.mjs'),operations=join(f.manifest,'..','operations'),marker=join(f.manifest,'..','repair-count');mkdirSync(operations);
 writeFileSync(module,"export async function buildConfiguredDailyPlan(){return {identity:{id:'fixture'},enabled:true,ready:true,sources:[]};} export async function cmdConnectBank(){throw Error('NO_BANK_CUSTODY');}");
 writeFileSync(join(operations,'brain-lifecycle-lock.mjs'),'export const withBrainLifecycleLock=async(o,task)=>task({assertOwned:()=>true});');
 writeFileSync(join(operations,'daily-refresh-scheduler.mjs'),`import {appendFileSync} from 'node:fs';
 export const createNativeDailyRefreshAdapter=()=>({read:()=>null});
 export const statusDailyRefreshSchedule=()=>({installed:false});
 export const reconcileDailyRefreshSchedule=()=>{appendFileSync(${JSON.stringify(marker)},'reached');};`);
 const child=spawnSync(process.execPath,[fileURLToPath(new URL('../source/setup-exe/bank-key-runner.mjs',import.meta.url)),module,f.manifest,'brain.example.invalid','--repair-daily'],{
  input:'',encoding:'utf8',timeout:10000,env:{PATH:process.env.PATH,HOME:process.env.HOME,USERPROFILE:process.env.HOME,BRAIN_NO_WRANGLER_LOGIN:'1'}});
 assert.equal(child.status,0);assert.equal(child.stderr,'');assert.equal(readFileSync(marker,'utf8'),'reached','actual installed scheduler decision reached without bank custody');
 assert.equal(child.stdout.endsWith('\n'),true,'native parser requires a complete final line');
 assert.deepEqual(JSON.parse(child.stdout),{outcome:'saved',daily:{state:'absent',nextRun:null}});
 }finally{f.clean();}
});
