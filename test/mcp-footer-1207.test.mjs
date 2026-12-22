import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from '../worker/test/product-contract-fixture.mjs';
import { finalizeDocumentAnswer } from '../worker/src/lib/document-answer.js';
import { handleMcp } from '../worker/src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';

const localMcp = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
const question = 'What color is the notebook cover?';
const draft = 'The notebook cover is blue [1].';
const clause = 'The notebook cover is blue.';
const NOW = Date.parse('2026-12-07T08:00:00Z');
const row = { n: 1, source: 'records', source_id: 'notebook', ref: 'notebook', title: 'Notebook record',
  snippet: clause, ts: '2026-12-06', date_reliable: true, text_source: 'native', text_reliable: true,
  read_complete: true, lineage: { status: 'known', kind: 'source_record', derived: false } };
const fiveParts = text => {
  assert.match(text, /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s);
  assert.doesNotMatch(text, /Confidence\s*:|\b(?:High|Medium|Low)\s*\(\d+%\)/i);
};

test('both answer-model setups tell the remote host to retain the complete reading and keep scores internal', async () => {
  for (const env of [{}, { ANSWER_MODEL: 'claude-opus-5-5', GATE_MODEL: 'claude-sonnet-5-5' }]) {
    const url = new URL('https://fixture.invalid/mcp');
    const rpc = async method => (await (await handleMcp(env, new Request(url, { method: 'POST', body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method, params: {},
    }) }), url, { grant: { profile: 'librarian' } })).json()).result;
    const initialized = await rpc('initialize');
    const inventory = await rpc('tools/list');
    assert.ok(initialized.serverInfo && inventory.tools.length, 'real protocol metadata decisions reached');
    for (const instructions of [initialized.instructions, inventory.tools.find(tool => tool.name === 'ask').description]) {
      assert.match(instructions, /Carry the finalized answer intact/);
      assert.match(instructions, /Keep confidence labels, percentages and diagnostic details internal/);
      assert.doesNotMatch(instructions, /When ask returns source excerpts, write the short cited answer yourself/);
    }
  }
});
async function surfaces(body, q = question) {
  let localCalls = 0, remoteCalls = 0;
  const localReplies = [];
  const { result } = localMcp({ PROFILE: 'owner-assistant', call: async () => { localCalls++; return body; },
    ok: (_id, reply) => localReplies.push(reply) }, `handle(${JSON.stringify({ id: 1, method: 'tools/call',
      params: { name: 'brain_think', arguments: { q } } })})`);
  await result;
  const url = new URL('https://fixture.invalid/mcp');
  const response = await handleMcp({}, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { question: q } },
  }) }), url, { grant: { profile: 'librarian' }, think: async () => { remoteCalls++; return body; } });
  const remote = (await response.json()).result;
  assert.equal(localCalls, 1, 'local tool reached the Worker result');
  assert.equal(remoteCalls, 1, 'remote tool reached the Worker result');
  assert.notEqual(remote.isError, true);
  assert.notEqual(localReplies[0].isError, true);
  return { local: JSON.parse(localReplies[0].content[0].text), remote,
    text: remote.content[0].text };
}

for (const supported of [true, false]) test(`real Worker ${supported ? 'written' : 'provisional'} answer survives both MCP text sinks intact`, async t => {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const calls = { draft: 0, check: 0 };
  const f = await createProductFixture({ env: { AI: { async run(model, input) {
    if (model.includes('bge-')) return { data: [[0.1, 0.2, 0.3]] };
    if (String(input.messages?.[0]?.content).includes('verify a proposed answer')) {
      calls.check++; return { response: { supported, complete: supported, evidence: [1] } };
    }
    calls.draft++; return { response: draft };
  } } } });
  t.after(() => f.close());
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [{ source_type: row.source,
    source_id: row.source_id, title: row.title, content: clause, occurred_at: row.ts,
    date_source: 'fixture:record_date', date_reliable: true, text_source: 'native', text_reliable: true,
    metadata: { evidence_lineage: { version: 1, kind: 'source_record' } } }] }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal((await saved.json()).results[0].status, 'created');
  const response = await f.post('/api/rag/think', { q: question }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  const body = await response.json();
  assert.ok(calls.draft > 0 && calls.check > 0 && body.results.length > 0, 'real ingest/retrieval/draft/check reached');
  assert.equal(body.evidence_gate.supported, supported);
  assert.equal(body.answer_contract.written === true, supported);
  fiveParts(body.answer);
  const before = JSON.stringify(body);
  const out = await surfaces(body);
  assert.equal(out.local.answer, body.answer, 'local answer includes the entire finalized footer');
  assert.ok(out.text.includes(body.answer), 'remote text includes the entire finalized reading');
  assert.ok(out.remote.structuredContent.answer.includes(body.answer));
  assert.deepEqual(out.local.confidence, body.confidence, 'internal score and every deduction unchanged');
  assert.match(out.text, /Independent verification and a complete search of the relevant source periods\./);
  for (const citation of body.citations) {
    assert.ok(out.text.includes(`[${citation.n}]`) && out.text.includes(citation.title));
  }
  fiveParts(out.local.answer); fiveParts(out.text);
  assert.equal(JSON.stringify(body), before, 'adapters never mutate the Worker reply');
});

for (const kind of ['written', 'attributed']) test(`${kind} finalized answer survives local and remote search results`, async () => {
  const { usedDocs, ...reading } = finalizeDocumentAnswer({ question, docs: [row], approvedDocs: [row],
    draft: kind === 'written' ? draft : '', checks: [{ supported: kind === 'written', complete: kind === 'written' }],
    searchComplete: true, asOf: '2026-12-07' });
  const body = { ...reading, results: [row], citations: usedDocs, gaps: [] };
  let localCalls = 0, remoteCalls = 0;
  const { result } = localMcp({ PROFILE: 'owner-assistant', call: async () => { localCalls++; return body; } },
    `runTool('brain_search', ${JSON.stringify({ q: question })})`);
  const local = await result;
  const url = new URL('https://fixture.invalid/mcp');
  const remote = (await (await handleMcp({}, new Request(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { query: question } },
  }) }), url, { grant: { profile: 'librarian' }, search: async () => { remoteCalls++; return body; } })).json()).result;
  assert.equal(localCalls, 1); assert.equal(remoteCalls, 1);
  for (const out of [local, JSON.parse(remote.content[0].text)]) {
    assert.equal(out.answer, body.answer);
    assert.deepEqual(out.citations, body.citations, 'search carries the finalized citation mapping');
    assert.deepEqual(out.confidence, body.confidence);
    fiveParts(out.answer);
  }
});

test('both adapters keep a rejected wrong figure provisional and below High', async () => {
  const q = 'What capacity does the specification state?';
  const record = { ...row, snippet: 'The pump capacity is 250 mW.' };
  const { usedDocs, ...reading } = finalizeDocumentAnswer({ question: q, docs: [record], approvedDocs: [record],
    draft: 'The pump capacity is 250 MW [1].', checks: [{ supported: true, complete: true, evidence: [1] }],
    sourceClaims: [{ text: 'The pump capacity is 250 MW [1].', evidence: [{ n: 1, quote: record.snippet }] }],
    searchComplete: true, asOf: '2026-12-07' });
  assert.notEqual(reading.answer_contract.written, true, 'wrong-unit decision reached');
  assert.ok(reading.confidence.percent < 90);
  const out = await surfaces({ ...reading, results: [record], citations: usedDocs }, q);
  for (const text of [out.local.answer, out.text]) {
    fiveParts(text); assert.ok(text.includes('250 mW')); assert.doesNotMatch(text, /250 MW/);
    assert.ok(text.includes(reading.answer));
  }
  assert.equal(out.local.confidence.percent, reading.confidence.percent);
});

test('fetch passes source pages and screened five-part readings without rewriting either', async t => {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const f = await createProductFixture();
  t.after(() => f.close());
  const marker = ['-----', 'BEGIN ', 'PRIVATE KEY', '-----'].join('');
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [
    { source_type: 'records', source_id: 'ordinary', title: 'Ordinary record', content: clause },
    { source_type: 'records', source_id: 'screened', title: 'Private record', content: 'Synthetic retained record.' },
  ] }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal((await saved.json()).results.filter(r => r.status === 'created').length, 2);
  // Simulate a retained legacy record: ordinary ingest correctly rejects this marker.
  f.raw("UPDATE chunks SET text=? WHERE doc_uid='records:screened'", marker);
  for (const id of ['records:ordinary', 'records:screened']) {
    const direct = await f.post('/api/admin/brain/document-read', { id }, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(direct.status, 200);
    const expected = await direct.json();
    let calls = 0;
    const { result } = localMcp({ PROFILE: 'owner-assistant', call: async (path, options) => {
      calls++; assert.equal(path, '/api/admin/brain/document-read');
      return (await f.post(path, options.body, { 'X-Admin-Key': f.env.ADMIN_KEY })).json();
    } }, `runTool('brain_fetch', ${JSON.stringify({ id })})`);
    const local = await result;
    const url = new URL('https://fixture.invalid/mcp');
    const remote = (await (await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fetch', arguments: { id } },
    }) }), url, { grant: { profile: 'librarian' } })).json()).result;
    assert.equal(calls, 1, 'local fetch reached document-read');
    assert.notEqual(remote.isError, true);
    const remoteBody = JSON.parse(remote.content[0].text);
    assert.equal(local.text, expected.text); assert.equal(remoteBody.text, expected.text);
    assert.deepEqual(local.confidence, expected.confidence); assert.deepEqual(remoteBody.confidence, expected.confidence);
    if (id.endsWith('screened')) {
      fiveParts(expected.text);
      assert.equal(expected.answer_contract.read_count, 0, 'sensitivity decision reached');
      assert.ok(!JSON.stringify([local, remoteBody]).includes(marker));
    } else assert.equal(expected.text, `[Ordinary record]\n\n${clause}`);
  }
});

for (const tool of ['brain_think', 'brain_search']) test(`${tool} byte compaction keeps the entire finalized reading`, async () => {
  // This is a real finalized reading with a long, authorized source clause.
  // SEARCHCAP-1221: one reply holds at most 20,000 bytes, because Claude Code moves
  // a larger result into a file. The footer is never cut, and the continuation
  // returns the entire reading exactly.
  const longRow = { ...row, snippet: `The notebook record states ${'blue '.repeat(4200)}.` };
  const { usedDocs, ...reading } = finalizeDocumentAnswer({ question, docs: [longRow],
    approvedDocs: [longRow], draft: `${longRow.snippet} [1]`, checks: [{ supported: true, complete: true }],
    searchComplete: true, asOf: '2026-12-07' });
  assert.ok(reading.answer.length > 20000, 'real finalizer produced the long answer');
  fiveParts(reading.answer);
  const body = { ...reading, citations: usedDocs, results: [longRow],
    // Serialized metadata must cause compaction; it cannot stand in for the footer.
    retrieval_coverage: { sources: ['synthetic '.repeat(9000)] } };
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > 64000, 'wire-budget decision reached');
  // Only the first read is injected; the continuation runs the real brain_fetch.
  const replies = [], real = {};
  const { result } = localMcp({ PROFILE: 'owner-assistant', runTool: async (name, args) => name === tool ? body : real.runTool(name, args),
    ok: (_id, reply) => replies.push(reply), replies, real }, `(async () => {
      real.runTool = __original_runTool;
      await handle(${JSON.stringify({ id: 1, method: 'tools/call', params: { name: tool, arguments: { q: question } } })});
      const pages = [];
      for (let next = JSON.parse(replies[0].content[0].text).continuation; next;) {
        await handle({ id: 2, method: 'tools/call', params: { name: next.tool, arguments: next.arguments } });
        pages.push(JSON.parse(replies.at(-1).content[0].text));
        next = pages.at(-1).continuation;
      }
      return pages;
    })()`);
  const pages = await result;
  const output = JSON.parse(replies[0].content[0].text);
  for (const reply of replies) {
    assert.ok(Buffer.byteLength(reply.content[0].text) <= 20000, 'the read cap is retained');
    assert.equal(reply.isError, undefined);
  }
  assert.equal(output.code, undefined, 'a completed authorized reading is still an answer');
  fiveParts(output.answer);
  assert.ok(output.answer.startsWith(reading.answer.slice(0, 2000)), 'the reading opens with its own words');
  assert.match(output.answer, /\[Section excerpt continues/);
  // The long clause makes the source list too large for each page, so it follows the reading.
  assert.equal(pages.map(page => page.text).join(''), reading.answer + '\n\nSources:\n' + JSON.stringify(usedDocs),
    'the continuation never cuts the final answer or footer');
  assert.equal(pages.at(-1).page.complete, true);
  assert.ok(output.confidence.percent <= reading.confidence.percent);
  assert.deepEqual(output.citations.map(c => c.n), usedDocs.map(c => c.n));
});

for (const tool of ['brain_think', 'brain_search']) test(`${tool} oversized multibyte reading stays answered and continues the same snapshot`, async t => {
  t.mock.method(Date, 'now', () => NOW);
  const f = await createProductFixture({ env: { AI: { async run(model, input) {
    if (model.includes('bge-')) return { data: [[0.1,0.2,0.3]] };
    if (String(input.messages?.[0]?.content).includes('verify a proposed answer'))
      return { response: { supported: false, complete: false, evidence: [] } };
    return { response: draft };
  } } } });
  t.after(() => f.close());
  const saved = await f.post('/api/admin/brain/ingest/batch', { docs: [{ source_type:'records',
    source_id:'notebook', title:'Notebook record', content:'The notebook cover is ' + '青'.repeat(11500) + '🟦' + '青'.repeat(11500) + '.',
    occurred_at:'2026-12-06', date_source:'fixture:record_date', date_reliable:true,
    text_source:'native', text_reliable:true, metadata:{ evidence_lineage:{ version:1, kind:'source_record' } }
  }] }, { 'X-Admin-Key':f.env.ADMIN_KEY });
  assert.equal((await saved.json()).results[0].status, 'created');
  const response = await f.post('/api/rag/think', {q:question}, {'X-Admin-Key':f.env.ADMIN_KEY});
  const body = await response.json(), reading = body;
  assert.ok(body.results.length > 0 && body.answer_contract.read_count > 0, 'real retrieved/read records');
  assert.ok(Buffer.byteLength(reading.answer) > 64000, 'irreducible finalized-answer budget reached');
  let calls = 0;
  const replies = [];
  const { result } = localMcp({ PROFILE: 'owner-assistant', call: async () => { calls++; return body; },
    ok: (_id, reply) => replies.push(reply), replies }, `(async () => {
      await handle(${JSON.stringify({ id: 1, method: 'tools/call', params: { name: tool, arguments: { q: question } } })});
      const first = JSON.parse(replies[0].content[0].text);
      if (!first.continuation) return null;
      let next = first.continuation, pages = [];
      while (next) {
        await handle({id: 2, method: 'tools/call', params: {name: next.tool, arguments: next.arguments}});
        const page = JSON.parse(replies.at(-1).content[0].text);
        pages.push(page);
        next = page.continuation;
      }
      return { first, pages };
    })()`);
  // The harness keeps one process/session for the initial read and every fetch.
  // Inject the captured sink as data, not a replacement for runTool or handle.
  const continued = await result;
  assert.equal(calls, 1, 'Worker retrieval actually reached once; continuation never regenerates it');
  assert.ok(continued, 'budget path returned an accepted continuation');
  fiveParts(continued.first.answer);
  assert.match(continued.first.answer, /The notebook cover is/);
  assert.match(continued.first.answer, /\[1\]/);
  assert.match(continued.first.answer, /\d+ more sources\/sections not shown/);
  assert.ok(continued.first.citations.some(c => c.n === 1));
  assert.ok(continued.first.results[0].snippet.length >= (tool === 'brain_think' ? 39 : 1600), 'at least the measured base excerpt survives');
  assert.ok(continued.first.confidence.percent <= reading.confidence.percent);
  assert.equal(continued.pages.map(p => p.text).join(''), reading.answer);
  assert.ok(continued.pages.some(p => p.text.includes('🟦')), 'supplementary Unicode survives continuation');
  assert.equal(continued.pages.at(-1).page.complete, true);
  assert.ok(continued.pages.length >= 2, 'multibyte pagination decision reached');
  for (const reply of replies) {
    assert.notEqual(reply.isError, true);
    assert.ok(Buffer.byteLength(reply.content[0].text, 'utf8') <= 64000);
    assert.doesNotMatch(reply.content[0].text, /MCP_RESULT_TOO_LARGE|\ufffd/);
  }
});

test('an oversized source inventory keeps the direct figure, source mappings and exact continuation', async () => {
  const citations = Array.from({length:60}, (_, i) => ({...row, n:i+1,
    title:'Synthetic source ' + i + '青'.repeat(2000), ref:'record-'+i}));
  const answer = 'The monthly service fee is USD 250 [1].\n\n' +
    citations.slice(1).map(c => `Further record evidence [${c.n}].`).join('\n') +
    '\n\nCoverage: Read the cited synthetic records.\nMissing or counted twice: Present applicability is unverified.\nEstimates: No payment established.\nHow to check: Compare the originals.';
  const body = {answer, citations, results:[row], confidence:{percent:100},
    answer_contract:{version:1,kind:'document',rung:1,read_count:60,retrieved_count:60}};
  let calls = 0;
  const replies = [];
  const {result} = localMcp({PROFILE:'owner-assistant', runTool:async () => {calls++; return body;},
    ok:(_id, reply) => replies.push(reply)}, `handle({id:1,method:'tools/call',params:{name:'brain_think',arguments:{q:'What is the fee?'}}})`);
  await result;
  const first = JSON.parse(replies[0].content[0].text);
  assert.equal(calls,1, 'the oversized inventory reached the actual wire boundary');
  assert.ok(Buffer.byteLength(JSON.stringify(body))>64000);
  assert.ok(Buffer.byteLength(replies[0].content[0].text)<=64000);
  assert.ok(first.answer.startsWith('The monthly service fee is USD 250 [1].'));
  fiveParts(first.answer);
  const cited = [...first.answer.matchAll(/\[(\d+)\]/g)].map(m=>Number(m[1]));
  for (const n of cited) assert.ok(first.citations.some(c=>c.n===n), 'every kept reference retains its mapping');
  assert.ok(first.sources_sections_omitted_count>0);
  assert.ok(first.confidence.percent<90, 'omitted qualifications cannot leave a figure at High');
});

test('a real source identity cannot be mistaken for a finalized-reading continuation', async () => {
  let calls = 0;
  const {result} = localMcp({PROFILE:'owner-assistant', call:async (path, options) => {
    calls++; assert.equal(path,'/api/admin/brain/document-read');
    assert.equal(options.body.id,'finalized-reading:ordinary');
    return {text:'The stored record remains readable.'};
  }}, `runTool('brain_fetch', {id:'finalized-reading:ordinary'})`);
  await assert.doesNotReject(result);
  assert.equal(calls,1,'the real document-read dispatch was reached');
  assert.equal((await result).text,'The stored record remains readable.');
});

test('remote recovery starts with the finalized reading and leaves its invitation last', async t => {
  t.mock.method(Date, 'now', () => NOW);
  const rows = Array.from({length:12}, (_, i) => ({ ...row, n:i+1, ref:'record-'+i,
    source_id:'record-'+i, title:'Service record '+(i+1),
    snippet:'The monthly service fee for November 2026 is USD 250.' }));
  const { text, remote } = await surfaces({ answer:null, answer_error:'unavailable', results:rows,
    citations:[], gaps:[] }, 'What fee does the signed service contract state for November 2026?');
  const finalized = remote.structuredContent.answer;
  assert.equal(finalized, text);
  assert.ok(text.startsWith('The retrieved records provide dated statements below; which statement applies to this question remains unverified.'), 'finalized direct reading starts the reply');
  assert.ok(text.indexOf('USD 250') < text.indexOf('Sources:'), 'figure precedes source inventory');
  assert.match(text.split('\n').at(-1), /(?:Would you|Want me|Want to|Next action:)/);
  fiveParts(text);
});

for (const name of ['ask','search']) test(name+' keeps a many-source reading and its qualifications inside one assistant reply',async()=>{
  const citations=Array.from({length:12},(_,i)=>({...row,n:i+1,ref:'ref-'+i,source_id:'ref-'+i,title:'Notebook '+i}));
  const answer=draft+'\n\nCoverage: Read 12 records.\n'+
    citations.map(c=>'The notebook cover is blue '+ '青🟦'.repeat(800)+' ['+c.n+'].').join('\n')+
    '\nMissing or counted twice: No earlier records.\nEstimates: None.\nHow to check: Read the originals.';
  const body={answer,citations,results:citations,confidence:{percent:100},answer_contract:{version:1,kind:'document',read_count:12,retrieved_count:12}};
  const url=new URL('https://fixture.invalid/mcp');
  let calls=0;
  const response=await handleMcp({},new Request(url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,
    method:'tools/call',params:{name,arguments:{question,query:question}}})}),url,
    {grant:{profile:'librarian'},[name==='ask'?'think':'search']:async()=>{calls++;return body}});
  const wire=await response.text();
  assert.equal(calls,1);
  assert.ok(Buffer.byteLength(answer)>64000);
  assert.ok(Buffer.byteLength(wire)<=20000);
  const {result}=JSON.parse(wire);
  assert.notEqual(result.isError,true);
  const view=name==='ask'?result.structuredContent:JSON.parse(result.content[0].text);
  if(name==='ask')assert.equal(view.answer,result.content[0].text);
  assert.ok(view.answer.startsWith(draft));
  fiveParts(view.answer);
  assert.match(view.answer,/No earlier records/);
  assert.match(view.answer,/not shown/i);
  assert.doesNotMatch(view.answer,/\ufffd/);
  assert.ok(view.confidence.percent<90);
  assert.ok(view.citations.length);
  for(const [,n] of view.answer.matchAll(/\[(\d+)\]/g))assert.ok(view.citations.some(c=>String(c.n)===n));
  assert.equal(body.answer,answer);
  assert.equal(body.confidence.percent,100);
});

test('an escape-heavy excerpt cannot exhaust the five-part reply or lose its source',async()=>{
  const first='The notebook cover is blue [1].';
  const answer=first+'\n\nCoverage: '+('x'.repeat(27000))+
    '\nMissing or counted twice: A second copy might exist.\nEstimates: None.\nHow to check: Read the original.';
  const body={answer,citations:[row],results:[{...row,snippet:'\u0001'.repeat(8500)}],confidence:{percent:100},
    answer_contract:{version:1,kind:'document',read_count:1,retrieved_count:1}};
  let calls=0;
  const replies=[];
  const {result}=localMcp({PROFILE:'owner-assistant',runTool:async()=>{calls++;return body;},ok:(_,r)=>replies.push(r)},
    'handle({id:1,method:"tools/call",params:{name:"brain_think",arguments:{q:"What color?"}}})');
  await result;
  assert.equal(calls,1);
  assert.equal(replies.length,1);
  assert.notEqual(replies[0].isError,true);
  const text=replies[0].content[0].text, view=JSON.parse(text);
  assert.ok(Buffer.byteLength(text)<=20000);
  assert.ok(view.answer.startsWith(first));
  fiveParts(view.answer);
  assert.equal(view.citations[0].ref,row.ref);
  assert.ok(view.continuation);
});

for (const name of ['brain_think', 'brain_search']) test(name+' budgets the escaped JSON envelope too', async () => {
  const answer = draft+'\n\nCoverage: Read one record [1].\n'+ '"'.repeat(6100) +
    '\nMissing or counted twice: One old copy is missing.\nEstimates: None.\nHow to check: Read the original.';
  const body = {answer, citations:[row], results:[row], confidence:{percent:98},
    answer_contract:{version:1, kind:'document', read_count:1, retrieved_count:1}};
  const replies = [];
  let calls = 0;
  const {result} = localMcp({PROFILE:'owner-assistant', runTool:async () => {calls++; return body;},
    ok:(_,r) => replies.push(r)}, 'handle({id:1,method:"tools/call",params:{name:"'+name+'",arguments:{q:"What color?"}}})');
  await result;
  assert.equal(calls,1);
  assert.equal(replies.length,1);
  assert.notEqual(replies[0].isError,true);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) < 20000);
  assert.ok(Buffer.byteLength(JSON.stringify({jsonrpc:'2.0',id:1,result:replies[0]})+'\n') <= 20000);
  const view = JSON.parse(replies[0].content[0].text);
  fiveParts(view.answer);
  assert.ok(view.answer.startsWith(draft));
  assert.match(view.answer,/One old copy is missing/);
  assert.ok(view.continuation);
});
