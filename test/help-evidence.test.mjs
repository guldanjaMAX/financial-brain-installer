import { CURRENT_VERSION } from './helpers/package-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {Readable,Writable} from 'node:stream';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {buildHelpEvidence,validHelpEvidence,collectLocalHelpEvidence,recordHelpRunEvidence,readHelpRunEvidence,recordDriveHelpDryRun,readDriveHelpDryRun} from '../help-evidence.mjs';
import {recordHelpCheckup,runSupportSend} from '../support-send.mjs';
import {cmdDoctor,cmdSetup,cmdUpdate,askForTesting,openPromptsForTesting,closePromptsForTesting,readOwnerCheckupEvidence} from '../brain.mjs';
import {cases,NOW} from './fixtures/help-complete-cases.mjs';
import {readAnswerSelfcheck} from '../operations/answer-selfcheck.mjs';
import {readImessageCaptureProof,writeImessageCaptureProof} from '../operations/imessage-capture-proof.mjs';
import {SUPPORT_ERROR_CODES} from '../support-journal.mjs';
import {helpInstalledCopies,discoverHelpCopies,readHelpLocalJson} from '../help-evidence.mjs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {SOURCE_RECEIPT_ISSUE_CODES,DRIVE_CHECKPOINT_PENDING} from '../worker/src/lib/source-receipt.js';
import {CUSTOM_API_CONFIG_REASONS} from '../worker/src/lib/custom-api-visibility.js';

function scratch(t){const p=mkdtempSync(join(tmpdir(),'help-evidence-'));t.after(()=>rmSync(p,{recursive:true,force:true}));return p;}
test('real preparation retains every canonical source receipt and custom-source cause without arbitrary codes',async t=>{
 const codes=[...new Set([...SOURCE_RECEIPT_ISSUE_CODES,DRIVE_CHECKPOINT_PENDING,'IMESSAGE_OPEN_CONVERSATIONS','NO_VERIFIED_WORK',...Object.keys(CUSTOM_API_CONFIG_REASONS),
  'DUPLICATE_ROW_KEY','INVALID_RESPONSE','INVALID_ROW_KEY','PERSISTENCE_VERIFY_FAILED','REDIRECT_REFUSED','RESPONSE_TOO_LARGE','RUN_BUSY','SECRET_IN_RESPONSE'])];
 assert.equal(codes.length,48,'the public source-code decision pool is nonempty and complete');
 const temp=scratch(t);const sources=codes.map(reason_code=>({kind:'custom_api',state:'broken',reason_code}));
 sources.push({kind:'custom_api',state:'broken',reason_code:'private source body owner@private.invalid'});
 assert.ok(recordHelpCheckup({productVersion:CURRENT_VERSION,completed:true,sources},{temp,now:()=>NOW}),'receipt decision reached');
 let reads=0;
 const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>{reads++;return '';},fetch:()=>assert.fail('unexpected transport')});
 assert.equal(r.status,'prepared');assert.equal(reads,1,'journal collection reached');
 for(const [i,code]of codes.entries())assert.ok(r.review.includes(`Source ${i+1} custom_api: broken (${code});`),`missing canonical cause ${code}`);
 assert.ok(r.review.includes('Source 49 custom_api: broken (unknown);'));
 assert.doesNotMatch(r.review,/private source body|owner@private\.invalid/);
 assert.equal(validHelpEvidence(r.payload.diagnostics),true);assert.ok(Buffer.byteLength(r.review)<24000);
});
test('all collector failures keep a readable reviewed body and safe exact failure codes',async t=>{
 const temp=scratch(t);let reached=0;
 const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'win32',write:()=>{},readJournal:()=>{reached++;throw Object.assign(new Error('private body'),{code:'EACCES'});},readCheckup:()=>{reached++;throw Object.assign(new Error('private body'),{code:'INVALID_DATA'});}});
 assert.equal(reached,2);assert.equal(r.status,'prepared');assert.match(r.review,/Collection checks: failed \(INVALID_DATA\)/);assert.match(r.review,/Collection journal: failed \(EACCES\)/);assert.doesNotMatch(r.review,/private body/);
});
test('latest forty journal events and thirty log lines retain times and codes without raw text',()=>{
 const c=cases()['case-c'];c.diagnostics.run.lines=Array.from({length:45},(_,i)=>`private line ${i} WINDOWS_REQUIRED`);
 const journal=Array.from({length:60},(_,i)=>JSON.stringify({timestamp:`2026-11-30T17:${String(i).padStart(2,'0')}:00Z`,command:'update',error_code:'UPGRADE_FAILED',body:'private body'})).join('\n');
 const s=buildHelpEvidence(c,NOW,journal);assert.equal(validHelpEvidence(s),true);
 assert.match(s,/Journal events: included: 40; omitted older: 20/);assert.match(s,/Journal 1: 2026-11-30T17:20:00Z; command: update; code: UPGRADE_FAILED/);
 assert.equal(s.split('\n').filter(s=>/^Journal \d/u.test(s)).length,40);assert.equal(s.split('\n').filter(s=>s.startsWith('Run line ')).length,30);
 assert.doesNotMatch(s,/private line|private body/);
});
test('closed projection rejects unknown content in every diagnostic field and validation rejects forged lines',()=>{
 const p='private document';const c=cases()['case-b'];
 Object.assign(c.diagnostics,{brain_host:'https://private.invalid/path?token=123',os_version:p,bank:[{state:p}],copies:[{version:p}],run:{kind:p,time:p,lines:[p]}});
 c.sources.push({kind:p,state:p,documents:p,last_good_run_at:p,reason_code:p});c.checks.push({name:p,status:p,detail:p});
 const s=buildHelpEvidence(c,NOW);assert.equal(validHelpEvidence(s),true);assert.doesNotMatch(s,/private document|private\.invalid|token=123/);
 for(const extra of [p,'Question 1: not-checked (PRIVATE_CODE); coverage: incomplete; difference: unknown','Last update: at: unknown; from: secret; to: 0.4.36; result: completed; step: complete; prompt count: 0'])assert.equal(validHelpEvidence(s+'\n'+extra),false);
});
test('local Drive checkpoint counts decisions and exact checkpoint intersections without exposing identifiers',t=>{
 const temp=scratch(t),path=join(temp,'brain.manifest.json');writeFileSync(path,'{}');let reads=0;
 const state={drive_pending_removals:{'drive:a':{reason:'trashed'},'drive:b':{reason:'removed_or_access_lost'},'drive:c':{reason:'folder_changed'}},done:{'drive:a':'private hash'},help_full_walk_dry_run:{scanned:121,prepared:23,skipped:52,would_remove:52,unsupported_candidates:52}};
 const c=collectLocalHelpEvidence({manifestPath:path,manifest:{brain:{domain:'owner.invalid'}},checkup:{productVersion:CURRENT_VERSION,checks:[],sources:[{name:'drive',kind:'drive',state:'stale',documents:11}]},daily:{enabled:true,runnable:true,sourceNames:['drive']},now:NOW,readJson:p=>{reads++;assert.equal(p,join(temp,'.brain-ingest-drive.json'));return state;}});
 assert.equal(reads,1);const s=buildHelpEvidence(c,NOW);assert.match(s,/pending decisions: 3/);assert.match(s,/matching held documents: 1; comparison: checkpoint/);assert.doesNotMatch(s,/drive:a|private hash/);
});
test('doctor persists real per-question observations and local identity to the prepared note',async t=>{
 const temp=scratch(t),path=join(temp,'brain.manifest.json');
 writeFileSync(path,JSON.stringify({brain:{domain:'owner.invalid',worker_name:'fixture'},infrastructure:{cloudflare:{account_id:'0'.repeat(32),d1_database_id:'1'.repeat(32),vectorize_index:'fixture'}},retrieval:{answer_model:'claude-opus-5-5'}}));
 let answers=0;const check=name=>({name,status:'ok'});
 await cmdDoctor(path,{helpCheckupOptions:{temp,now:()=>NOW},doctorRunAll:async()=>[check('Node')],withAvailableCloudflareToken:run=>run(),buildUpgradePauseCheck:()=>check('upgrade state'),buildAnthropicWorkerSecretCheck:()=>check('Anthropic Worker key'),buildChecksumDriftCheck:()=>check('migration checksums'),checkBankFeedRedirect:()=>check('Bank feed'),checkPrioritySlice:()=>check('priority slice'),reportChecklist:()=>{},readOwnerDaily:async()=>({enabled:false}),readOwnerFreshness:async()=>[],answerSelfcheckOptions:{resolveKey:()=> 'synthetic',request:async()=>{answers++;return Response.json({money:Array.from({length:10},(_,i)=>({question:i+1,pass:i!==3,difference:i===3?'unknown':'none',confidence:'High',coverage:i===3?'incomplete':'verified'})),document:true});}}});
 assert.equal(answers,1);const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>''});
 assert.equal(r.status,'prepared');assert.match(r.review,/Brain address: owner.invalid/);assert.match(r.review,/Question 4: not-checked \(COVERAGE_INCOMPLETE\)/);assert.match(r.review,/key present: yes/);
});
test('very wide inventories stay below the envelope limit and report omission counts',async t=>{
 const c=cases()['case-a'];c.sources=Array.from({length:500},()=>c.sources[0]);c.diagnostics.bank=Array.from({length:500},()=>({state:'connected'}));
 const temp=scratch(t);recordHelpCheckup(c,{temp,now:()=>NOW});
 const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>''});
 assert.equal(r.status,'prepared');assert.match(r.review,/sources observed: 500/);assert.match(r.review,/Omitted source detail rows: [1-9]\d*/);assert.ok(Buffer.byteLength(r.review)<24000);assert.ok(Buffer.byteLength(JSON.stringify(r.payload))<24000);
});
test('approval freezes diagnostic bytes and never recollects after approval',async t=>{
 const temp=scratch(t);recordHelpCheckup(cases()['case-b'],{temp,now:()=>NOW});
 const deps={temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>''};
 const p=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},deps);assert.equal(p.status,'prepared');let sent=0;
 deps.readJournal=()=>assert.fail('approval reread journal');deps.readCheckup=()=>assert.fail('approval recollected check');deps.fetch=async(_,init)=>{sent++;assert.equal(init.body,JSON.stringify(p.payload));return Response.json({ok:true,reference_id:p.payload.reference_id});};
 assert.equal((await runSupportSend({approvedPreview:p.path,expectSha:p.sha256},deps)).status,'sent');assert.equal(sent,1);
 const e=JSON.parse(readFileSync(p.path));assert.equal(JSON.parse(e.payload_json).diagnostics,p.payload.diagnostics);
});
test('persistent update receipts retain final result over same-clock progress records',t=>{
 const home=scratch(t),settings={home,now:()=>NOW};
 const r={brainHost:'owner.invalid',update:{from:'0.4.34',to:'0.4.36',result:'started',step:'launcher',prompts:[],prompt_count:0},run:{kind:'update',time:'2026-11-30T18:00:00Z',lines:['WINDOWS_REQUIRED private body']}};
 recordHelpRunEvidence(r,settings);r.update.result='failed';r.update.prompt_count=1;r.update.prompts=['CONFIRM_UPDATE'];recordHelpRunEvidence(r,settings);
 const latest=readHelpRunEvidence({home,brainHost:'owner.invalid'});assert.match(latest.diagnostics,/result: failed; step: launcher; prompt count: 1/);assert.doesNotMatch(latest.diagnostics,/private body/);
 assert.equal(readHelpRunEvidence({home,brainHost:'other.invalid'}),null,'exact target binding excludes another Brain');
});
test('real update prompt and stopped lock path record metadata without recording prompt or reply text',async t=>{
 const home=scratch(t),manifest=join(home,'brain.manifest.json');writeFileSync(manifest,JSON.stringify({brain:{domain:'owner.invalid',version:'0.4.34'}}));
 const output=new Writable({write(_chunk,_enc,done){done();}});openPromptsForTesting({input:Readable.from(['private owner reply\n']),output,terminal:false});t.after(closePromptsForTesting);
 let reached=0;
 await assert.rejects(cmdUpdate(manifest,{helpRunOptions:{home,now:()=>NOW},discoverInstalledManifest:()=>({path:manifest}),withBrainLifecycleLockWait:async()=>{reached++;await askForTesting('Continue update for private subject?');throw Object.assign(new Error('synthetic stopped lock'),{code:'COMMAND_FAILED'});}}),/synthetic stopped lock/);
 assert.equal(reached,1,'real update lock boundary reached');const latest=readHelpRunEvidence({home,brainHost:'owner.invalid'});
 assert.match(latest.diagnostics,/result: failed/);assert.match(latest.diagnostics,/prompt count: 1/);assert.match(latest.diagnostics,/Update question 1: CONFIRM_UPDATE/);assert.doesNotMatch(latest.diagnostics,/private subject|private owner reply/);
 assert.match(latest.diagnostics,/Reason Update: COMMAND_FAILED \| stage discovery \| result failed/);
});
test('a setup engine stop saves its stage only for the matching manifest',async t=>{
 const home=scratch(t),manifestPath=join(home,'brain.manifest.json');let reached=0;
 const manifest={client:{slug:'fixture'},infrastructure:{cloudflare:{account_id:'1'.repeat(32)}}};
 writeFileSync(manifestPath,JSON.stringify(manifest));
 await assert.rejects(cmdSetup(manifestPath,{flags:{},helpRunOptions:{home,now:()=>NOW},doctorRunAll:async()=>{
   reached++;throw Object.assign(new Error('private setup output'),{code:'COMMAND_FAILED'});
 }}),/private setup output/);
 assert.equal(reached,1);
 const collect=value=>collectLocalHelpEvidence({manifestPath,manifest:value,home,now:NOW,checkup:{productVersion:'0.4.40'}});
 const diagnostic=buildHelpEvidence(collect(manifest),NOW);
 assert.match(diagnostic,/Reason Setup: COMMAND_FAILED \| stage preflight \| result failed/);
 assert.doesNotMatch(diagnostic,/private setup output|1111111111111111/);
 assert.doesNotMatch(buildHelpEvidence(collect({...manifest,client:{slug:'other'}}),NOW),/Reason Setup:/);
});
test('Drive preview metadata persists separately from the resumable source checkpoint',t=>{
 const home=scratch(t),manifest=join(home,'brain.manifest.json');writeFileSync(manifest,'{}');
 const state=join(home,'.brain-ingest-drive.json');writeFileSync(state,'{"done":{}}');const before=readFileSync(state);
 recordDriveHelpDryRun({manifestPath:manifest,sourceName:'drive',counts:{scanned:121,prepared:23,skipped:52,would_remove:52,unsupported_candidates:52,images:45,extensionless:4,shortcuts:3}},{home,now:()=>NOW});
 const r=readDriveHelpDryRun({manifestPath:manifest,sourceName:'drive',home});assert.equal(r.scanned,121);assert.equal(r.unsupported_candidates,52);assert.deepEqual(readFileSync(state),before);assert.equal(readDriveHelpDryRun({manifestPath:manifest,sourceName:'other',home}),null);
});
test('final size fence includes full journal, run tail, wide lists and a multibyte owner note',async t=>{
 const temp=scratch(t),c=cases()['case-a'];c.sources=Array.from({length:500},()=>c.sources[0]);c.diagnostics.run.lines=Array(40).fill('WINDOWS_REQUIRED');recordHelpCheckup(c,{temp,now:()=>NOW});
 const journal=Array.from({length:100},()=>JSON.stringify({timestamp:'2026-11-30T17:59:00Z',command:'update',error_code:'UPDATE_SELFCHECK_NOT_CHECKED'})).join('\n');
 const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid',note:'💡 '.repeat(333)+'.'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>journal});
 assert.equal(r.status,'prepared');assert.ok(Buffer.byteLength(r.review)<24000);assert.ok(Buffer.byteLength(JSON.stringify(r.payload))<24000);assert.match(r.review,/Omitted source detail rows:/);
});
test('explicit interrupted diagnosis cannot reuse a completed cached diagnostic inventory',async t=>{
 const temp=scratch(t);recordHelpCheckup(cases()['case-a'],{temp,now:()=>NOW});
 const r=await runSupportSend({prepare:true,diagnosisFailed:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>''});
 assert.equal(r.status,'prepared');assert.match(r.payload.summary,/The check did not finish/);assert.match(r.payload.diagnostics,/Checkup completion: interrupted/);assert.doesNotMatch(r.payload.diagnostics,/Source 1 gmail: stale/);
});
test('a legacy partial receipt preserves eight observed questions while the whole check remains incomplete',async()=>{
 let reached=0;const r=await readAnswerSelfcheck({baseUrl:()=> 'https://owner.invalid',resolveKey:()=> 'synthetic',request:async()=>{reached++;return Response.json({money:Array.from({length:8},(_,i)=>({question:i+1,pass:[2,4].includes(i),difference:[2,4].includes(i)?'none':'unknown',confidence:'Low',coverage:[2,4].includes(i)?'limited':'incomplete'})),document:true});}});
 assert.equal(reached,1);assert.equal(r.passed,false);assert.equal(r.diagnostics.length,8);assert.equal(r.diagnostics.filter(q=>q.status==='not-checked').length,6);assert.equal(r.diagnosticReceiptCode,'RECEIPT_INVALID');
});
// Status reads intentionally omit corpus storage counts. Preserve every evidence
// assertion below while matching the real route and proving its explicit mode.
function isStatusFreshnessRead(url) {
 const target=new URL(url);
 if(target.pathname!=='/api/admin/brain/freshness')return false;
 assert.deepEqual([...target.searchParams], [['status_only','1']], 'the status-only decision was reached');
 return true;
}
test('the real doctor evidence reader retains readiness separately from source status',async()=>{
 const calls=[];const r=await readOwnerCheckupEvidence('synthetic','https://owner.invalid',{resolveKey:()=> 'synthetic',request:async url=>{calls.push(url);return Response.json(isStatusFreshnessRead(url)?{sources:[{name:'drive',kind:'drive',state:'stale'}],help_diagnostics:{schema:72,bank_connections:[]}}:{vector_readiness:{ready:true,actual_vectors:6735,expected_vectors:6735,expected_vectors_exact:true,pending:0,pending_is_capped:false}});}});
 assert.equal(calls.length,2,'both independent diagnostic reads reached');assert.equal(r.sources.length,1);assert.equal(r.diagnostics.ready,6735);assert.equal(r.diagnostics.pending,0);
});
test('the Help note retains only per-account month counts from the freshness receipt', async () => {
 const evidence = await readOwnerCheckupEvidence('synthetic', 'https://owner.invalid', {
  resolveKey: () => 'synthetic', request: async url => Response.json(isStatusFreshnessRead(url) ? {
   sources: [], help_diagnostics: { bank_year_coverage: { elapsed_months: 11, months_with_rows: [0, 9, 11],
    account_label: 'Private checking', amount_minor: 123456 } },
  } : { vector_readiness: { ready: true } }),
 });
 const note = buildHelpEvidence(evidence, NOW);
 assert.match(note, /^Bank months with posted rows per account this year, out of 11 elapsed: 0, 9, 11$/m);
 assert.doesNotMatch(note, /Private checking|123456/);
 assert.equal(validHelpEvidence(note), true);
 assert.equal(validHelpEvidence(note.replace('0, 9, 11', '0, 9, 12')), false);
 assert.equal(validHelpEvidence(note.replace('0, 9, 11', 'Private checking')), false);
});
test('case B checklist survives the real doctor, local checkpoint and persisted run collection path',async t=>{
 const temp=scratch(t),manifestPath=join(temp,'brain.manifest.json'),b=cases()['case-b'];
 writeFileSync(manifestPath,JSON.stringify({brain:{domain:'owner-b.invalid',worker_name:'fixture'},infrastructure:{cloudflare:{account_id:'0'.repeat(32),d1_database_id:'1'.repeat(32),vectorize_index:'fixture'}},retrieval:{answer_model:'claude-opus-5-5'}}));
 const decisions=Object.fromEntries(Array.from({length:21},(_,i)=>[`drive:decision-${i}`,{reason:i<9?'trashed':i<18?'removed_or_access_lost':'folder_changed'}]));
 writeFileSync(join(temp,'.brain-ingest-drive.json'),JSON.stringify({drive_pending_removals:decisions,
  drive_failures:Object.fromEntries(Array.from({length:4},(_,i)=>[`drive:unsupported-${i}`,{code:'unsupported_extension',retryable:false}])),
  done:Object.fromEntries(Array.from({length:11},(_,i)=>[`drive:held-${i}`,'synthetic']))}));
 recordDriveHelpDryRun({manifestPath,sourceName:'drive',counts:b.sources[4].drive.dry_run},{home:temp,now:()=>NOW});
 recordHelpRunEvidence({brainHost:'owner-b.invalid',update:b.diagnostics.update,run:b.diagnostics.run},{home:temp,now:()=>NOW});
 const sources=b.sources.map(s=>{const {drive,...rest}=s;return {...rest,name:s.kind};});let sourceReads=0,answerReads=0;
 const check=name=>({name,status:'ok'});
 await cmdDoctor(manifestPath,{helpCheckupOptions:{temp,now:()=>NOW},helpEvidenceOptions:{home:temp,installedCopies:b.diagnostics.copies},doctorRunAll:async()=>[check('Node')],withAvailableCloudflareToken:run=>run(),buildUpgradePauseCheck:()=>check('upgrade state'),buildAnthropicWorkerSecretCheck:()=>check('Anthropic Worker key'),buildChecksumDriftCheck:()=>check('migration checksums'),checkBankFeedRedirect:()=>check('Bank feed'),checkPrioritySlice:()=>check('priority slice'),readOwnerDaily:async()=>({present:true,enabled:true,runnable:true,sourceNames:sources.map(s=>s.name)}),readOwnerCheckupEvidence:async()=>{sourceReads++;return {sources,bankConnection:'connected',diagnostics:{schema:72,worker_version:'0.4.36',ready:6735,pending:0,unregistered:1,bank:[{state:'connected'}]}};},answerSelfcheckOptions:{resolveKey:()=> 'synthetic',request:async()=>{answerReads++;return Response.json({money:b.diagnostics.answers.questions.map(q=>({question:q.question,pass:q.status==='pass',difference:q.difference,confidence:'Low',coverage:q.coverage})),document:true});}},reportChecklist:()=>{}});
 assert.equal(sourceReads,1);assert.equal(answerReads,1);
 const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>''});assert.equal(r.status,'prepared');
 const text=readFileSync(new URL('./fixtures/help-complete-checklist.md',import.meta.url),'utf8');const facts=JSON.parse(text.match(/<!-- acceptance-facts\n(.*)\nacceptance-facts -->/s)[1]);
 for(const fact of facts['case-b'])assert.ok(r.review.includes(fact),fact);
 assert.match(r.review,/Source 5 drive: [^\n]+unsupported: 4;/);
 assert.match(r.review,/Collection answers: failed \(RECEIPT_INVALID\)/);assert.doesNotMatch(r.review,/drive:decision-|drive:held-/);
});
test('source and readiness collection failures preserve each independent successful part',async()=>{
 for(const failed of ['freshness','documents']){
  const seen=[];const promise=readOwnerCheckupEvidence('synthetic','https://owner.invalid',{resolveKey:()=> 'synthetic',request:async url=>{seen.push(url);if(failed==='freshness'?isStatusFreshnessRead(url):new URL(url).pathname.endsWith('/documents'))return new Response(null,{status:503});return Response.json(isStatusFreshnessRead(url)?{sources:[{name:'drive',kind:'drive',state:'stale'}]}:{vector_readiness:{ready:true,actual_vectors:12,pending:0,pending_is_capped:false}});}});
  if(failed==='freshness')await assert.rejects(promise,e=>{assert.equal(e.helpDiagnostics.ready,12);assert.equal(e.code,'HTTP_503');return true;});
  else {const r=await promise;assert.equal(r.sources.length,1);assert.equal(r.diagnostics.collection[0].code,'HTTP_503');}
  assert.equal(seen.length,2,'both independent reads reached');
 }
});
test('different update runs with equal start clocks cannot choose an older completed receipt by random ID',t=>{
 const home=scratch(t);let reached=0;
 for(const [byte,result] of [[255,'completed'],[0,'failed']]){recordHelpRunEvidence({brainHost:'owner.invalid',update:{result,step:'verify',prompt_count:0,prompts:[]},run:{kind:'update',time:'2026-11-30T18:00:00Z',lines:['CHECK_OK']}},{home,now:()=>NOW,random:n=>Buffer.alloc(n,byte)});reached++;}
 assert.equal(reached,2,'both competing run records were written');assert.throws(()=>readHelpRunEvidence({home,brainHost:'owner.invalid'}),e=>e.code==='AMBIGUOUS_RUN_ORDER');
});
test('a quiet Messages capture cannot erase the last actual captured date',t=>{
 const home=scratch(t),manifest=join(home,'brain.manifest.json');writeFileSync(manifest,'{}');
 writeImessageCaptureProof(manifest,{complete:true,last_captured_at:'2026-11-20T10:00:00Z'});const first=readImessageCaptureProof(manifest);
 writeImessageCaptureProof(manifest,{complete:true,last_captured_at:null});const quiet=readImessageCaptureProof(manifest);
 assert.notEqual(quiet.id,first.id,'the second actual proof write was reached');assert.equal(quiet.last_captured_at,'2026-11-20T10:00:00Z');
});
test('valid Worker addresses survive long public identifiers and ordinary words containing key',()=>{
 for(const brain_host of ['a'.repeat(32)+'.workers.dev','monkey-space.workers.dev']){
  const r=buildHelpEvidence({diagnostics:{brain_host}},NOW);assert.ok(r.includes('Brain address: '+brain_host));assert.equal(validHelpEvidence(r),true);
 }
 const r=buildHelpEvidence({diagnostics:{brain_host:'sk-proj-'+ 'a'.repeat(32)+'.workers.dev'}},NOW);assert.match(r,/Brain address: unknown/);
});
test('the installed CLI version cannot hide a different deployed Worker version',async()=>{
 const calls=[];const r=await readOwnerCheckupEvidence('synthetic','https://owner.invalid',{resolveKey:()=> 'synthetic',request:async url=>{calls.push(url);return Response.json(isStatusFreshnessRead(url)?{sources:[]}:{version:'0.4.29',vector_readiness:{ready:true,actual_vectors:12,pending:0,pending_is_capped:false}});}});
 assert.equal(calls.length,2);const text=buildHelpEvidence({productVersion:CURRENT_VERSION,diagnostics:r.diagnostics},NOW);assert.match(text,/Worker version: 0\.4\.29/);
});
test('known native daily next-run time reaches both daily and scheduled source rows',()=>{
 const c=collectLocalHelpEvidence({checkup:{sources:[{name:'mail',kind:'gmail',state:'ok'}]},daily:{enabled:true,runnable:true,sourceNames:['mail'],next_run_at:'2026-12-01T10:00:00Z'},now:NOW});
 assert.equal(c.sources.length,1,'the source scheduling decision was reached');const text=buildHelpEvidence(c,NOW);
 assert.match(text,/Daily schedule: on; next run: 2026-12-01T10:00:00Z/);assert.match(text,/Source 1 gmail: [^\n]+schedule: on; next run: 2026-12-01T10:00:00Z/);
});
test('an answer-check HTTP failure retains its exact status code without exporting response text',async()=>{
 let reached=0;const r=await readAnswerSelfcheck({baseUrl:()=> 'https://owner.invalid',resolveKey:()=> 'synthetic',request:async()=>{reached++;return new Response('private response text',{status:401});}});
 assert.equal(reached,1);assert.equal(r.passed,false);assert.equal(r.diagnosticReceiptCode,'HTTP_401');assert.equal(r.diagnostics[0].reason_code,'HTTP_401');assert.doesNotMatch(JSON.stringify(r),/private response text/);
});
test('an off source never advertises a next run from an old observation',()=>{
 const c=collectLocalHelpEvidence({checkup:{sources:[{name:'mail',kind:'gmail',state:'ok',next_run:'2026-12-01T10:00:00Z'}]},daily:{enabled:true,runnable:true,sourceNames:[],requiredSources:['mail']},now:NOW});
 assert.equal(c.sources[0].schedule,'off','the source scheduling decision was reached');assert.match(buildHelpEvidence(c,NOW),/Source 1 gmail: [^\n]+schedule: off; next run: none/);
});
test('long approved codes retain every check and all forty journal and thirty latest run rows when they fit',async t=>{
 const temp=scratch(t),c=cases()['case-a'],longest=[...SUPPORT_ERROR_CODES].sort((a,b)=>b.length-a.length)[0];
 c.checks=Array.from({length:26},()=>({name:'Node',status:'fail',issue_code:longest}));c.diagnostics.run.lines=Array(30).fill(longest);
 const journal=Array.from({length:40},(_,i)=>JSON.stringify({timestamp:`2026-11-30T17:${String(i).padStart(2,'0')}:00Z`,command:'update',error_code:longest})).join('\n');
 const receipt=recordHelpCheckup(c,{temp,now:()=>NOW});assert.ok(receipt,'the receipt projection was reached');
 const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid'},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>journal});
 assert.equal(r.status,'prepared');const lines=r.payload.diagnostics.split('\n');
 assert.equal(lines.filter(s=>s.startsWith('Check ')).length,26);assert.equal(lines.filter(s=>/^Journal \d/u.test(s)).length,40);assert.equal(lines.filter(s=>s.startsWith('Run line ')).length,30);
 assert.ok(lines.some(s=>s===`Run line 30: ${longest} (content redacted)`));assert.ok(Buffer.byteLength(r.review)<24000);
});
test('forty observed checks are all included when their rows fit the note limit',()=>{
 const longest=[...SUPPORT_ERROR_CODES].sort((a,b)=>b.length-a.length)[0];
 const rows=Array.from({length:40},()=>({name:'Node',status:'fail',issue_code:longest}));
 const text=buildHelpEvidence({completed:true,checks:rows,sources:[]},NOW);assert.ok(text.length<24000);assert.equal(text.split('\n').filter(s=>s.startsWith('Check ')).length,40);
});
test('size summarization preserves the newest journal event and newest run line',async t=>{
 const temp=scratch(t),c=cases()['case-a'],longest=[...SUPPORT_ERROR_CODES].sort((a,b)=>b.length-a.length)[0];
 c.sources=Array.from({length:500},()=>c.sources[0]);c.checks=Array.from({length:26},()=>({name:'Node',status:'fail',issue_code:longest}));
 c.diagnostics.bank=Array.from({length:500},()=>({state:'connected'}));c.diagnostics.run.lines=Array(30).fill(longest);
 c.diagnostics.answers.questions=Array.from({length:10},(_,i)=>({question:i+1,status:'not-checked',reason_code:longest,coverage:'incomplete',difference:'unknown'}));
 const journal=Array.from({length:40},()=>JSON.stringify({timestamp:'2026-11-30T17:59:00Z',command:'update',error_code:longest})).join('\n');
 recordHelpCheckup(c,{temp,now:()=>NOW});const r=await runSupportSend({prepare:true,reply_to:'owner@example.invalid',note:('語'.repeat(23)+' ').repeat(41)},{temp,now:()=>NOW,productVersion:CURRENT_VERSION,platform:'darwin',write:()=>{},readJournal:()=>journal});
 assert.equal(r.status,'prepared');assert.match(r.review,/sources observed: 500/);assert.match(r.review,/Omitted detail rows: [1-9]/,'the size decision was reached');
 assert.ok(r.payload.diagnostics.includes(`Run line 30: ${longest} (content redacted)`));assert.match(r.payload.diagnostics,/Journal 40:/);assert.ok(Buffer.byteLength(r.review)<24000);
});
test('copy discovery does not silently stop before an older copy past the twentieth candidate',()=>{
 let reads=0;const roots=Array.from({length:25},(_,i)=>'/synthetic/role-'+i);
 const versions=helpInstalledCopies(roots,p=>{reads++;return {name:'brain-installer',version:p.includes('role-24/')?'0.4.29':'0.4.36'};});
 assert.ok(reads>=20,'candidate discovery was reached');assert.equal(reads,25);assert.ok(versions.some(v=>v.version==='0.4.29'));
});
test('public installation metadata may be root owned while private checkpoint ownership stays strict',t=>{
 const root=scratch(t),file=join(root,'package.json');writeFileSync(file,JSON.stringify({name:'brain-installer',version:'0.4.29'}));
 const original=fs.lstatSync;let reached=0;
 fs.lstatSync=function(p,...args){const stat=original(p,...args);if(p===file){reached++;const changed=Object.create(stat);Object.defineProperty(changed,'uid',{value:0});return changed;}return stat;};syncBuiltinESMExports();
 try{assert.throws(()=>readHelpLocalJson(file),e=>e.code==='UNSAFE_FILE');const copies=helpInstalledCopies([root]);assert.equal(reached,2);assert.equal(copies[0]?.version,'0.4.29');const discovered=discoverHelpCopies({path:join(root,'bin'),realpath:()=>join(root,'brain.mjs')});assert.ok(reached>2);assert.ok(discovered.some(c=>c.version==='0.4.29'));}
 finally{fs.lstatSync=original;syncBuiltinESMExports();}
});
test('unknown numeric fields cannot change Drive decision counts',()=>{
 const c=cases()['case-b'];c.sources[4].drive.decisions.balance=5000;c.sources[4].drive.decisions.account_number=12345;
 const text=buildHelpEvidence(c,NOW);assert.match(text,/pending decisions: 21;/);assert.doesNotMatch(text,/17366|12345|5000/);
});
test('daily off does not claim that an independent Messages capture schedule is off',()=>{
 const c=collectLocalHelpEvidence({checkup:{sources:[{name:'messages',kind:'imessage',state:'stale'}]},daily:{enabled:false,requiredSources:['mail']},now:NOW});
 assert.equal(c.sources.length,1);assert.equal(c.sources[0].schedule,undefined);
});
test('a verified legacy bridge remains on when the permanent daily job is off',()=>{
 const c=collectLocalHelpEvidence({checkup:{sources:[{name:'mail',kind:'gmail',state:'stale'}]},daily:{enabled:false,runnable:false,requiredSources:['mail'],replacementSources:['mail']},now:NOW});
 assert.equal(c.sources.length,1);assert.equal(c.sources[0].schedule,'on');
});
test('a completed capture proof is a last observed result rather than proof of a currently running helper',()=>{
 let reached=0;const c=collectLocalHelpEvidence({manifestPath:join(tmpdir(),'synthetic.manifest.json'),manifest:{corpora:{imessage:{enabled:true}}},checkup:{sources:[{name:'messages',kind:'imessage',state:'stale'}]},now:NOW,readJson:()=>{reached++;return {complete:true,last_captured_at:'2026-11-20T10:00:00Z'};}});
 assert.equal(reached,1);assert.equal(c.diagnostics.messages[0].helper,'completed');assert.match(buildHelpEvidence(c,NOW),/last helper proof: helper: completed/);
});


test('bank tie-out help retains only its closed reason code', () => {
 const c=cases()['case-a'];
 c.diagnostics.bank_tie_out_reason='tie_out_gap';
 const evidence=buildHelpEvidence(c,NOW);
 assert.match(evidence,/Bank balance check: tie_out_gap/);
 assert.equal(validHelpEvidence(evidence),true);
 c.diagnostics.bank_tie_out_reason='private synthetic account detail';
 const unknown=buildHelpEvidence(c,NOW);
 assert.doesNotMatch(unknown,/private synthetic account detail|Bank balance check:/);
 assert.equal(validHelpEvidence(unknown),true);
});

test('the 74 routine Drive checks name folder changes without exposing file identities',t=>{
 const temp=scratch(t),path=join(temp,'brain.manifest.json');writeFileSync(path,'{}');
 const pending=Object.fromEntries(Array.from({length:74},(_,i)=>['drive:example'+i,
   {reason:i<69?'folder_change_needs_descendant_review':'source_policy'}]));
 let reads=0;
 const c=collectLocalHelpEvidence({manifestPath:path,manifest:{brain:{domain:'owner.invalid'}},
   checkup:{productVersion:CURRENT_VERSION,checks:[],sources:[{name:'drive',kind:'drive',state:'stale'}]},
   daily:{enabled:true,runnable:true,sourceNames:['drive']},now:NOW,
   readJson:()=>{reads++;return {drive_pending_removals:pending,done:{}};}});
 const s=buildHelpEvidence(c,NOW);
 assert.equal(reads,1);
 assert.match(s,/internal checks that clear by themselves: 74/);
 assert.match(s,/folder changes: 69; .*5/);
 assert.doesNotMatch(s,/pending decisions: 74|drive:example/);
 assert.equal(validHelpEvidence(s),true);
 assert.equal(validHelpEvidence(s.replace('folder changes: 69','folder changes: example')),false);
});
