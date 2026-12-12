import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cmdAsk } from '../../brain.mjs';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { createProductFixture } from './product-contract-fixture.mjs';

const NOW = Date.parse('2026-12-07T19:00:00Z');
const FROM = '2026-11-01', TO = '2026-11-30';
const BANK = 'Synthetic Credit Union', ACCOUNT = 'Operating checking';
const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
const args = {
  sql: `SELECT currency,SUM(amount_minor) AS cents FROM txn WHERE posted_on BETWEEN '${FROM}' AND '${TO}' GROUP BY currency`,
  from: FROM, through: TO,
};

async function fixture(t, complete) {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE:'America/Phoenix', MCP_DUAL_ERA_PILOT:'1' } });
  t.after(() => f.close());
  f.raw(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at)
    VALUES ('shop','Synthetic shop','business','owner_stated','confirmed',?)`, FROM);
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,feed_mode,provenance,basis_state,recorded_at)
    VALUES ('checking','shop',?,?,'checking','asset','1111','manual','owner_stated','confirmed',?)`, ACCOUNT, BANK, FROM);
  const cents = complete ? 124537 : 65025;
  f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,payee,provenance,basis_state,recorded_at)
    VALUES ('payroll','checking','2026-11-14',?,'inflow','Synthetic outside employer','owner_stated','confirmed',?)`, cents, FROM);
  f.raw(`INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_from,covered_to,provenance,basis_state,computed_at,recorded_at)
    VALUES ('checking','complete',?,?,'owner_stated','confirmed',?,?)`, FROM, complete ? TO : '2026-11-15', TO, TO);
  const token = randomBytes(24).toString('base64url');
  f.raw(`INSERT INTO oauth_tokens(token_hash,client_id,scope,session_generation,created_at,expires_at)
    VALUES (?,'fixture-client','librarian',1,?,?)`, createHash('sha256').update(token).digest('hex'), NOW, NOW + 60000);
  return { f, token, cents };
}

async function cliAnswer(t, f) {
  const dir = mkdtempSync(join(tmpdir(), 'bankmissing-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const manifest = join(dir, 'brain.manifest.json');
  writeFileSync(manifest, JSON.stringify({ client:{slug:'fixture'}, brain:{domain:'fixture.invalid'} }));
  const lines = [];
  t.mock.method(console, 'log', (...parts) => lines.push(parts.join(' ')));
  let reads = 0;
  const body = await cmdAsk(manifest, { ask:async () => 'How much money came in last month?', adminKey:f.env.ADMIN_KEY,
    http:async (url, request) => {
      assert.equal(new URL(url).pathname, '/api/rag/think');
      reads++;
      return f.post('/api/rag/think', JSON.parse(request.body), request.headers);
    },
  });
  assert.equal(reads, 1);
  const footer = lines.join('\n').match(/^Missing or counted twice: (.*)$/m)?.[1];
  assert.ok(footer, 'real CLI output carries the five-part money footer');
  return { footer, body };
}

async function mcpRead(f, token, surface, name, toolArgs) {
  const message = { jsonrpc:'2.0', id:1, method:'tools/call', params:{ name, arguments:toolArgs } };
  let result;
  if (surface === 'local MCP') {
    let wire;
    const call = async (path, body) => {
      const response = await f.post(path, body, {'X-Admin-Key':f.env.ADMIN_KEY});
      assert.equal(response.status, 200);
      return response.json();
    };
    const harness = localMcp({ PROFILE:'owner-assistant', localAsOf:() => ({date:'2026-12-07',time_zone:'America/Phoenix'}),
      call:(path, request) => call(path, request.body), callMoneyQuery:body => call('/api/admin/brain/money-query', body),
      process:{stdout:{write:line => { wire = line; }}} }, '({handle})');
    await harness.result.handle(message);
    result = JSON.parse(wire).result;
  } else {
    const response = await f.post('/mcp', message, {
      Authorization:`Bearer ${token}`, Accept:'application/json, text/event-stream', 'MCP-Protocol-Version':'2025-03-26',
    });
    assert.equal(response.status, 200, 'the authorized remote MCP route answered');
    result = (await response.json()).result;
  }
  assert.equal(result.isError, undefined);
  if (name === 'brain_money_guide') return result.content[0].text;
  const payload = JSON.parse(result.content[0].text);
  if (surface === 'remote MCP') assert.deepEqual(payload, result.structuredContent);
  return payload;
}

test('CLI names the bank, account and exact uncovered dates beside the observed subtotal', async t => {
  const { f } = await fixture(t, false);
  const { footer, body } = await cliAnswer(t, f);
  assert.match(footer, /Synthetic Credit Union.*Operating checking.*1111.*2026-11-16 through 2026-11-30/);
  assert.match(footer, /dollar impact is unknown/i);
  assert.match(body.answer, /650\.25/);
});

for (const surface of ['local MCP', 'remote MCP']) {
  test(`${surface} names the bank and dates once beside the exact aggregate`, async t => {
    const { f, token, cents } = await fixture(t, false);
    const result = await mcpRead(f, token, surface, 'brain_money_query', args);
    assert.deepEqual(result.rows, [{ currency:'USD', cents }]);
    assert.equal(result.bank_history_gaps?.length, 1);
    const [gap] = result.bank_history_gaps;
    assert.match(gap.account, /Synthetic Credit Union.*Operating checking.*1111/);
    assert.deepEqual(gap.dates, ['2026-11-16 through 2026-11-30']);
    assert.match(result.confidence.reasons.join(' '), /dollar impact is unknown|amount not known yet/i);
    assert.match(await mcpRead(f, token, surface, 'brain_money_guide', {}), /Use bank_history_gaps for affected bank or account names, dates and last successful sync/);
  });
}

test('complete statement control preserves the figure without a named gap on all three surfaces', async t => {
  const { f, token, cents } = await fixture(t, true);
  const { footer, body } = await cliAnswer(t, f);
  assert.equal(footer, 'none');
  assert.match(body.answer, /1,245\.37/);
  for (const surface of ['local MCP', 'remote MCP']) {
    const result = await mcpRead(f, token, surface, 'brain_money_query', args);
    assert.deepEqual(result.rows, [{ currency:'USD', cents }]);
    assert.equal(result.bank_history_gaps, undefined);
    assert.deepEqual(result.evidence.accounts[0].unverified_dates, []);
  }
});

test('raw SQL retains the missing connected bank, requested end and verified late sync', async t => {
  const { f, token, cents } = await fixture(t, true);
  f.raw("UPDATE fin_accounts SET feed_mode='live', external_ref='synthetic', source_feed='bank-feed:checking' WHERE account_slug='checking'");
  f.raw(`INSERT INTO bank_feed_items(item_ref,institution_label,access_ciphertext,access_iv,environment,status,status_detail,connected_at,last_synced_at)
    VALUES ('checking',?,?,?,'production','error','Synthetic interruption',?,'2026-11-15T19:00:00Z')`,
    BANK, Buffer.alloc(24).toString('base64'), Buffer.alloc(12).toString('base64'), FROM);
  f.raw(`INSERT INTO plaid_account_entity_assignments(item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
    VALUES ('checking','synthetic',?,'shop',?,?,?,?)`,
    'acct_' + createHash('sha256').update('checking').digest('hex').slice(0, 32), FROM, FROM, FROM, FROM);
  f.raw(`INSERT INTO bank_feed_health(tenant_id,item_ref,last_successful_sync_at,data_through)
    VALUES ('primary','checking','2026-11-15T19:00:00Z','2026-11-15')`);
  const raw = { sql: 'SELECT currency,SUM(amount_minor) AS cents FROM fin_transactions GROUP BY currency', period_end: TO };
  for (const surface of ['local MCP', 'remote MCP']) {
    const result = await mcpRead(f, token, surface, 'brain_money_query', raw);
    assert.deepEqual(result.rows, [{ currency:'USD', cents }]);
    assert.equal(result.bank_history_gaps?.length, 1);
    const [gap] = result.bank_history_gaps;
    assert.match(gap.account, /Synthetic Credit Union.*Operating checking.*1111/);
    assert.deepEqual(gap.freshness, { to:TO, data_through:'2026-11-15' });
    assert.equal(gap.last_sync, '2026-11-15');
    assert.equal(gap.connection_unavailable, true);
  }
});
