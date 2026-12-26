import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync,appendFileSync} from 'node:fs';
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
export function finishForwardFixture(t,{acceptanceOptions={},schema=70,setupMade=false,root:providedRoot,reopen=false}={}) {
  const resume=false, acceptanceThrows=false;
  const root=providedRoot ?? realpathSync.native(mkdtempSync(join(tmpdir(),'finish-forward-')));
  const manifestPath=join(root,'brain.manifest.json');
  const manifest={client:{slug:'fixture',timezone:'UTC'},brain:{version:'0.4.36',domain:'brain.example.invalid',worker_name:'fixture-brain'},
    infrastructure:{cloudflare:{account_id:'1'.repeat(32),auth_profile:`financial-brain-${'2'.repeat(24)}`,storage:'d1',
      d1_database_id:'11111111-2222-4333-8444-555555555555'}},
    operations:{daily_refresh:{enabled:true,timezone:'UTC'}},corpora:{},testing:{probe_questions:questions}};
  if(!reopen)writeFileSync(manifestPath,JSON.stringify(manifest));
  writeFileSync(join(root,'.brain-admin-key'),KEY,{mode:0o600});
  const db=new DatabaseSync(join(root,'fixture.sqlite'));
  if(!reopen){
  // Only the historical fixture is batched. Commit before taking the witness
  // or starting the update. Every migration and kill point under test still
  // runs on the real file with SQLite's normal durability settings.
  db.exec('BEGIN');
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT,checksum TEXT)');
  for(const name of readdirSync(new URL('../../migrations/d1/',import.meta.url)).filter(n=>/^\d+.*\.sql$/u.test(n)&&Number.parseInt(n,10)<=(setupMade?72:schema)).sort()){
    const sql=readFileSync(new URL('../../migrations/d1/'+name,import.meta.url),'utf8');
    for(const statement of splitStatements(sql))db.exec(statement);
    db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?)').run(Number(name.split('_')[0]),name.slice(0,-4),'2026-11-01T00:00:00Z',createHash('sha256').update(sql).digest('hex').slice(0,16));
  }
  if(setupMade){
    const sql=readFileSync(new URL('./installer-attempts.sql',import.meta.url),'utf8');
    db.exec(sql);
    db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?)').run(73,'0073_installer_attempts','2026-11-01T00:00:00Z',createHash('sha256').update(sql).digest('hex').slice(0,16));
  }
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,vector_projection_status) VALUES(1,'fixture','0.4.36',?,4,'2026-11-01T00:00:00Z','verified')").run(setupMade?73:schema);
  db.exec("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES('upload:fixture','upload','fixture','fixture',1793491200000,'fixture')");
  db.exec("INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,provenance,basis_state,recorded_at) VALUES('fixture-txn','fixture-account','2026-11-01',12345,'outflow','owner_stated','confirmed','2026-11-01T00:00:00Z')");
  db.exec('COMMIT');
  }
  t.after(()=>{db.close();if(!providedRoot)rmSync(root,{recursive:true,force:true});});
  const witness=()=>({
    documents:db.prepare('SELECT doc_uid,source,source_id,content_hash,deleted_at FROM documents ORDER BY doc_uid').all(),
    sourceCounts:db.prepare('SELECT source,COUNT(*) AS n FROM documents WHERE deleted_at IS NULL GROUP BY source ORDER BY source').all(),
    transactions:db.prepare('SELECT txn_uid,account_slug,posted_on,amount_minor,direction FROM fin_transactions ORDER BY txn_uid').all(),
  });
  const witnessFile=join(root,'witness.json');
  if(!reopen)writeFileSync(witnessFile,JSON.stringify(witness()));
  const witnessUnchanged=()=>JSON.stringify(witness())===readFileSync(witnessFile,'utf8');
  const events=[],reports=[],closing=[],guidance=[];
  const push=events.push.bind(events); events.push=(...rows)=>{appendFileSync(join(root,'events.jsonl'),rows.map(row=>JSON.stringify(row)+'\n').join(''));return push(...rows);};
  const plan={schema_version:1,identity:{id:'v1-0123456789abcdef',principal:'sid:S-1-5-21-fixture'},
    manifest_path:manifestPath,manifest_path_hash:'sha256:path',manifest_content_hash:'sha256:content',source_plan_hash:'sha256:sources',
    platform:'win32',enabled:true,ready:true,timezone_matches_machine:true,unsupported_sources:0,cron:'0 9 * * *',timezone:'UTC',max_runtime_minutes:45,
    sources:[{key:'folder',class:'machine-pull',owner:'daily-task',status:'ready',enabled:true,run_key:'folder',source_names:['folder']}]};
  const native={platform:'win32',home:root,machineLockRoot:join(root,'machine-locks'),nodePath:String.raw`C:\Runtime\node.exe`,
    brainPath:String.raw`C:\Runtime\brain.mjs`,runnerPath:String.raw`C:\Runtime\daily-refresh-run.mjs`,
    nodePathExists:()=>true,nodePathStat:()=>({isFile:()=>true}),nodePathAccess(){},nodeRealpath:p=>p,runnerPathUsable:()=>true};
  let state={exists:true,owned:true,enabled:true,definition:buildDailyRefreshDefinition(plan,native)};
  const stateFile=join(root,'daily.json');
  if(reopen)state=JSON.parse(readFileSync(stateFile));
  const persistState=()=>writeFileSync(stateFile,JSON.stringify(state));
  if(!reopen)persistState();
  const priorSnapshot=structuredClone({...state,identity:plan.identity});
  const transactionOptions={home:root,manifestPath,platform:'win32',machineLockRoot:native.machineLockRoot};
  let workerVersion=resume?'0.4.37':'0.4.36';
  const assistantFile=join(root,'assistants.json');
  const assistants=reopen?JSON.parse(readFileSync(assistantFile)):{'Claude Code':'0.4.36',Codex:'0.4.36'};
  if(!reopen)writeFileSync(assistantFile,JSON.stringify(assistants));
  if(resume){
    state.enabled=false;
    writeDailyRefreshUpdateTransaction({plan,snapshot:priorSnapshot,phase:'recovery_required',remoteMutationMayHaveStarted:true},transactionOptions);
  }
  const adapter={read:()=>{events.push('daily:read');return structuredClone(state);},
    setEnabled:(_id,enabled)=>{events.push(`daily:${enabled}`);state.enabled=enabled;persistState();},
    install:definition=>{events.push('daily:install');state={exists:true,owned:true,enabled:true,definition};persistState();}};
  const query=async(_a,_d,sql,params=[])=>{
    const statement=db.prepare(sql);
    if(/^\s*(SELECT|PRAGMA)/iu.test(sql)||/\bRETURNING\b/iu.test(sql))return {results:statement.all(...params)};
    const result=statement.run(...params);return {results:[],meta:{changes:Number(result.changes)}};
  };
  const transport=profileFetch(acceptanceOptions);
  t.mock.method(globalThis,'fetch',transport.fetchImpl);
  const writer=createUpgradeBookmarkWriter();
  let faultStage=null;
  const options={home:root,discoverInstalledManifest:()=>({path:manifestPath,source:'remembered'}),
    adoptCloudflareAuthProfile:async()=>{},withCloudflareControl:async action=>action(),cmdVerify:async()=>{},readUpdateBacklog:async()=>({pending:0}),
    lifecycleLockOptions:isolatedLifecycleOptions(root,{platform:'win32',machineLockRoot:native.machineLockRoot,
      restrictWindowsDirectory(){},lockRootOptions:{restrictWindowsDirectory(){}}}),
    dailyRefreshOptions:isolatedUpdateSchedulerOptions(root,{platform:'win32',existingSchedulerOwners:[],planDailyRefresh:async()=>plan,
      schedulerAdapter:adapter,schedulerOptions:native,syncSourceExpectations:false}),
    updateProgressOptions:{home:root,platform:process.platform,windowsAcl(){},macAcl(){}},
    upgradeOptions:{resolveAccount:async()=>({id:manifest.infrastructure.cloudflare.account_id}),d1Query:query,
      saveUpgradeBookmark:writer.saveUpgradeBookmark,cf:async()=>({bookmark:'fixture-before-update'}),
      corpusGuardOptions:{home:root,directory:join(root,'corpus-history'),windowsAcl(){},macAcl(){}},
      readUpdateBacklog:async()=>({pending:0}),waitForVectorDrainQuiescence:async()=>{},
      cmdDeploy:async(_path,settings)=>{events.push(settings.pauseVectorDrainForUpgrade?'deploy:paused':'deploy:active');workerVersion=VERSION;writeFileSync(join(root,'worker.json'),JSON.stringify({version:VERSION,active:!settings.pauseVectorDrainForUpgrade}));
        if(faultStage==='deployment')throw new Error('fixture deployment failure');},
      cmdHealth:async(_path,settings)=>{events.push(`health:${settings.reachOnly?'cutover':'exact'}`);// Host adapter models the deployed generation, persisted independently of the CLI.
        workerVersion=existsSync(join(root,'worker.json'))?JSON.parse(readFileSync(join(root,'worker.json'))).version:workerVersion;
        assert.equal(workerVersion,VERSION);
        if(faultStage==='health')throw new Error('fixture health failure');},
      cmdMigrate:async(path,settings)=>{events.push('migration');if(faultStage==='migration')throw new Error('fixture migration failure');
        return cmdMigrate(path,{...settings,silent:true,d1Query:query,resolveAccount:async()=>({id:manifest.infrastructure.cloudflare.account_id})});},
      cmdBootstrap:async()=>({epoch:1,total:1,confirmed:1,remaining:0,rounds:1,complete:true,vector_ready:true}),
      reconcileWorkerProviderSecrets:async()=>{},cmdDrain:async()=>{events.push('projection');},
      cmdTest:async(path,settings)=>{events.push('acceptance');if(acceptanceThrows)throw new Error('synthetic private provider detail');
        await cmdTest(path,{...settings,retrievalRetry:{attempts:0},onOwnerAcceptance:summary=>{reports.push(summary);settings.onOwnerAcceptance(summary);}});},
    },
    reconcileExistingOwnerAgents:async m=>{
      events.push('assistants:refresh');assert.equal(state.enabled,true,'daily has resumed before assistant completion');
      assert.equal(m.brain.version,VERSION,'local version already matches the active worker');
      for(const name of Object.keys(assistants)){assistants[name]=VERSION;events.push(`assistant:${name}:verified`);}
      writeFileSync(assistantFile,JSON.stringify(assistants));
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
    db,witnessUnchanged,
    recordedVersion:()=>db.prepare('SELECT product_version FROM install_state WHERE id=1').get().product_version};
}
