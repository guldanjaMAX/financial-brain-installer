import { WORKER_VERSION } from '../worker/src/lib/version.js';
import { HEALTH_DAILY_PATH } from '../worker/src/lib/health-causes.js';

// Best effort observability must never change the daily outcome or its error.
export async function reportDailyHealth(manifestPath, manifest, outcome, options = {}) {
  if (manifest.operations?.health_causes?.enabled === false) return;
  const result=outcome?.code === 'daily_schedule_definition_obsolete' ? 'definition_obsolete'
    : ['complete','partial','deferred','failed'].includes(outcome?.status) ? outcome.status
    : outcome?.status === 'waiting_for_owner' ? 'partial' : 'failed';
  const payload={result,local_version:WORKER_VERSION};
  try {
    if (options.reportHealth) { await options.reportHealth(payload); return; }
    if (!manifest.brain?.domain) return;
    const target=new URL(`https://${manifest.brain.domain}`);
    if (target.username || target.password || target.pathname !== '/' || target.search || target.hash) return;
    const key=await (options.healthResolveKey ?? (await import('../brain.mjs')).resolveAdminKey)(manifestPath);
    if (!key) return;
    const response=await (options.healthRequest ?? fetch)(new URL(HEALTH_DAILY_PATH,target),{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{'Content-Type':'application/json','X-Admin-Key':key},body:JSON.stringify(payload),
    });
    await response.body?.cancel();
  } catch { /* Missing heartbeat stays visible as an age, never a false failure. */ }
}
