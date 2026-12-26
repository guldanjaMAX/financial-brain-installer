import { sourceArrivals } from './source-arrivals.js';
// The public projection has one switch. No stored text or identity is returned.
export const healthCausesEnabled = env => env.HEALTH_CAUSES_ENABLED == null || env.HEALTH_CAUSES_ENABLED === '1';
export const HEALTH_DAILY_PATH = '/api/admin/brain/health-daily';
const DAILY_EVENT_SOURCE = 'health:daily:v1';
const DAILY_EVENT = 'health_daily_v1';
export const DAILY_RESULTS = Object.freeze(['complete','partial','deferred','failed','definition_obsolete']);
export const LOCAL_VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?![\s\S])/u;
const MAX_AGE = 876000;
const HOUR = 3600000;
// A daily gets three hours to start, finish or try again before it counts as missed.
export const DAILY_MISSED_AFTER_H = 3;
// Tools from before the due time was sent: one day plus the same three hours.
const DAILY_MISSED_AGE_H = 24 + DAILY_MISSED_AFTER_H;
export const DAILY_MISSED = "Your automatic update is running late. Keep your computer on and stay signed in so it can try again.";
export const DAILY_MISSED_REPAIR = "Your automatic update needs a small repair. Open Claude Code for desktop and type “Help with my Brain”.";
/** One calm sentence for the owner, or null. Unknown is never called missed. */
export const dailyMissedSentence = causes => causes?.daily_missed !== true ? null
  : causes.daily_last_result === 'definition_obsolete' ? DAILY_MISSED_REPAIR : DAILY_MISSED;
const dueTime = value => typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value)) &&
  new Date(Date.parse(value)).toISOString() === value ? Date.parse(value) : null;
export function healthAge(value, now, unit = 3600000) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time <= now ? Math.min(MAX_AGE, Math.floor((now-time)/unit)) : null;
}

export async function dailyHealthCauses(env, active, now) {
  if (!healthCausesEnabled(env)) return {};
  const unknown = {daily_last_run_age_h:null,daily_last_result:'unknown',local_version:null,daily_missed:null};
  if (!active) return unknown;
  try {
    // Turning the daily off clears the expectation of its sources. An owner who
    // did that is not missing anything.
    const row = await env.DB.prepare(`SELECT at AS observed_at,detail,EXISTS(SELECT 1 FROM sources
        WHERE expected_refresh_seconds=86400 AND kind NOT IN
          ('bank_activity','custom_api','imessage','whatsapp','zoom','quickbooks')) AS scheduled
      FROM source_events WHERE source_name=? AND event=? ORDER BY at DESC,id DESC LIMIT 1`)
      .bind(DAILY_EVENT_SOURCE,DAILY_EVENT).first();
    if (!row) return {...unknown,daily_last_result:'never'};
    const detail=typeof row.detail === 'string' && row.detail.length<=128 ? JSON.parse(row.detail) : null;
    const age=healthAge(row.observed_at,now);
    if (age === null || !detail || !DAILY_RESULTS.includes(detail.result) ||
        typeof detail.local_version !== 'string' || !LOCAL_VERSION.test(detail.local_version)) return unknown;
    // Only yes or no is public. The due time itself stays in the database.
    const due=dueTime(detail.due_at);
    const missed=row.scheduled !== 0 && detail.due_at !== null &&
      (due === null ? age >= DAILY_MISSED_AGE_H : now > due+DAILY_MISSED_AFTER_H*HOUR);
    return {daily_last_run_age_h:age,daily_last_result:detail.result,local_version:detail.local_version,daily_missed:missed};
  } catch { return unknown; }
}

export async function handleHealthDaily(env, request) {
  const reply = (code,status) => new Response(JSON.stringify({code}), {
    status,headers:{'Content-Type':'application/json','Cache-Control':'private, no-store'},
  });
  if (!healthCausesEnabled(env)) return reply('disabled',404);
  if (env.STORAGE !== 'd1' || env.VECTOR_DRAIN_MODE === 'paused-for-upgrade') return reply('unavailable',503);
  if (request.method !== 'POST') return reply('method_not_allowed',405);
  // Bound actual streamed bytes; Content-Length alone is not authority.
  let body;
  try {
    const reader=request.body?.getReader();
    if (!reader) return reply('invalid_receipt',400);
    let bytes=0; const chunks=[];
    while (true) {
      const part=await reader.read(); if (part.done) break;
      bytes+=part.value.byteLength;
      if (bytes>256) { await reader.cancel(); return reply('invalid_receipt',400); }
      chunks.push(part.value);
    }
    const all=new Uint8Array(bytes); let offset=0;
    for(const chunk of chunks) {all.set(chunk,offset);offset+=chunk.byteLength;}
    body=JSON.parse(new TextDecoder().decode(all));
  } catch {return reply('invalid_receipt',400);}
  // The due time is optional: older tools do not send it. Null means no daily is planned.
  const hasDue=!!body && typeof body === 'object' && Object.hasOwn(body,'due_at');
  if (hasDue && body.due_at !== null) {
    const due=dueTime(body.due_at);
    if (due === null || Math.abs(due-Date.now()) > 48*HOUR) return reply('invalid_receipt',400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== (hasDue?3:2) ||
      !DAILY_RESULTS.includes(body.result) || typeof body.local_version !== 'string' || !LOCAL_VERSION.test(body.local_version)) return reply('invalid_receipt',400);
  try {
    // A reserved event in the existing source-scoped index survives busy logs.
    // Do not create a source row or advance any source/answer coverage clock.
    await env.DB.prepare('INSERT INTO source_events(source_name,event,at,detail) VALUES(?,?,?,?)')
      .bind(DAILY_EVENT_SOURCE,DAILY_EVENT,new Date(Date.now()).toISOString(),
        JSON.stringify({result:body.result,local_version:body.local_version,...(hasDue?{due_at:body.due_at}:{})})).run();
    return reply('recorded',200);
  } catch { return reply('unavailable',503); }
}

export function externalHealthSources(env) {
  try {
    const value=JSON.parse(env.HEALTH_CAUSES_EXTERNAL_SOURCES || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length>256 ||
        Object.entries(value).some(([key,writer])=>!key || key.length>256 || !['routine','manual'].includes(writer))) return {};
    return value;
  } catch { return {}; }
}

/**
 * One rule for "this source needs somebody". Public health and the checkup both ask it.
 * Only a source with a schedule can be late. One without never loads by itself, so its
 * age says nothing. A load that failed, is held or waits for a sign-in always counts.
 */
export const sourceNeedsYou = (state, scheduled) => ['broken','review','needs_you'].includes(state) ||
  (scheduled && ['stale','never_synced'].includes(state));

const SOURCE_REASONS = ['review_required','login_required','refresh_failed','never_synced','overdue','unregistered','updating','not_scheduled','history_unproven'];
const STATE_OF = {review_required:'review',login_required:'needs_you',refresh_failed:'broken',never_synced:'never_synced',overdue:'stale'};
// A load that saved its place, or a chat that is still open, goes on by itself.
const GOES_ON = ['DRIVE_CHECKPOINT_PENDING','DRIVE_FOLDER_REVIEW_PENDING','DROPBOX_CHECKPOINT_PENDING','IMESSAGE_OPEN_CONVERSATIONS'];
/** It goes on, unless nothing ran and nothing new came in for one and a half times its schedule. */
function goesOn(row, every, now) {
  const times=[row.last_run_at,sourceArrivals(row,now).newest]
    .map(at=>typeof at === 'string' ? Date.parse(at) : at ?? NaN).filter(at=>at<=now);
  return GOES_ON.includes(row.stale_reason) && every>0 && now-Math.max(...times)<=every*1500;
}
// A source that still brings records in needs nobody, also while its full check is
// open. Its age is the age of the newest record, not of that check.
export function sourceHealthProjection(rows, assess, now, external) {
  const registered = row => row.registered !== 0 && row.registered !== false && String(row.registered) !== '0';
  const outside = row => registered(row) && Object.hasOwn(external,row.name);
  const managed=rows.filter(row=>!outside(row));
  const assessment=assess(managed,{now});
  let needs=0, oldest=0, ageUnknown=false; const reasons=[];
  for(const row of managed) {
    const own=assess([row],{now});
    const types=new Set(own.gaps.map(gap=>gap.type));
    const every=Number(row.expected_refresh_seconds) || 0, retired=Boolean(row.retired_at);
    const reason=!retired && row.stale_reason === 'SAFETY_REVIEW_REQUIRED' ? 'review_required'
      : !retired && ['AUTH_EXPIRED','AUTH_REQUIRED','REMOTE_PERMISSION_DENIED'].includes(row.stale_reason) ? 'login_required'
      : types.has('sync_review') ? 'review_required'
      : own.gaps.some(gap=>gap.still_arriving) ? 'updating'
      : types.has('sync_broken') ? 'refresh_failed'
      : types.has('source_unregistered') ? 'unregistered'
      : types.has('sync_in_progress') || goesOn(row,every,now) ? 'updating'
      : !every && !retired ? 'not_scheduled'
      : types.has('never_synced') ? 'never_synced'
      : own.counts.stale ? 'overdue'
      : types.has('history_unproven') ? 'history_unproven' : 'none';
    reasons.push(reason);
    // Records without a registry entry have no state of their own. Somebody has to connect them.
    if (sourceNeedsYou(STATE_OF[reason],every>0) || reason === 'unregistered') needs++;
    if (own.counts.stale && reason !== 'not_scheduled') {
      const newest=sourceArrivals(row,now).newest;
      const age=newest === null ? null : healthAge(new Date(newest).toISOString(),now,86400000);
      if (age === null) ageUnknown=true; else oldest=Math.max(oldest,age);
    }
  }
  return {...assessment.counts,total:assessment.counts.total+rows.filter(outside).length,
    sources_external:rows.filter(outside).length,sources_needs_you:needs,
    sources_oldest_stale_days:ageUnknown?null:oldest,
    sources_worst_reason:SOURCE_REASONS.find(reason=>reasons.includes(reason)) || 'none'};
}
