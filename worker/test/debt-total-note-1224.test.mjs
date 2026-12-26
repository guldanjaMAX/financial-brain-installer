// The debt records hold loans and other recorded debts. Card balances are kept
// with their accounts, so a total from the debt records says what it leaves out.
// Invented data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { book, NOW } from './helpers/balances-high-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { boundMoneyQueryReply, MONEY_GUIDE } from '../src/lib/money-query-contract.js';

const NOTE = 'This leaves out card balances and any debt that is not linked or recorded.';
function debts(t) {
  const f = book(t);
  f.account('card', { kind:'card', mask:'2222' });
  f.snapshot('card', '2026-11-13', 45000, { provenance:'extracted' });
  for (const [uid, kind, cents] of [['loan', 'loan', 8000000], ['line', 'line_of_credit', 1200000], ['lent', 'note_receivable', 300000]])
    f.run(`INSERT INTO fin_obligations(obligation_uid,entity_slug,kind,label,balance_minor,balance_as_of,currency,provenance,basis_state,recorded_at)
      VALUES (?,'business',?,?,?,'2026-11-13','USD','owner_stated','confirmed','2026-11-13T12:00:00Z')`, uid, kind, 'Synthetic ' + uid, cents);
  return { ...f, ask:sql => queryMoney(f.env, { sql }, { now:() => NOW }) };
}

test('a total from the debt records says that card balances and unlinked debts are left out', async t => {
  const { ask } = debts(t);
  const total = await ask("SELECT currency,SUM(balance_minor) AS owed_minor FROM fin_obligations WHERE superseded_by_id IS NULL AND kind<>'note_receivable' GROUP BY currency");
  assert.equal(total.rows[0].owed_minor, 9200000, 'the total itself is unchanged');
  assert.equal(total.debt_note, NOTE);
  const list = await ask('SELECT kind,label,balance_minor,balance_as_of FROM fin_obligations WHERE superseded_by_id IS NULL');
  assert.equal(list.row_count, 3);
  assert.equal(list.debt_note, NOTE);
  assert.equal((await ask('SELECT * FROM fin_obligations')).debt_note, NOTE);
});

test('other questions carry no such line', async t => {
  const { ask } = debts(t);
  for (const sql of ['SELECT COUNT(*) AS n FROM fin_obligations', "SELECT label,end_on FROM fin_obligations",
    "SELECT SUM(balance_minor) AS lent_minor FROM fin_obligations WHERE kind='note_receivable'",
    'SELECT account_slug,current_minor,as_of_date FROM fin_balance_snapshots'])
    assert.equal('debt_note' in await ask(sql), false, sql);
});

test('a query that also reads the card balances is not told that they are missing', async t => {
  const { ask } = debts(t);
  const both = await ask(`SELECT 'debt' AS source,SUM(balance_minor) AS owed_minor FROM fin_obligations WHERE superseded_by_id IS NULL AND kind<>'note_receivable'
    UNION ALL SELECT 'card',SUM(current_minor) FROM fin_balance_snapshots WHERE account_slug='card'`);
  assert.deepEqual(both.rows.map(row => row.owed_minor), [9200000, 45000]);
  assert.equal(both.debt_note, 'This leaves out any debt that is not linked or recorded.');
});

test('a shortened reply keeps the line, and the guide asks for it', () => {
  const long = 'x'.repeat(4000);
  const reply = boundMoneyQueryReply({ rows:Array.from({ length:40 }, (_, i) => ({ i, long })), row_count:40, complete:true, truncated:false, debt_note:NOTE,
    evidence:{ detail:long.repeat(20) }, confidence:{ percent:50, reasons:[long], missing:[], gaps:[] } }, undefined, 60_000);
  assert.equal(reply.byte_limited, true);
  assert.equal(reply.debt_note, NOTE);
  assert.match(MONEY_GUIDE, /Owed: [^\n]*debt_note/);
});
