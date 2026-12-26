import { WORKER_VERSION } from '../worker/src/lib/version.js';
import { HEALTH_DAILY_PATH } from '../worker/src/lib/health-causes.js';

/** The last and the next planned daily start. Task Scheduler and launchd both
 * use the clock of this computer, so this does too. Null when no daily is planned. */
export function dailySlotTimes(manifest, now = new Date()) {
  const daily=manifest?.operations?.daily_refresh;
  const match=/^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/u.exec(String(daily?.cron ?? '0 9 * * *').trim());
  if (daily?.enabled !== true || !match || Number(match[1])>59 || Number(match[2])>23) return null;
  const at=days=>{ const slot=new Date(now); slot.setDate(slot.getDate()+days); slot.setHours(Number(match[2]),Number(match[1]),0,0); return slot; };
  return at(0)<=now ? {last:at(0),next:at(1)} : {last:at(-1),next:at(0)};
}

// These starts did no work and say nothing new about today's update.
const SILENT = new Set(['daily_slot_retry_cooldown','daily_clock_rewind']);

// Best effort observability must never change the daily outcome or its error.
export async function reportDailyHealth(manifestPath, manifest, outcome, options = {}) {
  if (manifest.operations?.health_causes?.enabled === false) return;
  if (outcome?.duplicate === true || SILENT.has(outcome?.reason_code)) return;
  // A later start that finds everything loaded confirms today's update.
  const result=outcome?.reason_code === 'daily_slot_already_checked' ? 'complete'
    : outcome?.code === 'daily_schedule_definition_obsolete' ? 'definition_obsolete'
    : ['complete','partial','deferred','failed'].includes(outcome?.status) ? outcome.status
    : outcome?.status === 'waiting_for_owner' ? 'partial' : 'failed';
  const basic={result,local_version:WORKER_VERSION};
  try {
    const slots=dailySlotTimes(manifest,options.now?.() ?? new Date());
    // Work was done, or there was none to do on this computer: the next slot is due.
    // Otherwise today's slot stays open. A run by hand can never open a slot.
    const done=['complete','partial'].includes(result) || outcome?.reason_code === 'daily_no_source_check' || !options.expectedDefinitionHash;
    const payload=manifest.operations?.daily_refresh ? {...basic,due_at:slots ? (done ? slots.next : slots.last).toISOString() : null} : basic;
    if (options.reportHealth) { await options.reportHealth(payload); return; }
    if (!manifest.brain?.domain) return;
    const target=new URL(`https://${manifest.brain.domain}`);
    if (target.username || target.password || target.pathname !== '/' || target.search || target.hash) return;
    const key=await (options.healthResolveKey ?? (await import('../brain.mjs')).resolveAdminKey)(manifestPath);
    if (!key) return;
    const send=async body => {
      const response=await (options.healthRequest ?? fetch)(new URL(HEALTH_DAILY_PATH,target),{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{'Content-Type':'application/json','X-Admin-Key':key},body:JSON.stringify(body),
      });
      await response.body?.cancel();
      return response.status;
    };
    // A Brain that is not updated yet accepts only the two older fields.
    if (await send(payload) === 400 && payload !== basic) await send(basic);
  } catch { /* Missing heartbeat stays visible as an age, never a false failure. */ }
}
