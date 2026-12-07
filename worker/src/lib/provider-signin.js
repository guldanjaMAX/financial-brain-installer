// Only structured provider codes cross this boundary. HTTP 401/403, timeouts,
// missing credentials and arbitrary error sentences cannot prove a lapsed grant.
export const PROVIDER_AUTH_CODES = Object.freeze({
  google: ['invalid_grant', 'revoked_consent'],
  microsoft: ['invalid_grant', 'revoked_consent', 'interaction_required', 'consent_required', 'login_required',
    'AADSTS50076', 'AADSTS50079', 'AADSTS50158', 'AADSTS65001', 'AADSTS65004',
    'AADSTS70043', 'AADSTS700082', 'AADSTS700084'],
});
export const signInProvider = kind => ['gmail', 'drive', 'calendar'].includes(kind) ? 'google'
  : kind === 'microsoft' ? 'microsoft' : null;
export const closedAuthCode = (provider, code) => PROVIDER_AUTH_CODES[provider]?.includes(code) ? code : null;

export function providerResponseAuthCode(provider, data, status) {
  if (status === 429 || status >= 500) return null;
  if (provider === 'microsoft' && Array.isArray(data?.error_codes)) {
    for (const n of data.error_codes) {
      const code = Number.isSafeInteger(n) && closedAuthCode(provider, `AADSTS${n}`);
      if (code) return code;
    }
  }
  return closedAuthCode(provider, data?.error) || closedAuthCode(provider, data?.suberror);
}

export function providerAuthCode(error, kind) {
  const provider = signInProvider(kind);
  for (let n = 0; error && n < 5; n++, error = error.cause) {
    if (error.status === 429 || error.status >= 500) continue;
    const code = closedAuthCode(provider, error.providerAuthCode) || closedAuthCode(provider, error.googleError)
      || closedAuthCode(provider, error.code);
    if (code) return code;
  }
  return null;
}

export function signInAttemptStatement(prepare, { source, kind, attemptId, startedAt, attemptedAt, code, success },
  { admission = '1', bindings = [] } = {}) {
  const provider = signInProvider(kind);
  if (!provider) return null;
  const safeCode = closedAuthCode(provider, code);
  return prepare(`INSERT INTO provider_signin_attempts
    (source,attempt_id,provider,code,category,started_at,attempted_at) SELECT ?,?,?,?,?,?,? WHERE ${admission}
    ON CONFLICT(source,attempt_id) DO NOTHING`)
    .bind(source, attemptId, provider, safeCode, safeCode ? 'sign_in_required' : success ? 'success' : 'other',
      startedAt, attemptedAt, ...bindings);
}

function missingTable(error) {
  return /no such table[^\n]*provider_signin_attempts/i.test(String(error?.message || ''));
}
const iso = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000 ? new Date(value).toISOString() : null;

// Two completed attempts per registered source, via the source/time index.
// Ordering by start time prevents a late older finalizer replacing a new result.
export async function sourceSignIns(env) {
  try {
    const { results } = await env.DB.prepare(`SELECT s.name AS source,a.provider,a.code,a.category,a.attempted_at,
      (SELECT p.category FROM provider_signin_attempts p WHERE p.source=s.name AND p.provider=a.provider
        ORDER BY p.started_at DESC,p.attempt_id DESC LIMIT 1 OFFSET 1) AS previous_category,
      (SELECT p.attempted_at FROM provider_signin_attempts p WHERE p.source=s.name AND p.provider=a.provider AND p.category='success'
        ORDER BY p.started_at DESC,p.attempt_id DESC LIMIT 1) AS success_at
      FROM sources s JOIN provider_signin_attempts a ON a.source=s.name AND a.attempt_id=(
        SELECT p.attempt_id FROM provider_signin_attempts p WHERE p.source=s.name
          AND p.provider=CASE WHEN s.kind='microsoft' THEN 'microsoft' ELSE 'google' END
          ORDER BY p.started_at DESC,p.attempt_id DESC LIMIT 1)
      WHERE s.kind IN ('drive','gmail','calendar','microsoft')`).all();
    return new Map((results || []).map(row => [row.source, {
      needsYou: row.category === 'sign_in_required' && row.previous_category === 'sign_in_required',
      detail: { provider: row.provider, code: closedAuthCode(row.provider, row.code), category: row.category,
        last_attempt_at: iso(row.attempted_at), last_success_at: iso(row.success_at) },
    }]));
  } catch (error) {
    if (missingTable(error)) return new Map(); // Readable during the Worker-first upgrade.
    throw error;
  }
}

export const signInCopy = provider => `Needs you: sign in to ${provider === 'google' ? 'Google' : 'Microsoft'} again`;
export const reconnectUrl = provider => provider === 'google' ? '/app?view=access&google=manage'
  : '/app?view=access&provider=microsoft';

export async function publicSignIns(env) {
  const states = await sourceSignIns(env);
  const worst = new Map();
  for (const row of states.values()) if (row.needsYou) {
    const prior = worst.get(row.detail.provider);
    if (!prior || row.detail.last_attempt_at > prior.last_attempt_at) worst.set(row.detail.provider, row.detail);
  }
  return [...worst.values()].sort((a, b) => a.provider.localeCompare(b.provider));
}

export function signInHelpLine(value, index) {
  if (!value || !Object.hasOwn(PROVIDER_AUTH_CODES, value.provider) ||
      !['sign_in_required', 'success', 'other'].includes(value.category) ||
      value.code !== null && !closedAuthCode(value.provider, value.code)) return null;
  const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(Date.parse(value)).toISOString() === value ? value : 'unknown';
  return `Source ${index} sign-in: provider: ${value.provider}; code: ${value.code ?? 'none'}; category: ${value.category}; last_attempt_at: ${stamp(value.last_attempt_at)}; last_success_at: ${stamp(value.last_success_at)}`;
}

export function isSignInHelpLine(line) {
  const match = /^Source ([1-9]\d{0,5}) sign-in: provider: (google|microsoft); code: ([A-Za-z_0-9]+); category: (sign_in_required|success|other); last_attempt_at: ([^;]+); last_success_at: ([^;]+)$/.exec(line);
  if (!match) return false;
  return signInHelpLine({ provider: match[2], code: match[3] === 'none' ? null : match[3],
    category: match[4], last_attempt_at: match[5], last_success_at: match[6] }, Number(match[1])) === line;
}
