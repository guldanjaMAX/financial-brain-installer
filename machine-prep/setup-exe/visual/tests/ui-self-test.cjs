'use strict';
// Own offline harness. No browser, credentials, subprocesses or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.INSTALLER_REVIEW_ROOT || path.resolve(__dirname, '..');
const ui = require(path.join(root,'ui/app.js'));
const flow = JSON.parse(fs.readFileSync(path.join(root, 'ui/flow.json'), 'utf8'));
let count = 0;
function test(label, fn) { fn(); count++; process.stdout.write(`PASS ${label}\n`); }
const event = (screen, seq = 1) => ({protocol:1, seq, id:'fixture-event', phase:flow.screens[screen].phase,
 step:screen, minutes:flow.screens[screen].minutes, state:flow.screens[screen].state,
 message:flow.screens[screen].message, completed:flow.screens[screen].previewCompleted, actions:flow.screens[screen].actions});
for (const screen of Object.keys(flow.screens)) test(`renders ${screen}`, () => {
 const e = event(screen); assert.equal(ui.validate(flow,e),true);
 const html = ui.render(flow,e); assert.ok(html.includes(ui.escape(flow.screens[screen].title)));
 assert.ok(html.includes('screen-title')); assert.ok(!html.includes('undefined'));
});
test('no invented progress, timer or measured duration', () => {
 const html = ui.render(flow,event('welcome'));
 assert.ok(html.includes('About 40 minutes total')); assert.doesNotMatch(html,/first 8 minutes/); assert.ok(html.includes(flow.screens.welcome.time));
 assert.equal(ui.validate(flow,event('welcome')),true);
 assert.equal(ui.validate(flow,{...event('welcome'),minutes:0}),false);
});
test('reject malformed protocol after green decision', () => {
 assert.equal(ui.validate(flow,event('welcome')),true);
 for (const bad of [{protocol:2},{step:'unknown'},{state:'done'},{phase:99},{message:'private text'},{actions:['shell']},{completed:['unknown']},{seq:0},{minutes:-1}]) {
  assert.equal(ui.validate(flow,{...event('welcome'),...bad}),false);
 }
});
test('text escaping green and adversarial control', () => {
 assert.equal(ui.escape('safe'), 'safe'); assert.equal(ui.escape('<img onerror="x">'), '&lt;img onerror=&quot;x&quot;&gt;');
});
test('all storyboard screens explicitly mapped to boundaries or missing hooks', () => {
 assert.equal(flow.storyboard.length,20);
 for (const id of flow.storyboard) { assert.ok(flow.screens[id]); assert.ok(flow.screens[id].boundary); }
 assert.ok(flow.storyboard.some(id=>flow.screens[id].support==='engine'));
 assert.ok(flow.storyboard.some(id=>flow.screens[id].support==='pending-product-hook'));
});
test('partial setup never asserts source loading is complete', () => {
 const html=ui.render(flow,event('launcher-done')); assert.ok(html.includes(ui.escape(flow.screens['launcher-done'].title)));
 assert.equal(flow.screens.done.support,'pending-product-hook');
 assert.ok(!flow.engineEmits.includes('done')); assert.ok(!flow.engineEmits.includes('walk-away'));
});
test('actions bind to a pending event and cannot execute commands', () => {
 const a=ui.action(event('welcome'),'continue'); assert.deepEqual(a,{type:'action',id:'fixture-event',seq:1,action:'continue'});
 assert.equal(ui.action(event('node'),'continue'),null); assert.equal(ui.action(event('welcome'),'shell'),null);
});
test('old, skipped and duplicate progress rejected by reducer', () => {
 let s=ui.reduce(flow,null,event('welcome',1)); assert.equal(s.step,'welcome');
 assert.equal(ui.reduce(flow,s,event('node',1)),s);
 assert.equal(ui.reduce(flow,s,event('node',3)),s);
 assert.equal(ui.reduce(flow,s,event('node',2)).step,'node');
});
test('unmeasured estimate and founder-approved trust wording', () => {
 assert.equal(flow.timing.totalMinutes,null); assert.equal(flow.timing.measured,false);
 assert.equal(flow.copy.unmeasured,'About 40 minutes total');
 assert.ok(!ui.render(flow,event('welcome')).includes('proof pending'));
});

test('unknown envelope fields cannot carry private text', () => {
 assert.equal(ui.validate(flow,event('welcome')),true);
 assert.equal(ui.validate(flow,{...event('welcome'),terminalOutput:'fixture-private-text'}),false);
});
test('visual consent binds preparation scope and separates proof-dependent trust', () => {
 const source=fs.readFileSync(path.join(root,'source/setup-exe/SetupOnboarding.cs'),'utf8');
 for(const word of ['Node','Claude Code','local skill','startup settings','PATH']) assert.ok(source.includes(word),word);
 assert.doesNotMatch(source,/Install Node, Git/);
 assert.match(source,/publisherVerified = false, insuranceVerified = false/);
 assert.equal(flow.solo['setup.welcome'].actions.approve,'Set up my Brain');
});
test('asset pins cover the exact helper page without changing the trusted origin or CSP', () => {
 const pins=JSON.parse(fs.readFileSync(path.join(root,'ui-manifest.json'),'utf8'));
 const crypto=require('node:crypto');
 for(const [name,sha] of Object.entries(pins.files)) assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(root,'ui',name))).digest('hex'),sha,name);
 const page=fs.readFileSync(path.join(root,'ui/index.html'),'utf8');
 assert.match(page,/<html[^>]+data-fb-platform="windows"/);
 assert.match(page,/connect-src 'none'/);assert.match(page,/form-action 'none'/);
 assert.match(fs.readFileSync(path.join(root,'ui/setup-forms.js'),'utf8'),/Opening the page did not complete this step/);
});
process.stdout.write(`SUMMARY ${count}/${count} passed\n`);
