import test from 'node:test';
import assert from 'node:assert/strict';
import { startSignInHandoff } from '../operations/desktop-browser.mjs';
import { createTokenProvider } from '../connectors/google-auth.mjs';
import { PROVIDER_AUTH_CODES, providerResponseAuthCode, providerAuthCode } from '../worker/src/lib/provider-signin.js';
import { providerAccessToken, saveProviderCredentials, exchangeProviderAuthorizationCode } from '../connectors/provider-oauth.mjs';
import { RECOVERY_DURABLE_TABLES, RECOVERY_EXPORT_TABLES, recoveryExportTables } from '../operations/cloudflare-recovery-adapter.mjs';
import { runProviderConnector } from '../connectors/provider-runtime.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crashFixtureStorage } from './helpers/provider-crash-storage.mjs';

globalThis.fetch = () => assert.fail('unexpected network');

test('the new durable sign-in history participates in backup and deletion inventory',()=>{
  assert.ok(RECOVERY_DURABLE_TABLES.length>100,'the real recovery inventory was loaded');
  assert.ok(RECOVERY_DURABLE_TABLES.includes('provider_signin_attempts'));
  assert.ok(RECOVERY_EXPORT_TABLES.includes('provider_signin_attempts'));
  const before = recoveryExportTables([{version:91}]);
  const after = recoveryExportTables([{version:92}]);
  assert.ok(RECOVERY_DURABLE_TABLES.includes('refresh_progress'), 'the source progress table remains in durable deletion inventory');
  assert.equal(before.includes('refresh_progress'),false,'live refresh authority rebuilds empty during recovery');
  assert.equal(before.includes('provider_signin_attempts'),false);
  assert.equal(after.includes('refresh_progress'),false,'schema 92 also retains the live-authority exclusion');
  assert.ok(after.includes('provider_signin_attempts'));

});

test('a provider rejection retains its closed code through the real Google refresh', async () => {
  let calls = 0;
  const token = createTokenProvider({ clientId: 'synthetic', refreshToken: 'synthetic', fetchImpl: async () => {
    calls++; return Response.json({ error: 'invalid_grant', error_description: 'synthetic private detail' }, { status: 400 });
  } });
  await assert.rejects(token(), e => e.providerAuthCode === 'invalid_grant');
  assert.equal(calls, 1, 'the provider response was reached exactly once');
});

test('provider codes are closed and network, permissions and client configuration do not become expired grants',()=>{
  let checked=0;
  for(const [provider,codes] of Object.entries(PROVIDER_AUTH_CODES)) for(const code of codes) {
    checked++;
    const data=code.startsWith('AADSTS')?{error_codes:[Number(code.slice(6))]}:{error:code};
    assert.equal(providerResponseAuthCode(provider,data,400),code);
    for(const status of [429,500,503]) assert.equal(providerResponseAuthCode(provider,data,status),null);
  }
  assert.ok(checked>10,'the closed provider-code decision table was exercised');
  for(const data of [{error:'invalid_client'},{error:'access_denied'},{error_description:'AADSTS65001 private text'},
    {error_codes:['65001']},{error:'http_401'},{error:{code:'private@example.invalid'}}]) {
    assert.equal(providerResponseAuthCode('microsoft',data,403),null);
  }
});

test('a provider outage cannot masquerade as invalid consent through a real token exchange',async()=>{
  let calls=0;
  await assert.rejects(exchangeProviderAuthorizationCode('microsoft',{
    clientId:'synthetic',code:'synthetic',verifier:'synthetic',fetchImpl:async()=>{
      calls++;return Response.json({error:'invalid_grant'},{status:503});
    }}),e=>providerAuthCode(e,'microsoft')===null);
  assert.equal(calls,1,'the typed provider error boundary was exercised');
});

test('Microsoft structured consent codes survive token exchange, durable custody and the real receipt runtime',async t=>{
  const home=mkdtempSync(join(tmpdir(),'brain-qbo-oauth-hardening-signin-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const storage=crashFixtureStorage(home,'microsoft-signin');
  const now=Date.parse('2026-12-05T12:00:00.000Z');
  saveProviderCredentials('microsoft',{access_token:'synthetic',refresh_token:'synthetic',client_id:'synthetic',
    expires_at:now-1000,scopes:['Calendars.Read'],provider_metadata:{}},storage);
  let tokenCalls=0;
  const fetchImpl=async()=>{tokenCalls++;return Response.json({error:'invalid_grant',error_codes:[65001],
    error_description:'synthetic private provider detail'}, {status:400});};
  const receipts=[];
  const run=()=>runProviderConnector({provider:'microsoft',source:'fixture',kind:'microsoft',configurationFingerprint:'synthetic',
    base:'https://brain.invalid',adminKey:'synthetic-unused',runId:'attempt_'+receipts.length,now:()=>new Date(now),
    resolveAccess:()=>providerAccessToken('microsoft',{storage,fetchImpl,now}),loadState:async()=>({}),
    saveState:async()=>assert.fail('auth failure cannot save a cursor'),sync:async()=>assert.fail('auth failed before provider data read'),
    postReceipt:async(_base,_key,body)=>{receipts.push(body);},sendBatch:async()=>assert.fail('no document write')});
  for(let n=0;n<2;n++)await assert.rejects(run(),e=>e.providerAuthCode==='AADSTS65001');
  assert.equal(tokenCalls,1,'the second attempt reads the known failure without replaying a rotating grant');
  assert.equal(receipts.filter(r=>r.status==='error'&&r.provider_auth_code==='AADSTS65001').length,2);
  assert.doesNotMatch(JSON.stringify(receipts),/private provider detail/);
});

test('an accepted or stalled browser handoff displays the usable link within ten seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const launch of [() => true, () => new Promise(() => {})]) {
    const lines = []; let launched = 0;
    const stop = startSignInHandoff('https://example.invalid/authorize?state=synthetic', {
      open: true, timeoutMs: 300_000, launch: () => { launched++; return launch(); },
      write: line => lines.push(line), copy: () => false, onFailure: () => assert.fail('premature failure'),
    });
    t.mock.timers.tick(10_000);
    assert.equal(launched, 1, 'the handoff decision was reached');
    assert.match(lines.join('\n'), /https:\/\/example.invalid\/authorize\?state=synthetic/);
    stop();
  }
});
