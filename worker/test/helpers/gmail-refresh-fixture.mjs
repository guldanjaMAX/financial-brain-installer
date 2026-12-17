import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProductFixture } from '../product-contract-fixture.mjs';
import { createWorker } from '../../src/index.js';
import { handleGoogleConsent } from '../../src/lib/google-consent.js';
import { enrollRefreshSource } from '../../src/lib/refresh-runner.js';
import { createRefreshClient, laptopOwnershipRunner, cmdCloudRefresh } from '../../../operations/refresh-ownership.mjs';
import { runDailyRefresh } from '../../../operations/daily-refresh-run.mjs';

const START=Date.parse('2026-12-01T00:00:00Z'), BASE='https://brain.invalid';
const adapterModule=()=>import('../../src/lib/gmail-refresh.js');
const message=id=>({id,labelIds:['INBOX'],internalDate:String(START),payload:{mimeType:'text/plain',
  headers:[{name:'Subject',value:'Synthetic evidence'}],body:{data:Buffer.from('Synthetic service cost is USD 42 for December 2026.').toString('base64url')}}});
export async function setup(t,{count=3,off=false,beforeEnroll}={}) {
  let clock=START;
  t.mock.method(Date,'now',()=>clock);
  const f=await createProductFixture({env:{CLOUD_GOOGLE_ENABLED:'1',GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1',
    GOOGLE_CLIENT_ID:'fixture-client',GOOGLE_CLIENT_SECRET:randomBytes(24).toString('hex'),
    GOOGLE_TOKEN_SEAL_KEY:randomBytes(32).toString('base64'),GOOGLE_OAUTH_REDIRECT_URI:BASE+'/api/oauth/google/callback'}});
  t.after(()=>f.close()); f.sqlite.function('unixepoch',{varargs:true},()=>clock/1000);
  f.raw("INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,nickname,created_at) VALUES('fixture-owner','{}',-7,0,'Owner',1)");
  const cookie=(await f.mintSessionCookie(f.env,1,{grantId:null,credentialId:'fixture-owner'})).split(';')[0];
  const consent=async(path,options={},fetchImpl)=>{
    const req=new Request(BASE+'/api/oauth/google'+path,options),url=new URL(req.url);
    return handleGoogleConsent(f.env,req,url,url.pathname,{fetchImpl});
  };
  const started=await consent('/start',{method:'POST',headers:{Cookie:cookie,'X-Brain-App':'1'}});
  assert.equal(started.status,200);
  const state=new URL((await started.json()).authorization_url).searchParams.get('state');
  let exchanges=0;const access=randomBytes(24).toString('hex');
  const response=await consent('/callback?state='+state+'&code=fixture-code',{headers:{Cookie:started.headers.get('set-cookie').split(';')[0]}},async url=>{
    if(new URL(url).pathname==='/drive/v3/about')return Response.json({user:{permissionId:'00000000000000000001'}});
    exchanges++; return Response.json({access_token:access,refresh_token:randomBytes(24).toString('hex'),
      token_type:'Bearer',expires_in:3600,scope:'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly'});
  });
  assert.equal(response.status,303);assert.equal(exchanges,1,'real sealed consent path reached');
  f.raw("INSERT INTO sources(name,kind,status,created_at,last_complete_sweep_at) VALUES('gmail','gmail','ready','2026-12-01','2026-12-01')");
  await beforeEnroll?.(f);
  const mod=await adapterModule();
  const binding=await mod.gmailRefreshBinding(f.env,{source:'gmail',mailbox:'fixture@example.invalid'});
  await enrollRefreshSource(f.env,{source:'gmail',kind:'gmail',binding,cursorFormat:mod.GMAIL_CURSOR_FORMAT,
    bridgeVersion:mod.GMAIL_BRIDGE_VERSION,cursor:mod.gmailRefreshCursor('100'),mode:'cloud'});
  const calls=[];let fail=null,beforeMessage=null,responseOverride=null;
  const transport=async(url,options)=>{
    const u=new URL(url);calls.push(u.pathname);
    assert.equal(u.origin,'https://gmail.googleapis.com');assert.equal(options.method,'GET');assert.equal(options.redirect,'manual');
    assert.ok([`Bearer ${access}`,'Bearer fixture-local-token'].includes(options.headers.Authorization),
      'fake Google requires the expected sealed-cloud or independent local credential');
    if(responseOverride){const override=await responseOverride(u,options);if(override)return override;}
    if(u.pathname.endsWith('/profile'))return Response.json({emailAddress:'fixture@example.invalid',historyId:'200'});
    if(u.pathname.endsWith('/history'))return Response.json({historyId:'200',history:[{messagesAdded:Array.from({length:count},(_,i)=>({message:{id:'m'+(i+1)}}))}]});
    const id=u.pathname.split('/').at(-1);await beforeMessage?.(id);
    if(fail===id)return new Response(null,{status:503});
    return Response.json(message(id));
  };
  t.mock.method(globalThis,'fetch',transport);
  const worker=createWorker();
  const client=createRefreshClient({base:BASE,adminKey:f.env.ADMIN_KEY,request:(url,options)=>worker.fetch(new Request(url,options),f.env,{waitUntil(){}})});
  if(off)delete f.env.CLOUD_GOOGLE_ENABLED;
  const scheduled=async()=>{const pending=[];await worker.scheduled({cron:'*/15 * * * *'},f.env,{waitUntil:p=>pending.push(p)});
    assert.equal(pending.length,1,'real scheduled entry reached');await Promise.all(pending);};
  const saved=()=>f.first("SELECT * FROM refresh_sources WHERE source='gmail'");
  const docs=()=>f.rows("SELECT source_id,content_hash FROM documents WHERE source='gmail' ORDER BY source_id");
  return {...f,mod,binding,worker,client,calls,transport,scheduled,saved,docs,advance:ms=>clock+=ms,
    fail:id=>{fail=id;},beforeMessage:fn=>{beforeMessage=fn;},respond:fn=>{responseOverride=fn;},clock:()=>clock};
}

export {START,BASE,message,adapterModule};
