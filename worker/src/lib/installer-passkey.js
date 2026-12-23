import { passkeyFailure } from './crypto-boundary.js';
import { enrollmentCodeStatement, installerCredentialHash, randomToken, sha256Hex } from "./auth-store.js";
import { jsonResponse, privateNoStore } from "./core.js";
import { SESSION_COOKIE } from "./sessions.js";
import { securityBatch } from "./security-audit.js";

export const INSTALLER_ATTEMPT_PATH = "/api/admin/auth/installer-attempt";
export const INSTALLER_PASSKEY_PAGE = "/installer/passkey";
export const INSTALLER_UNAVAILABLE = "installer_passkey_unavailable";
const INVITE_PREFIX = "installer_";
const ATTEMPT_TTL_MS = 15 * 60 * 1000;

function validAttempt(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{24}$/.test(value);
}

function validAccount(value) {
  return typeof value === "string" && /^[0-9a-fA-F]{32}$/.test(value);
}

function exactOrigin(url) {
  return url.protocol === "https:" && !url.port && !url.username && !url.password;
}

export function installerBrowserRequest(request, url) {
  return exactOrigin(url) && request.headers.get("Origin") === url.origin &&
    request.headers.get("X-Brain-App") === "1";
}

export function installerSessionPresent(request) {
  return (request.headers.get("Cookie") || "").split(";").some(
    (cookie) => cookie.trimStart().startsWith(SESSION_COOKIE + "="),
  );
}

function isInstallerInvite(code) {
  return /^installer_[A-Za-z0-9_-]{32}$/.test(code);
}

function statusResponse(data, status = 200) {
  return privateNoStore(jsonResponse(data, status));
}

async function findAttempt(env, attemptId, rpId) {
  return env.DB.prepare(
    "SELECT * FROM installer_auth_attempts WHERE attempt_id = ? AND rp_id = ?",
  ).bind(attemptId, rpId).first();
}

/** The router has already verified the full admin key. */
export async function handleInstallerAttempt(env, request, url, path) {
  if (!exactOrigin(url) || url.search) return statusResponse({ code: "installer_binding_invalid" }, 400);
  try {
    if (path === INSTALLER_ATTEMPT_PATH && request.method === "POST") {
      const input = await request.json().catch(() => null);
      if (!validAccount(input?.account) || input.hostname !== url.hostname) {
        return statusResponse({ code: "installer_binding_invalid" }, 400);
      }
      const attempt = randomToken(18);
      const code = INVITE_PREFIX + randomToken(24);
      const createdAt = Date.now();
      const expiresAt = createdAt + ATTEMPT_TTL_MS;
      await securityBatch(env, { kind: 'sensitive_change', action: 'enrollment_issue' }, [
        await enrollmentCodeStatement(env, { code, expiresAt }),
        env.DB.prepare(
          `INSERT INTO installer_auth_attempts (attempt_id, account_id, rp_id, invite_hash, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(attempt, input.account, url.hostname, await sha256Hex(code), createdAt, expiresAt),
      ]);
      return statusResponse({
        attempt,
        rpId: url.hostname,
        expiresAt,
        url: `${url.origin}${INSTALLER_PASSKEY_PAGE}#attempt=${attempt}&enroll=${code}`,
      });
    }

    const match = /^\/api\/admin\/auth\/installer-attempt\/([A-Za-z0-9_-]{24})\/status$/.exec(path);
    if (!match || request.method !== "GET") return statusResponse({ code: "installer_route_invalid" }, 404);
    const account = request.headers.get("X-Installer-Account");
    if (!validAccount(account)) return statusResponse({ code: "installer_binding_invalid" }, 400);
    const row = await findAttempt(env, match[1], url.hostname);
    if (!row || row.account_id !== account) return statusResponse({ code: "installer_attempt_unknown" }, 404);

    const expired = row.expires_at <= Date.now();
    let enrollment = expired ? "expired" : "pending";
    let testSignIn = enrollment;
    if (row.enrolled_at !== null) {
      const devices = await env.DB.prepare(
        `SELECT credential_id, alg, public_key_jwk FROM owner_passkeys
          WHERE grant_id IS NULL AND document_grant_id IS NULL AND created_at = ?`,
      ).bind(row.enrolled_at).all();
      let live = false;
      for (const device of devices.results) {
        if (await installerCredentialHash(device.credential_id, device.alg, device.public_key_jwk) === row.credential_hash) {
          live = true;
          break;
        }
      }
      enrollment = live ? "verified" : "revoked";
      if (!live) testSignIn = "revoked";
      else if (row.test_signed_in_at !== null) testSignIn = "verified";
    }
    return statusResponse({ attempt: row.attempt_id, rpId: row.rp_id, enrollment, testSignIn, expiresAt: row.expires_at });
  } catch {
    return passkeyFailure('installer', { status: 503, code: INSTALLER_UNAVAILABLE, reason: 'unexpected_failure' });
  }
}

export class InstallerCeremonyError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** Bind a ceremony to the server-side attempt before issuing or consuming its challenge. */
export async function installerCeremony(env, request, url, payload, purpose) {
  const attemptId = payload?.installerAttempt;
  const code = purpose === "register" ? String(payload?.code || "") : "";
  if (attemptId === undefined && !isInstallerInvite(code)) return null;
  if (!installerBrowserRequest(request, url) || !validAttempt(attemptId)) {
    throw new InstallerCeremonyError("installer_binding_invalid");
  }
  if (installerSessionPresent(request)) {
    throw new InstallerCeremonyError("installer_signout_required");
  }
  const row = await findAttempt(env, attemptId, url.hostname);
  if (!row || row.expires_at <= Date.now() || row.test_signed_in_at !== null) {
    throw new InstallerCeremonyError("installer_attempt_inactive");
  }
  if (purpose === "register") {
    if (!isInstallerInvite(code) || await sha256Hex(code) !== row.invite_hash) {
      throw new InstallerCeremonyError("installer_enrollment_mismatch");
    }
    if (row.enrolled_at !== null) throw new InstallerCeremonyError("installer_already_enrolled");
  } else if (row.enrolled_at === null) {
    throw new InstallerCeremonyError("installer_enrollment_required");
  }
  return {
    attemptId, account: row.account_id, rpId: row.rp_id, inviteHash: row.invite_hash,
    credentialHash: row.credential_hash, purpose: `installer-${purpose}:${attemptId}`,
  };
}
