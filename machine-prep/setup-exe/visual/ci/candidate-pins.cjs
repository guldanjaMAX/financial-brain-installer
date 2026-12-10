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
async function verifyKit(file,engine,pins=reviewed,embedded=false){
 const kitRoot=embedded?path.join(visual,'embedded-owner'):visual;
 const kitPins=JSON.parse(fs.readFileSync(path.join(kitRoot,'owner-kit-pins.json'),'utf8'));
 const {sha256,verifyArchiveIdentity}=await import('../../bundle-identity.mjs');
 const {readOwnerZip,verifyChecksums,verifyHooks}=await import('../../make-owner-kit.mjs');
 const bytes=fs.readFileSync(file);
 if(bytes.length!==kitPins.zip_bytes||sha256(bytes)!==kitPins.zip_sha256)fail('CANDIDATE_KIT_PIN');
 const entries=readOwnerZip(bytes),member=name=>entries.find(e=>e.name===name)?.data||fail('CANDIDATE_KIT_MEMBER');
 if(entries.length!==kitPins.zip_file_count)fail('CANDIDATE_KIT_COUNT');
 verifyChecksums(entries);
 const derived=verifyArchiveIdentity(member(pins.package_filename),member(pins.identity_filename));
 if(derived.rows.length!==kitPins.package_file_count)fail('CANDIDATE_KIT_RUNTIME_COUNT');
 if(derived.receipt.package_sha256!==pins.package_sha256||derived.archive.length!==pins.package_bytes||sha256(derived.identityBytes)!==pins.identity_sha256||derived.identityBytes.length!==pins.identity_bytes||derived.receipt.source_sha!==pins.source_sha||derived.receipt.package_version!==pins.package_version)fail('CANDIDATE_KIT_RUNTIME');
 const assignment=(name,value)=>{
  const actual=engine.replace(/\r\n/g,'\n').split('\n').filter(line=>new RegExp('^\\s*\\$script:'+name+'\\s*=').test(line));
  if(actual.length!==1||actual[0]!=="$script:"+name+' = '+value)fail('CANDIDATE_KIT_ENGINE');
 };
 const bundleUrl=embedded?"''":"'https://financialbrain.ai/download/"+kitPins.zip_filename+"'";
 for(const [name,value] of Object.entries({BundleUrl:bundleUrl,BundleSha256:"'"+kitPins.zip_sha256+"'",BundleBytes:kitPins.zip_bytes,RuntimeBuildTag:"'"+pins.source_sha+"'",BundleFiles:'@('+entries.map(e=>"'"+e.name+"'").join(',')+')'}))assignment(name,value);
 if(sha256(Buffer.from(engine))!==kitPins.setup_sha256||sha256(member('start.ps1'))!==kitPins.start_sha256||sha256(member('steps.ps1'))!==kitPins.steps_sha256)fail('CANDIDATE_KIT_SOURCE');
 const hooksBytes=fs.readFileSync(embedded?path.join(kitRoot,'engine-hooks.json'):path.join(visual,'source/setup-exe/engine-hooks.json'));
 if(sha256(hooksBytes)!==kitPins.hooks_sha256)fail('CANDIDATE_KIT_HOOKS');
 const verifiedHooks=verifyHooks({'setup.ps1':Buffer.from(engine),'start.ps1':member('start.ps1'),'steps.ps1':member('steps.ps1')},JSON.parse(hooksBytes));
 return {artifactBytesVerified:true,verifiedHooks,packageFileCount:derived.rows.length,zipSha256:sha256(bytes)};
}
async function main(args){
 const options={};
 for(let i=0;i<args.length;i++){
  const arg=args[i];
  if(arg==='--plan'||arg==='--check-engine'){if(options.mode)fail('CANDIDATE_ARGUMENTS');options.mode=arg;}
  else if(arg==='--embedded-owner'){if(options.embedded)fail('CANDIDATE_ARGUMENTS');options.embedded=true;}
  else if(['--flow','--pins','--engine','--kit-zip'].includes(arg)&&args[i+1]&&!args[i+1].startsWith('--')){
   if(options[arg])fail('CANDIDATE_ARGUMENTS');options[arg]=args[++i];
  }else fail('CANDIDATE_ARGUMENTS');
 }
 if(!options.mode)fail('CANDIDATE_ARGUMENTS');
 const flow=JSON.parse(fs.readFileSync(options['--flow']||path.join(visual,'ui/flow.json'),'utf8'));
 const engine=fs.readFileSync(options['--engine']||path.join(visual,'source/setup-exe/engine/setup.ps1'),'utf8');
 let plan;
 if(options.embedded){
  if(options['--pins']||!options['--engine']||!options['--kit-zip'])fail('CANDIDATE_ARGUMENTS');
  const pins=JSON.parse(fs.readFileSync(path.join(visual,'embedded-owner/candidate-pins.json'),'utf8'));
  if(flow.version!==pins.setup_version||flow.packageVersion!==pins.package_version)fail('SIGN_VERSION_INVALID');
  plan={pins,engineRuntimeMatches:engineRuntimeMatches(engine,pins)};
 }else{
  const pins=options['--pins']?JSON.parse(fs.readFileSync(options['--pins'],'utf8')):reviewed;
  plan=planCandidate(flow,pins,engine);
 }
 if(options['--kit-zip']){
  Object.assign(plan,await verifyKit(options['--kit-zip'],engine,plan.pins,options.embedded));
  plan.blockers=plan.engineRuntimeMatches?[]:['CANDIDATE_ENGINE_RUNTIME_MISMATCH'];
  plan.buildReady=plan.blockers.length===0;
 }
 if(options.mode==='--check-engine'&&!plan.buildReady)fail(plan.blockers[0]);
 process.stdout.write(JSON.stringify(plan,null,2)+'\n');
}
module.exports={reviewed,validateCandidate,engineRuntimeMatches,planCandidate,verifyKit};
if(require.main===module){main(process.argv.slice(2)).catch(error=>{
 // Paths and input contents never enter the public receipt.
 process.stderr.write(JSON.stringify({pinsAccepted:false,code:error.code?.startsWith('CANDIDATE_')||error.code==='SIGN_VERSION_INVALID'?error.code:'CANDIDATE_INPUT_INVALID'})+'\n');process.exitCode=1;
});}
