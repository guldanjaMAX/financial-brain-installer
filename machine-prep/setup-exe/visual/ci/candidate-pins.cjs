'use strict';
// Shared by the Windows build and the offline plan. No downloads or build actions.
const fs=require('node:fs'),path=require('node:path');
const visual=path.resolve(__dirname,'..');
const reviewed=Object.freeze(JSON.parse(fs.readFileSync(path.join(visual,'candidate-pins.json'),'utf8')));
function fail(code){throw Object.assign(new Error(code),{code});}
function validateCandidate(flow,pins=reviewed){
 if(!flow||flow.version!==reviewed.setup_version||flow.packageVersion!==reviewed.package_version)fail('SIGN_VERSION_INVALID');
 if(!pins||Object.keys(pins).sort().join(',')!==Object.keys(reviewed).sort().join(','))fail('CANDIDATE_PIN_FIELDS');
 for(const [key,value] of Object.entries(reviewed))if(pins[key]!==value)fail('CANDIDATE_PIN_'+key.toUpperCase());
 return {...reviewed};
}
function engineRuntimeMatches(source,pins){
 const lines=["$script:RuntimePackageFilename = '"+pins.package_filename+"'",
  "$script:RuntimePackageSha256 = '"+pins.package_sha256+"'",'$script:RuntimePackageBytes = '+pins.package_bytes];
 // Read exact assignments, never a comment/substring or a last-write-wins override.
 const actual=source.replace(/\r\n/g,'\n').split('\n');
 return lines.every(line=>actual.filter(item=>item===line).length===1)&&
  ['RuntimePackageFilename','RuntimePackageSha256','RuntimePackageBytes'].every(name=>
   actual.filter(line=>new RegExp('^\\s*\\$script:'+name+'\\s*=').test(line)).length===1);
}
function planCandidate(flow,pins,engine){
 const accepted=validateCandidate(flow,pins),runtimeMatches=engineRuntimeMatches(engine,accepted);
 return {mode:'read_only_plan',pinsAccepted:true,pins:accepted,artifactBytesVerified:false,
  engineRuntimeMatches:runtimeMatches,buildReady:false,
  blockers:[...(runtimeMatches?[]:['CANDIDATE_ENGINE_RUNTIME_MISMATCH']),'CANDIDATE_BUNDLE_AND_IDENTITY_READBACK_REQUIRED']};
}
function main(args){
 const options={};
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(arg==='--plan'||arg==='--check-engine'){if(options.mode)fail('CANDIDATE_ARGUMENTS');options.mode=arg;}
  else if(['--flow','--pins','--engine'].includes(arg)&&args[i+1]&&!args[i+1].startsWith('--')){
   if(options[arg])fail('CANDIDATE_ARGUMENTS');options[arg]=args[++i];
  }else fail('CANDIDATE_ARGUMENTS');
 }
 if(!options.mode)fail('CANDIDATE_ARGUMENTS');
 const flow=JSON.parse(fs.readFileSync(options['--flow']||path.join(visual,'ui/flow.json'),'utf8'));
 const pins=options['--pins']?JSON.parse(fs.readFileSync(options['--pins'],'utf8')):reviewed;
 const engine=fs.readFileSync(options['--engine']||path.join(visual,'source/setup-exe/engine/setup.ps1'),'utf8');
 const plan=planCandidate(flow,pins,engine);
 if(options.mode==='--check-engine'&&!plan.buildReady)fail(plan.blockers[0]);
 process.stdout.write(JSON.stringify(plan,null,2)+'\n');
}
module.exports={reviewed,validateCandidate,engineRuntimeMatches,planCandidate};
if(require.main===module){try{main(process.argv.slice(2));}catch(error){
 // Paths and input contents never enter the public receipt.
 process.stderr.write(JSON.stringify({pinsAccepted:false,code:error.code?.startsWith('CANDIDATE_')||error.code==='SIGN_VERSION_INVALID'?error.code:'CANDIDATE_INPUT_INVALID'})+'\n');process.exitCode=1;
}}
