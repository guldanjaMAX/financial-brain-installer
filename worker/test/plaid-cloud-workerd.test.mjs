// Runtime gate: runs the real scheduled export in workerd with only a synthetic
// outbound service. It deliberately fails if the pinned local runtime is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions, Log, LogLevel } from 'miniflare';
import { splitStatements } from '../../brain.mjs';
import { updateStatusContract } from '../src/lib/update-status.js';
import { mintSessionCookie } from '../src/lib/sessions.js';
import { encryptAccessReference } from '../src/lib/bank-feed.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
test('real workerd scheduled path accepts fetch options and commits the canonical Plaid ledger once',async t=>{
  const built=await build({stdin:{resolveDir:root,contents:`
    import worker from './worker/src/index.js';
    import {readUpdateStatus} from './worker/src/lib/update-status.js';
    const NativeDate=Date,clock=Date.parse('2026-12-04T12:00:00Z');
    globalThis.Date=class extends NativeDate {
      constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}
    };
    export default {...worker,fetch(request,env,ctx){
      if(new URL(request.url).pathname==='/runtime-update')return readUpdateStatus({installedVersion:'0.0.1'}).then(Response.json);
      return worker.fetch(request,env,ctx);
    }};`},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022',keepNames:true});
  const calls=[]; let redirect=false,exchanges=0,updates=0;
  const bindings={STORAGE:'d1',BANK_FEED_PROVIDER:'plaid',BANK_FEED_ENV:'sandbox',BANK_FEED_CLIENT_ID:'fixture-client',
    BANK_FEED_SECRET:'fixture-secret',BANK_FEED_WRAPPING_KEY_V2:`v2.${'A'.repeat(43)}`,
    ADMIN_KEY:'fixture-admin',SESSION_SIGNING_KEY:'fixture-session-signing-key-0123456789',
    CLOUD_GOOGLE_ENABLED:'1',GOOGLE_CLIENT_ID:'fixture-web-client',GOOGLE_CLIENT_SECRET:'fixture-client-secret',
    GOOGLE_TOKEN_SEAL_KEY:Buffer.alloc(32,7).toString('base64'),GOOGLE_OAUTH_REDIRECT_URI:'https://brain.invalid/api/oauth/google/callback',
    GOOGLE_OAUTH_OBSERVABILITY_REVIEWED:'1'};
  const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:built.outputFiles[0].text,compatibilityDate:'2026-01-01',cf:false,host:'127.0.0.1',
    d1Databases:{DB:'synthetic-plaid-cloud'},d1Persist:false,bindings,log:new Log(LogLevel.NONE),
    outboundService:async request=>{
      const url=new URL(request.url);
      if(url.href==='https://oauth2.googleapis.com/token') {
        exchanges++;return Response.json({access_token:'fixture-access',refresh_token:'fixture-refresh',token_type:'Bearer',expires_in:3600,
          scope:'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/drive.readonly'});
      }
      if(url.href===updateStatusContract.manifest_url) {
        updates++;return Response.json({schema_version:1,channel:'stable',release:'0.4.39',published_at:'2026-12-04',
          update_url:updateStatusContract.update_url,claude_prompt:updateStatusContract.claude_prompt,
          installer:{url:'https://github.com/guldanjaMAX/financial-brain-installer/releases/download/v0.4.39/brain-installer-0.4.39.tgz',sha256:'a'.repeat(64),bytes:4000000},
          changes:['A synthetic change.'],released_connectors:['A synthetic connector.'],proof:{automated_release_suite:'passed',live_client_acceptance:'required'}});
      }
      if(url.hostname==='www.googleapis.com' && url.pathname==='/drive/v3/about') {
        return Response.json({user:{permissionId:'fixture-drive-user'}});
      }
      const body=await request.json();
      assert.equal(url.origin,'https://sandbox.plaid.com');
      assert.equal(request.method,'POST');
      assert.ok(['/accounts/get','/accounts/balance/get','/transactions/sync'].includes(url.pathname),'no mutation endpoint or external service may be called');
      assert.equal(body.access_token,'synthetic-runtime-access');calls.push({path:url.pathname,cursor:body.cursor});
      if(redirect)return new Response(null,{status:302,headers:{Location:'https://forbidden.invalid'}});
      return Response.json(url.pathname.startsWith('/accounts/')?{accounts:[{account_id:'runtime-account',name:'Synthetic account',
        type:'depository',subtype:'checking',balances:{current:'100.00',available:'100.00',iso_currency_code:'USD'}}]}:
        {added:body.cursor==='runtime-next'?[]:[{transaction_id:'runtime-txn',account_id:'runtime-account',amount:'8.25',
          iso_currency_code:'USD',date:'2026-12-03',pending:false,name:'Synthetic purchase'}],modified:[],removed:[],
          next_cursor:'runtime-next',has_more:false,transactions_update_status:'HISTORICAL_UPDATE_COMPLETE'});
    }}));
  t.after(()=>mf.dispose());
  const db=await mf.getD1Database('DB');
  for(const file of readdirSync(root+'migrations/d1').filter(f=>f.endsWith('.sql')).sort()) {
    const statements = splitStatements(readFileSync(root+'migrations/d1/'+file,'utf8'));
    if (statements.length) await db.batch(statements.map(sql => db.prepare(sql)));
  }
  const schema = Math.max(...readdirSync(root+'migrations/d1').filter(file=>file.endsWith('.sql')).map(file=>Number.parseInt(file,10)));
  await db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,ring) VALUES(1,'fixture','0.0.0-test',?,0,'2026-12-04','test')").bind(schema).run();
  await db.prepare(`INSERT INTO fin_entities(tenant_id,entity_slug,legal_name,display_label,kind,status,relationship,provenance,basis_state,recorded_at)
    VALUES('primary','runtime-business','Synthetic business','Synthetic business','business','active','owned','owner_stated','confirmed','2026-12-04')`).run();
  const sealed=await encryptAccessReference(bindings,'synthetic-runtime-access');
  await db.prepare(`INSERT INTO bank_feed_items(tenant_id,item_ref,access_ciphertext,access_iv,key_version,environment,status,connected_at,cursor)
    VALUES('primary','runtime-item',?,?,?,'sandbox','connected','2026-12-04','origin')`).bind(sealed.ciphertext,sealed.iv,sealed.keyVersion).run();
  // The account mapping is an existing owner choice, never inferred by refresh.
  await db.prepare(`INSERT INTO plaid_account_entity_assignments(tenant_id,item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES('primary','runtime-item','runtime-account',?,'runtime-business','2026-12-04','2026-12-04','2026-12-04','2026-12-04')`)
    .bind('acct_'+'a'.repeat(32)).run();
  const update=await mf.dispatchFetch('https://brain.invalid/runtime-update');
  assert.equal((await update.json()).status,'update_available');assert.equal(updates,1);
  await db.prepare("INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,nickname,created_at) VALUES('runtime-owner','{}',-7,0,'Fixture',1)").run();
  const cookie=(await mintSessionCookie(bindings,1,{grantId:null,credentialId:'runtime-owner',now:Date.parse('2026-12-04T12:00:00Z')})).split(';')[0];
  const started=await mf.dispatchFetch('https://brain.invalid/api/oauth/google/start',{method:'POST',
    headers:{Cookie:cookie,'X-Brain-App':'1',Origin:'https://brain.invalid'}});
  assert.equal(started.status,200);
  const auth=new URL((await started.json()).authorization_url);
  const callback=await mf.dispatchFetch('https://brain.invalid/api/oauth/google/callback?state='+auth.searchParams.get('state')+'&code=fixture-code',
    {redirect:'manual',headers:{Cookie:started.headers.get('Set-Cookie').split(';')[0]}});
  assert.equal(callback.status,303);assert.equal(exchanges,1);
  assert.ok((await db.prepare('SELECT token_sealed FROM google_cloud_connections').first()).token_sealed);
  const worker=await mf.getWorker();
  assert.equal((await worker.scheduled({cron:'*/15 * * * *'})).outcome,'ok');
  assert.deepEqual(calls.map(({path})=>path),['/accounts/get','/transactions/sync','/accounts/balance/get'],
    'scheduled refresh and the COMBO9 balance check must reach native provider fetch in workerd');
  assert.equal((await db.prepare('SELECT amount_minor FROM fin_transactions').first()).amount_minor,825);
  assert.equal((await db.prepare('SELECT cursor FROM bank_feed_items').first()).cursor,'runtime-next');
  const success = (await db.prepare('SELECT last_cloud_success_at FROM bank_feed_health').first()).last_cloud_success_at;
  assert.equal(success, '2026-12-04T12:00:00.000Z', 'only a committed scheduled pull certifies cloud success');
  await db.prepare("UPDATE plaid_reconciliation SET state='complete'").run();
  await db.prepare("UPDATE bank_feed_health SET last_attempt_at='2026-12-04T11:40:00.000Z'").run();
  await worker.scheduled({cron:'*/15 * * * *'});
  assert.equal(calls.length,3,'a healthy Item keeps its existing daily cadence');
  await db.prepare("UPDATE plaid_reconciliation SET state='pending',due_at='2000-01-01'").run();
  await worker.scheduled({cron:'*/15 * * * *'});
  assert.equal(calls.length,5);assert.equal(calls.at(-1).cursor,'runtime-next');
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM fin_transactions').first()).n,1);
  redirect=true;await db.prepare("UPDATE plaid_reconciliation SET due_at='2000-01-01'").run();
  await worker.scheduled({cron:'*/15 * * * *'});
  assert.equal(calls.length,6,'native manual fetch never follows the redirect');
  assert.equal((await db.prepare('SELECT cursor FROM bank_feed_items').first()).cursor,'runtime-next');
  assert.equal((await db.prepare('SELECT status FROM bank_feed_items').first()).status,'error');
  assert.equal((await db.prepare('SELECT COUNT(*) n FROM fin_transactions').first()).n,1);
  const help = await (await mf.dispatchFetch('https://brain.invalid/api/admin/brain/freshness',{
    headers:{'X-Admin-Key':bindings.ADMIN_KEY}})).json();
  const [check] = help.help_diagnostics.cloud_connections;
  assert.equal(check.provider,'plaid');
  assert.equal(check.last_success_at,success);
  assert.equal(check.code,'BANK_SYNC_FAILED');
});
