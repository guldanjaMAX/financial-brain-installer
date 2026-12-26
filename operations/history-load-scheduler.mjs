import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDailyRefreshDefinition, createNativeDailyRefreshAdapter, escapeTaskXml } from './daily-refresh-scheduler.mjs';
import { observedWindowsContract, windowsTaskDescription } from './windows-task-contract.mjs';
import { dailyRefreshIdentity, dailyRefreshPrincipal } from './daily-refresh-plan.mjs';
const MARKER='financial-brain-history-load-v1';
const WAKE="<QueryList><Query Id=\"0\" Path=\"System\"><Select Path=\"System\">*[System[Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1]]</Select></Query></QueryList>";
const fail=()=>new Error('Background history task could not be verified. Saved progress is retained.');
const hash=x=>'sha256:'+createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const taskName=identity=>'\\Financial Brain\\History '+identity.id;
const nativeHash=contract=>{const copy={...contract};delete copy.task_enabled;return hash(copy);};
function marker(serialized) {
  const m=windowsTaskDescription(serialized)?.match(/^financial-brain-history-load-v1:(v1-[a-f0-9]+):(sha256:[a-f0-9]{64})$/);
  return m?{identity:m[1],definition_hash:m[2]}:null;
}
export function observeHistoryTask(identity,serialized,{resolveUserId}={}) {
  const observed=observedWindowsContract(serialized,{repetition:true,historyLoadOwnerSid:identity.principal?.slice(4),resolveUserId});
  return {identity,serialized,definition_hash:marker(serialized)?.definition_hash??null,native_contract:observed.contract,
    native_contract_valid:observed.valid,native_definition_hash:observed.valid?nativeHash(observed.contract):null};
}
export function createHistoryLoadScheduleAdapter(options={}) {
  return createNativeDailyRefreshAdapter({...options,platform:'win32',taskSpec:{name:taskName,marker,observe:observeHistoryTask}});
}
export function buildHistoryLoadDefinition(plan,options={}) {
  if((options.platform??process.platform)!=='win32' || !plan.ready || !plan.enabled || !/^sid:S-1-\d+(?:-\d+)+$/.test(plan.identity?.principal))throw fail();
  const runnerPath=options.runnerPath??fileURLToPath(new URL('./history-load-run.mjs',import.meta.url),{windows:true});
  const base=buildDailyRefreshDefinition({...plan,cron:'0 0 * * *',max_runtime_minutes:2},{...options,runnerPath,includeOwnerLogon:true,windowsCatchUp:false});
  const definitionHash=hash([base.definition_hash,MARKER,WAKE,'PT5M','PT1M']);
  const ownerMarker=`${MARKER}:${plan.identity.id}:${definitionHash}`;
  const serialized=base.serialized.replace(base.name,taskName(plan.identity))
    .replace(/<Description>[^<]*<\/Description>/,`<Description>${ownerMarker}</Description>`)
    .replaceAll(base.definition_hash,definitionHash)
    .replace('<CalendarTrigger>','<CalendarTrigger><Repetition><Interval>PT5M</Interval><Duration>P1D</Duration><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>')
    .replace('</Triggers>',`<EventTrigger><Enabled>true</Enabled><Subscription>${escapeTaskXml(WAKE)}</Subscription><Delay>PT1M</Delay></EventTrigger></Triggers>`)
    .replace('<DisallowStartIfOnBatteries>false','<DisallowStartIfOnBatteries>true').replace('<StopIfGoingOnBatteries>false','<StopIfGoingOnBatteries>true')
    .replace(/<ExecutionTimeLimit>[^<]*<\/ExecutionTimeLimit>/,'<ExecutionTimeLimit>PT3M</ExecutionTimeLimit>');
  const observed=observeHistoryTask(plan.identity,serialized);
  if(!observed.native_contract_valid || observed.native_contract.wake_trigger.subscription!==WAKE)throw fail();
  return Object.freeze({...base,...observed,name:taskName(plan.identity),definition_hash:definitionHash,serialized});
}
function exact(state,definition) {
  return state?.exists===true && state.owned===true && state.enabled===true &&
    state.definition?.definition_hash===definition.definition_hash && state.definition?.native_definition_hash===definition.native_definition_hash;
}
export function registerHistoryLoadSchedule(plan,options={}) {
  const definition=buildHistoryLoadDefinition(plan,options),adapter=options.adapter??createHistoryLoadScheduleAdapter(options);
  const existing=adapter.read(plan.identity);
  if(existing?.exists && !existing.owned)throw fail();
  adapter.verifyRuntime?.(definition,definition);
  if(!exact(existing,definition))adapter.install(definition,{replaceOwned:existing?.exists===true,expected:existing});
  const readback=adapter.read(plan.identity);if(!exact(readback,definition))throw fail();
  adapter.verifyRuntime?.(readback.definition,definition);
  if(options.startNow!==false) {if(typeof adapter.start!=='function')throw fail();adapter.start(plan.identity,{expected:readback});}
  return {verified:true,definition,changed:!exact(existing,definition)};
}
export function historySchedulePlan(path,manifest,options={}) {
  if((options.platform??process.platform)!=='win32' || manifest.operations?.cloud_google_enabled!==true || manifest.corpora?.gmail?.enabled!==true && manifest.corpora?.google_drive?.enabled!==true)throw fail();
  const principal=options.principal??dailyRefreshPrincipal({...options,platform:'win32'});
  return {ready:true,enabled:true,identity:dailyRefreshIdentity(manifest,principal),manifest_path:win32.resolve(path),
    manifest_path_hash:hash(win32.resolve(path)),manifest_content_hash:hash(manifest),history_sources:[...(manifest.corpora?.gmail?.enabled?['gmail']:[]),...(manifest.corpora?.google_drive?.enabled?['drive']:[])],source_plan_hash:hash({gmail:manifest.corpora?.gmail,drive:manifest.corpora?.google_drive}),
    cron:'0 0 * * *',timezone:manifest.operations?.daily_refresh?.timezone??'Etc/UTC',max_runtime_minutes:2};
}
export function verifyHistoryLoadSchedule(path,manifest,options={}) {
  const plan=historySchedulePlan(path,manifest,options),definition=buildHistoryLoadDefinition(plan,options);
  const adapter=options.adapter??createHistoryLoadScheduleAdapter(options);
  if(options.definitionHash!==definition.definition_hash || !exact(adapter.read(plan.identity),definition))throw fail();
  return {plan,definition};
}
export async function retireHistoryLoadSchedule(plan,{client,...options}={}) {
  for(const source of plan.history_sources??['gmail']) {
    const state=await client.read(source),progress=await client.historyProgress(source);
    if(progress.legacyManaged===true && progress.phase==='not_history' && state.mode===progress.mode)continue;
    if(state.mode!=='cloud' || progress.phase!=='cloud')throw fail();
  }
  const definition=buildHistoryLoadDefinition(plan,options),adapter=options.adapter??createHistoryLoadScheduleAdapter(options),existing=adapter.read(plan.identity);
  if(!existing?.exists)return {retired:true};
  if(!exact(existing,definition))throw fail();
  adapter.remove(plan.identity,{expected:existing});if(adapter.read(plan.identity)?.exists)throw fail();
  return {retired:true};
}
