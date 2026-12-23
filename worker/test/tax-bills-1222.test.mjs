import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';

const list = async f => (await queryMoney(f.env, { preset: 'tax_payments', year: 2026 }, { now: () => Date.parse('2026-12-22T18:00:00Z') }));
const uids = result => result.rows.map(row => row.txn_uid);

test('property, payroll and state tax payments are in the list', async t => {
  const f = fixture(t);
  f.account('bank');
  const bills = [['irs', 'IRS USATAXPYMT FORM 1041', 'IRS'], ['property', 'MARICOPA COUNTY TREASURER PROPERTY TAX', 'Maricopa County Treasurer'], ['county', 'MARICOPA COUNTY TREASURER', null],
    ['payroll', 'GUSTO TAX PAYROLL TAX', 'Gusto Tax'], ['state', 'AZ DEPT OF REV TPT PAYMENT', null], ['california', 'CDTFA EPMT', null], ['adp', 'ADP TAX 401K', 'ADP'], ['liberty county', 'LIBERTY COUNTY TAX COLLECTOR', null],
    // The company name in a bank text holds 16 characters.
    ['georgia', 'GA DEPT OF REVEN GTC PAYMT', null], ['virginia', 'VA DEPT TAXATION', null], ['washington', 'WA ST DEPT REV 4411', null], ['california payroll', 'EDD EFT PAYMENT', null]];
  bills.forEach(([uid, memo, payee], i) => f.row(uid, 'bank', 10000 + i, { day: `2026-${String(i + 1).padStart(2, '0')}-15`, direction: 'outflow', memo, payee }));
  const result = await list(f);
  assert.deepEqual(uids(result), bills.map(([uid]) => uid));
  assert.ok(result.rows.every(row => row.type_status === 'type_unproved' && row.tax_type === null), 'the type stays unproved');
});

test('help with taxes, tax savings and money back are not tax payments', async t => {
  const f = fixture(t);
  f.account('bank');
  [['prep', 'H&R BLOCK TAX', 'H&R Block'], ['service', 'JACKSON HEWITT TAX SERVICE', null], ['cpa', 'RIVERA CPA TAX PREPARATION', null], ['relief', 'CLEAR TAX RELIEF', null], ['chain', 'LIBERTY TAX 4411', 'Liberty Tax'],
    ['office', 'RIVERA TAX ASSOCIATES', null], ['pros', 'DESERT TAX PROS', 'Desert Tax Pros'],
    // Business tenants in Arizona pay their landlord "rent + tax" in one sum.
    ['rent', 'JUNE RENT + TAX SUITE 4', 'Palo Verde Properties'], ['lease', 'STORE LEASE INCL TAX', null],
    ['moved', 'TRANSFER TO TAX SAVINGS 7743', null], ['taxi', 'YELLOW TAXI 88', null], ['antiques', 'COUNTY TREASURES ANTIQUES', null], ['gardener', 'EDD THOMPSON LAWN CARE', null], ['shop', 'SAFEWAY 1711', 'Safeway']].forEach(([uid, memo, payee], i) =>
    f.row(uid, 'bank', 5000 + i, { day: '2026-03-' + String(i + 1).padStart(2, '0'), direction: 'outflow', memo, payee }));
  // The owner's own account for taxes, connected (7743) or not (9120).
  f.account('for-taxes', { kind: 'savings', mask: '7743' });
  f.row('own out', 'bank', 7000, { day: '2026-05-05', direction: 'outflow', memo: 'ONLINE BANKING PAYMENT TO TAX ACCT 7743' });
  f.row('own in', 'for-taxes', 7000, { day: '2026-05-05', memo: 'ONLINE BANKING PAYMENT FROM CHECKING 1111' });
  f.row('own, not connected', 'bank', 7100, { day: '2026-05-06', direction: 'outflow', memo: 'XFER TO TAX ACCT 9120' });
  f.row('back', 'bank', 9000, { day: '2026-04-08', memo: 'IRS TREAS 310 TAX REF' });
  assert.deepEqual(uids(await list(f)), []);
});
