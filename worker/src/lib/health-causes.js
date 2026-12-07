// The public projection has one switch. No stored text or identity is returned.
export const healthCausesEnabled = env => env.HEALTH_CAUSES_ENABLED == null || env.HEALTH_CAUSES_ENABLED === '1';
export const HEALTH_DAILY_PATH = '/api/admin/brain/health-daily';
const DAILY_EVENT_SOURCE = 'health:daily:v1';
const DAILY_EVENT = 'health_daily_v1';
export const DAILY_RESULTS = Object.freeze(['complete','partial','deferred','failed','definition_obsolete']);
export const LOCAL_VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?![\s\S])/u;
const MAX_AGE = 876000;
export function healthAge(value, now, unit = 3600000) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time <= now ? Math.min(MAX_AGE, Math.floor((now-time)/unit)) : null;
}

export async function dailyHealthCauses(env, active, now) {
  if (!healthCausesEnabled(env)) return {};
  const unknown = {daily_last_run_age_h:null,daily_last_result:'unknown',local_version:null};
  if (!active) return unknown;
  try {
    const row = await env.DB.prepare(`SELECT at AS observed_at,detail FROM source_events
      WHERE source_name=? AND event=? ORDER BY at DESC,id DESC LIMIT 1`)
      .bind(DAILY_EVENT_SOURCE,DAILY_EVENT).first();
    if (!row) return {...unknown,daily_last_result:'never'};
    const detail=typeof row.detail === 'string' && row.detail.length<=128 ? JSON.parse(row.detail) : null;
    const age=healthAge(row.observed_at,now);
    if (age === null || !detail || !DAILY_RESULTS.includes(detail.result) ||
        typeof detail.local_version !== 'string' || !LOCAL_VERSION.test(detail.local_version)) return unknown;
    return {daily_last_run_age_h:age,daily_last_result:detail.result,local_version:detail.local_version};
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
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 2 ||
      !DAILY_RESULTS.includes(body.result) || typeof body.local_version !== 'string' || !LOCAL_VERSION.test(body.local_version)) return reply('invalid_receipt',400);
  try {
    // A reserved event in the existing source-scoped index survives busy logs.
    // Do not create a source row or advance any source/answer coverage clock.
    await env.DB.prepare('INSERT INTO source_events(source_name,event,at,detail) VALUES(?,?,?,?)')
      .bind(DAILY_EVENT_SOURCE,DAILY_EVENT,new Date(Date.now()).toISOString(),
        JSON.stringify({result:body.result,local_version:body.local_version})).run();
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

const SOURCE_REASONS = ['review_required','login_required','refresh_failed','not_scheduled','never_synced','overdue','unregistered','updating','history_unproven'];
export function sourceHealthProjection(rows, assess, now, external) {
  const registered = row => row.registered !== 0 && row.registered !== false && String(row.registered) !== '0';
  const outside = row => registered(row) && Object.hasOwn(external,row.name);
  const managed=rows.filter(row=>!outside(row));
  const assessment=assess(managed,{now});
  let needs=0, oldest=0, ageUnknown=false; const reasons=[];
  for(const row of managed) {
    const own=assess([row],{now});
    const types=new Set(own.gaps.map(gap=>gap.type));
    const reason=row.stale_reason === 'SAFETY_REVIEW_REQUIRED' ? 'review_required'
      : ['AUTH_EXPIRED','AUTH_REQUIRED','REMOTE_PERMISSION_DENIED'].includes(row.stale_reason) ? 'login_required'
      : types.has('sync_review') ? 'review_required'
      : types.has('sync_broken') ? 'refresh_failed'
      : own.counts.unscheduled ? 'not_scheduled'
      : types.has('never_synced') ? 'never_synced'
      : own.counts.stale ? 'overdue'
      : types.has('source_unregistered') ? 'unregistered'
      : types.has('sync_in_progress') ? 'updating'
      : types.has('history_unproven') ? 'history_unproven' : 'none';
    reasons.push(reason);
    if (['review_required','login_required','refresh_failed','not_scheduled','unregistered'].includes(reason)) needs++;
    if (own.counts.stale) {
      const age=healthAge(row.last_ingest_at,now,86400000);
      if (age === null) ageUnknown=true; else oldest=Math.max(oldest,age);
    }
  }
  return {...assessment.counts,total:assessment.counts.total+rows.filter(outside).length,
    sources_external:rows.filter(outside).length,sources_needs_you:needs,
    sources_oldest_stale_days:ageUnknown?null:oldest,
    sources_worst_reason:SOURCE_REASONS.find(reason=>reasons.includes(reason)) || 'none'};
}
