import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceModuleHarness } from './helpers/source-module-harness.mjs';
import { finalizeDocumentAnswer } from '../worker/src/lib/document-answer.js';
import { handleMcp } from '../worker/src/lib/mcp-endpoint.js';
import * as connector from '../worker/src/lib/connector-answer.js';

const harness = await sourceModuleHarness(new URL('../components/brain-mcp.mjs', import.meta.url));
const question = 'What capacity does the record state?';
async function excerpt(method, snippet, amount) {
  const row = { n:1, source:'records', source_id:'reference', ref:'reference', title:'Synthetic record',
    snippet, ts:'2026-12-06', date_reliable:true, text_source:'native', text_reliable:true, read_complete:true,
    lineage:{status:'known',kind:'source_record',derived:false} };
  const { usedDocs, ...reading } = finalizeDocumentAnswer({ question, docs:[row], approvedDocs:[row],
    draft:snippet+' [1]', checks:[{supported:true, complete:true}], searchComplete:true, asOf:'2026-12-07' });
  assert.ok(reading.answer.includes(amount));
  let calls = 0;
  const fixture = async () => { calls++; return {...reading, results:[row], citations:usedDocs, gaps:[]}; };
  let out;
  if (method === 'brain_search') {
    const replies = [];
    const request = {id:1, method:'tools/call', params:{name:method, arguments:{q:question}}};
    await harness({PROFILE:'owner-assistant', call:fixture, ok:(_id,reply)=>replies.push(reply)},
      'handle('+JSON.stringify(request)+')').result;
    assert.equal(replies.length, 1);
    assert.ok(!replies[0].isError);
    assert.ok(Buffer.byteLength(replies[0].content[0].text) <= 20000);
    out = JSON.parse(replies[0].content[0].text);
    assert.ok(out.continuation);
  } else {
    const url = new URL('https://fixture.invalid/mcp');
    const response = await handleMcp({}, new Request(url, {method:'POST', body:JSON.stringify({
      jsonrpc:'2.0', id:1, method:'tools/call', params:{name:method, arguments:{question,query:question}},
    })}), url, {grant:{profile:'librarian'}, think:fixture, search:fixture});
    const wire = await response.text();
    assert.ok(Buffer.byteLength(wire) <= 20000);
    const {result} = JSON.parse(wire);
    assert.ok(!result.isError);
    out = method === 'ask' ? result.structuredContent : JSON.parse(result.content[0].text);
  }
  assert.equal(calls, 1);
  assert.ok(out.answer_contract.bounded_reading);
  assert.ok(out.confidence.percent <= 89);
  assert.match(out.answer, /\nCoverage:.*\nMissing or counted twice:.*\nEstimates:.*\nHow to check:/s);
  assert.match(out.answer, /excerpt/);
  return out.answer;
}

test('local byte cutoff cannot turn a seven-digit figure into a smaller figure', async () => {
  const answer = await excerpt('brain_search', 'The record states '+'漢'.repeat(3641)+
    ' 1234567 units of output '+'漢'.repeat(4000)+'.', '1234567');
  assert.doesNotMatch(answer.split('\n')[0], /1\d*$/);
  assert.match(answer, /Some sources and details are not shown/);
});
for (const method of ['ask', 'search']) test(method+' retains the scale of a dollar figure', async () => {
  const answer = await excerpt(method, 'The record states '+'alpha '.repeat(520)+'al $12 million units of output '+
    '漢'.repeat(4400)+'.', '$12 million');
  assert.doesNotMatch(answer, /\$12(?! million)/);
  assert.match(answer, /Some sources and details are not shown/);
});

test('every cut across a signed, grouped, scaled or percent amount backs up safely', () => {
  for (const amount of ['$12 million','1,234,567 units','-$4,310.22','12.5%','− € 12.50 billion','USD 12 million','12\u202f345 kg','$12\nmillion']) {
    const start = 'The record shows ';
    const text = start + amount + ' in the report';
    for (let i = start.length+1; i < start.length+amount.length; i++)
      assert.equal(connector.readingExcerpt(text, i).trimEnd(), start.trimEnd(), amount+' at '+i);
  }
  for (const stop of ['.','\n']) {
    const first = 'It cost $1.25 million'+stop;
    assert.equal(connector.readingExcerpt(first+' More words about $900 billion', first.length+20).trimEnd(), first.trimEnd());
  }
});

test('a cut search reply still names every record, so each one can be opened', async () => {
  const rows = Array.from({length:10}, (_, i) => ({ n:i+1, source:'records', source_id:`reference-${i+1}`, ref:`reference-${i+1}`,
    doc_uid:`records:reference-${i+1}`, title:`Synthetic record ${i+1}`, snippet:`The record states ${'alpha '.repeat(600)}${i+1} units of capacity.`,
    ts:'2026-12-06', date_reliable:true, text_source:'native', text_reliable:true, lineage:{status:'known',kind:'source_record',derived:false} }));
  const url = new URL('https://fixture.invalid/mcp');
  const search = async results => {
    const { usedDocs, ...reading } = finalizeDocumentAnswer({ question, docs:results, searchComplete:true, asOf:'2026-12-07' });
    const response = await handleMcp({}, new Request(url, {method:'POST', body:JSON.stringify({
      jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'search', arguments:{query:question}},
    })}), url, {grant:{profile:'librarian'}, search:async () => ({...reading, results, gaps:[]})});
    const { content } = (await response.json()).result;
    assert.ok(Buffer.byteLength(JSON.stringify({jsonrpc:'2.0', id:1, result:{content}})) <= 20000, 'the reply keeps its limit');
    return JSON.parse(content[0].text);
  };
  const out = await search(rows);
  assert.ok(out.answer_contract.bounded_reading, 'the reading itself had to be cut');
  assert.match(out.answer, /Read the full records/);
  assert.deepEqual(out.results.map(row => row.id), rows.map(row => row.doc_uid), 'in the order of the numbers in the text');
  assert.equal(out.results[0].title, 'Synthetic record 1');
  // Titles are optional when they are what does not fit. The identity is not.
  const long = await search(rows.map(row => ({...row, title:row.title + ' ' + '漢'.repeat(400)})));
  assert.deepEqual(long.results.map(row => row.id), rows.map(row => row.doc_uid));
  const saved = { ts:'2026-11-28', date_reliable:true, date_source:'owner_note:saved' };
  const notes = rows.map(row => ({ ...row, source:'owner-notes', doc_uid:'owner-notes:'+row.source_id,
    ts:null, record_observation:saved, title:row.title + ' ' + '漢'.repeat(900) }));
  const compact = await search(notes);
  assert.deepEqual(compact.results.map(row => row.id), notes.map(row => row.doc_uid));
  assert.deepEqual(compact.results.map(row => row.record_observation), notes.map(() => saved));
});

test('a linked invoice needs a separate reading, while the arrival list reports only the mail', () => {
  const docs = [{source:'gmail', n:1, title:'Invoice notice', text_reliable:true, read_complete:true,
    date_reliable:true, date_source:'gmail_internal', ts:'2026-12-06', snippet:'Invoice at https://files.invalid/sample.pdf'}];
  const input = {question:'What does the linked PDF say?', docs, searchComplete:true, asOf:'2026-12-07'};
  const reading = finalizeDocumentAnswer(input);
  assert.equal(reading.usedDocs.length, 1);
  assert.match(reading.answer, /did not open the linked file/i);
  const list = finalizeDocumentAnswer({...input, mail:{lead:'One message arrived.', footer:' Check the saved inbox.'}});
  assert.equal(list.usedDocs.length, 1);
  assert.match(list.answer, /^One message arrived\./);
  assert.doesNotMatch(list.answer, /did not open the linked file/i);
});
