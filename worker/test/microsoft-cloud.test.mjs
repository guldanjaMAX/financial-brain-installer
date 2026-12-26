import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
const BASE='https://fixture.workers.dev',PREFIX='/api/oauth/microsoft',epoch=Date.parse('2026-12-04T12:00:00Z');
const tenant='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222';
const scopes='User.Read Mail.Read';
async function fixture(t,{replyScopes=scopes}={}){
 t.mock.method(Date,'now',()=>epoch);
 const f=await createProductFixture({env:{CLOUD_MICROSOFT_ENABLED:'1',MICROSOFT_OAUTH_OBSERVABILITY_REVIEWED:'1',
 MICROSOFT_TENANT_ID:tenant,MICROSOFT_CLIENT_ID:client,MICROSOFT_CLIENT_SECRET:'fixture-secret',
 MICROSOFT_TOKEN_SEAL_KEY:Buffer.alloc(32,7).toString('base64'),MICROSOFT_OAUTH_REDIRECT_URI:BASE+PREFIX+'/callback'}});
 t.after(()=>f.close());f.sqlite.function('unixepoch',{varargs:true},()=>epoch/1000);
 const owner={...await f.ownerHeaders(),Origin:BASE};let calls=[];
 const transport=async(url,opts)=>{calls.push({url,opts});assert.equal(opts.redirect,'manual');
 if(url.includes('/token'))return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',scope:replyScopes,expires_in:3600});
 if(url.includes('/me?'))return Response.json({id:'fixture-account'});
 throw Error('unexpected provider call');};
 t.mock.method(globalThis,'fetch',transport);
 const call=(path,{method='GET',headers=owner}={})=>f.worker.fetch(new Request(BASE+PREFIX+path,{method,headers}),f.env,{});
 const connect=async()=>{
 const started=await call('/start',{method:'POST'});assert.equal(started.status,200,'real start reached');
 const auth=new URL((await started.json()).authorization_url);assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
 assert.equal(auth.hostname,'login.microsoftonline.com');assert.equal(auth.pathname,'/'+tenant+'/oauth2/v2.0/authorize');
 const callback='/callback?state='+auth.searchParams.get('state')+'&code=fixture-code';
 const headers={Cookie:started.headers.get('Set-Cookie').split(';')[0]};
 const response=await call(callback,{headers});assert.equal(response.status,303);
 assert.equal(response.headers.get('Location'),PREFIX+'/result');
 return {callback,headers};};
 return {...f,owner,call,connect,calls};
}
test('real router seals consent, enables Outlook, keeps tokens private and consumes the callback once',async t=>{
 const f=await fixture(t),cb=await f.connect();assert.equal(f.calls.length,2);
 const status=await (await f.call('/status')).json();assert.equal(status.connected,true);assert.equal(status.enrollment.enrolled,false);
 assert.ok(!JSON.stringify(status).includes('fixture-access'));
 const row=f.first('SELECT * FROM microsoft_cloud_connections');assert.ok(row.token_sealed);assert.ok(!row.token_sealed.includes('fixture-refresh'));
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 assert.equal(f.first("SELECT kind FROM sources WHERE name='outlook'").kind,'microsoft');
 await f.call(cb.callback,{headers:cb.headers});assert.equal(f.calls.length,2,'duplicate code never exchanged');
 const cursor=f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor;
 await f.call('/enroll',{method:'POST'});assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor,cursor);
});
for(const variant of ['anonymous','admin','origin','cookie','pause'])test(`${variant} cannot cross the consent write boundary`,async t=>{
 const f=await fixture(t);const cb=await f.connect();assert.equal(f.calls.length,2,'positive callback control');
 if(variant==='cookie'){await f.call(cb.callback,{headers:{Cookie:'__Host-brain-microsoft-consent=wrong'}});assert.equal(f.calls.length,2);return;}
 if(variant==='pause')f.env.VECTOR_DRAIN_MODE='paused-for-upgrade';
 const headers=variant==='anonymous'?{}:variant==='admin'?{'X-Admin-Key':f.env.ADMIN_KEY}:variant==='origin'?{...f.owner,Origin:'https://other.invalid'}:f.owner;
 assert.ok((await f.call('/start',{method:'POST',headers})).status>=400);
 assert.equal(f.calls.length,2);
});
test('native task page requires owner navigation and states mail/attachment coverage limits',async t=>{
 const f=await fixture(t);
 const r=await f.worker.fetch(new Request(BASE+'/app/connect/microsoft',{headers:f.owner}),f.env,{});
 assert.equal(r.status,200);const body=await r.text();assert.match(body,/Inbox/);assert.match(body,/attachments/i);
 assert.equal((await f.worker.fetch(new Request(BASE+'/app/connect/microsoft'),f.env,{})).status,303);
});
for(const code of ['invalid_grant','interaction_required','insufficient_claims','invalid_client'])test(`${code} refresh persists a visible repair state`,async t=>{
 const f=await fixture(t);await f.connect();f.raw('UPDATE microsoft_cloud_connections SET token_sealed=token_sealed');
 const {microsoftCloudAccessToken}=await import('../src/lib/microsoft-consent.js');let requests=0;
 const result=await microsoftCloudAccessToken(f.env,{rejectedToken:'fixture-access',transport:async()=>{requests++;return Response.json({error:code},{status:400});}});
 assert.equal(requests,1,'refresh decision reached');assert.ok(result.code);
 const status=await (await f.call('/status')).json();assert.equal(status.connected,false);
 assert.equal(status.state,code==='invalid_client'?'renew_credential':'needs_reconnect');
 assert.match(status.message,code==='invalid_client'?/secret|credential/i:/Reconnect Microsoft/);
});
test('refresh rotation persists the replacement token, and reconnect revokes the prior grant generation',async t=>{
 const f=await fixture(t);await f.connect();
 const {microsoftCloudAccessToken,readMicrosoftCloudToken}=await import('../src/lib/microsoft-consent.js');
 let requests=0;
 const result=await microsoftCloudAccessToken(f.env,{rejectedToken:'fixture-access',transport:async()=>{requests++;return Response.json({access_token:'fixture-next-access',refresh_token:'fixture-next-refresh',token_type:'Bearer',scope:scopes,expires_in:3600});}});
 assert.equal(requests,1);assert.equal(result.accessToken,'fixture-next-access');
 assert.equal((await readMicrosoftCloudToken(f.env)).refresh_token,'fixture-next-refresh');
 const before=f.first('SELECT state_hash FROM microsoft_cloud_connections').state_hash;
 await f.call('/start',{method:'POST'});
 const changed=await microsoftCloudAccessToken(f.env,{expectedStateHash:before,transport:()=>assert.fail('old grant cannot refresh')});
 assert.equal(changed.reason,'needs_reconnect');assert.equal((await (await f.call('/status')).json()).connected,false);
});
test('state and browser must both match before the one-time callback claim',async t=>{
 const f=await fixture(t);const started=await f.call('/start',{method:'POST'}),u=new URL((await started.json()).authorization_url);
 const state=u.searchParams.get('state'),cookie=started.headers.get('Set-Cookie').split(';')[0];
 for(const path of ['/callback?state='+state+'&state='+state+'&code=fixture-code','/callback?state='+state+'&code=fixture-code']){
  await f.call(path,{headers:{Cookie:path.includes('&state=')?cookie:'__Host-brain-microsoft-consent='+'A'.repeat(43)}});
 }
 assert.equal(f.first('SELECT claimed FROM microsoft_cloud_connections').claimed,0,'unclaimed row inspected after actual callbacks');assert.equal(f.calls.length,0);
 await f.call('/callback?state='+state+'&code=fixture-code',{headers:{Cookie:cookie}});assert.equal(f.calls.length,2);
});
test('a different mailbox cannot inherit the existing Outlook cursor',async t=>{
 const f=await fixture(t);await f.connect();await f.call('/enroll',{method:'POST'});
 const before=f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor;
 f.raw("UPDATE microsoft_cloud_connections SET account_id='other-account'");
 const response=await f.call('/enroll',{method:'POST'});assert.equal(response.status,503);
 assert.equal(f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor,before);
 assert.equal((await (await f.call('/status')).json()).enrollment.state,'needs_preparation');
});
test('Graph claims challenge clears the sealed grant through the real bounded cloud runner',async t=>{
 const f=await fixture(t);await f.connect();await f.call('/enroll',{method:'POST'});
 const {runCloudRefresh}=await import('../src/lib/refresh-runner.js');const {createOutlookRefreshAdapter}=await import('../src/lib/outlook-refresh.js');let graph=0;
 for(const name of ['disabled-google-a','disabled-google-b'])f.raw("INSERT INTO refresh_sources(source,kind,binding,cursor_format,bridge_version,cursor,mode) VALUES(?,'gmail','fixture','fixture','fixture','0','cloud')",name);
 const result=await runCloudRefresh(f.env,{adapters:{microsoft:createOutlookRefreshAdapter},now:()=>0,transport:async(url,opts)=>{
  graph++;assert.equal(new URL(url).origin,'https://graph.microsoft.com');assert.match(opts.headers.Authorization,/^Bearer /);
  return new Response('{}',{status:401,headers:{'WWW-Authenticate':'Bearer error="insufficient_claims", claims="fixture"'}});
 }});
 assert.equal(graph,1);assert.equal(result.failed,1);const status=await (await f.call('/status')).json();
 assert.equal(status.connected,false);assert.match(status.message,/Reconnect Microsoft/);
 assert.equal(f.first("SELECT status FROM sources WHERE name='outlook'").status,'error');
});
test('token exchange cannot commit after the update epoch closes',async t=>{
 const f=await fixture(t);let tokenCalls=0;
 t.mock.method(globalThis,'fetch',async(url)=>{tokenCalls++;if(url.includes('/token')){
  f.raw("UPDATE write_barrier SET state='paused',epoch=epoch+1 WHERE id=1");
  return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',scope:scopes,expires_in:3600});}
  return Response.json({id:'fixture-account'});});
 await f.connect();assert.equal(tokenCalls,2,'provider exchange and account lookup were reached');
 assert.equal(f.first('SELECT token_sealed FROM microsoft_cloud_connections').token_sealed,null);
});
test('owner resume clears a held attempt budget while preserving its exact cursor',async t=>{
 const f=await fixture(t);await f.connect();await f.call('/enroll',{method:'POST'});
 f.raw("UPDATE refresh_sources SET attempts=3,outcome='held',cursor=cursor WHERE source='outlook'");
 const before=f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor;
 assert.equal((await f.call('/enroll',{method:'POST'})).status,200);
 const row=f.first("SELECT * FROM refresh_sources WHERE source='outlook'");assert.equal(row.attempts,0);assert.equal(row.cursor,before);
});

test('the deployed scheduled entry refreshes an enrolled Microsoft-only Brain',async t=>{
 const f=await fixture(t);await f.connect();await f.call('/enroll',{method:'POST'});let graph=0;
 t.mock.method(globalThis,'fetch',async(url)=>{const u=new URL(url),folder=u.pathname.split('/')[4];if(!u.pathname.includes('/messages/'))return Response.json({id:folder});graph++;
  assert.ok(['inbox','sentitems','archive'].includes(folder));
  return Response.json({value:[],'@odata.deltaLink':`https://graph.microsoft.com/v1.0/me/mailFolders/${folder}/messages/delta?$deltatoken=fixture`});
 });
 const pending=[];await f.worker.scheduled({cron:'* * * * *'},f.env,{waitUntil:p=>pending.push(p)});
 assert.equal(pending.length,1,'the real cron path scheduled its work');await Promise.all(pending);
 assert.equal(graph,2,'shared page budget bound the real Microsoft-only cron');
 const cursor=JSON.parse(f.first("SELECT cursor FROM refresh_sources WHERE source='outlook'").cursor);
 assert.equal(cursor.folder,2);assert.ok(cursor.links[0]&&cursor.links[1]);assert.equal(cursor.links[2],null);
});

for(const extra of ['openid profile email','openid profile email Mail.Send','openid profile email Mail.ReadWrite','openid profile email Files.Read','openid profile email openid.extra'])test(`token reply identity-scope boundary: ${extra}`,async t=>{
 const f=await fixture(t,{replyScopes:'User.Read Mail.Read Calendars.Read '+extra});await f.connect();
 const exchanges=f.calls.filter(c=>c.url.includes('/token'));assert.equal(exchanges.length,1,'real callback token exchange reached');
 const status=await (await f.call('/status')).json();const row=f.first('SELECT * FROM microsoft_cloud_connections');
 if(extra==='openid profile email'){
  assert.equal(status.connected,true);assert.ok(row.token_sealed);
  assert.equal(row.scopes,'Calendars.Read Mail.Read User.Read');
  const {microsoftCloudAccessToken,readMicrosoftCloudToken}=await import('../src/lib/microsoft-consent.js');let refreshed=0;
  const result=await microsoftCloudAccessToken(f.env,{rejectedToken:'fixture-access',transport:async()=>{
   refreshed++;return Response.json({access_token:'fixture-refreshed',refresh_token:'fixture-refreshed-token',token_type:'Bearer',scope:'User.Read Mail.Read Calendars.Read openid profile email',expires_in:3600});
  }});
  assert.equal(refreshed,1);assert.equal(result.accessToken,'fixture-refreshed');
  assert.equal((await readMicrosoftCloudToken(f.env)).scope,'Calendars.Read Mail.Read User.Read');
 }else{
  assert.equal(status.connected,false);assert.equal(row.token_sealed,null,'unexpected resource scope never saved');
  assert.equal(f.calls.length,1,'rejected scope is checked before profile or enrollment');
 }
});

test('the real app shell carries the Microsoft feature flag for the in-app Access button',async t=>{
 const f=await fixture(t);const response=await f.worker.fetch(new Request(BASE+'/app?view=access'),f.env,{});
 assert.equal(response.status,200);assert.match(await response.text(),/id="root"[^>]*data-microsoft-cloud="1"/);
 delete f.env.CLOUD_MICROSOFT_ENABLED;
 const disabled=await f.worker.fetch(new Request(BASE+'/app?view=access'),f.env,{});
 assert.match(await disabled.text(),/id="root"[^>]*data-microsoft-cloud="0"/);
});

test('enrollment distinguishes a first import from actual held provider failure',async t=>{
 const f=await fixture(t);await f.connect();await f.call('/enroll',{method:'POST'});
 const initial=(await (await f.call('/status')).json()).enrollment.sources.find(s=>s.kind==='outlook');
 assert.equal(initial.status,'pending');assert.equal(initial.error_code,null);assert.equal(initial.paused,false);
 f.raw("UPDATE refresh_sources SET attempts=2 WHERE source='outlook'");
 const {runRefreshSource}=await import('../src/lib/refresh-runner.js');
 const {createOutlookRefreshAdapter}=await import('../src/lib/outlook-refresh.js');let graphReads=0;
 const run=await runRefreshSource(f.env,'outlook','cloud',options=>createOutlookRefreshAdapter({...options,
  accessToken:async()=>({accessToken:'fixture-access'}),transport:async()=>{graphReads++;return new Response('{}',{status:429});}}),{now:()=>0});
 assert.equal(run.failed,1);assert.equal(graphReads,1,'real failed refresh reached the lease-protected source receipt');
 const failed=(await (await f.call('/status')).json()).enrollment.sources.find(s=>s.kind==='outlook');
 assert.equal(failed.error_code,'throttled');assert.equal(failed.paused,true);assert.equal(failed.status,'error');
 assert.equal(f.calls.length,2,'real status reads use the saved consent and source rows');
});

test('browser return distinguishes a stale Microsoft tab without clearing the pending sign-in', async t => {
 const f=await fixture(t);
 const start=await f.call('/start',{method:'POST'});
 const state=new URL((await start.json()).authorization_url).searchParams.get('state');
 const headers={Cookie:start.headers.get('Set-Cookie').split(';')[0],Accept:'text/html'};
 const path='/callback?state='+state+'&code=unit';
 const stale=await f.call(path+'&state=duplicate',{headers});
 assert.equal(stale.status,303);
 assert.equal(f.first('SELECT claimed FROM microsoft_cloud_connections').claimed,0);
 assert.equal(stale.headers.get('Location'),PREFIX+'/result?retry=1');
 assert.equal(stale.headers.get('Set-Cookie'),null);
 const page=await f.call('/result?retry=1');
 assert.match(await page.text(),/Sign-in could not be confirmed/);
 assert.equal(f.calls.length,0);
 const accepted=await f.call(path,{headers});
 assert.equal(accepted.headers.get('Location'),PREFIX+'/result');
 assert.match(accepted.headers.get('Set-Cookie'),/Max-Age=0/);
 assert.equal(f.calls.length,2);
});
