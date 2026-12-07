import test from 'node:test';
import assert from 'node:assert/strict';
import { createProductFixture } from './product-contract-fixture.mjs';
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
  assert.equal(body.confidence.percent, 0, 'wording cannot promote an unassessed bank reading');
  assert.match(body.answer, /How to check:.*(?:supporting.row|comparison).*unavailable/i);
  assert.match(body.answer, /How to check:.*I can.*(?:check|show).*transactions/i);
});
