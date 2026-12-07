/** Cloudflare account proof -> exact Worker/D1 -> ephemeral browser enrollment.
 * No admin-key fallback, Brain HTTP request, stored code, or mail transport.
 */
import { randomBytes, createHash } from 'node:crypto';
import { withCloudflareOAuthSession, cloudflareOAuthRequest } from './cloudflare-oauth-session.mjs';
const fail = code => { throw new Error(code); };
const digest = value => createHash('sha256').update(value).digest('hex');
const ACCOUNT = /^[a-f0-9]{32}$/;
function safeOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && url.origin === value && !url.username && !url.password) return url;
  } catch { /* sanitized configuration refusal below */ }
  fail('recovery_origin_invalid');
}
const DATABASE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function recoveryAuthorization({ installation, origin, generation, now = Date.now() }) {
  const parsed = safeOrigin(origin);
  if (!ACCOUNT.test(installation || '') || parsed.protocol !== 'https:' || parsed.origin !== origin ||
      !Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(now) || now < 0) fail('recovery_binding_invalid');
  const ceremony = randomBytes(32).toString('base64url'), challenge = randomBytes(32).toString('base64url');
  return { ceremony, challenge, statement: {
    sql: `INSERT INTO owner_recovery_ceremonies
      (ceremony_hash, installation, origin, prior_generation, challenge, created_at, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ? FROM install_state i, ingest_removal_generation r
      WHERE i.id=1 AND r.id=1 AND i.schema_version>=84 AND i.session_generation=? AND r.instance=?`,
    params: [digest(ceremony), installation, origin, generation, challenge, now, now + 300000, generation, installation],
  } };
}

export async function runPasskeyRecovery({ manifest }, {
  withSession = withCloudflareOAuthSession, controlRequest = cloudflareOAuthRequest,
  presentCeremony, now = Date.now, oauthOptions = {},
} = {}) {
  const cf = manifest?.infrastructure?.cloudflare;
  const accountId = cf?.account_id, databaseId = cf?.d1_database_id, worker = manifest?.brain?.worker_name;
  const domain = manifest?.brain?.domain;
  const origin = domain ? (domain.startsWith('https://') ? domain : `https://${domain}`) : null;
  if (!ACCOUNT.test(accountId || '') || !DATABASE.test(databaseId || '') ||
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(worker || '') || !origin ||
      !safeOrigin(origin) ||
      !/^financial-brain-[a-f0-9]{24}$/.test(cf.auth_profile || '') ||
      typeof presentCeremony !== 'function') fail('recovery_configuration_required');
  const target = await withSession({
    ...oauthOptions, profile: cf.auth_profile, expectedAccountId: accountId,
    reauthorize: true, preflightMode: 'passkey-recovery', workersSubdomainRequired: false,
    action: async ({ account, token }) => {
      if (account?.id !== accountId) fail('recovery_account_mismatch');
      const prefix = `/accounts/${accountId}`, script = `${prefix}/workers/scripts/${encodeURIComponent(worker)}`;
      const request = (path, options) => controlRequest(path, token, { ...oauthOptions, ...options });
      const hostname = new URL(origin).hostname;
      if (hostname.endsWith('.workers.dev')) {
        const sub = await request(`${prefix}/workers/subdomain`), route = await request(`${script}/subdomain`);
        if (route?.enabled !== true || origin !== `https://${worker}.${sub?.subdomain}.workers.dev`) fail('recovery_target_mismatch');
      } else {
        const domains = await request(`${prefix}/workers/domains?service=${encodeURIComponent(worker)}`);
        if (!Array.isArray(domains) || domains.filter(d => d.service === worker && origin === `https://${d.hostname}` &&
            (d.environment === undefined || d.environment === 'production')).length !== 1) fail('recovery_target_mismatch');
      }
      const settings = await request(`${script}/settings`);
      const bindings = settings?.bindings?.filter(b => b.name === 'DB');
      if (bindings?.length !== 1 || bindings[0].type !== 'd1' ||
          (bindings[0].database_id ?? bindings[0].id) !== databaseId ||
          (bindings[0].id !== undefined && bindings[0].id !== databaseId)) fail('recovery_target_mismatch');
      const query = body => request(`${prefix}/d1/database/${databaseId}/query`, { method: 'POST', body });
      const read = await query({ sql: `SELECT r.instance AS installation, i.session_generation AS generation
        FROM ingest_removal_generation r, install_state i WHERE r.id=1 AND i.id=1`, params: [] });
      if (!Array.isArray(read) || read.length !== 1 || read[0].results?.length !== 1) fail('recovery_installation_invalid');
      const authorization = recoveryAuthorization({ ...read[0].results[0], origin, now: now() });
      const written = await query(authorization.statement);
      if (!Array.isArray(written) || written.length !== 1 || written[0].success !== true || written[0].meta?.changes !== 1)
        fail('recovery_authorization_unconfirmed');
      const verified = await query({ sql: 'SELECT ceremony_hash, installation, origin, prior_generation, challenge, created_at, expires_at FROM owner_recovery_ceremonies WHERE ceremony_hash=?',
        params: [authorization.statement.params[0]] });
      const fields = ['ceremony_hash', 'installation', 'origin', 'prior_generation', 'challenge', 'created_at', 'expires_at'];
      if (!Array.isArray(verified) || verified.length !== 1 || verified[0].results?.length !== 1 ||
          fields.some((field, index) => verified[0].results[0][field] !== authorization.statement.params[index]))
        fail('recovery_authorization_unconfirmed');
      return origin + '/auth/recovery#ceremony=' + authorization.ceremony;
    },
  });
  // withSession has zeroed the control token before a browser can wait on input.
  if (await presentCeremony(target) === false) fail('recovery_browser_not_opened');
  return { authorized: true, expires_in_seconds: 300, notification: 'queued_on_completion' };
}

/** Open only a loopback address in the OS browser command. The one-shot
 * redirect carries the capability in an HTTP response, never process argv.
 * Tests inject the listener and opener; they never bind or launch anything.
 */
export async function presentRecoveryCeremony(target, { createServer, openBrowser, timeoutMs = 120000 } = {}) {
  let parsed;
  try { parsed = new URL(target); } catch { fail('recovery_handoff_invalid'); }
  if (parsed.protocol !== 'https:' || parsed.pathname !== '/auth/recovery' || parsed.search ||
      !/^#ceremony=[A-Za-z0-9_-]{1,128}$/.test(parsed.hash) || typeof openBrowser !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000) fail('recovery_handoff_invalid');
  const makeServer = createServer ?? (await import('node:http')).createServer;
  return new Promise((resolve, reject) => {
    let finished = false, port, timer, server;
    const finish = success => {
      if (finished) return; finished = true; clearTimeout(timer);
      const settle = () => success ? resolve(true) : reject(new Error('recovery_handoff_unavailable'));
      try { server.close(settle); } catch { settle(); }
    };
    try {
      server = makeServer((request, response) => {
        const h = request.headers;
        if (finished || request.method !== 'GET' || request.url !== '/' || h.host !== `127.0.0.1:${port}` ||
            h['sec-fetch-site'] !== 'none' || h['sec-fetch-mode'] !== 'navigate' || !h.accept?.includes('text/html')) {
          response.writeHead(403, { 'Cache-Control': 'no-store', Connection: 'close' }); response.end(); return;
        }
        response.writeHead(302, { Location: target, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', Connection: 'close' });
        response.end(); finish(true);
      });
      server.on('error', () => finish(false));
      timer = setTimeout(() => finish(false), timeoutMs); timer.unref?.();
      server.listen(0, '127.0.0.1', () => {
        port = server.address()?.port;
        if (!Number.isInteger(port) || port < 1) { finish(false); return; }
        try { Promise.resolve(openBrowser(`http://127.0.0.1:${port}/`)).then(result => { if (result === false) finish(false); }, () => finish(false)); }
        catch { finish(false); }
      });
    } catch { finish(false); }
  });
}
