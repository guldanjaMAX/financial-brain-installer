import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {cmdMigrate,cmdTest,cmdUpdate,splitStatements} from '../../brain.mjs';
import {buildDailyRefreshDefinition,readDailyRefreshUpdateTransaction,writeDailyRefreshUpdateTransaction} from '../../operations/daily-refresh-scheduler.mjs';
import {isolatedLifecycleOptions,isolatedUpdateSchedulerOptions} from './isolated-update-schedulers.mjs';
import {createUpgradeBookmarkWriter} from './upgrade-bookmark-writer.mjs';
import {VERSION,KEY,questions,profileFetch} from './update-acceptance-1202.mjs';

/** Real update/migration/acceptance orchestration, with only host and network seams replaced. */
export function updateFixture(t,{acceptanceOptions={},resume=false,acceptanceThrows=false,retrievalRetry={attempts:0},
  sleepImpl,throughSchema=Infinity,recordedSchema,installedVersion='0.4.36',manifestSubdirectory='.'}={}) {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'update-completion-')));
  const manifestDirectory=join(root,manifestSubdirectory);
  mkdirSync(manifestDirectory,{recursive:true});
  const manifestPath=join(manifestDirectory,'brain.manifest.json');
  const manifest={client:{slug:'fixture',timezone:'UTC'},brain:{version:installedVersion,domain:'brain.example.invalid',worker_name:'fixture-brain'},
    infrastructure:{cloudflare:{account_id:'1'.repeat(32),auth_profile:`financial-brain-${'2'.repeat(24)}`,storage:'d1',
      d1_database_id:'11111111-2222-4333-8444-555555555555'}},
    operations:{daily_refresh:{enabled:true,timezone:'UTC'}},corpora:{},testing:{probe_questions:questions}};
  writeFileSync(manifestPath,JSON.stringify(manifest));
  writeFileSync(join(manifestDirectory,'.brain-admin-key'),KEY,{mode:0o600});
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT,checksum TEXT)');
  for(const name of readdirSync(new URL('../../migrations/d1/',import.meta.url)).filter(n=>/^\d+.*\.sql$/u.test(n)).sort()){
    const version=Number(name.split('_')[0]);
    if(version>throughSchema)break;
    const sql=readFileSync(new URL('../../migrations/d1/'+name,import.meta.url),'utf8');
    for(const statement of splitStatements(sql))db.exec(statement);
    db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?)').run(version,name.slice(0,-4),'2026-11-01T00:00:00Z',createHash('sha256').update(sql).digest('hex').slice(0,16));
  }
  const schema=db.prepare('SELECT MAX(version) AS n FROM schema_migrations').get().n;
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,vector_projection_status) VALUES(1,'fixture',?,?,4,'2026-11-01T00:00:00Z','verified')").run(installedVersion,recordedSchema??schema);
  db.exec("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES('upload:fixture','upload','fixture','fixture',1793491200000,'fixture')");
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const events=[],reports=[],closing=[],guidance=[];
  const plan={schema_version:1,identity:{id:'v1-0123456789abcdef',principal:'sid:S-1-5-21-fixture'},
    manifest_path:manifestPath,manifest_path_hash:'sha256:path',manifest_content_hash:'sha256:content',source_plan_hash:'sha256:sources',
    platform:'win32',enabled:true,ready:true,timezone_matches_machine:true,unsupported_sources:0,cron:'0 9 * * *',timezone:'UTC',max_runtime_minutes:45,
    sources:[{key:'folder',class:'machine-pull',owner:'daily-task',status:'ready',enabled:true,run_key:'folder',source_names:['folder']}]};
  const native={platform:'win32',home:root,machineLockRoot:join(root,'machine-locks'),nodePath:String.raw`C:\Runtime\node.exe`,
    brainPath:String.raw`C:\Runtime\brain.mjs`,runnerPath:String.raw`C:\Runtime\daily-refresh-run.mjs`,
    nodePathExists:()=>true,nodePathStat:()=>({isFile:()=>true}),nodePathAccess(){},nodeRealpath:p=>p,runnerPathUsable:()=>true};
  let state={exists:true,owned:true,enabled:true,definition:buildDailyRefreshDefinition(plan,native)};
  const priorSnapshot=structuredClone({...state,identity:plan.identity});
  const transactionOptions={home:root,manifestPath,platform:'win32',machineLockRoot:native.machineLockRoot};
  let workerVersion=resume&&installedVersion==='0.4.36'?'0.4.37':installedVersion;
  const assistants={'Claude Code':'0.4.36',Codex:'0.4.36'};
  if(resume){
    state.enabled=false;
    writeDailyRefreshUpdateTransaction({plan,snapshot:priorSnapshot,phase:'recovery_required',remoteMutationMayHaveStarted:true},transactionOptions);
  }
  const adapter={read:()=>{events.push('daily:read');return structuredClone(state);},
    setEnabled:(_id,enabled)=>{events.push(`daily:${enabled}`);state.enabled=enabled;},
    install:definition=>{events.push('daily:install');state={exists:true,owned:true,enabled:true,definition};}};
  const query=async(_a,_d,sql,params=[])=>{
    const statement=db.prepare(sql);
    if(statement.columns().length)return {results:statement.all(...params)};
    const result=statement.run(...params);return {results:[],meta:{changes:Number(result.changes)}};
  };
  const transport=profileFetch(acceptanceOptions);
  t.mock.method(globalThis,'fetch',transport.fetchImpl);
  const writer=createUpgradeBookmarkWriter();
  let faultStage=null;
  const options={home:root,discoverInstalledManifest:()=>({path:manifestPath,source:'remembered'}),
    adoptCloudflareAuthProfile:async()=>{},withCloudflareControl:async action=>action(),cmdVerify:async()=>{},readUpdateBacklog:async()=>({pending:0}),
    lifecycleLockOptions:isolatedLifecycleOptions(root,{platform:'win32',machineLockRoot:native.machineLockRoot}),
    dailyRefreshOptions:isolatedUpdateSchedulerOptions(root,{platform:'win32',existingSchedulerOwners:[],planDailyRefresh:async()=>plan,
      schedulerAdapter:adapter,schedulerOptions:native,syncSourceExpectations:false}),
    upgradeOptions:{resolveAccount:async()=>({id:manifest.infrastructure.cloudflare.account_id}),d1Query:query,
      saveUpgradeBookmark:writer.saveUpgradeBookmark,cf:async()=>({bookmark:'fixture-before-update'}),
      corpusGuardOptions:{home:root,directory:join(root,'corpus-history'),windowsAcl(){},macAcl(){}},
      readUpdateBacklog:async()=>({pending:0}),waitForVectorDrainQuiescence:async()=>{},
      cmdDeploy:async(_path,settings)=>{events.push(settings.pauseVectorDrainForUpgrade?'deploy:paused':'deploy:active');workerVersion=VERSION;
        if(faultStage==='deployment')throw new Error('fixture deployment failure');},
      cmdHealth:async(_path,settings)=>{events.push(`health:${settings.reachOnly?'cutover':'exact'}`);assert.equal(workerVersion,VERSION);
        if(faultStage==='health')throw new Error('fixture health failure');},
      cmdMigrate:async(path,settings)=>{events.push('migration');if(faultStage==='migration')throw new Error('fixture migration failure');
        return cmdMigrate(path,{...settings,silent:true,d1Query:query,resolveAccount:async()=>({id:manifest.infrastructure.cloudflare.account_id})});},
      cmdBootstrap:async()=>({epoch:1,total:1,confirmed:1,remaining:0,rounds:1,complete:true,vector_ready:true}),
      reconcileWorkerProviderSecrets:async()=>{},cmdDrain:async()=>{events.push('projection');},
      cmdTest:async(path,settings)=>{events.push('acceptance');if(acceptanceThrows)throw new Error('synthetic private provider detail');
        await cmdTest(path,{...settings,retrievalRetry,sleepImpl,onOwnerAcceptance:summary=>{reports.push(summary);settings.onOwnerAcceptance(summary);}});},
    },
    reconcileExistingOwnerAgents:async m=>{
      events.push('assistants:refresh');assert.equal(state.enabled,true,'daily has resumed before assistant completion');
      assert.equal(m.brain.version,VERSION,'local version already matches the active worker');
      for(const name of Object.keys(assistants)){assistants[name]=VERSION;events.push(`assistant:${name}:verified`);}
      return {wired:Object.keys(assistants),failures:[]};
    },resolveUpdateAgentBaseUrl:async()=> 'https://brain.example.invalid',
    writeClaudeWorkspaceGuideAfterUpdate:null,writeCodexWorkspaceGuideAfterUpdate:null,installTechnicianSkills:()=>[],
    reportAgentRefreshOk(){},reportAgentRefreshInfo(){},reportAgentRefreshWarning(){},reportSkillRefreshOk(){},reportSkillRefreshWarning(){},
    reportUpdateFinish:line=>closing.push(line),reportUpdateGuidance:line=>guidance.push(line),
    updateFinishCheckOptions:{sleep:async()=>{}},
    helpRunOptions:{home:root,now:()=>Date.parse('2026-12-02T12:00:00Z')},
  };
  return {root,manifestPath,options,events,reports,closing,guidance,assistants,writer,transport,
    run:()=>cmdUpdate(manifestPath,options),state:()=>state,workerVersion:()=>workerVersion,
    manifest:()=>JSON.parse(readFileSync(manifestPath)),transaction:()=>readDailyRefreshUpdateTransaction(plan.identity,transactionOptions),
    fault:value=>{faultStage=value;},history:()=>db.prepare('SELECT status,detail FROM upgrade_runs').all(),
    recordedVersion:()=>db.prepare('SELECT product_version FROM install_state WHERE id=1').get().product_version};
}
