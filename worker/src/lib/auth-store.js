/**
 * auth-store — the D1 rows behind passkey access.
 *
 * Three small tables (migration 0014) in the OWNER'S database: enrolled
 * passkeys (public halves only), single-use challenges, and single-use
 * enrollment codes. Secrets are stored hashed: a challenge or enrollment
 * code read out of a stolen database backup opens nothing.
 *
 * Every function takes env and speaks plain SQL, and every function maps a
 * missing-table error to a single clear message, because an older install
 * whose operator has not run `brain setup` yet must say "run setup", not
 * throw SQL noise at an owner's sign-in screen.
 */

import { ownerActivityStatement } from "./owner-activity.js";
import { parseScope, scopeIsUnrestricted } from "./grants.js";
import { parseSourceIngest } from './source-ingest.js';
import { securityRun, securityBatch, securityFirst } from './security-audit.js';

const MIGRATION_HINT = "passkey tables are missing; run `brain setup <manifest>` to apply migration 0014";

function guard(error) {
  if (/no such table/i.test(String(error?.message || error))) {
    throw new Error(MIGRATION_HINT);
  }
  throw error;
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function installerCredentialHash(credentialId, alg, publicKeyJson) {
  return sha256Hex(JSON.stringify([credentialId, alg, publicKeyJson]));
}

export function randomToken(bytes = 32) {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  let ascii = "";
  for (const byte of raw) ascii += String.fromCharCode(byte);
  return btoa(ascii).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/* -------------------------------------------------------------- challenges */

export async function issueChallenge(env, purpose, ttlMs = 5 * 60 * 1000) {
  const challenge = randomToken(32);
  try {
    await securityRun(env, { kind: 'login', action: 'challenge_issue' }, env.DB.prepare(
      "INSERT INTO auth_challenges (challenge_hash, purpose, expires_at) VALUES (?, ?, ?)",
    ).bind(await sha256Hex(challenge), purpose, Date.now() + ttlMs));
  } catch (error) {
    guard(error);
  }
  return challenge;
}

/** Read-only preflight before an expensive cryptographic ceremony. */
export async function peekChallenge(env, challenge, purpose) {
  try {
    const row = await env.DB.prepare(
      `SELECT 1 AS valid FROM auth_challenges
        WHERE challenge_hash = ? AND purpose = ? AND expires_at > ? AND used_at IS NULL`,
    ).bind(await sha256Hex(challenge), purpose, Date.now()).first();
    return Boolean(row);
  } catch (error) {
    guard(error);
  }
}

/** Single use: the conditional delete is the decision, not a prior read. */
export async function consumeChallenge(env, challenge, purpose) {
  try {
    const hash = await sha256Hex(challenge);
    const result = await securityRun(env, { kind: 'login', action: 'challenge_consume' }, env.DB.prepare(
      `DELETE FROM auth_challenges
        WHERE challenge_hash = ? AND purpose = ? AND expires_at > ? AND used_at IS NULL`,
    ).bind(hash, purpose, Date.now()));
    return Number(result?.meta?.changes || 0) === 1;
  } catch (error) {
    guard(error);
  }
}

/* -------------------------------------------------------- enrollment codes */

export async function issueEnrollmentCode(env, options = {}) {
  const normalized = typeof options === "number" ? { ttlMs: options } : options || {};
  const ttlMs = normalized.ttlMs ?? 15 * 60 * 1000;
  const grantId = normalized.grantId ?? null;
  const documentGrantId = normalized.documentGrantId ?? null;
  if (grantId !== null && documentGrantId !== null) {
    throw new Error("an enrollment code cannot widen across two grant types");
  }
  const code = normalized.code || randomToken(24);
  try {
    await securityRun(env, { kind: 'sensitive_change', action: 'enrollment_issue', grant: grantId ?? documentGrantId }, env.DB.prepare(
      "INSERT INTO enrollment_codes (code_hash, expires_at, grant_id, document_grant_id) VALUES (?, ?, ?, ?)",
    ).bind(await sha256Hex(code), Date.now() + ttlMs, grantId, documentGrantId));
  } catch (error) {
    guard(error);
  }
  return code;
}

export async function enrollmentCodeStatement(env, {
  code, expiresAt, grantId = null, documentGrantId = null,
}) {
  if (grantId !== null && documentGrantId !== null) {
    throw new Error("an enrollment code cannot widen across two grant types");
  }
  return env.DB.prepare(
    "INSERT INTO enrollment_codes (code_hash, expires_at, grant_id, document_grant_id) VALUES (?, ?, ?, ?)",
  ).bind(await sha256Hex(code), expiresAt, grantId, documentGrantId);
}

/** Valid, unexpired, unused — WITHOUT consuming. A mistyped Face ID attempt
 *  must not burn the invite; only a completed verify consumes it. */
export async function peekEnrollmentCode(env, code) {
  try {
    const row = await env.DB.prepare(
      "SELECT expires_at, used_at, grant_id, document_grant_id FROM enrollment_codes WHERE code_hash = ?",
    ).bind(await sha256Hex(code)).first();
    return row && !row.used_at && Number(row.expires_at) > Date.now()
      ? { grantId: row.grant_id ?? null, documentGrantId: row.document_grant_id ?? null }
      : null;
  } catch (error) {
    guard(error);
  }
}

export async function consumeEnrollmentCode(env, code) {
  try {
    const hash = await sha256Hex(code);
    const now = Date.now();
    const row = await securityFirst(env, { kind: 'sensitive_change', action: 'enrollment_consume' }, env.DB.prepare(
      `UPDATE enrollment_codes SET used_at = ?
        WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?
        RETURNING grant_id, document_grant_id`,
    ).bind(now, hash, now));
    if (!row) return false;
    return { grantId: row.grant_id ?? null, documentGrantId: row.document_grant_id ?? null };
  } catch (error) {
    guard(error);
  }
}

/* ---------------------------------------------------------------- passkeys */

export async function storePasskey(env, {
  credentialId, jwk, alg, signCount, nickname, grantId = null, documentGrantId = null,
  securityEvent = null, ownerActivity = null, expectedGeneration = null, installerAttempt = null,
}) {
  if (grantId !== null && documentGrantId !== null) {
    throw new Error("a passkey cannot widen across two grant types");
  }
  try {
    const createdAt = Date.now();
    const safeNickname = String(nickname || "").slice(0, 60);
    const values = [credentialId, JSON.stringify(jwk), alg, signCount, safeNickname || null, createdAt, grantId, documentGrantId];
    // A stale enrollment aborts the whole batch, including its audit and
    // activity projections. Zero inserted rows must never look like a commit.
    const columns = "credential_id, public_key_jwk, alg, sign_count, nickname, created_at, grant_id, document_grant_id";
    const insertSql = expectedGeneration === null
      ? "INSERT INTO owner_passkeys (" + columns + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      : "WITH pending (" + columns + ") AS (VALUES (?, ?, ?, ?, ?, ?, ?, ?)) " +
        "INSERT INTO owner_passkeys (" + columns + ") SELECT credential_id, " +
        "CASE WHEN EXISTS (SELECT 1 FROM install_state WHERE id=1 AND session_generation=?) " +
        "THEN public_key_jwk ELSE NULL END, alg, sign_count, nickname, created_at, grant_id, document_grant_id FROM pending";
    const insert = env.DB.prepare(insertSql).bind(...values, ...(expectedGeneration === null ? [] : [expectedGeneration]));
    const statements = [];
    if (installerAttempt) {
      if (grantId !== null || documentGrantId !== null) throw new Error("installer passkeys must belong to the owner");
      const { attemptId, account, rpId, inviteHash } = installerAttempt;
      const credentialHash = await installerCredentialHash(credentialId, alg, JSON.stringify(jwk));
      statements.push(env.DB.prepare(
        `UPDATE installer_auth_attempts SET credential_hash = ?, enrolled_at = ?
          WHERE attempt_id = ? AND account_id = ? AND rp_id = ? AND invite_hash = ?
            AND expires_at > ? AND enrolled_at IS NULL AND test_signed_in_at IS NULL
            AND EXISTS (SELECT 1 FROM enrollment_codes WHERE code_hash = ? AND used_at IS NOT NULL
              AND grant_id IS NULL AND document_grant_id IS NULL)`,
      ).bind(credentialHash, createdAt, attemptId, account, rpId, inviteHash, createdAt, inviteHash));
      // Preserve combo5's recovery generation fence inside the same transaction.
      const generation = expectedGeneration === null ? "" :
        " AND EXISTS (SELECT 1 FROM install_state WHERE id=1 AND session_generation=?)";
      statements.push(env.DB.prepare(
        `INSERT INTO owner_passkeys (${columns}) VALUES (?, CASE WHEN changes() = 1${generation} THEN ? END, ?, ?, ?, ?, ?, ?)`,
      ).bind(values[0], ...(expectedGeneration === null ? [] : [expectedGeneration]), ...values.slice(1)));
    } else statements.push(insert);
    if (securityEvent) statements.push(passkeyEventStatement(env, securityEvent));
    if (ownerActivity) {
      const passkeyKey = (await sha256Hex(credentialId)).slice(0, 24);
      statements.push(ownerActivityStatement(env, {
        eventId: `activity:passkey-added:${passkeyKey}`,
        eventType: "passkey_added",
        entitySlug: ownerActivity.entitySlug || null,
        subjectKind: "passkey",
        subjectId: `passkey:${passkeyKey}`,
        displayLabel: safeNickname || ownerActivity.displayLabel || "Passkey device",
        occurredAt: new Date(createdAt).toISOString(),
      }));
    }
    const event = { kind: 'sensitive_change', action: 'passkey_store', grant: grantId ?? documentGrantId, actor: credentialId };
    const results = statements.length > 1 ? await securityBatch(env, event, statements) : [await securityRun(env, event, insert)];
    if (expectedGeneration !== null && Number(results[installerAttempt ? 1 : 0]?.meta?.changes) !== 1) throw new Error("passkey enrollment generation changed");
    if (installerAttempt) return Number(results[1]?.meta?.changes) === 1;
  } catch (error) {
    guard(error);
  }
}

/* ------------------------------------------------------- capability grants */

export async function findGrantByCredentialHash(env, tokenHash) {
  try {
    const row = await env.DB.prepare(
      `SELECT g.grant_id, g.display_name, g.capabilities, g.expires_at, g.revoked_at,
              g.scope_include, g.scope_exclude,
              c.revoked_at AS credential_revoked_at
         FROM grant_credentials c
         JOIN grants g ON g.grant_id = c.grant_id
        WHERE c.token_hash = ?`,
    ).bind(tokenHash).first();
    // Legacy grants retain their schema-15 lookup and behavior on older brains.
    // A scoped writer requires the additive binding read; failure never widens it.
    if (row && /source_ingest/.test(String(row.capabilities))) {
      const binding = await env.DB.prepare('SELECT source_ingest FROM grants WHERE grant_id=?').bind(row.grant_id).first();
      return { ...row, source_ingest: binding?.source_ingest };
    }
    return row;
  } catch (error) {
    guard(error);
  }
}

export async function createGrant(env, {
  grantId, displayName, relationship, capabilities, expiresAt, createdBy,
  scopeInclude = '{"all":true}', scopeExclude = "[]",
  sourceIngest = null,
}) {
  try {
    await securityRun(env, { kind: 'grant', action: 'grant_create', grant: grantId }, env.DB.prepare(
      `INSERT INTO grants (grant_id, display_name, relationship, capabilities, expires_at, created_at, created_by,
                           scope_include, scope_exclude${sourceIngest ? ', source_ingest' : ''})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${sourceIngest ? ', ?' : ''})`,
    ).bind(
      grantId, displayName, relationship || null, JSON.stringify(capabilities),
      expiresAt ?? null, Date.now(), createdBy, scopeInclude, scopeExclude,
      ...(sourceIngest ? [JSON.stringify(sourceIngest)] : []),
    ));
  } catch (error) {
    guard(error);
  }
}

export async function addGrantCredential(env, { tokenHash, grantId }) {
  try {
    await securityRun(env, { kind: 'grant', action: 'grant_credential', grant: grantId }, env.DB.prepare(
      "INSERT INTO grant_credentials (token_hash, grant_id, created_at) VALUES (?, ?, ?)",
    ).bind(tokenHash, grantId, Date.now()));
  } catch (error) {
    guard(error);
  }
}

export async function listGrants(env) {
  try {
    const { results } = await env.DB.prepare(
      `SELECT grant_id, display_name, relationship, capabilities, expires_at,
              created_at, revoked_at, last_used_at, scope_include, scope_exclude
         FROM grants ORDER BY created_at DESC`,
    ).all();
    return await Promise.all((results || []).map(async (row) => {
      const { scope_include: _include, scope_exclude: _exclude, ...grant } = row;
      if (/source_ingest/.test(String(row.capabilities))) {
        const binding = await env.DB.prepare('SELECT source_ingest FROM grants WHERE grant_id=?').bind(row.grant_id).first();
        return { ...grant, scope: { zones: [] }, source_ingest: parseSourceIngest(binding?.source_ingest) };
      }
      return { ...grant, scope: parseScope(row) };
    }));
  } catch (error) {
    guard(error);
  }
}

export async function revokeGrant(env, grantId) {
  try {
    const result = await securityRun(env, { kind: 'grant', action: 'grant_revoke', grant: grantId }, env.DB.prepare(
      "UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL",
    ).bind(Date.now(), grantId));
    return Boolean(result?.meta?.changes);
  } catch (error) {
    guard(error);
  }
}

export async function findGrantById(env, grantId) {
  try {
    return await env.DB.prepare(
      `SELECT grant_id, display_name, capabilities, expires_at, revoked_at,
              scope_include, scope_exclude
         FROM grants WHERE grant_id = ?`,
    ).bind(grantId).first();
  } catch (error) {
    guard(error);
  }
}

export async function findPasskey(env, credentialId) {
  try {
    const row = await env.DB.prepare(
      "SELECT credential_id, public_key_jwk, alg, sign_count, nickname, grant_id, document_grant_id FROM owner_passkeys WHERE credential_id = ?",
    ).bind(credentialId).first();
    if (!row) return null;
    return { ...row, jwk: JSON.parse(row.public_key_jwk) };
  } catch (error) {
    guard(error);
  }
}

export async function recordPasskeyUse(
  env, credentialId, previousSignCount, signCount, securityEvent = null, installerAttempt = null,
) {
  try {
    const lastUsedAt = Date.now();
    const update = env.DB.prepare(
      `UPDATE owner_passkeys SET sign_count = ?, last_used_at = ?
        WHERE credential_id = ? AND sign_count = ?`,
    ).bind(signCount, lastUsedAt, credentialId, previousSignCount);
    const statements = [];
    if (installerAttempt) {
      const { attemptId, account, rpId, inviteHash, alg, publicKeyJson } = installerAttempt;
      const credentialHash = await installerCredentialHash(credentialId, alg, publicKeyJson);
      // Select against the same owner credential and counter the verifier read.
      // A lost CAS or completed attempt changes no rows, including for a
      // synced credential that keeps reporting a zero counter.
      statements.push(env.DB.prepare(
        `UPDATE installer_auth_attempts SET test_signed_in_at = ?
          WHERE attempt_id = ? AND account_id = ? AND rp_id = ? AND invite_hash = ? AND credential_hash = ?
            AND enrolled_at IS NOT NULL AND test_signed_in_at IS NULL AND expires_at > ?
            AND EXISTS (
              SELECT 1 FROM owner_passkeys WHERE credential_id = ? AND sign_count = ?
                AND alg = ? AND public_key_jwk = ? AND created_at = installer_auth_attempts.enrolled_at
                AND grant_id IS NULL AND document_grant_id IS NULL
            )`,
      ).bind(lastUsedAt, attemptId, account, rpId, inviteHash, credentialHash, lastUsedAt,
        credentialId, previousSignCount, alg, publicKeyJson));
      statements.push(env.DB.prepare(
        `UPDATE owner_passkeys SET sign_count = ?, last_used_at = ? WHERE credential_id = ? AND sign_count = ? AND changes() = 1 AND grant_id IS NULL AND document_grant_id IS NULL`,
      ).bind(signCount, lastUsedAt, credentialId, previousSignCount));
      if (securityEvent) statements.push(passkeyEventStatement(env, securityEvent, true));
      const results = await securityBatch(env, { kind: 'login', action: 'passkey_use', grant: securityEvent?.grantId, actor: credentialId }, statements);
      return Number(results?.[1]?.meta?.changes || 0) === 1;
    }
    if (securityEvent) {
      statements.push(env.DB.prepare(
        `INSERT INTO passkey_security_events
         (event_id, occurred_at, rp_id, ceremony, stage, outcome, reason_code, duration_ms,
          principal_kind, grant_id)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           FROM owner_passkeys
          WHERE credential_id = ? AND sign_count = ?`,
      ).bind(
        ...passkeyEventBindings(securityEvent), credentialId, previousSignCount,
      ));
    }
    // D1 executes a batch as one transaction. Recording first against the
    // pre-update counter means a later serialized loser cannot copy the
    // winner's post-update state and emit a second success event. The event is
    // not observable unless the following CAS update commits with it.
    statements.push(update);
    const results = await securityBatch(env, { kind: 'login', action: 'passkey_use', grant: securityEvent?.grantId, actor: credentialId }, statements);
    const updateResult = results?.[statements.length - 1];
    return Number(updateResult?.meta?.changes || 0) === 1;
  } catch (error) {
    guard(error);
  }
}

export async function listPasskeys(env) {
  try {
    const rows = await env.DB.prepare(
      "SELECT credential_id, alg, nickname, grant_id, document_grant_id, created_at, last_used_at FROM owner_passkeys ORDER BY created_at",
    ).all();
    return rows?.results || [];
  } catch (error) {
    guard(error);
  }
}

export async function renamePasskey(env, credentialId, nickname) {
  try {
    const row = await env.DB.prepare(
      "SELECT credential_id, nickname FROM owner_passkeys WHERE credential_id = ?",
    ).bind(credentialId).first();
    if (!row) return { renamed: false, changed: false };
    const nextNickname = String(nickname || "").slice(0, 60);
    if (String(row.nickname || "") === nextNickname) return { renamed: true, changed: false };
    const passkeyKey = (await sha256Hex(credentialId)).slice(0, 24);
    const nicknameKey = (await sha256Hex(nextNickname)).slice(0, 16);
    const occurredAt = new Date().toISOString();
    await securityBatch(env, { kind: 'sensitive_change', action: 'passkey_rename', actor: credentialId }, [
      env.DB.prepare(
        "UPDATE owner_passkeys SET nickname = ? WHERE credential_id = ?",
      ).bind(nextNickname, credentialId),
      ownerActivityStatement(env, {
        eventId: `activity:passkey-renamed:${passkeyKey}:${nicknameKey}`,
        eventType: "passkey_renamed",
        subjectKind: "passkey",
        subjectId: `passkey:${passkeyKey}`,
        displayLabel: nextNickname || "Passkey device",
        occurredAt,
      }),
    ]);
    return { renamed: true, changed: true };
  } catch (error) {
    guard(error);
  }
}

/**
 * Deleting the LAST passkey is refused: it would lock the owner out until a
 * new invite, and "the system quietly made me unreachable" is exactly the
 * failure custody is supposed to prevent. Mint a new invite first.
 */
export async function revokePasskey(env, credentialId) {
  try {
    const row = await env.DB.prepare(
      "SELECT credential_id, nickname, grant_id, document_grant_id FROM owner_passkeys WHERE credential_id = ?",
    ).bind(credentialId).first();
    if (!row) return { removed: false, reason: "passkey not found" };
    const passkeyKey = (await sha256Hex(credentialId)).slice(0, 24);
    const occurredAt = new Date().toISOString();
    // A scoped credential is never an owner lockout safeguard. For an owner
    // credential, this predicate requires a different unrestricted owner
    // credential to exist in the same atomic transaction. Two concurrent
    // revocations can therefore remove at most one of the final two owners.
    const safePredicate = `(
      p.grant_id IS NOT NULL OR p.document_grant_id IS NOT NULL OR EXISTS (
        SELECT 1 FROM owner_passkeys other
         WHERE other.credential_id <> p.credential_id
           AND other.grant_id IS NULL AND other.document_grant_id IS NULL
      )
    )`;
    const activity = env.DB.prepare(
      `INSERT OR IGNORE INTO owner_activity_events
         (event_id, tenant_id, request_id, event_type, entity_slug,
          subject_kind, subject_id, display_label, occurred_at)
       SELECT ?, 'primary', NULL, 'passkey_revoked', NULL,
              'passkey', ?,
              COALESCE(NULLIF(p.nickname, ''),
                CASE WHEN p.grant_id IS NOT NULL OR p.document_grant_id IS NOT NULL
                     THEN 'Shared access passkey' ELSE 'Passkey device' END), ?
         FROM owner_passkeys p
        WHERE p.credential_id = ? AND ${safePredicate}`,
    ).bind(
      `activity:passkey-revoked:${passkeyKey}`, `passkey:${passkeyKey}`,
      occurredAt, credentialId,
    );
    const removal = env.DB.prepare(
      `DELETE FROM owner_passkeys
        WHERE credential_id = ? AND (
          grant_id IS NOT NULL OR document_grant_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM owner_passkeys other
             WHERE other.credential_id <> owner_passkeys.credential_id
               AND other.grant_id IS NULL AND other.document_grant_id IS NULL
          )
        )`,
    ).bind(credentialId);
    const results = await securityBatch(env, { kind: 'sensitive_change', action: 'passkey_revoke', actor: credentialId }, [activity, removal]);
    if (Number(results?.[1]?.meta?.changes || 0) !== 1) {
      return {
        removed: false,
        reason: "refusing to remove the last owner passkey; enroll another owner device or mint a new invite first",
      };
    }
    return { removed: true };
  } catch (error) {
    guard(error);
  }
}

/* ------------------------------------------------------ session generation */

export async function sessionGeneration(env) {
  try {
    const row = await env.DB.prepare("SELECT session_generation FROM install_state LIMIT 1").first();
    return Number(row?.session_generation || 1);
  } catch (error) {
    if (/no such column|no such table/i.test(String(error?.message || error))) return 1;
    throw error;
  }
}

export async function bumpSessionGeneration(env) {
  try {
    const nextGeneration = (await sessionGeneration(env)) + 1;
    const occurredAt = new Date().toISOString();
    await securityBatch(env, { kind: 'disconnect', action: 'sessions_revoke' }, [
      env.DB.prepare(
        "UPDATE install_state SET session_generation = COALESCE(session_generation, 1) + 1",
      ),
      // Legacy codes have no consent-time generation. Removing them in the
      // same transaction prevents a later exchange from acquiring the new one.
      // In-flight approvals/exchanges also fence their final writes by epoch.
      env.DB.prepare("DELETE FROM oauth_codes"),
      ownerActivityStatement(env, {
        eventId: `activity:sessions-revoked:${nextGeneration}`,
        eventType: "sessions_revoked",
        subjectKind: "sessions",
        subjectId: `generation:${nextGeneration}`,
        displayLabel: "Signed out everywhere",
        occurredAt,
      }),
    ]);
    return nextGeneration;
  } catch (error) {
    guard(error);
  }
}

/* --------------------------------------------------- privacy-safe telemetry */

function passkeyEventBindings({
  rpId, ceremony, stage, outcome, reasonCode, durationMs = null,
  principalKind = "unknown", grantId = null,
}) {
  return [
    `pse_${randomToken(18)}`, Date.now(), String(rpId || "unknown").slice(0, 253),
    ceremony, stage, outcome, String(reasonCode || "unspecified").slice(0, 80),
    durationMs === null ? null : Math.max(0, Math.round(Number(durationMs) || 0)),
    principalKind, grantId,
  ];
}

function passkeyEventStatement(env, event, onlyAfterChange = false) {
  return env.DB.prepare(
    `INSERT INTO passkey_security_events
     (event_id, occurred_at, rp_id, ceremony, stage, outcome, reason_code, duration_ms,
      principal_kind, grant_id)
     ${onlyAfterChange
       ? "SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1"
       : "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"}`,
  ).bind(...passkeyEventBindings(event));
}

export async function recordPasskeySecurityEvent(env, {
  rpId, ceremony, stage, outcome, reasonCode, durationMs = null,
  principalKind = "unknown", grantId = null,
}) {
  try {
    await passkeyEventStatement(env, {
      rpId, ceremony, stage, outcome, reasonCode, durationMs, principalKind, grantId,
    }).run();
  } catch (error) {
    guard(error);
  }
}

export async function passkeySecurityStatus(env, rpId) {
  try {
    const [deviceRows, eventRows] = await Promise.all([
      env.DB.prepare(
        `SELECT CASE WHEN document_grant_id IS NULL AND grant_id IS NULL THEN 'owner' ELSE 'grant' END principal_kind,
                count(*) count
         FROM owner_passkeys GROUP BY principal_kind`,
      ).all(),
      env.DB.prepare(
        `SELECT ceremony, stage, outcome, rp_id, count(*) count,
                min(duration_ms) min_duration_ms, avg(duration_ms) avg_duration_ms,
                max(duration_ms) max_duration_ms, max(occurred_at) last_at
         FROM passkey_security_events
         GROUP BY ceremony, stage, outcome, rp_id
         ORDER BY last_at DESC LIMIT 100`,
      ).all(),
    ]);
    const devices = { owner: 0, grant: 0 };
    for (const row of deviceRows?.results || []) devices[row.principal_kind] = Number(row.count || 0);
    const events = eventRows?.results || [];
    return {
      status: "ready",
      rp_id: rpId,
      proof: {
        configured: Boolean(env.SESSION_SIGNING_KEY),
        locally_verified: events.some((event) => event.outcome === "succeeded"),
        live_proven: false,
      },
      devices,
      ceremonies: events.map((event) => ({
        ceremony: event.ceremony,
        stage: event.stage,
        outcome: event.outcome,
        rp_id: event.rp_id,
        count: Number(event.count || 0),
        last_at: Number(event.last_at || 0),
        timing_ms: {
          min: event.min_duration_ms === null ? null : Number(event.min_duration_ms),
          average: event.avg_duration_ms === null ? null : Number(Number(event.avg_duration_ms).toFixed(1)),
          max: event.max_duration_ms === null ? null : Number(event.max_duration_ms),
        },
      })),
      privacy: "No credential ids, challenges, assertions, public keys, IP addresses, user agents, questions, answers, or document content are recorded here.",
    };
  } catch (error) {
    guard(error);
  }
}

/* --------------------------------------------------------------- zones */

export const ZONE_PROJECTION_REPAIR_BATCH_SIZE = 1000;

export async function assignZone(env, { source, zone }) {
  try {
    const now = Date.now();
    const at = new Date(now).toISOString();
    // sources.zone is the authorization authority used by both reads and
    // writes. Keep its small mutation atomic with zone registration, and make
    // the insert conditional so a typo cannot create an orphan zone. Existing
    // document and chunk projections are repaired in bounded pages: a mature
    // source can contain millions of chunks, so one unbounded UPDATE would
    // exceed a Worker request. Repeating the same idempotent command converges
    // old rows, while migration 0033 keeps newly inserted rows in step.
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO zones (zone, label, created_at)
         SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM sources WHERE name = ?)
         ON CONFLICT(zone) DO NOTHING`,
      ).bind(zone, zone, now, source),
      env.DB.prepare("UPDATE sources SET zone = ? WHERE name = ?").bind(zone, source),
      env.DB.prepare(
        `UPDATE documents SET zone = ?
          WHERE doc_uid IN (
            SELECT doc_uid FROM documents
             WHERE source = ? AND deleted_at IS NULL AND zone IS NOT ?
               AND EXISTS (SELECT 1 FROM sources WHERE name = ?)
             ORDER BY doc_uid LIMIT ${ZONE_PROJECTION_REPAIR_BATCH_SIZE}
          )`,
      ).bind(zone, source, zone, source),
      env.DB.prepare(
        `UPDATE chunks SET zone = ?
          WHERE id IN (
            SELECT id FROM chunks
             WHERE source = ? AND zone IS NOT ?
               AND EXISTS (SELECT 1 FROM sources WHERE name = ?)
             ORDER BY id LIMIT ${ZONE_PROJECTION_REPAIR_BATCH_SIZE}
          )`,
      ).bind(zone, source, zone, source),
      // A repeated assignment can repair the next 1,000 legacy projections
      // while sources.zone itself stays unchanged. Record that supported
      // mutation in the same transaction so a concurrent bounded diagnosis
      // can invalidate its mixed pages without making row-local zones an
      // authorization input.
      env.DB.prepare(
        `INSERT INTO source_events (source_name,event,at,detail)
         SELECT ?, 'zone', ?, 'zone assignment and bounded projection repair'
          WHERE EXISTS (SELECT 1 FROM sources WHERE name = ?)`,
      ).bind(source, at, source),
      env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM documents WHERE source = ? AND deleted_at IS NULL) AS documents,
           (SELECT COUNT(*) FROM chunks WHERE source = ?) AS chunks,
           (SELECT COUNT(*) FROM documents WHERE source = ? AND deleted_at IS NULL AND zone IS NOT ?) AS projection_documents,
           (SELECT COUNT(*) FROM chunks WHERE source = ? AND zone IS NOT ?) AS projection_chunks`,
      ).bind(source, source, source, zone, source, zone),
    ]);
    const sourceUpdate = results?.[1];
    if (Number(sourceUpdate?.meta?.changes || 0) !== 1) {
      const error = new Error("source is not registered");
      error.code = "ZONE_SOURCE_NOT_FOUND";
      throw error;
    }
    const repairedDocuments = Number(results?.[2]?.meta?.changes || 0);
    const repairedChunks = Number(results?.[3]?.meta?.changes || 0);
    const counts = results?.[5]?.results?.[0] || {};
    const projectionDocuments = Number(counts.projection_documents || 0);
    const projectionChunks = Number(counts.projection_chunks || 0);
    return {
      source,
      zone,
      documents: Number(counts.documents || 0),
      chunks: Number(counts.chunks || 0),
      projection_repaired: {
        documents: repairedDocuments,
        chunks: repairedChunks,
      },
      projection_pending: {
        documents: projectionDocuments,
        chunks: projectionChunks,
      },
      projection_repair_required: projectionDocuments > 0 || projectionChunks > 0,
    };
  } catch (error) {
    guard(error);
  }
}

export async function listZones(env) {
  try {
    const { results } = await env.DB.prepare(
      `WITH document_counts AS (
         SELECT source, COUNT(*) AS documents
           FROM documents
          WHERE deleted_at IS NULL
          GROUP BY source
       ), chunk_counts AS (
         SELECT source, COUNT(*) AS chunks
           FROM chunks
          GROUP BY source
       )
       SELECT COALESCE(s.zone, '(unzoned)') AS zone,
              COUNT(*) AS sources,
              COALESCE(SUM(d.documents), 0) AS documents,
              COALESCE(SUM(c.chunks), 0) AS chunks
         FROM sources s
         LEFT JOIN document_counts d ON d.source = s.name
         LEFT JOIN chunk_counts c ON c.source = s.name
        GROUP BY COALESCE(s.zone, '(unzoned)')
        ORDER BY chunks DESC, zone`,
    ).all();
    return results || [];
  } catch (error) {
    guard(error);
  }
}

/**
 * Aggregate proof for the owner-facing access-zone status.
 *
 * `sources.zone` remains the authorization authority. The document and chunk
 * zone columns are derived projections, so readiness requires every live row
 * to agree with its registered source rather than trusting those columns on
 * their own. Counts stay aggregate-only: this route must not turn an access
 * check into a source or document inventory. This exact audit is intentionally
 * O(corpus) and belongs only on the explicit zones/check route. Do not call it
 * from a polled health or owner-status surface; materialize counters first if
 * it ever needs to become a routine read.
 */
export async function accessZoneReadiness(env) {
  try {
    const row = await env.DB.prepare(
      `WITH source_counts AS (
         SELECT COUNT(*) AS registered,
                SUM(CASE WHEN zone IS NOT NULL AND trim(zone) != '' THEN 1 ELSE 0 END) AS zoned,
                SUM(CASE WHEN zone IS NULL OR trim(zone) = '' THEN 1 ELSE 0 END) AS unzoned
           FROM sources
       ), document_counts AS (
         SELECT COUNT(*) AS total,
                SUM(CASE WHEN s.name IS NULL THEN 1 ELSE 0 END) AS unregistered,
                SUM(CASE WHEN s.name IS NOT NULL AND d.zone IS NOT s.zone THEN 1 ELSE 0 END) AS projection_drift
           FROM documents d
           LEFT JOIN sources s ON s.name = d.source
          WHERE d.deleted_at IS NULL
       ), chunk_counts AS (
         SELECT COUNT(*) AS total,
                SUM(CASE WHEN s.name IS NULL THEN 1 ELSE 0 END) AS unregistered,
                SUM(CASE WHEN s.name IS NOT NULL AND c.zone IS NOT s.zone THEN 1 ELSE 0 END) AS projection_drift
           FROM chunks c
           LEFT JOIN sources s ON s.name = c.source
       )
       SELECT source_counts.registered AS registered_sources,
              source_counts.zoned AS zoned_sources,
              source_counts.unzoned AS unzoned_sources,
              document_counts.total AS documents,
              document_counts.unregistered AS unregistered_documents,
              document_counts.projection_drift AS document_projection_drift,
              chunk_counts.total AS chunks,
              chunk_counts.unregistered AS unregistered_chunks,
              chunk_counts.projection_drift AS chunk_projection_drift
         FROM source_counts, document_counts, chunk_counts`,
    ).first();

    const counts = {
      sources: {
        registered: Number(row?.registered_sources || 0),
        zoned: Number(row?.zoned_sources || 0),
        unzoned: Number(row?.unzoned_sources || 0),
      },
      documents: {
        total: Number(row?.documents || 0),
        unregistered: Number(row?.unregistered_documents || 0),
        projection_drift: Number(row?.document_projection_drift || 0),
      },
      chunks: {
        total: Number(row?.chunks || 0),
        unregistered: Number(row?.unregistered_chunks || 0),
        projection_drift: Number(row?.chunk_projection_drift || 0),
      },
    };

    const empty = counts.sources.registered === 0
      && counts.documents.total === 0
      && counts.chunks.total === 0;
    const projectionGap = counts.documents.unregistered > 0
      || counts.documents.projection_drift > 0
      || counts.chunks.unregistered > 0
      || counts.chunks.projection_drift > 0;

    let state;
    if (empty) {
      state = "empty";
    } else if (projectionGap) {
      state = "needs_review";
    } else if (counts.sources.zoned === 0) {
      state = "not_configured";
    } else if (counts.sources.unzoned > 0
      || counts.sources.zoned !== counts.sources.registered) {
      state = "needs_review";
    } else {
      state = "ready";
    }

    return {
      state,
      ready: state === "ready",
      authorization_authority: "source_registry",
      counts,
    };
  } catch (error) {
    guard(error);
  }
}

/** Zone names that currently protect at least one registered source. */
export async function assignedZoneNames(env) {
  try {
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT zone FROM sources
        WHERE zone IS NOT NULL AND trim(zone) != ''
        ORDER BY zone`,
    ).all();
    return (results || []).map((row) => row.zone);
  } catch (error) {
    guard(error);
  }
}

export async function sourcesInScope(env, scope) {
  if (scopeIsUnrestricted(scope)) {
    try {
      const { results } = await env.DB.prepare("SELECT name FROM sources").all();
      return (results || []).map((row) => row.name);
    } catch (error) {
      guard(error);
    }
  }
  const include = Array.isArray(scope.zones) ? scope.zones.filter(Boolean) : [];
  const exclude = Array.isArray(scope.exclude) ? scope.exclude.filter(Boolean) : [];
  if (scope.all === true) {
    // Invalid exclusions must not turn an explicitly scoped grant into all.
    if (!exclude.length) return [];
    try {
      const sql =
        `SELECT name FROM sources ` +
        `WHERE zone IS NOT NULL AND trim(zone) != '' AND zone NOT IN (${exclude.map(() => "?").join(",")})`;
      const { results } = await env.DB.prepare(sql).bind(...exclude).all();
      return (results || []).map((row) => row.name);
    } catch (error) {
      guard(error);
    }
  }
  if (!include.length) return [];
  try {
    const inList = include.map(() => "?").join(",");
    let sql = `SELECT name FROM sources WHERE zone IN (${inList})`;
    const binds = [...include];
    if (exclude.length) {
      sql += ` AND zone NOT IN (${exclude.map(() => "?").join(",")})`;
      binds.push(...exclude);
    }
    const { results } = await env.DB.prepare(sql).bind(...binds).all();
    return (results || []).map((row) => row.name);
  } catch (error) {
    guard(error);
  }
}

/** Fence an already-authorized owner invitation transaction at its commit. */
export function ownerInvitationDatabase(DB, generation) {
  const wrap = base => ({
    prepare: (...args) => base.prepare(...args),
    ...(typeof base.exec === 'function' ? { exec: (...args) => base.exec(...args) } : {}),
    ...(typeof base.withSession === 'function' ? { withSession: (...args) => wrap(base.withSession(...args)) } : {}),
    async batch(statements) {
      const operation = crypto.randomUUID();
      const results = await base.batch([
        base.prepare(`INSERT INTO owner_auth_epoch_guards (operation_id, generation)
          VALUES (?, (SELECT session_generation FROM install_state WHERE id=1 AND session_generation=?))`).bind(operation, generation),
        ...statements,
        base.prepare('DELETE FROM owner_auth_epoch_guards WHERE operation_id=?').bind(operation),
      ]);
      return results.slice(1, -1);
    },
  });
  return wrap(DB);
}
