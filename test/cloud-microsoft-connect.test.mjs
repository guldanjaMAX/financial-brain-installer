import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const load=()=>import('../operations/cloud-microsoft-connect.mjs');
const tenant='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222';
const manifest=()=>({brain:{domain:'fixture.workers.dev',worker_name:'fixture-brain'},client:{slug:'fixture'},
 infrastructure:{cloudflare:{account_id:'fixture-account',storage:'d1'}},
 operations:{cloud_microsoft_enabled:true,cloud_microsoft_observability_reviewed:true,cloud_microsoft_tenant_id:tenant}});
function fixture(){
 let settings={bindings:[]},logins=0;const secrets=new Map(),calls=[],lines=[];
 const app={id:'33333333-3333-4333-8333-333333333333',appId:client,signInAudience:'AzureADMyOrg',
 web:{redirectUris:['https://fixture.workers.dev/api/oauth/microsoft/callback']}};
 const deps={saveRegistration:async id=>assert.equal(id,app.id),now:()=>Date.parse('2026-12-04T12:00:00Z'),write:s=>lines.push(s),
 signIn:async t=>{assert.equal(t,tenant);logins++;return 'fixture-bootstrap';},
 listSecrets:async()=>[...secrets.keys()],readSettings:async()=>structuredClone(settings),
 writeSettings:async s=>{const old=new Map(settings.bindings.map(b=>[b.name,b]));settings={bindings:s.bindings.map(b=>b.type==='inherit'?old.get(b.name)??b:b)};},
 putSecret:async(name,value)=>secrets.set(name,value),
 transport:async(url,opts)=>{calls.push({url,opts});assert.equal(opts.headers.Authorization,'Bearer fixture-bootstrap');
 if(url.endsWith('/addPassword'))return Response.json({secretText:'fixture-client-secret',keyId:'fixture-key',endDateTime:'2028-12-04T12:00:00Z'});
 if(opts.method==='POST'){app.requiredResourceAccess=JSON.parse(opts.body).requiredResourceAccess;return Response.json(app,{status:201});}
 return Response.json({...app,passwordCredentials:[{keyId:'fixture-key',endDateTime:'2028-12-04T12:00:00Z'}]});}};
 return {deps,calls,secrets,lines,logins:()=>logins};
}
test('dry run plans exact tenant/redirect/delegated scopes without reaching credentials or network',async()=>{
 const {configureCloudMicrosoft}=await load();let effects=0;
 const result=await configureCloudMicrosoft(manifest(),{dryRun:true,signIn:()=>effects++,transport:()=>effects++,write:()=>{}});
 assert.equal(result.dryRun,true);assert.equal(result.redirect,'https://fixture.workers.dev/api/oauth/microsoft/callback');
 assert.deepEqual(result.scopes,['User.Read','offline_access','Mail.Read','Calendars.Read']);assert.equal(effects,0);
});
test('owner setup creates a single-tenant app, 24-month secret, verified secret custody and admin consent link',async()=>{
 const {configureCloudMicrosoft}=await load();const f=fixture();
 const result=await configureCloudMicrosoft(manifest(),f.deps);assert.equal(result.configured,true);assert.equal(f.logins(),1);
 assert.equal(f.secrets.get('MICROSOFT_CLIENT_SECRET'),'fixture-client-secret');
 const create=JSON.parse(f.calls.find(c=>c.url.endsWith('/applications')&&c.opts.method==='POST').opts.body);
 assert.equal(create.signInAudience,'AzureADMyOrg');assert.deepEqual(create.web.redirectUris,['https://fixture.workers.dev/api/oauth/microsoft/callback']);
 assert.ok(create.requiredResourceAccess[0].resourceAccess.every(x=>x.type==='Scope'));
 const password=JSON.parse(f.calls.find(c=>c.url.endsWith('/addPassword')).opts.body);
 assert.equal(password.passwordCredential.endDateTime,'2028-12-04T12:00:00.000Z');
 const consent=new URL(result.adminConsentUrl);assert.equal(consent.pathname,'/'+tenant+'/v2.0/adminconsent');
 assert.equal(consent.searchParams.get('client_id'),client);
 assert.equal(f.lines.at(-1),'Next: open https://fixture.workers.dev/app?view=access and choose Connect Microsoft.');assert.ok(f.lines.every(s=>!s.includes('fixture-client-secret')));
});
for(const variation of ['logging','partial','existing','domain','review'])test(`${variation} stops before owner sign-in or app creation`,async()=>{
 const {configureCloudMicrosoft}=await load();const f=fixture(),m=manifest();let reads=0;
 if(variation==='logging')f.deps.readSettings=async()=>{reads++;return {bindings:[],observability:{logs:{enabled:true}}};};
 if(variation==='partial')f.deps.listSecrets=async()=>{reads++;return ['MICROSOFT_CLIENT_ID'];};
 if(variation==='existing')f.deps.listSecrets=async()=>{reads++;return ['MICROSOFT_CLIENT_ID','MICROSOFT_CLIENT_SECRET','MICROSOFT_TOKEN_SEAL_KEY'];};
 if(variation==='domain')m.brain.domain='https://fixture.workers.dev/private';
 if(variation==='review')m.operations.cloud_microsoft_observability_reviewed=false;
 await assert.rejects(()=>configureCloudMicrosoft(m,f.deps));assert.equal(f.logins(),0);assert.equal(f.calls.length,0);
 if(['logging','partial','existing'].includes(variation))assert.ok(reads>0,'preflight decision reached');
});
test('real CLI dispatch keeps dry-run outside Cloudflare credential control',async()=>{
 const {cmdConnect}=await import('../brain.mjs');let reached=0;
 const result=await cmdConnect('microsoft',{argv:['node','brain.mjs','connect','microsoft','--cloud','/synthetic/manifest.json','--dry-run'],
 connectCloudMicrosoft:async(p,o)=>{reached++;assert.equal(p,'/synthetic/manifest.json');assert.equal(o.dryRun,true);return 'planned';},
 withManifestControl:()=>assert.fail('dry run must not enter credential control')});
 assert.equal(result,'planned');assert.equal(reached,1);
});
test('Azure browser profile is isolated and the Graph token stays out of stdout/argv',async()=>{
 const {azureDeviceSignIn}=await load();const seen=[];
 const token=await azureDeviceSignIn(tenant,{env:{PATH:'/synthetic/bin',HOME:'/private/forbidden',SECRET:'fixture-private',BROWSER:'fixture-browser'},run:async(args,opts)=>{
  seen.push({args,opts});assert.notEqual(opts.env.HOME,'/private/forbidden');assert.equal(opts.env.SECRET,undefined);assert.equal(opts.env.BROWSER,undefined);
  assert.equal(opts.env.AZURE_CONFIG_DIR,opts.env.HOME);assert.ok(!args.includes('fixture-bootstrap'));
  return args[0]==='account'?'fixture-bootstrap\n':'';
 }});assert.equal(token,'fixture-bootstrap');assert.equal(seen.length,2);assert.deepEqual(seen[0].args,['login','--tenant',tenant,'--allow-no-subscriptions','--output','none']);assert.equal(seen[0].opts.interactive,true);
});
test('cloud flags reject secret inputs, duplicate manifest and local options before any credential control',async()=>{
 const {cmdConnect}=await import('../brain.mjs');let effects=0;
 for(const args of [['--cloud','x','--client-secret','fixture-secret'],['--cloud','x','--cloud','y'],['--cloud','x','--stored-client'],['--cloud=x'],['--cloud','x','--tenant',tenant],['--cloud','x','--observability-reviewed'],['--cloud','x','--tenant','invalid-guid','--observability-reviewed'],['--cloud','x','--tenant',tenant,'--tenant',tenant,'--observability-reviewed']]){
  await assert.rejects(()=>cmdConnect('microsoft',{argv:['node','brain.mjs','connect','microsoft',...args],withManifestControl:()=>effects++,connectCloudMicrosoft:()=>effects++}));
 }
 assert.equal(effects,0);assert.equal((await load()).cloudMicrosoftConfiguration(manifest()).tenant,tenant,'valid configuration control');
});
test('actual setup writes all three secrets through the Cloudflare JSON API',async t=>{
 const {cmdConnectCloudMicrosoft}=await import('../brain.mjs');const f=fixture();const m=manifest();const puts=[];
 const token=process.env.CLOUDFLARE_API_TOKEN;process.env.CLOUDFLARE_API_TOKEN='fixture-control-token';
 t.after(()=>{if(token===undefined)delete process.env.CLOUDFLARE_API_TOKEN;else process.env.CLOUDFLARE_API_TOKEN=token;});
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  assert.equal(url,'https://api.cloudflare.com/client/v4/accounts/fixture-account/workers/scripts/fixture-brain/secrets');
  assert.equal(options.method,'PUT');assert.equal(options.headers.Authorization,'Bearer fixture-control-token');
  assert.equal(options.headers['Content-Type'],'application/json');
  const body=JSON.parse(options.body);puts.push(body);assert.deepEqual(Object.keys(body).sort(),['name','text','type']);
  assert.equal(body.type,'secret_text');f.secrets.set(body.name,body.text);
  return Response.json({success:true,result:{name:body.name,type:'secret_text'}});
 });
 const result=await cmdConnectCloudMicrosoft('/synthetic/manifest.json',{...f.deps,loadManifest:()=>({m}),
  resolveAccount:async()=>({id:'fixture-account'}),putSecret:undefined,
  wranglerCommand:()=>assert.fail('secret writes must use the Cloudflare API')});
 assert.equal(result.configured,true);assert.equal(puts.length,3,'real default secret transport reached');
 assert.deepEqual(puts.map(p=>p.name),['MICROSOFT_CLIENT_ID','MICROSOFT_CLIENT_SECRET','MICROSOFT_TOKEN_SEAL_KEY']);
 assert.equal(puts[0].text,client);assert.equal(puts[1].text,'fixture-client-secret');
 assert.equal(Buffer.from(puts[2].text,'base64').length,32);
});
test('ordinary Microsoft setup uses saved Cloudflare custody and preserves reviewed vars on later deploys',async()=>{
 const {cmdConnect,workerBindings}=await import('../brain.mjs');let controls=0,setup=0;
 await cmdConnect('microsoft',{argv:['node','brain.mjs','connect','microsoft','--cloud','/synthetic/manifest.json'],
 withManifestControl:async(path,action)=>{controls++;assert.equal(path,'/synthetic/manifest.json');return action();},
 connectCloudMicrosoft:async()=>{assert.equal(controls,1);setup++;}});
 assert.equal(setup,1);const bindings=workerBindings(manifest(),{storage:'d1',d1_database_id:'fixture-db'});
 assert.ok(bindings.some(b=>b.name==='CLOUD_MICROSOFT_ENABLED'&&b.text==='1'));
 assert.ok(bindings.some(b=>b.name==='MICROSOFT_TENANT_ID'&&b.text===tenant));
 const off=workerBindings({...manifest(),operations:{}},{storage:'d1',d1_database_id:'fixture-db'});
 assert.ok(!off.some(b=>b.name.startsWith('MICROSOFT_')||b.name==='CLOUD_MICROSOFT_ENABLED'));
});

test('bootstrap failure asks for browser sign-in at this computer, without device-code guidance',async()=>{
 const {configureCloudMicrosoft}=await load();const f=fixture();let signIns=0;
 f.deps.signIn=async()=>{signIns++;throw new Error('fixture-policy-block');};
 await assert.rejects(()=>configureCloudMicrosoft(manifest(),f.deps),error=>{
  assert.match(error.message,/browser sign-in/i);assert.match(error.message,/same computer/i);
  assert.doesNotMatch(error.message,/device.code|fixture-policy-block/i);return true;
 });
 assert.equal(signIns,1,'authorization decision reached');assert.equal(f.calls.length,0);
});

test('real default registration save persists the app object before issuing its password',async()=>{
 const {cmdConnectCloudMicrosoft}=await import('../brain.mjs');const f=fixture();
 const directory=await mkdtemp(join(tmpdir(),'microsoft-registration-'));const path=join(directory,'manifest.json');
 const original=manifest();await writeFile(path,JSON.stringify(original),{mode:0o600});
 const transport=f.deps.transport;let passwordCalls=0;
 try{
  const result=await cmdConnectCloudMicrosoft(path,{...f.deps,saveRegistration:undefined,
   dailyRefreshOptions:{platform:'linux',home:directory},
   transport:async(url,opts)=>{
    if(url.endsWith('/addPassword')){
     passwordCalls++;
     assert.equal(JSON.parse(await readFile(path,'utf8')).operations.cloud_microsoft_app_id,'33333333-3333-4333-8333-333333333333');
    }
    return transport(url,opts);
   }});
  assert.equal(result.configured,true);assert.equal(passwordCalls,1);
  const saved=JSON.parse(await readFile(path,'utf8'));const expected=structuredClone(original);
  expected.operations.cloud_microsoft_app_id='33333333-3333-4333-8333-333333333333';assert.deepEqual(saved,expected);
 }finally{await rm(directory,{recursive:true,force:true});}
});

test('configuration preview plans reviewed flags without changing a real manifest',async()=>{
 const {cmdConnectCloudMicrosoft}=await import('../brain.mjs');const directory=await mkdtemp(join(tmpdir(),'microsoft-preview-'));
 const path=join(directory,'manifest.json');const m=manifest();delete m.operations;const bytes=JSON.stringify(m);await writeFile(path,bytes,{mode:0o600});
 try{
  let effects=0;const result=await cmdConnectCloudMicrosoft(path,{tenant,observabilityReviewed:true,dryRun:true,write(){},signIn:()=>effects++});
  assert.equal(result.dryRun,true);assert.equal(result.tenant,tenant);assert.equal(await readFile(path,'utf8'),bytes);assert.equal(effects,0);
 }finally{await rm(directory,{recursive:true,force:true});}
});
