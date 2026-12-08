import assert from 'node:assert/strict';
import test from 'node:test';
import {technicianChildEnvironment,runTechnicianStep} from '../operations/technician-setup.mjs';
const session=()=>({BRAIN_SETUP_CONTROL_PIPE:'fixture-control',BRAIN_SETUP_PROVIDER_PIPE:'fixture-provider',BRAIN_SETUP_CONTROL_RUN:'a'.repeat(32),BRAIN_SETUP_CONTROL_BUILD:'synthetic',BRAIN_SETUP_CONTROL_CATALOG:'b'.repeat(64)});
test('technician child receives the validated Setup control environment',async()=>{
 const control=session();const calls=[];
 await runTechnicianStep({step:'tools',manifestPath:'/fixture/brain.manifest.json',scriptPath:'/fixture/brain.mjs',flags:{intent:'first_brain'},platformName:'darwin',
  baseEnv:{PATH:'/usr/bin',...control,ANTHROPIC_API_KEY:'synthetic-ambient',UNRELATED:'discard'},
  manifestDeps:{existsSync:()=>false},spawn:(command,args,options)=>{calls.push({command,args,env:options.env});return {status:0};}});
 assert.equal(calls.length,1);for(const [key,value] of Object.entries(control))assert.equal(calls[0].env[key],value);
 assert.equal(calls[0].env.ANTHROPIC_API_KEY,undefined);assert.equal(calls[0].env.UNRELATED,undefined);
});
test('partial or malformed Setup sessions stop at child environment validation',()=>{
 for(const control of [{BRAIN_SETUP_CONTROL_RUN:'a'.repeat(32)},{...session(),BRAIN_SETUP_CONTROL_CATALOG:'invalid'}]){
  let reached=0;assert.throws(()=>{reached++;technicianChildEnvironment(control);},e=>e.code==='INSTALLER_CHILD_ENV_INVALID');assert.equal(reached,1);
 }
 assert.deepEqual(technicianChildEnvironment({PATH:'/usr/bin'}),{PATH:'/usr/bin'});
});
