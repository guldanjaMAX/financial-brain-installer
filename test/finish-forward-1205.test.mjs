import './helpers/credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {finishForwardFixture} from './fixtures/finish-forward-1205.mjs';

for (const shape of [{schema:70},{schema:72},{schema:73,setupMade:true},{schema:75}]) {
  test(`schema ${shape.schema}${shape.setupMade?' Setup-made':''}: retry finishes local recovery without redeploying the verified Worker`,async t=>{
    const f=finishForwardFixture(t,shape);
    const enable=f.options.dailyRefreshOptions.schedulerAdapter.setEnabled;
    let reached=0;
    f.options.dailyRefreshOptions.schedulerAdapter.setEnabled=(id,enabled)=>{if(enabled){reached++;throw new Error('synthetic local schedule interruption');}return enable(id,enabled);};
    await assert.rejects(f.run,/daily imports remain paused or unverified/u);
    assert.equal(reached,1,'local recovery interruption was reached after remote completion');
    assert.ok(f.events.includes('deploy:active')&&f.events.includes('health:exact'));
    assert.equal(f.events.includes('acceptance'),false,'answer checks wait until the daily schedule has resumed');
    assert.equal(f.transaction()?.remote_mutation_may_have_started,true);
    const deployments=f.events.filter(row=>row.startsWith('deploy:')).length;
    f.options.dailyRefreshOptions.schedulerAdapter.setEnabled=enable;
    await f.run();
    assert.equal(f.events.filter(row=>row.startsWith('deploy:')).length,deployments,'a verified deployment is not repeated just to finish local recovery');
    assert.equal(f.state().enabled,true);
    assert.equal(f.transaction(),null);
    assert.ok(Object.values(f.assistants).every(v=>v===f.recordedVersion()));
    assert.equal(f.db.prepare("SELECT amount_minor FROM fin_transactions WHERE txn_uid='fixture-txn'").get().amount_minor,12345);
  });
}

// A new Node process loads persisted D1, task, assistant and custody state.
// SIGKILL gives finally blocks no chance to fake crash recovery.
const { spawn } = await import('node:child_process');
const { once } = await import('node:events');
const { mkdtempSync, realpathSync, rmSync, readFileSync, readdirSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');
const { fileURLToPath } = await import('node:url');
const childPath = fileURLToPath(new URL('./fixtures/finish-forward-child-1205.mjs', import.meta.url));
const {UPDATE_PHASES:phases} = await import('../operations/update-progress.mjs');
const localPhases = ['active_worker','acceptance_checked','versions_committed','remote_complete','daily_complete','assistants_complete','local_complete','complete'];
const shapes = [{schema:70},{schema:72},{schema:73,setupMade:true},{schema:75}];
function launch(root, shape, stop, reopen) {
  const child=spawn(process.execPath,[childPath,root,String(shape.schema),shape.setupMade?'yes':'no',stop,reopen?'yes':'no'],{
    env:{ HOME:root,USERPROFILE:root,TMPDIR:root,TMP:root,TEMP:root,BRAIN_NO_WRANGLER_LOGIN:'1' },
    stdio:['ignore','ignore','pipe','ipc'],
  });
  const exited=once(child,'exit');
  return {child,exited};
}
for(const shape of shapes)for(const phase of phases)test(`SIGKILL schema ${shape.schema}${shape.setupMade?' Setup-made':''} at ${phase} finishes forward`,{timeout:30_000},async t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'finish-forward-kill-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const first=launch(root,shape,phase,false);
  t.after(()=>first.child.kill('SIGKILL'));
  const [checkpoint]=await once(first.child,'message');
  assert.equal(checkpoint.phase,phase,'the durable kill decision was reached');
  first.child.kill('SIGKILL');
  assert.equal((await first.exited)[1],'SIGKILL');
  const eventsBefore=readFileSync(join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  const deployments=eventsBefore.filter(e=>e.startsWith('deploy:')).length;
  // Except the final marker (published after cleanup), the killed process
  // still owns a newly written lock. Do not age it to make recovery pass.
  if(phase!=='complete')assert.ok(readdirSync(join(root,'machine-locks')).some(n=>n.startsWith('brain-lifecycle-')),'dead holder left its fresh lifecycle lock');
  for(let retry=0;retry<2;retry++){
    const next=launch(root,shape,'none',true);
    t.after(()=>next.child.kill('SIGKILL'));
    const [result]=await once(next.child,'message');
    assert.deepEqual(result,{done:true,amount:12345,schema:105,acceptance:true,witness_unchanged:true});
    assert.equal((await next.exited)[0],0);
  }
  const eventsAfter=readFileSync(join(root,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  if(localPhases.includes(phase))assert.equal(eventsAfter.filter(e=>e.startsWith('deploy:')).length,deployments,'local recovery never uploads a completed Worker again');
});

test('a completed checkpoint still requires fresh active-runtime proof and fresh answer acceptance',async t=>{
  const f=finishForwardFixture(t);
  await f.run();
  const deployments=f.events.filter(e=>e.startsWith('deploy:')).length;
  const health=f.options.upgradeOptions.cmdHealth;let checks=0;
  f.options.upgradeOptions.cmdHealth=async(...args)=>{if(++checks===1)throw new Error('synthetic changed Worker');return health(...args);};
  await f.run();
  assert.ok(checks>1,'both resume readback and ordinary recovery health were reached');
  assert.equal(f.events.filter(e=>e.startsWith('deploy:')).length,deployments+2,'failed readback cannot authorize skipping remote recovery');
  let acceptance=0;
  f.options.upgradeOptions.cmdTest=async()=>{acceptance++;throw new Error('synthetic unavailable answer check');};
  const completed=[];f.options.reportUpdateCompletion=result=>completed.push(result);
  await f.run();
  assert.match(completed[0].message,/^Done\./u);
  assert.equal(completed[0].finishChecks,'not_finished');
  assert.equal(acceptance,1,'an old completed checkpoint cannot suppress a fresh failing answer check');
  assert.equal(f.state().enabled,true);
  assert.equal(f.transaction(),null);
  assert.equal(f.history().at(-1).status,'acceptance_failed');
});

test('byte changes to the manifest invalidate the remote checkpoint',async t=>{
  const f=finishForwardFixture(t);await f.run();
  const deployments=f.events.filter(e=>e.startsWith('deploy:')).length;
  const {writeFileSync}=await import('node:fs');
  const manifest=f.manifest();manifest.client.display_name='Synthetic owner';
  writeFileSync(f.manifestPath,JSON.stringify(manifest));
  await f.run();
  assert.equal(f.events.filter(e=>e.startsWith('deploy:')).length,deployments+2);
  assert.equal(f.state().enabled,true);assert.equal(f.transaction(),null);
});

test('a completed marker cannot bypass migration checksum validation',async t=>{
  const f=finishForwardFixture(t);await f.run();
  let reads=0;const query=f.options.upgradeOptions.d1Query;
  f.options.upgradeOptions.d1Query=async(...args)=>{if(args[2].includes('schema_migrations'))reads++;return query(...args);};
  f.db.prepare('UPDATE schema_migrations SET checksum=? WHERE version=70').run('0'.repeat(16));
  const deployments=f.events.filter(e=>e.startsWith('deploy:')).length;
  await assert.rejects(f.run,/content has changed/u);
  assert.ok(reads>0,'the durable ledger decision was reached');
  assert.equal(f.events.filter(e=>e.startsWith('deploy:')).length,deployments);
  assert.equal(f.state().enabled,true,'pre-dispatch failure restores the verified prior daily state');
});

test('an explicit update never reaps a live holder or one that becomes live at final recheck',async t=>{
  const {acquireBrainLifecycleLock}=await import('../operations/brain-lifecycle-lock.mjs');
  const f=finishForwardFixture(t);
  const holder=acquireBrainLifecycleLock({...f.options.lifecycleLockOptions,manifestPath:f.manifestPath,operation:'load'});
  t.after(()=>holder.release());let checks=0;
  assert.throws(()=>acquireBrainLifecycleLock({...f.options.lifecycleLockOptions,manifestPath:f.manifestPath,operation:'update',recoverDeadHolder:true,
    isOwnerAlive(){checks++;return true;}}),{code:'brain_lifecycle_busy'});
  assert.equal(checks,1);assert.equal(holder.assertOwned(),true);
  checks=0;
  assert.throws(()=>acquireBrainLifecycleLock({...f.options.lifecycleLockOptions,manifestPath:f.manifestPath,operation:'update',recoverDeadHolder:true,
    isOwnerAlive(){return ++checks>1;}}),{code:'brain_lifecycle_busy'});
  assert.ok(checks>=2,'the serialized final liveness recheck was reached');
  assert.equal(holder.assertOwned(),true);
});


test('a completed runtime checkpoint cannot bypass a subsequently closed cloud write barrier',async t=>{
  const f=finishForwardFixture(t,{schema:75});
  const {writeFileSync}=await import('node:fs');
  const manifest=f.manifest();manifest.operations.cloud_google_enabled=true;
  writeFileSync(f.manifestPath,JSON.stringify(manifest));
  await f.run();
  assert.equal(f.db.prepare('SELECT state FROM write_barrier WHERE id=1').get().state,'open');
  const deployments=f.events.filter(e=>e.startsWith('deploy:')).length;
  f.db.exec("UPDATE write_barrier SET state='paused',reason='update' WHERE id=1");
  await f.run();
  assert.equal(f.events.filter(e=>e.startsWith('deploy:')).length,deployments+2);
  assert.equal(f.db.prepare('SELECT state FROM write_barrier WHERE id=1').get().state,'open');
  assert.equal(f.state().enabled,true);assert.equal(f.transaction(),null);assert.equal(f.witnessUnchanged(),true);
});

test('a resumed deployment records remote intent before provider reconciliation can partially mutate',async t=>{
  const f=finishForwardFixture(t);await f.run();
  const deployments=f.events.filter(e=>e.startsWith('deploy:')).length;
  const reconcile=f.options.upgradeOptions.reconcileWorkerProviderSecrets;let reached=0;
  f.options.upgradeOptions.reconcileWorkerProviderSecrets=async()=>{reached++;throw new Error('synthetic interrupted provider reconciliation');};
  await assert.rejects(f.run);
  assert.equal(reached,1,'the resumed remote reconciliation decision was reached');
  assert.equal(f.events.filter(e=>e.startsWith('deploy:')).length,deployments,'the verified Worker was reused');
  assert.equal(f.transaction()?.remote_mutation_may_have_started,true,'continuation cannot authorize pre-dispatch executable rollback');
  assert.equal(f.state().enabled,false,'an uncertain remote continuation keeps the custody fence');
  f.options.upgradeOptions.reconcileWorkerProviderSecrets=reconcile;
  await f.run();
  assert.equal(f.state().enabled,true);assert.equal(f.transaction(),null);assert.equal(f.witnessUnchanged(),true);
});
