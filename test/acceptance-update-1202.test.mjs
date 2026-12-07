import { PREVIOUS_VERSION } from './helpers/package-version.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runProfile, questions } from './fixtures/update-acceptance-1202.mjs';

const retrievalRows = summary=>summary.results.filter(r=>r.name.startsWith('probe: ')||['semantic retrieval is active','think uses semantic retrieval','probe coverage'].includes(r.name));
test('the 15-probe, 11-empty update profile softens only measured transient retrieval failures',async()=>{
  const strict=await runProfile();
  const update=await runProfile({update:true});
  assert.equal(strict.calls.filter(c=>c.path==='/api/rag/unified'&&questions.includes(c.q)).length,15);
  assert.equal(strict.summary.results.filter(r=>r.name.startsWith('probe: ')&&r.status==='fail').length,11);
  assert.equal(strict.summary.passed,false);
  assert.equal(update.summary.passed,true);
  assert.equal(retrievalRows(update.summary).filter(r=>r.status==='warn'&&r.downgraded).length,13);
  for(const name of ['health responds','corpus is not empty','think returns an answer','answer citation discipline','gap analysis present'])
    assert.equal(update.summary.results.find(r=>r.name===name)?.status,'pass',name+' really passed');
  assert.equal(update.summary.firstFailedTier,null);
  assert.equal(update.suite.summary().counts.fail,0,'summary projection is repeatable');
});
for(const reason of ['bounded-keyword-recovery-failed','projection-catching-up','projection-incomplete','vector-query-failed']) {
  test(`update allows exactly the measured transient reason ${reason}`,async()=>{
    const {summary,calls}=await runProfile({update:true,reason});
    assert.ok(calls.some(c=>c.path==='/api/rag/think'),'document answer path reached');
    assert.equal(summary.passed,true);
    assert.equal(summary.results.find(r=>r.name==='think uses semantic retrieval')?.diagnostic?.reason_code,reason);
  });
}
for(const [label,options,hardRow] of [
  ['raw captured readiness failure',{ready:false},'semantic index is query-ready'],
  ['bad health',{healthStatus:503},'health responds'],
  ['malformed answer contract',{answerEdit:p=>({...p,answer_contract:{kind:'document',rung:4}})},'think response contract'],
  ['missing gaps',{answerEdit:p=>({...p,gaps:undefined})},'think response contract'],
  ['missing citation on a factual claim',{answerEdit:p=>({...p,answer:'The vendor renews tomorrow.',answer_contract:undefined})},'think response contract'],
  ['legacy refusal instead of the required owner answer',{answerEdit:()=>({mode:'think',answer:'The documents do not answer the question.',results:[],citations:[],gaps:[],model:'fixture-model',evidence_gate:{supported:false,complete:false,evidence:[]},degraded:'bounded-keyword',degraded_reason:'bounded-keyword-recovery-failed'})},'think response contract'],
  ['legacy refusal even when every search is healthy',{healthyRetrieval:true,answerEdit:()=>({mode:'think',answer:'The documents do not answer the question.',results:[],citations:[],gaps:[],model:'fixture-model',evidence_gate:{supported:false,complete:false,evidence:[]}})},'think response contract'],
  ['non-200 answer',{answerStatus:503},'think endpoint'],
  ['other 2xx answer',{answerStatus:201},'think endpoint'],
  ['both search paths failing',{reason:'keyword-and-vector-query-failed',token:'retrieval'},'semantic retrieval is active'],
  ['unknown worker reason',{reason:'synthetic-unknown-reason'},'semantic retrieval is active'],
  ['no worker reason',{reason:' '},'semantic retrieval is active'],
  ['failed search HTTP',{searchStatus:503},'semantic retrieval is active'],
])test(`update never masks ${label}`,async()=>{
  const {summary,calls}=await runProfile({update:true,...options});
  assert.ok(calls.some(c=>c.path==='/api/admin/brain/documents')||label==='bad health','decision path reached');
  assert.equal(summary.passed,false);
  assert.ok(summary.results.some(r=>r.name===hardRow&&r.status==='fail'),hardRow+' remains a hard failure');
  assert.equal(retrievalRows(summary).some(r=>r.downgraded),false,'no partial softening of an unsafe run');
});

test('verified empty corpus stays a calm warning in update mode and is never a transient downgrade',async()=>{
  const {summary}=await runProfile({update:true,empty:true});
  const row=summary.results.find(r=>r.name==='corpus is not empty');
  assert.notEqual(row?.status,'pass');
  assert.notEqual(row?.downgraded,true,'empty corpus is not softened by the transient retrieval policy');
});

test(`update mode never reports success when zero of the saved questions return a source (${PREVIOUS_VERSION} review)`, async () => {
  const fx = await import('./fixtures/update-acceptance-1202.mjs');
  const { Acceptance } = await import('../acceptance.mjs');
  const { fetchImpl } = fx.profileFetch({});
  const zero = async (url, init = {}) => {
    if (new URL(url).pathname === '/api/rag/unified' && new Headers(init.headers).get('X-Admin-Key') === fx.KEY)
      return Response.json({ results: [], degraded: 'bounded-keyword', degraded_reason: 'bounded-keyword-recovery-failed', status: 'coverage_incomplete' });
    return fetchImpl(url, init);
  };
  const suite = new Acceptance({ base: 'https://brain.example.invalid', adminKey: fx.KEY, expectVersion: fx.VERSION,
    manifest: { brain: { version: fx.VERSION }, infrastructure: { cloudflare: { storage: 'd1' } }, safety: { daily_llm_spend_cap_usd: 1 } },
    fetchImpl: zero, retrievalRetry: { attempts: 0 }, transientRetrievalAsWarnings: true });
  const summary = await suite.run({ probes: fx.questions, installState: { schema_version: 75, gate_version: 4, product_version: fx.VERSION } });
  assert.equal(summary.passed, false, 'zero of N sources is a hard failure, never a warning');
  assert.equal(summary.results.find(r => r.name === 'probe coverage')?.downgraded, undefined);
});

for(const [label,edit,warning] of [
  ['small measured catchup',r=>r,true],
  ['excessive pending work',r=>({...r,pending:501}),false],
  ['large vector deficit',r=>({...r,actual_vectors:1_900_000}),false],
  ['missing query readiness',r=>({...r,query_ready:false}),false],
  ['bootstrap',r=>({...r,projection_status:'bootstrap_required'}),false],
  ['stale queue',r=>({...r,oldest_queued_at:Date.parse('2026-12-03T19:00:00Z')}),false],
])test(`update readiness warning requires ${label}`,async t=>{
  const {Acceptance}=await import('../acceptance.mjs');
  const {profileFetch,VERSION,KEY,questions}=await import('./fixtures/update-acceptance-1202.mjs');
  const now=Date.parse('2026-12-05T19:00:00Z');t.mock.method(Date,'now',()=>now);
  const f=profileFetch({healthyRetrieval:true});let inventories=0;
  const fetchImpl=async(url,init)=>{
    const response=await f.fetchImpl(url,init);
    if(new URL(url).pathname!=='/api/admin/brain/documents')return response;
    inventories++;
    const payload=await response.json();
    payload.vector_readiness=edit({ready:false,query_ready:true,expected_vectors:1_905_411,actual_vectors:1_905_411,
      pending:2,submitted:0,reason:'vector_work_queued',projection_status:'pending',oldest_queued_at:now-1000});
    return Response.json(payload);
  };
  const suite=new Acceptance({base:'https://brain.example.invalid',adminKey:KEY,expectVersion:VERSION,
    manifest:{brain:{version:VERSION},infrastructure:{cloudflare:{storage:'d1'}},safety:{daily_llm_spend_cap_usd:1}},
    fetchImpl,retrievalRetry:{attempts:0},transientRetrievalAsWarnings:true});
  const summary=await suite.run({probes:questions,installState:{schema_version:95,gate_version:4,product_version:VERSION}});
  assert.ok(inventories>0,'readiness decision reached');
  assert.equal(summary.results.find(row=>row.name==='semantic index is query-ready')?.status,warning?'warn':'fail');
  if(warning) {
    const strict=new Acceptance({base:'https://brain.example.invalid',adminKey:KEY,expectVersion:VERSION,
      manifest:{brain:{version:VERSION},infrastructure:{cloudflare:{storage:'d1'}},safety:{daily_llm_spend_cap_usd:1}},
      fetchImpl,retrievalRetry:{attempts:0}});
    const exact=await strict.run({probes:questions,installState:{schema_version:95,gate_version:4,product_version:VERSION}});
    assert.equal(exact.results.find(row=>row.name==='semantic index is query-ready')?.status,'fail');
    assert.equal(exact.passed,false,'exact standalone acceptance still requires full readiness');
  }
});
