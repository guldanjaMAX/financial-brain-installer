import { reviewedDriveScope, driveHistoryError } from './drive-history-protocol.js';
import { driveAccountIdOK } from './drive-account-identity.js';

/** Owner-local policy attestation. The fingerprint is checked against the
 * existing checkpoint by the CLI; D1 independently fences account and scope.
 * It is not an assertion of complete coverage and is never stored separately. */
export function normalizeLocalDriveScope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== 'account_id,grant_generation,policy_fingerprint,scope' ||
      !driveAccountIdOK(value.account_id) || !Number.isSafeInteger(value.grant_generation) ||
      value.grant_generation < 1 || typeof value.policy_fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.policy_fingerprint)) throw driveHistoryError();
  return {...value,scope:reviewedDriveScope(value.scope)};
}

/** Selection lists are sets in the existing local policy fingerprint.
 * Compare both scopes by that rule without rewriting an enrolled binding. */
export function sameDriveScope(left, right) {
  const canonical=input=>Object.fromEntries(Object.entries(reviewedDriveScope(input))
    .map(([key,value])=>[key,Array.isArray(value)?[...value].sort():value]));
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

export async function localDriveScopeStatements(env, source, value) {
  const proof = normalizeLocalDriveScope(value), encoded = JSON.stringify(proof.scope);
  const saved = await env.DB.prepare('SELECT kind,scope FROM sources WHERE name=?').bind(source).first();
  // An ordinary local run may change selections. This is policy metadata,
  // never a coverage certificate. History enrollment separately admits NULL
  // only once and rejects every non-NULL mismatch.
  if (saved && saved.kind !== 'drive') throw driveHistoryError();
  const account = await env.DB.prepare('SELECT account_id,grant_generation FROM drive_source_accounts WHERE source=?').bind(source).first();
  if (account?.account_id !== proof.account_id || account?.grant_generation !== proof.grant_generation) throw driveHistoryError();
  return [env.DB.prepare(`INSERT INTO refresh_run_lock(id) VALUES(CASE WHEN
    EXISTS(SELECT 1 FROM drive_source_accounts WHERE source=?1 AND account_id=?2 AND grant_generation=?3)
    AND NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source=?1)
    AND EXISTS(SELECT 1 FROM sources WHERE name=?1 AND kind='drive' AND scope IS ?4)
    THEN 1 ELSE json_extract('{}','drive-scope-fence') END) ON CONFLICT(id) DO NOTHING`)
    .bind(source,proof.account_id,proof.grant_generation,saved?.scope ?? null),
  env.DB.prepare("UPDATE sources SET scope=?2 WHERE name=?1 AND kind='drive' AND scope IS NOT ?2").bind(source,encoded)];
}

export async function readLocalDriveScope(env, source, value) {
  const proof=normalizeLocalDriveScope(value);
  const saved=await env.DB.prepare(`SELECT s.scope,a.account_id,a.grant_generation FROM sources s
    JOIN drive_source_accounts a ON a.source=s.name WHERE s.name=?1 AND s.kind='drive'
    AND NOT EXISTS(SELECT 1 FROM refresh_sources WHERE source=?1)`).bind(source).first();
  if (saved?.scope !== JSON.stringify(proof.scope) || saved.account_id !== proof.account_id ||
      saved.grant_generation !== proof.grant_generation) throw driveHistoryError();
  return {...proof,scope:JSON.parse(saved.scope)};
}
