
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {createProductFixture} from '../../../../worker/test/product-contract-fixture.mjs';

const load = createRequire(import.meta.url);
const baseTree=process.env.INSTCAND2_BASELINE;
const checkerPath='machine-prep/setup-exe/visual/source/setup-exe/setup-test-owner.js';
const current=load('../source/setup-exe/setup-test-owner.js');
const {observe}=await import('../source/setup-exe/setup-test-observe.mjs');

test('correlate the real Worker owner answer with a private assessment and keep citation checks',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-12-03T12:00:00Z'));
  const fixture=await createProductFixture();
  t.after(()=>fixture.close());
  const marker = 'setup-journey-11111111111111111111111111111111';
  const question = 'What is the invoice amount in ' + marker + '?';
  const clause = 'Invoice amount: USD 731.29.';
  const text = '# Setup journey invoice\n' + marker + '\n' + clause + ' Synthetic test record only.\n';
  const admin = {'X-Admin-Key':fixture.env.ADMIN_KEY};
  const ingested = await fixture.post('/api/admin/brain/ingest',{
    source_type:'documents', source_id:'memo', title:'journey-invoice.md', content:text,
    occurred_at:'2026-12-01',text_source:'native',text_reliable:true,
    metadata:{evidence_lineage:{version:1,kind:'source_record'}}
  },admin);
  assert.equal(ingested.status,200);
  const response = await fixture.post('/api/rag/think',{q:question},{
    ...await fixture.ownerHeaders(),Origin:'https://brain.invalid'});
  assert.equal(response.status,200);
  const body = await response.json();
  assert.ok(body.citations.length > 0);
  assert.equal(Object.hasOwn(body,'confidence'),false);
  assert.equal(Object.hasOwn(body,'confidence_text'),false);
  assert.doesNotMatch(body.answer,/\b(?:High|Medium|Low) confidence\b|Confidence:/i);
  const citation=body.citations[0];
  const sourceId=citation.source+':'+citation.ref;
  const fetched=await fixture.post('/api/admin/brain/document-read',{id:sourceId},admin);
  assert.equal(fetched.status,200);
  const stored=await fetched.json();
  assert.ok(stored.text.includes(clause));
  const record={text:stored.text,clause,synthetic:true,onlyMinor:73129};
  if(baseTree) {
    const base=load(resolve(baseTree,checkerPath));
    assert.throws(()=>base.answerCheck(body,sourceId,73129,record),/answer-internal-assessment/);
    t.diagnostic('RED on c0c834b3: HTTP 200 owner response with a citation reaches answer-internal-assessment');
  }
  const manifestPath=resolve('synthetic','brain.manifest.json');
  const accountId='1'.repeat(32);
  const input={brainPath:resolve('synthetic','package','brain.mjs'),manifestPath,hostname:'brain.invalid',accountId,
    slug:'fixture',action:'answer-assessment',
    assessment:{question,digest:createHash('sha256').update(current.answerIdentity(body)).digest('base64url')}};
  const manifest=JSON.stringify({brain:{domain:'brain.invalid'},infrastructure:{cloudflare:{account_id:accountId}},
    client:{slug:'fixture'}});
  let reads=0,changeAssessment=()=>{};
  const deps={read:()=>Buffer.from(manifest),runtime:{resolveAdminKey(path, options){
    assert.equal(path,manifestPath);
    assert.deepEqual(options,{ignoreEnvironment:true});
    return fixture.env.ADMIN_KEY;
  }},async fetch(url,options) {
    reads++;
    assert.equal(url.href,'https://brain.invalid/api/rag/think');
    assert.equal(options.redirect,'error');
    assert.equal(options.headers['X-Admin-Key'],fixture.env.ADMIN_KEY);
    const internal=await fixture.post(url.pathname,JSON.parse(options.body),options.headers);
    assert.equal(internal.status,200);
    const privateBody=await internal.json();
    assert.ok(Number.isInteger(privateBody.confidence.percent));
    changeAssessment(privateBody);
    return Response.json(privateBody);
  }};
  assert.equal(current.answerCheck(body,sourceId,73129,record).status,'PASS');
  assert.deepEqual(await observe(input,deps),{assessed:true,missingDisclosed:true});
  t.diagnostic('GREEN: owner answer and citations pass with a separately read private rubric');
  const wrongCitation={...body,citations:[{...citation,ref:'different'}]};
  for (const answer of [wrongCitation,{...body,answer:body.answer+'\nDifferent answer.'}]) {
    const digest=createHash('sha256').update(current.answerIdentity(answer)).digest('base64url');
    assert.deepEqual(await observe({...input,assessment:{question,digest}},deps),{assessed:false});
  }
  assert.throws(()=>current.answerCheck({...body,answer:body.answer.replace(/\[\d+\]/u,'')},sourceId,73129,record),
    /answer-citation/);
  assert.throws(()=>current.answerCheck({...body,citations:[]},sourceId,73129,record), /answer-source/);
  assert.throws(()=>current.answerCheck({...body,confidence:{}},sourceId,73129,record),/answer-confidence-visible/);
  changeAssessment=privateBody=>{privateBody.confidence.percent=70;privateBody.confidence.missing=['Undisclosed synthetic gap.'];};
  assert.deepEqual(await observe(input,deps),{assessed:true,missingDisclosed:false});
  changeAssessment=privateBody=>{delete privateBody.confidence;};
  assert.deepEqual(await observe(input,deps),{assessed:false});
  assert.equal(reads,5);
  t.diagnostic('PASS: binding drift, missing citations, exposed confidence and undisclosed gaps are rejected');
});
