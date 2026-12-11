/** Owner's single-tenant app. Bootstrap authorization is never a Brain credential. */
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const GRAPH='https://graph.microsoft.com/v1.0';
const GUID=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const KEYS=['MICROSOFT_CLIENT_ID','MICROSOFT_CLIENT_SECRET','MICROSOFT_TOKEN_SEAL_KEY'];
export const MICROSOFT_SCOPES=Object.freeze(['User.Read','offline_access','Mail.Read','Calendars.Read']);
// Delegated resource scope IDs, never application roles or write permissions.
const SCOPES={ 'Calendars.Read':'465a38f9-76ea-45b9-9f34-9e8b0d4b0b42', 'User.Read':'e1fe6dd8-ba31-4d61-89e7-88639da4683d', 'Mail.Read':'570282fd-fa5c-430d-a7fd-fc8dc98a9dca',
 'offline_access':'7427e0e9-2fba-42fe-b0c0-848c9e6a8182' };
const fail=message=>{throw new Error(message);};
/** Explicit setup approval replaces hand edits that invalidate a saved daily task. */
export function parseCloudMicrosoftArguments(args){
 const result={dryRun:false};const seen=new Set();
 for(let i=0;i<args.length;i++){
  const flag=args[i];
  if(!['--cloud','--dry-run','--tenant','--observability-reviewed'].includes(flag)||seen.has(flag))fail('Cloud Microsoft accepts --cloud <manifest>, --tenant <tenant GUID>, --observability-reviewed and --dry-run.');
  seen.add(flag);
  if(flag==='--dry-run')result.dryRun=true;
  else if(flag==='--observability-reviewed')result.observabilityReviewed=true;
  else{
   const value=args[++i];if(!value||value.startsWith('--'))fail('Cloud Microsoft requires an exact manifest path and tenant GUID.');
   result[flag==='--cloud'?'manifestPath':'tenant']=value;
  }
 }
 if(!result.manifestPath || (result.tenant!==undefined)!==(result.observabilityReviewed===true))fail('To save Microsoft configuration, supply both --tenant <tenant GUID> and --observability-reviewed.');
 if(result.tenant!==undefined&&(!GUID.test(result.tenant)||result.tenant.toLowerCase()==='9188040d-6c67-4c5b-b112-36a304b66dad'))fail('Set the exact owner Entra tenant GUID before authorizing cloud setup.');
 return result;
}
export function prepareCloudMicrosoftManifest(m,{tenant,observabilityReviewed}={}){
 if(tenant===undefined&&observabilityReviewed===undefined)return m;
 if(!GUID.test(tenant??'')||observabilityReviewed!==true)fail('An exact tenant GUID and explicit callback logging review are required.');
 const next=structuredClone(m);next.operations={...next.operations,cloud_microsoft_enabled:true,
  cloud_microsoft_observability_reviewed:true,cloud_microsoft_tenant_id:tenant};
 cloudMicrosoftConfiguration(next);return next;
}
export function cloudMicrosoftConfiguration(m){
 if(m.operations?.cloud_microsoft_enabled!==true || m.operations.cloud_microsoft_observability_reviewed!==true ||
  (m.infrastructure?.cloudflare?.storage??'d1')!=='d1')fail('Review Microsoft callback logging and enable the cloud Microsoft D1 configuration first.');
 const domain=m.brain?.domain;
 if(typeof domain!=='string'||domain!==domain.trim())fail('The deployed Brain HTTPS hostname is missing.');
 const url=new URL(domain.includes('://')?domain:'https://'+domain);
 if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash||!url.hostname.endsWith('.workers.dev'))fail('Microsoft cloud setup requires the exact deployed workers.dev HTTPS hostname.');
 const tenant=m.operations.cloud_microsoft_tenant_id,app=m.operations.cloud_microsoft_app_id??null;
 if(!GUID.test(tenant??'') || tenant.toLowerCase()==='9188040d-6c67-4c5b-b112-36a304b66dad' || app!==null&&!GUID.test(app))fail('Set the exact owner Entra tenant GUID and, when resuming, the saved application object GUID.');
 return {origin:url.origin,redirect:url.origin+'/api/oauth/microsoft/callback',tenant,app};
}
export function cloudMicrosoftBindings(m){
 const c=cloudMicrosoftConfiguration(m);
 return [{type:'plain_text',name:'CLOUD_MICROSOFT_ENABLED',text:'1'},
 {type:'plain_text',name:'MICROSOFT_OAUTH_OBSERVABILITY_REVIEWED',text:'1'},
 {type:'plain_text',name:'MICROSOFT_TENANT_ID',text:c.tenant},
 {type:'plain_text',name:'MICROSOFT_OAUTH_REDIRECT_URI',text:c.redirect}];
}
function quiet(settings){
 if(!Array.isArray(settings?.bindings)||settings.bindings.some(b=>typeof b?.name!=='string')||settings.observability?.enabled===true||
  settings.observability?.logs?.enabled===true||settings.observability?.traces?.enabled===true||settings.logpush===true||settings.tail_consumers?.length)fail('logging');
}
export async function configureCloudMicrosoft(m,{
 dryRun=false,now=Date.now,signIn=azureDeviceSignIn,transport=globalThis.fetch,listSecrets,readSettings,writeSettings,putSecret,
 saveRegistration,randomKey=()=>randomBytes(32).toString('base64'),write=console.log,
}={}){
 const config=cloudMicrosoftConfiguration(m);
 if(dryRun)return {dryRun:true,tenant:config.tenant,redirect:config.redirect,scopes:MICROSOFT_SCOPES,
  bootstrap:'Azure CLI browser sign-in on the same computer; Graph application ownership permission is required',secretMonths:24};
 let token;
 try{
  quiet(await readSettings());const inventory=await listSecrets();
  if(!Array.isArray(inventory)||inventory.some(n=>typeof n!=='string'))fail('inventory');
  const present=KEYS.filter(n=>inventory.includes(n));
  if(present.length && (present.length!==KEYS.length || !config.app))fail('partial');
  // All names + a saved exact object ID allow a read-only identity verification
  // on rerun. Unknown existing credentials must never be replaced or adopted.
  token=await signIn(config.tenant);
  const graph=async(path,body)=>{
   const response=await transport(GRAPH+path,{method:body?'POST':'GET',redirect:'error',signal:AbortSignal.timeout(30000),
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
   if(!response.ok){await response.body?.cancel();fail('graph');}
   const text=await response.text();if(text.length>262144)fail('graph');return JSON.parse(text);
  };
  let app=config.app?await graph('/applications/'+config.app):null;
  if(!app){
   app=await graph('/applications',{displayName:'Brain Outlook read-only',signInAudience:'AzureADMyOrg',
    web:{redirectUris:[config.redirect]},requiredResourceAccess:[{resourceAppId:'00000003-0000-0000-c000-000000000000',
    resourceAccess:MICROSOFT_SCOPES.map(s=>({id:SCOPES[s],type:'Scope'}))}]});
   if(!GUID.test(app?.id)||!GUID.test(app.appId))fail('registration');
   // Persist only the object identifier before any one-time secret is created.
   // Production supplies an atomic manifest save with exact readback.
   if(!saveRegistration)fail('registration custody');
   await saveRegistration(app.id);config.app=app.id;
  }
  const verified=await graph('/applications/'+config.app+'?$select=id,appId,signInAudience,web,requiredResourceAccess,passwordCredentials');
  if(verified.id!==config.app||verified.appId!==app.appId||verified.signInAudience!=='AzureADMyOrg'||
   verified.web?.redirectUris?.length!==1||verified.web.redirectUris[0]!==config.redirect||
   verified.requiredResourceAccess?.length!==1||verified.requiredResourceAccess[0].resourceAppId!=='00000003-0000-0000-c000-000000000000'||
   verified.requiredResourceAccess[0].resourceAccess?.length!==MICROSOFT_SCOPES.length||!MICROSOFT_SCOPES.every(s=>verified.requiredResourceAccess[0].resourceAccess.some(p=>p.id===SCOPES[s]&&p.type==='Scope')))fail('registration readback');
  if(!present.length){
   const expires=new Date(now());expires.setUTCMonth(expires.getUTCMonth()+24);
   const password=await graph('/applications/'+app.id+'/addPassword',{passwordCredential:{displayName:'Brain Worker',endDateTime:expires.toISOString()}});
   if(typeof password.secretText!=='string'||!password.secretText||password.secretText.length>8192||!password.keyId||Date.parse(password.endDateTime)!==expires.getTime())fail('credential');
   const after=await graph('/applications/'+app.id+'?$select=passwordCredentials');
   if(!after.passwordCredentials?.some(p=>p.keyId===password.keyId && Date.parse(p.endDateTime)===expires.getTime()))fail('credential readback');
   const seal=randomKey();if(Buffer.from(seal,'base64').length!==32||Buffer.from(seal,'base64').toString('base64')!==seal)fail('seal');
   await putSecret('MICROSOFT_CLIENT_ID',app.appId);
   await putSecret('MICROSOFT_CLIENT_SECRET',password.secretText);password.secretText='';
   await putSecret('MICROSOFT_TOKEN_SEAL_KEY',seal);
  }
  const names=await listSecrets();if(!KEYS.every(n=>names.includes(n)))fail('secret readback');
  const settings=await readSettings();quiet(settings);
  const wanted=cloudMicrosoftBindings(m),replaced=new Set(wanted.map(b=>b.name));
  const retained=new Set([...settings.bindings.filter(b=>!replaced.has(b.name)).map(b=>b.name),...names]);
  await writeSettings({bindings:[...Array.from(retained,name=>({name,type:'inherit'})),...wanted]});
  const saved=await readSettings();quiet(saved);const custody=await listSecrets();
  if(!names.every(n=>custody.includes(n))||!wanted.every(b=>saved.bindings.some(v=>v.name===b.name&&v.type===b.type&&v.text===b.text)))fail('settings readback');
  const admin=new URL(`https://login.microsoftonline.com/${config.tenant}/v2.0/adminconsent`);
  // No OAuth state is created by this operator link. Its callback cannot claim
  // an owner flow; the owner separately starts the session-bound PKCE ceremony.
  admin.search=new URLSearchParams({client_id:app.appId,scope:'https://graph.microsoft.com/.default',redirect_uri:config.redirect}).toString();
  write('Admin approval: '+admin.href);write('Next: open '+config.origin+'/app/connect/microsoft and choose Connect Microsoft.');
  return {configured:true,adminConsentUrl:admin.href};
 }catch{
  fail('Microsoft cloud setup is unverified. Complete Azure CLI browser sign-in on the same computer; check authorization, app registration policy, saved application identity, callback logging and Worker secret custody. Partial secret writes need explicit custody repair; no existing values were rotated.');
 }finally{token=undefined;}
}
/** Use a new owner-only Azure profile, never the workstation's cached sessions. */
export async function azureDeviceSignIn(tenant,{run=runAzure,env=process.env}={}){
 const directory=await mkdtemp(join(tmpdir(),'brain-microsoft-device-'));
 const childEnv=Object.fromEntries(['PATH','SystemRoot','WINDIR','TEMP','TMP','TMPDIR','LANG'].filter(k=>typeof env[k]==='string').map(k=>[k,env[k]]));
 Object.assign(childEnv,{HOME:directory,USERPROFILE:directory,AZURE_CONFIG_DIR:directory,AZURE_CORE_COLLECT_TELEMETRY:'no',AZURE_CORE_NO_COLOR:'true'});
 try{
  await run(['login','--tenant',tenant,'--allow-no-subscriptions','--output','none'],{env:childEnv,interactive:true});
  const token=await run(['account','get-access-token','--tenant',tenant,'--resource-type','ms-graph','--query','accessToken','--output','tsv','--only-show-errors'],{env:childEnv});
  const value=token.trim();if(!value||value.length>16384||/\s/.test(value))fail('sign-in');return value;
 }finally{await rm(directory,{recursive:true,force:true});}
}
function runAzure(args,{env,interactive=false}){
 return new Promise((resolve,reject)=>{
  const child=spawn('az',args,{env,shell:false,stdio:interactive?['inherit','inherit','inherit']:['ignore','pipe','pipe']});
  let output='',size=0;
  child.stdout?.on('data',data=>{size+=data.length;if(size>32768){child.kill();return;}output+=data.toString();});
  child.stderr?.on('data',()=>{});child.on('error',()=>reject(new Error('Microsoft browser sign-in failed.')));
  child.on('exit',code=>code===0&&size<=32768?resolve(output):reject(new Error('Microsoft browser sign-in failed.')));
 });
}
