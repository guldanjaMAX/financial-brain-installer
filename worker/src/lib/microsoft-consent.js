import { acceptsOwnerHtml, ownerMessageResponse } from './owner-message-response.js';
/** Owner-account Microsoft consent. Tokens never leave the Worker's sealed D1 row. */
import { openWriter, commit, prepare } from './commit-boundary.js';
import { jsonResponse, privateNoStore } from './core.js';
import { ownerSessionPrincipal } from './owner-auth.js';
import { guardPublicRequest } from './public-request-guard.js';

export const MICROSOFT_CONSENT_PREFIX = '/api/oauth/microsoft';
export const MICROSOFT_CONSENT_CALLBACK = `${MICROSOFT_CONSENT_PREFIX}/callback`;
export const MICROSOFT_READONLY_SCOPES = Object.freeze([
  'User.Read', 'offline_access', 'Mail.Read', 'Calendars.Read',
]);
const RESULT = `${MICROSOFT_CONSENT_PREFIX}/result`;
const COOKIE = '__Host-brain-microsoft-consent';
const TENANT = 'primary';
const TTL = 600_000;
const RANDOM = /^[A-Za-z0-9_-]{43}$/;
const encoder = new TextEncoder();
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));
const b64u = bytes => b64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const random = () => b64u(crypto.getRandomValues(new Uint8Array(32)));
const hash = async text => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text))));
const paused = env => env.VECTOR_DRAIN_MODE === 'paused-for-upgrade';

function reply(body, status = 200) {
  return privateNoStore(jsonResponse(body, status));
}
function headers() {
  return {
    'Cache-Control': 'private, no-store, max-age=0', Pragma: 'no-cache',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  };
}
function cookie(value, maxAge = 600) {
  return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
}
function callbackResult(request, accepted = false) {
  // A stale browser tab must not discard a newer sign-in cookie.
  if (!accepted && acceptsOwnerHtml(request)) {
    return new Response(null, { status:303, headers:{...headers(), Vary:'Accept', Location:RESULT+'?retry=1'} });
  }
  // Remove provider codes and state from the address bar, even on failure.
  return new Response(null, { status: 303, headers: {
    ...headers(), Location: RESULT, 'Set-Cookie': cookie('', 0),
  } });
}
function settings(env, url) {
  if (env.CLOUD_MICROSOFT_ENABLED !== '1' || env.MICROSOFT_OAUTH_OBSERVABILITY_REVIEWED !== '1' || !env.DB?.prepare ||
      !env.MICROSOFT_CLIENT_ID || !env.MICROSOFT_CLIENT_SECRET ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(env.MICROSOFT_TENANT_ID || '') ||
      env.MICROSOFT_TENANT_ID.toLowerCase() === '9188040d-6c67-4c5b-b112-36a304b66dad') throw new Error('unavailable');
  const redirect = new URL(env.MICROSOFT_OAUTH_REDIRECT_URI);
  if (redirect.protocol !== 'https:' || redirect.origin !== url.origin ||
      redirect.pathname !== MICROSOFT_CONSENT_CALLBACK || redirect.search || redirect.hash ||
      redirect.username || redirect.password) throw new Error('unavailable');
  const raw = unb64(env.MICROSOFT_TOKEN_SEAL_KEY);
  if (raw.length !== 32 || b64(raw) !== env.MICROSOFT_TOKEN_SEAL_KEY) throw new Error('unavailable');
  return { redirect: redirect.href, clientId: env.MICROSOFT_CLIENT_ID, tenant: env.MICROSOFT_TENANT_ID, raw };
}
async function keyFor(config) {
  return crypto.subtle.importKey('raw', config.raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
function aad(config, purpose) {
  return encoder.encode(JSON.stringify(['brain-microsoft-cloud-v1', TENANT, purpose, config.redirect, config.clientId, config.tenant]));
}
async function seal(config, purpose, value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(config, purpose) },
    await keyFor(config), encoder.encode(JSON.stringify(value)));
  return JSON.stringify({ version: 1, iv: b64(iv), ciphertext: b64(new Uint8Array(ciphertext)) });
}
async function open(config, purpose, serialized) {
  const envelope = JSON.parse(serialized);
  if (envelope.version !== 1) throw new Error('unavailable');
  const plaintext = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: unb64(envelope.iv), additionalData: aad(config, purpose),
  }, await keyFor(config), unb64(envelope.ciphertext));
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
}
function normalizedReadonlyScopes(scope) {
  if (typeof scope !== 'string') return null;
  const allowed = new Map(MICROSOFT_READONLY_SCOPES.map(name => [name.toLowerCase(), name]));
  // Microsoft may append these OIDC identity scopes to a delegated token.
  // Ignore only the exact identity names, before resource-prefix normalization;
  // every other returned resource permission must still be read-only.
  const identity = new Set(['openid', 'profile', 'email']);
  const granted = scope.split(/\s+/).filter(Boolean).filter(s => !identity.has(s))
    .map(s => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase());
  if (!['user.read','mail.read'].every(s => granted.includes(s)) || granted.some(s => !allowed.has(s))) return null;
  return [...new Set(granted.map(s => allowed.get(s)))].sort().join(' ');
}
const scopesAreReadonly = scope => normalizedReadonlyScopes(scope) !== null;
export function hasMicrosoftCalendarScope(scope) {
  return typeof scope === 'string' && scope.split(/\s+/).some(s => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase() === 'calendars.read');
}
function tokenText(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192 &&
    !/[\u0000-\u0020\u007f]/.test(value);
}
async function boundedJson(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('unavailable');
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 32_768) throw new Error('unavailable');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

/** Internal server reader for the cloud token lane. Never exposed as an HTTP response. */
export async function readMicrosoftCloudToken(env) {
  const config = settings(env, new URL(env.MICROSOFT_OAUTH_REDIRECT_URI));
  const db = env.DB.withSession?.('first-primary') ?? env.DB;
  const row = await db.prepare('SELECT token_sealed FROM microsoft_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
  if (!row?.token_sealed) return null;
  const token = await open(config, 'token', row.token_sealed);
  return validateCloudToken(token);
}

function validateCloudToken(token) {
  if (!tokenText(token?.refresh_token) || !tokenText(token.access_token) ||
      !scopesAreReadonly(token.scope) || !tokenText(token.account_id) || !RANDOM.test(token.consent_state || '') || !Number.isSafeInteger(token.expires_at)) throw new Error('unavailable');
  return token;
}

// The deployed Worker can outlive an update pause. Every consent mutation
// checks the epoch in the same SQL statement, including after the exchange.
const consentAdmission = "EXISTS (SELECT 1 FROM write_barrier WHERE id = 1 AND state = 'open' AND epoch = ?)";

async function consentEpoch(db) {
  const gate = await db.prepare("SELECT epoch FROM write_barrier WHERE id = 1 AND state = 'open'").first();
  return Number.isSafeInteger(gate?.epoch) && gate.epoch >= 1 ? gate.epoch : null;
}

async function startConsent(db, config, epoch) {
  const state = random(), browser = random(), verifier = random();
  const now = Date.now();
  await db.prepare(`INSERT INTO microsoft_cloud_connections
    (tenant_id, state_hash, browser_hash, verifier_sealed, expires_at, claimed, redirect_uri, client_id)
    SELECT ?, ?, ?, ?, ?, 0, ?, ? WHERE ${consentAdmission}
    ON CONFLICT(tenant_id) DO UPDATE SET state_hash=excluded.state_hash,
      browser_hash=excluded.browser_hash, verifier_sealed=excluded.verifier_sealed,
      expires_at=excluded.expires_at, claimed=0, redirect_uri=excluded.redirect_uri, client_id=excluded.client_id,
      token_sealed=NULL, scopes=NULL, last_error='needs_reconnect'`)
    .bind(TENANT, await hash(state), await hash(browser), await seal(config, 'pkce', verifier), now + TTL,
      config.redirect, config.clientId, epoch).run();
  const row = await db.prepare('SELECT state_hash FROM microsoft_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
  if (row?.state_hash !== await hash(state)) throw new Error('unavailable');
  const authorization = new URL(`https://login.microsoftonline.com/${config.tenant}/oauth2/v2.0/authorize`);
  authorization.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirect, response_type: 'code',
    scope: MICROSOFT_READONLY_SCOPES.join(' '), prompt: 'select_account', state, code_challenge: await hash(verifier), code_challenge_method: 'S256',
  }).toString();
  const response = reply({ authorization_url: authorization.href });
  response.headers.set('Set-Cookie', cookie(browser));
  response.headers.set('Referrer-Policy', 'no-referrer');
  return response;
}

async function acceptCallback(env, request, url, db, config, epoch, fetchImpl) {
  const state = url.searchParams.get('state');
  const cookies = (request.headers.get('Cookie') || '').split(';').map(c => c.trim())
    .filter(c => c.startsWith(`${COOKIE}=`));
  const browser = cookies[0]?.slice(COOKIE.length + 1);
  if (url.searchParams.getAll('state').length !== 1 || !RANDOM.test(state || '') ||
      cookies.length !== 1 || !RANDOM.test(browser || '')) return;
  const stateHash = await hash(state), browserHash = await hash(browser);
  const row = await db.prepare(`SELECT * FROM microsoft_cloud_connections
    WHERE tenant_id = ? AND state_hash = ? AND browser_hash = ? AND claimed = 0 AND expires_at > ?`)
    .bind(TENANT, stateHash, browserHash, Date.now()).first();
  if (!row || row.redirect_uri !== config.redirect || row.client_id !== config.clientId) return;
  // Atomic claim precedes the exchange. Duplicate callbacks cannot exchange twice.
  const claim = await db.prepare(`UPDATE microsoft_cloud_connections SET claimed = 1, verifier_sealed = NULL
    WHERE tenant_id = ? AND state_hash = ? AND browser_hash = ? AND claimed = 0 AND expires_at > ? AND ${consentAdmission}`)
    .bind(TENANT, stateHash, browserHash, Date.now(), epoch).run();
  if (claim.meta?.changes !== 1) return;
  if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1 ||
      !tokenText(url.searchParams.get('code'))) return;
  const verifier = await open(config, 'pkce', row.verifier_sealed);
  if (!RANDOM.test(verifier)) throw new Error('unavailable');
  const response = await fetchImpl(`https://login.microsoftonline.com/${config.tenant}/oauth2/v2.0/token`, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code'),
      client_id: config.clientId, client_secret: env.MICROSOFT_CLIENT_SECRET,
      redirect_uri: config.redirect, code_verifier: verifier }).toString(),
  });
  if (!response.ok) { await response.body?.cancel(); return; }
  const granted = await boundedJson(response);
  const grantedScope = normalizedReadonlyScopes(granted.scope);
  if (grantedScope === null || !tokenText(granted.refresh_token) ||
      !tokenText(granted.access_token) || granted.token_type !== 'Bearer' ||
      !Number.isSafeInteger(granted.expires_in) || granted.expires_in <= 0 || granted.expires_in > 86_400) return;
  if (paused(env)) return;
  const token = { refresh_token: granted.refresh_token, access_token: granted.access_token,
    expires_at: Date.now() + granted.expires_in * 1000, scope: grantedScope, consent_state: stateHash };
  const profile = await fetchImpl('https://graph.microsoft.com/v1.0/me?$select=id', {
    headers: { Authorization: 'Bearer ' + token.access_token }, redirect:'manual', signal:AbortSignal.timeout(15_000),
  });
  if (!profile.ok || profile.redirected) { await profile.body?.cancel(); return; }
  const account = await boundedJson(profile);
  if (!tokenText(account?.id)) return;
  token.account_id = account.id;
  const sealed = await seal(config, 'token', token);
  const result = await db.prepare(`UPDATE microsoft_cloud_connections SET token_sealed = ?, scopes = ?, connected_at = ?, account_id = ?, last_error = NULL
    WHERE tenant_id = ? AND state_hash = ? AND claimed = 1 AND expires_at > ? AND ${consentAdmission}`)
    .bind(sealed, token.scope, Date.now(), token.account_id, TENANT, stateHash, Date.now(), epoch).run();
  if (result.meta?.changes !== 1) return;
  const saved = await db.prepare('SELECT token_sealed FROM microsoft_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
  if (saved?.token_sealed !== sealed) throw new Error('unavailable');
  // Reconnecting an already enabled mailbox adds the newly granted source in
  // the same owner action. Enrollment preserves the exact saved mail cursor.
  if (hasMicrosoftCalendarScope(token.scope) && await db.prepare(
    "SELECT source FROM refresh_sources WHERE source='outlook' AND kind='microsoft' AND mode='cloud'").first()) {
    const { enrollMicrosoftCloudSources } = await import('./microsoft-cloud-enroll.js');
    await enrollMicrosoftCloudSources(env);
  }
  return true;
}

export async function handleMicrosoftConsent(env, request, url, path, { fetchImpl = globalThis.fetch } = {}) {
  if (path === RESULT && request.method === 'GET') {
    const retry = url.searchParams.has('retry');
    const href = '/app/connect/microsoft';
    return ownerMessageResponse({
      title: 'Microsoft return',
      line: retry ? 'Sign-in could not be confirmed. Check your connection and try again.'
        : 'Microsoft returned to your Brain. Check your connection to finish enabling the reviewed sources.',
      action: { label:'Return to Access > Microsoft', href },
    }, 200, { ...headers(), ...(!retry && { Refresh:'0; url='+href }) });
  }
  const callback = path === MICROSOFT_CONSENT_CALLBACK;
  if (callback && request.method !== 'GET') return callbackResult(request);
  if (!callback && ![`${MICROSOFT_CONSENT_PREFIX}/start`, `${MICROSOFT_CONSENT_PREFIX}/status`, `${MICROSOFT_CONSENT_PREFIX}/disconnect`, `${MICROSOFT_CONSENT_PREFIX}/enroll`].includes(path)) {
    return reply({ error: 'not_found' }, 404);
  }
  try {
    if (!callback) {
      const principal = await ownerSessionPrincipal(request, env);
      if (principal?.kind !== 'owner' || principal.grantId !== null || principal.denied) return reply({ error: 'unauthorized' }, 401);
      const expectedMethod = path.endsWith('/status') ? 'GET' : 'POST';
      if (request.method !== expectedMethod) return reply({ error: 'method_not_allowed' }, 405);
      if (request.headers.has('Origin') && request.headers.get('Origin') !== url.origin) return reply({ error: 'forbidden' }, 403);
    }
    const status = path.endsWith('/status');
    const disconnect = path.endsWith('/disconnect');
    if (paused(env) && !status) return callback ? callbackResult(request) : reply({ error: 'paused_for_upgrade' }, 503);
    const config = disconnect ? null : settings(env, url);
    if (callback) {
      const guarded = await guardPublicRequest(env, request, url, path);
      if (guarded.response) return callbackResult(request);
    }
    const db = env.DB.withSession?.('first-primary') ?? env.DB;
    const epoch = status ? null : await consentEpoch(db);
    if (!status && epoch === null) return callback ? callbackResult(request) : reply({ error: 'paused_for_upgrade' }, 503);
    if (disconnect) {
      await db.prepare(`DELETE FROM microsoft_cloud_connections WHERE tenant_id = ? AND ${consentAdmission}`)
        .bind(TENANT, epoch).run();
      const saved = await db.prepare('SELECT tenant_id FROM microsoft_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
      if (saved) throw new Error('unavailable');
      return reply({ connected: false });
    }
    if (callback) {
      const accepted = await acceptCallback(env, request, url, db, config, epoch, fetchImpl);
      return callbackResult(request, accepted);
    }
    if (path.endsWith('/start')) return await startConsent(db, config, epoch);
    if (path.endsWith('/enroll')) {
      const { enrollMicrosoftCloudSources } = await import('./microsoft-cloud-enroll.js');
      return reply(await enrollMicrosoftCloudSources(env));
    }
    const row = await db.prepare('SELECT last_error,token_sealed,state_hash FROM microsoft_cloud_connections WHERE tenant_id=?').bind(TENANT).first();
    const token = row?.token_sealed ? await readMicrosoftCloudToken(env) : null;
    const { microsoftCloudEnrollmentStatus } = await import('./microsoft-cloud-enroll.js');
    const connected = Boolean(token && !row.last_error && token.consent_state === row.state_hash);
    const state = connected ? 'connected' : row?.last_error || 'needs_reconnect';
    const { outlookCloudSync, cloudSyncLine } = await import('./cloud-sync-status.js');
    const cloudSync = await outlookCloudSync(env);
    const mailSyncLine = cloudSyncLine(cloudSync);
    return reply({ connected, state, cloud_sync:cloudSync, cloud_sync_line:mailSyncLine ? 'Outlook mail: ' + mailSyncLine : null, message: state === 'renew_credential'
      ? 'The Microsoft app credential needs renewal. Ask your installer to renew the client secret.'
      : connected && !hasMicrosoftCalendarScope(token.scope) ? 'Reconnect Microsoft to add calendar access. Existing records remain available.'
      : connected ? 'Microsoft is connected for Outlook mail and calendar. Check Sources for progress. Calendar coverage is 30 days back and 90 days ahead; complete mailbox history is missing. Mail attachments are read after the mail itself; scans and pictures are only listed by name.'
      : 'Reconnect Microsoft to resume Outlook refresh. Existing records remain available.',
      enrollment: connected ? await microsoftCloudEnrollmentStatus(env) : {enrolled:false,state:'needs_reconnect',sources:[]} });
  } catch {
    // Provider, database, crypto, and configuration errors never enter logs or responses.
    return callback ? callbackResult(request) : reply({ error: 'microsoft_connection_unavailable' }, 503);
  }
}

/** Internal only: obtain a short-lived token, with a fenced refresh when needed. */
export async function microsoftCloudAccessToken(env, { transport = globalThis.fetch, rejectedToken, expectedStateHash, requiredScope } = {}) {
  const retry = reason => ({ code: 'Retryable', reason });
  const signIn = () => ({ code: 'TokenExpired', reason: 'needs_reconnect' });
  let writer, lease, db;
  let order = 0;
  const save = async statements => {
    const step = crypto.randomUUID();
    return commit(env, writer, { writeClass: 'record', identity: { kind: 'microsoft-refresh', id: lease },
      revision: { id: step, order: order++ }, idempotencyKey: step, statements });
  };
  const release = () => save([prepare('DELETE FROM microsoft_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ?').bind(TENANT, lease)]);
  try {
    if (paused(env)) return retry('paused_for_upgrade');
    const config = settings(env, new URL(env.MICROSOFT_OAUTH_REDIRECT_URI));
    db = env.DB.withSession?.('first-primary') ?? env.DB;
    const row = await db.prepare('SELECT token_sealed, state_hash, last_error FROM microsoft_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
    if (!row?.token_sealed || row.last_error) return signIn();
    // A source-bound caller must never pick up another connection's cached
    // credential during a reconnect race. The later commit fence is additional
    // protection; it cannot undo a provider read made with the wrong grant.
    if (expectedStateHash !== undefined && row.state_hash !== expectedStateHash) return retry('connection_changed');
    const token = validateCloudToken(await open(config, 'token', row.token_sealed));
    if (token.consent_state !== row.state_hash) return signIn();
    if (requiredScope === 'Calendars.Read' && !hasMicrosoftCalendarScope(token.scope)) return signIn();
    // A competing completed refresh already replaced the rejected access token.
    if (token.expires_at > Date.now() + 30_000 && token.access_token !== rejectedToken) return { accessToken: token.access_token };
    writer = await openWriter(env, { family: 'auth', writeClass: 'record' });
    lease = crypto.randomUUID();
    const claim = await save([prepare(`INSERT INTO microsoft_cloud_refresh_leases (tenant_id, lease_id, expires_at)
      SELECT tenant_id, ?, ? FROM microsoft_cloud_connections WHERE tenant_id = ? AND token_sealed = ? AND state_hash = ?
      ON CONFLICT(tenant_id) DO UPDATE SET lease_id = excluded.lease_id, expires_at = excluded.expires_at
      WHERE microsoft_cloud_refresh_leases.expires_at <= ?`)
      .bind(lease, Date.now() + 30_000, TENANT, row.token_sealed, row.state_hash, Date.now())]);
    if (claim.results[0]?.meta?.changes !== 1) return retry('refresh_in_progress');
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('unavailable')); }, 15_000);
    });
    let response, granted;
    try {
      ({ response, granted } = await Promise.race([timeout, (async () => {
        const response = await transport(`https://login.microsoftonline.com/${config.tenant}/oauth2/v2.0/token`, {
          method: 'POST', redirect: 'manual', signal: controller.signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token,
            client_id: config.clientId, client_secret: env.MICROSOFT_CLIENT_SECRET }).toString(),
        });
        if (response.redirected || response.type === 'opaqueredirect' || response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => {});
          throw new Error('unavailable');
        }
        if (response.status === 429 || response.status >= 500) {
          void response.body?.cancel().catch(() => {});
          return { response };
        }
        return { response, granted: await boundedJson(response) };
      })()]));
    } finally { clearTimeout(timer); }
    if (response.status === 429 || response.status >= 500) {
      await release();
      const after = response.headers.get('Retry-After');
      const legal = after && (/^\d{1,15}$/.test(after) || /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(after));
      return response.status === 429 ? { code: 'RateLimited', ...(legal ? { retryAfter: after } : {}) } : retry('provider_unavailable');
    }
    const owns = `tenant_id = ? AND token_sealed = ? AND state_hash = ? AND EXISTS
      (SELECT 1 FROM microsoft_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ? AND expires_at > ?)`;
    const match = () => [TENANT, row.token_sealed, row.state_hash, TENANT, lease, Date.now()];
    if (!response.ok && ['invalid_grant','interaction_required','insufficient_claims','consent_required','access_denied','invalid_client'].includes(granted?.error)) {
      const repair = granted.error === 'invalid_client' ? 'renew_credential' : 'needs_reconnect';
      await save([prepare(`UPDATE microsoft_cloud_connections SET token_sealed = NULL, scopes = NULL, last_error = ? WHERE ${owns}`).bind(repair, ...match()),
        prepare('DELETE FROM microsoft_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ?').bind(TENANT, lease)]);
      return {code:'TokenExpired',reason:repair};
    }
    const grantedScope = normalizedReadonlyScopes(granted?.scope === undefined ? token.scope : granted.scope);
    if (!response.ok || !tokenText(granted?.access_token) || granted.token_type !== 'Bearer' ||
        !Number.isSafeInteger(granted.expires_in) || granted.expires_in <= 0 || granted.expires_in > 86_400 ||
        grantedScope === null ||
        granted.refresh_token !== undefined && !tokenText(granted.refresh_token)) {
      await release();
      return retry('invalid_refresh_response');
    }
    const next = { access_token: granted.access_token, refresh_token: granted.refresh_token ?? token.refresh_token,
      expires_at: Date.now() + granted.expires_in * 1000, scope: grantedScope,
      account_id: token.account_id, ...(token.consent_state ? { consent_state: token.consent_state } : {}) };
    const sealed = await seal(config, 'token', next);
    const saved = await save([prepare(`UPDATE microsoft_cloud_connections SET token_sealed = ?, scopes = ? WHERE ${owns}`).bind(sealed, next.scope, ...match()),
      prepare('DELETE FROM microsoft_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ?').bind(TENANT, lease)]);
    if (saved.results[0]?.meta?.changes !== 1) return retry('connection_changed');
    const check = await db.prepare('SELECT token_sealed FROM microsoft_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
    if (check?.token_sealed !== sealed) return retry('connection_changed');
    if (requiredScope === 'Calendars.Read' && !hasMicrosoftCalendarScope(next.scope)) return signIn();
    return { accessToken: next.access_token };
  } catch {
    // No raw provider errors or credential values cross this boundary.
    if (writer && lease) { try { await release(); } catch { /* bounded lease expires after a closed gate */ } }
    return retry('microsoft_connection_unavailable');
  }
}

/** Graph revocation/claims challenges stop subsequent reads and remain visible. */
export async function markMicrosoftReconnect(env, expectedStateHash) {
  const writer=await openWriter(env,{family:'auth',writeClass:'record'}),id=crypto.randomUUID();
  await commit(env,writer,{writeClass:'record',identity:{kind:'microsoft-reconnect',id},revision:{id,order:0},idempotencyKey:id,
    statements:[prepare(`UPDATE microsoft_cloud_connections SET token_sealed=NULL,scopes=NULL,last_error='needs_reconnect'
      WHERE tenant_id=? AND state_hash=?`).bind(TENANT,expectedStateHash)]});
}
