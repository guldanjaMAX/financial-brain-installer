import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {cmdLocalTools} from '../brain.mjs';

test('Windows Setup verification uses its exact Claude executable with injected host probes',async t=>{
 const home=mkdtempSync(join(tmpdir(),'c4-claude-'));t.after(()=>rmSync(home,{recursive:true,force:true}));const calls=[];
 const executable='C:\\Users\\fixture\\.local\\bin\\claude.exe';let doctor=0;
 const result=await cmdLocalTools({platformName:'win32',setupIntent:'first_brain',setupClaude:'verify',setupClaudeExecutable:executable,requireDoctor:true,isTTY:true,
  environment:{USERPROFILE:'C:\\Users\\fixture',LOCALAPPDATA:home,APPDATA:home,SystemRoot:'C:\\Windows',PATH:'C:\\Users\\fixture\\.local\\bin'},claudeSkillOptions:{home},
  persistClaudePath:()=>({status:'verified'}),existsImpl:p=>p===executable,statfsImpl:()=>({bavail:3n*1024n*1024n,bsize:1024n}),getEffectiveUserId:()=>501,
  dpapiProbe:()=>({checked:true,passed:true,rounds:1,cleanup_status:'clean'}),
  runCommand:(command,args)=>{calls.push({command,args});return {ok:true,out:command==='npx'?'wrangler 4.131.1':args.includes('--version')?'2.1.63 (Claude Code)':args.includes('auth')?'signed in':'BRAIN_STANDARD_USER'};},
  runClaudeDoctor:async()=>{doctor++;return {status:0};}});
 assert.ok(calls.length>0);assert.ok(calls.some(c=>c.command===executable&&c.args.join(' ')==='auth status'));assert.equal(doctor,1);assert.equal(result.claude,'ready');
});
test('real tools CLI forwards Setup options to combination validation on every platform',()=>{
 const result=spawnSync(process.execPath,['brain.mjs','tools','--setup-claude','verify','--intent','first_brain','--require-doctor','--json'],{encoding:'utf8',env:process.env});
 assert.equal(result.status,1);assert.match(result.stdout+result.stderr,/Invalid Claude option for Windows first-time Setup/);
});
