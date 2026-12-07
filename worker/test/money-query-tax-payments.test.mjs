import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { handleMcp } from '../src/lib/mcp-endpoint.js';
import { handleMoneyQuery, queryMoney } from '../src/lib/money-query.js';
import { boundMoneyQueryReply, moneyReplyBytes } from '../src/lib/money-query-contract.js';

const preset = { preset: 'tax_payments' };
const read = (f, args = {}) => queryMoney(f.env, { ...preset, ...args }, { now: () => Date.parse('2027-01-01T05:00:00Z') });

test('tax payments list 25 rows by default and let an explicit request recover the full list', async t => {
  const f = fixture(t);
  f.account('bank');
  for (let day = 1; day <= 28; day++) {
    f.row(`tax-${day}`, 'bank', day * 100, {
      day: `2026-02-${String(day).padStart(2, '0')}`, direction: 'outflow', payee: 'IRS',
    });
  }
  const limited = await read(f, {year:2026});
  assert.equal(limited.row_count, 25);
  assert.equal(limited.truncated, true);
  assert.match(limited.note, /This list is partial.*Increase max_rows/);
  const expanded = await read(f, {year:2026,max_rows:28});
  assert.equal(expanded.row_count, 28);
  assert.equal(expanded.truncated, false);
  assert.deepEqual(expanded.rows.slice(0, 25), limited.rows);
  assert.equal(expanded.groups[0].subtotal_minor, 40_600);
});

test('tax payments list posted rows and name the proved transfer and linked feed copy', async t => {
  const f = fixture(t);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  f.account('bank', { mask: '1111' });
  f.account('statement', { mode: 'manual', mask: '1111' });
  f.account('tax-reserve', { kind: 'savings', mask: '2222' });
  f.link('statement', 'bank');
  f.coverage('bank', '2026-01-01', '2026-12-31');
  f.row('irs', 'bank', 125_000, { day: '2026-01-15', direction: 'outflow', payee: 'IRS', memo: 'ACH IRS TAX PMT' });
  f.row('irs-copy', 'statement', 125_000, { day: '2026-01-15', direction: 'outflow', payee: 'IRS', memo: 'ACH IRS TAX PMT' });
  f.row('state', 'bank', 27_500, { day: '2026-04-15', direction: 'outflow', payee: 'AZ Department of Revenue' });
  f.row('irs-second', 'bank', 50_000, { day: '2026-06-15', direction: 'outflow', payee: 'IRS' });
  f.row('tax-transfer', 'bank', 90_000, { day: '2026-06-20', direction: 'outflow', category: 'Taxes', memo: 'TRANSFER FROM X1111 TO X2222' });
  f.row('tax-transfer-in', 'tax-reserve', 90_000, { day: '2026-06-20', memo: 'TRANSFER FROM X1111 TO X2222' });
  f.row('refund', 'bank', 10_000, { day: '2026-06-22', payee: 'IRS', memo: 'TAX REFUND' });
  f.row('pending', 'bank', 8_000, { day: '2026-07-01', direction: 'outflow', payee: 'IRS', pending: 1 });
  f.row('prior-year', 'bank', 42_000, { day: '2025-12-31', direction: 'outflow', payee: 'EFTPS' });
  f.row('next-year', 'bank', 55_000, { day: '2027-01-01', direction: 'outflow', payee: 'U.S. Treasury' });

  const result = await read(f);
  assert.equal(result.year, 2026, 'default year follows the owner calendar across the UTC year boundary');
  assert.deepEqual(result.window, { from: '2026-01-01', through: '2026-12-31' });
  assert.deepEqual(result.rows.map(r => [r.txn_uid, r.posted_on, r.payee, r.amount_minor, r.amount, r.account_last4, r.type_status, r.tax_type]), [
    ['irs', '2026-01-15', 'IRS', 125_000, 1250, '1111', 'type_unproved', null],
    ['state', '2026-04-15', 'AZ Department of Revenue', 27_500, 275, '1111', 'type_unproved', null],
    ['irs-second', '2026-06-15', 'IRS', 50_000, 500, '1111', 'type_unproved', null],
  ]);
  assert.deepEqual(result.excluded.map(r => [r.txn_uid, r.exclusion_reason, r.amount_minor, r.account_last4]), [
    ['irs-copy', 'duplicate', 125_000, '1111'], ['tax-transfer', 'own_transfer', 90_000, '1111'],
  ]);
  assert.deepEqual(result.groups.map(g => [g.payee, g.currency, g.count, g.subtotal_minor]), [
    ['IRS', 'USD', 2, 175_000], ['AZ Department of Revenue', 'USD', 1, 27_500],
  ]);
  const coverage = await queryMoney(f.env, { preset: 'year_coverage', year: 2026 },
    { now: () => Date.parse('2027-01-01T05:00:00Z') });
  assert.equal(coverage.preset, 'year_coverage', 'both presets reach their own real reader');
  assert.ok(coverage.rows.some(row => row.account_slug === 'bank' && row.months[0].row_count === 1));
  assert.equal((await read(f)).rows.length, 3, 'the tax preset still works after year coverage');
  const prior = await read(f, { year: 2025 });
  assert.deepEqual(prior.rows.map(r => r.txn_uid), ['prior-year']);

  const limited = await read(f, { max_rows: 1 });
  assert.equal(limited.truncated, true);
  assert.match(limited.note, /This list is partial.*Increase max_rows/);
  assert.deepEqual(limited.groups.map(g => [g.count, g.subtotal_minor]), [[1, 125_000]]);
  const bounded = boundMoneyQueryReply(result, moneyReplyBytes, 4000);
  assert.ok(moneyReplyBytes(bounded) <= 4000);
  assert.equal(bounded.byte_limited, true);
  assert.equal(bounded.row_count, bounded.rows.length);
  for (const group of bounded.groups) {
    const shown = bounded.rows.filter(r => r.payee === group.payee && r.currency === group.currency);
    assert.equal(group.count, shown.length);
    assert.equal(group.subtotal_minor, shown.reduce((total, row) => total + row.amount_minor, 0));
  }
});

test('tax payments honor stored owner categories and leave bank hints unproved', async t => {
  const f = fixture(t);
  f.account('bank');
  f.account('yen', { mask: '3333', currency: 'JPY' });
  for (const [uid, category] of [
    ['federal', 'Estimated federal'], ['state', 'Estimated state'], ['payroll', 'Payroll taxes'],
    ['other', 'Sales tax'], ['dismissed', 'Not tax'], ['hint', 'Estimated federal'],
  ]) f.row(uid, 'bank', 1500, { direction: 'outflow', payee: 'IRS', category });
  f.row('yen', 'yen', 1500, { direction: 'outflow', payee: 'IRS', currency: 'JPY' });
  f.row('unrelated', 'bank', 1500, { direction: 'outflow', payee: 'Staff', category: 'Payroll' });
  f.run("UPDATE fin_transactions SET category_basis_state='proposed' WHERE txn_uid='hint'");

  const response = await handleMoneyQuery(f.env, new Request('https://unit.test/money', {
    method: 'POST', body: JSON.stringify({ ...preset, year: 2026 }),
  }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.rows.map(r => [r.txn_uid, r.type_status, r.tax_type]), [
    ['federal', 'confirmed', 'estimated_federal'], ['state', 'confirmed', 'estimated_state'],
    ['payroll', 'confirmed', 'payroll'], ['other', 'confirmed', 'other'], ['hint', 'type_unproved', null], ['yen', 'type_unproved', null],
  ]);
  assert.deepEqual(result.excluded.map(r => [r.txn_uid, r.tax_type, r.exclusion_reason]), [['dismissed', 'not_tax', 'owner_confirmed_not_tax']]);
  assert.deepEqual(result.groups.map(g => [g.currency, g.count, g.subtotal_minor]), [['USD', 5, 7500], ['JPY', 1, 1500]]);
  const url = new URL('https://unit.test/mcp');
  const remote = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
    id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: { ...preset, year: 2026 } },
  }) }), url, { grant: { profile: 'librarian' } });
  const payload = JSON.parse((await remote.json()).result.content[0].text);
  assert.deepEqual(payload.rows, result.rows);
  assert.deepEqual(payload.excluded, result.excluded);
  await assert.rejects(read(f, { year: '2026' }), { code: 'MONEY_QUERY_INVALID', reason: 'year' });
  await assert.rejects(read(f, { sql: 'SELECT 1' }), { code: 'MONEY_QUERY_INVALID', reason: 'preset' });
  assert.ok(f.calls.every(sql => !/^\s*(?:UPDATE|INSERT|DELETE)\b/i.test(sql)));
});

test('tax payments retain mirrored unlinked rows until account identity is confirmed', async t => {
  const f = fixture(t);
  f.account('live');
  f.account('import', { mode: 'manual' });
  f.row('irs-live', 'live', 125_000, { direction: 'outflow', payee: 'IRS' });
  f.row('irs-import', 'import', 125_000, { direction: 'outflow', payee: 'IRS' });
  const weak = await read(f, { year: 2026 });
  assert.equal(weak.rows.length, 2);
  assert.equal(weak.excluded.length, 0);

  for (let day = 3; day <= 6; day++) {
    for (const account of ['live', 'import']) {
      f.row(`${account}-${day}`, account, day * 100, { day: `2026-10-0${day}`, direction: 'outflow', payee: 'Coffee' });
    }
  }
  const unlinkedMirror = await read(f, { year: 2026 });
  assert.equal(unlinkedMirror.rows.length, 2, 'mirrored wording cannot prove the same account');
  assert.equal(unlinkedMirror.excluded.length, 0);
  f.link('import', 'live');
  const mirror = await read(f, { year: 2026 });
  assert.deepEqual(mirror.rows.map(r => [r.txn_uid, r.type_status]), [['irs-live', 'type_unproved']]);
  assert.deepEqual(mirror.excluded.map(r => [r.txn_uid, r.exclusion_reason, r.exclusion_basis]), [
    ['irs-import', 'duplicate', 'duplicate_feed'],
  ]);
});

test('tax payments show next-January memo matches as separate unproved candidates', async t => {
  const f = fixture(t);
  f.account('personal', { mask: '3333', entity: 'household', mode: 'manual' });
  f.coverage('personal', '2025-01-01', '2025-12-31');
  for (const day of ['2025-01-15', '2025-04-15', '2025-06-16', '2025-09-15']) {
    f.row(`tax-${day}`, 'personal', 250_000, { day, direction: 'outflow', payee: 'IRS', memo: 'USATAXPYMT estimated tax 2025' });
  }
  f.row('tax-next-january', 'personal', 250_000, {
    day: '2026-01-15', direction: 'outflow', payee: 'IRS', memo: 'Estimated federal tax for 2025',
  });
  f.row('tax-month-end', 'personal', 30_000, {
    day: '2026-01-31', direction: 'outflow', payee: 'IRS', memo: 'Tax for 2025', category: 'Estimated federal',
  });
  for (const [uid, day, memo, payee, pending] of [
    ['different-year', '2026-01-16', 'Estimated federal tax for 2026', 'IRS', 0],
    ['year-in-reference', '2026-01-17', 'Reference 20250', 'IRS', 0],
    ['unrelated-payment', '2026-01-18', '2025 subscription', 'Software', 0],
    ['pending-tax', '2026-01-19', 'Tax for 2025', 'IRS', 1],
    ['dismissed-tax', '2026-01-20', 'Tax for 2025', 'IRS', 0],
    ['too-late', '2026-02-01', 'Tax for 2025', 'IRS', 0],
  ]) f.row(uid, 'personal', 10_000, { day, direction: 'outflow', payee, memo, pending });
  f.run("UPDATE fin_transactions SET category='Not tax' WHERE txn_uid='dismissed-tax'");

  const args = { preset: 'tax_payments', year: 2025, time_zone: 'America/Phoenix' };
  const url = new URL('https://unit.test/mcp');
  const response = await handleMcp(f.env, new Request(url, { method: 'POST', body: JSON.stringify({
    id: 1, method: 'tools/call', params: { name: 'brain_money_query', arguments: args },
  }) }), url, { grant: { profile: 'librarian' } });
  const result = JSON.parse((await response.json()).result.content[0].text);
  assert.equal(result.row_count, 4);
  assert.deepEqual(result.window, { from: '2025-01-01', through: '2025-12-31' });
  assert.deepEqual(result.groups.map(g => [g.count, g.subtotal_minor]), [[4, 1_000_000]]);
  assert.ok(result.adjacent_january_candidates, 'the preset surfaces the next-January candidate found by year-end probes 08/33');
  assert.deepEqual(result.adjacent_january_candidates.map(r => [r.txn_uid, r.candidate_label, r.amount_minor, r.account_last4, r.type_status, r.tax_type]), [
    ['tax-next-january', 'possibly for 2025, paid 2026-01-15', 250_000, '3333', 'type_unproved', null],
    ['tax-month-end', 'possibly for 2025, paid 2026-01-31', 30_000, '3333', 'type_unproved', null],
  ]);

  const limited = await queryMoney(f.env, { ...args, max_rows: 5 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.groups[0].subtotal_minor, 1_000_000);
  assert.deepEqual(limited.adjacent_january_candidates.map(r => r.txn_uid), ['tax-next-january']);
  const budget = moneyReplyBytes(result) + 1000;
  const bounded = boundMoneyQueryReply({ ...result, note: 'x'.repeat(budget) }, moneyReplyBytes, budget);
  assert.ok(moneyReplyBytes(bounded) <= budget);
  assert.equal(bounded.byte_limited, true);
  assert.deepEqual(bounded.groups, result.groups);
  assert.deepEqual(bounded.adjacent_january_candidates, result.adjacent_january_candidates);
});
