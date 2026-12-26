import assert from 'node:assert/strict';
import test from 'node:test';
import { storeFixture } from './helpers/store-fixture.mjs';

test('the six questions an owner with many stores asks are answered from the saved store figures', async t => {
  const fixture = await storeFixture(t);
  for (const [q, ...needs] of [
    ['what are all the stores you know about', /10 stores/, /Maple Hill - North Mall/, /Grove Park/, /Oak Ridge.*March 2026/],
    ['how did my stores do last week', /by month/i, /Cedar Point/, /December 2026/],
    ['which store sells the most', /Maple Hill - North Mall/, /\$3,100\.00/],
    ['compare october and november by store', /October 2026/, /November 2026/, /\$1,250\.25/, /\$1,500\.75/, /\+\$250\.50/],
    ["what is Maple Hill's labor percent", /labor/i, /\$1,500\.75/],
    ['which stores did not report', /Lake City/, /November 2026/],
  ]) {
    const body = await fixture.think(q);
    for (const need of needs) assert.match(body.answer, need, q);
  }
});

import { storeRows, storeConfig, pullStores } from './helpers/store-fixture.mjs';
import { moneyQuestionHandoff } from '../src/lib/money-handoff.js';

test('a store comparison uses cents across streams, ignores removed rows, and never guesses missing months', async t => {
  const rows = storeRows();
  const f = await storeFixture(t, { rows });
  const q = 'compare October and November by location';
  const pair = await Promise.all([f.think(q), f.think(q)]);
  assert.equal(pair[0].answer, pair[1].answer);
  assert.match(pair[0].answer, /Cedar Point.*October 2026.*missing/i);
  assert.doesNotMatch(pair[0].answer, /Cedar Point.*\$0\.00|confidence/i);
  for (const label of ['Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:'])
    assert.ok(pair[0].answer.includes(label), label);
  assert.equal(pair[0].citations.length, 1);
  assert.equal(moneyQuestionHandoff('compare october and november sales by store'), null);
  assert.ok(moneyQuestionHandoff('how much did I spend at the store last week'));
  await pullStores(f, rows.filter(r => r.store !== 'Maple Hill'), '2026-12-22T13:22:00Z');
  const next = await f.think(q);
  assert.match(next.answer, /North Mall/);
  assert.doesNotMatch(next.answer, /1,250\.25/);
});

test('daily sales are never made up and filtered reads cannot get the full dashboard', async t => {
  const f = await storeFixture(t);
  const week = await f.think('how did my stores do last week');
  assert.match(week.answer, /December 14.*December 20/);
  assert.match(week.answer, /by month/);
  const scoped = await f.think('which store sells the most', {source:'gmail'});
  assert.ok(scoped.answer_contract);
  assert.doesNotMatch(scoped.answer, /North Mall|3,100\.00/);
  const unknown = await f.think("what is store Missing Plaza's labor percent");
  assert.match(unknown.answer, /could not match|no saved store/i);
  assert.doesNotMatch(unknown.answer, /1,500\.75/);
});

test('uncertain rows and unverified loads cannot turn into a confident sales ranking', async t => {
  const config = storeConfig();
  config.endpoints[0].documents[0].expected_values = { revenue_stream:['services','supplies'] };
  const rows = storeRows().filter(r => !(r.store==='Maple Hill' && r.period==='2026-11-01' && r.revenue_stream==='services'));
  const f = await storeFixture(t, {rows,config});
  const sparse = await f.think('which store sells the most');
  assert.match(sparse.answer,/Maple Hill .*1,400\.75.*no row for services/);
  // A rejected replacement is genuinely uncertain, unlike an absent category.
  await pullStores(f, storeRows(), '2026-12-21T14:22:00Z');
  await pullStores(f, storeRows().map(r=>r.store==='Maple Hill' && r.period==='2026-11-01' && r.revenue_stream==='services'
    ? {...r, net_sales:null} : r), '2026-12-21T15:22:00Z');
  const partial = await f.think('which store sells the most');
  assert.match(partial.answer, /Maple Hill.*incomplete/i);
  assert.doesNotMatch(partial.answer, /Maple Hill.*1,400\.75/);
  f.raw("UPDATE custom_api_jobs SET status='promoted' WHERE status='verified' AND job_id IN (SELECT job_id FROM custom_api_current_jobs)");
  const before = f.seen.sql.length;
  const waiting = await f.think('which store sells the most');
  assert.ok(f.seen.sql.slice(before).some(sql=>sql.includes('custom_api_jobs')));
  assert.match(waiting.answer,/load|checked/i);
  assert.doesNotMatch(waiting.answer,/3,100/);
});

test('a connection without money permission never gets an unfiltered sales summary', async t => {
  const f = await storeFixture(t);
  const q = 'which store sells the most';
  const control = await f.think(q);
  assert.match(control.answer,/3,100\.00/);
  const start = f.seen.sql.length;
  const read = await f.post('/api/rag/think',{q},{'X-Admin-Key':'fixture-admin-key','X-Brain-Owner-Without-Money':'1'});
  assert.equal(read.status,200);
  const body = await read.json();
  assert.ok(body.answer_contract);
  assert.notEqual(body.answer_contract.kind,'stores');
  assert.ok(!f.seen.sql.slice(start).some(sql=>sql.includes('custom_api_row_chunks')));
});

import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { moneyInstructionsFor, MONEY_TOOLS } from '../src/lib/money-query-contract.js';

test('one through four sales streams count exactly once, with absences distinct from missing months', async t => {
  const config = storeConfig();
  const streams = ['goods','repairs','rental','delivery'];
  config.endpoints[0].documents[0].expected_values = { revenue_stream:streams };
  const rows = [];
  function add(store, month, count) {
    for (let i=0; i<count; i++) rows.push({
      store, period:'2026-'+month+'-01', revenue_stream:streams[i],
      net_sales:[month === '08' ? 31.41 : 35.81, 8.66, -2.37, 0][i],
    });
  }
  for (let n=1;n<=4;n++) for (const month of ['08','09','12']) add('Outlet '+n, month, n);
  add('Early', '08', 1);
  add('Late', '09', 2);
  const f = await storeFixture(t, {rows,config});
  const body = await f.think('Compare August and September sales by store.');
  assert.equal(body.answer_contract?.kind,'stores');
  assert.equal(body.citations[0].source_kind,'custom_api');
  const lines = body.answer.split('\n');
  for (const [n, first, second] of [[1,'31.41','35.81'],[2,'40.07','44.47'],[3,'37.70','42.10'],[4,'37.70','42.10']]) {
    const line = lines.find(s=>s.startsWith('Outlet '+n+' '));
    assert.ok(line?.includes('August 2026 $'+first) && line.includes('September 2026 $'+second) && line.includes('+$4.40'),line);
    assert.doesNotMatch(line,/missing|incomplete/i);
    for (const [i,stream] of streams.entries()) assert.equal(line.includes(stream),i>=n,line);
  }
  assert.match(body.answer,/Early .*August 2026 \$31\.41.*September 2026 missing/);
  assert.match(body.answer,/Late .*August 2026 missing.*September 2026 \$44\.47/);
  assert.doesNotMatch(body.answer,/confidence|\b(?:low|medium|high)\b|\d+%/i);
  const current = await f.think('Compare September and December sales by store.');
  assert.match(current.answer,/Outlet 1 .*December 2026 \$35\.81/);
  assert.match(current.answer,/December 2026 is not finished/);
  const missing = await f.think('Which stores did not report this month?');
  assert.match(missing.answer,/Early.*missing/);
  assert.doesNotMatch(missing.answer,/Outlet/);
});

const salesQuestions = [
  'Sales by store', 'Sales by location last month', 'Show my sales by store',
  'How did our stores do last month?', 'How much did each store sell last month?',
  'How much did each location sell?', 'How much did we sell at each store?',
  'How much did we sell by location last month?', 'What were sales by store last month?',
  'What were our sales by location?', 'What are my sales by store?',
  'What was revenue by store last month?', 'Show me revenue by location',
  'Break down sales by store', 'Can you break down our sales by location?',
  'Show me sales for each store', 'Give me sales for every location',
  'Net sales by location', 'Total sales by store', 'Store sales last month',
  'Last month’s sales by store', 'Sales last month by location',
  'September 2026 sales by store', 'Show sales by store for September',
  'Sales by location in Sep 2026', 'How much did Store R sell in September 2026?',
  'What were sales at Store R in September?', 'Store R sales last month',
  'How much revenue did Store R bring in last month?', 'What were Store R’s net sales?',
  'Which store had the most revenue last month?', 'Which location sold the most?',
  'Which store had the highest sales in September?', 'Rank stores by sales last month',
  'Which store made the most money last month?', 'Compare sales by location',
  'Sales by store this month', 'How much has each store sold this month?',
  'How much did Store R sell this month?', 'Show store sales for this month',
];
const bankQuestions = [
  'How much did we spend at Store R?', 'How much did each store deposit last month?',
  'Show deposits by store', 'What hit our checking account from Store R?',
  'What is the bank balance for Store R?', 'Show our card charges by store',
  'How much did I pay Store R?', 'Were sales taxes paid last month?',
  'What payments did we get from Store R?', 'Show sales deposits by location',
  'How much revenue reached the bank last month?', 'Which store had the most deposits?',
  'Was my transfer to Store R posted?', 'Show withdrawals for Store R',
  'How much did Store R pay in card fees?', 'What sales refunds hit checking?',
  'What did I spend on store supplies?', 'Show sales by store and bank deposits',
];

test('store sales override bank-first instructions in both clients and reach the verified rows', async t => {
  const rows = ['09','11','12'].flatMap((month,i)=>['Store R','Store S'].map((store,j)=>({
    store, period:'2026-'+month+'-01', net_sales:67+i+j, revenue_stream:'goods',
  })));
  const f = await storeFixture(t, {rows});
  let reads = 0;
  const think = async ({q}) => { reads++; return f.think(q); };
  const harness = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));
  const local = harness({ PROFILE:'owner-assistant', call:(_path,{body})=>think(body) }, '({runTool,INSTRUCTIONS})').result;
  async function phone(method,params) {
    const url = new URL('https://test.invalid/mcp');
    const request = new Request(url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:23,method,params})});
    const reply = await (await handleMcp({},request,url,{grant:{profile:'librarian'},think})).json();
    assert.equal(reply.id,23);
    return reply.result;
  }
  const remote = await phone('initialize',{});
  for (const instructions of [local.INSTRUCTIONS,remote.instructions]) {
    assert.match(instructions,/call brain_money_overview first/i);
    assert.match(instructions.slice(0,4096),/store sales|sales by store/i);
  }
  for (const q of salesQuestions) await t.test(q,async()=>{
    const start = reads;
    const answer = await local.runTool('brain_think',{q});
    assert.equal(answer.answer_kind,'stores');
    const mobile = await phone('tools/call',{name:'ask',arguments:{question:q}});
    assert.equal(reads-start,2);
    const amount = /sep/i.test(q) ? 67 : /this month/i.test(q) ? 69 : 68;
    for (const text of [answer.answer,mobile.content[0].text]) {
      assert.ok(text.includes('Store R') && text.includes('$'+amount+'.00'),text);
      assert.equal(text.includes('Store S'), !/store r\b/i.test(q),text);
      if (/^which|^rank/i.test(q)) assert.ok(text.indexOf('Store S')<text.indexOf('Store R'),text);
      assert.doesNotMatch(text,/brain_money|confidence|\d+%/i);
    }
  });
  for (const q of bankQuestions) await t.test(q,async()=>{
    const start = reads;
    const answer = await local.runTool('brain_think',{q});
    assert.equal(answer.money_handoff,true);
    const mobile = await phone('tools/call',{name:'ask',arguments:{question:q}});
    assert.match(mobile.content[0].text,/brain_money/);
    assert.equal(reads,start);
  });
});

test('the bank rules themselves exclude store sales even when read on their own', () => {
  const rules = moneyInstructionsFor(true);
  assert.match(rules,/call brain_money_overview first/);
  assert.match(rules.slice(0,4096),/store sales.*(?:brain_think|ask)/i);
  assert.match(MONEY_TOOLS.find(t=>t.name==='brain_money_overview').description,/store sales/i);
});

test('a single location cannot borrow another location’s figures or silently lose a qualifier', async t=>{
  const f = await storeFixture(t,{rows:['Store R','Store R North'].map((store,i)=>({
    store,period:'2026-09-01',revenue_stream:'goods',net_sales:427+i,
  }))});
  const answer = await f.think('How much did Store R sell in September 2026?');
  assert.equal(answer.answer_contract?.kind,'stores');
  assert.match(answer.answer,/September 2026 \$427\.00/);
  assert.doesNotMatch(answer.answer,/North|428\.00/);
  const unknown = await f.think('How much did Store P sell in September 2026?');
  assert.match(unknown.answer,/could not match/);
  assert.doesNotMatch(unknown.answer,/42[78]\.00/);
  const dated = await f.think('Sales by store for September 2025');
  assert.match(dated.answer,/September 2025 missing/);
  assert.doesNotMatch(dated.answer,/42[78]\.00/);
});

test('a comparison includes even the stores past the former summary limit', async t=>{
  const rows = Array.from({length:103},(_,i)=>['06','07'].map(month=>({
    store:'Site '+i,period:'2026-'+month+'-01',net_sales:19.84,revenue_stream:'goods',
  }))).flat();
  const f = await storeFixture(t,{rows});
  const body = await f.think('Compare June and July sales by store.');
  assert.equal(body.answer_contract.kind,'stores');
  assert.equal(body.answer.split('\n').filter(s=>/^Site \d+ .*June 2026 \$19\.84.*July 2026 \$19\.84/.test(s)).length,103);
  assert.match(body.answer,/How to check:/);
});
