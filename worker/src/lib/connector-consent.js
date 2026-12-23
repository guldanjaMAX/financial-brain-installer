// Pilot consent is an immutable permission snapshot, confirmed by a separate
// user-verified owner assertion. A login cookie never substitutes for consent.
import { jsonResponse, privateNoStore } from './core.js';
import { ownerSessionPrincipal } from './owner-auth.js';
import { findPasskey, randomToken, sessionGeneration, sha256Hex } from './auth-store.js';
import { connectorNow, connectorRenewalEnabled } from './connections.js';
import { parseOAuthScope, authorizationRedirect } from './oauth-client-identity.js';
import { b64uDecode, verifyAssertion } from './webauthn.js';
import { securityBatch } from './security-audit.js';

export const CONNECTOR_READER_TOOLS = Object.freeze([
  'ask', 'search', 'fetch', 'brain_money_overview', 'brain_money_guide', 'brain_money_query',
  // New consent only. Existing immutable grants do not gain this action.
  'send_help_note',
]);
const BOUNDARIES = Object.freeze({ sources: 'all', categories: 'all', accounts: 'all', mode: 'read-only' });
export const CONNECTOR_SAVE_PROFILE = 'structured-contributor';
const CONSENT_PROFILES = {
  librarian: { tools: CONNECTOR_READER_TOOLS, boundaries: BOUNDARIES },
  [CONNECTOR_SAVE_PROFILE]: {
    tools: [...CONNECTOR_READER_TOOLS, 'remember'],
    boundaries: { ...BOUNDARIES, mode: 'save-approved-notes' },
  },
};
// A previous grant promised approval for each note. Keep it valid without
// inferring standing consent from its profile or its list of tool names.
const AUTO_SAVE_BOUNDARIES = JSON.stringify({ ...CONSENT_PROFILES[CONNECTOR_SAVE_PROFILE].boundaries,
  automatic_chat_summaries: true });
function approvedTools(scope, conversations) {
  const { tools } = CONSENT_PROFILES[scope];
  return conversations ? [...tools, 'conversations', ...(scope === CONNECTOR_SAVE_PROFILE ? ['save_conversation'] : [])] : tools;
}
const CONSENT_TTL = 2 * 60 * 1000;
const GRANT_TTL = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const response = (data, status = 200) => privateNoStore(jsonResponse(data, status));
const deny = (code, status = 403) => response({ error: 'invalid_request', code }, status);
export const connectorConsentPilot = env => connectorRenewalEnabled(env);

// No one-sided normalization: these exact values are displayed, hashed, signed
// through a purpose-bound challenge, compared at approval, then copied to grant.
function requestSnapshot(url) {
  const p = url.searchParams;
  const fields = ['client_id', 'redirect_uri', 'response_type', 'scope', 'resource',
    'state', 'code_challenge', 'code_challenge_method'];
  if (!p.has('resource')) return null;
  if ([...p.keys()].some(key => ![...fields, 'consent_intent'].includes(key) || p.getAll(key).length !== 1)) return null;
  return Object.fromEntries(fields.map(key => [key,
    p.get(key) ?? (key === 'scope' ? 'librarian' : key === 'resource' ? url.origin + '/mcp' : ''),
  ]));
}

export async function createConnectorConsent(env, url, client) {
  const request = requestSnapshot(url);
  if (!request || !Object.hasOwn(CONSENT_PROFILES, parseOAuthScope(request.scope).profile) ||
      request.resource !== url.origin + '/mcp' || url.searchParams.has('consent_intent')) return null;
  const now = connectorNow(env);
  const id = randomToken(24);
  const clientEpoch = await env.DB.prepare('SELECT authorization_epoch FROM oauth_clients WHERE client_id = ?').bind(request.client_id).first();
  if (!clientEpoch) return null;
  const identity = { client_id: client.client_id, client_name: client.client_name,
    origin: client.identity_origin, registration: client.registration, callback: request.redirect_uri };
  const snapshot = {
    identity, client_authorization_epoch: clientEpoch.authorization_epoch,
    intent_id: id, owner_id: 'primary', request, tools: approvedTools('librarian', true), boundaries: BOUNDARIES,
    authorization_epoch: await sessionGeneration(env), created_at: now,
    expires_at: now + CONSENT_TTL, grant_expires_at: now + GRANT_TTL,
  };
  const intentHash = await sha256Hex(JSON.stringify(snapshot));
  await env.DB.prepare(`INSERT INTO connector_consent_intents
    (intent_id, intent_hash, owner_id, request_json, client_id, redirect_uri, resource,
     scope, tools_json, boundaries_json, authorization_epoch, created_at, expires_at, grant_expires_at, client_authorization_epoch, client_identity_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(id, intentHash, snapshot.owner_id, JSON.stringify(request), request.client_id,
      request.redirect_uri, request.resource, 'librarian', JSON.stringify(snapshot.tools),
      JSON.stringify(BOUNDARIES), snapshot.authorization_epoch, now, snapshot.expires_at, snapshot.grant_expires_at, snapshot.client_authorization_epoch, JSON.stringify(identity)).run();
  return { id, ...snapshot };
}

function assertionChallenge(assertion) {
  try { return JSON.parse(new TextDecoder().decode(b64uDecode(assertion?.clientDataJSON)))?.challenge; }
  catch { return null; }
}

async function replacePendingChoice(env, intent, scope, boundaries, challengeHash) {
  const id = randomToken(24);
  const tools = JSON.stringify(approvedTools(scope, JSON.parse(intent.tools_json).includes('conversations')));
  const hash = await sha256Hex(JSON.stringify([intent.intent_hash, id, scope, tools, boundaries]));
  // Replace the pending choice atomically. Challenges issued for the old
  // snapshot can no longer approve it, even if a passkey prompt was open.
  const results = await env.DB.batch([
    env.DB.prepare(`INSERT INTO connector_consent_intents
      (intent_id, intent_hash, owner_id, request_json, client_id, redirect_uri, resource,
       scope, tools_json, boundaries_json, authorization_epoch, created_at, expires_at,
       grant_expires_at, client_authorization_epoch, client_identity_json)
      SELECT ?, ?, owner_id, request_json, client_id, redirect_uri, resource,
        ?, ?, ?, authorization_epoch, created_at, expires_at, grant_expires_at,
        client_authorization_epoch, client_identity_json
      FROM connector_consent_intents WHERE intent_id = ? AND state = 'pending' AND expires_at > ?`)
      .bind(id, hash, scope, tools, boundaries, intent.intent_id, connectorNow(env)),
    env.DB.prepare(`UPDATE connector_consent_intents SET state = 'cancelled' WHERE intent_id = ?
      AND EXISTS (SELECT 1 FROM connector_consent_intents WHERE intent_id = ?)`).bind(intent.intent_id, id),
    env.DB.prepare(`INSERT INTO auth_challenges(challenge_hash, purpose, expires_at)
      SELECT ?, ?, expires_at FROM connector_consent_intents WHERE intent_id = ?`)
      .bind(challengeHash, 'connector-consent:' + hash, id),
  ]);
  return Number(results[0]?.meta?.changes) === 1 ? id : null;
}

export async function handleConnectorConsent(env, request, url) {
  try { return await decide(env, request, url); }
  catch { return deny('connector_consent_unavailable', 503); }
}

async function decide(env, request, url) {
  const intent = await env.DB.prepare('SELECT * FROM connector_consent_intents WHERE intent_id = ?')
    .bind(url.searchParams.get('consent_intent') || '').first();
  if (!intent) return deny('consent_intent_required');
  const asked = requestSnapshot(url);
  if (!asked || JSON.stringify(asked) !== intent.request_json) return deny('consent_intent_mismatch');
  if (intent.state !== 'pending') return deny('consent_already_decided', 409);
  if (Number(intent.expires_at) <= connectorNow(env)) return deny('consent_expired', 410);
  if (Number(intent.authorization_epoch) !== await sessionGeneration(env)) return deny('consent_epoch_changed');
  if (Number(intent.client_authorization_epoch) !== Number((await env.DB.prepare('SELECT authorization_epoch FROM oauth_clients WHERE client_id = ?').bind(intent.client_id).first())?.authorization_epoch)) return deny('consent_epoch_changed');
  if (request.headers.get('X-Brain-App') !== '1') return deny('session_required', 401);
  let body;
  try { body = await request.json(); } catch { return deny('fresh_consent_required'); }
  if (!body || Array.isArray(body) || typeof body !== 'object') return deny('fresh_consent_required');
  // Cancellation needs no login ceremony. The same-origin header and exact
  // unguessable pending intent suffice to abandon this one permission request.
  if (body.action === 'cancel' && Object.keys(body).length === 1) {
    const result = await env.DB.prepare(`UPDATE connector_consent_intents SET state = 'cancelled'
      WHERE intent_id = ? AND state = 'pending'`).bind(intent.intent_id).run();
    return Number(result.meta?.changes) === 1 ? response({ cancelled: true }) : deny('consent_already_decided', 409);
  }
  const principal = await ownerSessionPrincipal(request, env);
  if (!principal) return deny('session_required', 401);
  if (principal.kind !== 'owner' || principal.grantId !== null) return deny('owner_required');
  const purpose = 'connector-consent:' + intent.intent_hash;
  if (body.action === 'options' && Object.keys(body).every(key => ['action', 'save_notes', 'automatic_chat_summaries'].includes(key)) &&
      (!Object.hasOwn(body, 'automatic_chat_summaries') || (body.save_notes === true && body.automatic_chat_summaries === true)) &&
      (!Object.hasOwn(body, 'save_notes') || typeof body.save_notes === 'boolean')) {
    const scope = body.save_notes === true ? CONNECTOR_SAVE_PROFILE : 'librarian';
    const boundaries = body.automatic_chat_summaries ? AUTO_SAVE_BOUNDARIES : JSON.stringify(CONSENT_PROFILES[scope].boundaries);
    const challenge = randomToken(32);
    const challengeHash = await sha256Hex(challenge);
    let choice = intent.intent_id;
    if (scope === intent.scope && boundaries === intent.boundaries_json) {
      await env.DB.prepare('INSERT INTO auth_challenges(challenge_hash, purpose, expires_at) VALUES (?, ?, ?)')
        .bind(challengeHash, purpose, intent.expires_at).run();
    } else {
      choice = await replacePendingChoice(env, intent, scope, boundaries, challengeHash);
      if (!choice) return deny('consent_already_decided', 409);
    }
    return response({ challenge, rp_id: env.WEBAUTHN_RP_ID || url.hostname,
      user_verification: 'required', expires_at: intent.expires_at, consent_intent: choice });
  }
  if (Object.keys(body).length !== 1 || !body.assertion) return deny('fresh_consent_required');
  const assertion = body.assertion;
  const challenge = assertionChallenge(assertion);
  if (typeof challenge !== 'string' || !challenge) return deny('consent_assertion_invalid');
  const challengeHash = await sha256Hex(challenge);
  const issued = await env.DB.prepare(`SELECT purpose, expires_at FROM auth_challenges
    WHERE challenge_hash = ? AND used_at IS NULL`).bind(challengeHash).first();
  if (!issued || issued.purpose !== purpose || Number(issued.expires_at) <= connectorNow(env)) return deny('consent_assertion_invalid');
  const credential = await findPasskey(env, String(assertion.credentialId || ''));
  if (!credential || credential.grant_id !== null || credential.document_grant_id !== null) return deny('consent_assertion_invalid');
  let verdict;
  try {
    verdict = await verifyAssertion({ ...assertion, expectedChallenge: challenge,
      expectedOrigin: url.origin, rpId: env.WEBAUTHN_RP_ID || url.hostname, credential });
  } catch { return deny('consent_assertion_invalid'); }
  if (verdict.cloneSuspected) return deny('consent_assertion_invalid');
  const now = connectorNow(env);
  const grantId = randomToken(24);
  const code = 'cc.' + randomToken(32);
  const codeHash = await sha256Hex(code);
  // D1 batch is a transaction. The first conditional transition serializes
  // consent/cancel/replay and rechecks the credential, clock and owner epoch.
  // Every later statement requires this request's unique winning grant ID.
  const results = await securityBatch(env, { kind: 'consent', action: 'consent_approve', grant: grantId, actor: intent.client_id }, [
    env.DB.prepare(`UPDATE connector_consent_intents SET state = 'active', grant_id = ?
      WHERE intent_id = ? AND state = 'pending' AND expires_at > ?
        AND authorization_epoch = (SELECT session_generation FROM install_state LIMIT 1)
        AND client_authorization_epoch = (SELECT authorization_epoch FROM oauth_clients WHERE client_id = connector_consent_intents.client_id)
        AND EXISTS (SELECT 1 FROM auth_challenges WHERE challenge_hash = ? AND purpose = ? AND expires_at > ? AND used_at IS NULL)
        AND EXISTS (SELECT 1 FROM owner_passkeys WHERE credential_id = ? AND sign_count = ?
          AND public_key_jwk = ? AND grant_id IS NULL AND document_grant_id IS NULL)`)
      .bind(grantId, intent.intent_id, now, challengeHash, purpose, now,
        credential.credential_id, Number(credential.sign_count || 0), credential.public_key_jwk),
    env.DB.prepare(`INSERT INTO connector_grants
      (grant_id, intent_id, owner_id, client_id, redirect_uri, resource, scope, tools_json,
       boundaries_json, authorization_epoch, created_at, expires_at, client_authorization_epoch, client_identity_json)
      SELECT grant_id, intent_id, owner_id, client_id, redirect_uri, resource, scope, tools_json,
        boundaries_json, authorization_epoch, ?, grant_expires_at, client_authorization_epoch, client_identity_json
      FROM connector_consent_intents WHERE intent_id = ? AND state = 'active' AND grant_id = ?`)
      .bind(now, intent.intent_id, grantId),
    env.DB.prepare(`UPDATE owner_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ?
      AND EXISTS (SELECT 1 FROM connector_grants WHERE grant_id = ?)`)
      .bind(verdict.signCount, now, credential.credential_id, grantId),
    env.DB.prepare(`DELETE FROM auth_challenges WHERE challenge_hash = ? AND purpose = ?
      AND EXISTS (SELECT 1 FROM connector_grants WHERE grant_id = ?)`)
      .bind(challengeHash, purpose, grantId),
    env.DB.prepare(`INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, expires_at,
        resource, authorization_epoch, session_generation, oauth_scope)
      SELECT ?, client_id, redirect_uri, ?, scope, ?, resource, client_authorization_epoch, authorization_epoch, ?
        FROM connector_grants WHERE grant_id = ?`)
      .bind(codeHash, asked.code_challenge, Math.min(now + CODE_TTL, intent.grant_expires_at),
        parseOAuthScope(asked.scope).offline ? intent.scope + ' offline_access' : intent.scope, grantId),
    env.DB.prepare(`INSERT INTO connector_code_grants (code_hash, grant_id)
      SELECT ?, grant_id FROM connector_grants WHERE grant_id = ?`).bind(codeHash, grantId),
    env.DB.prepare(`UPDATE oauth_clients SET renewal_required = 1 WHERE client_id = ?
      AND EXISTS (SELECT 1 FROM connector_grants WHERE grant_id = ?)`)
      .bind(intent.client_id, grantId),
  ]);
  if (Number(results[0]?.meta?.changes) !== 1) return deny('consent_confirmation_raced', 409);
  return response({ redirect: authorizationRedirect(intent.redirect_uri, { code, state: asked.state }, url.origin) });
}

export async function connectorGrantForToken(env, tokenHash) {
  return env.DB.prepare(`SELECT g.* FROM connector_grants g
    JOIN connector_token_grants t ON t.grant_id = g.grant_id WHERE t.token_hash = ?`).bind(tokenHash).first();
}

export async function connectorGrantLive(env, grant, resource) {
  const permissions = grant && Object.hasOwn(CONSENT_PROFILES, grant.scope) && CONSENT_PROFILES[grant.scope];
  return Boolean(grant && !grant.revoked_at && grant.owner_id === 'primary' &&
    permissions && grant.resource === resource && Number(grant.expires_at) > connectorNow(env) &&
    Number(grant.authorization_epoch) === await sessionGeneration(env) &&
    Number(grant.client_authorization_epoch) === Number((await env.DB.prepare('SELECT authorization_epoch FROM oauth_clients WHERE client_id = ?').bind(grant.client_id).first())?.authorization_epoch) &&
    [permissions.tools, approvedTools(grant.scope, true)].some(tools => grant.tools_json === JSON.stringify(tools)) &&
    (grant.boundaries_json === JSON.stringify(permissions.boundaries) ||
      (grant.scope === CONNECTOR_SAVE_PROFILE && grant.boundaries_json === AUTO_SAVE_BOUNDARIES)));
}
