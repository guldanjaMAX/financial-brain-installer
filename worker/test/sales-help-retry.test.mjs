import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { runCustomApiWorker } from '../src/lib/custom-api.js';
import { freshnessReport } from '../src/lib/store-d1.js';
import { buildHelpEvidence } from '../../help-evidence.mjs';
import { validHelpEvidence } from '../../help-intake-contract.mjs';
import { collectHelpBundle } from '../../help-bundle-data.mjs';

const start = Date.parse('2026-12-01T10:00:00Z');
const config = { enabled:true, display_name:'Sales', source:'synthetic-shop', base_url:'https://shop.invalid/',
  token_secret:'CUSTOM_API_TOKEN_SALES', cadence_seconds:86400, retries:1,
  endpoints:[{name:'sales', path:'/sales', row_key:['store','period'], document:{group_by:['store','period'],
    title_template:'{{store}}', body_template:'{{rows_table}}', fields:['store','period','net_sales']}}] };

for (const [status, code] of [[401,'AUTH_REQUIRED'],[429,'RATE_LIMITED'],[503,'REMOTE_UNAVAILABLE'],
  [0,'NETWORK_UNREACHABLE'],[200,'INVALID_RESPONSE']]) {
  test('daily store sales preserves the failed attempt through help and retries after ' + code, async t => {
    const f = await createProductFixture({env:{CUSTOM_API_CONFIG:JSON.stringify(config), CUSTOM_API_TOKEN_SALES:'synthetic-value'}});
    t.after(() => f.close());
    let calls = 0, at = start;
    const run = () => runCustomApiWorker(f.env,{now:()=>new Date(at),scheduled:true,fetchImpl:async()=>{
      calls++;
      if (calls > 1) return Response.json([{store:'synthetic',period:'2026-11-01',net_sales:1}]);
      if (!status) throw new TypeError('private-network-detail');
      return new Response('private-body',{status});
    }});
    await assert.rejects(run(), {code});
    assert.equal(calls,1);
    assert.equal(f.first("SELECT detail FROM source_events WHERE event='error'").detail,code);
    const report = () => freshnessReport(f.env,{now:at+1000});
    const failed = await report();
    assert.equal(failed.sources[0].reason_code,code);
    const note = buildHelpEvidence(failed,at+1000);
    const bundle = collectHelpBundle(failed,at+1000);
    assert.equal(bundle.sources[0].issue_code,code);
    assert.equal(bundle.sources[0].last_attempt_at,new Date(start).toISOString());
    assert.match(note,/Reason source 1: \S+ \| last attempt 2026-12-01T10Z/);
    assert.ok(note.includes('('+code+')'));
    assert.ok(validHelpEvidence(note));
    assert.doesNotMatch(note+JSON.stringify(bundle),/private-|synthetic-shop|synthetic-value/);
    at += 86400000;
    let result = await run();
    const restarted = at;
    for (let wake=0; result.status==='in_progress' && wake<12; wake++) {
      at += 60000;
      result = await run();
    }
    assert.equal(result.status,'completed');
    const healed = (await report()).sources[0];
    assert.ok(Date.parse(healed.last_attempt_at) >= restarted);
    assert.equal(healed.reason_code,'CHECK_OK');
    assert.equal((await run()).status,'not_due');
    assert.equal(calls,2);
    assert.equal(f.first("SELECT detail FROM source_events WHERE event='error'").detail,code);
  });
}
