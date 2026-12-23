import test from 'node:test';
import assert from 'node:assert/strict';
import {sourceModuleHarness} from '../../test/helpers/source-module-harness.mjs';
import {createProductFixture} from './product-contract-fixture.mjs';
import {hasExplicitCurrentIntent, retrievalTimeWindow} from '../src/lib/query-intent.js';
import {mailQuestion} from '../src/lib/mail-question.js';
import {supplementalRetrievalFilters} from '../src/lib/retrieval-routing.js';
import {RETRIEVAL_CANDIDATE_DEPTH as depth, searchKeyword, search, sourceInventory} from '../src/lib/store-d1.js';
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
  // Receipt order already resolves this question. Ranking and drafting
  // would spend the screening deadline without improving the answer.
  assert.deepEqual([lexical, vectors, drafts], [0, 0, 0]);
  assert.equal(supplementalRetrievalFilters(q).length,0);
  assert.equal(retrievalTimeWindow(q),null);
  assert.equal(questionDateWindow(q,new Date(now)),null);
  assert.ok(dated.results.some(r=>r.source_id==='winner'||r.ref==='winner'));
  assert.equal(hit?.ts,target);
  assert.equal(hit?.title,'Dispatch winner');
  // The whole answer, to the last word. Nothing else may ride along.
  assert.equal(plain.answer, [
    'Your newest saved email in Gmail came in today, Monday, December 21, at 12:00 AM: "Dispatch winner" [1] (sender not saved).',
    "I can't tell if this email was sent to you or by you.",
    'Mail was last loaded today, Monday, December 21, at 2:00 AM. Anything that came in after that is not here yet.',
    'Times are in world time (GMT), because your Brain does not know your time zone yet.',
    '',
    'Coverage: Mail saved in your Brain from Gmail. I read 1 email.',
    "Missing or counted twice: Mail that came in after the last load. Gmail's ads, social and forum mail and spam are not saved here.",
    'Estimates: None. The times come from the mailbox itself.',
    'How to check: Open Gmail and compare the newest emails there.',
  ].join('\n'));
  assert.doesNotMatch(plain.answer,/Confidence:|\b(?:Low|Medium|High)\s*\(\d+%\)/i);
  assert.ok(plain.citations.length>0);
  assert.ok(plain.citations.every(r=>r.source==='inbox'&&r.ref==='winner'&&r.title===hit.title&&r.ts===target),'only the true latest message may be cited');
  assert.ok(plain.answer.includes(hit.title));
  assert.equal(plain.results.length,1);
  assert.equal(plain.citations.length,1);
  assert.ok(reply.answer.startsWith(plain.answer.split('\n')[0]));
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
    // Only the cases outside the receipt plan should run ranked search.
    assert.equal(seen.some(sql=>sql.includes('chunks_fts MATCH')), expected === 0);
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
  // Nothing came in last week, so a second look finds the newest mail there is.
  assert.deepEqual(await run({query:'Show me the latest message in Gmail last week'},2),['next']);
  await run({query:'What is the newest email from an editor in Gmail?'},0);
  await run({query:'Show me the newest email in Gmail from the editor'},0);
  assert.deepEqual(await run({filters:{from:'2026-12-01'}}),['next']);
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
  return {f, post, async ask(question = q) {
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
  assert.match(tie.answer, /tie for newest\. Both came in today, .* at 12:00 AM\./);
  assert.ok(tie.confidence.percent < 90);
  f.raw("UPDATE documents SET deleted_at=1 WHERE source_id='beta'");
  const split = await ask();
  assert.deepEqual(split.citations.map(c => c.ref), [parts[0].source_id]);
  assert.doesNotMatch(split.answer, /\btie\b|\bpart \d/i);
  assert.match(split.answer, /^Your newest saved email in Gmail came in today, .*"Dispatch alpha" \[1\]/);
});

test('unknown receipt times qualify a dated result and never certify undated mail', async t => {
  const {f, ask} = await mailbox(t, [saved, mail('unknown', target, 'Mailbox itinerary.')]);
  f.raw("UPDATE documents SET date_reliable=0 WHERE source_id='unknown'");
  const partial = await ask();
  assert.deepEqual(partial.citations.map(c => c.ref), ['saved']);
  assert.match(partial.answer, /^Your newest saved email in Gmail came in on Saturday, November 21, .*"Dispatch saved" \[1\]/);
  assert.match(partial.answer, /no time I can trust, so one of them could be newer/i);
  assert.ok(partial.confidence.percent < 90);
  f.raw('UPDATE documents SET document_date=NULL, date_reliable=0');
  const unknown = await ask();
  assert.ok(unknown.citations.length > 0);
  assert.match(unknown.answer, /^I can't tell when this mail came in, so I can't say which email is the newest\./);
  assert.match(unknown.answer, /no time I can trust, so one of them could be newer/i);
  assert.doesNotMatch(unknown.answer, /newest saved email/i);
});

test('a failed receipt lookup keeps a safe match without claiming a maximum', async t => {
  const {f, ask} = await mailbox(t, [saved, mail('winner', target, 'Travel news.')]);
  f.control.failOn = /newest stored gmail/;
  const reply = await ask();
  assert.ok(reply.citations.some(c => c.ref === 'saved'));
  assert.match(reply.answer, /^I could not look up your mail by time just now\. Please ask again in a minute\. .*A newer one may exist\./);
  assert.doesNotMatch(reply.answer, /newest saved email/i);
  assert.ok(reply.confidence.percent < 90);
});

test('a withheld newest message cannot make the earlier citation a verified maximum', async t => {
  const {f, ask} = await mailbox(t, [saved, mail('restricted', target, 'Travel news.')]);
  f.raw("UPDATE documents SET title='Passport' WHERE source_id='restricted'");
  const reply = await ask();
  assert.equal(reply.withheld_documents?.count, 1);
  assert.deepEqual(reply.citations.map(c => c.ref), ['saved']);
  assert.doesNotMatch(JSON.stringify(reply), /Passport|Dispatch restricted|December 21/i);
  assert.match(reply.answer, /^Your newest saved email I can read in Gmail came in on Saturday, November 21, .*\n1 newer email is kept private by the safety check\./);
  assert.ok(reply.confidence.percent < 90);
});

test('no eligible body and no authorized reread give distinct, bounded answers', async t => {
  const {f, ask} = await mailbox(t, [saved]);
  f.control.failOn = /WITH authorized AS MATERIALIZED/;
  const unread = await ask();
  assert.ok(f.seen.sql.some(sql => f.control.failOn.test(sql)));
  assert.equal(unread.documents_set_aside, 1);
  assert.equal(unread.citations.length, 0);
  assert.match(unread.answer, /came in on Saturday, November 21, at 12:00 AM, but I can't show it yet\. Its text is not ready\./);
  assert.match(unread.answer, /Please ask again in a few minutes\./);
  assert.doesNotMatch(unread.answer, /Dispatch saved|not found/i);
  f.control.failOn = null;
  f.raw("UPDATE sources SET kind='drive' WHERE name='inbox'");
  const none = await ask();
  assert.equal(none.answer_contract.retrieved_count, 0);
  assert.equal(none.citations.length, 0);
  assert.match(none.answer, /^No email is saved here yet, and I don't see a connected Gmail\./);
  assert.doesNotMatch(none.answer, /Dispatch saved|newest saved email/i);
});

test('a third tied message is disclosed without flooding the answer', async t => {
  const {ask} = await mailbox(t, ['c','b','a'].map(id => mail(id, target, 'Travel news.')));
  const tied = await ask("What's the newest Gmail message?");
  assert.deepEqual(tied.citations.map(c => c.ref), ['a','b']);
  assert.match(tied.answer, /tie for newest\. .* More emails came in at that same time\./);
});

// The Dec 21 Windows update gate asked brain_think the next question with only
// q. Twelve citations came back, the newest dated Dec 9. A Dec 21 message
// was stored, and only the wording that names Gmail found it.
const gateQuestion = 'what is my newest email?';
const dec9 = '2026-12-09T16:20:00.000Z';
const newestAt = /^Your newest saved email (?:in (?:your inbox|Gmail) )?came in today, Monday, December 21, at 12:00 AM: "Dispatch dec21" \[1\]/;
const gateMail = () => [
  mail('dec9', dec9, 'What is my newest email? Newest email digest for the roof.'),
  mail('nov18', '2026-11-18T16:20:00.000Z', 'My newest email plan. Newest email first.'),
  mail('dec21', target, 'Winter itinerary.'),
];

test('newest saved mail survives a screening read timeout during Gmail continuation and vector failure', async t => {
  const {f, post} = await mailbox(t, gateMail());
  const last = '2026-12-05T16:00:00.000Z';
  f.raw('UPDATE sources SET expected_refresh_seconds=86400, last_ingest_at=?, last_complete_sweep_at=?', last, last);
  f.raw(`INSERT INTO sync_runs(run_id,source,lane,started_at,finished_at,walk_complete,metrics_version,docs_added)
    VALUES ('done','inbox','sweep',?,?,1,1,1), ('partial','inbox','incremental',?,?,0,1,0)`,
    Date.parse(last)-6000, Date.parse(last), now-6000, now-1000);
  f.raw(`INSERT INTO source_events(source_name,event,at,detail)
    VALUES ('inbox','ingest',?,'progress; more_history=1; withheld_for_secrets=0 run_id=partial')`, new Date(now-1000).toISOString());
  const [source] = (await sourceInventory(f.env)).rows;
  assert.equal(source.freshness.continuation, 'catching_up');
  assert.equal(source.receipt.last_successful_run_at, last);
  f.control.vectorQueryFails = true;
  const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
  const {result:run} = harness({PROFILE:'owner-assistant', call:(path, {body}) => post(path.slice(5), body)}, 'runTool');
  const ask = (question = gateQuestion) => run('brain_think', {q:question});
  // Exercise the vector failure on a ranked control. Receipt comparisons
  // skip that query and can report only the index readiness check.
  assert.equal((await ask('Find email about the roof')).degraded_reason, 'vector-query-failed');
  const checkNewest = reply => {
    assert.equal(reply.degraded_reason, 'projection-incomplete');
    assert.deepEqual(reply.citations.map(c => [c.ref, c.ts]), [['dec21', target]]);
    assert.match(reply.answer, newestAt);
  };
  const control = await ask();
  checkNewest(control);
  assert.ok(control.gaps.some(gap => gap.type === 'history_unproven'));

  // Fail the first authorized read of each candidate. The independent
  // coverage check stays unavailable even when a second read can succeed.
  const failReads = (error, persistent = false) => {
    const attempts = [];
    f.control.failOn = {test(sql) {
      if (sql.includes('WITH authorized AS MATERIALIZED')) {
        const [id] = f.seen.binds.at(-1);
        const first = !attempts.includes(id);
        attempts.push(id);
        if (first || persistent) throw new Error(error);
      }
      return sql.includes('SELECT s.name, s.kind, s.zone, s.status');
    }};
    return attempts;
  };
  for (const [question, error] of [[gateQuestion, 'D1_TIMEOUT'], [q, 'NetworkError']]) {
    const attempts = failReads(error);
    const reply = await ask(question);
    assert.ok(reply.gaps.some(gap => gap.type === 'coverage_unavailable'));
    const {read_count, retrieved_count} = reply.answer_contract;
    assert.equal(read_count, 1, `read ${read_count}/${retrieved_count}, gaps ${reply.gaps.map(gap => gap.type)}`);
    checkNewest(reply);
    assert.deepEqual(attempts, ['inbox:dec21', 'inbox:dec21']);
  }
  const attempts = failReads('D1_TIMEOUT', true);
  const blocked = await ask();
  assert.deepEqual(attempts, ['inbox:dec21', 'inbox:dec21', 'inbox:dec9', 'inbox:nov18']);
  assert.equal(blocked.documents_set_aside, 3);
  assert.equal(blocked.citations.length, 0);
  for (const type of ['sensitive_screening_incomplete', 'gmail_receipt_withheld', 'coverage_unavailable'])
    assert.ok(blocked.gaps.some(gap => gap.type === type), type);
  assert.doesNotMatch(JSON.stringify(blocked), /Dispatch/i);
  assert.match(blocked.answer, /^Your newest saved email came in today, Monday, December 21, at 12:00 AM, but I can't show it yet\. Its text is not ready\./);
});

test('the plain owner question sent with only q cites the newest stored message', async t => {
  const {post, ask} = await mailbox(t, gateMail());
  const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
  const sent = [];
  const {result:run} = harness({PROFILE:'owner-assistant', call:async (path, {body}) => {
    sent.push([path, body]);
    return post(path.slice(5), body);
  }}, 'runTool');
  const reply = await run('brain_think', {q:gateQuestion});
  assert.deepEqual(sent.map(([path, body]) => [path, body.q]), [['/api/rag/think', gateQuestion]]);
  assert.ok(sent.every(([, body]) => !body.source && !body.from && !body.to));
  assert.deepEqual(reply.citations.map(c => [c.ref, c.ts]), [['dec21', target]]);
  assert.match(reply.answer, newestAt);
  assert.doesNotMatch(reply.answer, /Dispatch (?:dec9|nov18)/);
  // "last" carries no current-intent word, and the answer is the same receipt.
  for (const question of ['What was the last email I got?', 'show me the most recent message in my inbox', "What's my latest e-mail?"]) {
    const body = await ask(question);
    assert.deepEqual(body.citations.map(c => [c.ref, c.ts]), [['dec21', target]], question);
    assert.match(body.answer, newestAt, question);
  }
});

test('an empty delivery comparison cannot fall back to a sent copy or a file about email', async t => {
  const outgoing = mail('outgoing',target,'Newest email I sent.');
  outgoing.metadata.labels = ['SENT'];
  const {f,post} = await mailbox(t,[outgoing]);
  f.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('files','drive','ready','2026-01-01')");
  const file = mail('file',old,'What is my newest email? Newest email guide.','files');
  file.date_source = 'provider';
  file.metadata = {category:'files',evidence_lineage:{version:1,kind:'source_record'}};
  assert.equal((await post('admin/brain/ingest/batch',{docs:[file]})).results[0].status,'created');
  for (const path of ['rag/think','rag/unified']) {
    const reply = await post(path,{q:gateQuestion});
    assert.deepEqual(reply.results,[]);
    assert.doesNotMatch(JSON.stringify(reply),/Dispatch file|Dispatch outgoing/);
  }
});

test('the default search tool and think use the same screened incoming receipt', async t => {
  const docs = [...gateMail(),mail('outgoing','2026-12-21T01:00:00Z','Newest email sent.'),
    mail('private','2026-12-21T00:30:00Z','Passport')];
  for (const d of docs) d.metadata.labels = [d.source_id === 'outgoing' ? 'SENT' : 'INBOX'];
  const {f,post} = await mailbox(t,docs);
  const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
  const {result:run} = harness({PROFILE:'owner-assistant', call:(path,{body})=>post(path.slice(5),body)},'runTool');
  for (const name of ['brain_search','brain_think']) {
    const start = f.seen.sql.length;
    const reply = await run(name,{q:gateQuestion,...(name==='brain_search'?{sort:'newest'}:{})});
    if (name==='brain_search') assert.equal(reply.newest_record?.id,'inbox:dec21');
    assert.deepEqual(reply.citations.map(c=>c.ref),['dec21']);
    assert.match(reply.answer,/^Your newest saved email I can read came in today, .* at 12:00 AM: "Dispatch dec21" \[1\]/);
    assert.match(reply.answer,/1 newer email is kept private by the safety check\./);
    assert.doesNotMatch(JSON.stringify(reply),/outgoing|Dispatch private|Passport|00:30:00|12:30 AM/);
    assert.equal(f.seen.sql.slice(start).some(sql=>sql.includes('chunks_fts MATCH')),false);
  }
});

const plainPositive = [
  gateQuestion,
  'what are my newest emails',
  'do I have any new email',
  "What's my latest email?",
  'what is my most recent email',
  'Show me my newest e-mail.',
  'show me the latest email',
  'newest email',
  'my latest mail',
  'What is the last email I got?',
  'last email I got',
  'What was the last email I received?',
  'What is the newest message in my inbox?',
  'show me the most recent message in my inbox',
  'find my newest email',
  "What's the latest email in my inbox?",
  'what is the most recent email I have received?',
  'What’s the last email I’ve gotten?',
  'Can you show me my newest email?',
  'show me my latest email, please',
  'What is my newest email? Cite the message by subject and date.',
  'what is my newest email about?',
];
const gmailPositive = [
  'What is the newest email in my Gmail? Cite the message by subject and date.',
  q,
  'What is the most recent email in my Gmail?',
  "What's the newest Gmail message?",
  'Show me the latest message in Gmail',
];
// A topic or a different record keeps ordinary retrieval.
const negative = [
  'emails about the roof invoice',
  'newest emails about the roof invoice today',
  'how much did I spend today',
  'latest email from a vendor about a payment',
  'newest email from Copperline about the roof',
  'What is the newest email from Copperline about the roof in Gmail?',
  'what is the newest invoice',
  'newest file in my Drive',
  'email me the newest report',
  'who emailed me about the lease',
  'what did my newest bank statement say',
  'is my email connected',
  'when did my Gmail last update',
  'newest emails about taxes',
  'what is my newest message?',
  'what is my newest text message',
  'what is my newest voicemail',
  'what is my latest email address?',
  'last email I sent',
  'what was my last email to the landlord',
  'what is the oldest email in my inbox',
  'latest mail merge template',
  'the last message in my inbox from the bank',
  'Show me the latest message in Gmail about a field trip',
];

test('phrase table: plain newest-mail wording joins the Gmail wording, and nothing else does', async t => {
  assert.ok(plainPositive.length + gmailPositive.length >= 15 && negative.length >= 20);
  for (const phrase of plainPositive) assert.equal(mailQuestion(phrase, {now})?.provider, null, phrase);
  for (const phrase of gmailPositive) assert.equal(mailQuestion(phrase, {now})?.provider, 'gmail', phrase);
  for (const phrase of negative) assert.equal(mailQuestion(phrase, {now}), null, phrase);
  // The same table through the store: one list by time per positive phrase and
  // no mailbox statement at all for a negative one.
  const {f} = await mailbox(t, gateMail());
  const statements = async query => {
    const start = f.seen.sql.length;
    const result = await search(f.env, {query, boundThinkText:true});
    const seen = f.seen.sql.slice(start);
    return {refs:result.results.map(r => r.source_id), claimed:Boolean(result.newestGmail),
      receipt:seen.filter(sql => sql.includes('/* newest stored gmail */')).length};
  };
  for (const phrase of plainPositive) {
    assert.deepEqual(await statements(phrase), {refs:phrase.endsWith('emails') ? ['dec21','dec9','nov18'] : ['dec21'], claimed:true, receipt:1}, phrase);
  }
  for (const phrase of gmailPositive) {
    assert.deepEqual(await statements(phrase), {refs:['dec21'], claimed:true, receipt:1}, phrase);
  }
  for (const phrase of negative) {
    const seen = await statements(phrase);
    assert.deepEqual([seen.claimed, seen.receipt], [false, 0], phrase);
  }
});

test('plain wording reads every mailbox in reach, and Gmail wording reads Gmail alone', async t => {
  const {f, post} = await mailbox(t, gateMail());
  const run = async (query, overrides = {}) => {
    const start = f.seen.sql.length;
    const result = await search(f.env, {query, boundThinkText:true, ...overrides});
    return {refs:result.results.map(r => r.source_id), status:result.newestGmail ?? null,
      receipt:f.seen.sql.slice(start).filter(sql => sql.includes('/* newest stored gmail */')).length};
  };
  const claims = async (query, overrides) => {
    const seen = await run(query, overrides);
    return [seen.status ? seen.refs : null, seen.receipt];
  };
  const named = 'What is the newest email in my Gmail?';
  assert.deepEqual(await claims(gateQuestion), [['dec21'], 1]);

  // Files from the same provider are not mail.
  f.raw("INSERT INTO sources(name,kind,status,created_at,zone) VALUES ('work','microsoft','ready','2026-01-01','work')");
  const stored = await post('admin/brain/ingest/batch', {docs:[{...mail('budget', '2026-12-21T01:00:00.000Z', 'Newest email budget workbook.', 'work'),
    date_source:'provider', metadata:{category:'work', evidence_lineage:{version:1, kind:'source_record'}}}]});
  assert.deepEqual(stored.results.map(d => d.status), ['created']);
  assert.deepEqual(await claims(gateQuestion), [['dec21'], 1]);

  // A newer Outlook message is saved. That one is the newest email, and no
  // Gmail message may be called so.
  f.raw("UPDATE documents SET source_id='outlook:message:budget' WHERE source='work'");
  assert.deepEqual(await claims(gateQuestion), [['outlook:message:budget'], 1]);
  assert.deepEqual(await claims('last email I got'), [['outlook:message:budget'], 1]);
  const mixed = await post('rag/think', {q:gateQuestion});
  assert.match(mixed.answer, /^Your newest saved email came in today, Monday, December 21, at 1:00 AM: "Dispatch budget" \[1\]/);
  assert.deepEqual(mixed.citations.map(c => c.ref), ['outlook:message:budget']);
  // Naming Gmail still asks about Gmail alone, as before.
  assert.deepEqual(await claims(named), [['dec21'], 1]);
  // The reader's own limits decide what is in reach.
  f.raw("UPDATE sources SET zone='mail' WHERE name='inbox'");
  assert.deepEqual(await claims(gateQuestion, {scope:{all:false, zones:['mail']}}), [['dec21'], 1]);
  assert.deepEqual(await claims(gateQuestion, {filters:{source:'inbox'}}), [['dec21'], 1]);
  assert.deepEqual(await claims(gateQuestion, {filters:{source:'work'}}), [['outlook:message:budget'], 1]);
  assert.deepEqual(await claims(gateQuestion, {access:{kind:'grant', entitySlug:'fixture', grantId:'missing'}}), [[], 1]);
  f.raw("UPDATE documents SET deleted_at=1 WHERE source='work'");
  assert.deepEqual(await claims(gateQuestion), [['dec21'], 1]);

  // An IMAP account is another mailbox, once its mail is really mail.
  f.raw("UPDATE documents SET deleted_at=NULL, source_id='budget' WHERE source='work'");
  f.raw("UPDATE sources SET kind='imap' WHERE name='work'");
  assert.deepEqual(await claims(gateQuestion), [['dec21'], 1]);
  f.raw("UPDATE documents SET date_source='imap_internaldate', meta=json_set(meta,'$.extracted_as','imap','$.folder','INBOX') WHERE source='work'");
  assert.deepEqual(await claims(gateQuestion), [['budget'], 1]);
  f.raw("UPDATE sources SET kind='drive' WHERE name='work'");
  assert.deepEqual(await claims(gateQuestion), [['dec21'], 1]);

  // A list that fails twice proves nothing, so no wording claims anything.
  f.control.failOn = /newest stored gmail/;
  for (const question of [gateQuestion, named]) {
    const failed = await run(question);
    assert.deepEqual([failed.status, failed.receipt], [{failed:true}, 2], question);
  }
  f.control.failOn = null;

  // With no mail at all, both say so instead of falling back to files.
  f.raw("UPDATE sources SET kind='drive' WHERE name='inbox'");
  assert.deepEqual(await claims(gateQuestion), [[], 1]);
  assert.deepEqual(await claims(named), [[], 1]);
  // An explicit date narrows the list. The bounded keyword plan stays separate.
  f.raw("UPDATE sources SET kind='gmail' WHERE name='inbox'");
  assert.deepEqual(await claims(gateQuestion, {filters:{from:'2026-12-01'}}), [['dec21'], 1]);
  assert.deepEqual(await claims(gateQuestion, {boundThinkText:false}), [null, 0]);
  assert.deepEqual(await claims(gateQuestion, {readPlan:'bounded_keyword'}), [null, 0]);
});

test('desktop search resolves all three mail aliases within the saved Gmail source', async t=>{
  const {f,post}=await mailbox(t,gateMail());
  const harness=await sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));
  const {result:run}=harness({PROFILE:'owner-assistant',call:(path,{body})=>post(path.slice(5),body)},'runTool');
  for(const source of ['email','gmail','mail']){
    const start=f.seen.sql.length;
    const reply=await run('brain_search',{q:'newest email',source,sort:'newest'});
    assert.ok(f.seen.sql.slice(start).some(sql=>sql.includes('newest stored gmail')),source);
    assert.deepEqual(reply.citations.map(c=>c.ref),['dec21'],source);
    assert.equal(reply.newest_record?.id,'inbox:dec21');
    assert.match(reply.answer,newestAt);
  }
});
