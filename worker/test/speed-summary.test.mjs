import test from 'node:test';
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
test('named summary carries comparison, gap, hold and owner day in one call on both surfaces',async t=>{
  const f=setup(t);
  const {include_coverage,...old}=args;
  const reference=JSON.parse(JSON.stringify(await queryMoney(f.env,old)));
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
    assert.deepEqual(p.confidence,reference.confidence);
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
