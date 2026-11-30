'use strict';
// Offline renderer/protocol probes. Never starts a browser or engine.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const ui=require(path.join(root,'ui/app.js')),flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'),'utf8'));
const fixtures=()=>JSON.parse(fs.readFileSync(path.join(root,'tests/state-fixtures.json'),'utf8'));
const event=id=>fixtures().find(e=>e.step===id);
let passed=0,failed=0;
function test(name,fn){try{fn();passed++;console.log('PASS '+name);}catch(e){failed++;console.log('FAIL '+name+': '+e.message);}}
test('welcome displays the unmeasured duration and the next decision',()=>{
 const h=ui.render(flow,event('welcome'));
 assert.ok(h.includes('About 30 minutes of your time'));
 assert.ok(h.includes('up to 15 minutes more'));
 assert.ok(h.includes(flow.screens.welcome.next));
 assert.equal(flow.solo['setup.welcome'].actor,'client');
});
test('visual welcome displays a bound preparation disclosure',()=>{
 const pages=fs.readFileSync(path.join(root,'ui/setup-forms.js'),'utf8');
 assert.match(pages,/getDisclosure\(state, context.scopeDigest\)/);
 assert.match(pages,/Have a Windows 11 x64 PC/);
 assert.match(pages,/installation permission/);
});
test('trust copy is gated on verified readiness for the Windows build',()=>{
 const forms=fs.readFileSync(path.join(root,'ui/setup-forms.js'),'utf8');
 assert.match(forms,/ready.publisherVerified && 'Microsoft-verified publisher'/);
 assert.match(forms,/ready.insuranceVerified && '\$1M tech E&O \+ cyber insurance'/);
 assert.doesNotMatch(forms,/Apple-verified developer|SOC 2/);
 assert.deepEqual(flow.badges,[]);
});
test('all visible screen copy is plain and hides confidence',()=>{for(const [id,s] of Object.entries(flow.screens)){assert.doesNotMatch([s.title,s.intro,s.message].join(' '),/Node|Git\b|pinned|ZIP\b|bootstrap|PATH|console|hook|resources|saved-state|accepted .*records|confidence|\d+%/i,id);}});
test('preview progress differs by actual phase and identifies the current work',()=>{
 const a=event('node'),b=event('create'),c=event('google'),d=event('launcher-done');
 assert.deepEqual(a.completed,[]);assert.deepEqual(b.completed,['tools','kit']);assert.deepEqual(c.completed,['tools','kit','create']);
 assert.deepEqual(d.completed,flow.steps.map(s=>s.id));
 for(const e of [a,b,c]) {
  const h=ui.render(flow,e);assert.ok(h.includes(flow.screens[e.step].time));assert.ok(h.includes(ui.escape(flow.screens[e.step].next)));
  assert.ok(!h.includes('min left'));
 }
});
test('ready requires every stage even in fixture mode',()=>{const e=event('done');assert.equal(ui.validate(flow,e),true);assert.ok(ui.render(flow,e).includes(ui.escape(flow.screens.done.title)));for(const step of ui.stepsFor(flow)){const bad={...e,completed:e.completed.filter(x=>x!==step.id)};assert.equal(ui.validate(flow,bad),false);assert.throws(()=>ui.render(flow,bad),/EVENT_INVALID/);}});
test('sequence cannot erase completed stages or add unexplained completions',()=>{const e={...event('create'),seq:1};assert.equal(ui.reduce(flow,null,e),e);const good={...event('google'),seq:2};assert.equal(ui.reduce(flow,e,good),good);for(const bad of [{...good,completed:[]},{...good,completed:[...good.completed,'claude']}])assert.equal(ui.reduce(flow,e,bad),e);});
test('minutes stay bounded but unmeasured events show the reviewed time line',()=>{
 const e=event('create'), update={...e,minutes:17};
 assert.equal(ui.validate(flow,update),true);
 assert.ok(ui.render(flow,update).includes(flow.screens.create.time));
 assert.equal(ui.render(flow,update),ui.render(flow,e));
 for(const minutes of [-1,0,1.5,'17',10000]) assert.equal(ui.validate(flow,{...e,minutes}),false);
});
test('product questions stay in the visual form; browser instructions stay on approved operations',()=>{
 const forms=fs.readFileSync(path.join(root,'ui/setup-forms.js'),'utf8');
 assert.match(forms,/Finish in your browser, then return to Financial Brain Setup/);
 for(const key of ['creation.approve','cloudflare.paid','connection.preview']) assert.equal(flow.solo[key].actor,'client');
});
test('questions precede optional progress details',()=>{
 const page=fs.readFileSync(path.join(root,'ui/index.html'),'utf8');
 assert.ok(page.indexOf('id="screen"') < page.indexOf('id="progress-details"'));
 assert.match(page,/<details id="progress-details" hidden>/);
});
test('welcome eligibility and technical continuation have distinct prompts',()=>{
 assert.equal(flow.solo['setup.welcome'].actions.approve,'Set up my Brain');
 assert.equal(flow.solo['retry.proof'].actor,'client');
 assert.doesNotMatch(flow.solo['retry.proof'].now,/just choose yes/i);
});
test('fixture catalogue validates every screen and has diverse progress',()=>{const states=fixtures();assert.equal(states.length,Object.keys(flow.screens).length);assert.ok(states.every(e=>ui.validate(flow,e)));assert.ok(new Set(states.map(e=>e.completed.length)).size>=4);});
console.log(`SUMMARY ${passed}/${passed+failed} passed`);process.exitCode=failed?1:0;
