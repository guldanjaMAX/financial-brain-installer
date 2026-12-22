import test from 'node:test';
import assert from 'node:assert/strict';
import {createProductFixture} from './product-contract-fixture.mjs';
import {documentAnswerHasRefusal} from '../src/lib/document-answer-reading.js';
import {handleMcp} from '../src/lib/mcp-endpoint.js';
import {documentResponseConfidence} from '../src/lib/confidence.js';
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

test('remote finalized document answers hide server badges in text and structured content without rewriting evidence', async () => {
  const parts = [
    'The recorded charge is $120 [1].',
    'Coverage: November 1 through November 13.',
    'Missing or counted twice: 2 statement pages are missing.',
    'Estimates: the missing pages remain unchecked; the source fee is 10% [1].',
    'How to check: compare the original statement [1].',
  ];
  const quote = 'The source asks, "Want to review the original?" [1]';
  for (const profile of ['librarian', 'structured-contributor']) {
    for (const badge of ['Confidence: High (92%)', '> - **Confidence:** **Medium** (**89%**)']) {
      for (const invitation of ['', 'Want to check the original record?']) {
        const body = {
          answer: [...parts, quote, badge, invitation].filter(Boolean).join('\n'),
          answer_contract: { version: 1, kind: 'document', written: true },
          citations: [{ n: 1, title: 'Synthetic statement', source: 'records' }],
          results: [], gaps: [],
          confidence: { percent: 92, band: 'High', basis: ['The statement is partly read.'], missing: ['2 statement pages.'] },
        };
        const original = JSON.stringify(body), confidence = documentResponseConfidence(body);
        let calls = 0;
        const request = new Request('https://fixture.invalid/mcp', { method: 'POST', body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'ask', arguments: { question: 'What does the statement say?' } },
        }) });
        const rpc = await (await handleMcp({}, request, new URL(request.url), {
          grant: { profile }, think: async () => { calls++; return body; },
        })).json();
        assert.equal(calls, 1, 'the real MCP answer decision was reached');
        assert.equal(rpc.result.structuredContent.answer_kind, 'document_reading');
        const rendered = rpc.result.content[0].text;
        assert.equal(rpc.result.structuredContent.answer, rendered);
        assert.equal(documentAnswerHasRefusal(rendered), false, 'presentation cannot turn the supported answer into a refusal');
        for (const part of [...parts, quote]) assert.ok(rendered.includes(part), 'all answer and source evidence survives exactly');
        assert.match(rendered, /Sources:\n\[1\] Synthetic statement/);
        assert.doesNotMatch(rendered.replace(/[*_]/g, ''), /Confidence: (?:High|Medium|Low) \(\d+%\)/);
        if (invitation) assert.ok(rendered.endsWith(invitation), 'the repair invitation stays final');
        assert.deepEqual(rpc.result.structuredContent.confidence, confidence, 'the internal computed score is unchanged');
        assert.equal(JSON.stringify(body), original, 'presentation leaves the input untouched');
      }
    }
  }
});

test('unified hides the rubric only for the signed-in reader and preserves evidence and errors',async t=>{
  t.mock.method(Date,'now',()=>NOW);
  const f=await createProductFixture();
  t.after(()=>f.close());
  const admin={'X-Admin-Key':f.env.ADMIN_KEY};
  const owner=await f.ownerHeaders();
  const saved=await f.post('/api/admin/brain/ingest',{source_type:'records',source_id:'memo',
    title:'Synthetic service memo',content:'Synthetic service cost is USD 42 for December 2026.',
    occurred_at:'2026-12-01',text_source:'native',text_reliable:true,
    metadata:{evidence_lineage:{version:1,kind:'source_record'}}},admin);
  assert.equal(saved.status,200);
  const path='/api/rag/unified', question={q:'Synthetic service memo'};
  const internal=await f.post(path,question,admin), inside=await internal.json();
  assert.equal(internal.status,200);
  assert.ok(Number.isInteger(inside.confidence.percent));
  assert.ok(inside.confidence_text);
  const response=await f.post(path,question,owner), outside=await response.json();
  assert.equal(response.status,200);
  assert.match(response.headers.get('Cache-Control'),/no-store/);
  assert.ok(outside.results.length);
  assert.match(outside.answer,/42.*\nCoverage:.*\nMissing or counted twice:.*\nEstimates:.*\nHow to check:/s);
  assert.equal(outside.answer,inside.answer);
  assert.deepEqual(outside.answer_contract,inside.answer_contract);
  assert.equal(Object.hasOwn(outside,'confidence'),false);
  assert.equal(Object.hasOwn(outside,'confidence_text'),false);
  const invalid=await f.post(path,{},owner);
  assert.equal(invalid.status,400);
  assert.equal((await invalid.json()).error,'Missing q');
});
