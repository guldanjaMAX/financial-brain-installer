import test from 'node:test';
import assert from 'node:assert/strict';
import { connectorFixture, ORIGIN } from './connector-joined-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { validateConnectorToken } from '../src/lib/oauth.js';
import { connectorQueryPermitted } from '../src/lib/connector-query-policy.js';

test('JOB05 must preserve the guide-supported numeric CASE figure through the scoped query path', async t => {
  const f = await connectorFixture(t);
  const client = await f.register('dynamic');
  const token = await f.connect(client);
  const authentication = new Request(ORIGIN + '/mcp', { headers: { Authorization: 'Bearer ' + token.access_token } });
  const live = await validateConnectorToken(authentication, f.env);
  assert.ok(live?.consentGrantId, 'real migrated consent and bearer validator reached');
  const sql = "SELECT SUM(CASE WHEN direction='inflow' THEN amount_minor ELSE 0 END) AS total FROM fin_transactions";
  const ownerAt = f.seen.sql.length;
  const owner = await f.post('/api/admin/brain/money-query', { sql }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(owner.status, 200);
  assert.equal((await owner.json()).rows?.[0]?.total, 12550, 'the existing engine supports the exact guide query');
  assert.ok(f.countReads(ownerAt) > 0, 'actual financial reader reached for the independent control');
  const policy = [];
  assert.equal(connectorQueryPermitted('SELECT SUM(amount_minor) AS total FROM fin_transactions',
    decision => policy.push(decision)), true, 'healthy numeric query control');
  const policyAt = policy.length;
  const permitted = connectorQueryPermitted(sql, decision => policy.push(decision));
  assert.ok(policy.slice(policyAt).some(decision => decision.kind === 'query_policy'), 'actual MCP SQL-policy decision reached');
  t.diagnostic(JSON.stringify({ owner_minor: 12550, policy_decisions: policy.length, simple_allowed: true, case_allowed: permitted }));
  assert.equal(permitted, true, 'the scoped MCP policy must preserve the supported guide figure');
  f.raw("UPDATE fin_accounts SET source_feed='fixture'");
  f.raw("UPDATE fin_transactions SET source_feed='fixture',category='finance'");
  // Reduce the real all-records grant in this trusted server fixture. This is
  // never supplied through request arguments and grants no additional access.
  let grant = { ...live, grantId: live.consentGrantId, epoch: 1, dataBoundary: {
    sources: ['fixture'], categories: ['finance'], accounts: [{ tenant_id: 'primary', account_slug: 'operating' }],
  } };
  const decisions = [];
  async function query(sql, scoped = true) {
    const request = new Request(ORIGIN + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: {
        name: 'brain_money_query', arguments: { sql },
      } }) });
    const response = await handleMcp(f.env, request, new URL(request.url), {
      grant: scoped ? grant : live, onBoundaryDecision: decision => decisions.push(decision),
    });
    const rpc = await response.json();
    assert.equal(response.status, 200);
    return JSON.parse(rpc.result.content[0].text);
  }
  const simple = await query('SELECT SUM(amount_minor) AS total FROM fin_transactions');
  assert.equal(simple.rows?.[0]?.total, 12550, 'healthy scoped numeric control reads independent truth');
  assert.equal((await query(sql, false)).rows?.[0]?.total, 12550, 'existing authorized engine supports the exact query');
  // Release qualifications add logical reply text. Give the deciding policy
  // assertion its own genuine consent instead of spending the earlier probe's
  // cumulative excerpt allowance; the 32,768-character limit stays unchanged.
  const fresh = await f.connect(client);
  const freshLive = await validateConnectorToken(new Request(ORIGIN + '/mcp', {
    headers: { Authorization: 'Bearer ' + fresh.access_token },
  }), f.env);
  assert.ok(freshLive?.consentGrantId && freshLive.consentGrantId !== live.consentGrantId,
    'fresh consent and the real bearer validator reached a distinct permission');
  grant = { ...freshLive, grantId: freshLive.consentGrantId, epoch: 1, dataBoundary: grant.dataBoundary };
  const before = decisions.length;
  const candidate = await query(sql);
  assert.ok(decisions.slice(before).some(decision => decision.kind === 'query_policy'), 'the scoped SQL decision was reached');
  assert.equal(candidate.rows?.[0]?.total, 12550, 'scope enforcement must retain the supported guide figure');
});
