import test from 'node:test';
import assert from 'node:assert/strict';
import { book } from './helpers/balances-high-fixture.mjs';
import { connectorScopedEnvironment } from '../src/lib/connector-read-boundary.js';

// SQLite reads a no-break space as a letter, not as a gap. Shrinking it to a
// plain space split one name into two: one question was refused, another
// answered with the neighbouring column under the wrong label.
test('a limited connection reads the column it named when the name holds a no-break space', async t => {
  const f = book(t), NB = '\u00a0', sent = [];
  for (const slug of ['oak', 'ash']) { f.account(slug); f.connection(slug); for (const cents of [10, 7, 3]) f.row(slug, cents); }
  f.run("UPDATE fin_transactions SET source_feed='bank-feed:'||account_slug");
  const DB = { ...f.env.DB, prepare: sql => { sent.push(sql); return f.env.DB.prepare(sql); } };
  const { env } = await connectorScopedEnvironment({ ...f.env, DB }, { dataBoundary: { categories: [null],
    sources: ['bank-feed:oak'], accounts: [{ tenant_id: 'primary', account_slug: 'oak' }] } });
  const read = async sql => (await env.DB.prepare(sql).all()).results.map(row => ({ ...row }));
  assert.deepEqual(await read(`SELECT paid${NB}count FROM (SELECT SUM(amount_minor) AS paid, COUNT(*) AS "paid${NB}count" FROM fin_transactions)`),
    [{ [`paid${NB}count`]: 3 }]);
  assert.deepEqual(await read(`SELECT COUNT(*) AS payments${NB}seen FROM fin_transactions`), [{ [`payments${NB}seen`]: 3 }]);
  // Plain gaps still shrink, so the statement stays short for Cloudflare.
  assert.ok(!/\n| {2}/.test(sent.at(-1)), 'plain gaps shrink to one space');
});
