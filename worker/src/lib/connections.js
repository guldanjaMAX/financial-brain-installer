// What can reach this brain right now, besides the owner's own devices.
//
// An owner asks this question about APPS ("is Claude still connected?"), not
// about tokens. A connector refreshes its token routinely, so a token list
// would show the same app several times and imply activity that is really just
// bookkeeping. Every row here is one app.
//
// Default-policy token liveness has three checks:
//
//   1. revoked_at set        — the owner disconnected it here
//   2. expires_at passed     — it aged out
//   3. session_generation is behind — "Sign out everywhere" bumped the counter
//
// Pilot rows additionally require a live refresh family and connection epoch.
// The third leaves the row looking untouched. Listing it as connected would be
// exactly the wrong lie to tell on a page whose entire job is answering "who
// has access", so generation is part of the liveness test, not an afterthought.

import { sessionGeneration } from "./auth-store.js";
import { profileFromScope, profileHas } from "./agent-authority.js";
import { securityRun, securityBatch } from './security-audit.js';

// Runtime dependency injection for offline expiry/race proofs. Request data
// cannot set this clock; production uses the platform clock.
export const connectorRenewalEnabled = env => (env.BRAIN_CONNECTOR_CONSENT_PILOT === "1" || env.CONNECTOR_RENEWAL_PILOT === "1");
export const connectorNow = env => typeof env.OAUTH_CLOCK?.now === "function" ? env.OAUTH_CLOCK.now() : Date.now();

// Before migration 0076 there cannot be a pilot credential. Only that exact
// missing-column case may retry the original legacy query. Other failures
// propagate, and a migrated database always excludes pilot credentials.
export async function legacyOAuthRead(env, sql, bindings, method = "first", execute = null) {
  const read = statement => execute ? execute(statement) : statement[method]();
  try { return await read(env.DB.prepare(sql).bind(...bindings)); }
  catch (error) {
    if (!/no such column: (?:t\.)?(?:family_id|resource)\b/i.test(String(error?.message || error))) throw error;
    return read(env.DB.prepare(sql.replace(/ AND (?:t\.)?family_id IS NULL| AND resource IS NULL/g, ""))
      .bind(...bindings));
  }
}

// A successful pilot approval is a durable cutover for this client. Turning
// the feature off cannot restore its older, broader unbound credentials.
export async function legacyConnectionAllowed(env, clientId) {
  try {
    const row = await env.DB.prepare("SELECT renewal_required FROM oauth_clients WHERE client_id = ?")
      .bind(clientId).first();
    return row?.renewal_required !== 1;
  } catch (error) {
    if (/no such column: renewal_required\b/i.test(String(error?.message || error))) return true;
    throw error;
  }
}


/** Apps holding a live grant, most recently active first. */
export async function listConnections(env) {
  if (!connectorRenewalEnabled(env)) return legacyListConnections(env);
  const generation = await sessionGeneration(env);
  const { results = [] } = await env.DB.prepare(
    `SELECT t.client_id,
            c.client_name,
            GROUP_CONCAT(DISTINCT t.scope) AS scopes,
            MIN(t.created_at)              AS connected_at,
            MAX(t.last_used_at)            AS last_used_at
       FROM (
         SELECT f.client_id, f.scope, f.created_at,
                (SELECT MAX(t.last_used_at) FROM oauth_tokens t WHERE t.family_id = f.family_id) AS last_used_at
           FROM oauth_refresh_families f JOIN oauth_clients c ON c.client_id = f.client_id
          WHERE f.revoked_at IS NULL AND f.expires_at > ? AND f.session_generation = ?
            AND f.authorization_epoch = c.authorization_epoch
       ) t
       LEFT JOIN oauth_clients c ON c.client_id = t.client_id
      GROUP BY t.client_id
      ORDER BY MAX(COALESCE(t.last_used_at, t.created_at)) DESC`,
  ).bind(connectorNow(env), generation).all();

  const legacy = await legacyListConnections(env);
  return [...describeConnections(results), ...legacy].sort((a, b) =>
    (b.last_used_at ?? b.connected_at ?? 0) - (a.last_used_at ?? a.connected_at ?? 0));
}

/** Disconnect one app. Idempotent, and safe to call on an already-dead grant.
 *
 *  Until this existed, `oauth_tokens.revoked_at` was read by
 *  validateConnectorToken but written by nothing, so the consent screen's
 *  promise that a grant can be revoked from Settings had no mechanism behind
 *  it. */
export async function revokeConnection(env, clientId) {
  const now = connectorNow(env), id = String(clientId);
  // The epoch and every current bearer/renewal family change together. Codes
  // and displayed consent receipts retain their old epoch and cannot revive.
  let results;
  try { results = await securityBatch(env, { kind: 'disconnect', action: 'connection_revoke', actor: id }, [
    env.DB.prepare("UPDATE oauth_clients SET authorization_epoch = authorization_epoch + 1 WHERE client_id = ?").bind(id),
    env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL").bind(now, id),
    env.DB.prepare("UPDATE oauth_refresh_families SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL").bind(now, id),
  ]); } catch (error) {
    if (connectorRenewalEnabled(env) || !/no such column: authorization_epoch\b/i.test(String(error?.message || error))) throw error;
    const result = await securityRun(env, { kind: 'disconnect', action: 'connection_revoke', actor: id },
      env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL").bind(now, id));
    return { revoked: true, tokens: result?.meta?.changes ?? 0 };
  }
  // The app can ask for access again through the normal consent screen; this
  // revokes the grant it holds, it does not ban the app.
  return { revoked: true, tokens: results[1]?.meta?.changes ?? 0 };
}

async function legacyListConnections(env) {
  const generation = await sessionGeneration(env);
  const { results = [] } = await legacyOAuthRead(env,
    `SELECT t.client_id,
            c.client_name,
            GROUP_CONCAT(DISTINCT t.scope) AS scopes,
            MIN(t.created_at)              AS connected_at,
            MAX(t.last_used_at)            AS last_used_at
       FROM oauth_tokens t
       LEFT JOIN oauth_clients c ON c.client_id = t.client_id
      WHERE t.revoked_at IS NULL AND t.family_id IS NULL
        AND t.expires_at > ?
        AND t.session_generation = ?
      GROUP BY t.client_id
      ORDER BY MAX(COALESCE(t.last_used_at, t.created_at)) DESC`,
  [connectorNow(env), generation], "all");

  const allowed = await Promise.all(results.map(row => legacyConnectionAllowed(env, row.client_id)));
  return describeConnections(results.filter((_row, index) => allowed[index]));
}

function describeConnections(results) {
  return results.map((row) => {
    // One token has exactly one profile. An app may have several live tokens
    // after reconnecting, so Settings reports every live profile instead of
    // inventing a combined profile that no individual token holds.
    const profiles = [...new Set(String(row.scopes || "").split(",").map(profileFromScope))].sort();
    return {
      client_id: row.client_id,
      // A client that never sent a name during registration is still a real
      // grant; say so rather than rendering a blank row.
      name: row.client_name || "an unnamed app",
      profiles,
      can_write: profiles.some((profile) => profileHas(profile, "curated:write")),
      can_diagnose: profiles.some((profile) => profileHas(profile, "diagnostics:read")),
      can_preview_deletion: profiles.some((profile) => profileHas(profile, "corpus:delete:preview")),
      connected_at: row.connected_at ?? null,
      last_used_at: row.last_used_at ?? null,
    };
  });
}
