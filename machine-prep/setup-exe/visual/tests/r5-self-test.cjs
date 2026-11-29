'use strict';
// Offline production renderer and native measurement probes. No browser or subprocess.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const flow=JSON.parse(fs.readFileSync(path.join(root,'ui/flow.json'))),states=JSON.parse(fs.readFileSync(path.join(root,'tests/state-fixtures.json'))),ui=require(path.join(root,'ui/app.js'));
let passed=0,failed=0;
function test(name,fn){try{fn();passed++;console.log('PASS '+name);}catch(e){failed++;console.log('FAIL '+name+': '+e.message);}}
const event=id=>states.find(e=>e.step===id);
const current=e=>ui.render(flow,e).match(/<li class="task current"[^>]*>[\s\S]*?<span class="task-text">([^<]+)/)?.[1];
test('bank and records use honest current stages',()=>{
 assert.equal(current(event('connect-claude')),'Connect Claude');
 for(const id of ['bank','bank-wait','history'])assert.equal(current(event(id)),'Connect your bank and add its history',id);
 assert.equal(current(event('documents')),'Add your documents');assert.equal(current(event('email')),'Add your email');
});
test('records sequence never loses ticks and ready requires every record stage',()=>{
 let previous=[],fraction=0;
 for(const id of ['connect-claude','launcher-done','bank','bank-wait','walk-away','history','network','resumed','documents','email','done']){
  const e=event(id);assert.equal(ui.validate(flow,e),true,id);assert.ok(previous.every(x=>e.completed.includes(x)),id);previous=e.completed;
  const next=e.completed.length/ui.stepsFor(flow,flow.screens[id]).length;assert.ok(next>=fraction,id+' progress fraction');fraction=next;
 }
 const ready=event('done');assert.equal(ui.validate(flow,ready),true);
 assert.ok(ready.completed.includes('bank'));
 for(const id of ready.completed)assert.equal(ui.validate(flow,{...ready,completed:ready.completed.filter(x=>x!==id)}),false,id);
});
test('all 36 fixtures match declared completions and their current stage',()=>{
 assert.equal(states.length,36);
 for(const e of states){const s=flow.screens[e.step];assert.deepEqual(e.completed,s.previewCompleted);assert.equal(ui.validate(flow,e),true,e.step);
  if(e.step==='welcome'||e.state==='stop')continue;
  const html=ui.render(flow,e),stage=ui.stepsFor(flow,s).find(t=>t.id===s.progressStage);
  if(stage){assert.ok(!e.completed.includes(stage.id),e.step);assert.equal(current(e),stage.label,e.step);}
  else assert.equal(current(e),undefined,e.step);
 }
});
test('consent comes before welcome reassurance and long stage lists',()=>{
 const h=ui.render(flow,event('welcome'));
 assert.ok(h.indexOf('data-action="continue"')>h.indexOf('welcome-eligibility'));
 for(const text of ['class="hero-split"','class="trust"','class="installer-details"'])assert.ok(h.indexOf('data-action="continue"')<h.indexOf(text),text);
 const ready=ui.render(flow,event('ready'));assert.ok(ready.indexOf('data-action="continue"')<ready.indexOf('class="card"'));
 const bank=ui.render(flow,event('bank'));assert.match(bank,/<details class="stage-details"><summary>Show all stages<\/summary>/);assert.match(bank,/5 \/ 8/);
});
const host=fs.readFileSync(path.join(root,'source/setup-exe/VisualHost.cs'),'utf8');
const script=host.match(/ExecuteScriptAsync\("(JSON.stringify[^\n]+)"\);/)[1];
function measure({bottom=700,top=200,height=768,present=true}={}){
 let actionReads=0,titleReads=0;
 const action={getBoundingClientRect(){actionReads++;return {top:bottom-52,bottom,height:52,width:180};}};
 const title={getBoundingClientRect(){titleReads++;return {top,bottom:top+50,height:50,width:300};}};
 const context={innerWidth:1366,innerHeight:height,document:{documentElement:{scrollWidth:1366},querySelector(q){return q==='#screen-title'?title:present?action:null;},querySelectorAll(q){return q==='[data-action]'&&present?[action]:[];}},getComputedStyle(){return {display:'block',fontSize:'16px'};}};
 const facts=JSON.parse(vm.runInNewContext(script,context));return {facts,actionReads,titleReads};
}
test('native capture measures visible action and headline with red and green controls',()=>{
 const green=measure();assert.equal(green.facts.primaryInViewport,true);assert.equal(green.facts.headlineInViewport,true);assert.ok(green.actionReads>0&&green.titleReads>0);
 for(const bottom of [769,900]){const red=measure({bottom});assert.equal(red.facts.primaryInViewport,false);assert.ok(red.actionReads>0);}
 const title=measure({top:-1});assert.equal(title.facts.headlineInViewport,false);assert.ok(title.titleReads>0);
 const none=measure({present:false});assert.equal(none.facts.primaryBottom,null);assert.equal(none.facts.primaryInViewport,true);assert.ok(none.titleReads>0);
 const phone=measure({bottom:845,height:844});assert.equal(phone.facts.primaryInViewport,false);assert.ok(phone.actionReads>0);
 assert.equal(measure({bottom:900,height:600}).facts.primaryInViewport,true);
 assert.match(host,/!Convert.ToBoolean\(metrics\["primaryInViewport"\]\)/);assert.match(host,/!Convert.ToBoolean\(metrics\["headlineInViewport"\]\)/);
});
test('all four viewport sizes and native receipt policies stay in sync',()=>{
 for(const text of ['new Size(1366,768)','new Size(1280,800)','new Size(1920,1080)','new Size(390,844)'])assert.ok(host.includes(text),text);
 const render=fs.readFileSync(path.join(root,'tests/render-mode-self-test.ps1'),'utf8');assert.match(render,/Count\*4/);assert.match(render,/@\(1280,1366,1920,390\)/);
 assert.match(fs.readFileSync(path.join(root,'tests/fallback-self-test.ps1'),'utf8'),/count -eq \$expected/);
});
console.log(`SUMMARY ${passed}/${passed+failed} passed`);process.exitCode=failed?1:0;
if(process.argv.includes('--write-preview')&&!failed){
 const output=path.resolve(root,'../offline-preview');fs.mkdirSync(output,{recursive:true});
 const template=fs.readFileSync(path.join(root,'ui/index.html'),'utf8').replace('<script src="app.js" defer></script>','').replace('href="app.css"','href="../visual/ui/app.css"');
 const rows=['# Screen audit','', 'All fixtures are independent snapshots, including stop and retry branches. The engine sequence and later record sequence use real completion boundaries; catalogue order is not a run order.','', '| Screen | Headline | Current stage | Completed |','|---|---|---|---|'];
 for(const e of states){
  const s=flow.screens[e.step],steps=ui.stepsFor(flow,s),html=ui.render(flow,e);
  const phases=flow.copy.phases.map((name,i)=>`<li class="phase${i===e.phase?' active':''}"><span class="phase-circle">${i+1}</span>${ui.escape(name)}</li>`).join('');
  const page=template.replace(/<main id="screen"[\s\S]*?<\/main>/,`<main id="screen" class="content" aria-labelledby="screen-title">${html}</main>`).replace('<ol class="phases" id="phases" aria-label="Setup stages"></ol>',`<ol class="phases" id="phases" aria-label="Setup stages">${phases}</ol>`).replace('<div id="preview-banner" class="preview-banner review-only" hidden></div>',`<div id="preview-banner" class="preview-banner review-only">${ui.escape(flow.copy.preview)}</div>`).replace('<span id="version"></span>',`<span id="version">${ui.escape(flow.copy.version.replace('{version}',flow.version))}</span>`).replace('<span id="footer-note"></span>',`<span id="footer-note">${ui.escape(flow.copy.footer)}</span>`);
  fs.writeFileSync(path.join(output,e.step+'.html'),page);
  rows.push(`| ${e.step} | ${s.title} | ${current(e)||'No active stage'} | ${e.completed.length} / ${steps.length} |`);
 }
 fs.writeFileSync(path.resolve(root,'../SCREEN-AUDIT.md'),rows.join('\n')+'\n');
 console.log(`PASS wrote ${states.length} script-free production HTML previews; no browser launched`);
}
