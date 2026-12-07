/** Check identity and rollout policy. New identities observe until field proof. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const baseline = JSON.parse(readFileSync(new URL('./check-baseline.json', import.meta.url), 'utf8'));
const context = new AsyncLocalStorage();
const hash = value => createHash('sha256').update(value).digest('hex');
const canonicalName = (scope, name) => scope === 'acceptance' && String(name).startsWith('probe: ') ? 'saved question'
  : scope === 'acceptance' && String(name).startsWith('freshness: ') ? 'source freshness' : name;
export function checkId(scope, name) { return `${scope}.${hash(String(canonicalName(scope, name))).slice(0,24)}`; }
export function baselineChecks() {
  return Object.entries(baseline).flatMap(([scope,names]) => names.map(name => ({id:checkId(scope,name), mode:'enforce'})));
}
// Only a verified admission object may enable new rules. The ordinary empty
// context and an unrecognised check identity both mean observe, never enforce.
export function withCheckPolicy(options, run) {
  return context.run({ observe: options.observe === true, enforced: options.enforced ?? new Set(), onResult: options.onResult }, run);
}
export function checkDecision(scope, name, status) {
  const id = checkId(scope,name), state = context.getStore();
  const established = baseline[scope]?.includes(canonicalName(scope,name)) === true;
  const mode = state?.observe ? 'observe' : established || state?.enforced.has(id) ? 'enforce' : 'observe';
  state?.onResult?.({ id, status, reason_code: ['ok','pass'].includes(status) ? 'CHECK_OK'
    : status === 'skip' ? 'NOT_CHECKED' : status === 'fail' ? 'CHECK_FAILED' : 'CHECK_WARNING' });
  return status === 'fail' && mode === 'observe'
    ? { status:'warn', observed_status:'fail', check_id:id, check_mode:'observe' }
    : { status };
}

export async function withInstalledCheckPolicy(run) {
  // Invalid admission must leave a new check observing. Only the release gate
  // may stop publication over missing proof; it cannot stop owner answers.
  let enforced=new Set();
  try {
    const {installedCanaryBuildId,readCanaryPolicy,releaseCanaryGate}=await import('./real-brain-canary.mjs');
    const policy=readCanaryPolicy();
    const baselineIds=new Set(baselineChecks().map(x=>x.id));
    const added=policy.checks.filter(x=>!baselineIds.has(x.id)&&x.mode==='enforce');
    if(added.length&&releaseCanaryGate({buildId:installedCanaryBuildId(),policy:{checks:added},
      targets:policy.targets,receipts:policy.receipts}).passed) enforced=new Set(added.map(x=>x.id));
  } catch { /* Default observe remains in effect. Never trust a partial proof. */ }
  return withCheckPolicy({enforced},run);
}
