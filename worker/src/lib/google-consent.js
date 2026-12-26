import { acceptsOwnerHtml, ownerMessageResponse } from './owner-message-response.js';
/** Owner-account Google consent. Tokens never leave the Worker's sealed D1 row. */
import { readDriveAccountId, driveAccountIdOK, DRIVE_ACCOUNT_MISMATCH, DRIVE_IDENTITY_MISSING } from './drive-account-identity.js';
import { openWriter, commit, prepare } from './commit-boundary.js';
import { jsonResponse, privateNoStore } from './core.js';
import { ownerSessionPrincipal } from './owner-auth.js';
import { guardPublicRequest } from './public-request-guard.js';
import { closedAuthCode } from './provider-signin.js';
import { parseCalendarScope } from './calendar-refresh-protocol.js';

export const GOOGLE_CONSENT_PREFIX = '/api/oauth/google';
export const GOOGLE_CONSENT_CALLBACK = `${GOOGLE_CONSENT_PREFIX}/callback`;
export const GOOGLE_READONLY_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
]);
export const CALENDAR_READONLY_SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';
const CALENDAR_SCOPES = Object.freeze([...GOOGLE_READONLY_SCOPES, CALENDAR_READONLY_SCOPE]);
const RESULT = `${GOOGLE_CONSENT_PREFIX}/result`;
const COOKIE = '__Host-brain-google-consent';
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
  if (env.CLOUD_GOOGLE_ENABLED !== '1' || env.GOOGLE_OAUTH_OBSERVABILITY_REVIEWED !== '1' || !env.DB?.prepare ||
      !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new Error('unavailable');
  const redirect = new URL(env.GOOGLE_OAUTH_REDIRECT_URI);
  if (redirect.protocol !== 'https:' || redirect.origin !== url.origin ||
      redirect.pathname !== GOOGLE_CONSENT_CALLBACK || redirect.search || redirect.hash ||
      redirect.username || redirect.password) throw new Error('unavailable');
  const raw = unb64(env.GOOGLE_TOKEN_SEAL_KEY);
  if (raw.length !== 32 || b64(raw) !== env.GOOGLE_TOKEN_SEAL_KEY) throw new Error('unavailable');
  return { redirect: redirect.href, clientId: env.GOOGLE_CLIENT_ID, raw };
}
async function keyFor(config) {
  return crypto.subtle.importKey('raw', config.raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
function aad(config, purpose) {
  return encoder.encode(JSON.stringify(['brain-google-cloud-v1', TENANT, purpose, config.redirect, config.clientId]));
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
function exactScopes(scope, expected) {
  if (typeof scope !== 'string') return false;
  const granted = scope.split(/\s+/).filter(Boolean);
  return granted.length === expected.length && expected.every(s => granted.includes(s));
}
export function googleScopesAreReadonly(scope) {
  return exactScopes(scope, GOOGLE_READONLY_SCOPES) || exactScopes(scope, CALENDAR_SCOPES);
}
function requestedCalendar(env) {
  const plan = JSON.parse(env.GOOGLE_CLOUD_SOURCES ?? '{}');
  const calendar = plan.calendar;
  if (calendar === undefined) return null;
  if (calendar?.writers_quiescent !== true) throw new Error('unavailable');
  const scope = parseCalendarScope(calendar.scope);
  if (plan.gmail && (typeof plan.gmail.mailbox !== 'string' || plan.gmail.mailbox.toLowerCase() !== scope.account)) {
    throw new Error('unavailable');
  }
  return scope;
}
const redirected = response => response.redirected || response.type === 'opaqueredirect' ||
  (response.status >= 300 && response.status < 400);
async function accountFor(accessToken, transport) {
  const response = await transport('https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=emailAddress', {
    headers: { Authorization: 'Bearer ' + accessToken }, redirect: 'manual', signal: AbortSignal.timeout(15_000),
  });
  if (redirected(response) || !response.ok) {
    await response.body?.cancel();
    throw new Error('unavailable');
  }
  const profile = await boundedJson(response);
  if (typeof profile?.emailAddress !== 'string' || profile.emailAddress.length > 320 ||
      !/^[^\s@]+@[^\s@]+$/.test(profile.emailAddress)) throw new Error('unavailable');
  return profile.emailAddress.toLowerCase();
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
export async function readGoogleCloudToken(env) {
  const config = settings(env, new URL(env.GOOGLE_OAUTH_REDIRECT_URI));
  const db = env.DB.withSession?.('first-primary') ?? env.DB;
  const row = await db.prepare('SELECT token_sealed FROM google_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
  if (!row?.token_sealed) return null;
  const token = await open(config, 'token', row.token_sealed);
  return validateCloudToken(token);
}

function validateCloudToken(token) {
  if (!tokenText(token?.refresh_token) || !tokenText(token.access_token) ||
      !googleScopesAreReadonly(token.scope) || !Number.isSafeInteger(token.expires_at)) throw new Error('unavailable');
  return token;
}

// The deployed Worker can outlive an update pause. Every consent mutation
// checks the epoch in the same SQL statement, including after the exchange.
const consentAdmission = "EXISTS (SELECT 1 FROM write_barrier WHERE id = 1 AND state = 'open' AND epoch = ?)";

async function consentEpoch(db) {
  const gate = await db.prepare("SELECT epoch FROM write_barrier WHERE id = 1 AND state = 'open'").first();
  return Number.isSafeInteger(gate?.epoch) && gate.epoch >= 1 ? gate.epoch : null;
}

async function startConsent(db, config, epoch, scopes) {
  const state = random(), browser = random(), verifier = random();
  const now = Date.now();
  await db.prepare(`INSERT INTO google_cloud_connections
    (tenant_id, state_hash, browser_hash, verifier_sealed, expires_at, claimed, redirect_uri, client_id)
    SELECT ?, ?, ?, ?, ?, 0, ?, ? WHERE ${consentAdmission}
    ON CONFLICT(tenant_id) DO UPDATE SET state_hash=excluded.state_hash,
      browser_hash=excluded.browser_hash, verifier_sealed=excluded.verifier_sealed,
      expires_at=excluded.expires_at, claimed=0, redirect_uri=excluded.redirect_uri, client_id=excluded.client_id, connection_issue=NULL`)
    .bind(TENANT, await hash(state), await hash(browser), await seal(config, 'pkce', verifier), now + TTL,
      config.redirect, config.clientId, epoch).run();
  const row = await db.prepare('SELECT state_hash FROM google_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
  if (row?.state_hash !== await hash(state)) throw new Error('unavailable');
  const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authorization.search = new URLSearchParams({
    client_id: config.clientId, redirect_uri: config.redirect, response_type: 'code',
    scope: scopes.join(' '), access_type: 'offline', prompt: 'consent',
    include_granted_scopes: 'false', state, code_challenge: await hash(verifier), code_challenge_method: 'S256',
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
  const row = await db.prepare(`SELECT * FROM google_cloud_connections
    WHERE tenant_id = ? AND state_hash = ? AND browser_hash = ? AND claimed = 0 AND expires_at > ?`)
    .bind(TENANT, stateHash, browserHash, Date.now()).first();
  if (!row || row.redirect_uri !== config.redirect || row.client_id !== config.clientId) return;
  // Atomic claim precedes the exchange. Duplicate callbacks cannot exchange twice.
  const claim = await db.prepare(`UPDATE google_cloud_connections SET claimed = 1, verifier_sealed = NULL
    WHERE tenant_id = ? AND state_hash = ? AND browser_hash = ? AND claimed = 0 AND expires_at > ? AND ${consentAdmission}`)
    .bind(TENANT, stateHash, browserHash, Date.now(), epoch).run();
  if (claim.meta?.changes !== 1) return;
  if (url.searchParams.has('error') || url.searchParams.getAll('code').length !== 1 ||
      !tokenText(url.searchParams.get('code'))) return;
  const verifier = await open(config, 'pkce', row.verifier_sealed);
  if (!RANDOM.test(verifier)) throw new Error('unavailable');
  const calendar = requestedCalendar(env);
  const scopes = calendar ? CALENDAR_SCOPES : GOOGLE_READONLY_SCOPES;
  const previous = row.token_sealed ? validateCloudToken(await open(config, 'token', row.token_sealed)) : null;
  let previousAccount = null;
  let previousSealed = row.token_sealed;
  if (previous && calendar) {
    const acquired = await googleCloudAccessToken(env, { transport: fetchImpl, expectedStateHash: stateHash });
    if (!acquired.accessToken) return;
    previousAccount = await accountFor(acquired.accessToken, fetchImpl);
    previousSealed = (await db.prepare('SELECT token_sealed FROM google_cloud_connections WHERE tenant_id=? AND state_hash=?').bind(TENANT,stateHash).first())?.token_sealed;
    if (!previousSealed) return;
    if (calendar && previousAccount !== calendar.account) return;
  }
  const response = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code'),
      client_id: config.clientId, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: config.redirect, code_verifier: verifier }).toString(),
  });
  if (redirected(response) || !response.ok) { await response.body?.cancel(); return; }
  const granted = await boundedJson(response);
  if (!exactScopes(granted.scope, scopes) || !tokenText(granted.refresh_token) ||
      !tokenText(granted.access_token) || granted.token_type !== 'Bearer' ||
      !Number.isSafeInteger(granted.expires_in) || granted.expires_in <= 0 || granted.expires_in > 86_400) return;
  if (calendar || previousAccount) {
    const account = await accountFor(granted.access_token, fetchImpl);
    if (account !== (calendar?.account ?? previousAccount)) return;
  }
  if (paused(env)) return;
  let accountId,previousId;
  try {
    accountId = await readDriveAccountId(granted.access_token, fetchImpl, { manualRedirect: true });
    // Old ciphertext is retained by /start. A legacy grant can prove its own
    // identity, but a candidate grant must never be used to label old progress.
    previousId = row.drive_account_id;
    if (row.token_sealed && !driveAccountIdOK(previousId)) {
      let previousAccess = previous.access_token;
      if (previous.expires_at <= Date.now()) {
        const renewed = await fetchImpl('https://oauth2.googleapis.com/token', {
          method:'POST', redirect:'manual', signal:AbortSignal.timeout(15_000),
          headers:{'Content-Type':'application/x-www-form-urlencoded'},
          body:new URLSearchParams({grant_type:'refresh_token',refresh_token:previous.refresh_token,
            client_id:config.clientId,client_secret:env.GOOGLE_CLIENT_SECRET}).toString(),
        });
        if (redirected(renewed) || !renewed.ok) { await renewed.body?.cancel(); throw new Error('unavailable'); }
        previousAccess = (await boundedJson(renewed)).access_token;
      }
      previousId = await readDriveAccountId(previousAccess, fetchImpl, { manualRedirect: true });
    }
    const bound = await db.prepare("SELECT account_id FROM drive_source_accounts WHERE source='drive'").first();
    if (previousId && previousId !== accountId || bound && bound.account_id !== accountId) {
      await db.prepare(`UPDATE google_cloud_connections SET connection_issue='drive_account_mismatch'
        WHERE tenant_id=? AND state_hash=? AND claimed=1 AND ${consentAdmission}`)
        .bind(TENANT,stateHash,epoch).run();
      return;
    }
    if (!previousId && !bound && await db.prepare("SELECT 1 AS present FROM sources WHERE kind='drive'").first()) {
      throw new Error('unavailable');
    }
  } catch {
    await db.prepare(`UPDATE google_cloud_connections SET connection_issue='drive_identity_unverified'
      WHERE tenant_id=? AND state_hash=? AND claimed=1 AND ${consentAdmission}`)
      .bind(TENANT,stateHash,epoch).run();
    return;
  }
  const last = await db.prepare('SELECT MAX(grant_generation) AS generation FROM drive_source_accounts').first();
  const generation = Math.max(row.grant_generation, last?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation)) throw new Error('unavailable');
  const historyDrive = await db.prepare(`SELECT r.binding FROM refresh_sources r JOIN refresh_history_loads h
    ON h.source=r.source AND h.binding=r.binding WHERE r.source='drive' AND r.kind='drive'
    AND r.cursor_format='drive-history-v1' AND r.bridge_version='drive-pc-history-v1'`).first();
  const preconditions=[],upgrades=[];
  let historyState;
  if (historyDrive) {
    // Grant loss removes ciphertext, not the immutable account's retained
    // history authority. Reuse that authority only after proving the same user.
    const b=JSON.parse(historyDrive.binding);
    const {installationAuthority}=await import('./gmail-refresh.js');
    const {gmailDigest}=await import('./gmail-refresh-protocol.js');
    if(b.v!==1 || b.source!=='drive' || !RANDOM.test(b.consent) || b.account!==await gmailDigest(accountId) ||
        b.installation!==(await installationAuthority(env)).installation) throw new Error('unavailable');
    historyState=b.consent;
    preconditions.push(db.prepare(`INSERT INTO refresh_run_lock(id) VALUES(CASE WHEN
      EXISTS(SELECT 1 FROM refresh_sources WHERE source='drive' AND kind='drive' AND binding=?
        AND cursor_format='drive-history-v1' AND bridge_version='drive-pc-history-v1')
      AND EXISTS(SELECT 1 FROM refresh_history_loads WHERE source='drive' AND binding=?)
      AND EXISTS(SELECT 1 FROM drive_source_accounts WHERE source='drive' AND account_id=?)
      THEN 1 ELSE json_extract('{}','drive-identity-fence') END) ON CONFLICT(id) DO NOTHING`)
      .bind(historyDrive.binding,historyDrive.binding,accountId));
  }
  const grantState = historyState ?? (calendar ? previous?.consent_state ?? stateHash : stateHash);
  const token = { refresh_token: granted.refresh_token, access_token: granted.access_token,
    expires_at: Date.now() + granted.expires_in * 1000, scope: scopes.join(' '), consent_state: grantState, drive_account_id:accountId, grant_generation:generation,
    ...(calendar ? { calendar_account: calendar.account } : {}) };
  const sealed = await seal(config, 'token', token);
  // Older managed sources have the schema-88 scope hash and no account row.
  // Only their still-readable original grant can authorize this upgrade. The
  // exact source and checkpoint snapshots are fenced in the publication batch.
  const legacy=await db.prepare(`SELECT s.name,s.scope,r.binding,r.cursor,r.generation,r.cursor_format,r.bridge_version
    FROM sources s LEFT JOIN refresh_sources r ON r.source=s.name
    WHERE s.kind='drive' AND NOT EXISTS(SELECT 1 FROM drive_source_accounts a WHERE a.source=s.name)`).all();
  if (legacy.results.length && previousId!==accountId) throw new Error('unavailable');
  const {driveRefreshBinding,DRIVE_CURSOR_FORMAT}=await import('./drive-refresh.js');
  for(const source of legacy.results) {
    const binding=await driveRefreshBinding(env,source.name,source.scope,{account_id:accountId});
    if(source.binding!==null && (source.binding!==JSON.parse(binding).configuration ||
        source.cursor_format!==DRIVE_CURSOR_FORMAT || source.bridge_version!==DRIVE_CURSOR_FORMAT)) throw new Error('unavailable');
    preconditions.push(db.prepare(`INSERT INTO refresh_run_lock(id) VALUES(CASE WHEN
      EXISTS(SELECT 1 FROM sources WHERE name=? AND kind='drive' AND scope IS ?)
      AND NOT EXISTS(SELECT 1 FROM drive_source_accounts WHERE source=?)
      AND (? IS NULL OR EXISTS(SELECT 1 FROM refresh_sources WHERE source=? AND binding=? AND cursor=? AND generation=?))
      THEN 1 ELSE json_extract('{}','drive-identity-fence') END) ON CONFLICT(id) DO NOTHING`)
      .bind(source.name,source.scope,source.name,source.binding,source.name,source.binding,source.cursor,source.generation));
    upgrades.push(db.prepare(`INSERT INTO drive_source_accounts(source,account_id,grant_generation)
      SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM google_cloud_connections WHERE tenant_id=? AND token_sealed=? AND ${consentAdmission})`)
      .bind(source.name,accountId,generation,TENANT,sealed,epoch));
    if(source.binding!==null) upgrades.push(db.prepare(`UPDATE refresh_sources SET binding=?
      WHERE source=? AND binding=? AND cursor=? AND generation=? AND EXISTS
      (SELECT 1 FROM google_cloud_connections WHERE tenant_id=? AND token_sealed=? AND ${consentAdmission})`)
      .bind(binding,source.name,source.binding,source.cursor,source.generation,TENANT,sealed,epoch));
  }
  const results = await db.batch([
    ...preconditions,
    db.prepare(`UPDATE google_cloud_connections SET token_sealed = ?, scopes = ?, connected_at = ?,
      drive_account_id=?, grant_generation=?, state_hash=?, connection_issue=NULL, last_auth_code=NULL
      WHERE tenant_id = ? AND state_hash = ? AND claimed = 1 AND expires_at > ? AND token_sealed IS ? AND ${consentAdmission}`)
      .bind(sealed,token.scope,Date.now(),accountId,generation,grantState,TENANT,stateHash,Date.now(),previousSealed,epoch),
    // Only managed sources follow a replacement grant. A laptop can bind
    // any named Drive before its first source receipt exists.
    db.prepare(`UPDATE drive_source_accounts SET grant_generation=? WHERE account_id=?
      AND EXISTS(SELECT 1 FROM refresh_sources r WHERE r.source=drive_source_accounts.source AND r.kind='drive')
      AND EXISTS
      (SELECT 1 FROM google_cloud_connections WHERE tenant_id=? AND token_sealed=? AND ${consentAdmission})`)
      .bind(generation,accountId,TENANT,sealed,epoch),
    ...upgrades,
    // Gmail enrollment separately proves the mailbox before rebinding its saved cursor.
  ]);
  if (results[preconditions.length].meta?.changes !== 1) return;
  const saved = await db.prepare('SELECT token_sealed FROM google_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
  if (saved?.token_sealed !== sealed) throw new Error('unavailable');
  return true;
}

export async function handleGoogleConsent(env, request, url, path, { fetchImpl = globalThis.fetch } = {}) {
  if (path === RESULT && request.method === 'GET') {
    const retry = url.searchParams.has('retry');
    const href = '/app?view=access&google=manage';
    return ownerMessageResponse({
      title: 'Google return',
      line: retry ? 'Sign-in could not be confirmed. Check your connection and try again.'
        : 'Google returned to your Brain. Check your connection to finish enabling the reviewed sources.',
      action: { label:'Return to Access > Google', href },
    }, 200, { ...headers(), ...(!retry && { Refresh:'0; url='+href }) });
  }
  const callback = path === GOOGLE_CONSENT_CALLBACK;
  if (callback && request.method !== 'GET') return callbackResult(request);
  if (!callback && ![`${GOOGLE_CONSENT_PREFIX}/start`, `${GOOGLE_CONSENT_PREFIX}/status`, `${GOOGLE_CONSENT_PREFIX}/disconnect`, `${GOOGLE_CONSENT_PREFIX}/enroll`].includes(path)) {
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
      await db.prepare(`DELETE FROM google_cloud_connections WHERE tenant_id = ? AND ${consentAdmission}`)
        .bind(TENANT, epoch).run();
      const saved = await db.prepare('SELECT tenant_id FROM google_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
      if (saved) throw new Error('unavailable');
      return reply({ connected: false });
    }
    if (callback) {
      const accepted = await acceptCallback(env, request, url, db, config, epoch, fetchImpl);
      return callbackResult(request, accepted);
    }
    if (path.endsWith('/start')) return await startConsent(db, config, epoch, requestedCalendar(env) ? CALENDAR_SCOPES : GOOGLE_READONLY_SCOPES);
    const connection = await db.prepare('SELECT connection_issue,claimed,state_hash,token_sealed FROM google_cloud_connections WHERE tenant_id=?').bind(TENANT).first();
    const issue = connection?.connection_issue;
    const message = issue === 'drive_account_mismatch' ? DRIVE_ACCOUNT_MISMATCH : DRIVE_IDENTITY_MISSING;
    if (path.endsWith('/enroll')) {
      if (issue) return reply({error:issue,message},409);
      const { enrollGoogleCloudSources } = await import('./google-cloud-enroll.js');
      return reply(await enrollGoogleCloudSources(env, { transport:fetchImpl }));
    }
    // Starting a reconnect retains the previous grant. Read its binding and
    // the pending state together so that an old grant cannot confirm a new flow.
    const token = connection?.claimed === 1 && connection.token_sealed
      ? validateCloudToken(await open(config, 'token', connection.token_sealed)) : null;
    if (!token || token.consent_state !== connection.state_hash) {
      return reply({ connected: false, state: 'needs_sign_in', ...(issue ? {issue,message} : {}),
        scopes: [], calendar_access_update: false, enrollment: {state:'needs_sign_in',enrolled:false,sources:[]} });
    }
    const { googleCloudEnrollmentStatus } = await import('./google-cloud-enroll.js');
    return reply({ connected: true, state: 'connected',
      ...(issue ? {issue,message} : {}),
      scopes: token.scope.split(/\s+/).filter(Boolean),
      calendar_access_update: Boolean(requestedCalendar(env) && !token.calendar_account), enrollment: await googleCloudEnrollmentStatus(env) });
  } catch {
    // Provider, database, crypto, and configuration errors never enter logs or responses.
    return callback ? callbackResult(request) : reply({ error: 'google_connection_unavailable' }, 503);
  }
}

/** Internal only: obtain a short-lived token, with a fenced refresh when needed. */
export async function googleCloudAccessToken(env, { transport = globalThis.fetch, rejectedToken, expectedStateHash } = {}) {
  const retry = reason => ({ code: 'Retryable', reason });
  const signIn = code => ({ code: 'TokenExpired', reason: 'needs_sign_in',
    ...(closedAuthCode('google', code) ? { providerAuthCode: code } : {}) });
  let writer, lease, db;
  let order = 0;
  const save = async statements => {
    const step = crypto.randomUUID();
    return commit(env, writer, { writeClass: 'record', identity: { kind: 'google-refresh', id: lease },
      revision: { id: step, order: order++ }, idempotencyKey: step, statements });
  };
  const release = () => save([prepare('DELETE FROM google_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ?').bind(TENANT, lease)]);
  try {
    if (paused(env)) return retry('paused_for_upgrade');
    const config = settings(env, new URL(env.GOOGLE_OAUTH_REDIRECT_URI));
    db = env.DB.withSession?.('first-primary') ?? env.DB;
    const row = await db.prepare('SELECT token_sealed, state_hash FROM google_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
    if (!row?.token_sealed) {
      const failure = await db.prepare('SELECT last_auth_code FROM google_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
      return signIn(failure?.last_auth_code);
    }
    // A source-bound caller must never pick up another connection's cached
    // credential during a reconnect race. The later commit fence is additional
    // protection; it cannot undo a provider read made with the wrong grant.
    if (expectedStateHash !== undefined && row.state_hash !== expectedStateHash) return retry('connection_changed');
    const token = validateCloudToken(await open(config, 'token', row.token_sealed));
    // A competing completed refresh already replaced the rejected access token.
    if (token.expires_at > Date.now() + 30_000 && token.access_token !== rejectedToken) return { accessToken: token.access_token };
    writer = await openWriter(env, { family: 'auth', writeClass: 'record' });
    lease = crypto.randomUUID();
    const claim = await save([prepare(`INSERT INTO google_cloud_refresh_leases (tenant_id, lease_id, expires_at)
      SELECT tenant_id, ?, ? FROM google_cloud_connections WHERE tenant_id = ? AND token_sealed = ? AND state_hash = ?
      ON CONFLICT(tenant_id) DO UPDATE SET lease_id = excluded.lease_id, expires_at = excluded.expires_at
      WHERE google_cloud_refresh_leases.expires_at <= ?`)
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
        const response = await transport('https://oauth2.googleapis.com/token', {
          method: 'POST', redirect: 'manual', signal: controller.signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token,
            client_id: config.clientId, client_secret: env.GOOGLE_CLIENT_SECRET }).toString(),
        });
        if (redirected(response)) {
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
      (SELECT 1 FROM google_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ? AND expires_at > ?)`;
    const match = () => [TENANT, row.token_sealed, row.state_hash, TENANT, lease, Date.now()];
    if (!response.ok && granted?.error === 'invalid_grant') {
      await save([prepare(`UPDATE google_cloud_connections SET token_sealed = NULL, scopes = NULL, last_auth_code = 'invalid_grant' WHERE ${owns}`).bind(...match()),
        prepare('DELETE FROM google_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ?').bind(TENANT, lease)]);
      return signIn('invalid_grant');
    }
    if (!response.ok || !tokenText(granted?.access_token) || granted.token_type !== 'Bearer' ||
        !Number.isSafeInteger(granted.expires_in) || granted.expires_in <= 0 || granted.expires_in > 86_400 ||
        granted.scope !== undefined && !exactScopes(granted.scope, token.scope.split(/\s+/).filter(Boolean)) ||
        granted.refresh_token !== undefined && !tokenText(granted.refresh_token)) {
      await release();
      return retry('invalid_refresh_response');
    }
    const next = { access_token: granted.access_token, refresh_token: granted.refresh_token ?? token.refresh_token,
      expires_at: Date.now() + granted.expires_in * 1000, scope: token.scope,
      ...(token.consent_state ? { consent_state: token.consent_state } : {}),
      ...(token.drive_account_id ? { drive_account_id:token.drive_account_id, grant_generation:token.grant_generation } : {}),
      ...(token.calendar_account ? { calendar_account: token.calendar_account } : {}) };
    const sealed = await seal(config, 'token', next);
    const saved = await save([prepare(`UPDATE google_cloud_connections SET token_sealed = ? WHERE ${owns}`).bind(sealed, ...match()),
      prepare('DELETE FROM google_cloud_refresh_leases WHERE tenant_id = ? AND lease_id = ?').bind(TENANT, lease)]);
    if (saved.results[0]?.meta?.changes !== 1) return retry('connection_changed');
    const check = await db.prepare('SELECT token_sealed FROM google_cloud_connections WHERE tenant_id = ?').bind(TENANT).first();
    if (check?.token_sealed !== sealed) return retry('connection_changed');
    return { accessToken: next.access_token };
  } catch {
    // No raw provider errors or credential values cross this boundary.
    if (writer && lease) { try { await release(); } catch { /* bounded lease expires after a closed gate */ } }
    return retry('google_connection_unavailable');
  }
}
