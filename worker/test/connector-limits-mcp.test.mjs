// Integration proof on the existing dispatcher and clean SQL engine. This is
// not a production router: bound grants, scopes and audit are integration gates.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ledgerFixture } from './ledger-review-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const now = Date.parse('2026-11-01T12:00:00Z');
const url = new URL('https://fixture.invalid/mcp');
const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
test.beforeEach(t => t.mock.method(Date, 'now', () => now));

test('quota and persistence fallbacks keep all five parts and hide scores on both real MCP adapters', async () => {
  const {limitedEvidenceAnswer} = await import('../src/lib/connector-request-protection.js');
  const plan = {ownerKey:hash('owner'),grantKey:hash('grant'),scopeKey:hash('scope'),fingerprint:hash('question'),authorizationEpoch:1};
  const question = 'What does the October 2026 source record say?';
  const parts = ['$125.00 recorded during October 2026.',
    'Account ending 1234; October 1 through October 31, 2026.',
    'Other accounts and possible duplicate dollars have not been checked.',
    'Likely incomplete because further checking did not run.',
    'Compare the October statement with these recorded deposits.'];
  const evidence = {...plan,parts,confidence:{percent:100,basis:['Recorded rows only.'],missing:['Complete account and duplicate checks.']}};
  for (const reason of ['limit_model','limit_search','limit_database','limit_requests','limit_concurrency',
    'limit_responseBytes','limit_disclosureBytes','window_changed','duplicate','limit_records',
    'limit_store_unavailable','limit_state_invalid','limit_store_contended','clock_regressed']) {
    for (const available of [true,false]) {
      const fallback = limitedEvidenceAnswer({plan,evidence:available?evidence:null,reason});
      let remoteCalls=0,localCalls=0;
      const rpc = await (await handleMcp({},new Request(url,{method:'POST',body:JSON.stringify({
        jsonrpc:'2.0',id:17,method:'tools/call',params:{name:'ask',arguments:{question}},
      })}),url,{grant:{profile:'librarian'},think:async()=>{remoteCalls++;return fallback;}})).json();
      const {result} = localMcp({PROFILE:'owner-assistant',call:async()=>{localCalls++;return fallback;}},
        `runTool('brain_think', ${JSON.stringify({q:question})})`);
      const local = await result;
      assert.equal(remoteCalls,1,'remote answer adapter decision reached');
      assert.equal(localCalls,1,'local answer adapter decision reached');
      assert.notEqual(rpc.result.isError,true,'a quota failure still supplies an owner reading');
      assert.equal(fallback.answer_contract.parts.length,5);
      for (const text of [rpc.result.content[0].text,local.answer]) {
        for (const part of fallback.answer_contract.parts) assert.ok(text.includes(part),'each answer part survives owner formatting');
        assert.doesNotMatch(text,/Confidence\s*:|\b(?:High|Medium|Low)\b|\d+%/i);
        assert.doesNotMatch(text,/\$0\b|USD 0\b|cannot answer|refus(?:e|ed|al)/i);
        if (available) assert.match(text,/^\$125\.00/);
        else {assert.doesNotMatch(text,/125\.00/);assert.match(text,/unknown/);}
      }
      assert.equal(fallback.confidence.percent,available?89:0,'bounded failure can only lower the data assessment');
      assert.ok(fallback.confidence.missing.length>0);
    }
  }
});

test('real MCP money SQL stays correct with metered database work and zero model calls',async t=>{
  const {createConnectorLimits,CONNECTOR_LIMIT_SCHEMA} = await import('../src/lib/connector-limits.js');
  const {meterConnectorDatabase,limitedEvidenceAnswer} = await import('../src/lib/connector-request-protection.js');
  const f = ledgerFixture(t);
  f.add('row-a','Recorded deposit','Synthetic payer',{cents:10000});
  f.add('row-b','Recorded deposit','Synthetic payer',{cents:2500});
  const db = new DatabaseSync(':memory:'); t.after(()=>db.close()); db.exec(CONNECTOR_LIMIT_SCHEMA);
  let decisions=0, modelCalls=0;
  const DB = {prepare(sql) {let args=[];const s={bind(...v){args=v;return s;},async first(){decisions++;return db.prepare(sql).get(...args)||null;}};return s;}};
  const bucket = {requests:10,concurrency:4,responseBytes:200_000,disclosureBytes:200_000,database:1000,search:0,model:0};
  const direct = {...bucket,database:0};
  const limits = createConnectorLimits({DB,ownerKey:hash('owner'),now:()=>now,policy:{windowMs:60_000,retentionWindows:2,maxRecords:20,
    shared:{owner:bucket,grant:bucket},direct:{owner:direct,grant:direct}}});
  const plan = {ownerKey:hash('owner'),authorizationEpoch:1,requestKey:hash('request'),fingerprint:hash('question'),grantKey:hash('grant'),scopeKey:hash('scope'),
    lane:'shared',directOwner:false,responseBytes:64_000,disclosureBytes:64_000};
  const admission = await limits.reserve(plan); assert.equal(admission.allowed,true);
  const env = {...f.env,DB:meterConnectorDatabase(f.env.DB,admission.lease),AI:{run(){modelCalls++;throw new Error('unexpected model');}}};
  const sql = "SELECT SUM(amount_minor) AS total FROM txn WHERE posted_on BETWEEN '2026-10-01' AND '2026-10-31'";
  const response = await handleMcp(env,new Request(url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:7,method:'tools/call',
    params:{name:'brain_money_query',arguments:{sql}}})}),url,{grant:{profile:'librarian'}});
  const bytes = await response.text(), reply = JSON.parse(bytes);
  assert.equal(reply.id,7,'real MCP dispatch reached');
  assert.notEqual(reply.result.isError,true);
  const money = JSON.parse(reply.result.content[0].text);
  assert.equal(money.rows[0].total,12500,'independent fixture truth, never a snippet sum');
  assert.equal(modelCalls,0);
  assert.ok(f.calls.some(sql=>/SUM\(amount_minor\)/.test(sql)),'real money SQL reached');
  assert.ok(decisions>2,'paid-stage reservations reached durable CAS');
  await admission.lease.finish({responseBytes:Buffer.byteLength(bytes),disclosureBytes:Buffer.byteLength(bytes)});
  const repeat = await limits.reserve(plan); assert.equal(repeat.reason,'duplicate');
  const before = f.calls.length;
  const fallback = limitedEvidenceAnswer({plan,reason:'limit_database',evidence:{ownerKey:plan.ownerKey,grantKey:plan.grantKey,authorizationEpoch:1,scopeKey:plan.scopeKey,fingerprint:plan.fingerprint,
    parts:['$125.00 recorded during October 2026.','Account ending 1234; October 1 through October 31, 2026.',
      'Other accounts and possible duplicate dollars have not been checked.','Likely incomplete because further checking did not run.',
      'Compare the October statement with these recorded deposits.'],confidence:{percent:80,basis:['Recorded rows only.'],missing:['Complete account and duplicate checks.']}}});
  assert.equal(fallback.answer_contract.parts.length,5);
  assert.match(fallback.answer,/^\$125\.00/);
  assert.equal(fallback.confidence.percent,80);
  assert.equal(f.calls.length,before,'fallback reused evidence without another protected read');
});
