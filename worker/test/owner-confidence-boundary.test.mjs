import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
import {documentAnswerHasRefusal} from '../src/lib/document-answer-reading.js';
const NOW=Date.parse('2026-12-03T12:00:00Z');
for(const invalid of [false,true])test(`owner session keeps confidence internal; key reader keeps rubric (${invalid?'invalid scope':'record answer'})`,async t=>{
 t.mock.method(Date,'now',()=>NOW);
 const f=await createProductFixture();t.after(()=>f.close());
 const admin={'X-Admin-Key':f.env.ADMIN_KEY};
 const ingested=await f.post('/api/admin/brain/ingest',{source_type:'records',source_id:'memo',title:'Synthetic service memo',
  content:'Synthetic service cost is USD 42 for December 2026.',occurred_at:'2026-12-01',text_source:'native',text_reliable:true,
  metadata:{evidence_lineage:{version:1,kind:'source_record'}}},admin);
 assert.equal(ingested.status,200);
 const question={q:'What does the synthetic service memo say about December service cost?',...(invalid?{entity:'invalid scope!'}:{})};
 const internal=await f.post('/api/rag/think',question,admin),inside=await internal.json();
 assert.ok(Number.isInteger(inside.confidence.percent),'internal data-derived rubric was computed');
 assert.ok(inside.confidence.band,'internal band retained');
 const owner=await f.post('/api/rag/think',question,{...await f.ownerHeaders(),Origin:'https://brain.invalid'}),outside=await owner.json();
 assert.equal(owner.status,internal.status,'presentation preserves request outcome');
 assert.ok(outside.answer);assert.ok(outside.answer_contract);
 assert.equal(documentAnswerHasRefusal(outside.answer),false);
 assert.match(outside.answer,/Missing or counted twice:/);
 if(!invalid){assert.ok(outside.results.length>0);assert.ok(outside.citations.length>0);assert.match(outside.answer,/42/);}
 assert.equal(Object.hasOwn(outside,'confidence'),false,'owner JSON cannot expose the rubric');
 assert.equal(Object.hasOwn(outside,'confidence_text'),false);
 assert.doesNotMatch(outside.answer,/Confidence:|\b(?:High|Medium|Low) confidence\b|\d+%/);
});
