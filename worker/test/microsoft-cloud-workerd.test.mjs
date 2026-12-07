import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { splitStatements } from '../../brain.mjs';
import { mintSessionCookie } from '../src/lib/sessions.js';

test('workerd runs Microsoft consent and Outlook cron against synthetic Graph and native D1', { timeout: 180_000 }, async t => {
  const origin = 'https://fixture.workers.dev';
  const prefix = '/api/oauth/microsoft';
  const tenant = '11111111-1111-4111-8111-111111111111';
  const client = '22222222-2222-4222-8222-222222222222';
  const bindings = { STORAGE:'d1', ADMIN_KEY:'fixture-admin', SESSION_SIGNING_KEY:'fixture-session-signing-key-0123456789',
    CLOUD_MICROSOFT_ENABLED:'1', MICROSOFT_OAUTH_OBSERVABILITY_REVIEWED:'1', MICROSOFT_TENANT_ID:tenant,
    MICROSOFT_CLIENT_ID:client, MICROSOFT_CLIENT_SECRET:'fixture-secret', MICROSOFT_TOKEN_SEAL_KEY:Buffer.alloc(32, 7).toString('base64'),
    MICROSOFT_OAUTH_REDIRECT_URI:origin+prefix+'/callback' };
  const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));
  const bundle = await build({ entryPoints:[entry], bundle:true, write:false, format:'esm', platform:'browser', target:'es2022', keepNames:true });
  const folders = ['inbox', 'sentitems', 'archive'];
  const reads = new Set();
  let exchanges = 0, revoked = false, rejected = 0, unexpected = 0;
  const mf = new Miniflare(convertV4MiniflareOptions({ modules:true, script:bundle.outputFiles[0].text, cf:false,
    host:'127.0.0.1', port:0, compatibilityDate:'2026-01-01', d1Databases:['DB'], bindings, outboundService: async request => {
      const url = new URL(request.url);
      if (url.href === `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`) {
        exchanges++;
        assert.equal(request.method,'POST');
        return Response.json({ access_token:'fixture-access', refresh_token:'fixture-refresh', expires_in:3600,
          token_type:'Bearer', scope:'User.Read Mail.Read' });
      }
      assert.equal(url.origin, 'https://graph.microsoft.com');
      assert.equal(request.headers.get('Authorization'), 'Bearer fixture-access');
      if (url.pathname === '/v1.0/me') return Response.json({ id:'fixture-mailbox' });
      if (revoked) {
        rejected++;
        return new Response('{}', { status:401, headers:{ 'WWW-Authenticate':'Bearer error="insufficient_claims", claims="fixture"' } });
      }
      const folder = folders.find(name => url.pathname === `/v1.0/me/mailFolders/${name}`);
      if (folder) return Response.json({ id:`id-${folder}` });
      const delta = folders.find(name => url.pathname === `/v1.0/me/mailFolders/id-${name}/messages/delta`);
      if (delta) {
        reads.add(delta);
        return Response.json({ value:[{ id:`message-${delta}` }], '@odata.deltaLink':`${url.origin}${url.pathname}?$deltatoken=saved` });
      }
      if (folders.some(name => url.pathname === `/v1.0/me/messages/message-${name}/attachments`)) {
        assert.equal(url.searchParams.get('$select'), 'id,name,contentType,size,isInline');
        return Response.json({ value:[] });
      }
      const message = folders.find(name => url.pathname === `/v1.0/me/messages/message-${name}`);
      if (message) return Response.json({ id:`message-${message}`, subject:'Synthetic mail',
        body:{ contentType:'text', content:`Synthetic message in ${message}.` }, receivedDateTime:'2026-12-04T09:30:00Z' });
      unexpected++;
      return new Response(null, { status:404 });
    } }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const migrations = new URL('../../migrations/d1/', import.meta.url);
  const files = readdirSync(migrations).filter(file => file.endsWith('.sql')).sort();
  for (const file of files) {
    const statements = splitStatements(readFileSync(new URL(file,migrations),'utf8'));
    if (statements.length) await db.batch(statements.map(sql => db.prepare(sql)));
  }
  await db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,ring) VALUES(1,'fixture','0.0.0-test',?,0,'2026-12-04','test')").bind(Number.parseInt(files.at(-1),10)).run();
  await db.prepare("INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,nickname,created_at) VALUES('runtime-owner','{}',-7,0,'Fixture',1)").run();
  const cookie = (await mintSessionCookie(bindings,1,{ grantId:null, credentialId:'runtime-owner' })).split(';')[0];
  const owner = { Cookie:cookie, 'X-Brain-App':'1', Origin:origin };
  const call = (path, method='GET') => mf.dispatchFetch(origin+prefix+path,{ method, headers:owner });
  const start = await call('/start','POST');
  assert.equal(start.status,200);
  const state = new URL((await start.json()).authorization_url).searchParams.get('state');
  const returned = await mf.dispatchFetch(`${origin}${prefix}/callback?state=${state}&code=fixture-code`, {
    redirect:'manual', headers:{ Cookie:start.headers.get('Set-Cookie').split(';')[0] } });
  assert.equal(returned.status,303);
  assert.equal(exchanges,1);
  assert.equal((await call('/enroll','POST')).status,200);
  const worker = await mf.getWorker();
  const tick = async () => assert.equal((await worker.scheduled({ cron:'* * * * *' })).outcome,'ok');
  const progress = () => db.prepare("SELECT cursor,last_success_at,next_cloud_at FROM refresh_sources WHERE source='outlook'").first();
  await tick();
  assert.equal((await progress()).last_success_at,null,'a bounded partial pass must stay incomplete');
  await tick();
  const done = await progress();
  assert.deepEqual([...reads].sort(),[...folders].sort());
  assert.equal(JSON.parse(done.cursor).links.filter(Boolean).length,3);
  assert.ok(done.last_success_at && done.next_cloud_at-done.last_success_at >= 86400000);
  const documents = () => db.prepare("SELECT source_id FROM documents WHERE source='outlook' ORDER BY source_id").all();
  assert.deepEqual((await documents()).results.map(row=>row.source_id),folders.map(name=>`outlook:message:message-${name}`).sort());
  assert.ok((await db.prepare('SELECT COUNT(*) AS n FROM vector_outbox').first()).n >= 3);
  const success = (await (await call('/status')).json()).cloud_sync;
  assert.equal(success.last_success_at,new Date(done.last_success_at).toISOString());
  const sourcesResponse = await mf.dispatchFetch(origin+'/api/app/system',{
    method:'POST', headers:{...owner,'Content-Type':'application/json'}, body:'{}' });
  assert.equal(sourcesResponse.status,200,'owner session can read Sources');
  const sourceStatus = await sourcesResponse.json();
  assert.ok(Array.isArray(sourceStatus.sources),`Sources must be readable, unavailable: ${sourceStatus.unavailable}`);
  const outlook = sourceStatus.sources.find(source=>source.kind==='microsoft');
  assert.equal(outlook.cloud_checks.length,1);
  assert.deepEqual(outlook.cloud_checks[0].check,success);
  assert.match(outlook.cloud_checks[0].line,/^Synced in the cloud: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
  await tick();
  assert.deepEqual(await progress(),done,'a repeat cron inside the cadence must not reingest mail');
  revoked = true;
  await db.prepare("UPDATE refresh_sources SET next_cloud_at=0 WHERE source='outlook'").run();
  await tick();
  assert.equal(rejected,1);
  const failure = await (await call('/status')).json();
  assert.match(failure.message,/Reconnect Microsoft/);
  assert.equal(failure.cloud_sync.code,'needs_reconnect');
  assert.equal(failure.cloud_sync.last_success_at,success.last_success_at);
  const help = await (await mf.dispatchFetch(origin+'/api/admin/brain/freshness',{headers:{ 'X-Admin-Key':bindings.ADMIN_KEY }})).json();
  assert.deepEqual(help.help_diagnostics.cloud_connections,[failure.cloud_sync]);
  assert.equal((await progress()).cursor,done.cursor);
  assert.equal((await documents()).results.length,3);
  assert.equal(unexpected,0);
});
