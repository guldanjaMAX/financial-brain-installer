import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

// Also run unchanged against the unpacked release, not just the checkout.
const root = process.env.BRAIN_JOIN_PRODUCT_ROOT
  ? pathToFileURL(resolve(process.env.BRAIN_JOIN_PRODUCT_ROOT) + '/') : new URL('../', import.meta.url);
const product = await import(new URL('brain.mjs', root));
const sessionModule = () => import(new URL('operations/installer-session.mjs', root));
const run = 'a'.repeat(32), catalog = 'b'.repeat(64), lease = 'c'.repeat(32);
const binding = { revision: 1, digest: 'd'.repeat(64) };
const frame = value => {
  const body = Buffer.from(JSON.stringify(value)), header = Buffer.alloc(4);
  header.writeUInt32LE(body.length); return Buffer.concat([header,body]);
};
async function host({stale = false, lost = false, planReply} = {}) {
  const {createInstallerSession} = await sessionModule();
  const log = [], stream = new EventEmitter();
  const send = value => queueMicrotask(() => stream.emit('data', frame(value)));
  stream.destroy = () => { log.push({type:'destroy'}); };
  stream.end = () => { log.push({type:'end'}); };
  stream.write = bytes => {
    const got = JSON.parse(bytes.subarray(4)); log.push(got);
    if (got.type === 'hello') {
      if (lost) queueMicrotask(() => stream.emit('close'));
      else send({v:2,type:'hello-ack',run:stale?'e'.repeat(32):run,build:'join-test',catalog,lease,nextSeq:1});
    }
    if (got.type === 'operation-result') send(got);
    if (got.key === 'cloudflare.paid' && planReply) {
      const {context,...reply}=got;
      send({...reply,type:'reply',...planReply});
    }
    if (got.type === 'prompt' && got.key === 'answer.check') {
      const {context,...reply}=got;
      send({...reply,type:'reply',action:'matched',value:true});
    }
    if (got.type === 'consumed') send({v:2,type:'lease-ready',run,lease,nextSeq:got.seq+1});
    if (got.type === 'producer-return') send({v:2,type:'producer-return-ack',run,lease});
  };
  const session = createInstallerSession({run,build:'join-test',catalog,pipe:{native:true,
    connect:() => {log.push({type:'connect'});return stream;},
    navigate:async value => {log.push(value);return {v:2,type:'opened',run,operation:value.operation};},
  }});
  return {session,log,stream};
}

test('only the next matching native Free prompt accepts recheck and it cannot accept paid', async t => {
  const context = {accountId:'a'.repeat(32),authAttempt:'b'.repeat(32),label:'Fixture',costRevision:catalog};
  const free = {operation:'cloudflare',state:'verified',reason:'none',workTick:1,
    accountId:context.accountId,authAttempt:context.authAttempt,workersPlan:'free'};
  const retry = {action:'recheck',value:null};
  for (const [status,planReply] of [
    [free,retry], [free,{action:'paid',value:true}], [null,retry],
    [{...free,workersPlan:'unknown'},retry], [{...free,workersPlan:'paid'},retry],
    [{...free,accountId:'e'.repeat(32)},retry], [{...free,authAttempt:run},retry],
  ]) {
    const {session,log} = await host({planReply});
    t.after(() => session.close());
    if (status) await session.reportStatus(status);
    const ask = () => session.askSetup('cloudflare.paid',context,binding);
    if (status === free && planReply === retry) {
      assert.deepEqual(await ask(),retry);
      assert.equal(log.at(-1).type,'consumed');
      assert.equal(log.at(-1).outcome,'accepted');
    }
    await assert.rejects(ask(),{code:'INSTALLER_REPLY_INVALID'});
  }
});

test('native plan status has a closed shape and no local cleanup details', async t => {
  const {session} = await host();
  t.after(() => session.close());
  const status = {operation:'cloudflare',state:'verified',reason:'none',workTick:1,
    accountId:run,authAttempt:lease,workersPlan:'paid'};
  for (const patch of [{operation:'creation'},{state:'failed'},{reason:'offline'},{authAttempt:'bad'},
    {accountId:'bad'},{workersPlan:'Paid'},{workersPlanCleanup:{}}])
    await assert.rejects(session.reportStatus({...status,...patch}),{code:'INSTALLER_STATUS_INVALID'});
});

test('packed runtime supplies all three owner-shell APIs', () => {
  const observed = ['createNumberedInstallerSession','runNumberedKitSetup','runNumberedKitOperation']
    .map(name => [name,typeof product[name]]);
  assert.equal(observed.length,3,'real module export decision reached');
  assert.deepEqual(observed.map(([,type])=>type),['function','function','function']);
});

test('the real operation dispatcher carries a public-note journey through its five-part presentation and Finish',async t=>{
  const {mkdtempSync,writeFileSync,readFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {installerDigest}=await sessionModule();
  const directory=mkdtempSync(join(tmpdir(),'installer-journey-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const manifest=join(directory,'fixture.json'), accountId='a'.repeat(32), hostname='fixture.invalid';
  writeFileSync(manifest,JSON.stringify({client:{slug:'fixture'},brain:{domain:hostname,worker_name:'fixture-brain'},
    infrastructure:{cloudflare:{account_id:accountId,d1_database_id:'b'.repeat(32)}}}));
  const brainIdentity=installerDigest({accountId,hostname,worker:'fixture-brain',database:'b'.repeat(32)});
  const manifestIdentity=installerDigest({brainIdentity,slug:'fixture'});
  const input={identity:{accountId,manifestIdentity},revision:1,choicesDigest:'1'.repeat(64),
    scopeDigest:'2'.repeat(64),costRevision:'3'.repeat(64),selectedFolder:null,showPendingLinks:true};
  writeFileSync(join(directory,'SMOKE-APPROVED-v2.json'),installerDigest({identity:input.identity,
    choice:input.choicesDigest,scope:input.scopeDigest,cost:input.costRevision}));
  const {session,log}=await host();t.after(()=>session.close());
  let health=0,answers=0,smoke=0;
  const native={production:{
    health:async()=>{health++;return {reachable:true,projectionReady:true,firstFilesStored:false};},
    connection:async()=>({configured:true,ready:true}),google:async()=>({status:'verified'}),
    answer:async()=>{answers++;return {cited:true};},
    smoke:async()=>{smoke++;return {document_status:'created',source_status:'ready',vector_remaining:0,
      contains_customer_data:false,stored_identifiers:false,checked_via:'deployed_authenticated_ingest'};},
  }};
  assert.deepEqual(await product.runNumberedKitOperation({operation:'smoke',input,manifest,session},native),{status:'recorded'});
  const result=await product.runNumberedKitOperation({operation:'journey',input,manifest,session},native);
  assert.equal(result.status,'verified');
  assert.equal(smoke,1);assert.equal(answers,1);assert.ok(health>0,'actual health decision reached');
  const preview=log.find(row=>row.type==='journey-presentation' && row.payload.type==='answer-preview')?.payload;
  for(const key of ['figurePeriod','coverage','gaps','estimates','sourceCheck']) assert.ok(preview?.[key],key+' is present');
  assert.doesNotMatch(JSON.stringify(preview),/confidence|\b(?:High|Medium|Low)\b|\d+%/i);
  assert.ok(log.some(row=>row.type==='journey-presentation' && row.payload.type==='installation-finish'));
  assert.equal(JSON.parse(readFileSync(join(directory,'SETUP-NOTE-PROOF.json'),'utf8')).manifestIdentity,manifestIdentity);
  await session.returnToKit();
});
test('native session negotiates, completes a provider operation, returns and closes', async () => {
  const {session,log} = await host();
  assert.equal(await session.ready(),session);
  const operation = await session.openProvider({operation:'e'.repeat(32),provider:'google',binding:binding.digest,mode:'browser'});
  await operation.navigate('https://fixture.invalid/consent');
  assert.equal((await operation.finish('verified','provider_verified')).result,'verified');
  assert.deepEqual(await product.runNumberedKitOperation({operation:'inspect-resume',session}),{verified:false,resources:[]});
  await session.returnToKit(); session.close();
  for (const type of ['connect','hello','operation-open','navigate','operation-result','consumed','producer-return','end','destroy'])
    assert.ok(log.some(item=>item.type===type),type+' decision reached');
  const {verifiedInstallerSession} = await sessionModule();
  await assert.rejects(verifiedInstallerSession(session),{code:'INSTALLER_PAUSED'});
});
test('setup dispatch reaches the reviewed choices binding before any resource path', async () => {
  const {session,log} = await host();
  try {
    await session.ready();
    const kit={control:{build:'join-test'},choices:{revision:1},folderIdentity:null,choicesDigest:'0'.repeat(64)};
    await assert.rejects(product.runNumberedKitSetup({manifest:'unused.json',session,kit,flags:{}}),{code:'INSTALLER_RECORD_CHANGED'});
    assert.ok(log.some(item=>item.type==='hello'),'setup session decision reached');
  } finally {session.close();}
});
async function setupRequest(t, controller) {
  const {installerDigest}=await sessionModule();
  const {session,log}=controller ?? await host();
  const directory=mkdtempSync(resolve(tmpdir(),'numbered-setup-'));
  t.after(()=>{session.close();rmSync(directory,{recursive:true,force:true});});
  const manifest=resolve(directory,'brain.manifest.json'), build='join-test';
  const choices={schema:2,revision:1,displayName:'Fixture',slug:'fixture',ocr:false,
    folderSelection:{mode:'skip'},answerModel:'built-in'};
  const kit={control:{build},choices,folderIdentity:null,scopeDigest:'1'.repeat(64),costRevision:'2'.repeat(64),
    arguments:['setup',manifest,'--cloudflare-callback','--cloudflare-account','create'],
    choicesDigest:installerDigest({schema:2,build,revision:1,choices,folderIdentity:null})};
  // Omit the callback flag so a missed hook stops at the local installer guard.
  return {request:{manifest,session,kit,flags:{}},log};
}

test('numbered setup dispatches both Mac hooks inside the verified choices binding',async t=>{
  const {request,log}=await setupRequest(t), {manifest,session,kit,flags}=request;
  const calls=[];
  const result=await product.runNumberedKitSetup(request,{
    async withCredentialBoundary(command,task,options) {
      assert.equal(log.at(-1).type,'hello');
      assert.equal(command,'setup');
      assert.deepEqual(options,{manifestPath:manifest});
      calls.push('enter');
      const value=await task();
      calls.push('leave');
      return value;
    },
    async setupInteractive(target,options) {
      calls.push('setup');
      assert.equal(target,manifest);
      assert.equal(options.flags,flags);
      assert.equal(options.installerSession,session);
      assert.deepEqual(options.installerBinding,{revision:1,digest:kit.choicesDigest});
      assert.equal(options.installerCostRevision,kit.costRevision);
      assert.equal(options.folderSelection,kit.choices.folderSelection);
      assert.equal(options.ocr,false);
      assert.equal(options.setupOptions.resumeInstallerCreation,false);
      return 'completed';
    },
  });
  assert.equal(result,'completed');
  assert.deepEqual(calls,['enter','setup','leave']);
});

test('numbered setup retains the one-argument callback guard and defaults each hook independently',async t=>{
  const {request,log}=await setupRequest(t);
  await assert.rejects(product.runNumberedKitSetup(request),{code:'INSTALLER_CALLBACK_REQUIRED'});
  assert.equal(log.filter(row=>row.type==='hello').length,1);
  const calls=[];
  await assert.rejects(product.runNumberedKitSetup(request,{
    withCredentialBoundary(command,task){calls.push(command);return task();},
  }),{code:'INSTALLER_CALLBACK_REQUIRED'});
  await product.runNumberedKitSetup(request,{setupInteractive(){calls.push('interactive');}});
  assert.deepEqual(calls,['setup','interactive']);
});

test('changed choices stop before either Mac hook',async t=>{
  const {request,log}=await setupRequest(t), calls=[];
  request.kit.choices.ocr=true;
  await assert.rejects(product.runNumberedKitSetup(request,{
    withCredentialBoundary(){calls.push('boundary');},setupInteractive(){calls.push('setup');},
  }),{code:'INSTALLER_RECORD_CHANGED'});
  assert.equal(log.filter(row=>row.type==='hello').length,1);
  assert.deepEqual(calls,[]);
});

test('Mac terminal setup requires a visible prompt and an exact approval',async()=>{
  const {createTerminalInstallerSession,verifiedInstallerSession}=await sessionModule();
  assert.equal(typeof createTerminalInstallerSession,'function');
  const shown=[], tty={isTTY:true};
  const askSetup=(key,context,pin)=>{
    shown.push({key,context,pin});
    return {action:'approve',value:shown.length===1?'yes':true};
  };
  for (const [terminal,output] of [[{},tty],[tty,{}]]) {
    assert.throws(()=>createTerminalInstallerSession({terminal,output,askSetup}),{code:'INSTALLER_DOCTOR_TTY_REQUIRED'});
  }
  const session=createTerminalInstallerSession({terminal:tty,output:tty,askSetup});
  const context={accountId:run,choicesDigest:catalog,scopeDigest:binding.digest};
  const ask=()=>session.askSetup('creation.approve',context,binding);
  await assert.rejects(ask(),{code:'INSTALLER_REPLY_INVALID'});
  assert.deepEqual(await ask(),{action:'approve',value:true});
  assert.deepEqual(shown,Array(2).fill({key:'creation.approve',context,pin:binding}));
  assert.equal(await verifiedInstallerSession(session),session);
  session.close();
  await assert.rejects(verifiedInstallerSession(session),{code:'INSTALLER_PAUSED'});
});

test('Mac terminal provider leases accept one Cloudflare operation at a time',async t=>{
  const {createTerminalInstallerSession}=await sessionModule();
  const session=createTerminalInstallerSession({terminal:{isTTY:true},output:{isTTY:true},
    askSetup:()=>assert.fail('no prompt during sign-in')});
  t.after(()=>session.close());
  const request={provider:'cloudflare',operation:lease,mode:'browser',binding:binding.digest};
  const operation=await session.openProvider(request);
  assert.equal((await operation.start()).signal.aborted,false);
  await assert.rejects(operation.start(),{code:'INSTALLER_OPERATION_INVALID'});
  await assert.rejects(session.openProvider(request),{code:'INSTALLER_OPERATION_INVALID'});
  await assert.rejects(operation.finish('verified','failed'),{code:'INSTALLER_OPERATION_INVALID'});
  assert.deepEqual(await operation.finish('verified','none'),{result:'verified',reason:'none'});
  await assert.rejects(session.openProvider({...request,provider:'google'}),{code:'INSTALLER_OPERATION_INVALID'});
  const next=await session.openProvider(request);
  await next.start();
  assert.equal((await next.finish('cancelled','cancelled')).result,'cancelled');
});

test('Mac setup keeps the creation record private on create, resume and slug replacement',
  {skip:process.platform==='win32'},async t=>{
  const {createTerminalInstallerSession}=await sessionModule();
  const prompts=[], modes=[];
  const session=createTerminalInstallerSession({terminal:{isTTY:true},output:{isTTY:true},
    askSetup(key){prompts.push(key);return {action:'approve',value:true};}});
  const {request}=await setupRequest(t,{session});
  const record=resolve(request.manifest,'..','CREATE-STARTED.json');
  const mode=()=>statSync(record).mode & 0o777;
  const previous=process.umask(0o022);
  try {
    for (const resume of [false,true]) {
      await product.runNumberedKitSetup(request,{async setupInteractive(target,options){
        assert.equal(options.setupOptions.resumeInstallerCreation,resume);
        await options.authorizeCreation({id:run});
        modes.push(mode());
        if (resume) {
          await options.setupOptions.reviewInstallerSlug('replacement');
          modes.push(mode());
        }
      }});
    }
  } finally {process.umask(previous);}
  assert.deepEqual(prompts,['creation.approve','creation.resume','choices.review']);
  const saved=JSON.parse(readFileSync(record,'utf8'));
  assert.equal(saved.choices.slug,'replacement');
  assert.equal(saved.choices.revision,2);
  assert.deepEqual(modes,[0o600,0o600,0o600]);
});

test('numbered setup defers first files unless the host explicitly requests immediate loading',async t=>{
  const {request}=await setupRequest(t), deferred=[];
  for (const choice of [undefined,true,false]) {
    if (choice!==undefined) request.kit.deferFirstFiles=choice;
    await product.runNumberedKitSetup(request,{setupInteractive(target,{setupOptions}){
      deferred.push(Object.hasOwn(setupOptions,'cmdIngest'));
    }});
  }
  assert.deepEqual(deferred,[true,true,false]);
});

test('setup and operation reject missing or forged sessions at the actual dispatch', async () => {
  let decisions=0;
  for (const session of [undefined,{ready:()=>{throw new Error('forged callback reached');}}]) {
    for (const name of ['runNumberedKitSetup','runNumberedKitOperation']) {
      assert.equal(typeof product[name],'function'); decisions++;
      await assert.rejects(product[name]({session}),{code:'INSTALLER_SESSION_UNVERIFIED'});
    }
  }
  assert.equal(decisions,4);
});
for (const [name,options,code] of [['lost',{lost:true},'INSTALLER_TRANSPORT_LOST'],['stale',{stale:true},'INSTALLER_HANDSHAKE_INVALID']]) {
  test(name+' host cannot authorize setup or operation', async () => {
    const {session,log} = await host(options);
    for (const command of ['runNumberedKitSetup','runNumberedKitOperation'])
      await assert.rejects(product[command]({session}),{code});
    assert.equal(log.filter(item=>item.type==='hello').length,1,'host handshake decision reached exactly once');
    assert.equal(log.filter(item=>item.type==='operation-open').length,0);
    session.close();
  });
}

test('numbered public-note dispatch records acceptance without demanding immediate indexing',async t=>{
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const scratch=mkdtempSync(join(tmpdir(),'installer-smoke-'));
  t.after(()=>rmSync(scratch,{recursive:true,force:true}));
  const manifest=join(scratch,'fixture.json');
  writeFileSync(manifest,JSON.stringify({client:{slug:'fixture'},brain:{domain:'fixture.invalid'},infrastructure:{cloudflare:{}}}));
  let requests=0,receipts=0,drains=0;
  const sourceEvents=[];
  const result=await product.runPublicInstallSmoke(manifest,{
    deferProjection:true,now:()=> new Date('2026-01-01T00:00:00.000Z'),resolveAdminKey:()=> 'synthetic-admin-key',
    request:async()=>{requests++;sourceEvents.push('ingest');return Response.json({results:[{source_type:'install-smoke',source_id:'public-first-install-v1',
      doc_uid:'install-smoke:public-first-install-v1',status:'created'}]});},
    postReceipt:async receipt=>{receipts++;sourceEvents.push(receipt.status);
      assert.equal(receipt.source,'install-smoke');assert.equal(receipt.kind,'upload');
      assert.equal(receipt.run_id,'public_install_smoke_v1');},drain:async()=>{drains++;return {remaining:1};},
  });
  assert.equal(requests,1,'actual fixed-note ingest decision reached');
  assert.equal(receipts,2,'source kind claimed before ingest and ready confirmed afterward');
  assert.deepEqual(sourceEvents,['indexing','ingest','ready'],'both receipt decisions surround the real ingest');
  assert.equal(drains,0);
  assert.equal(result.vector_remaining,null,'accepted bytes do not assert vector readiness');
});

test('native Cloudflare cancellation aborts the attempt and discards its unaccepted value before retry',async t=>{
  const {runSetupCloudflareSignIn}=await import(new URL('operations/installer-cloudflare-return.mjs',root));
  const {session,log,stream}=await host();t.after(()=>session.close());
  let attempts=0,discarded=0;
  const value=await runSetupCloudflareSignIn({session,binding,discard:()=>{discarded++;},attempt:async signal=>{
    attempts++;
    if(attempts===1) {
      const op=log.findLast(row=>row.type==='operation-open');
      stream.emit('data',frame({v:2,type:'operation-result',run,lease,request:op.request,
        operation:op.operation,binding:op.binding,result:'cancelled',reason:'cancelled'}));
      await Promise.resolve();
      assert.equal(signal.aborted,true,'native cancellation reached the attempt signal');
      return {value:'discarded-fixture-value'};
    }
    assert.equal(signal.aborted,false);
    return {value:'accepted-fixture-value'};
  }});
  assert.equal(value,'accepted-fixture-value');assert.equal(attempts,2);assert.equal(discarded,1);
  assert.equal(log.filter(row=>row.type==='consumed').length,2,'both actual operation decisions consumed');
});

test('session child context stays explicit and strips unrelated environment authority',async()=>{
  const {installerChildEnvironment}=await sessionModule();
  const context={BRAIN_SETUP_CONTROL_PIPE:'fixture-control',BRAIN_SETUP_PROVIDER_PIPE:'fixture-provider',
    BRAIN_SETUP_CONTROL_RUN:run,BRAIN_SETUP_CONTROL_BUILD:'join-test',BRAIN_SETUP_CONTROL_CATALOG:catalog};
  assert.deepEqual(installerChildEnvironment({...context,UNRELATED_SECRET:'fixture',NODE_OPTIONS:'fixture'}),context);
  assert.throws(()=>installerChildEnvironment({...context,BRAIN_SETUP_CONTROL_RUN:' '+run}),{code:'INSTALLER_CHILD_ENV_INVALID'});
  assert.deepEqual(installerChildEnvironment({UNRELATED_SECRET:'fixture'}),{});
});

test('all installer regressions are executable commands in the default test graph',async()=>{
  // The delivered package excludes tests; graph registration belongs to source QA.
  const {TEST_COMMANDS}=await import('../scripts/run-test-chain.mjs');
  for(const path of ['test/installer-join.test.mjs','test/installer-namespace.test.mjs','worker/test/installer-passkey-join.test.mjs'])
    assert.ok(TEST_COMMANDS.some(command=>command.split(' ').includes(path)),path+' is dispatched');
});
