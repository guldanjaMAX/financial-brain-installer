// TEST-only installed-runtime observation. Never enable/repair a schedule to make a probe pass.
import {readFileSync, lstatSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const need=(value)=>{if(!value)throw Error('test-observation-failed');};
const SOURCES=new Set(['local_folder','bank_feed','gmail','gdrive','google_drive','gcal','calendar','drive','zoom',
  'quickbooks','quickbooks_desktop','slack','notion','microsoft','dropbox','hubspot']);
export function summarize(status,manifest,folder,now=Date.now()) {
  const schedule=status?.schedule,plan=status?.plan;
  need(status?.kind==='daily_refresh_status'&&plan?.enabled===true&&plan.ready===true);
  need(schedule.installed===true&&schedule.enabled===true&&schedule.verified===true&&
    schedule.registered_runner_usable!==false&&schedule.registered_node_usable!==false&&
    Number.isFinite(Date.parse(schedule.next_run_at))&&Date.parse(schedule.next_run_at)>now);
  const watched=manifest.corpora?.local_folder;
  need(watched?.enabled===true&&watched.path===folder&&watched.source==='documents');
  const sources=plan.sources.filter(s=>s.enabled===true&&s.class!=='connect-required').map(s=>{
    need(SOURCES.has(s.key));
    const owned=s.owner==='daily-task';
    // Alternate source writers require their own readback. This lane cannot infer it from configuration.
    need(owned||s.owner==='worker-cron'&&s.key==='bank_feed');
    need(owned?s.status==='ready'&&s.class==='machine-pull':s.class==='server-managed'&&s.status==='skipped');
    return {source:s.key,connected:true,scheduled:true,owner:s.owner,...(owned?{nextRun:schedule.next_run_at}:{})};
  });
  need(sources.some(s=>s.source==='local_folder'));
  return {installed:true,enabled:true,verified:true,nextRun:schedule.next_run_at,folderWatched:true,sources};
}
export async function observe({brainPath,manifestPath,hostname,accountId,slug,folder,action},dependencies={}) {
  need(['daily-status','daily-run'].includes(action));
  const read=dependencies.read||readFileSync;
  const bytes=read(manifestPath),m=JSON.parse(bytes);
  const domain=new URL(m.brain.domain.includes('://')?m.brain.domain:'https://'+m.brain.domain);
  need(domain.protocol==='https:'&&domain.hostname===hostname&&domain.port===''&&domain.pathname==='/'&&
    !domain.search&&!domain.hash&&m.infrastructure.cloudflare.account_id===accountId&&m.client.slug===slug);
  need(resolve(brainPath)===resolve(dirname(manifestPath),'package','brain.mjs'));
  const runtime=dependencies.runtime||await import(pathToFileURL(brainPath));
  const status=await runtime.cmdDaily(['status',manifestPath],{quiet:true});
  const summary=summarize(status,m,folder,dependencies.now?.()??Date.now());
  if(action==='daily-run') {
    // Revalidate immediately before using the ordinary daily runner. No direct ingest, on or repair.
    need(Buffer.from(read(manifestPath)).equals(Buffer.from(bytes)));
    await runtime.cmdDaily(['run',manifestPath],{quiet:true});
    return {ran:true};
  }
  return summary;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  // This file is included only in a SETUP_TEST bundle and the host owns the process.
  const [brainPath,manifestPath,hostname,accountId,slug,folder,action]=process.argv.slice(2);
  try {
    need(process.env.BRAIN_SETUP_TEST_CONTINUE==='owner-journey-v1'&&process.env.BRAIN_NO_WRANGLER_LOGIN==='1');
    for(const file of [brainPath,manifestPath])need(lstatSync(file).isFile()&&!lstatSync(file).isSymbolicLink());
    const write=process.stdout.write.bind(process.stdout);
    // Runtime progress can contain source details. Only the bounded summary leaves this process.
    console.log=console.info=console.warn=console.error=()=>{};
    process.stdout.write=()=>true;process.stderr.write=()=>true;
    const result=await observe({brainPath,manifestPath,hostname,accountId,slug,folder,action});
    write(JSON.stringify(result)+'\n');
  } catch { process.exitCode=2; }
}
