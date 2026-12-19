'use strict';
// Real reducer and page adapter, inert clipboard/WebView, no browser or CLI.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const forms = require(path.join(root, 'ui/setup-forms.js'));
const app = require(path.join(root, 'ui/app.js'));
const flow = require(path.join(root, 'ui/flow.json'));
const run = '1'.repeat(32), operation = '2'.repeat(32), answerReceipt = '3'.repeat(32);
const boot = { type: 'boot', run, build: 'offline-finish-ui', catalog: '4'.repeat(64),
  catalogue: { promptKeys: ['answer.check'], disclosures: [], doctorStates: [], reasons: [] },
  allowedOperations: [{ operation, view: 'finish', provider: 'brain', mode: 'browser' }],
  readiness: { publisherVerified: false, insuranceVerified: false, technicalReview: null,
    helpNoteVersion: 1, certificateNoteVersion: null, welcomeCosts: ['Reviewed costs'] } };
const finish = { type: 'installation-finish', run, operation, hostname: 'brain.example.invalid',
  files: 'indexed', fileCount: 7, checks: 'done', connection: 'verified', google: 'verified', answerReceipt };
function ready(overrides = {}) {
  const initial = forms.reduce(forms.initial(), boot);
  const state = forms.reduce({ ...initial, verifiedAnswer: answerReceipt }, { ...finish, ...overrides });
  assert.equal(forms.viewKey(state), 'finish', 'real accepted finish decision reached');
  assert.equal(state.proof.operation, operation);
  return state;
}
const html = state => forms.render(state, flow.solo);
const row = (page, key) => {
  const match = page.match(new RegExp('<li[^>]*data-finish-item="' + key + '"[\\s\\S]*?</li>'));
  assert.ok(match, key + ' row reached');
  return match[0];
};

test('all available checks done: approved sections, green checks and Claude primary', () => {
  const page = html(ready());
  for (const text of ['Your Brain is ready.', 'Done',
    'How to use your Brain in Claude', 'Try one', 'Use Claude Code for desktop']) assert.ok(page.includes(app.escape(text)), text);
  for (const key of ['brain', 'files', 'claude']) {
    assert.match(row(page, key), /finish-item complete/);
    assert.match(row(page, key), /<svg [^>]*aria-hidden="true"/);
    assert.match(row(page, key), /class="sr-only">Verified: /);
  }
  assert.match(row(page, 'brain'), /Your test answer included sources/);
  assert.match(row(page, 'files'), /First files loaded: 7/);
  assert.equal((page.match(/class="finish-item complete done-row/g) || []).length, 3);
  assert.match(row(page, 'google'), /finish-item complete/, 'access proves only connection');
  assert.doesNotMatch(page,/data-finish-item="source-gmail"/);
  const ms=ready({google:'pending'});
  const linked={...ms,msOperation:operation};
  assert.match(row(html(linked),'google'),/finish-item complete/);
  assert.match(row(html(linked),'source-microsoft'),/finish-item pending/);
  assert.match(row(html({...linked,msOperation:run}),'google'),/finish-item pending/);
  assert.match(row(html(ms),'google'),/finish-item pending/);
  const sourceStates = ['gmail','drive','calendar'].map(sourceId => ({sourceId,selected:true,phase:'checked',
    accepted:1,stored:1,queryVisible:1,remaining:0,coverage:null,reasonCode:null}));
  assert.match(row(html({...ready(),sourceStates}),'google'),/finish-item complete/);
  assert.equal((page.match(/class="primary"/g) || []).length, 1);
  assert.doesNotMatch(page, />Open my Brain</);
  assert.match(page, /class="quiet" data-action="provider"[^>]*>See your Brain in the browser</);
});

test('a scheduled daily gets a tick and its next time; only a completed daily is verified', () => {
  const nextRun = '2030-01-02T09:00:00.000Z';
  const state = ready({daily:{state:'on', nextRun}});
  const scheduled = row(html(state), 'refresh');
  assert.match(scheduled, /finish-item complete/);
  assert.match(scheduled, /Daily refresh scheduled/);
  assert.ok(scheduled.includes(new Date(nextRun).toLocaleString(undefined, {dateStyle:'medium', timeStyle:'short'})));
  assert.doesNotMatch(scheduled, /verified/i);
  const message = {type:'finish-live-status', operation, request:'a'.repeat(32),
    passkey:null, files:null, watch:false, bank:null, dailyCompleted:true};
  const completed = forms.reduce(state, message);
  assert.match(row(html(completed), 'refresh'), /Daily refresh verified/);
  for (const dailyCompleted of [null, false]) {
    const unproven = forms.reduce(completed, {...message, dailyCompleted});
    assert.doesNotMatch(row(html(unproven), 'refresh'), /verified/i);
  }
});

test('an unconfirmed public note is visible while checking and after timeout', () => {
  for (const checks of ['checking', 'timeout']) {
    const page = html(ready({ checks, answerReceipt: null, noteUnconfirmed: true }));
    const answer = row(page, 'answer');
    assert.match(answer, /finish-item pending/);
    assert.match(answer, /Setup could not confirm that the sample note was saved/);
    assert.match(answer, /data-action="help-panel"/);
    assert.doesNotMatch(answer, /Verified:|First answer checked/);
    if (checks === 'timeout') assert.doesNotMatch(page, /Reopen Setup to check again/);
  }
});

test('bank pending: opening a bank page never fabricates a green check', () => {
  const state = ready();
  const click = forms.actionMessage(state, 'finish-open-bank');
  const opening = forms.reduce(state, click);
  assert.equal(opening.outbox.type, 'finish-open-bank', 'real bank action reached');
  const returned = forms.reduce(opening, { type: 'bank-open-result', operation, outcome: 'done' });
  assert.equal(returned.bank.stage, 'loading', 'shell receipt cannot bypass keys');
  assert.doesNotMatch(html(returned), /Bank connected/);
  const back = forms.reduce(returned, {type:'bank-keys-later',operation});
  const bank = row(html(back), 'bank');
  assert.match(bank, /finish-item pending/);
  assert.match(bank, /data-action="finish-open-bank"/);
  assert.doesNotMatch(bank, /<svg|Verified:|Bank connected/);
});

test('missing passkey, watch and refresh evidence stays visibly pending', () => {
  const state = ready(), page = html(state);
  for (const key of ['passkey', 'refresh']) {
    assert.match(row(page, key), /finish-item pending/);
    assert.doesNotMatch(row(page, key), /<svg|Verified:/);
  }
  assert.doesNotMatch(page, /Daily refresh on|Next run tomorrow|folder is watched/);
  assert.match(page, /Passkey not confirmed/);
});

test('four live checks verified replace the pending header without claiming a first answer', () => {
  const pending = ready({ answerReceipt: null, checks: 'checking' });
  const continued = forms.reduce(pending, forms.actionMessage(pending,'continue-load'));
  assert.equal(continued.backgroundOperation,operation);
  assert.match(html(continued), /finish-pending-mark/);
  const checked = forms.reduce(continued, { type: 'finish-live-status', operation, request: 'a'.repeat(32),
    passkey: true, files: true, watch: true, bank: true });
  const page = html(checked);
  for (const key of ['passkey', 'files', 'watch', 'bank']) assert.match(row(page, key), /finish-item complete/);
  assert.doesNotMatch(page, /class="done-mark"><svg/, 'live checks alone cannot complete Finish');
  assert.match(page, /Setup verified your passkey, files, folder watch and bank/);
  assert.doesNotMatch(page, /Some checks are still pending below/);
  assert.match(row(page, 'answer'), /finish-item pending/);
});

test('connector pending: link stays visible after copy, with current Plugins directions', () => {
  let state = ready();
  assert.match(row(html(state), 'remote'), /finish-item pending/);
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote'));
  assert.equal(state.outbox.type, 'finish-copy-connector', 'real connector decision reached');
  for (const outcome of ['done', 'failed']) {
    const next = forms.reduce(state, { type: 'connector-copy-result', operation, outcome });
    const page = html(next);
    assert.match(page, /readonly[^>]*value="https:\/\/brain.example.invalid\/mcp"/);
    assert.match(page, /claude.ai &gt; Plugins &gt; Add &gt; custom connector/);
    assert.match(page, /Financial Brain/);
    assert.doesNotMatch(page, /Customize|Open Claude connectors/);
    assert.match(page, /data-action="finish-remote-done"/);
    assert.equal((page.match(/class="primary"/g) || []).length, 1);
  }
});

test('owner connector confirmation is acknowledged without claiming Setup verified it', () => {
  let state = ready();
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote'));
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote-done'));
  assert.equal(state.remoteDone, true, 'owner confirmation decision reached');
  const remote = row(html(state), 'remote');
  assert.match(remote, /You confirmed Claude/);
  assert.match(remote, /Confirmed by you/);
  assert.doesNotMatch(remote, /Verified:/);
  assert.equal(state.verifiedAnswer, answerReceipt);
});

test('owner connector confirmation cannot carry over to a different finish operation', () => {
  let state = ready();
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote'));
  state = forms.reduce(state, forms.actionMessage(state, 'finish-remote-done'));
  assert.equal(state.remoteDoneOperation, operation, 'owner confirmation reached for the current Brain');
  const changed = { ...state, proof: { ...state.proof, operation: '9'.repeat(32) } };
  assert.doesNotMatch(row(html(changed), 'remote'), /You confirmed Claude|Confirmed by you/);
  assert.match(row(html(changed), 'remote'), /Connect now/);
});

test('each selected source keeps its honest loading or checked status', () => {
  const state = ready();
  const page = html({ ...state, sourceStates: [
    { sourceId: 'calendar', selected: true, phase: 'checked', accepted: 0, stored: 0, remaining: 0, queryVisible: 0 },
    { sourceId: 'drive', selected: true, phase: 'partial', queryVisible: 4 }
  ] });
  assert.match(row(page, 'source-calendar'), /finish-item complete/);
  assert.match(row(page, 'source-calendar'), /Google Calendar/);
  assert.match(row(page, 'source-calendar'), /0 available to ask about/);
  assert.match(row(page, 'source-drive'), /finish-item pending/);
  assert.match(row(page, 'source-drive'), /Some items are still loading/);
  assert.doesNotMatch(row(page, 'source-drive'), /<svg|Verified:/);
});

test('pending files, Google and Claude never acquire completion icons', () => {
  const state = ready({ files: 'loading', fileCount: null, checks: 'waiting', connection: 'loading',
    google: 'pending', claudeAction: 'sign-in', answerReceipt: null });
  const page = html(state);
  for (const key of ['google', 'files', 'claude', 'answer']) {
    assert.match(row(page, key), /finish-item pending/);
    assert.doesNotMatch(row(page, key), /<svg|Verified:/);
  }
  assert.match(page, /data-action="email-choose"/);
  assert.match(page, /data-action="pc-review"/);
  assert.doesNotMatch(page, /You're ready\.|First answer checked, with sources/);
});

test('source counts use checked available counts only and preserve zero', () => {
  const state = ready();
  const page = html({ ...state, sourceStates: [
    { sourceId: 'gmail', selected: true, phase: 'checked', accepted: 12, stored: 12, remaining: 0, queryVisible: 12 },
    { sourceId: 'calendar', selected: true, phase: 'checked', accepted: 0, stored: 0, remaining: 0, queryVisible: 0 },
    { sourceId: 'drive', selected: true, phase: 'loading', queryVisible: 999 }
  ] });
  assert.match(row(page, 'source-gmail'), /12 available/);
  assert.match(row(page, 'source-calendar'), /0 available/);
  assert.doesNotMatch(row(page, 'google'), /999|12 emails, 0 events and/);
});

test('three examples are copyable and expectations keep daily refresh conditional', () => {
  const page = html(ready());
  assert.equal((page.match(/data-action="finish-copy-question-/g) || []).length, 3);
  assert.match(page, /What did I spend on software last month\?/);
  assert.match(page, /Which clients owe us money\?/);
  assert.match(page, /Summarize this week&#39;s emails about &lt;client&gt;/);
  assert.match(page, /1–2 weeks/);
  assert.match(page, /When daily refresh is on/);
  assert.match(page, /Help with my Brain/);
  const onboarding = forms.reduce(ready(), forms.actionMessage(ready(), 'finish-onboarding'));
  assert.equal(onboarding.finishOnboarding, true, 'real onboarding guide decision reached');
  assert.match(html(onboarding), /https:\/\/financialbrain.ai\/onboarding/);
});

test('Start opens the practical first-question guide without opening the web app', () => {
  const state = ready();
  const starting = forms.reduce(state, forms.actionMessage(state, 'finish-start'));
  assert.equal(starting.finishUse, true, 'real start guide decision reached');
  assert.deepEqual(starting.outbox, {type:'finish-open-local-claude', operation});
  assert.match(html(starting), /id="finish-use-title"/);
  const local = 'Open Claude Code for desktop and choose Local with your Financial Brain folder.';
  assert.ok(html(state).includes(local));
  assert.equal(html(starting).split(local).length - 1, 2);
  const opened = forms.reduce(starting, {type:'finish-local-claude-opened', operation});
  assert.equal(html(opened).split(local).length - 1, 1);
  assert.match(html(opened), /Paste the first question below and send it/);
  assert.match(html(starting), /data-action="setup-open-folder"/);
  assert.equal(forms.actionMessage(forms.initial(), 'finish-start'), null);
});

function page(clipboard) {
  const nodes = new Map(), sent = [], focused = []; let receive, click;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false, focus() { focused.push(id); },
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'click') click = fn; } },
    forms, clipboard, webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { sent.push(m); } },
    crypto: { getRandomValues: bytes => bytes.fill(1) }, clock: () => 1000, interval() {} });
  receive({ data: { ...boot, flow } });
  receive({ data: { ...finish, checks: 'waiting', answerReceipt: null } });
  assert.match(get('screen').innerHTML, /id="finish-ready-title">Done</, 'real finish receiver reached');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].type, 'ui-ready', 'boot handshake reached');
  assert.equal(sent[1].type, 'finish-live-check', 'opening Finish requests live evidence');
  return { get, sent, focused, receive: data => receive({data}), click: action => click({ target: { closest() { return { type: 'button',
    disabled: false, dataset: { action } }; } } }) };
}
test('real page copies a fixed example and announces success only after clipboard success', async () => {
  const copied = []; let resolve;
  const p = page({ writeText(value) { copied.push(value); return new Promise(done => { resolve = done; }); } });
  p.click('finish-copy-question-0');
  assert.deepEqual(copied, ['What did I spend on software last month?']);
  assert.doesNotMatch(p.get('finish-copy-status').textContent, /Copied/);
  resolve(); await Promise.resolve(); await Promise.resolve();
  assert.match(p.get('finish-copy-status').textContent, /Copied/);
  assert.deepEqual(p.sent.map(m => m.type), ['ui-ready','finish-live-check'], 'copy sends no additional host operation');
});
test('clipboard failure and absent clipboard offer manual copy without a false success', async () => {
  for (const clipboard of [undefined, { writeText() { return Promise.reject(Error('denied')); } }]) {
    const p = page(clipboard);
    p.click('finish-copy-question-1');
    await Promise.resolve(); await Promise.resolve();
    assert.match(p.get('finish-copy-status').textContent, /Select the question/);
    assert.doesNotMatch(p.get('finish-copy-status').textContent, /Copied/);
  }
});
test('page receiver redraws and focuses the start guide after the primary action', () => {
  const p = page();
  p.click('finish-start');
  assert.match(p.get('screen').innerHTML, /id="finish-use-title"/);
  assert.equal(p.focused.at(-1), 'finish-use-title', 'keyboard focus reaches the actual start guide');
  assert.deepEqual(p.sent.map(m => m.type), ['ui-ready','finish-live-check','finish-open-local-claude'], 'one local launch per click');
});

module.exports = { ready, finish, boot };

// FINISH-LIVE: real page/reducer with a fake monotonic clock and inert host.
function livePage() {
  const nodes = new Map(), sent = []; let receive, timer, click, now = 1000;
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false,
      focus() {}, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } });
    return nodes.get(id);
  };
  app.bindPage({ document: { getElementById: get, addEventListener(type, fn) { if (type === 'click') click = fn; } }, forms,
    webview: { addEventListener(_, fn) { receive = fn; }, postMessage(m) { sent.push(m); } },
    crypto: { getRandomValues: bytes => bytes.fill(sent.length + 1) }, clock: () => now, interval(fn) { timer = fn; } });
  const emit = data => receive({data});
  emit({...boot, flow});
  timer();
  emit({...finish, files:'unconfirmed', checks:'timeout', fileCount:null, answerReceipt:null});
  assert.match(get('screen').innerHTML, /id="finish-ready-title">Done</, 'accepted real Finish reached');
  const polls = () => sent.filter(m => m.type === 'finish-live-check');
  const reply = (values = {}, request = polls().at(-1)) => {
    assert.ok(request, 'real live-status request reached');
    emit({type:'finish-live-status',operation,request:request.request,passkey:null,files:null,watch:null,bank:null,...values});
  };
  return {emit,reply,polls,html:()=>get('screen').innerHTML,
    tick(ms) { now += ms; timer(); },
    click(action) { click({target:{closest(){return {type:'button',disabled:false,dataset:{action}};}}}); }};
}

test('live Finish asks on open and ticks each row only after later evidence', () => {
  const p=livePage(); assert.equal(p.polls().length,1);
  for(const key of ['passkey','files','watch','bank']) assert.match(row(p.html(),key),/Still checking/);
  p.reply({passkey:true});
  assert.match(row(p.html(),'passkey'),/finish-item complete/);
  assert.match(row(p.html(),'bank'),/finish-item pending/);
  p.tick(30000); assert.equal(p.polls().length,2);
  p.reply({files:true,watch:true,bank:true});
  for(const key of ['passkey','files','watch','bank']) assert.match(row(p.html(),key),/finish-item complete/);
});

test('native window focus rechecks without overlapping an in-flight request', () => {
  const p=livePage(); p.emit({type:'finish-live-focus',operation});
  assert.equal(p.polls().length,1,'open request still in flight');
  p.reply(); p.emit({type:'finish-live-focus',operation});
  assert.equal(p.polls().length,2,'focus reached real outbound channel');
  p.reply({bank:true}); assert.match(row(p.html(),'bank'),/finish-item complete/);
});

test('connected bank returns from the real opening-bank screen to Finish ticked', () => {
  const p=livePage(); p.reply(); p.click('finish-open-bank');
  // The real reducer permits a saved receipt while the bank settings load.
  p.emit({type:'bank-keys-result',operation,outcome:'saved'});
  p.emit({type:'bank-browser-opening',operation});
  assert.match(p.html(),/Opening your bank connection page/,'actual bank wait reached');
  p.emit({type:'bank-open-result',operation,outcome:'done'});
  p.tick(30000); p.reply({bank:true});
  assert.match(p.html(),/id="finish-ready-title">Done</);
  assert.match(row(p.html(),'bank'),/finish-item complete/);
  assert.doesNotMatch(p.html(),/Opening your bank connection page/);
});

test('ten-minute deadline changes only pending rows to calm fallback and stops polling', () => {
  const p=livePage(); p.reply({passkey:true});
  for(let i=1;i<20;i++){p.tick(30000);p.reply();}
  assert.equal(p.polls().length,20,'all bounded polling decisions reached');
  assert.match(row(p.html(),'files'),/Still checking/);
  p.tick(30000);
  for(const key of ['files','watch','bank']) assert.match(row(p.html(),key),/Not confirmed yet\. Review with Get help/);
  assert.match(row(p.html(),'passkey'),/finish-item complete/);
  p.emit({type:'finish-live-focus',operation}); p.tick(30000);
  assert.equal(p.polls().length,20,'deadline also bounds focus checks');
});

test('unavailable network stays Still checking, rejects stale results and exposes no code', () => {
  const p=livePage(); p.reply();
  p.tick(30000); assert.equal(p.polls().length,2);
  p.reply({bank:true}, {request:'f'.repeat(32)});
  assert.match(row(p.html(),'bank'),/finish-item pending/,'stale reply decision reached');
  p.reply();
  for(const key of ['passkey','files','watch','bank']) {
    assert.match(row(p.html(),key),/Still checking/);
    assert.doesNotMatch(row(p.html(),key),/not confirmed by Setup|error|unavailable|[A-Z_]{4,}/);
  }
});

test('live-status runner binds the saved Brain and returns only independently observed booleans', async () => {
  const {readFinishStatus}=await import('../source/setup-exe/bank-key-runner.mjs');
  const fs=require('node:fs'), directory=fs.mkdtempSync(path.join(process.env.HOME,'finish-live-'));
  const manifest=path.join(directory,'manifest.json'), calls=[];
  fs.writeFileSync(manifest,JSON.stringify({brain:{domain:'brain.example.invalid'},corpora:{local_folder:{enabled:true},google_drive:{enabled:true}}}));
  const product={resolveAdminKey(){calls.push('key');return 'synthetic-key';},
    buildConfiguredDailyPlan:async()=>({enabled:true,ready:true,sources:[
      {key:'local_folder',enabled:true,class:'machine-pull',owner:'daily-task',status:'ready'}]})};
  const schedule={installed:true,enabled:true,verified:true,definition_matches_plan:true,plan_matches_registered_definition:true,
    registered_node_usable:true,registered_runner_usable:true,last_result:'complete'};
  const options={scheduler:{statusDailyRefreshSchedule(){calls.push('watch');return schedule;}}, request:async(url,init)=>{
    calls.push(new URL(url).pathname); assert.equal(init.headers['X-Admin-Key'],'synthetic-key');
    assert.equal(init.redirect,'error'); assert.equal(init.method,'GET');
    const body=url.endsWith('/devices')?{devices:[{credential_id:'synthetic-device'}]}:
      url.endsWith('/documents')?{rows:[{source_type:'drive',has_documents:true}]}:
      {connections:[{status:'connected'}]};
    return {ok:true,json:async()=>body};
  }};
  try {
    assert.equal(typeof readFinishStatus,'function');
    assert.deepEqual(await readFinishStatus(product,manifest,'brain.example.invalid',options),{passkey:true,files:true,watch:true,bank:true,dailyCompleted:true});
    assert.deepEqual(calls.sort(),['/api/admin/auth/devices','/api/admin/brain/documents','/api/bank-feed/status','key','watch'].sort());
    calls.length=0;
    assert.deepEqual(await readFinishStatus(product,manifest,'other.example.invalid',options),{passkey:null,files:null,watch:null,bank:null,dailyCompleted:null});
    assert.deepEqual(calls,[],'host mismatch was checked before credentials or requests');
    for (const result of [undefined,'never','running','partial','failed','unknown']) {
      schedule.last_result=result;
      const status=await readFinishStatus(product,manifest,'brain.example.invalid',options);
      assert.equal(status.watch,true);
      assert.equal(status.dailyCompleted,false);
    }
    schedule.last_result='complete';
    schedule.definition_matches_plan=false;
    assert.equal((await readFinishStatus(product,manifest,'brain.example.invalid',options)).dailyCompleted,false);
    let attempted=0;
    const offline=await readFinishStatus(product,manifest,'brain.example.invalid',{...options,scheduler:{statusDailyRefreshSchedule(){throw Error();}},
      request:async()=>{attempted++;throw Error('SYNTHETIC_NETWORK_CODE');}});
    assert.equal(attempted,3,'all independent network decisions reached');
    assert.deepEqual(offline,{passkey:null,files:null,watch:null,bank:null,dailyCompleted:null});
    assert.doesNotMatch(JSON.stringify(offline),/SYNTHETIC_NETWORK_CODE|synthetic-key/);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('a lost host reply is retried at 30s and an older reply cannot earn a tick', () => {
  const p=livePage(), old=p.polls()[0];
  p.tick(29999); assert.equal(p.polls().length,1);
  p.tick(1); assert.equal(p.polls().length,2,'bounded host retry reached');
  p.reply({bank:true},old);
  assert.match(row(p.html(),'bank'),/finish-item pending/);
  p.reply({bank:true}); assert.match(row(p.html(),'bank'),/finish-item complete/);
});

test('folder watch requires the actual matching daily task and a scheduled ready folder', async () => {
  const {readFinishWatch}=await import('../source/setup-exe/bank-key-runner.mjs');
  let plans=0,reads=0;
  const plan={enabled:true,ready:true,sources:[{key:'local_folder',enabled:true,class:'machine-pull',owner:'daily-task',status:'ready'}]};
  const schedule={installed:true,enabled:true,verified:true,definition_matches_plan:true,plan_matches_registered_definition:true,
    registered_node_usable:true,registered_runner_usable:true};
  const product={async buildConfiguredDailyPlan(){plans++;return plan;}};
  const options={scheduler:{statusDailyRefreshSchedule(actual){reads++;assert.equal(actual,plan);return schedule;}}};
  assert.equal(await readFinishWatch(product,'synthetic-manifest',{},options),true);
  for(const field of Object.keys(schedule)) {
    schedule[field]=false;
    assert.equal(await readFinishWatch(product,'synthetic-manifest',{},options),false,field);
    schedule[field]=true;
  }
  plan.sources[0].class='held';
  assert.equal(await readFinishWatch(product,'synthetic-manifest',{},options),false);
  assert.equal(plans,9);assert.equal(reads,9,'real plan and native-read decisions reached for every negative');
});

test('the actual runner entry point supports Finish reads with closed stdin and sanitized stdout', () => {
  const fs=require('node:fs'), {spawnSync}=require('node:child_process');
  const directory=fs.mkdtempSync(path.join(process.env.HOME,'finish-entry-'));
  try {
    fs.mkdirSync(path.join(directory,'operations'));
    fs.writeFileSync(path.join(directory,'manifest.json'),JSON.stringify({brain:{domain:'brain.example.invalid'},corpora:{local_folder:{enabled:true}}}));
    fs.writeFileSync(path.join(directory,'brain.mjs'),`
      export const resolveAdminKey=()=> 'synthetic-private-key';
      export const buildConfiguredDailyPlan=async()=>({enabled:true,ready:true,sources:[{key:'local_folder',enabled:true,class:'machine-pull',owner:'daily-task',status:'ready'}]});
      globalThis.fetch=async url=>({ok:true,json:async()=>url.endsWith('/devices')?{devices:[{credential_id:'synthetic-device'}]}:url.endsWith('/documents')?{rows:[{source_type:'documents',has_documents:true}]}:{connections:[{status:'connected'}]}});
      console.log('SYNTHETIC_PRIVATE_NOISE');
    `);
    fs.writeFileSync(path.join(directory,'operations/daily-refresh-scheduler.mjs'),`export const statusDailyRefreshSchedule=()=>({installed:true,enabled:true,verified:true,definition_matches_plan:true,plan_matches_registered_definition:true,registered_node_usable:true,registered_runner_usable:true});`);
    const child=spawnSync(process.execPath,[path.join(root,'source/setup-exe/bank-key-runner.mjs'),path.join(directory,'brain.mjs'),
      path.join(directory,'manifest.json'),'brain.example.invalid','--finish-status'],{
        input:'',encoding:'utf8',timeout:5000,env:{HOME:directory,USERPROFILE:directory,BRAIN_NO_WRANGLER_LOGIN:'1'}});
    assert.ifError(child.error);assert.equal(child.status,0);
    assert.deepEqual(JSON.parse(child.stdout),{passkey:true,files:true,watch:true,bank:true,dailyCompleted:false},'real --finish-status branch reached');
    assert.equal(child.stderr,'');assert.doesNotMatch(child.stdout,/SYNTHETIC_PRIVATE_NOISE|synthetic-private-key|synthetic-device/);
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('registered guest keys, unrelated documents and saved bank keys cannot tick owner rows', async () => {
  const {readFinishStatus}=await import('../source/setup-exe/bank-key-runner.mjs');
  const fs=require('node:fs'),directory=fs.mkdtempSync(path.join(process.env.HOME,'finish-unproven-'));
  const manifest=path.join(directory,'manifest.json');let attempts=0;
  fs.writeFileSync(manifest,JSON.stringify({brain:{domain:'brain.example.invalid'},corpora:{local_folder:{enabled:true}}}));
  try {
    const result=await readFinishStatus({resolveAdminKey:()=> 'synthetic-key',buildConfiguredDailyPlan:async()=>({enabled:false})},manifest,'brain.example.invalid',{
      scheduler:{statusDailyRefreshSchedule:()=>({installed:false})},request:async url=>{
        attempts++;
        return {ok:true,json:async()=>url.endsWith('/devices')?{devices:[{credential_id:'guest-key',grant_id:'synthetic-grant'}]}:
          url.endsWith('/documents')?{rows:[{source_type:'install-smoke',has_documents:true},{source_type:'documents',has_documents:false}]}:
          {setup_available:true,connections:[{status:'reauth_required'}]}};
      }});
    assert.equal(attempts,3,'all three real reader decisions reached');
    assert.deepEqual(result,{passkey:false,files:false,watch:false,bank:false,dailyCompleted:false});
  } finally {fs.rmSync(directory,{recursive:true,force:true});}
});

test('native focus and read requests use the bound Finish operation and bounded protected runner', () => {
  const fs=require('node:fs');
  const native=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');
  const focus=native.slice(native.indexOf('Activated += delegate'),native.indexOf('Deactivate += delegate'));
  assert.match(focus,/Send\(new \{type="finish-live-focus",operation=finishOperation\}\)/);
  assert.match(native,/case "finish-live-check":[\s\S]*?await CheckFinishStatus\(\(string\)message\["operation"\],\(string\)message\["request"\]\)/);
  const method=native.slice(native.indexOf('private async Task CheckFinishStatus('),native.indexOf('private void OpenFinishedBank('));
  assert.match(method,/CanUseFinishedAddress\(operation\)/);
  assert.match(method,/operation == finishOperation && address == finishAddress/);
  const runner=fs.readFileSync(path.join(root,'source/setup-exe/SetupBankKeys.cs'),'utf8');
  const read=runner.slice(runner.indexOf('internal static Dictionary<string,object> ReadFinishStatus'),runner.indexOf('internal sealed class Receipt'));
  assert.match(read,/--finish-status/);assert.match(read,/TimeSpan.FromSeconds\(20\)/);
  assert.match(read,/EnvironmentVariables.Clear\(\)/);assert.match(read,/text.Length \+ count > 512/);
  assert.doesNotMatch(read,/Console\.|Log\(|File.Write|\.StandardInput.Write/);
});

test('Finish checks desktop independently of Claude sign-in and switches back on host recheck',()=>{
  const p=page(), content=()=>p.get('screen').innerHTML;
  const local={type:'claude-desktop',run,installed:false};
  p.receive(local);
  assert.match(content(),/data-action="finish-open-download"[^>]*>Download Claude for desktop/);
  assert.doesNotMatch(content(),/Use Claude Code for desktop/);
  assert.equal(p.sent.length,2);
  p.click('finish-open-download');
  p.click('finish-open-download');
  assert.equal(p.sent.length,3);
  assert.deepEqual(p.sent[2],{type:'finish-open-download',operation,request:'01'.repeat(16)});
  p.receive({...p.sent[2],type:'desktop-download-result',outcome:'done'});
  p.receive({...local,run:'9'.repeat(32),installed:true});
  p.receive({...local,installed:'yes'});
  assert.match(content(),/Download Claude for desktop/);
  p.receive({...local,installed:true});
  assert.match(content(),/data-action="finish-start"[^>]*>Use Claude Code for desktop/);
  p.click('finish-open-download');
  p.click('finish-start');
  assert.match(content(),/id="finish-use-title"/);
  assert.equal(p.sent.length,4);
  assert.deepEqual(p.sent[3],{type:'finish-open-local-claude',operation});
});

test('Done uses the current bank, answer, source and schedule evidence', () => {
  const daily = {state:'on',nextRun:'2030-02-01T07:00:00.000Z'};
  const state = ready({daily});
  const live = forms.reduce(state, {type:'finish-live-status',operation,request:run,
    passkey:null,files:null,watch:null,bank:true});
  assert.equal(live.finishLive.bank, true);
  const sourceStates = ['gmail','drive','calendar','folder'].map(sourceId => ({
    sourceId,selected:true,phase:sourceId === 'calendar' ? 'checked' : 'loading',
    accepted:99,stored:99,queryVisible:99,remaining:sourceId === 'calendar' ? 0 : 12
  }));
  const done = value => {
    const card = html(value).match(/<section class="finish-panel" aria-labelledby="finish-ready-title">[\s\S]*?<\/section>/);
    assert.ok(card);
    return card[0];
  };
  const complete = done({...live,sourceStates});
  assert.equal((complete.match(/<li /g)||[]).length,5);
  assert.match(complete,/Your test answer included sources/);
  assert.match(complete,/read-only access/);
  assert.match(complete,/99 events ready to search/);
  assert.equal(complete.split('Calendar').length-1,1);
  assert.doesNotMatch(complete,/Gmail|Drive|folder|First files/);
  assert.doesNotMatch(done({...live,verifiedAnswer:null}),/test answer/);
  assert.doesNotMatch(done({...live,finishLive:{...live.finishLive,operation:run}}),/bank/i);
  assert.doesNotMatch(done(state),/bank/i);
  assert.doesNotMatch(done({...live,sourceStates:sourceStates.map(s=>({...s,stored:98}))}),/99 events/);
  assert.doesNotMatch(done({...live,proof:{...live.proof,daily:{state:'paused',nextRun:null}}}),/Daily updates/);
});
