'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
const engine=fs.readFileSync(path.join(root,'source/setup-exe/engine/setup.ps1'),'utf8');
const kit=fs.readFileSync(path.join(root,'tests/fixtures/engine/start.ps1'),'utf8');
test('real preparation reuses optional Git and reaches Claude/kit without any Git installer',()=>{
 const invoke=engine.slice(engine.indexOf('function Invoke-Setup'),engine.indexOf('function Get-HelpNoteFolders'));
 assert.ok(invoke.includes('Ensure-ClaudeInstalled')&&invoke.includes('Open-NumberOne $kit'), 'production orchestration reached');
 assert.match(invoke,/Use-ExistingGit/);
 assert.doesNotMatch(engine,/function Install-Git|GitUrl|GitSha256|GitVersion =|GIT_NOT_READY|Git-2\./);
 assert.doesNotMatch(invoke,/Write-Step 2 'git'/);
 const reuse=engine.slice(engine.indexOf('function Use-ExistingGit'),engine.indexOf('function Show-YesNo'));
 assert.ok(reuse.includes('Test-Git')&&reuse.includes('catch'), 'missing/unreadable Git is optional at real decision');
 assert.doesNotMatch(reuse,/Install-|Get-VerifiedDownload|throw/);
});
test('kit system facts still checks Windows, Node and storage with no Git stop or probe',()=>{
 const facts=kit.slice(kit.indexOf('function Test-SystemFacts'),kit.indexOf('function Test-ClientFiles'));
 assert.ok(facts.includes("@('node'")&&facts.includes("@('free-space'"), 'real system facts decision reached');
 assert.doesNotMatch(facts,/GitReady|@\('git'/);
 assert.doesNotMatch(kit,/GitReady|gitReady|gitCommand|gitInfo/);
});
test('every active welcome disclosure stops promising a Git install',()=>{
 const onboarding=fs.readFileSync(path.join(root,'source/setup-exe/SetupOnboarding.cs'),'utf8');
 assert.ok(onboarding.includes('"welcome"'), 'real consent disclosure reached');
 for(const source of [engine,kit,onboarding]){
  assert.match(source,/install Node and Claude Code/i);
  assert.doesNotMatch(source,/install Node, Git and Claude Code/i);
 }
});

test('actual optional-Git decision continues for absent, blocked and healthy Git without a download',()=>{
 // Project only the PowerShell syntax of the actual small production decision.
 const start=engine.indexOf('function Use-ExistingGit {');
 assert.ok(start>=0,'real optional Git body reached');
 const body=engine.slice(start+'function Use-ExistingGit {'.length,engine.indexOf('function Show-YesNo',start)).trim().replace(/\}\s*$/,'')
  .replace(/^\s*#.*$/gm,'')
  .replace(/-not \(Test-Git\)/g,'!TestGit()')
  .replace(/Write-Host \('Git found: '\+\$script:GitLocation\+'\.'\)/,"WriteHost('Git found: '+GitLocation+'.')");
 for(const state of ['absent','blocked','healthy']){
  let checks=0;const messages=[];
  new Function('TestGit','WriteHost','GitLocation',body)(()=>{checks++;if(state==='blocked')throw Error('blocked');return state==='healthy';},value=>messages.push(value),'fixture');
  assert.equal(checks,1,'optional check reached '+state);
  assert.equal(messages.length,state==='healthy'?1:0);
 }
});
