import {test} from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { handleSupportAccess, SUPPORT_COOKIE } from '../src/lib/support-access.js';
import { randomToken } from '../src/lib/auth-store.js';
globalThis.fetch = () => { throw Error('offline'); };
const fail = () => { throw Error('fixture-private-detail'); };
async function denied(response,status=503) {
  assert.equal(response.status,status);
  assert.equal(response.headers.has('Set-Cookie'),false);
  assert.doesNotMatch(await response.text(),/fixture-private-detail|signed_in|enrolled/);
}
test('audit random failure before dispatch returns a fixed private error',async t=>{
  const random=t.mock.method(crypto,'randomUUID',fail);
  const result=await worker.fetch(new Request('https://fixture.invalid/app'),{AUDIT_ENABLED:'1'},{});
  assert.equal(random.mock.callCount(),1);
  assert.equal(result.headers.get('X-Content-Type-Options'),'nosniff');
  assert.match(result.headers.get('Cache-Control'),/no-store/);
  await denied(result,500);
});
for (const [path,kind] of [['register/options','digest'],['register/verify','digest'],['login/options','getRandomValues'],['login/verify','digest']]) {
  test('technician '+path+' denies '+kind+' failure',async t=>{
    const url=new URL('https://fixture.invalid/api/support/auth/'+path);
    const env={DB:{prepare(){return {bind(){return this;},first(){return null;}};}},SESSION_SIGNING_KEY:randomToken()};
    const complete=Buffer.from(JSON.stringify({challenge:'fixture'})).toString('base64url');
    const req=new Request(url,{method:'POST',headers:{'X-Brain-Support':'1'},body:JSON.stringify({code:'fixture',clientDataJSON:complete})});
    const mock=t.mock.method(kind==='digest'?crypto.subtle:crypto,kind,fail);
    await denied(await handleSupportAccess(env,req,url,url.pathname));
    assert.ok(mock.mock.callCount()>0);
  });
}
import {generateQuickBooksCallbackKeyPair,encryptQuickBooksCallback,decryptQuickBooksCallback} from '../src/lib/quickbooks-callback-crypto.js';
import {encryptAccessReference,decryptAccessReference} from '../src/lib/bank-feed.js';
test('technician protected status stops on cookie HMAC failure',async t=>{
  const url=new URL('https://fixture.invalid/api/support/system');
  const env={DB:{},SESSION_SIGNING_KEY:randomToken()};
  t.mock.method(Date,'now',()=>Date.UTC(2026,11,15));
  const cookie=['v2',Date.now()+10000,'ss_fixture',Date.now(),randomToken()].join('.');
  const req=new Request(url,{method:'POST',headers:{'X-Brain-Support':'1',Cookie:SUPPORT_COOKIE+'='+cookie},body:'{}'});
  const mock=t.mock.method(crypto.subtle,'sign',fail);
  await denied(await handleSupportAccess(env,req,url,url.pathname));
  assert.equal(mock.mock.callCount(),1);
});
test('bank reference open failure returns no reference',async t=>{
  const env={BANK_FEED_WRAPPING_KEY_V2:'v2.'+randomToken()};
  const stored=await encryptAccessReference(env,'fixture');
  assert.equal(await decryptAccessReference(env,stored),'fixture');
  const mock=t.mock.method(crypto.subtle,'decrypt',fail);
  await assert.rejects(decryptAccessReference(env,stored),{code:'BANK_ACCESS_REFERENCE_UNREADABLE'});
  assert.equal(mock.mock.callCount(),1);
});
test('callback decrypt failure returns a fixed error',async t=>{
  const {privateKey,publicJwk}=await generateQuickBooksCallbackKeyPair();
  const binding={source:'fixture',environment:'sandbox',created_at:1,expires_at:100,
    intent_fingerprint:'0'.repeat(64),client_id_fingerprint:'1'.repeat(64)};
  const envelope=await encryptQuickBooksCallback({binding,recipientPublicJwk:publicJwk,realmId:'fixture',authorizationCode:randomToken()});
  const mock=t.mock.method(crypto.subtle,'decrypt',fail);
  await assert.rejects(decryptQuickBooksCallback({envelope,privateKey}),{code:'quickbooks_callback_decryption_failed'});
  assert.equal(mock.mock.callCount(),1);
});

import { safeFeedError } from '../src/lib/bank-feed.js';
import { drainZoomDeliveries } from '../src/lib/zoom.js';
import { registerHooks } from 'node:module';

test('bank failure text hides native diagnostics and retains provider guidance', () => {
  assert.match(safeFeedError({code:'INVALID_API_KEYS'}), /INVALID_API_KEYS/);
  for (const name of ['OperationError', 'DataError', 'InvalidAccessError', 'NotSupportedError',
    'QuotaExceededError', 'TypeMismatchError', 'SyntaxError', 'TypeError']) {
    const fault = Object.assign(new Error('Decryption failed'), { name, code:'private_code' });
    assert.equal(safeFeedError(fault), 'the bank feed could not be reached: the step did not finish');
  }
  assert.doesNotMatch(safeFeedError(new Error('Decryption failed')), /Decryption/);
});

test('Zoom settlement records a fixed failure code when a digest rejects', async t => {
  const settlements = [], logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const digest = t.mock.method(crypto.subtle, 'digest', async () => {
    throw new DOMException('Decryption failed', 'OperationError');
  });
  const env = { ZOOM_ACCOUNT_ID: randomToken(), ZOOM_CLIENT_ID: randomToken(), ZOOM_CLIENT_SECRET: randomToken() };
  const result = await drainZoomDeliveries(env, {
    deliveryStore: {
      claim: async () => [{ recording_uuid: 'synthetic' }],
      finish: async (_env, _row, settlement) => settlements.push(settlement),
    },
    now: () => Date.UTC(2026,11,15),
    fetchImpl: async () => Response.json({access_token: randomToken()}),
    ensureSourceKind: async () => crypto.subtle.digest('SHA-256', new Uint8Array()),
  });
  assert.equal(digest.mock.callCount(), 1);
  assert.equal(result.claimed, 1);
  assert.equal(settlements.length, 1);
  assert.equal(settlements[0].errorCode, 'processing_error');
  assert.doesNotMatch(JSON.stringify({logs,settlements}), /OperationError|Decryption failed/);
});

test('a routed OCR digest failure has a private response before the model or receipt', async t => {
  const key = randomToken();
  let writes = 0;
  const digest = t.mock.method(crypto.subtle, 'digest', async () => { throw new Error('private digest detail'); });
  const result = await worker.fetch(new Request('https://fixture.invalid/api/admin/brain/ocr', {
    method: 'POST', headers: { 'X-Admin-Key': key, 'Content-Type':'application/json' },
    body: JSON.stringify({image_base64:'YQ==',prompt:'fixture'}),
  }), { ADMIN_KEY:key, OCR_ENABLED:'1', DB:{prepare(){writes++;fail();}} }, {});
  assert.equal(digest.mock.callCount(), 1);
  assert.equal(writes, 0);
  assert.equal(result.status, 500);
  assert.match(result.headers.get('Cache-Control'), /no-store/);
  assert.doesNotMatch(await result.text(), /private digest detail/);
});

test('attachment PDF failures retain the closed observation without parser exception names', async () => {
  const target = new URL('../src/vendor/gmail-unpdf.mjs', import.meta.url).href;
  let loaded = 0;
  const hook = registerHooks({resolve(specifier, context, next) {
    const resolved = next(specifier, context);
    if (resolved.url !== target) return resolved;
    loaded++;
    const source = 'export function extractText(){} export function getDocumentProxy(){throw new DOMException("private detail","OperationError")}';
    return { shortCircuit: true, url:'data:text/javascript,' + encodeURIComponent(source) };
  }});
  try {
    const { extractGmailAttachment } = await import('../src/lib/gmail-attachment-extract.js');
    const result = await extractGmailAttachment(new Uint8Array([1]), 'fixture.pdf');
    assert.equal(loaded, 1);
    assert.equal(result.text, null);
    assert.match(JSON.stringify(result.observation), /extraction_failed/);
    assert.doesNotMatch(JSON.stringify(result), /OperationError|private detail/);
  } finally { hook.deregister(); }
});

import { runPlaidFeedSlice } from '../src/lib/plaid-bank-feed.js';

test('bank catch-up scheduled by waitUntil settles a failed lease ID without starting a provider call', async t => {
  const now = Date.UTC(2026, 11, 15);
  t.mock.method(Date, 'now', () => now);
  const id = t.mock.method(crypto, 'randomUUID', fail);
  let reads = 0, calls = 0, batches = 0;
  const env = { DB: {
    prepare(sql) {
      return {
        bind() { return this; },
        all() {
          if (sql.includes('SELECT i.item_ref,i.refresh_owner')) return {results:[{item_ref:'fixture',refresh_owner:'cloud'}]};
          return {results:[]};
        },
        first() {
          if (sql.includes('hard_deadline_at')) return {hard_deadline_at:now / 1000 + 600};
          if (sql.includes('FROM bank_feed_items')) {
            reads++;
            return {item_ref:'fixture',refresh_owner:'cloud',status:'connected'};
          }
          return null;
        },
      };
    },
    batch() { batches++; fail(); },
  } };
  const job = runPlaidFeedSlice(env, {gapItemRef:'fixture', now:new Date(now).toISOString(),
    fetchImpl:async () => { calls++; fail(); }});
  const [result] = await Promise.allSettled([job]);
  assert.ok(reads > 0);
  assert.equal(id.mock.callCount(), 1);
  assert.equal(calls + batches, 0);
  assert.equal(result.status, 'fulfilled');
  assert.equal(result.value.items[0].code, 'PLAID_SYNC_LEASE_UNAVAILABLE');
  assert.equal(result.value.items[0].cursor_advanced, false);
  assert.doesNotMatch(JSON.stringify(result), /fixture-private-detail/);
});

import { vectorIdFor, metadataTokenFor } from '../src/lib/store-d1.js';

for (const token of [vectorIdFor, metadataTokenFor]) {
  test(token.name + ' drops a raw digest fault before it can be formatted by a caller', async t => {
    const long = 'x'.repeat(65);
    assert.match(await token(long), /^h:[a-f0-9]{60}$/);
    const digest = t.mock.method(crypto.subtle, 'digest', async () => {
      throw new DOMException('fixture-private-detail', 'OperationError');
    });
    assert.equal(await token('short'), 'short');
    assert.equal(digest.mock.callCount(), 0);
    const [result] = await Promise.allSettled([token(long)]);
    assert.equal(digest.mock.callCount(), 1);
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.message, 'The step did not finish');
    assert.equal(result.reason.name, 'Error');
    assert.equal(result.reason.cause, undefined);
  });
}
