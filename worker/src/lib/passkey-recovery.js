import { passkeyFailure } from './crypto-boundary.js';
import { sha256Hex } from './auth-store.js';
import { verifyRegistration } from './webauthn.js';
import { auditEnabled, recoverySecurityBatch } from './security-audit.js';
import { recoveryMailProjection, recoveryMailIntent } from './owner-mail-outbox.js';
import { jsonResponse } from './core.js';
import { recoveryPage, RECOVERY_JS } from './passkey-recovery-page.js';
const invalid = () => jsonResponse({ code: 'recovery_ceremony_invalid' }, 403);
const invalidProof = () => passkeyFailure('recovery', { code: 'recovery_passkey_invalid' });
const unavailable = () => jsonResponse({ code: 'recovery_unavailable' }, 503);
const now = env => env.RECOVERY_CLOCK ? env.RECOVERY_CLOCK() : Date.now();

async function ceremonyFor(env, capability, origin) {
  // Even absent/malformed proof reaches the real authority lookup. Admin keys
  // and owner cookies have no role in issuing or completing recovery.
  return env.DB.prepare(`SELECT c.* FROM owner_recovery_ceremonies c
    JOIN install_state i ON i.id=1 AND i.schema_version>=84 AND i.session_generation=c.prior_generation
    JOIN ingest_removal_generation r ON r.id=1 AND r.instance=c.installation
    WHERE c.ceremony_hash=? AND c.origin=? AND c.expires_at>MAX(?, CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)) AND c.created_at<=?`)
    .bind(await sha256Hex(typeof capability === 'string' && capability.length <= 128 ? capability : ''), origin, now(env), now(env)).first();
}

export async function handlePasskeyRecovery(env, request, url, path) {
  if (request.method === 'GET' && path === '/auth/recovery') return recoveryPage(env, url.hostname);
  if (request.method === 'GET' && path === '/auth/recovery/client.js') return new Response(RECOVERY_JS, {
    headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
  if (request.method !== 'POST') return jsonResponse({ code: 'method_not_allowed' }, 405);
  if (!['/auth/recovery/options', '/auth/recovery/complete'].includes(path)) return jsonResponse({ code: 'not_found' }, 404);
  if (request.headers.get('X-Brain-App') !== '1' || request.headers.get('Origin') !== url.origin) return invalid();
  let payload; try { payload = await request.json(); } catch { return jsonResponse({ code: 'recovery_body_invalid' }, 400); }
  let ceremony;
  try { ceremony = await ceremonyFor(env, payload?.ceremony, url.origin); } catch { return unavailable(); }
  if (!ceremony) return path.endsWith('/complete') ? invalidProof() : invalid();
  if (path.endsWith('/options')) {
    // Check the prerequisites for the atomic write before creating a device key.
    const notReady = () => jsonResponse({ code: 'recovery_not_ready' }, 503);
    if (!auditEnabled(env)) return notReady();
    try { await recoveryMailIntent(env.DB, {}); }
    catch (error) { return error?.message === 'owner_mail_verified_address_required' ? notReady() : unavailable(); }
    return jsonResponse({ challenge: ceremony.challenge,
      rp: { id: url.hostname, name: env.BRAIN_NAME || 'brain' }, user_name: 'owner' });
  }
  let verified;
  try {
    verified = await verifyRegistration({ attestationObject: payload.attestationObject, clientDataJSON: payload.clientDataJSON,
      expectedChallenge: ceremony.challenge, expectedOrigin: ceremony.origin, rpId: url.hostname });
  } catch { return invalidProof(); }
  const time = now(env), generation = ceremony.prior_generation + 1;
  const statement = (sql, ...params) => env.DB.prepare(sql).bind(...params);
  try {
    const intent = await recoveryMailIntent(env.DB, { installation: ceremony.installation, origin: ceremony.origin,
      prior_generation: ceremony.prior_generation, ceremony_hash: ceremony.ceremony_hash,
      credential_hash: await sha256Hex(verified.credentialId) });
    await recoverySecurityBatch(env, { actor: intent.actor }, async ({ event, checkpoint }) => [
      statement(`INSERT INTO owner_recovery_commits (event_id, ceremony_hash, generation, created_at)
        VALUES (?, (SELECT c.ceremony_hash FROM owner_recovery_ceremonies c
          JOIN install_state i ON i.id=1 AND i.schema_version>=84 AND i.session_generation=c.prior_generation
          JOIN ingest_removal_generation r ON r.id=1 AND r.instance=c.installation
          WHERE c.ceremony_hash=? AND c.origin=? AND c.challenge=? AND c.prior_generation=?
          AND c.expires_at>MAX(?, CAST(ROUND((julianday('now')-2440587.5)*86400000) AS INTEGER)) AND c.created_at<=?), ?, ?)`,
        event.event_id, ceremony.ceremony_hash, url.origin, ceremony.challenge, ceremony.prior_generation, now(env), now(env), generation, time),
      statement('UPDATE grant_credentials SET revoked_at=? WHERE revoked_at IS NULL', time),
      statement('UPDATE grants SET revoked_at=? WHERE revoked_at IS NULL', time),
      statement('UPDATE document_access_grants SET revoked_at=? WHERE revoked_at IS NULL', time),
      statement('UPDATE document_access_documents SET revoked_at=? WHERE revoked_at IS NULL', time),
      statement('DELETE FROM owner_passkeys'),
      statement(`INSERT INTO owner_passkeys (credential_id, public_key_jwk, alg, sign_count, nickname, created_at)
        VALUES (?, ?, ?, ?, 'Recovered passkey', ?)`, verified.credentialId, JSON.stringify(verified.jwk), verified.alg, verified.signCount, time),
      statement('UPDATE install_state SET session_generation = session_generation + 1 WHERE id=1'),
      statement('DELETE FROM auth_challenges'), statement('DELETE FROM enrollment_codes'),
      statement('DELETE FROM owner_recovery_ceremonies'),
      statement('DELETE FROM support_auth_challenges'), statement('DELETE FROM support_enrollment_codes'),
      statement('UPDATE support_sessions SET revoked_at=? WHERE revoked_at IS NULL', time),
      statement('DELETE FROM oauth_codes'), statement('DELETE FROM oauth_consents'),
      statement('UPDATE oauth_clients SET authorization_epoch=authorization_epoch+1'),
      statement('UPDATE oauth_tokens SET revoked_at=? WHERE revoked_at IS NULL', time),
      statement('DELETE FROM oauth_refresh_tokens'),
      statement('UPDATE oauth_refresh_families SET revoked_at=? WHERE revoked_at IS NULL', time),
      statement("UPDATE connector_consent_intents SET state='cancelled' WHERE state='pending'"),
      statement('UPDATE connector_grants SET revoked_at=? WHERE revoked_at IS NULL', time),
      ...await recoveryMailProjection({ DB: env.DB, event, checkpoint, time, binding: intent.binding }),
    ]);
  } catch {
    // A losing CAS is a denial; persistence/audit/mail failure stays retryable.
    // Never return raw DB errors or claim a failed projection succeeded.
    try { if (!await ceremonyFor(env, payload.ceremony, url.origin)) return invalidProof(); } catch { /* unavailable below */ }
    return unavailable();
  }
  // Sign in with the replacement through ordinary assertion. A lost response
  // remains recoverable without replaying a successful recovery transaction.
  return jsonResponse({ recovered: true, notification: 'queued', sign_in: '/app' });
}
