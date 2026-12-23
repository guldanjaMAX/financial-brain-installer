// "What is in my account ending 1234?" One read lists every account with its
// balance in dollars, when it was read, what is cash and what is owed.
// All banks, names and amounts here are made up. No network, no real Brain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { accountLinkIdentity } from '../src/lib/fin-account-links.js';
import { moneyQuestionHandoff } from '../src/lib/money-handoff.js';
import { MONEY_TOOLS, moneyGuideFor } from '../src/lib/money-query-contract.js';
import { queryMoney } from '../src/lib/money-query.js';
import { book as emptyBook, NOW, recipe, TZ } from './helpers/balances-high-fixture.mjs';
import { onComputer, onPhone, SURFACES } from './helpers/money-surfaces.mjs';

function book(t, now = NOW) {
  const f = emptyBook(t);
  t.mock.method(Date, 'now', () => now);
  f.env.ADMIN_KEY = 'synthetic-only-key';
  f.env.SESSION_SIGNING_KEY = 'synthetic-session-key-0123456789';
  f.link = (manual, live) => {
    f.run("UPDATE fin_entities SET relationship='owned'");
    const [m, l] = [manual, live].map(slug => f.db.prepare('SELECT * FROM fin_accounts WHERE account_slug=?').get(slug));
    f.run(`INSERT INTO fin_account_links(tenant_id,manual_account_slug,live_account_slug,identity_json,link_plan_hash,linked_at)
      VALUES('primary',?,?,?,?,?)`, manual, live, JSON.stringify([accountLinkIdentity(m), accountLinkIdentity(l)]), 'a'.repeat(64), '2026-10-31T12:00:00Z');
  };
  return f;
}
const ask = (f, body = {}, now = NOW) => queryMoney(f.env, { preset: 'balances', ...body }, { now: () => now });
const bySlug = reply => Object.fromEntries(reply.rows.map(row => [row.account_slug, row]));

// An ordinary owner: checking, savings, a card, a loan from a statement, an
// investment account, one closed account and one that never brought anything.
function ordinary(f) {
  f.account('ops', { mask: '1234', label: 'Operating', institution: 'Harbor Test Bank' });
  f.account('save', { mask: '2222', kind: 'savings', entity: 'household', label: 'Rainy day' });
  f.account('card', { mask: '3333', kind: 'card', label: 'Everyday card' });
  f.account('loan', { mask: '4444', kind: 'loan', label: 'Van loan' });
  f.account('fund', { mask: '7777', kind: 'investment', entity: 'household', label: 'Index fund' });
  f.account('new', { mask: '5555', label: 'Payroll' });
  f.account('old', { mask: '6666', status: 'closed', closed: '2026-05-01', label: 'First account' });
  f.snapshot('ops', '2026-11-14', 1234567, { recordedAt: '2026-11-14T17:00:00Z', available: 1200000 });
  f.snapshot('save', '2026-11-13', 500000, { recordedAt: '2026-11-13T13:05:00Z' });
  f.snapshot('card', '2026-11-14', 120034, { recordedAt: '2026-11-14T17:00:00Z' });
  f.snapshot('loan', '2026-10-31', 2500000, { provenance: 'extracted' });
  f.snapshot('fund', '2026-11-14', 9000000, { recordedAt: '2026-11-14T17:00:00Z' });
  f.snapshot('old', '2026-04-30', 777);
  for (const slug of ['ops', 'save', 'card', 'loan', 'fund', 'old']) f.row(slug, 5000, { day: '2026-10-10' });
  for (const [slug, side] of [['ops', 'business'], ['card', 'business'], ['new', 'business'], ['save', 'household'], ['fund', 'household']]) f.connection(slug, side);
  return f;
}

test('C5a: the first guide page answers a balance question by itself', () => {
  const basics = moneyGuideFor({ section: 'basics', now: NOW, timeZone: TZ });
  const line = basics.split('\n').find(text => text.startsWith('Balances:'));
  assert.ok(line, 'the balance recipe is on the first page');
  assert.match(line, /\{"preset":"balances"\}/);
  assert.match(line, /fin_balance_snapshots/);
  const tool = MONEY_TOOLS.find(({ name }) => name === 'brain_money_query');
  assert.ok(tool.inputSchema.properties.preset.enum.includes('balances'));
  assert.match(tool.description, /balances for account balances/);
  assert.ok(tool.inputSchema.oneOf.some(form => form.properties?.preset?.const === 'balances' && form.required.join() === 'preset'));
});

test('C5a: a short, hurried or misspelled balance question reaches the money tools, not a search through papers', async t => {
  const f = book(t), points = /\{"preset":"balances"\}/;
  for (const question of ['whats in my account ending 1234', 'whats in my acount ending 1234', 'whats the balance in my account', 'balance of account 1234', 'balance in my 1234 account', 'acct 1234 balance',
    'balance 1234', 'whats left in my account', 'what do i have in the bank', 'what is the balance on my card', 'whats on my card', 'what is my account ending in 1234 balance'])
    assert.match(moneyQuestionHandoff(question)?.answer ?? 'searches the papers', points, question);
  const question = 'whats in my account ending 1234';
  assert.match((await onComputer(f.env, 'brain_think', { q: question })).payload.answer, points);
  assert.match((await onPhone(f.env, 'ask', { question })).text, points);
  // A mailbox, a paper and a calendar are no bank account. Mail that came in is no money that came in.
  for (const other of ["what's in my gmail account", 'whats in my account agreement', "what is in the bank's letter", 'what is in my calendar today', 'how do i balance work and family', 'what mail came in yesterday afternoon', 'what came in my inbox today'])
    assert.equal(moneyQuestionHandoff(other), null, other);
  for (const money of ['how much money came in yesterday', 'how much did i spend on mail']) assert.ok(moneyQuestionHandoff(money), money);
});

test('C5a: every account is listed with dollars and the local time it was read, on the computer and on the phone', async t => {
  const f = ordinary(book(t));
  for (const [where, call] of SURFACES) {
    const { payload } = await call(f.env, 'brain_money_query', { preset: 'balances' });
    const rows = bySlug(payload);
    assert.deepEqual(Object.keys(rows).sort(), ['card', 'fund', 'loan', 'new', 'old', 'ops', 'save'], where);
    assert.equal(payload.row_count, 7);
    // The exact cents stay next to the text an owner reads.
    assert.deepEqual([rows.ops.current_minor, rows.ops.balance, rows.ops.balance_as_of], [1234567, '$12,345.67', 'November 14 at 10:00 AM']);
    assert.equal(rows.ops.available, '$12,000.00');
    assert.match(rows.ops.name, /Harbor Test Bank, Operating .*1234/);
    assert.equal(rows.save.balance_as_of, 'November 13 at 6:05 AM');
    assert.equal(rows.card.balance, 'you owe $1,200.34');
    assert.deepEqual([rows.loan.balance, rows.loan.balance_as_of], ['you owe $25,000.00', 'October 31, from a bank statement']);
    // Only checking and savings are cash. Debts and investments never are.
    assert.deepEqual(payload.cash.map(({ currency, total_minor, total, accounts }) => ({ currency, total_minor, total, accounts })),
      [{ currency: 'USD', total_minor: 1734567, total: '$17,345.67', accounts: 2 }]);
    assert.deepEqual(payload.cash[0].by_side.map(({ side, total }) => [side, total]), [['business', '$12,345.67'], ['personal', '$5,000.00']]);
    assert.deepEqual([payload.owed[0].total_minor, payload.owed[0].total], [2620034, '$26,200.34']);
    assert.deepEqual(Object.fromEntries(payload.rows.map(row => [row.account_slug, row.counted_in])),
      { ops: 'cash', save: 'cash', card: 'owed', loan: 'owed', fund: null, new: null, old: null });
    // The empty one is called empty, never $0.
    assert.match(rows.new.note, /^Empty: no balance and no transactions are saved yet\./);
    assert.deepEqual([rows.new.current_minor, rows.new.balance], [null, null]);
    assert.match(rows.old.note, /^Closed on May 1\. Not counted\./);
    assert.match(payload.totals_text, /\$17,345\.67 cash in 2 checking or savings accounts \(business \$12,345\.67, personal \$5,000\.00\)\./);
    assert.match(payload.totals_text, /You owe \$26,200\.34: \$1,200\.34 on 1 card and \$25,000\.00 on 1 loan\. This is not taken off the cash\./);
    assert.match(payload.totals_text, /Balances are from October 31 to November 14 at 10:00 AM\./);
    assert.match(payload.totals_text, /Not in the cash total, because no balance is saved: .*Payroll .*5555/);
    assert.equal(payload.as_of.local_date, '2026-11-14');
    // An owner never needs these words.
    for (const text of [payload.totals_text, ...payload.rows.flatMap(row => [row.balance, row.balance_as_of, row.note])].filter(Boolean))
      assert.doesNotMatch(text, /UTC|snapshot|provenance|minor|receipt|\bnull\b|undefined|NaN|\d{4}-\d{2}-\d{2}/);
    // Confidence stays internal and does not repeat every reason as text.
    assert.doesNotMatch(payload.confidence_text ?? '', /Reasons:/);
  }
});

test('C5a: the figures are those of the guide\'s own Balances recipe', async t => {
  const f = ordinary(book(t));
  // A bank link that reports what is owed as a negative position.
  f.account('signed', { mask: '8888', kind: 'card' });
  f.snapshot('signed', '2026-11-14', 4200, { position: -4200 });
  const raw = await queryMoney(f.env, { sql: recipe('Balances', '2026-11-14'), period_from: '2026-11-14', period_to: '2026-11-14', time_zone: TZ, max_rows: 1000 }, { now: () => NOW });
  const reply = await ask(f), rows = bySlug(reply);
  assert.equal(raw.rows.length, reply.rows.length);
  for (const row of raw.rows) for (const field of ['current_minor', 'currency', 'account', 'account_kind', 'side'])
    assert.equal(rows[row.account_slug][field], row[field], `${row.account_slug} ${field}`);
  assert.equal(rows.signed.balance, 'you owe $42.00');
});

test('C5a: an evening balance counts today, and an earlier day gives that day\'s balance', async t => {
  // 8:30 in the evening in Phoenix is already the next day in London.
  const evening = Date.parse('2026-11-15T03:30:00Z');
  const f = book(t, evening);
  f.account('ops', { mask: '1234' });
  f.snapshot('ops', '2026-11-13', 90000, { recordedAt: '2026-11-13T17:00:00Z' });
  f.snapshot('ops', '2026-11-15', 70000, { recordedAt: '2026-11-15T03:10:00Z' });
  const now = await ask(f, {}, evening);
  assert.deepEqual([now.rows[0].balance, now.rows[0].balance_as_of, now.as_of.local_date], ['$700.00', 'November 14 at 8:10 PM', '2026-11-14']);
  // Every way a chat app names the day, also with the start of a period beside it.
  for (const body of [{ period_end: '2026-11-13' }, { period_from: '2026-11-01', period_to: '2026-11-13' }, { from: '2026-11-13', through: '2026-11-13' },
    { to: '2026-11-13' }, { period_end: '2026-11-13T23:59:59' }]) {
    const past = await ask(f, body, evening);
    assert.deepEqual([past.rows[0].balance, past.balances_through], ['$900.00', '2026-11-13'], JSON.stringify(body));
    assert.match(past.totals_text, /last balances saved on or before November 13/);
  }
  const before = await ask(f, { period_end: '2026-10-01' }, evening);
  assert.equal(before.rows[0].note, 'No balance was saved on or before October 1.');
  // A day that has not come yet gives the newest balance, never an error.
  assert.equal((await ask(f, { period_end: '2026-12-31' }, evening)).rows[0].balance, '$700.00');
  // Without a known clock the day is still given, without a made-up time.
  delete f.env.BRAIN_TIMEZONE;
  assert.equal((await ask(f, {}, evening)).rows[0].balance_as_of, 'November 15');
});

test('C5a: one account counts once when linked, and two that only share four digits are named', async t => {
  const f = book(t);
  f.account('file', { mask: '1234', label: 'Imported checking' });
  f.account('live', { mask: '1234', label: 'Connected checking' });
  f.snapshot('file', '2026-09-30', 300000, { provenance: 'extracted' });
  f.snapshot('live', '2026-11-14', 250000);
  f.row('file', 100); f.row('live', 100);
  f.connection('live');
  const apart = await ask(f);
  // The same four digits alone never merge two entries.
  assert.equal(apart.cash[0].total, '$5,500.00');
  assert.match(apart.totals_text, /2 entries end in 1234 and may be the same account\. If so, the cash total is \$3,000\.00 too high\./);
  f.link('file', 'live');
  const linked = await ask(f), rows = bySlug(linked);
  assert.deepEqual([linked.cash[0].total, linked.cash[0].accounts], ['$2,500.00', 1]);
  assert.match(rows.file.note, /The same account as .*Connected checking.*newer balance\. Not counted twice\./);
  assert.equal(rows.file.balance, '$3,000.00');
  assert.doesNotMatch(linked.totals_text, /may be the same account/);
});

test('C5a: credits, overdrafts, unclear signs, unreadable balances and other currencies keep their meaning', async t => {
  const f = book(t);
  f.account('low', { mask: '1001' }); f.snapshot('low', '2026-11-14', -3500);
  f.account('euro', { mask: '1002', kind: 'savings', currency: 'EUR' }); f.snapshot('euro', '2026-11-14', 5000, { currency: 'EUR' });
  f.account('credit', { mask: '2001', kind: 'card' }); f.snapshot('credit', '2026-11-14', -5000);
  f.account('spent', { mask: '2002', kind: 'card' }); f.snapshot('spent', '2026-11-14', 10000);
  f.account('sign', { mask: '3001', kind: 'loan' }); f.snapshot('sign', '2026-10-31', -700000, { provenance: 'extracted' });
  f.account('torn', { mask: '1003' }); f.snapshot('torn', '2026-11-14', null, { basis: 'unparsed' });
  for (const slug of ['low', 'euro', 'credit', 'spent', 'sign', 'torn']) f.row(slug, 100);
  const reply = await ask(f), rows = bySlug(reply);
  assert.equal(rows.low.balance, '-$35.00 (overdrawn)');
  assert.equal(rows.euro.balance, 'EUR 50.00');
  assert.equal(rows.credit.balance, '$50.00 credit in your favor');
  assert.match(rows.torn.note, /could not be read/);
  assert.equal(rows.torn.balance, null);
  // Currencies are never added together.
  assert.deepEqual(reply.cash.map(({ currency, total }) => [currency, total]).sort(), [['EUR', 'EUR 50.00'], ['USD', '-$35.00']]);
  // A credit on one card does not lower what is owed on another.
  assert.deepEqual([reply.owed[0].total, reply.owed[0].credit], ['$100.00', '$50.00']);
  // A negative loan in a file is not called a credit, and is not added.
  assert.match(rows.sign.balance, /^\$7,000\.00, but the saved file does not say if this is owed or a credit$/);
  assert.match(reply.totals_text, /Not in what you owe, because the saved file does not say/);
});

test('C5a: an empty Brain, one named account, an unknown name and a wrong argument still get a useful reply', async t => {
  const f = book(t);
  const none = await ask(f);
  assert.deepEqual([none.rows, none.cash, none.owed], [[], [], []]);
  assert.match(none.totals_text, /No bank account is saved in this Brain yet/);
  ordinary(f);
  const one = await ask(f, { account_slugs: ['ops', 'not-there'], max_rows: 5 });
  assert.deepEqual([one.rows.map(row => row.account_slug), one.accounts_not_found], [['ops'], ['not-there']]);
  assert.equal(one.cash[0].total, '$12,345.67');
  const odd = await ask(f, { account_slugs: ["x' OR '1'='1"] });
  assert.deepEqual([odd.rows, odd.accounts_not_found], [[], ["x' OR '1'='1"]]);
  for (const body of [{ sql: 'SELECT 1' }, { period: 'last_month' }, { period_end: 'last Friday' }, { account_slugs: 'ops' }]) {
    const refused = await ask(f, body);
    assert.equal(refused.rows, null, JSON.stringify(body));
    assert.match(refused.next_step, /\{"preset":"balances"\}.*period_end/);
  }
});

test('C5a: a failed side check never costs the balances, and a failed read never says zero', async t => {
  const f = ordinary(book(t));
  const prepare = f.env.DB.prepare;
  f.env.DB.prepare = sql => { if (/AS has_rows/.test(sql)) throw new Error('synthetic failure'); return prepare(sql); };
  const partial = await ask(f), rows = bySlug(partial);
  assert.equal(partial.cash[0].total, '$17,345.67');
  // Without that check nothing is called empty.
  assert.match(rows.new.note, /^No balance is saved yet\./);
  assert.match(partial.totals_text, /could not be checked whether two entries are one account/);
  f.env.DB.prepare = () => { throw new Error('synthetic failure'); };
  const failed = await ask(f);
  assert.deepEqual([failed.rows, failed.status], [null, 'partial']);
  assert.equal(failed.answer.split('\n').length, 5);
  assert.match(failed.answer, /That does not mean zero/);
});

test('C5a: a phone connection that may see one account hears of no other and of nothing empty', async t => {
  const f = ordinary(book(t));
  f.run("INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at) VALUES (1,'fixture','0.0.0-test',75,'2025-12-31T18:00:00Z')");
  const prepare = f.env.DB.prepare;
  f.env.DB.prepare = sql => { const statement = prepare(sql); return { ...statement, run: async () => ({ success: true, meta: { changes: 1 } }) }; };
  const grant = { profile: 'librarian', grantId: 'fixture-grant', epoch: 1,
    dataBoundary: { sources: ['bank-feed:new', null], categories: ['finance'], accounts: [{ tenant_id: 'primary', account_slug: 'new' }] } };
  const { payload, text } = await onPhone(f.env, 'brain_money_query', { preset: 'balances' }, { grant });
  assert.deepEqual(payload.rows?.map(row => row.account_slug), ['new'], text);
  assert.match(payload.rows[0].note, /^No balance is saved yet\./);
  assert.doesNotMatch(text, /Operating|Rainy day|12,345|1234567/);
});

test('C5a: sixty accounts still fit one inline reply on both surfaces', async t => {
  const f = book(t);
  for (let i = 0; i < 60; i++) {
    const slug = `n${String(i).padStart(2, '0')}-synthetic-account-with-a-long-name`;
    f.account(slug, { mask: String(1000 + i), kind: ['checking', 'savings', 'card', 'loan'][i % 4], entity: i % 2 ? 'household' : 'business',
      label: `Synthetic Company ${i} everyday spending`, institution: 'Synthetic Community Bank of the Harbor' });
    f.snapshot(slug, '2026-11-14', 1000 * (i + 1));
    f.row(slug, 100, { day: '2026-10-10' });
    f.connection(slug, i % 2 ? 'household' : 'business');
  }
  for (const [where, call] of SURFACES) {
    const { payload, textBytes, wireBytes } = await call(f.env, 'brain_money_query', { preset: 'balances' });
    assert.equal(payload.rows.length, 60, where);
    assert.equal(payload.truncated, false);
    assert.ok(payload.rows.every(row => row.balance && row.balance_as_of));
    assert.ok(textBytes <= 45_000, `${where} text ${textBytes}`);
    t.diagnostic(`${where}: text ${textBytes} bytes, wire ${wireBytes} bytes`);
  }
});
