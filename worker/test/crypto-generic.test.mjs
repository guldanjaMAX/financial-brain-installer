import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import worker from '../src/index.js';
import {zoomHmacHex} from '../src/lib/zoom.js';
import {capture,same,now,origin} from './crypto-fixtures.mjs';
const post=(path,body,headers={})=>new Request(origin+path,{method:'POST',body,headers:{'Content-Type':'application/json',...headers}});
const fixed=(status,data)=>({status,body:JSON.stringify(data)});
test('Zoom webhook: valid control then bad signature, expired signature and absent key give identical 401',async t=>{
  const {marker,markers,read}=capture(t);
  const value=marker(),body=JSON.stringify({event:'synthetic'}),path='/api/webhooks/zoom';
  let lookups=0;
  const run=async (age,missing=false,wrong=false)=>{
    const ts=String(now/1000-age);
    const sig='v0='+await zoomHmacHex(wrong?marker():value,'v0:'+ts+':'+body);
    markers.push(sig);
    return read(await worker.fetch(post(path,body,{'x-zm-signature':sig,'x-zm-request-timestamp':ts}),
      {get ZOOM_WEBHOOK_SECRET_TOKEN(){lookups++;return missing?undefined:value}},{}));
  };
  assert.equal((await run(0)).status,200);
  const failures=[await run(0,false,true),await run(601),await run(0,true)];
  assert.ok(lookups>=4);
  for(const r of failures)same(r,fixed(401,{error:'unauthorized'}));
});
for(const challenge of [false,true])test('Zoom '+(challenge?'challenge':'event')+': HMAC import and signing exceptions give identical 401',async t=>{
  const {marker,fault,read}=capture(t);
  for(const method of ['importKey','sign']){
    const mock=t.mock.method(crypto.subtle,method,fault);
    const body=JSON.stringify({event:challenge?'endpoint.url_validation':'synthetic',payload:{plainToken:marker()}});
    const r=await read(await worker.fetch(post('/api/webhooks/zoom',body),{ZOOM_WEBHOOK_SECRET_TOKEN:marker()},{}));
    assert.equal(mock.mock.callCount(),1);
    mock.mock.restore();
    same(r,fixed(401,{error:'unauthorized'}));
  }
});

test('scheduled Zoom: a failed random lease id leaves only a fixed warning and no raw waitUntil rejection',async t=>{
  const {marker,fault,lines}=capture(t);
  const rng=t.mock.method(crypto,'randomUUID',fault);
  const jobs=[];
  await worker.scheduled({}, {STORAGE:'d1',DB:{prepare:fault},ZOOM_CLIENT_SECRET:marker()}, {waitUntil:p=>jobs.push(p)});
  assert.equal(jobs.length,1);
  const settled=await Promise.allSettled(jobs);
  assert.ok(rng.mock.callCount()>0);
  assert.equal(settled[0].status,'fulfilled');
  assert.ok(lines.includes('zoom delivery maintenance: unavailable'));
});

import {registerHooks} from 'node:module';
// Leave the scheduler unmodified. Fail only the imported jobs at their promise
// boundary, including jobs that normally swallow their own provider errors.
test('all eight scheduled branches handle rejected tasks without exposing their errors',async t=>{
  const {marker,lines,fault}=capture(t);
  const entry=new URL('../src/index.js?schedule-probe',import.meta.url).href;
  const jobs=new Map(Object.entries({
    'refresh-runner':'runCloudRefresh','store-d1':'drainOutbox','public-request-guard':'cleanupPublicAuthState',
    'quickbooks-oauth-callback':'cleanupQuickBooksOAuthIntents','source-family-index':'backfillSourceFamilyIndex',
    'zoom':'runZoomDeliveryMaintenance','simplefin-bank-feed':'runSimpleFinMaintenance','custom-api':'runCustomApiWorker'
  }).map(([file,method])=>[new URL('./lib/'+file+'.js',entry).href,method]));
  const seam=registerHooks({resolve(specifier,ctx,next){
    const result=next(specifier,ctx);
    if(ctx.parentURL!==entry||!jobs.has(result.url))return result;
    const method=jobs.get(result.url);
    const source='export * from '+JSON.stringify(result.url)+'; export async function '+method+'(env){return env.fixtureFail('+JSON.stringify(method)+')}';
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)};
  }});
  let subject;
  try{subject=(await import(entry)).default}finally{seam.deregister()}
  const tasks=[],seen=[];
  const env={STORAGE:'d1',DB:{prepare:fault},CLOUD_GOOGLE_ENABLED:'1',BANK_FEED_PROVIDER:'simplefin',
    BANK_FEED_WRAPPING_KEY_V2:'v2.'+marker(),CUSTOM_API_CONFIG:'{}',fixtureFail(method){seen.push(method);fault()}};
  await subject.scheduled({},env,{waitUntil:job=>tasks.push(job)});
  assert.equal(tasks.length,1);
  const [result]=await Promise.allSettled(tasks);
  assert.deepEqual(seen.sort(),[...jobs.values()].sort());
  assert.equal(result.status,'fulfilled');
  assert.equal(lines.filter(l=>!l.startsWith('worker_secret_access ')).length,8);
});
import {handleBankFeed,encryptAccessReference} from '../src/lib/bank-feed.js';
const stamp=new Date(now).toISOString();
const b64=data=>Buffer.from(JSON.stringify(data)).toString('base64url');
const sha=value=>createHash('sha256').update(value).digest();
function probeDB(first){
  return {prepare(sql){return {bind(...args){this.args=args;return this},first(){return first(sql,this.args)},run(){return {meta:{changes:1}}}}}};
}
function watch(t,object,method){
  const stub=t.mock.method(object,method);
  return ()=>stub.mock.callCount();
}
test('bank recovery proof: bad tag, wrong key, truncated ciphertext and missing key give identical 502',async t=>{
  const {marker,markers,read}=capture(t);
  const key='v2.'+marker(),admin=marker(),other='v2.'+marker();
  const sealed=await encryptAccessReference({BANK_FEED_WRAPPING_KEY_V2:key},marker());
  const tag=Buffer.from(sealed.ciphertext,'base64');
  tag[tag.length-1]^=1;
  const url=new URL('/api/bank-feed/recovery-key-proof',origin);
  const calls=watch(t,crypto.subtle,'decrypt');
  let rows=0,reads=0;
  async function check(material,ciphertext){
    markers.push(ciphertext);
    const env={ADMIN_KEY:admin,get BANK_FEED_WRAPPING_KEY_V2(){reads++;return material},
      DB:{prepare(sql){assert.match(sql,/FROM bank_feed_items/);return {bind(){return this},all(){rows++;
        return {results:[{id:1,removed_at:null,access_ciphertext:ciphertext,access_iv:sealed.iv,key_version:2}]}}}}}};
    const request=post(url.pathname,JSON.stringify({protocol:'bank-security-v1',offset:0,reconciliation_at:stamp}),{'X-Admin-Key':admin});
    return read(await handleBankFeed(env,request,url,url.pathname,{}));
  }
  assert.equal((await check(key,sealed.ciphertext)).status,200);
  let expected;
  for(const [k,ct] of [[key,tag.toString('base64')],[other,sealed.ciphertext],[key,tag.subarray(0,9).toString('base64')],[undefined,sealed.ciphertext]]){
    const before=reads;
    const response=await check(k,ct);
    assert.ok(reads>before);
    assert.equal(response.status,502);
    assert.equal(JSON.parse(response.body).code,'BANK_RECOVERY_PROOF_INVALID');
    same(response,expected??=response);
  }
  assert.equal(calls(),4);
  assert.equal(rows,5);
});

import {custodyDigest} from '../src/lib/bank-custody.js';

test('bank recovery: a digest fault gives the same 502 as a rejected reference, including the key-only operation',async t=>{
  const {marker,read,fault}=capture(t);
  const admin=marker(),key='v2.'+marker(),url=new URL('/api/bank-feed/recovery-key-proof',origin);
  const sealed=await encryptAccessReference({BANK_FEED_WRAPPING_KEY_V2:key},marker());
  let rows=0;
  async function run(material,body){
    const env={ADMIN_KEY:admin,BANK_FEED_WRAPPING_KEY_V2:material,DB:{prepare(sql){
      assert.match(sql,/FROM bank_feed_items/);
      return {bind(){return this},all(){
        rows++;
        return {results:[{id:1,removed_at:null,access_ciphertext:sealed.ciphertext,access_iv:sealed.iv,key_version:2}]};
      }};
    }}};
    return read(await handleBankFeed(env,post(url.pathname,body,{'X-Admin-Key':admin}),url,url.pathname,{}));
  }
  const payload=JSON.stringify({protocol:'bank-security-v1',offset:0,reconciliation_at:stamp});
  const denied=await run('v2.'+marker(),payload);
  assert.equal(denied.status,502);
  const digest=t.mock.method(crypto.subtle,'digest',fault);
  for(const body of [payload,undefined])same(await run(key,body),denied);
  assert.equal(rows,2);
  assert.equal(digest.mock.callCount(),2);
});

test('bank custody: failed fingerprinting returns a fixed local error',async t=>{
  const {marker,safe,fault}=capture(t);
  const digest=t.mock.method(crypto.subtle,'digest',fault);
  await assert.rejects(custodyDigest(marker()),error=>{
    safe(error.message);
    return error.message==='Bank custody proof unavailable';
  });
  assert.equal(digest.mock.callCount(),1);
});

test('bank sealing: import, derivation, IV and encryption faults give a fixed error before a reference is returned',async t=>{
  const {marker,safe}=capture(t);
  const env={BANK_FEED_WRAPPING_KEY_V2:'v2.'+marker()},value=marker();
  for(const [target,method] of [[crypto.subtle,'importKey'],[crypto.subtle,'deriveKey'],[crypto,'getRandomValues'],[crypto.subtle,'encrypt']]){
    const failure=new Error(marker());failure.stack=marker();
    const broken=t.mock.method(target,method,()=>{throw failure});
    await assert.rejects(encryptAccessReference(env,value),error=>{
      safe(error.message);
      return error.code==='BANK_ACCESS_CRYPTO_UNAVAILABLE'&&error.message==='Bank access protection unavailable';
    });
    assert.equal(broken.mock.callCount(),1);
    broken.mock.restore();
  }
});

test('a later digest failure while constructing the recovery proof also stays fixed', async t => {
  const { marker, read, fault } = capture(t);
  const admin = marker(), key = 'v2.' + marker();
  const url = new URL('/api/bank-feed/recovery-key-proof', origin);
  const sealed = await encryptAccessReference({ BANK_FEED_WRAPPING_KEY_V2: key }, marker());
  const env = { ADMIN_KEY: admin, BANK_FEED_WRAPPING_KEY_V2: key, DB: {
    prepare(sql) {
      assert.match(sql, /FROM bank_feed_items/);
      return { bind() { return this; }, all() { return { results: [
        { id: 1, removed_at: null, access_ciphertext: sealed.ciphertext, access_iv: sealed.iv, key_version: 2 },
      ] }; } };
    },
  } };
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  let calls = 0;
  t.mock.method(crypto.subtle, 'digest', async (...args) => ++calls === 2 ? fault() : digest(...args));
  const req = post(url.pathname, JSON.stringify({ protocol: 'bank-security-v1', offset: 0, reconciliation_at: stamp }),
    { 'X-Admin-Key': admin });
  const result = await read(await handleBankFeed(env, req, url, url.pathname, {}));
  assert.equal(calls, 2);
  assert.equal(result.status, 502);
  assert.equal(JSON.parse(result.body).code, 'BANK_RECOVERY_PROOF_INVALID');
});
import {handleOwnerAuth} from '../src/lib/owner-auth.js';
import {handleSupportAccess} from '../src/lib/support-access.js';
const ecdsa={name:'ECDSA',namedCurve:'P-256',hash:'SHA-256'};
for(const technician of [false,true])test((technician?'technician':'owner')+' login: invalid signature, wrong origin, unknown key and expired challenge give identical 403',async t=>{
  const {marker,read,lines}=capture(t);
  const path=technician?'/api/support/auth/login/verify':'/auth/login/verify';
  const url=new URL(path,origin);
  const key=await crypto.subtle.generateKey(ecdsa,true,['sign','verify']);
  const cred={credential_id:marker(),public_key_jwk:JSON.stringify(await crypto.subtle.exportKey('jwk',key.publicKey)),alg:-7,sign_count:0,support_session_id:'ss_probe'};
  const auth=Buffer.concat([sha(url.hostname),Buffer.from([5,0,0,0,1])]);
  const verify=watch(t,crypto.subtle,'verify');
  let challenges=0,keys=0,expected;
  for(const cause of ['signature','origin','key','expired']){
    const env={SESSION_SIGNING_KEY:marker(),DB:probeDB((sql,args)=>{
      if(sql.includes('session_generation'))return {session_generation:1};
      if(sql.includes('FROM support_sessions'))return {support_session_id:cred.support_session_id,activated_at:now-1000,revoked_at:null,expires_at:now+60000};
      if(sql.includes('passkeys')){keys++;return cause==='key'?null:cred}
      if(sql.includes('auth_challenges')){challenges++;return cause==='expired'?null:{valid:1,challenge_hash:args[0]}}
      throw Error('unexpected query');
    })};
    const data={credentialId:cred.credential_id,authenticatorData:auth.toString('base64url'),
      clientDataJSON:b64({type:'webauthn.get',challenge:marker(),origin:cause==='origin'?'https://other.invalid':origin}),
      signature:Buffer.from([48,6,2,1,1,2,1,1]).toString('base64url')};
    const req=post(path,JSON.stringify(data),technician?{'X-Brain-Support':'1'}:{});
    const r=await (technician?handleSupportAccess:handleOwnerAuth)(env,req,url,path);
    assert.ok(!r.headers.has('Set-Cookie'));
    const response=await read(r);
    assert.equal(response.status,403);
    if(cause==='signature')assert.match(response.body,/Passkey verification failed/);
    same(response,expected??=response);
  }
  assert.equal(challenges,4);
  assert.equal(keys,3);
  assert.equal(verify(),1);
  assert.ok(lines.filter(l=>l.startsWith('crypto_boundary_failure ')).length>=3);
});

for(const kind of ['owner','technician','recovery'])test(kind+' registration: malformed proof, wrong origin and expired ceremony agree',async t=>{
  const {marker,read,lines}=capture(t);
  const support=kind==='technician', recovery=kind==='recovery';
  const path=support?'/api/support/auth/register/verify':recovery?'/auth/recovery/complete':'/auth/register/verify';
  const url=new URL(path,origin);
  let challenges=0,invites=0,expected;
  for(const cause of ['proof','origin','expired',...(recovery?[]:['invite'])]){
    const challenge=marker();
    const env={SESSION_SIGNING_KEY:marker(),DB:probeDB((sql,args)=>{
      if(sql.includes('owner_recovery_ceremonies')){challenges++;return cause==='expired'?null:{origin,challenge}}
      if(sql.includes('session_generation'))return {session_generation:1};
      if(sql.includes('enrollment_codes')){invites++;return {expires_at:now+(cause==='invite'?-1:5000),
        used_at:null,revoked_at:null,activated_at:null,support_session_id:'ss_probe'}}
      if(sql.includes('auth_challenges')){challenges++;return cause==='expired'?null:{valid:1,challenge_hash:args[0]}}
      throw Error('unexpected query');
    })};
    const data={code:marker(),ceremony:marker(),attestationObject:Buffer.from([0]).toString('base64url'),
      clientDataJSON:b64({type:'webauthn.create',challenge,origin:cause==='origin'?'https://other.invalid':origin})};
    const r=await (support?handleSupportAccess:handleOwnerAuth)(env,
      post(path,JSON.stringify(data),support?{'X-Brain-Support':'1'}:recovery?{'X-Brain-App':'1',Origin:origin}:{}),url,path);
    assert.ok(!r.headers.has('Set-Cookie'));
    const response=await read(r);
    assert.equal(response.status,403);
    assert.match(response.body,/Passkey verification failed/);
    same(response,expected??=response);
  }
  assert.equal(challenges,kind==='owner'?4:3);
  assert.equal(invites,recovery?0:support?4:3);
  assert.ok(lines.filter(l=>l.startsWith('crypto_boundary_failure ')).length>=2);
});

import {mintSessionCookie,readSessionCookie} from '../src/lib/sessions.js';
import {handleConnectorConsent} from '../src/lib/connector-consent.js';
import {handleAgentDeletion} from '../src/lib/agent-action-receipts.js';

// Supply a previously reviewed map and inventory in memory. Keep the actual
// session, challenge, assertion, and HTTP error paths unchanged.
async function mapWithFixtureState(){
  const target=new URL('../src/lib/owner-financial-map.js?fixture',import.meta.url).href;
  const hook=registerHooks({load(url,context,next){
    const r=next(url,context);
    if(url!==target)return r;
    let source=Buffer.from(r.source).toString();
    for(const method of ['loadReviewPreview','captureCurrentState']){
      const declaration='async function '+method+'(';
      assert.equal(source.split(declaration).length,2);
      source=source.replace(declaration,'async function '+method+'(env){return env.fixture.'+method+'}\nasync function unused_'+method+'(');
    }
    return {...r,source};
  }});
  try{return await import(target)}finally{hook.deregister()}
}
for(const kind of ['connector consent','deletion confirmation','financial map'])test(kind+': bad proof, expired challenge, missing credential and regressed counter give identical 403',async t=>{
  const {read,marker,markers}=capture(t);
  const env={SESSION_SIGNING_KEY:marker(),STORAGE:'d1'};
  const credentialId=marker();
  const Cookie=(await mintSessionCookie(env,1,{now,credentialId})).split(';')[0];
  markers.push(Cookie);
  const headers={Cookie,'X-Brain-App':'1',Origin:origin};
  const approval={resource:origin,expires_at:now+60000,authorization_epoch:1,state:'pending',
    intent_id:marker(),payload_hash:marker(),intent_hash:marker(),client_authorization_epoch:1,
    request_json:JSON.stringify({client_id:'',redirect_uri:'',response_type:'',scope:'librarian',resource:origin+'/mcp',state:'',code_challenge:'',code_challenge_method:''})};
  const receipt={state:'previewed',expires_at:approval.expires_at,receipt_hash:marker(),selection_digest:marker(),
    map_hash:marker(),denominator_hash:marker(),inventory_generation:1,inventory_hash:marker(),expected_sequence_no:1,
    expected_head_snapshot_id:null,expected_head_map_hash:null};
  env.fixture={loadReviewPreview:receipt,captureCurrentState:{generation:1,inventory:{inventory_hash:receipt.inventory_hash},head:null}};
  const consent=kind==='connector consent',deletion=kind==='deletion confirmation';
  const map=kind==='financial map'?await mapWithFixtureState():null;
  const url=new URL(consent?'/oauth/authorize/decision':deletion?
    '/api/owner/corpus-deletions/execute':map.OWNER_FINANCIAL_MAP_APP_ACTIVATE_PATH,origin);
  if(consent)url.searchParams.set('resource',origin+'/mcp');
  const purpose=consent?'connector-consent:'+approval.intent_hash:
    deletion?'corpus-delete:'+receipt.receipt_hash+':'+receipt.selection_digest:
    'financial-map-activate:'+receipt.receipt_hash+':'+receipt.map_hash+':'+receipt.denominator_hash+':genesis:genesis:1';
  const key=await crypto.subtle.generateKey(ecdsa,true,['sign','verify']);
  const public_key_jwk=JSON.stringify(await crypto.subtle.exportKey('jwk',key.publicKey));
  const verify=t.mock.method(crypto.subtle,'verify',async()=>true);
  let probes=0,keys=0,commits=0,expected;
  for(const cause of ['origin','encoding','expired','unknown','counter']){
    env.DB={prepare(sql){return {bind(...values){this.values=values;return this},
      first(){
        if(sql.includes('session_generation'))return {session_generation:1};

        if(sql.includes('connector_consent_intents'))return approval;
        if(sql.includes('FROM oauth_clients'))return {authorization_epoch:1};
        if(sql.includes('owner_financial_map_key_state'))return {tenant_id:'primary',signing_salt:sha(marker()).toString('hex')};
        if(sql.includes('owner_financial_map_snapshots'))return null;
        if(sql.includes('agent_action_receipts'))return sql.includes('document_ids_json')?receipt:null;
        if(sql.includes('FROM auth_challenges')){probes++;return {purpose,expires_at:now+(cause==='expired'?-1:5000)}}
        if(sql.includes('FROM owner_passkeys')){keys++;return cause==='unknown'?null:{credential_id:credentialId,grant_id:null,document_grant_id:null,sign_count:2,alg:-7,public_key_jwk}}
        throw Error('unexpected query');
      },all(){assert.match(sql,/owner_passkeys/);return {results:[{credential_id:credentialId}]}},
      run(){assert.match(sql,/account_auth_attempts/);return {meta:{changes:1}}}
    }},batch(){commits++;throw Error('unexpected commit')}};
    const assertion={credentialId,clientDataJSON:b64({challenge:marker(),type:'webauthn.get',origin:cause==='origin'?'https://other.invalid':origin}),
      authenticatorData:Buffer.concat([sha(url.hostname),Buffer.from([5,0,0,0,1])]).toString('base64url'),
      signature:Buffer.from([48,6,2,1,1,2,1,1]).toString('base64url')};
    if(cause==='encoding')assertion.clientDataJSON='!';
    const data=consent?{assertion}:deletion?{...assertion,request_id:'sample',receipt:marker()}:
      {...assertion,review_id:'ofmp_'+sha(marker()).toString('hex'),request_id:'test'};
    const req=post(url.pathname+url.search,JSON.stringify(data),headers);
    const result=await read(await (consent?handleConnectorConsent(env,req,url):
      deletion?handleAgentDeletion(env,req,url.pathname):map.handleOwnerFinancialMap(env,req,url.pathname)));
    assert.equal(result.status,403);
    assert.ok(probes>0);
    if(cause==='origin')assert.match(result.body,/assertion_invalid|passkey_verification_failed/);
    same(result,expected??=result);
  }
  assert.equal(probes,4);
  assert.equal(keys,3);
  assert.equal(verify.mock.callCount(),1);
  assert.equal(commits,0);
});

import {handleInstallerAttempt,INSTALLER_ATTEMPT_PATH} from '../src/lib/installer-passkey.js';
test('installer attempt: randomness and digest exceptions give one private 503 and no enrollment',async t=>{
  const {fault,marker,read}=capture(t);
  const url=new URL(INSTALLER_ATTEMPT_PATH,origin);
  let commits=0;
  for(const [api,name] of [[crypto,'getRandomValues'],[crypto.subtle,'digest']]){
    const input={hostname:url.hostname,account:sha(marker()).toString('hex').slice(0,32)};
    const failure=new Error(marker());failure.stack=marker();
    const broken=t.mock.method(api,name,()=>{throw failure});
    const res=await handleInstallerAttempt({DB:{...probeDB(fault),batch(){commits++;fault()}}},post(url.pathname,JSON.stringify(input)),url,url.pathname);
    same(await read(res),fixed(503,{error:'Passkey verification failed.',code:'installer_passkey_unavailable'}));
    assert.match(res.headers.get('Cache-Control'),/no-store/);
    assert.equal(broken.mock.callCount(),1);
    broken.mock.restore();
  }
  assert.equal(commits,0);
});
import {uploadOwnerFile} from '../src/lib/owner-actions.js';
import {extractOwnerUpload} from '../src/lib/upload-extract.js';
test('owner parser: unreadable PDF, damaged Office archive and handler exception give identical 422 without exception text',async t=>{
  const {marker,read,lines,fault}=capture(t);
  let decisions=0,ingest=0;
  for(const [ext,type,bytes] of [
    ['pdf','application/pdf',Buffer.from('%PDF-1.4\n/Encrypt '+marker()+'\n%%EOF')],
    ['docx','application/vnd.openxmlformats-officedocument.wordprocessingml.document',Buffer.from([80,75,3,4])],
    ['png','image/png',Buffer.from([137,80,78,71,13,10,26,10])]]){
    const env={DB:probeDB(()=>null)};
    const body={entity_slug:'unassigned',document_id:'probe',request_id:'synthetic',file_name:'file.'+ext,
      media_type:type,envelope:{},content_base64:bytes.toString('base64')};
    const r=await uploadOwnerFile(env,body,()=>{ingest++},null,(env,options)=>{
      decisions++;return ext==='png'?fault():extractOwnerUpload(env,options);
    },{allowUnassigned:true});
    same(await read(r),fixed(422,{uploaded:false,error:'file could not be read',code:'unreadable_upload'}));
  }
  assert.equal(decisions,3);
  assert.equal(ingest,0);
  assert.ok(lines.every(l=>!l.includes('Error:')));
});

test('PDF reader: damaged encrypted input produces no parser diagnostics on the Worker console',async t=>{
  const {lines,marker}=capture(t);
  const bytes=new TextEncoder().encode('%PDF-1.4\n/Encrypt '+marker()+'\n%%EOF');
  await assert.rejects(extractOwnerUpload({},{mediaType:'application/pdf',bytes}),{code:'unreadable_upload'});
  assert.equal(lines.length,0);
});

test('Office archive: an encrypted entry and a truncated archive return the same generic upload denial',async t=>{
  const {read,marker}=capture(t);
  const name=Buffer.from('word/document.xml'),text=marker();
  const xml=Buffer.from('<w:p>'+text+'</w:p>'),header=Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);
  header.writeUInt32LE(xml.length,18);header.writeUInt32LE(xml.length,22);header.writeUInt16LE(name.length,26);
  const bytes=()=>new Uint8Array(Buffer.concat([header,name,xml,Buffer.alloc(24)]));
  const mediaType='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  assert.ok((await extractOwnerUpload({},{mediaType,bytes:bytes()})).content===text);
  header.writeUInt16LE(1,6);
  let parseCalls=0,writes=0;
  for(const input of [bytes(),bytes().subarray(0,4)]){
    const body={entity_slug:'unassigned',document_id:'fixture',request_id:'probe',file_name:'test.docx',
      media_type:mediaType,envelope:{},content_base64:Buffer.from(input).toString('base64')};
    const r=await uploadOwnerFile({DB:probeDB(()=>null)},body,()=>{writes++},null,(env,options)=>{
      parseCalls++;
      return extractOwnerUpload(env,options);
    },{allowUnassigned:true});
    same(await read(r),fixed(422,{uploaded:false,error:'file could not be read',code:'unreadable_upload'}));
  }
  assert.equal(parseCalls,2);
  assert.equal(writes,0);
});
import {handlePlaidWebhook} from '../src/lib/plaid-bank-feed.js';
import {verifyPlaidWebhook} from '../src/lib/plaid-protocol.js';
import {handleToken} from '../src/lib/oauth.js';
import {handleGoogleConsent,GOOGLE_CONSENT_CALLBACK} from '../src/lib/google-consent.js';
import {handleMicrosoftConsent,MICROSOFT_CONSENT_CALLBACK} from '../src/lib/microsoft-consent.js';
import {handleQuickBooksOAuthRoute,QUICKBOOKS_OAUTH_PATHS} from '../src/lib/quickbooks-oauth-callback.js';
import {generateQuickBooksCallbackKeyPair,encryptQuickBooksCallback,decryptQuickBooksCallback} from '../src/lib/quickbooks-callback-crypto.js';
test('Plaid ES256: bad signature, expired iat, wrong issuer signing key, missing public key and body mismatch give identical 401',async t=>{
  const {marker,markers,read}=capture(t);
  const trusted=await crypto.subtle.generateKey(ecdsa,true,['sign','verify']);
  const foreign=await crypto.subtle.generateKey(ecdsa,true,['sign','verify']);
  const kid=marker(),jwk={...await crypto.subtle.exportKey('jwk',trusted.publicKey),kid};
  const body=JSON.stringify({event:marker()});
  async function make(pair,age=0,wrongBody=false){
    const input=b64({alg:'ES256',kid})+'.'+b64({iat:now/1000-age,iss:pair===trusted?'trusted.invalid':'other.invalid',
      request_body_sha256:sha(wrongBody?'{}':body).toString('hex')});
    const sig=await crypto.subtle.sign(ecdsa,pair.privateKey,Buffer.from(input));
    const jwt=input+'.'+Buffer.from(sig).toString('base64url');
    markers.push(jwt);
    return jwt;
  }
  // The authority is the fetched signing key. This implementation has no independent iss policy.
  const good=await make(trusted);
  assert.ok((await verifyPlaidWebhook({rawBody:body,verificationJwt:good,getJwk:async()=>jwk,now})).kid===kid);
  const calls=watch(t,crypto.subtle,'verify');
  let lookups=0;
  for(const [jwt,key] of [[good.split('.').slice(0,2).join('.')+'.'+marker(),jwk],[await make(trusted,601),jwk],
    [await make(foreign),jwk],[good,null],[await make(trusted,0,true),jwk]]){
    const env={DB:probeDB(sql=>{assert.match(sql,/plaid_webhook_keys/);lookups++;return {jwk_json:JSON.stringify(key)}})};
    const r=await read(await handlePlaidWebhook(env,post('/api/webhooks/plaid',body,{'Plaid-Verification':jwt}),{now:stamp}));
    same(r,{status:401,body:'invalid webhook'});
  }
  assert.equal(lookups,5);
  assert.equal(calls(),4);
});

test('OAuth legacy exchange: expired, wrong client, wrong PKCE and absent code give identical 400',async t=>{
  const {read,marker}=capture(t);
  let attempts=0;
  const digest=watch(t,crypto.subtle,'digest');
  for(const cause of ['expired','client','pkce','missing']){
    const params={code:marker(),client_id:marker(),redirect_uri:origin,grant_type:'authorization_code',code_verifier:marker()};
    const env={DB:probeDB(sql=>{
      if(sql.includes('session_generation'))return {session_generation:1};
      if(sql.includes('DELETE FROM oauth_codes')){attempts++;return cause==='missing'?null:{...params,
        code_challenge:marker(),expires_at:now+(cause==='expired'?-1:10000),client_id:cause==='client'?marker():params.client_id}}
      throw Error('unexpected query');
    })};
    same(await read(await handleToken(env,post('/oauth/token',JSON.stringify(params)))),fixed(400,{error:'invalid_grant'}));
  }
  assert.equal(attempts,4);
  assert.ok(digest()>=5);
});

for(const [provider,path,handler] of [['GOOGLE',GOOGLE_CONSENT_CALLBACK,handleGoogleConsent],['MICROSOFT',MICROSOFT_CONSENT_CALLBACK,handleMicrosoftConsent]]){
  test(provider+' callback: missing and truncated seal key give identical empty 303 with clean location',async t=>{
    const {marker,read}=capture(t);
    const url=new URL(path,origin);
    url.searchParams.set('code',marker());
    let accesses=0,location;
    for(const value of [undefined,Buffer.from(marker().slice(0,10)).toString('base64')]){
      const env={DB:probeDB(()=>assert.fail()),['CLOUD_'+provider+'_ENABLED']:'1',[provider+'_OAUTH_OBSERVABILITY_REVIEWED']:'1',
        [provider+'_CLIENT_ID']:marker(),[provider+'_CLIENT_SECRET']:marker(),MICROSOFT_TENANT_ID:crypto.randomUUID(),
        [provider+'_OAUTH_REDIRECT_URI']:origin+path,get [provider+'_TOKEN_SEAL_KEY'](){accesses++;return value}};
      const res=await handler(env,new Request(url),url,path);
      const next=res.headers.get('location');
      assert.ok(next&&!next.includes('?')&&next===(location??=next));
      same(await read(res),{status:303,body:''});
    }
    assert.equal(accesses,2);
  });
}

const binding={source:'synthetic',environment:'sandbox',created_at:now-1000,expires_at:now+1000,
  intent_fingerprint:'0'.repeat(64),client_id_fingerprint:'1'.repeat(64)};
test('QuickBooks callback: expired state, missing recipient and encryption fault give identical empty 302',async t=>{
  const {marker,read,fault}=capture(t);
  const {publicJwk}=await generateQuickBooksCallbackKeyPair();
  const path=QUICKBOOKS_OAUTH_PATHS.callback,url=new URL(path,origin);
  url.search=new URLSearchParams({state:marker(),code:marker(),realmId:marker()});
  const encrypt=t.mock.method(crypto.subtle,'encrypt',fault);
  let lookups=0;
  for(const cause of ['expired','missing','encrypt']){
    const env={QUICKBOOKS_OAUTH_CALLBACK_MODE:'field-reviewed',QUICKBOOKS_OAUTH_OBSERVABILITY_REVIEWED:'1',DB:probeDB(sql=>{
      assert.match(sql,/quickbooks_oauth_intents/);lookups++;
      return {...binding,intent_hash:binding.intent_fingerprint,status:'pending',expires_at:cause==='expired'?now-1:binding.expires_at,
        recipient_public_jwk:JSON.stringify(cause==='missing'?null:publicJwk)};
    })};
    const res=await handleQuickBooksOAuthRoute(env,new Request(url),url,path,{now});
    assert.equal(res.headers.get('Location'),QUICKBOOKS_OAUTH_PATHS.result);
    same(await read(res),{status:302,body:''});
  }
  assert.equal(lookups,3);
  assert.equal(encrypt.mock.callCount(),1);
});

test('technician QuickBooks open: bad tag, wrong private key and truncated data yield the same local error',async t=>{
  const {marker,safe}=capture(t);
  const {privateKey,publicJwk}=await generateQuickBooksCallbackKeyPair();
  const other=await generateQuickBooksCallbackKeyPair(),code=marker();
  const envelope=await encryptQuickBooksCallback({binding,recipientPublicJwk:publicJwk,realmId:marker(),authorizationCode:code});
  assert.ok((await decryptQuickBooksCallback({privateKey,envelope})).authorizationCode===code);
  const mutated=Buffer.from(envelope.ciphertext_b64u,'base64url');
  mutated[mutated.length-1]^=1;
  const calls=watch(t,crypto.subtle,'decrypt');
  for(const [key,ct] of [[privateKey,mutated.toString('base64url')],[other.privateKey,envelope.ciphertext_b64u],[privateKey,mutated.subarray(0,32).toString('base64url')]]){
    await assert.rejects(decryptQuickBooksCallback({privateKey:key,envelope:{...envelope,ciphertext_b64u:ct}}),e=>{
      safe(e.message);
      return e.code==='quickbooks_callback_decryption_failed'&&e.message==='QuickBooks callback encryption could not be completed safely';
    });
  }
  assert.equal(calls(),3);
});

import {handleOcr,OCR_PATH} from '../src/lib/ocr.js';

test('public token quota: missing key, import and HMAC failure have the same 503',async t=>{
  const {marker,read,fault}=capture(t);
  for(const cause of ['missing','importKey','sign']){
    const value=marker();
    let gets=0,writes=0;
    const env={DB:{prepare(){writes++;fault()}},get SESSION_SIGNING_KEY(){gets++;return cause==='missing'?undefined:value}};
    const broken=cause==='missing'?null:t.mock.method(crypto.subtle,cause,fault);
    const reply=await worker.fetch(post('/oauth/token','grant_type=authorization_code',{'Content-Type':'application/x-www-form-urlencoded'}),env,{});
    same(await read(reply),fixed(503,{error:'public authentication is temporarily unavailable',code:'quota_unavailable'}));
    assert.equal(gets,1);
    assert.equal(writes,0);
    if(broken){assert.equal(broken.mock.callCount(),1);broken.mock.restore()}
  }
});

test('OCR replay in the same retry window: wrong key fingerprint, failed tag, missing key and short handoff give identical 425',async t=>{
  const {marker,read,fault}=capture(t);
  const decrypts=watch(t,crypto.subtle,'decrypt');
  let prior;
  for(const cause of ['key','tag','missing','truncated']){
    const admin=marker(),secret=marker(),iv=crypto.getRandomValues(new Uint8Array(12));
    const key=await crypto.subtle.importKey('raw',Buffer.from(secret,'base64url'),'AES-GCM',false,['encrypt']);
    const sealed=new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv},key,Buffer.from(marker())));
    sealed[sealed.length-1]^=1;
    let reserved,checked=0,calls=0;
    const DB={prepare(sql){return {bind(...args){this.args=args;return this},run(){
      if(!sql.includes('SET replay_key_sha256=NULL'))fault();
    },all(){
      if(!sql.includes('INSERT INTO ocr_page_requests'))fault();
      reserved=this.args;return {results:[]};
    },first(){
      if(!sql.includes('FROM ocr_page_requests')||reserved[0]!==this.args[0])fault();
      checked++;
      return {request_id:reserved[0],input_sha256:reserved[1],status:'completed',reread_count:1,model_call_count:0,
        response_status:200,response_json:JSON.stringify({schema_version:1,response_sha256:'a'.repeat(64)}),
        replay_key_sha256:cause==='key'||cause==='missing'?sha(marker()).toString('hex'):reserved[5],
        replay_expires_at:new Date(now+60000).toISOString(),completed_at:stamp,replay_iv:Buffer.from(iv).toString('base64url'),
        replay_ciphertext:Buffer.from(cause==='truncated'?sealed.slice(0,4):sealed).toString('base64url')};
    }}}};
    const request=post(OCR_PATH,JSON.stringify({image_base64:Buffer.from([137,80,78,71,13,10,26,10]).toString('base64'),
      prompt:'fixture',replay_key:cause==='missing'?null:secret}),{'X-Admin-Key':admin});
    const start=decrypts();
    const result=await read(await handleOcr({DB,ADMIN_KEY:admin,OCR_ENABLED:'1',AI:{run(){calls++;fault()}}},request,{now:()=>new Date(now)}));
    assert.equal(checked,1);
    assert.equal(result.status,425);
    assert.equal(JSON.parse(result.body).ocr_request_pending,true);
    if(prior)same(result,prior);
    prior=result;
    assert.equal(decrypts()-start,Number(cause==='tag'||cause==='truncated'));
    assert.equal(calls,0);
  }
});

import {verifyRecoveryMailCheckpoint} from '../src/lib/security-audit.js';
import {googleCloudAccessToken} from '../src/lib/google-consent.js';
import {microsoftCloudAccessToken} from '../src/lib/microsoft-consent.js';
import {SESSION_TTL_MS} from '../src/lib/sessions.js';
test('owner cookie: stale epoch, expiry, altered signature, absent key and wrong key give no principal',async t=>{
  const {markers,marker}=capture(t);
  const secret=marker(),cookie=(await mintSessionCookie({SESSION_SIGNING_KEY:secret},1,{credentialId:marker(),now})).split(';')[0];
  markers.push(cookie);
  const run=(value,key,epoch=1,at=now)=>readSessionCookie(new Request(origin,{headers:{Cookie:value}}),{SESSION_SIGNING_KEY:key},epoch,at);
  assert.ok(await run(cookie,secret));
  const signs=watch(t,crypto.subtle,'sign');
  for(const args of [[cookie,secret,2],[cookie,secret,1,now+SESSION_TTL_MS],[cookie.slice(0,-2),secret],[cookie,undefined],[cookie,marker()]])
    assert.ok((await run(...args))===null);
  assert.equal(signs(),2);
});

test('recovery notice: mismatched audit signature, absent signing key or verification exception returns false',async t=>{
  const {marker,markers,fault}=capture(t);
  const checkpoint={version:1,log_id:crypto.randomUUID(),key_id:crypto.randomUUID(),stream:'primary',sequence:1,
    hash:sha(marker()).toString('hex'),mac:sha(marker()).toString('hex')};
  const secret=sha(marker()).toString('hex');
  markers.push(secret,checkpoint.mac);
  for(const cause of ['signature','missing','verify']){
    let reads=0;
    const env={AUDIT_LOG_ID:checkpoint.log_id,AUDIT_KEY_ID:checkpoint.key_id,get AUDIT_SIGNING_KEY(){reads++;return cause==='missing'?undefined:secret}};
    const spy=cause==='verify'?t.mock.method(crypto.subtle,'verify',fault):t.mock.method(crypto.subtle,'verify');
    const ok=await verifyRecoveryMailCheckpoint(env,checkpoint,{kind:'recovery',period:null,events:[{}],binding:{}});
    assert.equal(ok,false);
    assert.equal(reads,1);
    assert.equal(spy.mock.callCount(),Number(cause!=='missing'));
    spy.mock.restore();
  }
});

for(const [provider,path,handler] of [['GOOGLE',GOOGLE_CONSENT_CALLBACK,googleCloudAccessToken],['MICROSOFT',MICROSOFT_CONSENT_CALLBACK,microsoftCloudAccessToken]]){
  test(provider+' refresh: missing key, wrong key, damaged tag and short envelope give the same retry result',async t=>{
    const {marker,markers,safe,fault}=capture(t);
    const lower=provider.toLowerCase(),id=marker(),tenant=crypto.randomUUID(),redirect=origin+path;
    const raw=Buffer.from(marker(),'base64url'),iv=crypto.getRandomValues(new Uint8Array(12));
    const key=await crypto.subtle.importKey('raw',raw,'AES-GCM',false,['encrypt']);
    const aad=['brain-'+lower+'-cloud-v1','primary','token',redirect,id,...(provider==='MICROSOFT'?[tenant]:[])];
    const sealed=Buffer.from(await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:Buffer.from(JSON.stringify(aad))},key,Buffer.from(marker())));
    const decrypts=watch(t,crypto.subtle,'decrypt');
    for(const cause of ['missing','key','tag','short']){
      let gets=0,selects=0;
      const before=decrypts(),ct=Buffer.from(sealed);
      if(cause==='tag')ct[ct.length-1]^=1;
      const ciphertext=(cause==='short'?ct.subarray(0,6):ct).toString('base64');
      const value=(cause==='key'?Buffer.from(marker(),'base64url'):raw).toString('base64');
      markers.push(ciphertext,value);
      const DB=probeDB(sql=>{
        if(!sql.includes(lower+'_cloud_connections'))fault();
        selects++;
        return {token_sealed:JSON.stringify({version:1,iv:Buffer.from(iv).toString('base64'),ciphertext})};
      });
      const result=await handler({DB,['CLOUD_'+provider+'_ENABLED']:'1',[provider+'_OAUTH_OBSERVABILITY_REVIEWED']:'1',
        [provider+'_CLIENT_ID']:id,[provider+'_CLIENT_SECRET']:marker(),MICROSOFT_TENANT_ID:tenant,
        [provider+'_OAUTH_REDIRECT_URI']:redirect,get [provider+'_TOKEN_SEAL_KEY'](){gets++;return cause==='missing'?undefined:value}});
      safe(JSON.stringify(result));
      assert.ok(JSON.stringify(result)===JSON.stringify({code:'Retryable',reason:lower+'_connection_unavailable'}));
      assert.ok(gets>0);
      assert.equal(selects,Number(cause!=='missing'));
      assert.equal(decrypts()-before,selects);
    }
  });
}
