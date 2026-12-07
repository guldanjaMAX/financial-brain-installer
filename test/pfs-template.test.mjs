import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ownerSourceRows } from '../operations/owner-checklist.mjs';
import { createProductFixture, seedOwnedEntity } from '../worker/test/product-contract-fixture.mjs';

test('the shipped PFS checklist preserves all nine schedules and the evidence limits', () => {
  const recipe = readFileSync(new URL('../templates/reports/personal-financial-statement.md', import.meta.url), 'utf8');
  for (let schedule = 1; schedule <= 9; schedule++) assert.match(recipe, new RegExp(`Schedule ${schedule}\\b`));
  for (const required of ['brain_money_overview', 'brain_money_guide', 'brain_money_query', 'brain_search', 'missing: need', 'Never count both LLC equity', 'five parts', 'internal']) assert.ok(recipe.includes(required), required);
  assert.match(recipe, /Personal, Property Entity A, Property Entity B, Operating Entity/);
  assert.match(recipe, /identity\/contact fields/);
  assert.match(recipe, /24/);
});

test('a saved four-scope PFS summary reruns real money evidence and retains unknown net worth', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-08T19:30:00Z') });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('No endpoint contact'); });
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'America/Phoenix' } });
  t.after(() => f.close());
  const scopes = ['personal', 'property-a', 'property-b', 'operating'];
  const lines = [];
  for (const [i, entity] of scopes.entries()) {
    seedOwnedEntity(f, entity, 'Synthetic ' + entity);
    for (const [kind, role, amount] of [['checking', 'asset', (i + 1) * 100000], ['loan', 'liability', (i + 1) * 25000]]) {
      const slug = `${entity}-${kind}`;
      f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,mask,account_kind,balance_role,currency,feed_mode,provenance,basis_state,recorded_at)
        VALUES (?,?,?,?,?,?,'USD','manual','owner_stated','confirmed','2026-12-08')`, slug, entity, slug, '1234', kind, role);
      f.raw(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at)
        VALUES (?,'2026-12-08',?,'USD','owner_stated','confirmed','2026-12-08')`, slug, amount);
      lines.push({ id: slug, label: `${entity} ${kind}`, currency: 'USD', source: { kind: 'money', measure: 'balance', account_slug: slug, balance_role: role } });
    }
  }
  // An unrelated entity must not enter the four confirmed scopes.
  seedOwnedEntity(f, 'outside', 'Synthetic outside');
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,currency,feed_mode,provenance,basis_state,recorded_at)
    VALUES ('outside-cash','outside','Outside','checking','asset','USD','manual','owner_stated','confirmed','2026-12-08')`);
  f.raw(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at)
    VALUES ('outside-cash','2026-12-08',99999999,'USD','owner_stated','confirmed','2026-12-08')`);
  const recipe = { name: 'PFS', owner_wording: 'Show each confirmed entity separately and name missing PFS evidence.',
    date_rule: 'fixed', fixed_as_of: '2026-12-08', entity_filter: scopes, output_shape: 'table',
    sections: [{ title: 'Dated balances by entity', lines }, { title: 'PFS completeness', lines: [
      { id: 'net-worth', label: 'Full net worth', currency: 'USD', source: { kind: 'missing', need: 'complete dated assets, liabilities, ownership shares and all nine PFS schedules' } },
      { id: 'annual-income', label: 'Year-to-date income', currency: 'USD', source: { kind: 'missing', need: 'income evidence from 2026-01-01 through 2026-12-08; December bank receipts alone do not establish annual income' } },
    ] }] };
  const call = async args => {
    const response = await f.post('/api/admin/brain/reports', args, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await call({ action: 'save', request_id: 'pfs-save', recipe })).version, 1);
  assert.deepEqual((await call({ action: 'list' })).reports[0].recipe, recipe);
  const before = f.seen.sql.length;
  let report = await call({ action: 'run', name: 'PFS', format: 'csv' });
  assert.ok(f.seen.sql.slice(before).some(sql => sql.includes('fin_balance_snapshots')), 'actual saved-report money decision was reached');
  assert.deepEqual(report.lines.slice(0, 8).map(l => l.amount_minor), ['100000','25000','200000','50000','300000','75000','400000','100000']);
  assert.equal(report.lines[8].amount_minor, null);
  assert.equal(report.lines[9].amount_minor, null);
  assert.match(report.markdown, /missing: need complete dated assets/);
  assert.doesNotMatch(report.markdown + report.csv, /999,999\.99|confidence|\b(?:High|Medium|Low)\b|cannot answer|refused/i);
  for (const part of ['As of', 'Coverage:', 'Missing or counted twice:', 'Estimates:', 'How to check:']) assert.ok(report.markdown.includes(part), part);
  f.raw("UPDATE fin_balance_snapshots SET current_minor=110000 WHERE account_slug='personal-checking'");
  report = await call({ action: 'run', name: 'PFS' });
  assert.equal(report.lines[0].amount_minor, '110000', 'a fresh run reads changed observations');
  f.raw("DELETE FROM fin_balance_snapshots WHERE account_slug='property-b-checking'");
  const beforeMissing = f.seen.sql.length;
  report = await call({ action: 'run', name: 'PFS' });
  assert.ok(f.seen.sql.slice(beforeMissing).some(sql => sql.includes('property-b-checking')), 'the missing account reached the money decision');
  assert.equal(report.lines[4].amount_minor, null, 'absence is unknown, never zero');
  assert.equal(report.lines[0].amount_minor, '110000', 'other available figures survive');
  assert.equal(report.internal_confidence.percent, 0);
  assert.equal((await call({ action: 'list' })).reports[0].version, 1, 'runs do not mutate saved layout');
});

async function runThinPfs(t, { unconfirmedAppraisal = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-08T19:30:00Z') });
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: 'America/Phoenix' } });
  t.after(() => f.close());
  seedOwnedEntity(f, 'personal', 'Synthetic personal');
  f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,account_kind,balance_role,currency,feed_mode,provenance,basis_state,recorded_at)
    VALUES ('personal-bank','personal','Synthetic checking','checking','asset','USD','manual','owner_stated','confirmed','2026-12-08')`);
  f.raw(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,provenance,basis_state,recorded_at)
    VALUES ('personal-bank','2026-12-08',100000,'USD','owner_stated','confirmed','2026-12-08')`);
  const line = (id, label, source) => ({ id, label, currency: 'USD', source });
  const properties = [1, 2, 3, 4].map(n => line(`property-${n}`, `Property ${n}`,
    { kind: 'missing', need: `dated appraisal and ownership evidence for property ${n}` }));
  const lines = [line('cash', 'Bank balance', { kind: 'money', measure: 'balance', account_slug: 'personal-bank', balance_role: 'asset' }),
    ...properties, line('loans', 'Mortgage and other loan principal', { kind: 'missing', need: 'dated outstanding loan principal' }),
    line('net-worth', 'Full net worth', { kind: 'missing', need: 'complete assets, liabilities and ownership shares' })];
  if (unconfirmedAppraisal) {
    const quote = 'Appraisal as of 2026-12-08: USD 250000.00';
    f.raw(`INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash,text_reliable)
      VALUES ('upload:appraisal','upload','appraisal','Synthetic appraisal',?, ?,1)`, Date.now(), 'a'.repeat(64));
    f.raw(`INSERT INTO chunks(chunk_uid,doc_uid,chunk_ix,text,source)
      VALUES ('appraisal:0','upload:appraisal',0,?,'upload')`, quote);
    lines.push(line('appraisal', 'Property 4 appraisal (owner not confirmed)',
      { kind: 'document', document_id: 'upload:appraisal', quote, amount: '250000.00', as_of: '2026-12-08' }),
    line('asset-total', 'Assets including appraisal', { kind: 'sum', line_ids: ['cash', 'appraisal'] }));
  }
  const call = async args => {
    const response = await f.post('/api/admin/brain/reports', args, { 'X-Admin-Key': f.env.ADMIN_KEY });
    assert.equal(response.status, 200);
    return response.json();
  };
  const recipe = { name: 'Thin PFS', owner_wording: 'Show confirmed values and missing evidence.', date_rule: 'fixed',
    fixed_as_of: '2026-12-08', entity_filter: ['personal'], output_shape: 'table', sections: [{ title: 'PFS inputs', lines }] };
  assert.equal((await call({ action: 'save', request_id: 'thin-pfs', recipe })).version, 1);
  const report = await call({ action: 'run', name: recipe.name });
  return { report, sql: f.seen.sql };
}

test('one bank, four properties and no loan feeds give a bank figure and unknown full net worth', async t => {
  const { report } = await runThinPfs(t);
  assert.equal(report.status, 'partial');
  assert.deepEqual(report.lines.map(line => line.amount_minor), ['100000', null, null, null, null, null, null]);
  assert.match(report.markdown, /Mortgage and other loan principal \| missing: need dated outstanding loan principal/);
  assert.match(report.markdown, /Full net worth \| missing: need complete assets, liabilities and ownership shares/);
});

test('a property appraisal with no confirmed owner is excluded from totals', async t => {
  const { report, sql } = await runThinPfs(t, { unconfirmedAppraisal: true });
  assert.ok(sql.some(statement => statement.includes('FROM documents d JOIN chunks c')));
  assert.deepEqual(report.lines.slice(-2).map(line => [line.amount_minor, line.sources.length]), [[null, 0], [null, 0]]);
  assert.match(report.markdown, /Property 4 appraisal \(owner not confirmed\) \| missing: need one readable, entity-matched dated quote/);
});

test('a scheduled source resuming a failed refresh shows catching up with recorded progress', () => {
  const now = Date.parse('2026-12-08T19:30:00Z');
  const options = { now, daily: { runnable: true, sourceNames: ['gmail'] } };
  const source = { name: 'gmail', kind: 'gmail', state: 'broken', continuation: 'catching_up' };
  assert.match(ownerSourceRows([source], options)[0], /^Needs you: Gmail/);
  const progressing = { ...source, coverage: { last_progress_at: '2026-12-08T18:00:00Z' } };
  assert.match(ownerSourceRows([progressing], options)[0],
    /^Catching up: Gmail.*caught-up-through date has not been recorded.*next scheduled run and finish on its own\.$/);
});
