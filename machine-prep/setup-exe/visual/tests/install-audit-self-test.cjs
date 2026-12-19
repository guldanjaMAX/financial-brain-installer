'use strict';
// The JS tests execute the shipped reducer. C#/PowerShell assertions are source
// contracts; install-audit-native-self-test.ps1 exercises those methods on Windows.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const flow = JSON.parse(read('ui/flow.json'));
const host = read('source/setup-exe/VisualHost.cs');
const id = '1'.repeat(32), digest = '2'.repeat(64);
const draft = { schema: 2, revision: 1, displayName: 'Sample Books', slug: 'sample-books',
  ocr: false, answerModel: 'built-in', folderSelection: { mode: 'skip' } };
const boot = { type: 'boot', run: id, build: 'audit-fixture', catalog: digest,
  catalogue: { promptKeys: ['setup.welcome'], disclosures: [{digest, text: 'Sample scope'}], doctorStates: [], reasons: [] },
  allowedOperations: [], readiness: { publisherVerified: false, insuranceVerified: false,
    technicalReview: null, helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Sample costs'] } };
function start() {
  const s = forms.reduce(forms.initial(), boot);
  assert.equal(s.fault, null, 'reached valid boot');
  return s;
}
test('cold preparation copy covers measured time without claiming a completed install', () => {
  assert.equal(flow.solo.prepare.time, 'Usually 5-20 minutes on a new PC');
  assert.equal(flow.solo['setup.welcome'].time, 'About 40 minutes total');
  assert.equal(flow.solo['setup.welcome'].now, '');
  assert.equal(flow.solo['setup.welcome'].expect, undefined, 'one calm welcome line');
  // 18q item 5: the elapsed timer lives in the wait card foot, so the lead line says plainly that nothing is needed.
  assert.match(flow.solo.prepare.now, /Nothing is needed from you/);
  for (const key of ['node','git','tool-claude','kit']) assert.equal(flow.screens[key].time, flow.solo.prepare.time);
  assert.doesNotMatch(JSON.stringify(flow), /About 6 min/);
});
test('fixed resume diagnostics retain the actual guard code without raw errors', () => {
  const observer = read('source/setup-exe/engine-observer.ps1');
  assert.match(observer, /'RUN_FOLDER_EXISTS','CHECKSUM_MISMATCH','SOURCE_PIN_MISMATCH','IDENTITY_MISMATCH','PACKAGE_INCOMPLETE'/);
  assert.match(observer, /'CHECKSUM_COUNT','CHECKSUM_FORMAT','CHECKSUM_PATH','PACKAGE_BYTES','ARCHIVE_COUNT'/);
  assert.match(observer, /\$code=\$message/);
  assert.match(observer, /Write-Host \('Engine error \{0\}:\{1\} \{2\}'/);
  assert.doesNotMatch(observer, /Write-Host\s+\$(?:message|Failure)\b/);
  const tail = read('source/setup-exe/SetupHelp.cs');
  const pattern = tail.match(/@"(\\AEngine error [^\n]+)"/)[1].replace(/^\\A/, '^').replace(/\\z$/, '$');
  const diagnostic = new RegExp(pattern);
  for (const code of ['RUN_FOLDER_EXISTS','CHECKSUM_MISMATCH','SOURCE_PIN_MISMATCH','PACKAGE_INCOMPLETE','PREFLIGHT_STOP','TOOLS_FAILED']) {
    assert.ok(diagnostic.test('Engine error start.ps1:240 '+code), 'actual support-tail pattern retains '+code);
  }
  assert.equal(diagnostic.test('Engine error start.ps1:240 private error text'),false);
});
test('failed browser dispatch reaches a visible recovery surface and retains manual controls', () => {
  const body = host.slice(host.indexOf('public Task OpenAsync(Uri uri,'), host.indexOf('private bool OpenBrowser(Uri target)'));
  assert.match(body, /if \(await opening\) \{/);
  assert.ok(body.indexOf('if (await opening)') < body.indexOf('surface = new TableLayoutPanel'));
  assert.match(body, /Setup could not open your browser/);
  assert.match(body, /Control\("reopen"\)/);
  assert.match(body, /Control\("copy-link"\)/);
  assert.match(body, /if \(Cancel != null\) Cancel\(\)/);
  assert.match(host, /if \(browserLauncher != null\) return browserLauncher\(target\)/, 'native probe can deny browser dispatch without launching one');
});
test('host keeps an unapproved draft for same-window retry and sends no folder path', () => {
  const adapter = read('ui/app.js');
  assert.match(adapter, /'retry-draft'/, 'page adapter accepts the host draft frame');
  assert.match(host, /var draftSource = previousOnboarding \?\? onboarding/);
  assert.match(host, /retryDraft = draftSource\.RetryDraft\(\)/);
  assert.match(host, /selected = draftSource\.RetryFolder/);
  assert.match(host, /type = "retry-draft", run = onboarding\.Run, choices = retryDraft/);
  const onboarding = read('source/setup-exe/SetupOnboarding.cs');
  const method = onboarding.slice(onboarding.indexOf('internal Dictionary<string, object> RetryDraft()'), onboarding.indexOf('internal Dictionary<string, string> EngineEnvironment()'));
  assert.match(method, /draft\["revision"\] = 1/);
  assert.match(method, /restored\.Revalidate\(\), identity/);
  assert.doesNotMatch(method, /Approved\s*=/);
  const frame = host.slice(host.indexOf('type = "retry-draft"'), host.indexOf('retryDraft = null'));
  assert.doesNotMatch(frame, /selected\.Path|"path"|"accountId"|"manifestIdentity"/);
});
test('retry draft restores form values and still requires a fresh welcome and review', () => {
  let s = start();
  s = forms.reduce(s, {type:'retry-draft', run:id, choices:draft});
  assert.equal(s.fault, null);
  assert.equal(s.approvedChoices, null);
  assert.equal(s.lease, null);
  assert.equal(s.outbox, null);
  assert.deepEqual(s.retryDraft, draft);
  s = forms.reduce(s, {v:2, type:'hello-ack', run:id, build:boot.build, catalog:digest, lease:'3'.repeat(32), nextSeq:1});
  const p = {v:2, type:'prompt', run:id, lease:s.lease, seq:1, request:'4'.repeat(32), key:'setup.welcome', revision:1,
    binding:digest, context:{scopeDigest:digest}};
  s = forms.reduce(s,p);
  const action = forms.actionMessage(s,'approve',new Map(),'5'.repeat(32));
  assert.ok(action, 'welcome decision reached');
  s = forms.reduce(s,action);
  s = forms.reduce(s,{v:2,type:'consumed',run:id,lease:p.lease,seq:1,request:p.request,outcome:'accepted'});
  assert.equal(s.fault,null);
  assert.equal(s.view,'choices');
  assert.equal(s.approvedChoices,null);
  assert.equal(s.collection.draft.displayName,'Sample Books');
  assert.equal(s.selectedFolder,null);
  const html=forms.render(s,flow.solo);
  assert.match(html,/Sample Books/);
  assert.match(html,/Your saved choices are selected below/);
  assert.match(html,/name="folderMode" value="skip"[^>]* checked/, 'an explicit saved skip remains selected');
  const noFolder=forms.actionMessage(s,'collect',new Map([['displayName','Sample Books'],['slug','sample-books'],['ocr','false'],['answerModel','built-in']]));
  assert.ok(noFolder,'collect decision reached');
  const rejected=forms.reduce(s,noFolder);
  assert.equal(rejected.error,'folder');
  assert.equal(rejected.outbox,null);
});
test('stale, selected-folder and late retry drafts cannot authorize or replace choices', () => {
  let reached=0;
  for (const message of [
    {type:'retry-draft',run:'9'.repeat(32),choices:draft},
    {type:'retry-draft',run:id,choices:{...draft,folderSelection:{mode:'selected',selectionId:'8'.repeat(32)}}},
    {type:'retry-draft',run:id,choices:{...draft,revision:2}}
  ]) {
    reached++;
    const s=forms.reduce(start(),message);
    assert.ok(s.fault);
    assert.equal(s.approvedChoices,null);
  }
  const active={...start(),view:'choices',collection:{revision:1,submitted:null}};
  reached++;
  const s=forms.reduce(active,{type:'retry-draft',run:id,choices:draft});
  assert.ok(s.fault);
  assert.equal(s.approvedChoices,null);
  assert.equal(reached,4);
});
test('production page receiver carries a retry draft through welcome to the rendered form', () => {
  const nodes=new Map(),sent=[];
  let receiver,click;
  const get=id=>{
    if(!nodes.has(id))nodes.set(id,{innerHTML:'',textContent:'',hidden:true,focus(){},addEventListener(){},
      querySelector(){return null;},querySelectorAll(){return [];}});
    return nodes.get(id);
  };
  const document={getElementById:get,addEventListener(type,fn){if(type==='click')click=fn;},querySelectorAll(){return [];}};
  const window={document,SetupForms:forms,performance:{now:()=>1000},location:{origin:'https://setup.invalid'},
    setInterval(){},FormData:Map,crypto:{randomUUID:()=>id},requestAnimationFrame(fn){fn();},
    chrome:{webview:{postMessage(m){sent.push(m);},addEventListener(type,fn){receiver=fn;}}}};
  vm.runInNewContext(read('ui/app.js'),{window});
  const send=data=>receiver({data});
  send({...boot,flow});
  assert.equal(sent[0].type,'ui-ready');
  send({type:'retry-draft',run:id,choices:draft});
  const lease='3'.repeat(32),request='4'.repeat(32);
  send({v:2,type:'hello-ack',run:id,lease,build:boot.build,catalog:digest,nextSeq:1});
  send({v:2,type:'prompt',run:id,lease,seq:1,request,key:'setup.welcome',revision:1,binding:digest,context:{scopeDigest:digest}});
  click({target:{closest(){return {type:'button',dataset:{action:'approve'}};}}});
  assert.equal(sent.at(-1).action,'approve','actual page submitted welcome');
  send({v:2,type:'consumed',run:id,lease,seq:1,request,outcome:'accepted'});
  assert.match(get('screen').innerHTML,/Sample Books/);
  assert.match(get('screen').innerHTML,/Your saved choices are selected below/);
  assert.equal(sent.length,2,'draft itself sent no approval');
});
test('pending installation cannot use the ready headline before the first answer is checked', () => {
  const operation='6'.repeat(32);
  let s=forms.reduce(forms.initial(),{...boot,allowedOperations:[{operation,view:'finish',provider:'brain',mode:'browser'}]});
  s=forms.reduce(s,{type:'installation-finish',run:id,hostname:'brain.example.invalid',operation,
    files:'loading',connection:'loading',answerReceipt:null});
  assert.equal(s.view,'finish','pending finish decision reached');
  const html=forms.render(s,flow.solo);
  assert.match(html,/Your Brain is set up/);
  assert.doesNotMatch(html,/Your Brain is ready|Congratulations|done-confetti/);
  assert.match(html,/See your Brain in the browser/);
  assert.match(html,/First files: Still checking/);
  assert.match(html,/first answer check is waiting/);
});
test('counted native tools fixture replaces the real cache downloader before invoking tools', () => {
  const native=read('tests/cold-tools-native-self-test.ps1');
  const stub=native.indexOf('function Initialize-VisualWranglerCache { }');
  const call=native.indexOf("Invoke-InstallerDoctor 'fixture-node'");
  assert.ok(call>=0, 'native fixture reaches its tools call');
  assert.ok(stub>=0 && stub<call, 'real download is replaced before the counted adapter runs');
});
