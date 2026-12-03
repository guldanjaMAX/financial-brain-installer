import test from 'node:test';
import assert from 'node:assert/strict';
import {updateFixture} from './fixtures/update-completion-1202.mjs';
import {VERSION} from './fixtures/update-acceptance-1202.mjs';
import {readHelpRunEvidence,buildHelpEvidence,validHelpEvidence} from '../help-evidence.mjs';

for(const [label,settings,expectedRow] of [
  ['answer contract',{acceptanceOptions:{answerEdit:p=>({...p,answer_contract:{kind:'document',rung:4}})}},'think response contract'],
  ['legacy refusal',{acceptanceOptions:{answerEdit:()=>({mode:'think',answer:'The documents do not answer the question.',results:[],citations:[],gaps:[],model:'fixture-model',evidence_gate:{supported:false,complete:false,evidence:[]},degraded:'bounded-keyword',degraded_reason:'bounded-keyword-recovery-failed'})}},'think response contract'],
  ['exact raw readiness profile',{acceptanceOptions:{ready:false}},'semantic index is query-ready'],
  ['acceptance transport exception',{acceptanceThrows:true},'full acceptance test'],
])test(`hard ${label} failure completes daily and both assistants before returning failure`,async t=>{
  const f=updateFixture(t,settings);
  let failure;try{await f.run();}catch(e){failure=e;}
  assert.ok(f.events.includes('acceptance'),'the failing acceptance decision was reached');
  assert.ok(f.events.includes('migration')&&f.events.includes('deploy:active')&&f.events.includes('health:exact'));
  assert.equal(f.state().enabled,true,'no owner is left paused after verified runtime');
  assert.equal(f.transaction(),null,'the real durable daily fence was cleared after readback');
  assert.deepEqual(f.assistants,{'Claude Code':VERSION,Codex:VERSION});
  assert.equal(f.recordedVersion(),VERSION);assert.equal(f.manifest().brain.version,VERSION);
  assert.ok(failure,'a hard answer/readiness failure still returns a failure');
  assert.match(failure.ownerMessage,new RegExp(expectedRow));
  assert.match(failure.ownerMessage,/Help with my Brain/u);
  assert.match(failure.ownerMessage,/the ".+" check needs attention/u,'the fixed failing row is identified as a check');
  assert.equal(failure.ownerMessage.split('\n').length,1,'one calm owner line');
  assert.doesNotMatch(failure.ownerMessage,/private|confidence|\d+%|paused/iu);
  assert.ok(f.writer.receipts.some(r=>r.acceptance_failures?.some(row=>row.name===expectedRow)),'bookmark records the exact safe failing row');
  const evidence=readHelpRunEvidence({home:f.root,brainHost:'brain.example.invalid'});
  assert.ok(evidence&&validHelpEvidence(evidence.diagnostics));
  const note=buildHelpEvidence({diagnostics:{run_evidence:evidence}},Date.parse('2026-12-02T12:00:00Z'));
  assert.match(note,new RegExp('Update acceptance: '+expectedRow));
  assert.match(note,/result: failed/u);assert.doesNotMatch(note,/synthetic private|Synthetic saved|confidence|\d+%/iu);
  assert.equal(f.history().at(-1).status,'acceptance_failed','history cannot claim verified acceptance');
});
for(const stage of ['migration','deployment','health'])test(`${stage} failure retains the recovery fence instead of treating runtime as safe`,async t=>{
  const f=updateFixture(t);f.fault(stage);
  await assert.rejects(f.run);
  assert.ok(f.events.some(e=>e===stage||e.startsWith(stage==='deployment'?'deploy:':'health:')),'negative decision reached');
  assert.equal(f.events.includes('assistants:refresh'),false);
  assert.equal(f.state().enabled,false);
  assert.ok(f.transaction(),'unsafe remote state retains its durable fence');
});
