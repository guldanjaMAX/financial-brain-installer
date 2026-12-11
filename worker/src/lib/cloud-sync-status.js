import {hasMicrosoftCalendarScope} from './microsoft-consent.js';
import {HELP_CALENDAR_CODES} from './help-intake-contract.js';
export const OUTLOOK_ATTACHMENT_NOTE = 'Attachment contents are not read; email text and attachment details remain available.';
const failureCodes = {
  plaid: {
    reconnect: ['ITEM_LOGIN_REQUIRED', 'PENDING_EXPIRATION', 'USER_PERMISSION_REVOKED', 'ITEM_NOT_FOUND',
      'ACCESS_NOT_GRANTED', 'INVALID_ACCESS_TOKEN', 'BANK_ACCESS_REFERENCE_UNREADABLE'],
    throttled: ['RATE_LIMIT_EXCEEDED'],
    incomplete: ['BANK_SYNC_PARTIAL', 'INVALID_SYNC_PAGE'],
    setup: ['PLAID_ENVIRONMENT_NOT_CONFIGURED', 'PLAID_ENVIRONMENT_INVALID'],
  },
  simplefin: {
    reconnect: ['simplefin_login_required', 'BANK_ACCESS_REFERENCE_UNREADABLE'],
    throttled: ['simplefin_rate_limited', 'simplefin_daily_request_limit'],
    incomplete: ['BANK_SYNC_PARTIAL', 'simplefin_pending_response_unsupported', 'simplefin_currency_unsupported'],
    unavailable: ['simplefin_pull_refused', 'simplefin_pull_unavailable'],
  },
  microsoft: {
    reconnect: ['needs_reconnect'],
    setup: ['renew_credential'],
    throttled: ['throttled'],
    incomplete: ['not_found', 'content_safety', 'no_readable_body', 'cursor'],
    unavailable: ['provider_unavailable', 'refresh_failed'],
  },
};

function isoTime(value) {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > 0 && time <= 8.64e15 ? new Date(time).toISOString() : null;
}

export function cloudSyncStatus(provider, code, attemptedAt, succeededAt) {
  if (!Object.hasOwn(failureCodes, provider)) return null;
  const attachmentNote = provider === 'microsoft' && code === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ';
  if (attachmentNote) code = null;
  const category = code == null ? null : Object.keys(failureCodes[provider]).find(key => failureCodes[provider][key].includes(code));
  return {
    provider,
    ...(attachmentNote ? { note: OUTLOOK_ATTACHMENT_NOTE } : {}),
    code: category ? code : code == null ? null : provider === 'microsoft' ? 'refresh_failed' : 'BANK_SYNC_FAILED',
    category: category ?? (code == null ? null : 'unavailable'),
    last_attempt_at: isoTime(attemptedAt),
    last_success_at: isoTime(succeededAt),
  };
}

export function cloudSyncLine(check) {
  if (!check) return null;
  const success = check.last_success_at;
  return [success ? `Synced in the cloud: ${success.slice(0, 10)} ${success.slice(11, 16)} UTC` : null,
    check.code ? `Cloud sync needs attention (${check.code}).` : null, check.note].filter(Boolean).join(' ') || null;
}

export async function outlookCloudSync(env) {
  if (env.CLOUD_MICROSOFT_ENABLED !== '1') return null;
  const row = await env.DB.prepare(`SELECT r.last_attempt_at,r.last_success_at,r.last_failure_code,c.last_error,s.stale_reason
    FROM refresh_sources r LEFT JOIN microsoft_cloud_connections c ON c.tenant_id='primary'
    LEFT JOIN sources s ON s.name=r.source AND s.kind=r.kind
    WHERE r.source='outlook' AND r.kind='microsoft' AND r.mode='cloud'`).first();
  if (!row) return null;
  const code = row.last_error ?? row.last_failure_code ??
    (row.stale_reason === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ' ? row.stale_reason : null);
  return cloudSyncStatus('microsoft', code, row.last_attempt_at, row.last_success_at);
}

/** Read consent and calendar receipts independently of mail success. No tokens leave D1. */
export async function helpMicrosoftCalendarStatus(env, now = Date.now()) {
  const unavailable = {state:'unavailable',consent:'unavailable',reason_code:'NOT_RECORDED'};
  if (env.CLOUD_MICROSOFT_ENABLED !== '1') return unavailable;
  const connection = await env.DB.prepare(`SELECT scopes,last_error,
    token_sealed IS NOT NULL AS credential_present FROM microsoft_cloud_connections WHERE tenant_id='primary'`).first();
  if (!connection) return unavailable;
  if (!hasMicrosoftCalendarScope(connection.scopes)) return {state:'needs_you',consent:'missing',enrolled:false,reason_code:'MICROSOFT_CALENDAR_SCOPE_MISSING'};
  const row = await env.DB.prepare(`SELECT s.status,s.stale_reason,s.last_complete_sweep_at,
    r.source AS enrolled FROM sources s LEFT JOIN refresh_sources r ON r.source=s.name AND r.kind=s.kind AND r.mode='cloud'
    WHERE s.name='outlook-calendar' AND s.kind='microsoft'`).first();
  if (!connection.credential_present || connection.last_error) return {state:'needs_you',consent:'unavailable',enrolled:Boolean(row?.enrolled),reason_code:'AUTH_EXPIRED'};
  const success = isoTime(row?.last_complete_sweep_at);
  const complete = row?.status === 'ready' && row?.enrolled && !row.stale_reason && success && Date.parse(success) <= now;
  return {state:complete?'ok':'pending',consent:'granted',enrolled:Boolean(row?.enrolled),
    reason_code:HELP_CALENDAR_CODES.includes(row?.stale_reason)?row.stale_reason:complete?'CHECK_OK':'OUTLOOK_CALENDAR_REFRESH_PENDING',
    last_success_at:success && Date.parse(success)<=now?success:null};
}
