// "why is there no eastside money after dec 2": the assistant listed the newest five rows of the
// account and read "$3,100.00 | EASTSIDE MARKET LLC RENT" as a deposit. It was the rent the owner
// paid. A whole list says that money in and money out are not told apart; a cut list did not.
// All names and amounts are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { inDollars } from '../src/lib/money-in-dollars.js';

const NOW = Date.parse('2026-12-22T18:00:00Z');
const UNTOLD = /Money in and money out are not told apart here\. Add direction to the query\./;

function shop(t) {
  const f = fixture(t);
  f.env.BRAIN_TIMEZONE = 'America/Phoenix';
  f.account('checking', { mask: '5521' });
  f.row('rent', 'checking', 310_000, { day: '2026-12-02', direction: 'outflow', payee: 'Juniper Market LLC rent' });
  f.row('sales', 'checking', 128_055, { day: '2026-12-02', direction: 'inflow', payee: 'Card sales' });
  f.row('food', 'checking', 73_308, { day: '2026-12-01', direction: 'outflow', payee: 'Fernhill Foods' });
  // What the assistant reads: the reply with its amounts written in dollars, and the note beside them.
  return async (sql, more = {}) => {
    const reply = await queryMoney(f.env, { sql, period_from: '2026-12-01', period_to: '2026-12-22', ...more }, { now: () => NOW });
    return inDollars(reply, sql)(reply).in_dollars;
  };
}

test('a cut list and a single row say that they do not tell money in from money out', async t => {
  const list = shop(t);
  const cut = await list('SELECT posted_on,amount_minor,payee,currency FROM txn ORDER BY posted_on DESC, amount_minor DESC', { max_rows: 2 });
  assert.equal(cut.rows[0], '$3,100.00 | Juniper Market LLC rent');
  assert.match(cut.note, /This is not the whole list, so nothing is added up\. For a total, use SUM in SQL\./);
  assert.match(cut.note, UNTOLD);
  const one = await list('SELECT posted_on,amount_minor,payee,currency FROM txn ORDER BY posted_on DESC, amount_minor DESC LIMIT 1');
  assert.deepEqual(one.rows, ['$3,100.00 | 2026-12-02 | Juniper Market LLC rent']);
  assert.match(one.note, UNTOLD);
});

test('nothing is added where the direction is known, and a whole list keeps its own sentence', async t => {
  const list = shop(t);
  for (const [sql, more] of [
    ['SELECT posted_on,amount_minor,direction,payee,currency FROM txn ORDER BY posted_on DESC, amount_minor DESC', { max_rows: 2 }],
    ["SELECT posted_on,amount_minor,payee,currency FROM txn WHERE direction='outflow' ORDER BY posted_on DESC", { max_rows: 1 }],
    ['SELECT currency,SUM(income_minor) AS income_minor FROM txn GROUP BY currency', {}],
    // One sum over everything is no bank row that could be called a deposit. Its reply stays as short as it was.
    ['SELECT currency,SUM(amount_minor) AS cents FROM txn GROUP BY currency', {}],
  ]) assert.doesNotMatch((await list(sql, more)).note, /told apart/, sql);
  const whole = await list('SELECT posted_on,amount_minor,payee,currency FROM txn ORDER BY posted_on DESC');
  assert.match(whole.note, /Money in and money out are not told apart here, so nothing is added up\. Add direction to the query\.$/);
  assert.equal(whole.note.match(/told apart/g).length, 1);
});
