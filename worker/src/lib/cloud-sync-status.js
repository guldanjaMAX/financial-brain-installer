import {hasMicrosoftCalendarScope} from './microsoft-consent.js';
import {HELP_CALENDAR_CODES,HELP_CLOUD_FAILURE_CODES} from './help-intake-contract.js';
import {helpHttpFields} from './help-bank-codes.js';
export const OUTLOOK_ATTACHMENT_NOTE = 'Some attachment contents are not read. The emails themselves and the names of those files are in your Brain.';
export const SIMPLEFIN_PAYMENT_LINE = 'SimpleFIN says your plan needs payment. Sign in at SimpleFIN and check your plan.';
const failureCodes = {...HELP_CLOUD_FAILURE_CODES,
  simplefin: {...HELP_CLOUD_FAILURE_CODES.simplefin, payment: ['simplefin_payment_required']}};
/** Every refusal but a sign-in, a payment or a request limit, and every answer that never came or broke off. */
export const simpleFinGaveNoAnswer = code => HELP_CLOUD_FAILURE_CODES.simplefin.unavailable.includes(code);
export const SIMPLEFIN_NO_ANSWER = "SimpleFIN didn't answer our last update.";
export const simpleFinNoAnswerLine = day => `${SIMPLEFIN_NO_ANSWER} We'll try again ${day === 'today' ? 'today' : 'tomorrow'}. Your saved history is safe.`;
/** The number of SimpleFIN's answer in plain words. It stands beside the owner's sentences, not in them. */
export function simpleFinNumberLine(http) {
  const { http_status: number, http_redirect: elsewhere } = helpHttpFields(http);
  return !number ? null : elsewhere ? `SimpleFIN sent us to another address (number ${number}). We didn't go there.`
    : `SimpleFIN sent back the number ${number} instead of your bank records.`;
}

function isoTime(value) {
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time > 0 && time <= 8.64e15 ? new Date(time).toISOString() : null;
}

export function cloudSyncStatus(provider, code, attemptedAt, succeededAt, http, tryAgain) {
  if (!Object.hasOwn(failureCodes, provider)) return null;
  const attachmentNote = provider === 'microsoft' && code === 'OUTLOOK_ATTACHMENT_CONTENTS_NOT_READ';
  if (attachmentNote) code = null;
  const category = code == null ? null : Object.keys(failureCodes[provider]).find(key => failureCodes[provider][key].includes(code));
  return {
    provider,
    ...(attachmentNote ? { note: OUTLOOK_ATTACHMENT_NOTE } : {}),
    code: category ? code : code == null ? null : provider === 'microsoft' ? 'refresh_failed' : 'BANK_SYNC_FAILED',
    category: category ?? (code == null ? null : 'unavailable'),
    ...(code == null ? {} : helpHttpFields(http)),
    ...(provider === 'simplefin' && simpleFinGaveNoAnswer(code) ? { try_again: tryAgain === 'today' ? 'today' : 'tomorrow' } : {}),
    last_attempt_at: isoTime(attemptedAt),
    last_success_at: isoTime(succeededAt),
  };
}

export function cloudSyncLine(check) {
  if (!check) return null;
  const success = check.last_success_at;
  const words = check.code === 'simplefin_payment_required' ? SIMPLEFIN_PAYMENT_LINE : check.try_again ? simpleFinNoAnswerLine(check.try_again) : null;
  return [success ? `Synced in the cloud: ${success.slice(0, 10)} ${success.slice(11, 16)} UTC${words ? '.' : ''}` : null, words,
    words ? null : failureCodes[check.provider]?.throttled?.includes(check.code) ? 'Cloud sync is rate-limited, retrying later.'
      : check.code ? `Cloud sync needs attention (${check.code}).` : null, check.note].filter(Boolean).join(' ') || null;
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
