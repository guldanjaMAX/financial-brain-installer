// Public metadata is a domain claim, never proof of the native binary or the
// process listening on a loopback callback. No ambient fetch/DNS is permitted.
import { connectorNow, connectorRenewalEnabled } from './connections.js';

const MAX_BYTES = 5 * 1024;
const DEADLINE_MS = 3000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHE_ENTRIES = 128;
const decision = (env, kind) => env.OAUTH_CLIENT_METADATA?.decision?.(kind);
const invalid = () => { throw new Error('invalid client metadata'); };

export function metadataEnabled(env) {
  const adapter = env.OAUTH_CLIENT_METADATA;
  return connectorRenewalEnabled(env) && typeof adapter?.resolve === 'function' &&
    typeof adapter?.fetch === 'function' && adapter?.cache instanceof Map;
}

export function publicAddress(value) {
  if (typeof value !== 'string' || value.includes('%')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    const a = value.split('.').map(Number);
    if (a.some((n, i) => n > 255 || String(n) !== value.split('.')[i])) return false;
    const [x, y, z] = a;
    return !(x === 0 || x === 10 || x === 127 || x >= 224 ||
      (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) ||
      (x === 172 && y >= 16 && y <= 31) || (x === 192 && (y === 0 || y === 168 ||
        (y === 88 && z === 99))) || (x === 198 && (y === 18 || y === 19 || (y === 51 && z === 100))) ||
      (x === 203 && y === 0 && z === 113));
  }
  // Only global unicast IPv6, excluding translation/tunnel and special blocks.
  // URL parsing validates the full address, including compressed syntax.
  try {
    const host = new URL('https://[' + value + ']/').hostname.slice(1, -1);
    const head = parseInt(host.split(':')[0], 16);
    if (head < 0x2000 || head > 0x3fff || head === 0x2002 || head === 0x3fff) return false;
    if (head === 0x2001) {
      const second = parseInt(host.split(':')[1] || '0', 16);
      if (second < 0x200 || second === 0xdb8) return false;
    }
    return true;
  } catch { return false; }
}

function metadataUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return invalid();
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search || url.pathname === '/') return invalid();
  // Reject path normalization rather than silently identify a different URL.
  if (url.href !== value) return invalid();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host.includes('.') && !host.includes(':')) return invalid();
  if (/(^|\.)(localhost|local|internal|home|lan)$/.test(host) || host.endsWith('.')) return invalid();
  if ((/^[\d.]+$/.test(host) || host.includes(':')) && !publicAddress(host)) return invalid();
  return url;
}

export function validRedirectUri(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return !url.username && !url.password && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && loopback));
  } catch { return false; }
}

export function redirectMatches(registered, actual) {
  if (!validRedirectUri(registered) || !validRedirectUri(actual)) return false;
  if (registered === actual) return true;
  const a = new URL(registered), b = new URL(actual);
  // Portless native IP registrations admit the ephemeral listener port only.
  // Explicit ports, localhost, HTTPS, path and query remain exact.
  if (a.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(a.hostname) || a.port) return false;
  b.port = '';
  return b.href === a.href && registered === a.href && actual === new URL(actual).href;
}

function validateDocument(doc, id) {
  if (!doc || Array.isArray(doc) || typeof doc !== 'object' || doc.client_id !== id ||
      typeof doc.client_name !== 'string' || !doc.client_name.trim() || doc.client_name.length > 120 ||
      !Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length || doc.redirect_uris.length > 10 ||
      !doc.redirect_uris.every(validRedirectUri) ||
      (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== 'none') ||
      Object.hasOwn(doc, 'client_secret') || Object.hasOwn(doc, 'client_secret_expires_at') ||
      (doc.response_types !== undefined && (!Array.isArray(doc.response_types) || doc.response_types.length !== 1 || doc.response_types[0] !== 'code')) ||
      (doc.grant_types !== undefined && (!Array.isArray(doc.grant_types) || !doc.grant_types.includes('authorization_code') ||
        doc.grant_types.some(type => !['authorization_code', 'refresh_token'].includes(type))))) return invalid();
  // No logo, URI, issuer, vendor badge or attestation claim is fetched/trusted.
  return { client_id: id, client_name: doc.client_name, redirect_uris: [...doc.redirect_uris] };
}

async function retrieve(env, id) {
  const adapter = env.OAUTH_CLIENT_METADATA;
  const controller = new AbortController();
  let timeout, reader, lastResponse;
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => { controller.abort(); reject(new Error('metadata deadline')); }, DEADLINE_MS);
  });
  const bounded = promise => Promise.race([promise, deadline]);
  try {
    let target = metadataUrl(id), redirects = 0;
    while (true) {
      decision(env, 'network');
      const host = target.hostname.replace(/^\[|\]$/g, '');
      const addresses = await bounded(adapter.resolve(host, { signal: controller.signal }));
      if (!Array.isArray(addresses) || !addresses.length || addresses.length > 16 || !addresses.every(publicAddress)) return invalid();
      // Trusted adapter MUST pin the selected address and TLS hostname, report
      // the connected peer, disable redirects, and honor cancellation. A normal
      // fetch after a separate DNS lookup is not an acceptable implementation.
      const result = await bounded(adapter.fetch(target.href, {
        addresses: Object.freeze([...addresses]), signal: controller.signal, redirect: 'manual',
        credentials: 'omit', headers: { Accept: 'application/json' },
      }));
      const response = result?.response;
      lastResponse = response;
      if (!response || !addresses.includes(result.peerAddress) || !publicAddress(result.peerAddress) || response.redirected) return invalid();
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        void response.body?.cancel().catch(() => {});
        const location = response.headers.get('Location');
        if (!location || redirects++ >= 2) return invalid();
        const next = metadataUrl(new URL(location, target).href);
        if (next.origin !== target.origin) return invalid();
        target = next; continue;
      }
      if (response.status !== 200 || !/^application\/(?:[a-z0-9.-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('Content-Type') || '')) return invalid();
      const declared = response.headers.get('Content-Length');
      if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BYTES)) return invalid();
      if (!response.body) return invalid();
      reader = response.body.getReader();
      const chunks = []; let bytes = 0;
      while (true) {
        const { value, done } = await bounded(reader.read());
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) return invalid();
        chunks.push(value);
      }
      const merged = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
      const document = validateDocument(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(merged)), id);
      const control = response.headers.get('Cache-Control') || '';
      const maxAge = /(?:^|,)\s*max-age\s*=\s*(\d+)\s*(?:,|$)/i.exec(control);
      const age = Number(response.headers.get('Age') || 0);
      const ttl = /(?:^|,)\s*(?:no-store|no-cache)\b/i.test(control) || !maxAge || !Number.isFinite(age) || age < 0 ? 0 :
        Math.min(CACHE_TTL_MS, Math.max(0, Number(maxAge[1]) - age) * 1000);
      return { document, until: connectorNow(env) + ttl };
    }
  } finally {
    clearTimeout(timeout); controller.abort();
    if (reader) void reader.cancel().catch(() => {});
    else if (lastResponse?.body) void lastResponse.body.cancel().catch(() => {});
  }
}

export async function resolveOAuthClient(env, clientId) {
  decision(env, 'identity');
  // URL-shaped IDs always resolve through CIMD. Never let a stored URL row
  // bypass a failed/expired network policy, nor let DCR choose its own ID.
  if (/^[a-z][a-z\d+.-]*:/i.test(clientId)) {
    if (!metadataEnabled(env)) return null;
    decision(env, 'network');
    try {
      metadataUrl(clientId);
      const cache = env.OAUTH_CLIENT_METADATA.cache;
      const cached = cache.get(clientId);
      let entry = cached?.until > connectorNow(env) ? cached : null;
      if (!entry) {
        cache.delete(clientId); entry = await retrieve(env, clientId);
        if (entry.until > connectorNow(env)) {
          while (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
          cache.set(clientId, structuredClone(entry));
        }
      }
      const doc = validateDocument(entry.document, clientId);
      // Persist for epoch/revocation joins only; later CIMD validation always
      // re-resolves above. Refreshing metadata cannot reset the client's epoch.
      await env.DB.prepare(`INSERT INTO oauth_clients(client_id, client_name, redirect_uris, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(client_id) DO UPDATE SET
        client_name = excluded.client_name, redirect_uris = excluded.redirect_uris`)
        .bind(doc.client_id, doc.client_name, JSON.stringify(doc.redirect_uris), connectorNow(env)).run();
      return { ...doc, identity_origin: new URL(clientId).origin, registration: 'metadata' };
    } catch { return null; }
  }
  const row = await env.DB.prepare('SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?')
    .bind(String(clientId || '')).first();
  if (!row) return null;
  return { ...row, redirect_uris: JSON.parse(row.redirect_uris), registration: 'stored', identity_origin: null };
}

export function parseOAuthScope(requested) {
  const tokens = String(requested || '').split(/\s+/).filter(Boolean);
  const profiles = tokens.filter(value => value !== 'offline_access');
  return { profile: profiles.length ? profiles.join(' ') : 'librarian', offline: tokens.includes('offline_access') };
}

export function authorizationRedirect(callback, fields, issuer) {
  const url = new URL(callback);
  url.searchParams.delete(fields.error ? 'code' : 'error');
  for (const [key, value] of Object.entries({ ...fields, iss: issuer })) {
    if (value) url.searchParams.set(key, value); else url.searchParams.delete(key);
  }
  return url.href;
}
