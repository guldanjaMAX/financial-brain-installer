import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceModuleHarness} from '../../test/helpers/source-module-harness.mjs';
import {createProductFixture} from './product-contract-fixture.mjs';
import {assertDocumentAnswer} from './helpers/document-answer-contract.mjs';
import {hasExplicitCurrentIntent, retrievalTimeWindow} from '../src/lib/query-intent.js';
import {supplementalRetrievalFilters} from '../src/lib/retrieval-routing.js';
import {RETRIEVAL_CANDIDATE_DEPTH as depth, searchKeyword, search} from '../src/lib/store-d1.js';
import {questionDateWindow} from '../../components/brain-think-date.mjs';
import {splitOversized} from '../../ingest/envelope-batching.mjs';

const q='Show me the newest email in Gmail. Cite the message by subject and date.';
const now=Date.parse('2026-12-21T02:00:00Z');
const target='2026-12-21T00:00:18.000Z';
const old='2026-11-21T00:00:18.000Z';
const mail=(id,date,content,source='inbox')=>({source_type:source,source_id:id,title:'Dispatch '+id,content:'Subject: Dispatch '+id+'\n'+content,
  occurred_at:date,date_source:'gmail_internal',date_reliable:true,text_source:'native',text_reliable:true,
  metadata:{category:source,extracted_as:'gmail',evidence_lineage:{version:1,kind:'source_record'}}});
test('unfiltered newest Gmail question cites the newest stored message outside both relevance pools',async t=>{
  t.mock.method(Date,'now',()=>now);
  let network=0,vec=0,drafts=0;
  t.mock.method(globalThis,'fetch',async()=>{network++;throw Error('offline')});
  const f=await createProductFixture({env:{BRAIN_TIMEZONE:'UTC',AI:{async run(model,input){
    if(String(model).includes('bge-'))return {data:[[0.1,0.2,0.3]]};
    if(input.messages?.[0]?.content?.includes('verify a proposed answer'))return {response:{supported:true,complete:true,evidence:[1],reason:'synthetic'}};
    drafts++;
    return {response:'The first indexed record is a dispatch [1].'};
  }}}});
  t.after(()=>f.close());
  const post=async(path,body)=>{
    const response=await f.post('/api/'+path,body,{'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status,200);
    return response.json();
  };
  for (const [source,kind] of [['inbox','gmail'],['storage','drive']]) f.raw("INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds) VALUES (?,?,'ready','2026-01-01',?,?,86400)",source,kind,new Date(now).toISOString(),new Date(now).toISOString());
  const docs=Array.from({length:depth+1},(_,i)=>mail('older'+i,old,'Gmail newest email message subject and date. Dispatch archive '+i));
  docs.push(mail('winner',target,'Email dispatch for the winter itinerary.'),mail('sameDay','2026-12-21T00:00:17.000Z','Itinerary draft.'),
    mail('later','2026-12-21T00:00:19.000Z','Second itinerary.','storage'));
  for(let i=0;i<docs.length;i+=10){
    const batch=docs.slice(i,i+10);
    const body=await post('admin/brain/ingest/batch',{docs:batch});
    assert.deepEqual(body.results.map(r=>r.status),batch.map(()=>'created'));
  }
  f.raw('DELETE FROM vector_outbox');
  const n=f.first('SELECT COUNT(*) AS n FROM chunks').n;
  f.raw("UPDATE install_state SET vector_projection_status='verified',vector_projection_bootstrap_base_count=?,vector_projection_mutation_id=NULL,vector_projection_submitted_at=NULL WHERE id=1",n);
  f.env.VECTORIZE.describe=async()=>({vectorCount:n,processedUpToMutation:null});
  const vectorPage=f.rows("SELECT chunk_uid AS id FROM chunks WHERE doc_uid LIKE 'inbox:older%' ORDER BY id LIMIT ?",depth);
  assert.equal(vectorPage.length,depth);
  f.env.VECTORIZE.query=async()=>{vec++;return {matches:vectorPage}};
  const stored=f.first("SELECT source_id,document_date FROM documents WHERE source='inbox' AND date_reliable=1 ORDER BY document_date DESC LIMIT 1");
  assert.equal(stored.source_id,'winner');
  assert.equal(stored.document_date,Date.parse(target));
  const keyword=await searchKeyword(f.env,q,{limit:depth});
  assert.equal(keyword.length,depth);
  assert.ok(keyword.every(r=>r.source_id.startsWith('older')));
  const harness=await sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));
  const calls=[];
  const {result:run}=harness({PROFILE:'owner-assistant',call:async(path,{body})=>{
    assert.ok(['/api/rag/think','/api/rag/unified'].includes(path));
    const response=await post(path.slice(5),body);
    calls.push({path,response});
    return response;
  }},'runTool');
  const start=f.seen.sql.length;
  const reply=await run('brain_think',{q});
  assert.deepEqual(calls.map(c=>c.path),['/api/rag/think']);
  const plain=calls[0].response;
  const lexical=f.seen.sql.slice(start).filter(sql=>sql.includes('chunks_fts MATCH')).length;
  const vectors=vec;
  const dated=await run('brain_search',{q:'email',source:'inbox',from:'2026-12-21T00:00:00.000Z',to:'2026-12-21T23:59:59.999Z',limit:8});
  assert.deepEqual(calls.map(c=>c.path),['/api/rag/think','/api/rag/unified']);
  const diagnostic=calls[1].response;
  const hit=diagnostic.results.find(r=>r.source_id==='winner');
  assert.equal(network,0);
  assert.ok(lexical>0 && vectors>0 && drafts>0);
  assert.equal(supplementalRetrievalFilters(q).length,0);
  assert.equal(retrievalTimeWindow(q),null);
  assert.equal(questionDateWindow(q,new Date(now)),null);
  assert.ok(dated.results.some(r=>r.source_id==='winner'||r.ref==='winner'));
  assert.equal(hit?.ts,target);
  assert.equal(hit?.title,'Dispatch winner');
  assertDocumentAnswer(plain, {
    expected:'The newest saved message I can verify is "Dispatch winner" [1], received 2026-12-21 00:00:18 UTC.',
    exact:true,
  });
  assert.doesNotMatch(plain.answer,/Confidence:|\b(?:Low|Medium|High)\s*\(\d+%\)/i);
  assert.ok(plain.citations.length>0);
  assert.ok(plain.citations.every(r=>r.source==='inbox'&&r.ref==='winner'&&r.title===hit.title&&r.ts===target),'only the true latest message may be cited');
  assert.ok(plain.answer.includes(hit.title) && plain.answer.includes(target.slice(0,10)));
  assert.equal(plain.results.length,1);
  assert.equal(plain.citations.length,1);
  assert.match(reply.answer,/newest saved message I can verify.*Dispatch winner.*00:00:18 UTC/);
  assert.equal(reply.citations.length,1);
  assert.equal(reply.citations[0].ref,'winner');
  assert.equal(reply.citations[0].ts,target);
  assert.equal(reply.citations[0].title,hit.title);
  assert.doesNotMatch(reply.answer,/Confidence:|\b(?:Low|Medium|High)\s*\(\d+%\)/i);
});

test('newest Gmail lookup obeys source and zone limits and excludes attachment, deleted and unreliable rows',async t=>{
  let network=0;
  t.mock.method(Date,'now',()=>Date.parse('2026-12-21T03:00:00Z'));
  t.mock.method(globalThis,'fetch',async()=>{network++;throw Error('offline')});
  const f=await createProductFixture();
  t.after(()=>f.close());
  for(const source of ['red','blue']) f.raw("INSERT INTO sources(name,kind,status,created_at,zone) VALUES (?,'gmail','ready','2026-01-01',?)",source,source);
  const docs=['normal','next','attachment','deleted','unverified','pending','inactive'].map((id,i)=>({
    source_type:i===1?'blue':'red',source_id:id,title:'Dispatch '+id,content:'Subject: Dispatch '+id+'\nSynthetic field trip '+id+'.',
    date_reliable:true,text_source:'native',text_reliable:true,date_source:'gmail_internal',
    occurred_at:new Date(Date.parse('2026-12-21T00:00:00.000Z')+i*1000).toISOString(),
    metadata:{extracted_as:'gmail',evidence_lineage:{version:1,kind:'source_record'}}
  }));
  const response=await f.post('/api/admin/brain/ingest/batch',{docs},{'X-Admin-Key':f.env.ADMIN_KEY});
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).results.map(d=>d.status),docs.map(()=>'created'));
  f.raw("UPDATE documents SET meta=json_set(meta,'$.extracted_as','gmail_attachment') WHERE source_id='attachment'");
  f.raw("UPDATE documents SET deleted_at=1 WHERE source_id='deleted'");
  f.raw("UPDATE documents SET date_reliable=0 WHERE source_id='unverified'");
  f.raw("UPDATE documents SET content_hash='pending:fixture' WHERE source_id='pending'");
  f.raw("UPDATE documents SET meta=json_set(meta,'$.brain_retained_ingest',1,'$.brain_active_chunk_count',0) WHERE source_id='inactive'");
  const run=async(overrides={},expected=1)=>{
    const start=f.seen.sql.length;
    const result=await search(f.env,{query:'Show me the latest message in Gmail',boundThinkText:true,...overrides});
    const seen=f.seen.sql.slice(start);
    assert.ok(seen.some(sql=>sql.includes('chunks_fts MATCH')));
    assert.equal(seen.filter(sql=>sql.includes('/* newest stored gmail */')).length,expected);
    return result.results.map(r=>r.source_id);
  };
  assert.deepEqual(await run(),['next']);
  assert.deepEqual(await run({filters:{source:'red'}}),['normal']);
  assert.deepEqual(await run({scope:{all:false,zones:['red']}}),['normal']);
  assert.deepEqual(await run({scope:{all:false,zones:[]}}),[]);
  assert.deepEqual(await run({access:{kind:'grant',entitySlug:'fixture',grantId:'missing'}}),[]);
  f.raw("UPDATE documents SET entity_slug='fixture' WHERE source='red'");
  f.raw("INSERT INTO document_access_grants VALUES ('approved','reader','fixture',NULL,1,'owner',NULL,'req','fingerprint')");
  f.raw("INSERT INTO document_access_documents VALUES ('approved','red:normal','fixture',1,NULL)");
  const access = {kind:'grant', entitySlug:'fixture', grantId:'approved'};
  assert.deepEqual(await run({access}), ['normal']);
  f.raw("UPDATE document_access_documents SET revoked_at=2 WHERE grant_id='approved'");
  assert.deepEqual(await run({access}), []);
  assert.deepEqual(await run({filters:{entity_slug:'fixture'}}), ['normal']);
  assert.deepEqual(await run({filters:{source:'blue'},scope:{all:false,zones:['red']}}), []);
  await run({query:'Show me the latest message in Gmail about a field trip'},0);
  await run({query:'Show me the latest message in Gmail last week'},0);
  await run({query:'What is the newest email from an editor in Gmail?'},0);
  await run({query:'Show me the newest email in Gmail from the editor'},0);
  await run({filters:{from:'2026-12-01'}},0);
  await run({boundThinkText:false},0);
  await run({readPlan:'bounded_keyword'},0);
  assert.equal(network,0);
});

test('newest shares current intent with latest, except for anchored history', () => {
  assert.equal(hasExplicitCurrentIntent('Newest email in Gmail'), true);
  assert.equal(hasExplicitCurrentIntent('Newest email in Gmail last week'), false);
});

async function mailbox(t, docs) {
  t.mock.method(Date, 'now', () => now);
  let network = 0;
  t.mock.method(globalThis, 'fetch', async () => { network++; throw Error('offline'); });
  const f = await createProductFixture();
  t.after(() => { f.close(); assert.equal(network, 0); });
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('inbox','gmail','ready','2026-01-01')");
  const post = async (path, body) => {
    const response = await f.post('/api/' + path, body, {'X-Admin-Key':f.env.ADMIN_KEY});
    assert.equal(response.status, 200);
    return response.json();
  };
  const batch = await post('admin/brain/ingest/batch', {docs});
  assert.deepEqual(batch.results.map(d => d.status), docs.map(() => 'created'));
  return {f, async ask(question = q) {
    const start = f.seen.sql.length;
    const body = await post('rag/think', {q:question});
    assert.ok(f.seen.sql.slice(start).some(sql => sql.includes('/* newest stored gmail */')));
    assert.match(body.answer, /.+\n\nCoverage: .+\nMissing or counted twice: .+\nEstimates: .+\nHow to check: .+/s);
    assert.doesNotMatch(body.answer, /Confidence:|\b(?:Low|Medium|High)\s*\(\d+%\)/i);
    return body;
  }};
}

const saved = mail('saved', old, 'Gmail newest email subject and date. Saved itinerary.');

test('split parts count once, same-subject ties survive title collapse in stable order', async t => {
  const parts = splitOversized(mail('alpha', target, 'Travel itinerary. '.repeat(20)), 140);
  assert.ok(parts.length > 2);
  const {f, ask} = await mailbox(t, [...parts, saved, {...mail('beta', target, 'Travel news.'), title:parts[0].title}]);
  const tie = await ask('What is the most recent email in my Gmail?');
  assert.deepEqual(tie.citations.map(c => c.ref), [parts[0].source_id, 'beta']);
  assert.match(tie.answer, /same receipt time|tied/i);
  assert.ok(tie.confidence.percent < 90);
  f.raw("UPDATE documents SET deleted_at=1 WHERE source_id='beta'");
  const split = await ask();
  assert.deepEqual(split.citations.map(c => c.ref), [parts[0].source_id]);
  assert.doesNotMatch(split.answer, /same receipt time|tied/i);
  assert.match(split.answer, /newest saved message I can verify/i);
});

test('unknown receipt times qualify a dated result and never certify undated mail', async t => {
  const {f, ask} = await mailbox(t, [saved, mail('unknown', target, 'Mailbox itinerary.')]);
  f.raw("UPDATE documents SET date_reliable=0 WHERE source_id='unknown'");
  const partial = await ask();
  assert.deepEqual(partial.citations.map(c => c.ref), ['saved']);
  assert.match(partial.answer, /newest saved message I can verify/i);
  assert.match(partial.answer, /missing a reliable receipt time/i);
  assert.ok(partial.confidence.percent < 90);
  f.raw('UPDATE documents SET document_date=NULL, date_reliable=0');
  const unknown = await ask();
  assert.ok(unknown.citations.length > 0);
  assert.match(unknown.answer, /missing a reliable receipt time/i);
  assert.doesNotMatch(unknown.answer, /newest saved message I can verify/i);
});

test('a failed receipt lookup keeps a safe match without claiming a maximum', async t => {
  const {f, ask} = await mailbox(t, [saved, mail('winner', target, 'Travel news.')]);
  f.control.failOn = /newest stored gmail/;
  const reply = await ask();
  assert.ok(reply.citations.some(c => c.ref === 'saved'));
  assert.match(reply.answer, /could not compare.*receipt times/i);
  assert.doesNotMatch(reply.answer, /newest saved message I can verify/i);
  assert.ok(reply.confidence.percent < 90);
});

test('a withheld newest message cannot make the earlier citation a verified maximum', async t => {
  const {f, ask} = await mailbox(t, [saved, mail('restricted', target, 'Travel news.')]);
  f.raw("UPDATE documents SET title='Passport' WHERE source_id='restricted'");
  const reply = await ask();
  assert.equal(reply.withheld_documents?.count, 1);
  assert.deepEqual(reply.citations.map(c => c.ref), ['saved']);
  assert.doesNotMatch(JSON.stringify(reply), /Passport|Dispatch restricted|newest saved message I can verify/i);
  assert.match(reply.answer, /newer.*could not be shown/i);
  assert.ok(reply.confidence.percent < 90);
});

test('no eligible body and no authorized reread give distinct, bounded answers', async t => {
  const {f, ask} = await mailbox(t, [saved]);
  f.control.failOn = /WITH authorized AS MATERIALIZED/;
  const unread = await ask();
  assert.ok(f.seen.sql.some(sql => f.control.failOn.test(sql)));
  assert.equal(unread.documents_set_aside, 1);
  assert.equal(unread.citations.length, 0);
  assert.match(unread.answer, /could not be shown/i);
  assert.doesNotMatch(unread.answer, /Dispatch saved|not found/i);
  f.control.failOn = null;
  f.raw("UPDATE sources SET kind='drive' WHERE name='inbox'");
  const none = await ask();
  assert.equal(none.answer_contract.retrieved_count, 0);
  assert.equal(none.citations.length, 0);
  assert.doesNotMatch(none.answer, /Dispatch saved|newest saved message I can verify/i);
});

test('a third tied message is disclosed without flooding the answer', async t => {
  const {ask} = await mailbox(t, ['c','b','a'].map(id => mail(id, target, 'Travel news.')));
  const tied = await ask("What's the newest Gmail message?");
  assert.deepEqual(tied.citations.map(c => c.ref), ['a','b']);
  assert.match(tied.answer, /more than two messages share the same receipt time/i);
});
