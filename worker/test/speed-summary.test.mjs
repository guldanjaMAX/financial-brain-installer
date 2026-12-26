import test from 'node:test';
import { performance } from 'node:perf_hooks';
import { book, FROM, TO } from './helpers/moneyscope-fixture.mjs';
import assert from 'node:assert/strict';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { overviewFixture } from './helpers/money-overview-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { handleMoneyQuery, queryMoney } from '../src/lib/money-query.js';
import { MONEY_TOOLS, moneyInstructionsFor } from '../src/lib/money-query-contract.js';

const local = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs',import.meta.url));
const url = new URL('https://fixture.invalid/mcp');
const args = {preset:'summary', measure:'deposits', period:'this_month', include_coverage:true};
function setup(t) {
  const f = overviewFixture(t);
  t.mock.method(Date,'now',()=>Date.parse('2026-01-01T02:00:00Z'));
  Object.assign(f.env,{BANK_FEED_PROVIDER:'plaid',BANK_FEED_ENV:'sandbox',BRAIN_TIMEZONE:'America/Phoenix'});
  f.account('first','live'); f.connection('first','plaid','connected','sandbox');
  f.coverage('first','2025-12-05','2025-12-31');
  f.row('credit','first','2025-12-15',8881);
  f.row('other','first','2025-12-18',455,'outflow');
  f.row('hold','first','2025-12-20',924,'inflow',{pending:true});
  f.row('tomorrow','first','2026-01-01',974);
  return f;
}
async function rpc(f,method,params,profile='librarian') {
  const message={jsonrpc:'2.0',id:1,method,params};
  const response=await handleMcp(f.env,new Request(url,{method:'POST',body:JSON.stringify(message)}),url,
    {grant:{profile},transport:{message,modern:true}});
  return (await response.json()).result;
}
test('both money guides explain how to read the compact evidence in a summary', async t => {
  const f = setup(t);
  const params = {name:'brain_money_guide', arguments:{section:'evidence'}};
  const remote = await rpc(f, 'tools/call', params);
  let wire;
  const harness = local({PROFILE:'owner-assistant', process:{stdout:{write:line=>{wire=line;}}}}, '({handle})');
  await harness.result.handle({jsonrpc:'2.0', id:1, method:'tools/call', params});
  for (const guide of [remote, JSON.parse(wire).result]) {
    assert.ok(!guide.isError);
    assert.match(guide.content[0].text, /Compact gap reason_index and missing_index refer to the zero-based reasons and missing arrays\./);
  }
});

// The fixture has two pairs that share wording. Pin both forms independently
// of the formatter so that every amount, date, caution and gap remains tested.
const period = 'for 2025-12-01 through 2025-12-31 (postings 2025-12-15 through 2025-12-18)';
const confirm = 'These estimated dollars keep their current treatment in the figure. Confirm these rows.';
const paid = '$4.55 paid rests on an unrecorded counterparty.';
const received = '$88.81 received rests on an earlier unresolved money-type estimate.';
const pairs = new Map([
  ['Unproved income, expense or payment membership for 2025-12-01 through 2025-12-31, by account: 1234: $88.81 of inflow, $4.55 of outflow (postings 2025-12-15 through 2025-12-18).',
    ['$88.81 of inflow', '$4.55 of outflow'].map(amount => `Account 1234: ${amount} ${period} have unproved income, expense or payment membership.`)],
  [`${paid} ${received} ${confirm}`, [`${paid} ${confirm}`, `${received} ${confirm}`]],
]);
const originalByCode = new Map([['counterparty_unrecorded', `${paid} ${confirm}`], ['prior_estimate', `${received} ${confirm}`]]);

// Resolve each wire reply independently, then restore the two pairs and
// compare the entire assessment with the uncompressed query.
function expandedAssessment(assessment) {
  const expanded = structuredClone(assessment);
  for (const [index, field, table] of [['reason_index', 'why', 'reasons'], ['missing_index', 'missing', 'missing']]) {
    assert.ok(Array.isArray(assessment[table]) && assessment[table].length > 0);
    let resolved = 0;
    for (const gap of expanded.gaps) {
      if (!Object.hasOwn(gap, index)) continue;
      assert.ok(!Object.hasOwn(gap, field));
      const i = gap[index];
      assert.ok(Number.isSafeInteger(i) && i >= 0 && i < assessment[table].length);
      const text = assessment[table][i];
      assert.ok(typeof text === 'string' && text.trim().length > 0);
      if (field === 'why' && pairs.has(text)) {
        const original = originalByCode.get(gap.code);
        assert.ok(pairs.get(text).includes(original));
        gap[field] = original;
      } else gap[field] = text;
      delete gap[index];
      resolved++;
    }
    assert.ok(resolved > 0, 'the summary exercised ' + index);
  }
  for (const joined of pairs.keys()) assert.equal(expanded.reasons.filter(line => line === joined).length, 1);
  expanded.reasons = expanded.reasons.flatMap(line => pairs.get(line) ?? [line]);
  return expanded;
}

test('named summary carries comparison, gap, hold and owner day in one call on both surfaces',async t=>{
  const f=setup(t);
  const {include_coverage,...old}=args;
  const reference=JSON.parse(JSON.stringify(await queryMoney(f.env,old)));
  // MCP sends each reason and missing check once. Require exact references
  // to the direct query's text, preserving every other field on both surfaces.
  const {gaps,reasons,missing}=reference.confidence;
  assert.ok(gaps.length>0);
  const wireReasons = [...reasons];
  for (const [joined, originals] of pairs) {
    const at = wireReasons.indexOf(originals[0]);
    assert.ok(at >= 0);
    assert.deepEqual(wireReasons.splice(at, 2, joined), originals);
  }
  const wireGaps=gaps.map(({why,missing:check,...facts})=>{
    const joined = [...pairs].find(([, originals]) => originals.includes(why));
    const reason_index=wireReasons.indexOf(joined?.[0] ?? why), missing_index=missing.indexOf(check);
    assert.ok(reason_index>=0 && missing_index>=0);
    return {...facts,reason_index,missing_index};
  });
  const params={name:'brain_money_query',arguments:args};
  const start=f.calls.length;
  const result=await rpc(f,'tools/call',params);
  assert.deepEqual(result.structuredContent,JSON.parse(result.content[0].text));
  assert.equal(result.structuredContent.rows?.[0].cents,8881);
  assert.ok(!f.calls.slice(start).some(s=>s.includes("SELECT 'account' AS section")));
  let calls=0,wire;
  const harness=local({PROFILE:'owner-assistant',callMoneyQuery:async body=>{
    calls++;
    assert.equal(body.include_coverage,true);
    return (await handleMoneyQuery(f.env,new Request(url,{method:'POST',body:JSON.stringify(body)}))).json();
  },process:{stdout:{write:line=>{wire=line;}}}},'({handle})');
  await harness.result.handle({jsonrpc:'2.0',id:1,method:'tools/call',params});
  assert.equal(calls,1);
  for (const p of [result.structuredContent,JSON.parse(JSON.parse(wire).result.content[0].text)]) {
    assert.deepEqual(p.period,{from:'2025-12-01',to:'2025-12-31'});
    assert.equal(p.as_of.basis,'owner_time_zone');
    assert.equal(p.evidence.accounts[0].pending.inflow_minor,924);
    assert.deepEqual(p.rows,reference.rows);
    assert.deepEqual(p.confidence,{...reference.confidence,reasons:wireReasons,gaps:wireGaps});
    assert.deepEqual(expandedAssessment(p.confidence),reference.confidence);
    assert.deepEqual(p.example,reference.example);
    assert.deepEqual(p.certificate,reference.certificate);
    assert.match(p.bank_tie_out.coverage_text,/daily bank comparison/i);
    assert.match(JSON.stringify(p.bank_history_gaps),/2025-12-04/);
  }
});
test('discovery limits the shortcut to an unfiltered total',async t=>{
  const f=setup(t);
  const query=MONEY_TOOLS.find(s=>s.name==='brain_money_query');
  assert.equal(query.inputSchema.properties.include_coverage?.type,'boolean');
  assert.match(query.description,/one call/);
  assert.match(moneyInstructionsFor(true),/For a simple whole-book total/);
  assert.doesNotMatch(moneyInstructionsFor(false),/include_coverage/);
  const denied=await rpc(f,'tools/call',{name:query.name,arguments:args},'technician');
  assert.equal(denied.isError,true);
  assert.ok(!denied.structuredContent?.rows);
  for(const extra of [{include_coverage:'true'},{sql:'SELECT 1'},{period_from:'2025-12-01'}]){
    const bad=await queryMoney(f.env,{...args,...extra});
    assert.equal(bad.code,'MONEY_QUERY_INVALID');assert.equal(bad.rows,null);
  }
});
test('an unknown date zone, no recorded rows and a failed read stay distinct',async t=>{
  const f=setup(t);
  f.env.BRAIN_TIMEZONE='Bad/Zone';
  const january=await queryMoney(f.env,args);
  assert.equal(january.as_of?.basis,'server_utc');
  assert.equal(january.rows[0].cents,974);
  const empty=await queryMoney(f.env,{...args,period:'last_year',account_slugs:['absent']});
  assert.deepEqual(empty.evidence.missing_account_slugs,['absent']);
  assert.deepEqual(empty.rows,[]);
  f.env.DB={prepare(){throw Error('synthetic unavailable');}};
  const failed=await queryMoney(f.env,args);
  assert.equal(failed.complete,false);
  assert.equal(failed.rows,null);
  assert.equal(failed.confidence.percent,0);
});

test('20,000 equal amounts far apart still give the full income inside the summary deadline', async t => {
  const f = book(t);
  const day = (from, i) => new Date(Date.parse(from) + i % 60 * 86400000).toISOString().slice(0, 10);
  f.db.exec('BEGIN');
  for (let i = 0; i < 10000; i++) {
    f.row('in-' + i, 'operating', 5000, { day: day('2026-08-01', i), payee: 'Outside customer', memo: 'Invoice receipt', category: 'SALES' });
    f.row('out-' + i, 'personal', 5000, { day: day('2026-10-05', i), direction: 'outflow', payee: 'Outside shop', memo: 'Purchase', category: 'OFFICE_SUPPLIES' });
  }
  f.db.exec('COMMIT');
  // The fixture freezes Date.now. Keep its calendar but advance the real query budget.
  const instant = Date.now(), start = performance.now();
  const result = await queryMoney(f.env, { preset: 'summary', measure: 'received', period_from: FROM, period_to: TO,
    account_slugs: ['operating', 'card'], include_coverage: true }, { now: () => instant + Math.floor(performance.now() - start) });
  const elapsed = performance.now() - start;
  t.diagnostic('income in ' + Math.round(elapsed) + ' ms, longest SQL ' + Math.max(...f.calls.map(sql => Buffer.byteLength(sql))));
  assert.ok(f.calls.some(sql => sql.includes('mq_candidates')), 'pairing reached');
  assert.deepEqual(result.rows?.map(row => row.cents), [50112000], result.code);
  assert.deepEqual(result.period, { from: FROM, to: TO });
  assert.equal(result.complete, true);
  assert.equal(f.calls.filter(sql => sql.includes('AS mq_snapshot')).length, 2, 'both guarded observations ran');
  assert.equal(f.calls.filter(sql => sql.startsWith('WITH mq_input_rows')).length, 1, 'identical inputs derive once');
  assert.ok(elapsed < 20000, 'inside the original 20 second budget');
  assert.ok(f.calls.every(sql => Buffer.byteLength(sql) <= 100000));
});

test('a one-cent change on a large book still forces fresh evidence and keeps the first figure', async t => {
  const f = book(t);
  f.db.exec('BEGIN');
  for (let i = 0; i < 10001; i++) f.row('sale-' + i, 'operating', 100, {
    day: '2026-09-01', payee: 'Outside buyer', memo: 'Invoice receipt', category: 'SALES' });
  f.db.exec('COMMIT');
  const batch = f.env.DB.batch;
  let changed = 0;
  f.env.DB.batch = async statements => {
    changed += f.run("UPDATE fin_transactions SET amount_minor=101 WHERE txn_uid='sale-10000'").changes;
    return batch(statements);
  };
  const result = await queryMoney(f.env, { preset: 'summary', measure: 'received',
    period_from: '2026-09-01', period_to: '2026-09-30', account_slugs: ['operating'] });
  assert.equal(changed, 1);
  assert.equal(f.calls.filter(sql => sql.startsWith('WITH mq_input_rows')).length, 2);
  assert.deepEqual(result.rows.map(row => row.cents), [1000100]);
  assert.equal(result.confidence.percent, 0);
  assert.match(result.confidence.reasons.join(' '), /snapshot changed/);
});
