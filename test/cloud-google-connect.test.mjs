import test from 'node:test';
import assert from 'node:assert/strict';
import { cmdConnect, workerBindings } from '../brain.mjs';
const manifest = () => ({brain:{domain:'brain.invalid',worker_name:'fixture-brain'},client:{slug:'fixture'},
 infrastructure:{cloudflare:{account_id:'fixture-account',storage:'d1'}},
 operations:{cloud_google_enabled:true,cloud_google_observability_reviewed:true}});

test('real CLI routes cloud configuration under manifest control without local OAuth', async () => {
 let controls=0,configs=0;
 const result=await cmdConnect('google',{argv:['node','brain.mjs','connect','google','--cloud','/synthetic/manifest.json'],
 withManifestControl:async(p,fn)=>{assert.equal(p,'/synthetic/manifest.json');controls++;return fn();},
 connectCloudGoogle:async(p)=>{assert.equal(controls,1);assert.equal(p,'/synthetic/manifest.json');configs++;return 'configured';},
 withSourceIngestLock:()=>assert.fail('cloud configure must not enter local OAuth')});
 assert.equal(result,'configured');assert.equal(configs,1);
});

test('cloud configuration keeps secrets on stdin and preserves the existing seal key on rerun', async () => {
 const {configureCloudGoogle}=await import('../operations/cloud-google-connect.mjs');
 const names=new Set(),writes=[],lines=[];let settings={bindings:[{name:'KEEP',type:'plain_text',text:'retained'}]};
 const deps={env:{GOOGLE_CLIENT_ID:'fixture-web-client',GOOGLE_CLIENT_SECRET:'fixture-client-secret'},
 listSecrets:async()=>[...names],readSettings:async()=>structuredClone(settings),
 writeSettings:async next=>{const old=new Map(settings.bindings.map(b=>[b.name,b]));settings={...settings,bindings:next.bindings.map(b=>b.type==='inherit'?old.get(b.name)??b:b)};},writeSecrets:async values=>{writes.push(values);Object.keys(values).forEach(n=>names.add(n));},
 randomKey:()=>Buffer.alloc(32,7).toString('base64'),write:s=>lines.push(s)};
 await configureCloudGoogle(manifest(),deps);await configureCloudGoogle(manifest(),deps);
 assert.equal(writes.length,1);assert.equal(Object.keys(writes[0]).length,4);
 assert.equal(Buffer.from(writes[0].GOOGLE_TOKEN_SEAL_KEY,'base64').length,32);
 assert.ok(writes[0].GOOGLE_CLIENT_SECRET===deps.env.GOOGLE_CLIENT_SECRET);
 assert.equal(writes[0].GOOGLE_OAUTH_REDIRECT_URI,'https://brain.invalid/api/oauth/google/callback');
 assert.ok(settings.bindings.some(b=>b.name==='KEEP' && b.text==='retained'));
 assert.ok(settings.bindings.some(b=>b.name==='GOOGLE_OAUTH_OBSERVABILITY_REVIEWED' && b.text==='1'));
 assert.ok(lines.every(s=>!s.includes(deps.env.GOOGLE_CLIENT_SECRET)));
 assert.equal(lines.at(-1),'Next: open https://brain.invalid/app?view=access and choose Connect Google.');
});

test('invalid configuration reaches preflight and cannot write secrets or report success',async()=>{
 const {configureCloudGoogle}=await import('../operations/cloud-google-connect.mjs');
 for(const variation of ['logging','partial','missing','domain','review']){
  let reads=0,writes=0;const m=manifest();
  if(variation==='domain')m.brain.domain='https://other.invalid/path';
  if(variation==='review')delete m.operations.cloud_google_observability_reviewed;
  const deps={env:variation==='missing'?{}:{GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:'fixture-secret'},
   listSecrets:async()=>{reads++;return variation==='partial'?['GOOGLE_CLIENT_ID']:[];},
   readSettings:async()=>{reads++;return {bindings:[],observability:{enabled:variation==='logging'}};},
   writeSecrets:()=>{writes++;},writeSettings:()=>{writes++;},write:()=>assert.fail('no success')};
  await assert.rejects(()=>configureCloudGoogle(m,deps));assert.equal(writes,0);
  if(!['domain','review'].includes(variation))assert.ok(reads>0,'preflight decision reached');
 }
});

test('cloud flags reject local options and secret argv before credential control',async()=>{
 let controls=0;
 for(const args of [['--cloud','x','--client-secret','private-fixture'],['--cloud','x','--stored-client'],['--cloud','x','--cloud','y']]){
  await assert.rejects(()=>cmdConnect('google',{argv:['node','brain.mjs','connect','google',...args],
   withManifestControl:()=>{controls++;}}));
 }
 assert.equal(controls,0);
});

test('real configuration command passes only secret identifiers in Wrangler argv and secret JSON through stdin',async()=>{
 const {cmdConnectCloudGoogle,runCloudflareWranglerCommand}=await import('../brain.mjs');
 let settings={bindings:[]};const names=new Set();let calls=0;
 await cmdConnectCloudGoogle('/synthetic/manifest.json',{
  loadManifest:()=>({m:manifest()}),resolveAccount:async()=>({id:'fixture-account'}),
  env:{GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:'fixture-secret'},
  listSecrets:async()=>[...names],readSettings:async()=>structuredClone(settings),writeSettings:async s=>{settings=s;},write:()=>{},
  wranglerCommand:async(args,opts)=>{
   calls++;assert.deepEqual(args,['secret','bulk','--name','fixture-brain']);
   assert.ok(!args.some(a=>a.includes('fixture-secret')));
   const payload=JSON.parse(opts.input);Object.keys(payload).forEach(k=>names.add(k));
   const result=runCloudflareWranglerCommand(args,{...opts,runCommand:(cmd,argv,options)=>{
    assert.equal(cmd,'npx');assert.ok(options.input===opts.input);assert.equal(options.inheritEnv,false);
    assert.equal(options.env.GOOGLE_CLIENT_SECRET,undefined);return {ok:true};
   }});return result;
  },
 });assert.equal(calls,1,'real Wrangler transport boundary reached');
});

test('manifest-owned cloud bindings persist the reviewed state on subsequent deployment',()=>{
 const m=manifest();const cfg={storage:'d1',d1_database_id:'fixture-db'};
 const bindings=workerBindings(m,cfg);
 assert.ok(bindings.some(b=>b.name==='GOOGLE_OAUTH_OBSERVABILITY_REVIEWED' && b.text==='1'));
 const ordinary=workerBindings({...m,operations:{}},cfg);
 assert.ok(!ordinary.some(b=>b.name.startsWith('GOOGLE_') || b.name==='CLOUD_GOOGLE_ENABLED'));
});

test('the real npm dispatcher executes every cloud Google regression exactly once',async()=>{
 const {runTestCommands}=await import('../scripts/run-test-chain.mjs');const calls=[];
 const result=runTestCommands({nodeExecutable:'/synthetic/node',npmExecPath:'/synthetic/npm-cli.js',env:{},
  spawnSyncImpl:(command,args)=>{calls.push(args);return {status:0};},logger:{error(){}}});
 assert.ok(calls.length>0,'actual dispatcher reached its spawn decision');assert.equal(result.ok,true);
 for(const path of ['test/cloud-google-connect.test.mjs','worker/test/google-cloud-enroll.test.mjs','worker/test/google-cloud-page.test.mjs'])
  assert.equal(calls.filter(args=>args.includes(path)).length,1);
});

test('settings writes inherit opaque bindings and verify secret custody after the vars patch',async()=>{
 const {configureCloudGoogle}=await import('../operations/cloud-google-connect.mjs');
 const names=['GOOGLE_CLIENT_ID','GOOGLE_CLIENT_SECRET','GOOGLE_OAUTH_REDIRECT_URI','GOOGLE_TOKEN_SEAL_KEY','OTHER_KEY'];
 for(const lose of [false,true]){
  let writes=0,after=false;let settings={bindings:names.map(name=>({name,type:'secret_text'})).concat([{name:'DB',type:'d1',id:'fixture-db'}])};
  const run=()=>configureCloudGoogle(manifest(),{env:{},listSecrets:async()=>after&&lose?names.slice(1):names,
   readSettings:async()=>structuredClone(settings),writeSecrets:()=>assert.fail('existing values must not be rewritten'),write:()=>{},
   writeSettings:async patch=>{writes++;assert.deepEqual(Object.keys(patch),['bindings']);
    for(const name of [...names,'DB'])assert.deepEqual(patch.bindings.find(b=>b.name===name),{name,type:'inherit'});
    const old=new Map(settings.bindings.map(b=>[b.name,b]));settings={bindings:patch.bindings.map(b=>b.type==='inherit'?old.get(b.name):b)};after=true;},
  });
  if(lose)await assert.rejects(run);else await run();assert.equal(writes,1,'settings mutation decision reached');
 }
});
