import { test, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createProductFixture } from './product-contract-fixture.mjs';
import { makeCredential, clientData, attestationObject, signAssertion } from './webauthn-fixtures.mjs';
import { validateConnectorToken } from '../src/lib/oauth.js';
import { verifyAuditChain, auditCheckpoint } from '../src/lib/security-audit.js';
const ORIGIN = 'https://brain.invalid', NOW = Date.parse('2026-12-01T11:00:00Z');
const hash = s => createHash('sha256').update(s).digest('hex');
let time = NOW, network = 0, originalFetch;
before(() => { mock.method(Date, 'now', () => time); originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { network++; throw Error('offline only'); }; });
after(() => { globalThis.fetch = originalFetch; mock.restoreAll(); assert.equal(network, 0); });
async function setup() {
  time = NOW;
  const f = await createProductFixture();
  f.sqlite.function('julianday', _value => time / 86400000 + 2440587.5);
  Object.assign(f.env, { AUDIT_ENABLED: '1', AUDIT_SIGNING_KEY: randomBytes(32).toString('hex'),
    AUDIT_LOG_ID: crypto.randomUUID(), AUDIT_KEY_ID: crypto.randomUUID(), AUDIT_CLOCK: () => time });
  f.raw('INSERT INTO owner_mail_addresses VALUES (?, ?, ?, 1, ?)', 'a'.repeat(64), 'b'.repeat(64), 'owner@example.invalid', time);
  f.oldOwner = await f.ownerHeaders();
  f.issue = async () => {
    const { recoveryAuthorization } = await import('../../operations/passkey-recovery.mjs');
    const marker = f.first('SELECT instance FROM ingest_removal_generation WHERE id=1');
    const generation = f.first('SELECT session_generation FROM install_state WHERE id=1').session_generation;
    const authorization = recoveryAuthorization({ installation: marker.instance, origin: ORIGIN, generation, now: time });
    const s = authorization.statement;
    const result = await f.DB.prepare(s.sql).bind(...s.params).run();
    assert.equal(result.meta.changes, 1, 'verified control-plane issuance reaches real SQL');
    return authorization;
  };
  f.payload = async a => {
    const credential = await makeCredential({ rpId: 'brain.invalid' });
    return { credential, ceremony: a.ceremony, clientDataJSON: clientData('webauthn.create', a.challenge, ORIGIN),
      attestationObject: attestationObject(credential.authData) };
  };
  f.complete = p => f.post('/auth/recovery/complete', p, { Origin: ORIGIN, 'X-Brain-App': '1' });
  return f;
}
test('recovery route rejects absent proof even with admin authority', async () => {
  const f = await setup(); try {
    const before = f.seen.sql.length;
    const response = await f.post('/auth/recovery/options', {}, { Origin: ORIGIN, 'X-Brain-App': '1', Authorization: 'Bearer fixture-admin-key' });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'recovery_ceremony_invalid');
    assert.ok(f.seen.sql.slice(before).some(s => /owner_recovery_ceremonies/.test(s)), 'ceremony authority decision reached');
  } finally { f.close(); }
});
test('replacement revokes old keys, cookies and OAuth authority and queues both snapshots with a verifiable audit', async () => {
  const f = await setup(); try {
    const token = randomBytes(32).toString('base64url');
    f.raw("INSERT INTO oauth_clients(client_id,client_name,redirect_uris,created_at) VALUES ('reader','Reader','[]',?)", time);
    f.raw("INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at) VALUES (?,'reader','librarian',1,?,?)", hash(token), time, time + 60000);
    assert.ok(await validateConnectorToken(new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + token } }), f.env));
    const a = await f.issue(), p = await f.payload(a);
    f.raw("INSERT INTO auth_challenges VALUES ('pending','login',?,NULL)", time + 10000);
    f.raw("INSERT INTO enrollment_codes(code_hash,expires_at) VALUES ('pending',?)", time + 10000);
    const before = f.seen.sql.length;
    const response = await f.complete(p);
    assert.equal(response.status, 200);
    assert.ok(f.seen.sql.slice(before).some(s => /INSERT INTO owner_recovery_commits/.test(s)), 'completion CAS reached');
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 2);
    assert.equal(f.rows('SELECT * FROM owner_passkeys').length, 1);
    assert.equal(f.first('SELECT credential_id FROM owner_passkeys').credential_id, p.credential.credentialId);
    assert.equal((await f.post('/api/app/signout-all', {}, f.oldOwner)).status, 401);
    assert.equal(await validateConnectorToken(new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + token } }), f.env), false);
    for (const table of ['auth_challenges','enrollment_codes','oauth_codes','oauth_consents','oauth_refresh_tokens','owner_recovery_ceremonies'])
      assert.equal(f.first(`SELECT count(*) n FROM ${table}`).n, 0);
    const recipients = f.rows('SELECT address,state,receipt_id FROM owner_mail_outbox ORDER BY recipient_slot');
    assert.deepEqual(recipients.map(r => r.address), ['owner@example.invalid','help@financialbrain.ai']);
    assert.ok(recipients.every(r => r.state === 'pending'));
    assert.equal(recipients[0].receipt_id, recipients[1].receipt_id);
    const cp = await auditCheckpoint(f.env);
    assert.equal((await verifyAuditChain(f.env, f.rows('SELECT * FROM security_audit_events ORDER BY sequence'), cp)).ok, true);
    const receipt = f.first('SELECT * FROM owner_mail_receipts');
    const receiptCp = JSON.parse(receipt.checkpoint_json);
    assert.equal(receiptCp.hash, f.first('SELECT event_hash FROM security_audit_events WHERE sequence=?', receiptCp.sequence).event_hash);
    assert.equal((await verifyAuditChain(f.env, f.rows('SELECT * FROM security_audit_events WHERE sequence<=? ORDER BY sequence', receiptCp.sequence), receiptCp)).ok, true);
    assert.equal(JSON.parse(receipt.payload_json).events[0].kind, 'recovery');
    assert.equal((await f.complete(p)).status, 403, 'lost response retry cannot repeat recovery');
    const options = await (await f.post('/auth/login/options')).json();
    const signed = await signAssertion({ ...p.credential, challenge: options.challenge, origin: ORIGIN, rpId: 'brain.invalid', counter: 1 });
    assert.equal((await f.post('/auth/login/verify', { ...signed, credentialId: p.credential.credentialId })).status, 200, 'replacement can sign in through real router');
  } finally { f.close(); }
});
for (const fault of ['expired','generation','installation','origin','challenge','verification','replay']) test(`${fault} ceremony cannot replace credentials`, async () => {
  const f = await setup(); try {
    const a = await f.issue(), p = await f.payload(a);
    if (fault === 'expired') time += 300001;
    if (fault === 'generation') f.raw('UPDATE install_state SET session_generation=2');
    if (fault === 'installation') f.raw("UPDATE ingest_removal_generation SET instance=lower(hex(randomblob(16)))");
    if (fault === 'origin') p.clientDataJSON = clientData('webauthn.create', a.challenge, 'https://other.invalid');
    if (fault === 'challenge') p.clientDataJSON = clientData('webauthn.create', 'different', ORIGIN);
    if (fault === 'verification') p.attestationObject = 'invalid';
    if (fault === 'replay') assert.equal((await f.complete(p)).status, 200);
    const before = f.seen.sql.length;
    const response = await f.complete(p);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Passkey verification failed.', code: 'recovery_passkey_invalid' });
    assert.ok(f.seen.sql.slice(before).some(s => /owner_recovery_ceremonies/.test(s)), 'real ceremony decision reached');
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_commits').n, fault === 'replay' ? 1 : 0);
    if (fault !== 'replay') assert.ok(f.first("SELECT * FROM owner_passkeys WHERE credential_id='fixture-owner-passkey'"));
  } finally { f.close(); }
});
for (const pattern of [/INSERT INTO owner_mail_outbox/, /INSERT INTO owner_mail_events/, /UPDATE install_state SET session_generation/, /INSERT INTO security_audit_events/]) test(`atomic rollback on ${pattern.source}`, async () => {
  const f = await setup(); try {
    const a = await f.issue(), p = await f.payload(a), before = f.seen.sql.length;
    f.control.failOn = pattern;
    assert.equal((await f.complete(p)).status, 503);
    assert.ok(f.seen.sql.slice(before).some(s => pattern.test(s)), 'injected persistence fault reached');
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_ceremonies').n, 1);
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_commits').n, 0);
    assert.equal(f.first('SELECT count(*) n FROM owner_mail_outbox').n, 0);
    assert.equal(f.first('SELECT count(*) n FROM security_audit_events').n, 0);
    f.control.failOn = null;
    assert.equal((await f.complete(p)).status, 200, 'same ceremony remains usable after rollback');
  } finally { f.close(); }
});
test('concurrent completions choose one replacement and one pair of notices', async () => {
  const f = await setup(); try {
    const a = await f.issue(), b = await f.issue();
    const results = await Promise.all([f.complete(await f.payload(a)), f.complete(await f.payload(b))]);
    assert.deepEqual(results.map(r => r.status).sort(), [200,403]);
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_commits').n, 1);
    assert.equal(f.first('SELECT count(*) n FROM owner_mail_outbox').n, 2);
  } finally { f.close(); }
});
test('cancellation and failed authenticator leave the old owner access intact', async () => {
  const f = await setup(); try {
    const a = await f.issue();
    const opts = await f.post('/auth/recovery/options', { ceremony: a.ceremony }, { Origin: ORIGIN, 'X-Brain-App': '1' });
    assert.equal(opts.status, 200);
    assert.equal((await opts.json()).challenge, a.challenge);
    assert.equal((await f.complete({ ceremony: a.ceremony, attestationObject: 'invalid' })).status, 403);
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_ceremonies').n, 1);
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
    assert.equal(f.first('SELECT count(*) n FROM owner_mail_outbox').n, 0);
  } finally { f.close(); }
});
test('no raw ceremony capability or retained recovery code is stored', async () => {
  const f = await setup(); try {
    const a = await f.issue();
    const stored = JSON.stringify(f.rows('SELECT * FROM owner_recovery_ceremonies'));
    assert.equal(stored.includes(a.ceremony), false);
    assert.equal(f.rows("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%recovery%code%'").length, 0);
    const page = await f.worker.fetch(new Request(ORIGIN + '/auth/recovery'), f.env);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Create replacement passkey/);
  } finally { f.close(); }
});

test('failure on second recipient rolls back first recipient, audit and replacement', async () => {
  const f = await setup(); try {
    const a = await f.issue(), p = await f.payload(a);
    f.sqlite.exec("CREATE TRIGGER fail_second BEFORE INSERT ON owner_mail_outbox WHEN NEW.recipient_slot=1 BEGIN SELECT RAISE(ABORT,'fixture_second_recipient_failure'); END;");
    const before = f.seen.sql.length;
    assert.equal((await f.complete(p)).status, 503);
    assert.equal(f.seen.sql.slice(before).filter(s => /INSERT INTO owner_mail_outbox/.test(s)).length, 2, 'both recipient writes reached');
    assert.equal(f.first('SELECT count(*) n FROM owner_mail_outbox').n, 0);
    assert.equal(f.first('SELECT count(*) n FROM security_audit_events').n, 0);
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
    f.sqlite.exec('DROP TRIGGER fail_second');
    assert.equal((await f.complete(p)).status, 200);
  } finally { f.close(); }
});

test('pending ordinary enrollment cannot commit a key after recovery', async () => {
  const f = await setup(); let release;
  try {
    const options = await (await f.post('/auth/register/options', {}, f.oldOwner)).json();
    const credential = await makeCredential({ rpId: 'brain.invalid' });
    const payload = { clientDataJSON: clientData('webauthn.create', options.challenge, ORIGIN), attestationObject: attestationObject(credential.authData) };
    const original = f.DB.batch.bind(f.DB); let reached;
    const ready = new Promise(r => { reached=r; }), hold = new Promise(r => { release=r; });
    f.DB.batch = async statements => {
      if (statements.some(s => /INSERT INTO owner_passkeys/.test(s.sql)) && !statements.some(s => /owner_recovery_commits/.test(s.sql))) { reached(); await hold; }
      return original(statements);
    };
    const enrolling = f.post('/auth/register/verify', payload, f.oldOwner);
    await ready;
    const a = await f.issue(); assert.equal((await f.complete(await f.payload(a))).status, 200);
    release(); const result = await enrolling;
    assert.equal(result.status, 503, 'old-generation enrollment is denied at final storage');
    assert.equal(f.first('SELECT count(*) n FROM owner_passkeys').n, 1);
    assert.equal(f.first('SELECT * FROM owner_passkeys WHERE credential_id=?', credential.credentialId), null);
    assert.equal(f.first("SELECT count(*) n FROM security_audit_events WHERE json_extract(event_json,'$.action')='passkey_store'").n, 0,
      'a denied stale enrollment must not record a committed passkey store');
    assert.equal(f.first("SELECT count(*) n FROM owner_activity_events WHERE event_type='passkey_added'").n, 0);
  } finally { release?.(); f.close(); }
});

test('native recovery checkpoint authenticates recipients and replacement binding', async () => {
  const f = await setup(); try {
    const a = await f.issue(); assert.equal((await f.complete(await f.payload(a))).status, 200);
    const receipt = f.first('SELECT * FROM owner_mail_receipts');
    const { verifyRecoveryMailCheckpoint } = await import('../src/lib/security-audit.js');
    const payload = JSON.parse(receipt.payload_json), cp = JSON.parse(receipt.checkpoint_json);
    assert.equal(await verifyRecoveryMailCheckpoint(f.env, cp, payload), true);
    payload.binding.recipients[0] = 'other@example.invalid';
    const before = f.seen.sql.length;
    assert.equal(await verifyRecoveryMailCheckpoint(f.env, cp, payload), false, 'recipient tampering is rejected by authenticated binding');
    assert.ok(f.seen.sql.slice(before).some(s => /security_audit_events/.test(s)), 'native authenticated binding decision reached');
  } finally { f.close(); }
});

test('old passkey, OAuth code, refresh, access and consent are dead; renewed assistant access works', async () => {
  const f = await setup(); try {
    f.env.CONNECTOR_RENEWAL_PILOT = '1'; f.env.OAUTH_CLOCK = { now: () => time };
    let key = await makeCredential({ rpId: 'brain.invalid' });
    f.raw('INSERT INTO owner_passkeys(credential_id,public_key_jwk,alg,sign_count,created_at) VALUES (?,?,-7,0,?)',
      key.credentialId, JSON.stringify(await crypto.subtle.exportKey('jwk', key.pair.publicKey)), time);
    const oldKey = key;
    const login = async credential => {
      const opts = await (await f.post('/auth/login/options')).json();
      const response = await f.post('/auth/login/verify', { credentialId: credential.credentialId,
        ...await signAssertion({ ...credential, rpId: 'brain.invalid', challenge: opts.challenge, origin: ORIGIN,
          counter: (f.first('SELECT sign_count FROM owner_passkeys WHERE credential_id=?', credential.credentialId)?.sign_count || 0) + 1 }) });
      return response;
    };
    const signedIn = await login(key); assert.equal(signedIn.status, 200, 'real old passkey is live before recovery');
    let headers = { Cookie: signedIn.headers.get('Set-Cookie').split(';')[0], 'X-Brain-App': '1' };
    const callback = 'https://assistant.invalid/callback', resource = ORIGIN + '/mcp';
    const clientResponse = await f.post('/oauth/register', { client_name: 'Reader', redirect_uris: [callback] });
    assert.equal(clientResponse.status, 201); const client = (await clientResponse.json()).client_id;
    const page = async () => {
      const verifier = randomBytes(48).toString('base64url');
      const params = new URLSearchParams({ client_id: client, redirect_uri: callback, response_type: 'code',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource, scope: 'librarian offline_access' });
      const response = await f.worker.fetch(new Request(ORIGIN + '/oauth/authorize?' + params), f.env);
      assert.equal(response.status, 200);
      const literal = (await response.text()).match(/const q = ("(?:[^"\\]|\\.)*");/); assert.ok(literal, 'real consent page reached');
      return { verifier, query: new URLSearchParams(JSON.parse(literal[1])) };
    };
    const code = async () => {
      const p = await page();
      const opts = await f.post('/oauth/authorize/decision?' + p.query, { action: 'options' }, headers); assert.equal(opts.status, 200);
      const response = await f.post('/oauth/authorize/decision?' + p.query, { assertion: { credentialId: key.credentialId,
        ...await signAssertion({ ...key, rpId: 'brain.invalid', challenge: (await opts.json()).challenge, origin: ORIGIN,
          counter: f.first('SELECT sign_count FROM owner_passkeys WHERE credential_id=?', key.credentialId).sign_count + 1 }) } }, headers);
      assert.equal(response.status, 200);
      return { grant_type: 'authorization_code', client_id: client, redirect_uri: callback,
        code_verifier: p.verifier, resource, code: new URL((await response.json()).redirect).searchParams.get('code') };
    };
    const exchange = async payload => {
      const before = f.seen.sql.length, response = await f.post('/oauth/token', payload);
      assert.ok(f.seen.sql.slice(before).some(s => /oauth_codes|oauth_refresh_tokens/.test(s)), 'real token decision reached');
      return { response, body: await response.json() };
    };
    const issued = await exchange(await code()); assert.equal(issued.response.status, 200); assert.ok(issued.body.refresh_token);
    const renewed = await exchange({ grant_type: 'refresh_token', client_id: client, resource, refresh_token: issued.body.refresh_token });
    assert.equal(renewed.response.status, 200, 'real refresh works before recovery');
    const pendingCode = await code(), pendingConsent = await page();
    const a = await f.issue(), p = await f.payload(a); assert.equal((await f.complete(p)).status, 200);
    const before = f.seen.sql.length; assert.equal((await login(oldKey)).status, 403);
    assert.ok(f.seen.sql.slice(before).some(s => /owner_passkeys WHERE credential_id/.test(s)), 'old passkey lookup reached');
    assert.equal((await exchange(pendingCode)).response.status, 400);
    assert.equal((await exchange({ grant_type: 'refresh_token', client_id: client, resource, refresh_token: renewed.body.refresh_token })).response.status, 400);
    for (const token of [issued.body.access_token, renewed.body.access_token]) {
      const before = f.seen.sql.length;
      assert.equal(await validateConnectorToken(new Request(resource, { headers: { Authorization: 'Bearer ' + token } }), f.env), false);
      assert.ok(f.seen.sql.slice(before).some(s => /oauth_tokens/.test(s)), 'old access token decision reached');
    }
    key = p.credential; const newLogin = await login(key); assert.equal(newLogin.status, 200);
    headers = { Cookie: newLogin.headers.get('Set-Cookie').split(';')[0], 'X-Brain-App': '1' };
    const cancelled = await f.post('/oauth/authorize/decision?' + pendingConsent.query, { action: 'options' }, headers);
    assert.equal(cancelled.status, 409);
    assert.equal((await cancelled.json()).code, 'consent_already_decided');
    const fresh = await exchange(await code()); assert.equal(fresh.response.status, 200, 'new consent can restore assistant access');
    assert.ok(await validateConnectorToken(new Request(resource, { headers: { Authorization: 'Bearer ' + fresh.body.access_token } }), f.env));
  } finally { f.close(); }
});

test('expiry is decided at transaction execution after a delayed commit', async () => {
  const f = await setup(); try {
    // Anchor the database clock as well as JS. The runtime uses SQLite's clock
    // in the final CAS, rather than trusting an earlier handler timestamp.
    f.sqlite.function('julianday', _value => time / 86400000 + 2440587.5);
    const a = await f.issue(), p = await f.payload(a), original = f.DB.batch.bind(f.DB); let reached = 0;
    f.DB.batch = async statements => {
      if (statements.some(s => /INSERT INTO owner_recovery_commits/.test(s.sql))) { reached++; time += 300001; }
      return original(statements);
    };
    assert.equal((await f.complete(p)).status, 403);
    assert.equal(reached, 1, 'real recovery transaction delayed beyond its lifetime');
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_commits').n, 0);
    assert.equal(f.first('SELECT count(*) n FROM owner_mail_outbox').n, 0);
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
  } finally { f.close(); }
});

test('new recovery tables are inventoried but never portable authorization', async () => {
  const { RECOVERY_DURABLE_TABLES, V048_RECOVERY_DURABLE_TABLES, recoveryExportTables } = await import('../../operations/cloudflare-recovery-adapter.mjs');
  const tables = recoveryExportTables([{ version: 84 }]); assert.ok(tables.includes('documents'), 'nonempty export decision reached');
  for (const table of ['owner_recovery_ceremonies','owner_recovery_commits','owner_auth_epoch_guards']) {
    assert.ok(RECOVERY_DURABLE_TABLES.includes(table));
    assert.equal(tables.includes(table), false);
    assert.equal(V048_RECOVERY_DURABLE_TABLES.includes(table), false);
  }
});

test('recovery revokes preexisting grant bearer credentials too', async () => {
  const f = await setup(); try {
    const { resolvePrincipal } = await import('../src/lib/grants.js');
    const { findGrantByCredentialHash } = await import('../src/lib/auth-store.js');
    const token = randomBytes(32).toString('base64url');
    f.raw("INSERT INTO grants(grant_id,display_name,capabilities,created_at,created_by) VALUES ('gr_fixture','Fixture','[\"ask\"]',?,'owner')", time);
    f.raw("INSERT INTO grant_credentials(token_hash,grant_id,created_at) VALUES (?,'gr_fixture',?)", hash(token), time);
    const principal = () => resolvePrincipal(new Request(ORIGIN + '/api/ask', { headers: { 'X-Admin-Key': token } }), f.env,
      { lookupCredential: h => findGrantByCredentialHash(f.env, h) });
    assert.ok(await principal(), 'real grant credential is live before recovery');
    const a = await f.issue(); assert.equal((await f.complete(await f.payload(a))).status, 200);
    const before = f.seen.sql.length; assert.equal(await principal(), null);
    assert.ok(f.seen.sql.slice(before).some(s => /grant_credentials/.test(s)), 'grant authority decision reached');
  } finally { f.close(); }
});

for (const absent of ['audit','mailbox']) test(`missing ${absent} cannot lose owner access or either queued notice`, async () => {
  const f = await setup(); try {
    const a = await f.issue(), p = await f.payload(a);
    if (absent === 'audit') f.env.AUDIT_ENABLED = '0'; else f.raw('DELETE FROM owner_mail_addresses');
    const before = f.seen.sql.length; assert.equal((await f.complete(p)).status, 503);
    assert.ok(f.seen.sql.slice(before).some(s => /owner_mail_addresses/.test(s)), 'notification prerequisite decision reached');
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation, 1);
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_ceremonies').n, 1);
    assert.equal(f.first('SELECT count(*) n FROM owner_mail_outbox').n, 0);
  } finally { f.close(); }
});

test('the recovery page calls a link expired only when opening it was refused', async () => {
  const { RECOVERY_JS } = await import('../src/lib/passkey-recovery-page.js');
  const { runInNewContext } = await import('node:vm');
  const press = async refused => {
    const button = { disabled: false, addEventListener: (_type, run) => { button.run = run; } };
    const status = { textContent: '' }, asked = [], bytes = new Uint8Array([1, 2, 3]).buffer;
    runInNewContext(RECOVERY_JS, { URLSearchParams, Uint8Array, atob, btoa, crypto,
      history: { replaceState() {} }, location: { hash: '#ceremony=fixture', pathname: '/auth/recovery' },
      document: { getElementById: id => id === 'recover' ? button : status },
      navigator: { credentials: { create: async () => ({ response: { clientDataJSON: bytes, attestationObject: bytes } }) } },
      fetch: async path => { asked.push(path);
        return path === refused ? Response.json({ error: 'Passkey verification failed.' }, { status: 403 })
          : Response.json({ challenge: 'AAAA', rp: { id: 'brain.invalid', name: 'Fixture' } }); } });
    await button.run();
    assert.equal(button.disabled, refused === undefined, 'a refused step can be tried again');
    return { asked, text: status.textContent };
  };
  const steps = ['/auth/recovery/options', '/auth/recovery/complete'];
  const expired = await press(steps[0]);
  assert.deepEqual(expired.asked, [steps[0]]);
  assert.match(expired.text, /^This recovery has expired or was already completed\./);
  const refusedProof = await press(steps[1]);
  assert.deepEqual(refusedProof.asked, steps);
  assert.match(refusedProof.text, /^Recovery could not be confirmed\. Try signing in with the replacement passkey first\./);
  const done = await press();
  assert.deepEqual(done.asked, steps);
  assert.match(done.text, /^Recovery completed\./);
});

test('native delivery interface authenticates and renders both slots with an injected offline adapter', async () => {
  const f = await setup(); try {
    const a = await f.issue(); assert.equal((await f.complete(await f.payload(a))).status, 200);
    const { createOwnerMailOutbox } = await import('../src/lib/owner-mail-outbox.js');
    const { verifyRecoveryMailCheckpoint } = await import('../src/lib/security-audit.js');
    const messages = [], decisions = [];
    const outbox = createOwnerMailOutbox({ DB:f.DB, ownerHash:'a'.repeat(64), brainHash:'b'.repeat(64),
      verifyCheckpoint:async()=>false, verifyAddressProof:async()=>false, clock:()=>time,
      verifyRecoveryCheckpoint:(cp,payload)=>verifyRecoveryMailCheckpoint(f.env,cp,payload), observeDecision:name=>decisions.push(name) });
    assert.equal(f.first("SELECT count(*) n FROM owner_mail_outbox WHERE state='pending'").n, 2);
    assert.equal((await outbox.drain({ limit:2, send:async message=>{ messages.push(message); return {status:'delivered'}; } })).attempted, 2);
    assert.deepEqual(messages.map(m=>m.to), ['owner@example.invalid','help@financialbrain.ai']);
    assert.equal(new Set(messages.map(m=>m.idempotencyKey)).size, 2);
    assert.ok(messages.every(m=>m.text.includes('Owner passkey recovery completed.')));
    assert.equal(decisions.filter(d=>d==='recovery_checkpoint_binding').length, 2, 'both authenticated snapshot decisions reached');
  } finally { f.close(); }
});

test('ordinary same-generation enrollment still commits a verified key and a usable cookie', async () => {
  const f = await setup(); try {
    const options = await (await f.post('/auth/register/options', {}, f.oldOwner)).json();
    const credential = await makeCredential({ rpId:'brain.invalid' });
    const response = await f.post('/auth/register/verify', {
      clientDataJSON:clientData('webauthn.create',options.challenge,ORIGIN), attestationObject:attestationObject(credential.authData),
    }, f.oldOwner);
    assert.equal(response.status, 200);
    assert.ok(f.first('SELECT * FROM owner_passkeys WHERE credential_id=?', credential.credentialId));
    assert.equal(f.first("SELECT count(*) n FROM security_audit_events WHERE json_extract(event_json,'$.action')='passkey_store'").n, 1);
    const { validateOwnerSession } = await import('../src/lib/owner-auth.js');
    assert.equal(await validateOwnerSession(new Request(ORIGIN+'/api/app/devices', {headers:{'X-Brain-App':'1',Cookie:response.headers.get('Set-Cookie').split(';')[0]}}), f.env), true);
  } finally { f.close(); }
});

test('an old owner request cannot issue a support invitation after recovery', async () => {
  const f = await setup(); let release;
  try {
    assert.equal((await f.post('/api/app/support-access/create', { request_id:'support-fresh-control-0001', technician_label:'Fixture', duration_minutes:30 }, f.oldOwner)).status, 200);
    assert.equal(f.first('SELECT count(*) n FROM support_enrollment_codes').n, 1, 'fresh issuance control reached');
    const original = f.DB.batch.bind(f.DB); let reached;
    const ready = new Promise(r=>{reached=r;}), hold = new Promise(r=>{release=r;});
    f.DB.batch = async statements => {
      if (statements.some(s=>/INSERT INTO support_sessions/.test(s.sql))) { reached(); await hold; }
      return original(statements);
    };
    const pending = f.post('/api/app/support-access/create', { request_id:'recovery-support-race-0001', technician_label:'Fixture', duration_minutes:30 }, f.oldOwner);
    await ready;
    const a = await f.issue(), replacement = await f.payload(a); assert.equal((await f.complete(replacement)).status, 200);
    release(); const response = await pending;
    assert.equal(response.status, 503, 'pre-recovery authority cannot mint a post-recovery invite');
    assert.equal(f.first('SELECT count(*) n FROM support_sessions WHERE revoked_at IS NULL').n, 0);
    assert.equal(f.first('SELECT count(*) n FROM support_enrollment_codes').n, 0);
    assert.equal(f.first('SELECT count(*) n FROM owner_auth_epoch_guards').n, 0);
    const cookie = await f.mintSessionCookie(f.env, 2, { credentialId:replacement.credential.credentialId, now:time });
    assert.equal((await f.post('/api/app/support-access/create', { request_id:'support-renewed-control-0001', technician_label:'Fixture', duration_minutes:30 }, {Cookie:cookie.split(';')[0],'X-Brain-App':'1'})).status, 200);
    assert.equal(f.first('SELECT count(*) n FROM owner_auth_epoch_guards').n, 0, 'successful guard is transaction-local');
  } finally { release?.(); f.close(); }
});

test('shared-document invitation creation is fenced by the same recovery generation', async () => {
  const f = await setup(); let release, pending;
  try {
    const { seedOwnedEntity } = await import('./product-contract-fixture.mjs');
    seedOwnedEntity(f,'fixture-entity','Fixture Entity');
    f.raw("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,meta,entity_slug) VALUES ('upload:recovery-fixture','upload','recovery-fixture','Synthetic document',?,?,'{}','fixture-entity')",time,'c'.repeat(64));
    const original=f.DB.batch.bind(f.DB); let reached;
    const ready=new Promise(r=>{reached=r;}), hold=new Promise(r=>{release=r;});
    f.DB.batch=async statements=>{ if(statements.some(s=>/INSERT INTO document_access_grants/.test(s.sql))){reached();await hold;} return original(statements); };
    pending=f.post('/api/app/document-access/create',{request_id:'document-race-control-0001',subject_label:'Fixture',entity_slug:'fixture-entity',document_ids:['upload:recovery-fixture']},f.oldOwner);
    assert.equal(await Promise.race([ready.then(()=>true),pending.then(()=>false)]),true,'old owner authorization reached the real grant transaction');
    const a=await f.issue(), replacement=await f.payload(a); assert.equal((await f.complete(replacement)).status,200);
    release(); assert.equal((await pending).status,503);
    assert.equal(f.first('SELECT count(*) n FROM document_access_grants WHERE revoked_at IS NULL').n,0);
    assert.equal(f.first('SELECT count(*) n FROM enrollment_codes').n,0);
    assert.equal(f.first('SELECT count(*) n FROM owner_auth_epoch_guards').n,0);
    const cookie=await f.mintSessionCookie(f.env,2,{credentialId:replacement.credential.credentialId,now:time});
    assert.equal((await f.post('/api/app/document-access/create',{request_id:'document-renewed-control-0001',subject_label:'Fixture',entity_slug:'fixture-entity',document_ids:['upload:recovery-fixture']},{Cookie:cookie.split(';')[0],'X-Brain-App':'1'})).status,200);
  } finally {release?.();if(pending)await pending.catch(()=>{});f.close();}
});

test('legacy schema keeps its invitation contract and cannot issue or complete recovery', async () => {
  const f=await setup(); try {
    f.raw('UPDATE install_state SET schema_version=83');
    const { recoveryAuthorization }=await import('../../operations/passkey-recovery.mjs');
    const installation=f.first('SELECT instance FROM ingest_removal_generation').instance;
    const a=recoveryAuthorization({installation,origin:ORIGIN,generation:1,now:time}),before=f.seen.sql.length;
    assert.equal((await f.DB.prepare(a.statement.sql).bind(...a.statement.params).run()).meta.changes,0);
    assert.ok(f.seen.sql.slice(before).some(sql=>/schema_version>=84/.test(sql)),'schema issuance gate reached');
    assert.equal((await f.post('/api/app/support-access/create',{request_id:'legacy-control-0001',technician_label:'Fixture',duration_minutes:30},f.oldOwner)).status,200);
    f.raw('INSERT INTO owner_recovery_ceremonies VALUES (?,?,?,?,?,?,?)',...a.statement.params.slice(0,7));
    const start=f.seen.sql.length;assert.equal((await f.complete(await f.payload(a))).status,403);
    assert.ok(f.seen.sql.slice(start).some(sql=>/owner_recovery_ceremonies/.test(sql)),'legacy completion decision reached');
    assert.equal(f.first('SELECT session_generation FROM install_state').session_generation,1);
  } finally {f.close();}
});

test('recovery losing the ceremony during commit gives the same denial as bad proof', async () => {
  const f = await setup();
  try {
    const a = await f.issue(), p = await f.payload(a);
    const batch = f.DB.batch.bind(f.DB);
    let reached = 0;
    f.DB.batch = async statements => {
      reached++;
      f.raw('DELETE FROM owner_recovery_ceremonies');
      return batch(statements);
    };
    const result = await f.complete(p);
    assert.equal(reached, 1);
    assert.equal(f.first('SELECT count(*) n FROM owner_recovery_commits').n, 0);
    assert.equal(result.status, 403);
    assert.deepEqual(await result.json(), { error: 'Passkey verification failed.', code: 'recovery_passkey_invalid' });
  } finally { f.close(); }
});
