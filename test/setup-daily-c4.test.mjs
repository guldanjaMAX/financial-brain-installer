import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {activateSetupGoogleSources} from '../operations/installer-google-sources.mjs';
import {runProductionInstallerJourney,checkProductionInstallerFinish} from '../operations/installer-production-journey.mjs';

for(const paused of [false,true])test('Google awaits the manifest transaction and preserves pause='+paused,async t=>{
 const dir=mkdtempSync(join(tmpdir(),'c4-google-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const manifest=join(dir,'brain.manifest.json');
 writeFileSync(manifest,JSON.stringify({corpora:{gmail:{enabled:false}},operations:{daily_refresh:{enabled:!paused}}}));
 const calls=[],writes=[];
 const options={assertSameBrain(){},withLock:async run=>run(),writeManifest:(path,m,scope)=>{
  calls.push('write-start');assert.deepEqual(scope.setupGoogleScopes,['gmail']);
  const work=new Promise(resolve=>setImmediate(resolve)).then(()=>{writeFileSync(path,JSON.stringify(m));calls.push('write-verified');return {daily:{enabled:!paused}};});writes.push(work);return work;
 },installDaily:async()=>{calls.push('install');assert.equal(JSON.parse(readFileSync(manifest)).corpora.gmail.enabled,true);return {schedule:{installed:true,enabled:true,verified:true}};},
 startLoad:async()=>{calls.push('load');return {started:true};}};
 try{
  await activateSetupGoogleSources(manifest,['gmail'],'a'.repeat(64),options);
  assert.deepEqual(calls,['write-start','write-verified',...paused?[]:['install'],'load']);
  await activateSetupGoogleSources(manifest,['gmail'],'a'.repeat(64),options);
  assert.equal(calls.filter(c=>c==='load').length,1,'unchanged retry remains read-only');
 }finally{await Promise.allSettled(writes);}
});
test('journey and Finish publish verified daily state through their actual daily callback',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'c4-daily-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));const manifest=join(dir,'brain.manifest.json');writeFileSync(manifest,'{}');
 const identity={manifestIdentity:'a'.repeat(64),brainIdentity:'b'.repeat(64)},calls=[],presentations=[];
 const daily={state:'paused',nextRun:null},session={run:'c'.repeat(32),sendPresentation:p=>presentations.push(p)};
 const shared={manifest,identity,hostname:'fixture.invalid',session,health:async()=>({reachable:true}),assertSameBrain(){},daily:async(...args)=>{calls.push(args);return daily;}};
 const result=await runProductionInstallerJourney({...shared,input:{revision:1,repairDaily:true},connection:async()=>({configured:true,ready:true}),google:async()=>({status:'verified'})});
 assert.deepEqual(calls,[[manifest,null,true]]);assert.deepEqual(result.daily,daily);assert.deepEqual(presentations.at(-1).daily,daily);
 let time=0;await checkProductionInstallerFinish({...shared,input:{revision:1,finishCheck:result.finishCheck},clock:()=>time,sleep:async ms=>{time+=ms;},cancelled:()=>time>=11000});
 assert.deepEqual(calls.at(-1),[manifest,null,false]);assert.deepEqual(presentations.at(-1).daily,daily);
});
