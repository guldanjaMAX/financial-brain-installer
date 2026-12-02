'use strict';
// Generate script-free production HTML snapshots. This command NEVER starts a browser.
const fs=require('node:fs'),path=require('node:path');
const forms=require('../ui/setup-forms.js'),app=require('../ui/app.js'),flow=require('../ui/flow.json');
const root=path.resolve(__dirname,'..');
const catalogue={...flow.solo,workScreens:flow.workScreens};
const output=process.argv.includes('--output')?path.resolve(process.argv[process.argv.indexOf('--output')+1]):path.resolve(root,'../../screens');
fs.mkdirSync(output,{recursive:true});
const stylesheet=path.relative(output,path.join(root,'ui/app.css')).split(path.sep).join('/');
const template=fs.readFileSync(path.join(root,'ui/index.html'),'utf8')
 .replace(/\s*<script\b[^>]*><\/script>/g,'').replace('href="app.css"','href="'+app.escape(stylesheet)+'"')
 .replace('id="help-entry" class="secondary" type="button" data-action="help-panel" disabled','id="help-entry" class="secondary" type="button" data-action="help-panel"');
const rows=[];
for(const [step,overdue] of [...flow.workSteps.map(s=>[s,false]),['create',true]]){
 const first=flow.workSteps.indexOf(step)<8;
 const progress={completed:first?[]:['tools','kit']};
 const done=first?[]:['tools','kit','cloudflare',...(['check','first-files','sources','answer'].includes(step)?['create']:[])];
 const screen=flow.workScreens[step],duration=overdue?screen.maxMinutes*60000+1000:step==='create'?1008000:9000;
 const state={...forms.initial(),boot:{},view:'working',lease:'1'.repeat(32),now:1000+duration,stageTick:1000,
  engineWork:{step,startedAt:1000},workDone:done};
 const timing=forms.timing(state,catalogue);
 const markup=app.present(forms.render(state,catalogue),flow.solo.working,'working')
  .replace('aria-live="off" hidden></p>',`aria-live="off">${app.escape(timing.elapsed+' · '+timing.liveness)}</p>`)
;
 const phaseKey=first?'prepare':['sources','answer'].includes(step)?'source.review':'working';
 const journey=app.journey(flow,progress,phaseKey,state);
 const page=template.replace(/<main id="screen"[\s\S]*?<\/main>/,`<main id="screen" aria-labelledby="screen-title">${markup}</main>`)
  .replace('<ol class="phases" id="phases" aria-label="Setup stages"></ol>',`<ol class="phases" id="phases" aria-label="Setup stages">${app.phaseMarkup(flow,progress,phaseKey,'joined',state)}</ol>`)
  .replace('Step 1 of 3',journey.label).replace('0 of 3 steps done',`${journey.done} of 3 steps done`).replace('max="3" value="0"',`max="3" value="${journey.done}"`);
 const file=step+(overdue?'-overdue':'')+'-800x552.html';fs.writeFileSync(path.join(output,file),page);
 rows.push({file,step,title:screen.title,time:screen.time,overdue,viewport:{width:800,height:552}});
}
fs.writeFileSync(path.join(output,'screens.json'),JSON.stringify({status:'html-only-awaiting-main-render',screens:rows},null,2)+'\n');
fs.writeFileSync(path.join(output,'index.html'),'<!doctype html><meta charset="utf-8"><title>Offline engine progress screens</title><h1>Engine progress screens · 800×552 target</h1><p>Script-free production HTML. Browser layout and PNG capture are pending MAIN.</p><ul>'+rows.map(r=>`<li><a href="${r.file}">${app.escape(r.title)}${r.overdue?' (overdue)':''}</a></li>`).join('')+'</ul>');
console.log(`SUMMARY ${rows.length}/${rows.length} production HTML snapshots written; no browser launched`);
