'use strict';
// Offline: actual operation dispatch/identity code with health intercepted, and
// the real manifest-locator CLI. No product CLI credential boundary is imported.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {pathToFileURL} = require('node:url');
const lane = process.env.CREATEDONE_LANE_ROOT || path.resolve(__dirname, '../../../..');
const baseline = process.env.CREATEDONE_BASELINE === '1';
const root = process.env.INSTALLER_REVIEW_ROOT || (baseline ? path.join(lane, 'in/onewin18i-src/visual') : path.resolve(__dirname, '..'));
const product = process.env.CREATION_PRODUCT_ROOT || path.join(lane, baseline ? 'in/pkg/package' : 'out/product');
const source = fs.readFileSync(path.join(product, 'brain.mjs'), 'utf8');
const {freshVectorizeIndexName, installerVectorizeIndexMatches} = source.includes('installerVectorizeIndexMatches')
  ? require(path.join(product, 'operations/vectorize-index-name.mjs')) : {};
const sessionSource = fs.readFileSync(path.join(product, 'operations/installer-session.mjs'), 'utf8');
const digest = vm.runInNewContext(sessionSource.slice(sessionSource.indexOf('export function installerDigest'),
  sessionSource.indexOf('const label =')).replace('export ', '') + ';installerDigest',
  {createHash:crypto.createHash, object:v => v !== null && typeof v === 'object' && !Array.isArray(v)});
function exported(name) {
  const start = source.indexOf('export async function ' + name + '(');
  assert.ok(start >= 0, 'real exported operation exists');
  const end = source.indexOf('\nexport ', start + 1);
  return source.slice(start, end < 0 ? undefined : end).replace(/^export /, '');
}
function fixture() {
  const folder = fs.mkdtempSync(path.join(process.env.CREATEDONE_SCRATCH || path.join(lane, 'out/tmp'), 'creation-'));
  const manifest = path.join(folder, 'brain.manifest.json');
  const choices = {schema:2, revision:1, displayName:'Sample Brain', slug:'sample', ocr:false,
    folderSelection:{mode:'skip'}, answerModel:'built-in'};
  const state = {schema:2, build:'offline', arguments:['setup', manifest, '--cloudflare-callback', '--cloudflare-account', 'create'],
    choices, folderIdentity:null, identity:{accountId:'a'.repeat(32), manifestIdentity:null}};
  state.choicesDigest = digest({schema:2, build:state.build, revision:1, choices, folderIdentity:null});
  const m = {client:{display_name:'Sample Brain', slug:'sample'}, brain:{worker_name:'sample-brain', domain:'sample.example.invalid'},
    infrastructure:{cloudflare:{account_id:state.identity.accountId, d1_database_name:'sample-brain', d1_database_id:'saved-database', vectorize_index:'sample-brain'}},
    safety:{ocr:{enabled:false}}};
  const sidecar = path.join(folder, 'CREATE-STARTED.json');
  const save = () => {fs.writeFileSync(manifest, JSON.stringify(m)); fs.writeFileSync(sidecar, JSON.stringify(state));};
  save();
  return {folder, manifest, sidecar, state, m, save};
}
function operation(f, health = async () => ({reachable:true})) {
  const calls = [], presentations = [];
  const context = {...fs, ...path, Buffer, JSON, Object, Array, Number, String,
    installerDigest:digest, installerVectorizeIndexMatches, installerPause:code => Object.assign(Error(code), {code}),
    verifiedInstallerSession:async () => {calls.push('session');},
    loadManifest:file => {calls.push('manifest'); return {m:JSON.parse(fs.readFileSync(file, 'utf8'))};},
    productionNumberedProofs:(current, options) => ({health:async file => {calls.push('health'); return health(file, current, options);}}),
    numberedPasskeyTransport:() => {calls.push('transport'); return () => {throw Error('network forbidden');};}};
  vm.createContext(context);
  const start = source.indexOf('function numberedManifest(');
  const end = source.indexOf('// Setup can find', start);
  vm.runInContext(source.slice(start, end) +
    (source.includes('export async function inspectNumberedCreationStatus(') ? exported('inspectNumberedCreationStatus') : '') +
    exported('runNumberedKitOperation') + ';this.run=runNumberedKitOperation;', context);
  return {calls, presentations, run:input => context.run({operation:'creation-status', manifest:f.manifest,
    input:{accountId:f.state.identity.accountId, choicesDigest:f.state.choicesDigest, revision:1, ...input},
    session:{run:'1'.repeat(32),sendPresentation:payload => {calls.push('presentation');presentations.push(payload);}}})};
}
test('healthy saved creation is proven through dispatch before a completion receipt', async () => {
  const f = fixture(), r = operation(f, async (file, current, options) => {
    assert.equal(file, f.manifest); assert.equal(current.accountId, f.state.identity.accountId);
    assert.equal(options.expectedBrainName, 'sample'); return {reachable:true};
  });
  const receipt = await r.run();
  assert.equal(r.calls.filter(c => c === 'session').length, 1, 'actual dispatch reached');
  assert.equal(r.calls.filter(c => c === 'health').length, 1, 'real health decision reached');
  assert.equal(receipt.status, 'verified'); assert.match(receipt.manifestIdentity, /^[a-f0-9]{64}$/);
  assert.equal(receipt.accountId, f.state.identity.accountId);
});
test('a saved completed identity still requires the same healthy Brain', async () => {
  const f = fixture();
  const brainIdentity = digest({accountId:f.state.identity.accountId, hostname:f.m.brain.domain,
    worker:f.m.brain.worker_name, database:f.m.infrastructure.cloudflare.d1_database_id});
  f.state.identity.manifestIdentity = digest({brainIdentity, slug:f.m.client.slug}); f.save();
  const r = operation(f); const receipt = await r.run();
  assert.ok(r.calls.includes('health'), 'completed checkpoint reaches actual health decision');
  assert.equal(receipt.status, 'verified'); assert.equal(receipt.manifestIdentity, f.state.identity.manifestIdentity);
});
for (const mode of ['pending', 'throws']) test('unproven health returns pending: ' + mode, async () => {
  const f = fixture(), r = operation(f, async () => {if (mode === 'throws') throw Error('offline'); return {reachable:false};});
  const receipt = await r.run();
  assert.equal(r.calls.filter(c => c === 'session').length, 1, 'dispatch reached');
  assert.equal(r.calls.filter(c => c === 'health').length, 1, 'negative health decision reached');
  assert.equal(receipt.status, 'pending');
});
for (const mode of ['missing', 'malformed', 'hardlink', 'wrong-input']) test('checkpoint proof cannot be bypassed: ' + mode, async () => {
  const f = fixture();
  if (mode === 'missing') fs.unlinkSync(f.sidecar);
  if (mode === 'malformed') fs.writeFileSync(f.sidecar, '{');
  if (mode === 'hardlink') fs.linkSync(f.sidecar, f.sidecar + '.copy');
  const r = operation(f), receipt = await r.run(mode === 'wrong-input' ? {choicesDigest:'0'.repeat(64)} : {});
  assert.ok(r.calls.includes('session') && r.calls.includes('manifest'), 'real dispatch and identity decisions reached');
  assert.equal(receipt.status, 'pending'); assert.equal(r.calls.filter(c => c === 'health').length, 0);
});
for (const [label, change] of Object.entries({
  account:f => {f.m.infrastructure.cloudflare.account_id = 'b'.repeat(32);},
  name:f => {f.m.client.display_name = 'Another Brain';},
  slug:f => {f.m.client.slug = 'other';},
  worker:f => {f.m.brain.worker_name = 'other-brain';},
  database:f => {f.m.infrastructure.cloudflare.d1_database_name = 'other-brain';},
  index:f => {f.m.infrastructure.cloudflare.vectorize_index = 'other-brain';},
  ocr:f => {f.m.safety.ocr.enabled = true;},
  digest:f => {f.state.choicesDigest = '0'.repeat(64);},
  arguments:f => {f.state.arguments[1] = path.join(f.folder, 'copy.json');},
  completedIdentity:f => {f.state.identity.manifestIdentity = '0'.repeat(64);},
  missingHost:f => {delete f.m.brain.domain;},
})) test('no completion for changed saved binding: ' + label, async () => {
  const f = fixture(); change(f); f.save(); const r = operation(f);
  const before = fs.readFileSync(f.sidecar, 'utf8'), receipt = await r.run();
  assert.equal(r.calls.filter(c => c === 'session').length, 1, 'real dispatch reached');
  assert.ok(r.calls.includes('manifest'), 'manifest identity decision reached');
  assert.equal(receipt.status, 'pending'); assert.equal(r.calls.filter(c => c === 'health').length, 0);
  assert.equal(fs.readFileSync(f.sidecar, 'utf8'), before, 'status is read-only');
});
for (const file of ['manifest', 'sidecar']) test('edits during health cannot earn a completion receipt: ' + file, async () => {
  const f = fixture(), r = operation(f, async () => {fs.appendFileSync(f[file], ' '); return {reachable:true};});
  const receipt = await r.run();
  assert.equal(r.calls.filter(c => c === 'health').length, 1, 'actual asynchronous proof reached');
  assert.equal(receipt.status, 'pending');
});
test('both sides use setup display-name whitespace rules', async () => {
  const f = fixture(); f.state.choices.displayName = '  Sample Brain  ';
  f.state.choicesDigest = digest({schema:2, build:f.state.build, revision:1, choices:f.state.choices, folderIdentity:null}); f.save();
  const r = operation(f); assert.equal((await r.run()).status, 'verified'); assert.ok(r.calls.includes('health'));
});
for (const mismatch of [null,'accountId','hostname','planDigest','revision']) test('verified completion reaches the actual address prompt after reopening; mismatch=' + mismatch, async () => {
  const f = fixture(), r = operation(f), receipt = await r.run();
  assert.equal(receipt.status, 'verified'); assert.ok(r.calls.includes('health'), 'actual completion proof reached');
  assert.equal(r.presentations.length, 1, 'verified product projects its bound restoration proof');
  const restored = r.presentations[0], forms = require(path.join(root, 'ui/setup-forms.js'));
  const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json'), 'utf8'));
  const run = '1'.repeat(32), lease = '2'.repeat(32), pin = '3'.repeat(64);
  let state = forms.reduce(forms.initial(), {type:'boot',run,build:'offline',catalog:pin,
    catalogue:{promptKeys:['host.approve'],disclosures:[],doctorStates:[],reasons:[]},allowedOperations:[],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}});
  state = forms.reduce(state, {v:2,type:'hello-ack',run,lease,build:'offline',catalog:pin,nextSeq:1});
  state = forms.reduce(state, restored); assert.equal(state.fault, null, 'real restoration schema accepted');
  assert.equal(state.paid, null, 'health proof does not invent current paid-plan consent');
  const context = {accountId:restored.accountId,hostname:restored.hostname,planDigest:restored.planDigest};
  if (mismatch && mismatch !== 'revision') context[mismatch] = mismatch === 'hostname' ? 'other.example.invalid' : '0'.repeat(mismatch === 'accountId' ? 32 : 64);
  const prompt = {v:2,type:'prompt',run,lease,seq:1,request:'4'.repeat(32),key:'host.approve',
    revision:mismatch === 'revision' ? restored.revision + 1 : restored.revision,binding:pin,context};
  state = forms.reduce(state, prompt);
  if (mismatch) {assert.equal(state.pending, null); assert.equal(state.fault, 'protocol');}
  else {assert.equal(state.pending?.key, 'host.approve'); assert.match(forms.render(state, flow.solo), /sample.example.invalid/);}
});
test('unproven health never projects restoration authority', async () => {
  const f = fixture(), r = operation(f, async () => ({reachable:false}));
  assert.equal((await r.run()).status, 'pending'); assert.ok(r.calls.includes('health'));
  assert.equal(r.presentations.length, 0);
});
test('the real page receiver carries verified restoration through to the next address prompt', async () => {
  const f = fixture(), r = operation(f); await r.run(); assert.equal(r.presentations.length, 1);
  const app = require(path.join(root, 'ui/app.js')), forms = require(path.join(root, 'ui/setup-forms.js'));
  const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json'), 'utf8'));
  const nodes = new Map(); let receive;
  const get = id => {if (!nodes.has(id)) nodes.set(id, {innerHTML:'',textContent:'',hidden:false,focus(){},
    addEventListener(){},querySelector(){return null;},querySelectorAll(){return [];}}); return nodes.get(id);};
  app.bindPage({document:{getElementById:get,addEventListener(){}},forms,
    webview:{addEventListener(_, callback){receive=callback;},postMessage(){}},
    crypto:{getRandomValues:bytes=>bytes.fill(1)},clock:()=>1000,interval(){}});
  const run = '1'.repeat(32), lease = '2'.repeat(32), pin = '3'.repeat(64), proof = r.presentations[0];
  receive({data:{type:'boot',run,build:'offline',catalog:pin,flow,
    catalogue:{promptKeys:['host.approve'],disclosures:[],doctorStates:[],reasons:[]},allowedOperations:[],
    readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}}});
  receive({data:{v:2,type:'hello-ack',run,lease,build:'offline',catalog:pin,nextSeq:1}});
  receive({data:proof});
  receive({data:{v:2,type:'prompt',run,lease,seq:1,request:'4'.repeat(32),key:'host.approve',revision:proof.revision,binding:pin,
    context:{accountId:proof.accountId,hostname:proof.hostname,planDigest:proof.planDigest}}});
  assert.match(get('screen').innerHTML, /sample.example.invalid/, 'production page receiver reaches the next real prompt');
  assert.doesNotMatch(get('screen').innerHTML, /lost its connection/);
});
for (const accountMatches of [true, false]) test('Finish renders before sign-in and cannot skip the new account/plan approval; account match=' + accountMatches, () => {
  const forms = require(path.join(root, 'ui/setup-forms.js'));
  const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json'), 'utf8'));
  const f = fixture(), run = '1'.repeat(32), lease = '2'.repeat(32), request = '3'.repeat(32), scope = '4'.repeat(64), cost = '5'.repeat(64);
  let state = forms.reduce(forms.initial(), {type:'boot', run, build:'offline', catalog:scope,
    catalogue:{promptKeys:['creation.resume','cloudflare.paid'], disclosures:[{digest:scope,text:'Sample creation scope'},{digest:cost,text:'Sample plan costs'}], doctorStates:[], reasons:[]},
    allowedOperations:[], readiness:{publisherVerified:false,insuranceVerified:false,technicalReview:null,helpNoteVersion:1,certificateNoteVersion:null,welcomeCosts:['Sample costs']}});
  state = forms.reduce(state, {v:2,type:'hello-ack',run,lease,build:'offline',catalog:scope,nextSeq:1});
  state = {...state, view:'working', approvedChoices:f.state.choices, approvedReview:{binding:f.state.choicesDigest}};
  const prompt = {v:2,type:'prompt',run,lease,seq:1,request,key:'creation.resume',revision:1,binding:scope,
    context:{accountId:f.state.identity.accountId,choicesDigest:f.state.choicesDigest,scopeDigest:scope}};
  state = forms.reduce(state, prompt);
  assert.equal(state.pending?.key, 'creation.resume', 'actual pre-account renderer validation reached');
  assert.match(forms.render(state, flow.solo), /Finish creating your Brain/);
  const {context,...reply} = prompt;
  state = forms.reduce(state, {...reply,type:'submit',action:'approve',value:true});
  state = forms.reduce(state, {v:2,type:'consumed',run,lease,seq:1,request,outcome:'accepted'});
  assert.notEqual(state.creationApproved, true, 'saved intent cannot stand in for this launch account/plan approval');
  assert.doesNotMatch(forms.render(state, {...flow.solo,workScreens:flow.workScreens}), /Creating your Brain in Cloudflare/);
  state = forms.reduce(state, {v:2,type:'lease-ready',run,lease,nextSeq:2});
  const accountId = accountMatches ? f.state.identity.accountId : 'b'.repeat(32), authAttempt = '6'.repeat(32);
  state = {...state,account:{accountId,authAttempt,label:'Sample account'}};
  const paid = {...prompt,seq:2,request:'7'.repeat(32),key:'cloudflare.paid',context:{accountId,authAttempt,label:'Sample account',costRevision:cost}};
  state = forms.reduce(state, paid); assert.equal(state.pending?.key, 'cloudflare.paid', 'fresh account/plan decision reached');
  const {context:paidContext,...paidReply} = paid;
  state = forms.reduce(state, {...paidReply,type:'submit',action:'paid',value:true});
  state = forms.reduce(state, {v:2,type:'consumed',run,lease,seq:2,request:paid.request,outcome:'accepted'});
  assert.equal(state.creationApproved === true, accountMatches);
});
for (const completed of [false, true]) test('unproved creation shows Finish before credential/preflight work; completed=' + completed, async () => {
  const f = fixture(), calls = [];
  if (completed) {
    const brainIdentity = digest({accountId:f.state.identity.accountId, hostname:f.m.brain.domain,
      worker:f.m.brain.worker_name, database:f.m.infrastructure.cloudflare.d1_database_id});
    f.state.identity.manifestIdentity = digest({brainIdentity, slug:f.m.client.slug}); f.save();
  }
  const session = {askSetup:async key => {calls.push(key); return {action:'approve', value:true};}};
  const context = {...fs, ...path, JSON, Buffer, Object, Array, Number, String,
    installerDigest:digest, installerVectorizeIndexMatches, installerText:v => v, installerPause:code => Object.assign(Error(code), {code}),
    verifiedInstallerSession:async () => {calls.push('session');},
    loadManifest:file => ({m:JSON.parse(fs.readFileSync(file, 'utf8'))}),
    runCliCommandWithCredentialBoundary:async () => {calls.push('credential-boundary'); throw Error('fixture-preflight-unavailable');},
    closePrompts:() => calls.push('closed'), randomBytes:crypto.randomBytes};
  vm.createContext(context);
  const start = source.indexOf('function numberedManifest('), end = source.indexOf('// Setup can find', start);
  vm.runInContext(source.slice(start, end) + exported('runNumberedKitSetup') + ';this.run=runNumberedKitSetup;', context);
  const kit = {control:{build:f.state.build}, choices:f.state.choices, choicesDigest:f.state.choicesDigest,
    folderIdentity:null, arguments:f.state.arguments, scopeDigest:'4'.repeat(64), costRevision:'5'.repeat(64)};
  await assert.rejects(context.run({manifest:f.manifest, session, kit, flags:{}}), /fixture-preflight-unavailable/);
  assert.equal(calls[0], 'session', 'real saved-creation validator reached');
  assert.deepEqual(calls, ['session', 'creation.resume', 'credential-boundary', 'closed']);
});
test('kit tries creation proof before launching any creation child', () => {
  const kit = fs.readFileSync(path.join(lane, baseline ? 'in/kit/steps.ps1' : 'out/kit/steps.ps1'), 'utf8');
  const body = kit.slice(kit.indexOf('function Invoke-VisualCreationStage('), kit.indexOf('function Complete-SetupModel('));
  assert.ok(body.includes('Read-SetupSavedState'), 'real saved-state stage reached');
  assert.ok(body.indexOf('Get-SetupCreationStatus $saved') >= 0, 'saved proof decision exists');
  assert.ok(body.indexOf('Get-SetupCreationStatus $saved') < body.indexOf('Invoke-SetupCommand $saved.arguments'));
  assert.doesNotMatch(body, /catch \{ \$saved=\$null \}/, 'invalid saved state cannot become a null dereference');
});
test('preflight never enumerates arbitrary profile copies', () => {
  const script = fs.readFileSync(path.join(product, 'tools/preflight.ps1'), 'utf8');
  const manifests = script.slice(script.indexOf('Write-Host "MANIFESTS"'), script.indexOf('Write-Host "-----"'));
  assert.ok(manifests.includes('$pointerHelper'), 'actual selection block reached');
  assert.doesNotMatch(manifests, /Get-ChildItem[^\n]*\$HOME|searched your home folder/);
  assert.match(manifests, /--setup-preflight-locator/);
  assert.match(manifests, /copies outside Setup.*ignored/i);
});
test('the supplied kit bytes match the installer overlay pins and fixtures', () => {
  const pins = JSON.parse(fs.readFileSync(path.join(root, 'source/setup-exe/engine-hooks.json'), 'utf8')).files;
  for (const name of ['start.ps1', 'steps.ps1']) {
    const kit = fs.readFileSync(path.join(lane, baseline ? 'in/kit' : 'out/kit', name));
    assert.ok(pins[name].hooks.length > 0, 'real pinned source decision reached');
    assert.equal(crypto.createHash('sha256').update(kit).digest('hex'), pins[name].sha256, name);
    assert.deepEqual(fs.readFileSync(path.join(root, 'tests/fixtures/engine', name)), kit);
  }
});
for (const sameName of [true, false]) test('actual health command enforces the requested Brain name; match=' + sameName, async () => {
  let requests = 0, keyCalls = 0;
  const context = {JSON, Object, Array, Number, String,
    loadManifest:() => ({m:{brain:{domain:'sample.example.invalid'}}}), info:() => {},
    installerPause:code => Object.assign(Error(code), {code}),
    healthProbeVerdict:() => 'accept',
    http:() => {throw Error('network forbidden');},
    resolveAdminKey:() => {throw Error('real credentials forbidden');},
    die:message => {throw Error(message);}};
  vm.createContext(context); vm.runInContext(exported('cmdHealth') + ';this.run=cmdHealth;', context);
  await assert.rejects(context.run('fixture-manifest', {expectBrainName:'sample', durableAdminKeyOnly:true, installerReceipt:true,
    request:async () => {requests++; return {ok:true, status:200, text:async () => JSON.stringify({ok:true, status:'ok',
      accepting_documents:true, version:'fixture', vector_drain_mode:'active', vector_writer_protocol:'lease-v1', brain:sameName ? 'sample' : 'other'})};},
    resolveKey:(_, options) => {keyCalls++; assert.equal(options.ignoreEnvironment, true); return null;}}),
    sameName ? /no admin key/ : /INSTALLER_RECORD_CHANGED/);
  assert.equal(requests, 1, 'actual health identity decision reached');
  assert.equal(keyCalls, sameName ? 1 : 0, 'a different Brain never reaches private readiness');
});
test('real scoped locator ignores two profile copies and selects only Setup folder', async () => {
  const f = fixture(), home = path.join(f.folder, 'home'), local = path.join(home, 'local'); fs.mkdirSync(local, {recursive:true});
  for (const name of ['evidence-one', 'evidence-two']) {const dir = path.join(home, name); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'brain.manifest.json'), '{}');}
  const helper = path.join(product, 'operations/installed-manifest.mjs');
  const env = {...process.env, HOME:home, USERPROFILE:home, LOCALAPPDATA:local, BRAIN_NO_WRANGLER_LOGIN:'1'};
  const run = flag => spawnSync(process.execPath, [helper, flag], {env, encoding:'utf8'});
  const control = run('--preflight-locator'); assert.equal(control.status, 2, 'existing real pointer decision reached');
  const missing = run('--setup-preflight-locator'); assert.equal(missing.status, 2); assert.equal(missing.stdout, '');
  const installed = path.join(local, 'FinancialBrainClient', '0436', 'brain.manifest.json');
  fs.mkdirSync(path.dirname(installed), {recursive:true}); fs.writeFileSync(installed, '{}');
  const selected = run('--setup-preflight-locator'); assert.equal(selected.status, 0); assert.equal(selected.stdout.trim(), installed);
  const api = await import(pathToFileURL(helper).href);
  api.rememberInstalledManifest(f.manifest, {home, environment:env});
  const pointed = run('--setup-preflight-locator'); assert.equal(pointed.status, 0); assert.equal(pointed.stdout.trim(), f.manifest);
  fs.unlinkSync(f.manifest);
  const unsafe = run('--setup-preflight-locator'); assert.equal(unsafe.status, 3, 'broken pointer must not fall through to another install');
});
