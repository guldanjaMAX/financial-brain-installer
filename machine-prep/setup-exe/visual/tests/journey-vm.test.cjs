'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {replay,base}=require('./journey-vm.cjs');
test('real app and TEST continuation preserve bank entry on a values response and save once',()=>{
  const f=replay();
  assert.equal(f.loading.bank,'loading');assert.equal(f.loading.keyBoxes,false);
  assert.equal(f.entry.bank,'entry');assert.equal(f.entry.keyBoxes,true);
  const message=f.values();
  assert.equal(f.state.fault,null,'private TEST response must not dispatch host-lost');
  assert.equal(f.snapshot('response').keyBoxes,true,'real rendered boxes survive response');
  assert.equal(message.clientId,null);assert.equal(message.secret,null);
  f.tick();f.tick();
  const saves=f.frames.filter(m=>m.type==='bank-keys-save');
  assert.equal(saves.length,1);assert.equal(saves[0].operation,f.ids.operation);
  assert.equal(f.state.bank.stage,'saving');
  assert.equal(f.document.querySelector('#bankClientId'),null,'real saving page removes inputs');
  assert.ok(!f.snapshots.join('').includes('TESTONLY-'),'keys must never enter reducer state');
});
test('other unknown host messages still reach host-lost and remove the real form',()=>{
  const f=replay();assert.equal(f.entry.keyBoxes,true);
  f.emit({type:'unlisted-private-frame'});
  assert.equal(f.state.fault,'lost');assert.equal(f.state.proof,null);
  assert.equal(f.snapshot('unknown').keyBoxes,false);
  assert.ok(f.trace.some(s=>s.message==='host-lost'),'rejection decision reached');
});
test('owner page without the TEST journey still rejects a TEST values frame',()=>{
  const f=replay({continuation:false});assert.equal(f.entry.keyBoxes,true);
  f.emit({type:'setup-test-bank-values',operation:f.ids.operation});
  assert.equal(f.state.fault,'lost');assert.equal(f.state.proof,null);
  assert.ok(f.trace.some(s=>s.message==='host-lost'),'owner rejection decision reached');
});
test('stale values reach the operation decision without filling or saving',()=>{
  const f=replay();assert.equal(f.entry.keyBoxes,true);
  f.values('9'.repeat(32));f.tick();
  assert.equal(f.frames.filter(m=>m.type==='setup-test-bank-values').length,1);
  assert.equal(f.state.fault,null);assert.equal(f.state.bank.stage,'entry');
  assert.equal(f.document.querySelector('#bankSecret').value,'');
  assert.equal(f.frames.filter(m=>m.type==='bank-keys-save').length,0);
});
test('locked sandbox is fillable; late Finish receipts preserve the transient inputs',()=>{
  const f=replay({locked:true});f.values();
  assert.equal(f.document.querySelector('#bankEnvironment').disabled,true);
  f.emit({type:'installation-finish',run:f.ids.run,operation:f.ids.operation,hostname:'brain.example.invalid',
    files:'indexed',connection:'verified',answerReceipt:f.ids.answer,checks:'done',fileCount:1});
  assert.equal(f.document.querySelector('#bankSecret').value,'TESTONLY-value');
  f.tick();assert.equal(f.frames.filter(m=>m.type==='bank-keys-save').length,1);
  assert.ok(!f.snapshots.join('').includes('TESTONLY-'));
});
test('locked production reaches its explicit stop before any values request',()=>{
  const f=replay({locked:true,environment:'production'});f.tick();
  assert.equal(f.entry.bank,'entry');assert.equal(f.entry.keyBoxes,true);
  assert.equal(f.frames.filter(m=>m.type==='setup-test-bank-values').length,0);
  assert.equal(f.frames.find(m=>m.type==='setup-test-journey-stop')?.reason,'bank-environment-locked');
});
for(const outcome of ['return-address-not-registered','plaid-unreachable','plaid-check-failed'])
test(`TEST journey preserves Plaid ${outcome} through the native stop allowlist`,()=>{
 const f=replay();f.values();f.tick();
 assert.equal(f.frames.filter(m=>m.type==='bank-keys-save').length,1,'real save admission reached');
 f.emit({type:'bank-keys-result',operation:f.ids.operation,outcome,daily:{state:'attention',nextRun:null}});f.tick();
 const stop=f.frames.find(m=>m.type==='setup-test-journey-stop');
 assert.equal(stop?.reason,'bank-result:'+outcome,'real TEST page stop reached');
 const host=fs.readFileSync(path.join(base,'visual/source/setup-exe/VisualHost.cs'),'utf8');
 const branch=host.slice(host.indexOf('if(type=="setup-test-journey-stop")'),host.indexOf('if(type=="setup-test-journey-probe")'));
 assert.ok(branch.includes('TestSetup.Active.Complete(false,"",reason)'),'native stop sink reached in source');
 const allowed=branch.match(/ControlJson.Enum\(reason,([\s\S]*?)\)\)/);
 assert.ok(allowed,'closed native reason decision found');
 assert.ok([...allowed[1].matchAll(/"([^"]+)"/g)].map(m=>m[1]).includes(stop.reason),'native stop must preserve the emitted Plaid reason');
});
test('disabled feed deploy exceeding 90s is AFTER Save; real runner finishes and continuation probes once',async()=>{
  const {saveBankKeys}=await import(pathToFileURL(path.join(base,'visual/source/setup-exe/bank-key-runner.mjs')).href);
  const f=replay();f.values();f.tick();
  assert.equal(f.frames.filter(m=>m.type==='bank-keys-save').length,1,'save admission reached');
  const dir=fs.mkdtempSync(path.join(__dirname,'disabled-feed-'));
  const manifest=path.join(dir,'manifest.json'),calls=[];
  fs.writeFileSync(manifest,JSON.stringify({brain:{domain:'brain.example.invalid'},corpora:{bank_feed:{enabled:false}}}));
  let release,entered;
  const deployEntered=new Promise(resolve=>{entered=resolve;});
  const deployWait=new Promise(resolve=>{release=resolve;});
  const product={
    async validatePlaidReturnAddress({redirectUri}){calls.push('check');assert.equal(redirectUri,'https://brain.example.invalid/app/connect/bank');return 'validated';},
    async withManifestCloudflareControl(p,fn,options){assert.equal(options.interactive,false);return fn();},
    writeManifestAtomically(p,m){calls.push('manifest');fs.writeFileSync(p,JSON.stringify(m));},
    async cmdDeploy(){calls.push('deploy');entered();await deployWait;},
    async cmdConnectBank(p,flags,options){calls.push('save');
      assert.equal(await options.readSecret(),'TESTONLY-client');assert.equal(await options.readSecret(),'TESTONLY-value');
      return {provider:'plaid',secrets_written:['BANK_FEED_CLIENT_ID','BANK_FEED_SECRET']};}
  };
  try {
    const save=f.frames.find(m=>m.type==='bank-keys-save');
    f.emit({type:'bank-keys-progress',operation:f.ids.operation,stage:'configuring'});
    const pending=saveBankKeys(product,manifest,'brain.example.invalid',
      {clientId:save.clientId,secret:save.secret,environment:save.environment,registered:save.registered},
      stage=>f.emit({type:'bank-keys-progress',operation:f.ids.operation,stage}),
      {runtimeURL:new URL('file:///fixture/brain.mjs'),scheduler:{},schedulerOptions:{adapter:{read:()=>({exists:false})}},
       lifecycle:{withBrainLifecycleLock:async(options,task)=>task({assertOwned:()=>true})}});
    await deployEntered;
    assert.equal(JSON.parse(fs.readFileSync(manifest)).corpora.bank_feed.enabled,true);
    assert.equal(f.state.bank.stage,'saving');assert.equal(f.state.bank.progress,'deploying');
    f.advance(120000);f.tick();
    assert.equal(f.snapshot('slow deploy').keyBoxes,false);
    assert.equal(f.frames.filter(m=>m.type==='setup-test-journey-stop').length,0);
    assert.deepEqual(calls,['check','manifest','deploy'],'no key save until deploy resolves');
    release();const result=await pending;assert.equal(result.outcome,'saved');
    assert.deepEqual(calls,['check','manifest','deploy','save']);
    f.emit({type:'bank-keys-result',operation:f.ids.operation,outcome:result.outcome,daily:result.daily});
    f.tick();f.tick();f.tick();f.tick();
    assert.equal(f.frames.filter(m=>m.type==='bank-keys-later').length,1);
    assert.equal(f.state.finishUse,true);
    assert.equal(f.frames.filter(m=>m.type==='setup-test-journey-probe').length,1);
    assert.equal(f.state.fault,null);
  } finally {release();fs.rmSync(dir,{recursive:true,force:true});}
});
