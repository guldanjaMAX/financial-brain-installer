'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const owner=require('../source/setup-exe/setup-test-owner.js');
const source=path.resolve(__dirname,'../source/setup-exe');
const {transport}=require('./fixtures/answer-figure-lead-transport.cjs');
const target={text:'Invoice amount: USD 731.29.',clause:'Invoice amount: USD 731.29.',synthetic:true};
const wrap=lead=>({answer:lead+'\nCoverage: Synthetic records.\nMissing or counted twice: Original verification.\nEstimates: None.\nHow to check: Open the source.',
  answer_contract:{version:1,kind:'document'},confidence:{percent:70,missing:['Original verification.']},citations:[{source:'documents',ref:'fixture',n:1,ts:'2026-12-03',date_reliable:true}]});
const quoted=value=>'As of 2026-12-03, the record "Invoice" says: '+JSON.stringify(value)+' [1].';
test('wrong first figure in the same source quotation is rejected at the reached lead decision',()=>{
  const text='Other amount: USD 42.19. Invoice amount: USD 731.29.';
  const body=wrap(quoted(text));
  assert.equal(owner.answerCheck(wrap(quoted(target.text)),'documents:fixture',73129,target).status,'PASS');
  assert.throws(()=>owner.answerCheck(body,'documents:fixture',73129,{...target,text}),/answer-figure-lead/);
});
test('an exact requested-row quote from the product finalizer is accepted first',()=>{
  const row='| 2026-12-02 | Synthetic shop | USD 19.17 | out |';
  const body=wrap('The requested row says: '+JSON.stringify(row)+' [1].');
  assert.equal(owner.answerCheck(body,'documents:fixture',1917,{text:row,row}).status,'PASS');
});
test('same amount on a different first row does not satisfy the selected-row lead',()=>{
  const row='| 2026-12-02 | Synthetic shop | USD 19.17 | out |';
  const text='| 2026-12-01 | Other shop | USD 19.17 | out | '+row;
  assert.equal(owner.answerCheck(wrap('The requested row says: '+JSON.stringify(row)+' [1].'),'documents:fixture',1917,{text,row}).status,'PASS');
  assert.throws(()=>owner.answerCheck(wrap(quoted(text)),'documents:fixture',1917,{text,row}),/answer-figure-lead/);
});
test('local evidence redacts every unknown-origin word and figure',()=>{
  const body=wrap('Untrusted title USD 999.13.\n'+quoted(target.text));
  const e=owner.answerLeadEvidence('document',body,'documents:fixture',73129,target);
  assert.equal(e.figures.length,2);assert.equal(e.figures[0].minor,null);assert.equal(e.figures[1].minor,73129);
  assert.equal(e.leadLine,'[redacted] [redacted figure] [redacted]');
  assert.doesNotMatch(JSON.stringify(e),/Untrusted|999|Invoice|confidence|percent/);
  const unknown=owner.answerLeadEvidence('document',wrap(quoted(target.text)),'documents:fixture',73129,{...target,synthetic:false});
  assert.equal(unknown.figures[0].minor,null,'no synthetic provenance means no persisted numeric content');
});
test('local evidence bounds figures and preserves a closed route',()=>{
  const b=wrap(Array(140).fill('USD 13.14').join(' '));b.answer_contract.kind='unexpected-private-route';
  const e=owner.answerLeadEvidence('money',b,'documents:fixture',73129,target);
  assert.equal(e.figures.length,128);assert.equal(e.truncated,true);assert.equal(e.route,'unknown');
  assert.ok(e.leadLine.length<=4096);assert.ok(e.figures.every(f=>f.minor===null));
});
test('independently verified synthetic context amounts remain distinguishable from unverified assertions',()=>{
  const row='| 2026-12-01 | Synthetic cafe | USD 42.19 | out |';
  const b=wrap('As of 2026-12-03, the record "Bank activity" says: '+JSON.stringify(row)+' [2].\n'+quoted(target.text));
  b.citations.push({source:'bank_activity',ref:'synthetic-account:2026-12',n:2});
  const context=[{id:'bank_activity:synthetic-account:2026-12',text:row,synthetic:true}];
  const e=owner.answerLeadEvidence('document',b,'documents:fixture',73129,{...target,context});
  assert.deepEqual(e.figures.map(f=>f.minor),[4219,73129]);
  assert.deepEqual(e.figures.map(f=>f.origin),['synthetic-context','target']);
  assert.match(e.leadLine,/USD 42.19/);assert.doesNotMatch(e.leadLine,/Bank|Synthetic cafe/);
});
test('native invoice provenance never admits extra figures attached to the same fetched record',()=>{
  const text=target.text+' Other amount USD 99.13.',record={...target,text,onlyMinor:73129};
  const e=owner.answerLeadEvidence('document',wrap(quoted(text)),'documents:fixture',73129,record);
  assert.deepEqual(e.figures.map(f=>f.minor),[73129,null]);
  assert.doesNotMatch(JSON.stringify(e),/99\.13/);
});
test('TEST bridge supports the new closed sidecar action outside the watched folder',()=>{
  const native=fs.readFileSync(path.join(source,'SetupTestJourney.cs'),'utf8');
  assert.ok(native.includes('answer-lead-evidence'),'native action decision exists');
  assert.ok(native.includes('native:(action,evidence)'),'bridge passes only the action-specific evidence');
  assert.ok(native.includes('Path.GetDirectoryName(result)'),'protected result directory reached');
  assert.ok(native.includes('answer-lead-')&&native.includes('FileMode.CreateNew'),'fixed, single-write sibling files');
});
for(const wrong of [false,true])test('both observed answer stages persist closed evidence when wrong='+wrong,async()=>{
  const evidence=[],f=transport({evidence,wrong});
  const receipt=await owner.create(f.api).run();
  assert.equal(f.calls.filter(c=>c.path==='/api/rag/think').length,2,'both real request decisions reached');
  assert.equal(evidence.length,2);assert.deepEqual(evidence.map(e=>e.stage),['document','money']);
  for(const key of ['documentAnswer','moneyAnswer'])assert.equal(receipt[key].status,wrong?'FAIL':'PASS');
  if(wrong)for(const key of ['documentAnswer','moneyAnswer'])assert.equal(receipt[key].reason,'answer-figure-lead');
  assert.equal(receipt.pass,!wrong);assert.doesNotMatch(JSON.stringify(receipt),/leadLine|figures|731|confidence/);
  assert.doesNotMatch(JSON.stringify(evidence),/91.13|Other record|Synthetic transaction|confidence|percent/);
  if(!wrong)assert.deepEqual(evidence.map(e=>e.figures[0].minor),[73129,4219]);
});
test('an evidence write failure cannot hide the reached wrong-answer decision or suppress the other stage',async()=>{
  const evidence=[],f=transport({evidence,wrong:true,write:false});
  const receipt=await owner.create(f.api).run();
  assert.equal(f.calls.filter(c=>c.path==='/api/rag/think').length,2);assert.equal(evidence.length,2);
  assert.equal(receipt.documentAnswer.reason,'answer-figure-lead');assert.equal(receipt.moneyAnswer.reason,'answer-figure-lead');
});

const contextRecord={id:'bank_activity:fixture',text:'Bank amount: USD 42.19.',synthetic:true};
const contextQuote='As of 2026-12-03, the record "Bank activity" says: '+JSON.stringify(contextRecord.text)+' [2].';
const contextBody=()=>{
  const body=wrap(quoted(target.text));body.citations.push({source:'bank_activity',ref:'fixture',n:2,ts:'2026-12-03',date_reliable:true});return body;
};
test('LEADWALL robot rejects a target-first wall across the whole lead section',()=>{
  const good=contextBody();
  assert.equal(owner.answerCheck(good,'documents:fixture',73129,{...target,context:[contextRecord]}).status,'PASS','positive reached source and lead decision');
  const bad={...good,answer:good.answer.replace('\nCoverage:','\n'+contextQuote+'\nCoverage:')};
  assert.throws(()=>owner.answerCheck(bad,'documents:fixture',73129,{...target,context:[contextRecord]}),/answer-figure-lead/);
});
test('LEADWALL robot accepts source-bound context within coverage and retains its evidence section',()=>{
  const body=contextBody();
  body.answer=body.answer.replace('\nMissing or counted twice:','\nWhat it read:\n'+quoted(target.text)+'\n'+contextQuote+'\nMissing or counted twice:');
  const record={...target,context:[contextRecord]};
  assert.equal(owner.answerCheck(body,'documents:fixture',73129,record).status,'PASS');
  assert.deepEqual(owner.answerLeadEvidence('document',body,'documents:fixture',73129,record).figures.map(f=>f.section),['lead','coverage','coverage']);
  const bad={...body,answer:body.answer.replace(contextQuote,contextQuote+'\nInvented USD 19.17.')};
  assert.throws(()=>owner.answerCheck(bad,'documents:fixture',73129,record),/answer-parts|answer-figure-coverage/);
});
test('LEADWALL robot does not excuse a second same-dollar row or repetition in the lead',()=>{
  const body=wrap(quoted(target.text)+'\n'+quoted(target.text));
  assert.equal(owner.answerCheck(wrap(quoted(target.text)),'documents:fixture',73129,target).status,'PASS');
  assert.throws(()=>owner.answerCheck(body,'documents:fixture',73129,target),/answer-figure-lead/);
});
test('LEADWALL robot rejects duplicate labels and preserves the complete trailing-payload guard',()=>{
  const good=wrap(quoted(target.text));assert.equal(owner.answerCheck(good,'documents:fixture',73129,target).status,'PASS');
  for(const answer of [good.answer.replace('Missing or counted twice:','Coverage: Duplicate.\nMissing or counted twice:'),good.answer+'\nUnvalidated prose.'])
    assert.throws(()=>owner.answerCheck({...good,answer},'documents:fixture',73129,target),/answer-parts/);
});
test('LEADWALL robot binds a dated requested-record lead to its citation date',()=>{
  const good=wrap('As of 2026-12-03, the requested record says: '+JSON.stringify(target.text)+' [1].');
  assert.equal(owner.answerCheck(good,'documents:fixture',73129,target).status,'PASS');
  assert.throws(()=>owner.answerCheck({...good,answer:good.answer.replace('As of 2026-12-03','As of 1990-01-01')},'documents:fixture',73129,target),/answer-figure-lead/);
});
