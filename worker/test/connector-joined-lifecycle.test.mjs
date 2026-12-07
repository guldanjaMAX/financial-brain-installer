import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { connectorFixture, RESOURCE, CURRENT, TOOLS } from './connector-joined-fixture.mjs';

test('the founder consent pilot selects the integrated consent, renewal and current protocol', async t => {
  const f = await connectorFixture(t);
  delete f.env.MCP_DUAL_ERA_PILOT;
  const client = await f.register('dynamic');
  const token = await f.connect(client);
  assert.equal(token.expires_in, 600, 'renewal policy reached through the common pilot');
  const legacy = await f.rpc(token.access_token, 'tools/list', {}, { version: '2025-03-26' });
  assert.equal(legacy.status, 200, 'legacy reader control remains available');
  const current = await f.rpc(token.access_token, 'tools/list');
  if (current.status !== 200) assert.equal(current.body.error.code, -32022, 'current version selection reached');
  assert.equal(current.status, 200, 'same common pilot must enable the tested current protocol');
  assert.deepEqual(current.body.result.tools.map(tool => tool.name).sort(), [...TOOLS].sort());
});

// These are fixture registration/protocol contracts. No result is a claim that
// a vendor application, account, browser or hosted metadata transport passed.
for (const registration of ['dynamic', 'pre-registered', 'metadata']) {
  for (const version of [CURRENT, '2025-03-26', '2025-06-18', '2025-11-25']) {
    test(`${registration} / ${version}: consent, reader, expiry, renewal, revoke and reconnect`, async t => {
      const f = await connectorFixture(t);
      const client = await f.register(registration);
      const token = await f.connect(client);
      assert.equal(token.expires_in, 600);
      assert.equal(token.scope, 'librarian offline_access');
      if (registration === 'metadata') assert.ok(f.policyDecisions() > 0, 'metadata policy was reached');
      const grant = f.first('SELECT * FROM connector_grants WHERE client_id=?', client);
      assert.deepEqual(JSON.parse(grant.tools_json), TOOLS);
      assert.equal(grant.scope, 'librarian');
      assert.equal(grant.resource, RESOURCE);
      if (version !== CURRENT) {
        const initialized = await f.rpc(token.access_token, 'initialize', { protocolVersion: version, capabilities: {} }, { version });
        assert.equal(initialized.body.result.protocolVersion, version);
      }
      const listed = await f.rpc(token.access_token, 'tools/list', {}, { version });
      assert.deepEqual(listed.body.result.tools.map(tool => tool.name).sort(), [...TOOLS].sort());
      const start = f.seen.sql.length;
      const document = await f.call(token.access_token, 'fetch', { id: 'fixture:record' }, { version });
      assert.equal(document.status, 200);
      assert.match(document.body.result.content[0].text, /Approved quantity is 42/);
      const sql = "SELECT SUM(amount_minor) AS total FROM fin_transactions WHERE account_slug='operating' AND direction='inflow' AND posted_on BETWEEN '2026-11-01' AND '2026-11-29'";
      const money = await f.call(token.access_token, 'brain_money_query', { sql }, { version });
      const facts = JSON.parse(money.body.result.content[0].text);
      assert.equal(facts.rows[0].total, 12550, 'independent 10050 + 2500 minor-unit truth');
      assert.ok(f.countReads(start) > 0, 'actual protected readers were reached');
      const deniedAt = f.seen.sql.length;
      const denied = await f.call(token.access_token, 'remember', { records: [] }, { version });
      assert.equal(denied.body.error.code, -32602, 'direct elevated tool denied at consent boundary');
      assert.match(denied.body.error.message, /MCP_CONSENT_TOOL_DENIED/);
      assert.ok(f.seen.sql.slice(deniedAt).some(sql => /UPDATE oauth_tokens/.test(sql)), 'authenticated tool decision reached');
      assert.equal(f.countReads(deniedAt), 0, 'elevated tool denial performed no protected read');
      f.advance(600001);
      const expiredAt = f.seen.sql.length;
      assert.equal((await f.call(token.access_token, 'fetch', { id: 'fixture:record' }, { version })).status, 401);
      assert.ok(f.seen.sql.slice(expiredAt).some(sql => /oauth_tokens/.test(sql)), 'expiry validator reached');
      assert.equal(f.countReads(expiredAt), 0, 'expired access performed no protected read');
      const renewed = await f.renew(client, token.refresh_token);
      assert.ok(renewed.access_token !== token.access_token, 'access rotates without logging bearer values');
      assert.ok(renewed.refresh_token !== token.refresh_token, 'refresh rotates without logging bearer values');
      assert.equal((await f.call(renewed.access_token, 'fetch', { id: 'fixture:record' }, { version })).status, 200);
      assert.equal(f.first('SELECT COUNT(*) AS n FROM connector_grants WHERE client_id=?', client).n, 1, 'renewal retains original consent');
      const pending = await f.pending(client);
      const beforeRevoke = f.seen.sql.length;
      const revoked = await f.post('/api/app/connections/revoke', { client_id: client }, await f.owner());
      assert.equal(revoked.status, 200);
      assert.ok(f.seen.sql.slice(beforeRevoke).some(sql => /UPDATE oauth_clients SET authorization_epoch/.test(sql)), 'disconnect decision reached');
      const afterRevoke = f.seen.sql.length;
      assert.equal((await f.call(renewed.access_token, 'fetch', { id: 'fixture:record' }, { version })).status, 401);
      assert.ok(f.seen.sql.slice(afterRevoke).some(sql => /oauth_tokens/.test(sql)), 'revoked bearer decision reached');
      const codeAt = f.seen.sql.length;
      assert.equal((await f.post('/oauth/token', pending)).status, 400, 'pending approved code cannot survive disconnect');
      assert.ok(f.seen.sql.slice(codeAt).some(sql => /FROM oauth_codes/.test(sql)), 'pending-code decision reached');
      const refreshAt = f.seen.sql.length;
      assert.equal((await f.post('/oauth/token', { grant_type: 'refresh_token', client_id: client,
        refresh_token: renewed.refresh_token, resource: RESOURCE })).status, 400);
      assert.ok(f.seen.sql.slice(refreshAt).some(sql => /oauth_refresh_tokens/.test(sql)), 'refresh validator reached');
      assert.equal(f.countReads(afterRevoke), 0, 'revoked paths performed no protected read');
      const fresh = await f.connect(client);
      const connected = await f.call(fresh.access_token, 'fetch', { id: 'fixture:record' }, { version });
      assert.equal(connected.status, 200, 'fresh post-disconnect consent works');
      assert.match(connected.body.result.content[0].text, /Approved quantity is 42/);
      assert.equal(f.first('SELECT SUM(amount_minor) AS total FROM fin_transactions').total, 12550, 'financial rows unchanged');
      assert.equal(f.seen.sql.slice(start).filter(sql => /\b(?:INSERT INTO|DELETE FROM|UPDATE)\s+(?:documents|chunks|fin_transactions)\b/i.test(sql)).length, 0);
    });
  }
}

test('a completed logical read is replayed across token rotation without another data read', async t => {
  const f = await connectorFixture(t);
  const client = await f.register('dynamic');
  const token = await f.connect(client);
  const first = await f.call(token.access_token, 'fetch', { id: 'fixture:record' }, { key: 'rotation-control', id: 1 });
  assert.equal(first.status, 200);
  assert.match(first.body.result.content[0].text, /Approved quantity is 42/);
  const rotated = await f.renew(client, token.refresh_token);
  const before = f.seen.sql.length;
  const replay = await f.call(rotated.access_token, 'fetch', { id: 'fixture:record' }, { key: 'rotation-control', id: 2 });
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body.result, first.body.result);
  assert.ok(f.seen.sql.slice(before).some(sql => /mcp_call_receipts/.test(sql)), 'receipt decision reached');
  assert.equal(f.countReads(before), 0, 'a token rotation must not repeat the logical read');
  const fresh = await f.call(rotated.access_token, 'fetch', { id: 'fixture:record' }, { key: 'fresh-control', id: 3 });
  assert.equal(fresh.status, 200, 'new logical read remains available');
  assert.ok(f.countReads(before) > 0, 'fresh control actually reads');
  assert.equal((await f.post('/api/app/connections/revoke', { client_id: client }, await f.owner())).status, 200);
  const reconnected = await f.connect(client);
  f.raw("UPDATE chunks SET text='Approved quantity is 43.' WHERE doc_uid='fixture:record'");
  f.raw("UPDATE documents SET content_hash=? WHERE doc_uid='fixture:record'",
    createHash('sha256').update('Approved quantity is 43.').digest('hex'));
  const newGrantAt = f.seen.sql.length;
  const newGrant = await f.call(reconnected.access_token, 'fetch', { id: 'fixture:record' }, { key: 'rotation-control', id: 4 });
  assert.equal(newGrant.status, 200);
  assert.match(newGrant.body.result.content[0].text, /Approved quantity is 43/);
  assert.ok(f.countReads(newGrantAt) > 0, 'fresh consent cannot inherit an earlier grant response');
});
