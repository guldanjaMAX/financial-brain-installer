import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { sourceModuleHarness } from '../../test/helpers/source-module-harness.mjs';
import { MONEY_ANSWER_INSTRUCTIONS } from '../src/lib/money-query-contract.js';
import { answerText, evidenceNoteText } from '../src/lib/answer-render.js';

const NOW = Date.parse('2026-12-07T19:00:00Z');
const order = /Coverage:.*Missing or counted twice:.*Estimates:.*How to check:/s;
const internal = /This is a system state|Do NOT say|do not answer from your own knowledge|Say that the search/i;

async function ask(t, seeded) {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  let providerCalls = 0;
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'America/Phoenix', AI: {
    async run() { providerCalls++; throw Error('synthetic provider unavailable'); },
  } } });
  t.after(() => f.close());
  if (seeded) {
    f.raw("INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES ('synthetic','Synthetic entity','business','owner_stated','confirmed','2026-11-01')");
    f.raw("INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,mask,feed_mode,provenance,basis_state,recorded_at) VALUES ('cash','synthetic','Synthetic cash','checking','asset','1111','manual','owner_stated','confirmed','2026-11-01')");
    f.raw("INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,payee,provenance,basis_state,recorded_at) VALUES ('nov','cash','2026-11-02',120000,'inflow','Synthetic payer','owner_stated','confirmed','2026-11-03')");
    f.raw("INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_from,covered_to,provenance,basis_state,computed_at,recorded_at) VALUES ('cash','complete','2026-11-01','2026-11-30','owner_stated','confirmed','2026-12-07','2026-12-07')");
  }
  const r = await f.post('/api/rag/think', { q: 'How much money came in last month?' }, { 'X-Admin-Key': f.env.ADMIN_KEY });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(f.seen.sql.some(sql => sql.includes('fin_accounts')), 'real account-scope decision reached');
  const rendered = [answerText(body), evidenceNoteText(body)].filter(Boolean).join('\n');
  assert.match(body.answer, order, 'retain all five parts in the released MCP order');
  assert.doesNotMatch(rendered, /\b(?:cannot answer|can't answer|unable to answer)\b|Confidence: (?:High|Medium|Low)|\b(?:High|Medium|Low) \(\d+%\)/i);
  return { body, rendered, providerCalls };
}

test('missing bank evidence keeps search instructions private on both owner text surfaces', async t => {
  const { body, rendered, providerCalls } = await ask(t, false);
  const gap = body.gaps.find(g => g.type === 'search_unavailable');
  assert.ok(gap, 'actual unavailable-search decision reached');
  assert.ok(providerCalls > 0, 'injected provider failure reached');
  assert.match(gap.detail, internal, 'the diagnostic still contains its internal instructions');
  assert.ok(body.confidence.percent < 90);
  assert.match(rendered, /search is incomplete|search did not complete|completed search/i);
  assert.match(body.answer, /Missing or counted twice:.*Bank statements or synced transactions for 2026-11-01 through 2026-11-30/);
  assert.match(rendered, /impact.*unknown|unknown.*impact/i);
  assert.doesNotMatch(rendered, internal, 'neither answer nor evidence note may echo internal search instructions');
});

test('complete bank reading preserves figures and explicitly names the unavailable comparison', async t => {
  const { body, rendered } = await ask(t, true);
  assert.equal(body.answer_contract.kind, 'ledger', 'real ledger finalizer reached');
  assert.equal(body.ledger.combined_inflow_minor, 120000);
  assert.match(rendered, /1,200\.00/);
  assert.match(rendered, /1111/);
  assert.match(rendered, /2026-11-01 through 2026-11-30/);
  assert.match(body.answer, /^Missing or counted twice: none\r?$/m);
  assert.equal(body.confidence.percent, 0, 'wording cannot promote an unassessed bank reading');
  assert.match(body.answer, /How to check:.*(?:supporting.row|comparison).*unavailable/i);
  assert.match(body.answer, /How to check:.*I can.*(?:check|show).*transactions/i);
});


test('a finalized complete bank footer stays nonempty through all three text sinks', async t => {
  const { body, rendered } = await ask(t, true);
  assert.equal(body.answer_contract.kind, 'ledger', 'real complete ledger finalizer reached');
  const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
  let localCalls=0, remoteCalls=0;
  const { result } = localMcp({ PROFILE:'owner-assistant', call:async()=>{localCalls++;return body;} },
    `runTool('brain_think', {q:'Show the saved reading.'})`);
  const local = await result;
  const url = new URL('https://fixture.invalid/mcp');
  const response = await handleMcp({}, new Request(url, {method:'POST',body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ask',arguments:{question:'Show the saved reading.'}}
  })}), url, {grant:{profile:'librarian'},think:async()=>{remoteCalls++;return body;}});
  const remote = (await response.json()).result;
  assert.equal(localCalls,1,'local answer adapter reached');
  assert.equal(remoteCalls,1,'remote answer adapter reached');
  assert.notEqual(remote.isError,true);
  for(const text of [rendered,local.answer,remote.content[0].text,remote.structuredContent.answer]) {
    assert.match(text,/^Missing or counted twice: none\r?$/m,'ANSWEREXIT requires a nonempty footer value');
    assert.match(text,/1,200\.00/,'exact recorded figure retained');
    assert.match(text,order,'all five answer parts retained');
    assert.doesNotMatch(text,/Confidence:|(?:High|Medium|Low) \(\d+%\)/);
  }
  assert.equal(local.confidence.percent,body.confidence.percent,'the internal score remains unchanged');
  for(const gap of body.confidence.missing) assert.ok(local.confidence.missing.includes(gap),'original missing-evidence assessment retained');
});

test('both MCP money guides explicitly require none when no gap applies', async () => {
  const localMcp = await sourceModuleHarness(new URL('../../components/brain-mcp.mjs', import.meta.url));
  const {result} = localMcp({PROFILE:'owner-assistant',localAsOf:()=>({time_zone:'UTC'})}, `runTool('brain_money_guide', {})`);
  const local = await result;
  const url = new URL('https://fixture.invalid/mcp');
  const response = await handleMcp({},new Request(url,{method:'POST',body:JSON.stringify({
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'brain_money_guide',arguments:{}}
  })}),url,{grant:{profile:'librarian'}});
  const remote=(await response.json()).result;
  assert.equal(typeof local,'string','local guide dispatcher reached');
  assert.equal(typeof remote.structuredContent.guide,'string','remote guide dispatcher reached');
  for(const text of [MONEY_ANSWER_INSTRUCTIONS,local,remote.content[0].text,remote.structuredContent.guide]) {
    assert.match(text,/Write "none" when no gap applies/);
    assert.doesNotMatch(text,/Leave this part empty/);
  }
});
