import assert from 'node:assert/strict';
import test from 'node:test';
import { createProductFixture, seedOwnedEntity } from './product-contract-fixture.mjs';
import { readBankExport } from '../../ingest/bank-export.mjs';
import { importBankExport } from '../src/lib/fin-import.js';
import { removeImportedAccount } from '../src/lib/fin-ledger-maintenance.js';
import { parseLedgerRemoveArgs, runLedgerRemove } from '../../operations/ledger-rekey.mjs';

const NOW = '2026-12-10T15:02:00.000Z';
const AUGUST = ['2026-08-03,SYNTHETIC GROCER,50.00,', '2026-08-14,SYNTHETIC PAY,,900.00'];
const OCTOBER = ['2026-10-03,SYNTHETIC STRANGER,777.00,', '2026-10-14,SYNTHETIC STRANGER PAY,,1234.00'];

// A live account links to only one older account, so all its older files go into that one.
for (const [name, files, count] of [['one bank file', [AUGUST], 1], ['two bank files', [AUGUST, OCTOBER], 2], ['the same bank file twice', [AUGUST, AUGUST], 1]])
  test(`K6: taking out an account with ${name} says how many files go`, async t => {
    t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
    const f = await createProductFixture({ env: {} });
    t.after(() => f.close());
    seedOwnedEntity(f, 'owner-business', 'Synthetic business');
    for (const lines of files) {
      const envelope = readBankExport(['Date,Description,Debit,Credit', ...lines, ''].join('\n'),
        { name: 'older.csv', format: 'csv', accountHint: { accountKey: 'house-older', institution: 'Example Bank', accountKind: 'checking' } });
      assert.equal((await importBankExport(f.env, envelope, { entitySlug: 'owner-business', now: NOW })).imported, true);
    }
    const said = [], run = (...rest) => runLedgerRemove(parseLedgerRemoveArgs(['remove-import', 'synthetic.manifest.json', '--account', 'house-older', ...rest]), {
      manifest: { brain: { domain: 'brain.invalid' } }, credential: () => 'k'.repeat(64), write: line => said.push(line),
      fetchImpl: async (_url, init) => { const body = JSON.parse(init.body);
        return Response.json(await removeImportedAccount(f.env, { accountSlug: body.account_slug, dryRun: body.dry_run, approve: body.approve, now: NOW })); } });
    const preview = await run('--preview');
    assert.deepEqual([preview.files, preview.rows], [count, 2 * count]);
    assert.match(said.at(-1), count === 1 ? /all 2 imported payments of the 1 bank file in this account/ : /all 4 imported payments of all 2 bank files in this account.*import the others again/);
    assert.equal((await run('--apply', '--approve', preview.plan_hash)).complete, true);
    assert.match(said.at(-1), count === 1 ? /The file can be imported again/ : /all 2 bank files.*import the right ones again/i);
    assert.equal(f.first('SELECT COUNT(*) AS n FROM fin_transactions WHERE superseded_by_id IS NULL').n, 0);
  });
