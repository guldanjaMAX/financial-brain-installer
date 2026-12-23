import assert from 'node:assert/strict';
import test from 'node:test';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { removeImportedAccount } from '../src/lib/fin-ledger-maintenance.js';
import { financialPictureInventory } from '../src/lib/financial-picture.js';

const NOW = '2026-12-10T15:02:00.000Z';
const importFile = async (f, name, lines) => {
  const envelope = readBankExport(['Date,Description,Debit,Credit', ...lines, ''].join('\n'),
    { name, format: 'csv', accountHint: { accountKey: 'house-older', institution: 'Example Bank', accountKind: 'checking' } });
  assert.equal((await importBankExport(f.env, envelope, { entitySlug: 'owner-business', now: NOW })).imported, true);
};
// What blocks the financial picture in the two sections that read accounts and their dates.
const blocks = async f => {
  const { body } = await financialPictureInventory(f.env, { sections: ['accounts', 'periods'] });
  return ['accounts', 'periods'].map(name => { const { state, counts } = body.sections[name].reference_integrity;
    return [name, state, Object.keys(counts).filter(key => counts[key])]; });
};
const clear = [['accounts', 'clear', []], ['periods', 'clear', []]];

test('K5: a bank file that was taken back out does not block the financial picture', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  const f = await createProductFixture({ env: {} });
  t.after(() => f.close());
  seedOwnedEntity(f, 'owner-business', 'Synthetic business');
  await importFile(f, 'wrong.csv', ['2026-10-03,SYNTHETIC STRANGER,777.00,', '2026-11-14,SYNTHETIC STRANGER PAY,,1234.00']);
  assert.deepEqual(await blocks(f), clear);
  const plan = await removeImportedAccount(f.env, { accountSlug: 'house-older', now: NOW });
  assert.equal((await removeImportedAccount(f.env, { accountSlug: 'house-older', dryRun: false, approve: plan.plan_hash, now: NOW })).complete, true);
  assert.deepEqual(await blocks(f), clear);
  await importFile(f, 'right.csv', ['2026-10-03,SYNTHETIC GROCER,50.00,', '2026-11-14,SYNTHETIC PAY,,900.00']);
  assert.deepEqual(await blocks(f), clear);
  // A link to an older row, or to a row that is not there, is still a broken one.
  f.raw("UPDATE fin_accounts SET superseded_by_id=999999 WHERE account_slug='house-older' AND superseded_by_id=id");
  assert.deepEqual((await blocks(f))[0], ['accounts', 'blocking', ['account_supersession_target']]);
});
