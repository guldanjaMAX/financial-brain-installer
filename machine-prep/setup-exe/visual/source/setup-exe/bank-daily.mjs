// Setup owns this bank-only authorization. The installed runtime continues to
// bind the complete manifest and source plan, including unattended runner checks.
import {readFileSync,lstatSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {isAbsolute,resolve,dirname,join} from 'node:path';

// Match FolderSelection.Revalidate at the point of use, including after
// waiting for the lifecycle lock. A replaced directory is a different choice.
export function verifyDailySelection({path,identity}) {
  if (!isAbsolute(path) || resolve(path)!==path || dirname(path)===path) throw concurrent();
  for(let part=path;;part=dirname(part)){
    const stat=lstatSync(part,{bigint:true});
    if(!stat.isDirectory() || stat.isSymbolicLink()) throw concurrent();
    if(part===path){
      const fileId=stat.dev.toString(16).padStart(8,'0')+stat.ino.toString(16).padStart(16,'0');
      if(createHash('sha256').update(JSON.stringify({fileId,path})).digest('hex')!==identity) throw concurrent();
    }
    if(dirname(part)===part) break;
  }
}
import {isDeepStrictEqual as equal} from 'node:util';
export const dailyAttention = () => ({state:'attention',nextRun:null});
const concurrent = () => Object.assign(Error('SETUP_DAILY_CONCURRENT_EDIT'),{code:'DAILY_REFRESH_CONCURRENT_EDIT'});
const projection = state => !state?.exists ? {exists:false} : {
  exists:true,owned:state.owned,enabled:state.enabled,loaded:state.loaded,
  loaded_definition_matches:state.loaded_definition_matches,
  definition_hash:state.definition?.definition_hash,native_definition_hash:state.definition?.native_definition_hash,
  native_contract_valid:state.definition?.native_contract_valid,
  ...(state.definition?.platform === 'win32' ? {} : {serialized:state.definition?.serialized}),
};
const same = (a,b) => equal(projection(a),projection(b));
function usable(status) {
  return status?.installed === true && status.enabled === true && status.verified === true &&
    status.definition_matches_plan === true && status.plan_matches_registered_definition === true &&
    status.registered_node_usable === true && status.registered_runner_usable === true;
}
export async function createBankDaily(product, manifest, options) {
  // Resolve only from the already checked installed product URL, never PATH or
  // a global package. Tests inject the same boundaries without host access.
  const runtimeURL = options.runtimeURL;
  if (!runtimeURL) throw Error('SETUP_DAILY_RUNTIME_REQUIRED');
  const scheduler = options.scheduler ?? await import(new URL('./operations/daily-refresh-scheduler.mjs',runtimeURL));
  const lifecycle = options.lifecycle ?? await import(new URL('./operations/brain-lifecycle-lock.mjs',runtimeURL));
  const settings = options.schedulerOptions || {};
  const adapter = settings.adapter ?? scheduler.createNativeDailyRefreshAdapter(settings);
  const schedulerOptions = {...settings,adapter};
  const plan = value => product.buildConfiguredDailyPlan(value,manifest,options.planOptions || {});
  const status = value => scheduler.statusDailyRefreshSchedule(value,schedulerOptions);
  const now = options.now || (()=>new Date());
  let before, original, expected, lease;
  function assertBytes(bytes) {
    lease.assertOwned();
    if (!readFileSync(manifest).equals(bytes)) throw concurrent();
  }
  function receipt(currentPlan) {
    const observed = status(currentPlan);
    if (observed.installed === false) return {state:'absent',nextRun:null};
    if (observed.state?.owned === true && observed.enabled === false) return {state:'paused',nextRun:null};
    // status can calculate a planned time. Only a fresh native observation is
    // sufficient for Setup's green receipt.
    const exact=structuredClone(observed.state);
    const native = adapter.runtime ? adapter.runtime(currentPlan.identity) : observed.state?.runtime;
    const next = native?.next_run_at;
    const time = typeof next === 'string' ? Date.parse(next) : NaN;
    const unchanged=same(adapter.read(currentPlan.identity),exact);
    return unchanged && usable(observed) && native?.known === true && Number.isFinite(time) && time > now().getTime()
      ? {state:'on',nextRun:new Date(time).toISOString()} : dailyAttention();
  }
  function guardedAdapter(baseline,bytes,{allowEnable=false}={}) {
    let first=true, replacement=null;
    return {
      read(identity) {
        assertBytes(bytes);
        const current=adapter.read(identity);
        if (first) { first=false;if (!same(current,baseline)) throw concurrent(); }
        return current;
      },
      install(definition,opts) {
        assertBytes(bytes);
        const current=adapter.read(definition.identity);
        // The generic reconciler may try rollback. It can restore only our
        // exact replacement, never whatever appeared after a failed readback.
        const allowed=replacement || baseline;
        if (!same(current,allowed) || !same(opts.expected,allowed)) throw concurrent();
        adapter.install(definition,{...opts,expected:current});
        replacement={exists:true,owned:true,enabled:true,definition,
          ...(current?.loaded === undefined ? {} : {loaded:current.loaded}),
          ...(current?.loaded_definition_matches === undefined ? {} : {loaded_definition_matches:current.loaded_definition_matches})};
      },
      setEnabled(identity,enabled) {
        assertBytes(bytes);const current=adapter.read(identity);
        if (!allowEnable || !same(current,replacement || baseline)) throw concurrent();
        adapter.setEnabled(identity,enabled,{expected:current});
        replacement={...current,enabled};
      },
      remove() { throw concurrent(); },
    };
  }
  return {
    async withLock(task) {
      return lifecycle.withBrainLifecycleLock({...options.lifecycleLockOptions,manifestPath:manifest,operation:'setup-bank'},async held=>{
        lease=held;try{return await task();}finally{lease=null;}
      });
    },
    assertOwned() {lease.assertOwned();},
    async capture(value,next) {
      original=structuredClone(value);expected=structuredClone(next);
      try {const previous=await plan(value);before={plan:previous,status:structuredClone(status(previous))};}
      catch {before=null;}
    },
    async finish({manifestRebound=false}={}) {
      try {
        lease.assertOwned();
        const bytes=readFileSync(manifest),surviving=JSON.parse(bytes.toString('utf8'));
        // An exact rollback needs no replacement. Neither an unrelated edit nor
        // a changed=false retry can authorize repairing a stale baseline.
        if (!original || (!equal(surviving,original) && !equal(surviving,expected))) return dailyAttention();
        const after=await plan(surviving);assertBytes(bytes);
        // The manifest transaction already rebound and verified the task.
        // Read its current state without replaying the previous definition.
        if (manifestRebound) {const result=receipt(after);assertBytes(bytes);return result;}
        if (!before) return dailyAttention();
        const baseline=before.status;
        if (baseline.installed === false || baseline.enabled === false) {
          if (!same(adapter.read(after.identity),baseline.state || {exists:false})) return dailyAttention();
          const result=receipt(after);assertBytes(bytes);return result;
        }
        if (!usable(baseline)) return dailyAttention();
        const nonBank = value => value.sources.filter(row=>row.key!=='bank_feed');
        const stable = value => ({identity:value.identity,enabled:value.enabled,cron:value.cron,
          timezone:value.timezone,max_runtime_minutes:value.max_runtime_minutes,manifest_path_hash:value.manifest_path_hash});
        const bank=after.sources.find(row=>row.key==='bank_feed');
        if (!equal(nonBank(before.plan),nonBank(after)) || !equal(stable(before.plan),stable(after)) ||
            after.ready !== true || (!equal(surviving,original) && !(bank?.enabled === true &&
              (bank.class==='server-managed' && bank.owner==='worker-cron' || bank.class==='held' && bank.selection==='held' && bank.owner==='none')))) return dailyAttention();
        scheduler.reconcileDailyRefreshSchedule(after,{...schedulerOptions,enabled:true,
          adapter:guardedAdapter(baseline.state,bytes)});
        const result=receipt(after);assertBytes(bytes);return result;
      } catch {return dailyAttention();}
    },
    async repair() {
      // Explicit checked Finish action, independent of journey/reopen stages and
      // bank custody. It uses the installed scheduler rather than ignored input.
      try {
        const bytes=readFileSync(manifest),value=JSON.parse(bytes.toString('utf8'));
        const domain=String(value.brain?.domain || '');
        const address=new URL(domain.includes('://')?domain:'https://'+domain);
        if (typeof options.expectedHost !== 'string' || !options.expectedHost ||
            address.protocol!=='https:' || address.host!==options.expectedHost || address.username || address.password || address.port ||
            address.pathname!=='/' || address.search || address.hash) return dailyAttention();
        const currentPlan=await plan(value);
        assertBytes(bytes);
        const baseline=structuredClone(adapter.read(currentPlan.identity));
        if (baseline?.exists && baseline.owned !== true) return dailyAttention();
        if (options.selection) {
          const selection=options.selection, folder=selection.path;
          const recordPath=join(dirname(manifest),'CREATE-STARTED.json');
          const file=lstatSync(recordPath);
          if (!file.isFile() || file.nlink!==1 || file.size>1048576) return dailyAttention();
          const record=JSON.parse(readFileSync(recordPath));
          if (record.schema!==2 || record.choices?.folderSelection?.mode!=='skip' ||
              record.arguments?.length!==5 || record.arguments[1]!==manifest ||
              value.corpora?.local_folder?.path || value.corpora?.local_folder?.enabled) return dailyAttention();
          const check=()=>{
            lease.assertOwned();
            verifyDailySelection(selection);
            const saved=JSON.parse(readFileSync(manifest));
            if (!equal(saved.brain,value.brain) || !equal(saved.client,value.client)) throw concurrent();
          };
          check();
          // The kit owns manifest writes, source holds and native status readback.
          // Reuse this lease so approval cannot drift between two lock acquisitions.
          const observed=await product.reconcileNumberedSetupDaily(manifest,{
            selectedFolder:folder,forceEnable:true,assertSameBrain:check,
            dailyOptions:{withBrainLifecycleLock:async (_,task)=>task(lease)}
          });
          check();
          if (observed?.state!=='on') return dailyAttention();
          const updated=readFileSync(manifest), saved=JSON.parse(updated);
          if (saved.corpora?.local_folder?.path!==folder || saved.corpora.local_folder.enabled!==true) return dailyAttention();
          const result=receipt(await plan(saved));
          assertBytes(updated);
          return result;
        }
        scheduler.reconcileDailyRefreshSchedule(currentPlan,{...schedulerOptions,enabled:true,
          adapter:guardedAdapter(baseline,bytes,{allowEnable:true})});
        const result=receipt(currentPlan);assertBytes(bytes);return result;
      } catch {return dailyAttention();}
    },
  };
}
export async function repairSetupDaily(product,manifest,options) {
  try {const daily=await createBankDaily(product,manifest,options);return await daily.withLock(()=>daily.repair());}
  catch {return dailyAttention();}
}
