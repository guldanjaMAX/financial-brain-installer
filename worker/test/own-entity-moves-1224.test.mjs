// A move between two entities of one owner on one side, in live bank rows. The owner's whole picture does not count it.
// A question about one of the two entities must not lose it without a word. Every name and number is made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/clean-money-fixture.mjs';
import { nativeD1Fixture } from './helpers/native-d1-fixture.mjs';
import { queryMoney } from '../src/lib/money-query.js';
import { ownEntityMoveGaps } from '../src/lib/money-query-exclusions.js';
import { boundMoneyMcpReply, boundMoneyQueryReply, moneyGuideFor, moneyReplyBytes } from '../src/lib/money-query-contract.js';

const NOW = Date.parse('2026-11-05T12:00:00Z'), OCTOBER = "posted_on BETWEEN '2026-10-01' AND '2026-10-31'";
const NAMED = 'own_transfer_between_entities';
// slug: [entity, kind of entity, name, last four digits of its checking account]
const ENTITIES = { business: ['business', 'business', '7001'], household: ['household', 'household', '7003'], second: ['Fixture Rentals LLC', 'business', '7004'],
  house: ['Fixture Property LLC', 'property', '7005'], me: ['Fixture Person', 'person', '7006'], trust: ['Fixture Trust', 'trust', '7007'], fund: ['Fixture Holdings LLC', 'investment', '7008'] };

/** One checking account for each entity, a savings account of the first business, and a move in SimpleFIN rows. */
function book(t, from, into, { provider = 'simplefin', days = ['2026-10-02', '2026-10-02'], alone = false } = {}) {
  const f = fixture(t), digits = { sav: '7002' };
  for (const [slug, [name, kind, last]] of Object.entries(ENTITIES)) {
    if (!['business', 'household'].includes(slug)) f.run("INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at) VALUES (?,?,?,'owner_stated','confirmed','2026-10-01T00:00:00Z')", slug, name, kind);
    f.account(slug, { entity: slug, mask: provider === 'plaid' ? last : null }); digits[slug] = last;
  }
  f.account('sav', { kind: 'savings', mask: provider === 'plaid' ? '7002' : null });
  for (const [slug, last] of Object.entries(digits)) f.run("UPDATE fin_accounts SET label=?,provenance='feed',source_feed='synthetic' WHERE account_slug=?", `Made up ${slug} (${last})`, slug);
  if (!alone) f.row('out', from, 150000, { day: days[0], direction: 'outflow', memo: `ONLINE TRANSFER TO CHK ...${digits[into]} REF 1` });
  f.row('in', into, 150000, { day: days[1], memo: `ONLINE TRANSFER FROM CHK ...${digits[from]} REF 1` });
  f.row('sale', into, 90000, { day: '2026-10-05', memo: 'MADE UP CUSTOMER DEPOSIT' });
  f.row('shop', from, 4200, { day: '2026-10-06', direction: 'outflow', memo: 'MADE UP SHOP' });
  f.run("UPDATE fin_transactions SET provenance='feed',source_provider=?,source_feed='synthetic'", provider);
  const ask = async body => { const r = await queryMoney(f.env, body, { now: () => NOW }); return { ...r, rows: r.rows.map(x => ({ ...x })),
    moves: r.confidence.reasons.filter(why => /a move between the owner's own/.test(why)) }; };
  const total = (where = '') => ask({ sql: `SELECT currency,SUM(income_minor) AS income,SUM(expense_minor) AS spent FROM txn WHERE ${OCTOBER}${where} GROUP BY currency` });
  return { f, ask, total };
}
const WHOLE = [{ currency: 'USD', income: 90000, spent: 4200 }];

const PAIRS = [['two businesses', 'business', 'second', 'companies'], ['a business and the property company', 'business', 'house', 'companies'],
  ['the household and the owner as a person', 'household', 'me', 'accounts'], ['a business and a trust', 'business', 'trust', 'accounts'],
  ['the household and an investment company', 'household', 'fund', 'accounts']];
for (const [name, from, into, own] of PAIRS) test(`a live move between ${name}: named in its rows, said for each of the two, and not in the whole picture`, async t => {
  const { ask, total } = book(t, from, into), called = slug => ENTITIES[slug][0];
  const rows = (await ask({ sql: `SELECT txn_uid,income_minor,expense_minor,money_kind,movement_classification,estimated FROM txn WHERE txn_uid IN ('out','in') ORDER BY txn_uid` })).rows;
  assert.deepEqual(rows, ['in', 'out'].map(txn_uid => ({ txn_uid, income_minor: 0, expense_minor: 0, money_kind: 'own_transfer', movement_classification: NAMED, estimated: 0 })));
  const whole = await total();
  assert.deepEqual([whole.rows, whole.moves], [WHOLE, []]);
  const got = await total(` AND entity='${into}'`);
  assert.deepEqual(got.rows, [{ currency: 'USD', income: 90000, spent: 0 }]);
  assert.deepEqual(got.moves, [`${called(into)}: $1,500.00 came in from ${called(from)} on 2026-10-02. It is a move between the owner's own ${own}, so it is not counted as income or spending.`]);
  const paid = await total(` AND entity='${from}'`);
  assert.deepEqual(paid.rows, [{ currency: 'USD', income: 0, spent: 4200 }]);
  assert.deepEqual(paid.moves, [`${called(from)}: $1,500.00 went out to ${called(into)} on 2026-10-02. It is a move between the owner's own ${own}, so it is not counted as income or spending.`]);
  assert.ok(got.confidence.percent < 90 && paid.confidence.percent < 90);
  assert.match(got.confidence.missing.join('\n'), /Ask the owner what the money was for/);
});

test('the short question about the accounts of one business says the move too, and the one about all accounts does not', async t => {
  const { ask } = book(t, 'business', 'second'), sum = extra => ask({ preset: 'summary', period_from: '2026-10-01', period_to: '2026-10-31', ...extra });
  const one = await sum({ measure: 'received', account_slugs: ['second'] });
  assert.deepEqual([one.rows.map(r => r.cents), one.moves.length], [[90000], 1]);
  const other = await sum({ measure: 'spent', account_slugs: ['business', 'sav'] });
  assert.deepEqual([other.rows.map(r => r.cents), other.moves.length], [[4200], 1]);
  for (const all of [{}, { account_slugs: ['business', 'sav', 'second'] }])
    assert.deepEqual((await sum({ measure: 'received', ...all })).moves, []);
});

test('the By business recipe shows the move beside each business, and the sums of income and spending stay the same', async t => {
  const { ask } = book(t, 'business', 'second');
  const recipe = /By business: [^\n]*?: (SELECT [^;\n]*);/.exec(moneyGuideFor({ section: 'basics', now: Date.parse('2026-10-02T12:00:00Z') }))[1].replaceAll('2026-09-01', '2026-10-01').replaceAll('2026-09-30', '2026-10-31');
  const { rows, moves } = await ask({ sql: recipe });
  assert.deepEqual(rows.map(r => [r.business, r.income_minor, r.expense_minor, r.from_own_companies_minor, r.to_own_companies_minor]),
    [['business', 0, 4200, 0, 150000], ['Fixture Rentals LLC', 90000, 0, 150000, 0]]);
  assert.equal(moves.length, 1, 'both halves are in the list, so the move is said once');
});

test('a move whose halves stand in two months is said in the month and for the entity that is asked', async t => {
  const { ask, total } = book(t, 'business', 'second', { days: ['2026-09-30', '2026-10-01'] });
  assert.match((await total(" AND entity='second'")).moves[0], /came in from business on 2026-10-01\./);
  assert.deepEqual((await total(" AND entity='business'")).moves, []);
  assert.deepEqual((await total()).moves, []);
  const list = await ask({ sql: `SELECT entity,SUM(income_minor) AS income FROM txn WHERE ${OCTOBER} GROUP BY entity` });
  assert.equal(list.moves.length, 1);
});

const SUMS = 'SELECT currency,SUM(income_minor) AS income FROM txn';
test('the move is said however the question picks one company or splits its figures', async t => {
  const { ask } = book(t, 'business', 'second');
  for (const sql of [
    `${SUMS} WHERE ${OCTOBER} AND account_label='Made up second (7004)' GROUP BY currency`,
    `${SUMS} WHERE ${OCTOBER} AND account_label LIKE '%second%' GROUP BY currency`,
    `${SUMS} WHERE ${OCTOBER} AND lower(account_slug)='second' GROUP BY currency`,
    `${SUMS} WHERE ${OCTOBER} AND entity NOT IN ('business','household') GROUP BY currency`,
    `${SUMS} WHERE ${OCTOBER} AND account_slug IN (SELECT account_slug FROM fin_accounts WHERE entity_slug='second' AND superseded_by_id IS NULL) GROUP BY currency`,
    `SELECT t.currency,SUM(t.income_minor) AS income FROM txn t JOIN fin_accounts a ON a.account_slug=t.account_slug AND a.superseded_by_id IS NULL WHERE t.${OCTOBER} AND a.entity_slug='second' GROUP BY t.currency`,
    `SELECT t.currency,SUM(t.income_minor) AS income FROM txn t JOIN fin_entities e ON e.entity_slug=t.entity AND e.superseded_by_id IS NULL WHERE t.${OCTOBER} AND e.legal_name='Fixture Rentals LLC' GROUP BY t.currency`,
    `SELECT currency,SUM(CASE WHEN account_slug='second' THEN income_minor ELSE 0 END) AS income FROM txn WHERE ${OCTOBER} GROUP BY currency`,
  ]) {
    const got = await ask({ sql });
    assert.deepEqual([got.rows.map(r => r.income), got.moves.length], [[90000], 1], sql);
  }
  assert.equal((await ask({ sql: `SELECT account_label AS label,SUM(income_minor) AS income FROM txn WHERE ${OCTOBER} GROUP BY label` })).moves.length, 1);
  for (const by of ['account_slug', 'account_label', 'entity'])
    assert.equal((await ask({ sql: `SELECT ${by},currency,SUM(income_minor) AS income FROM txn WHERE ${OCTOBER} GROUP BY ${by},currency` })).moves.length, 1, by);
});

test("Cloudflare's own database gives the same sentence for one company, and none for both", async t => {
  const { f } = book(t, 'business', 'second');
  const run = nativeD1Fixture(t, f.db, `
    import assert from 'node:assert/strict';
    import { queryMoney } from './worker/src/lib/money-query.js';
    export default { async test(_, env) {
      await seedDatabase(env);
      const now = () => ${NOW}, said = async where => { const r = await queryMoney(env, { sql: \`SELECT t.currency,SUM(t.income_minor) AS income FROM txn t WHERE t.${OCTOBER} \${where} GROUP BY t.currency\` }, { now });
        return [r.rows[0].income, r.confidence.reasons.filter(why => /a move between the owner's own/.test(why)).length]; };
      assert.deepEqual(await said("AND t.account_label LIKE '%second%'"), [90000, 1]);
      assert.deepEqual(await said("AND t.account_slug IN (SELECT account_slug FROM fin_accounts WHERE entity_slug='second' AND superseded_by_id IS NULL)"), [90000, 1]);
      assert.deepEqual(await said("AND t.entity<>'household'"), [90000, 0]);
    } };`, { STORAGE: 'd1' });
  assert.equal(run.status, 0, run.output);
});

test('a question that holds both companies, a count and a list of postings get no needless warning', async t => {
  const { ask } = book(t, 'business', 'second');
  for (const [sql, income] of [
    [`${SUMS} WHERE ${OCTOBER} AND entity IN ('business','second') GROUP BY currency`, 90000],
    [`${SUMS} WHERE ${OCTOBER} AND entity<>'household' GROUP BY currency`, 90000],
    [`${SUMS} WHERE ${OCTOBER} AND (entity='business' OR entity='second') GROUP BY currency`, 90000],
    [`SELECT COUNT(DISTINCT entity) AS income FROM txn WHERE ${OCTOBER}`, 2],
    [`SELECT payee AS label,SUM(income_minor) AS income FROM txn WHERE ${OCTOBER} AND income_minor>0 GROUP BY label`, 90000],
    [`SELECT entity,txn_uid,income_minor AS income FROM txn WHERE ${OCTOBER} AND txn_uid='sale' ORDER BY id`, 90000],
  ]) {
    const got = await ask({ sql });
    assert.deepEqual([got.rows.map(r => r.income), got.moves], [[income], []], sql);
  }
});

test('a question whose shape is not one plain list from txn keeps the figure, and a named company keeps the sentence', async t => {
  const { ask } = book(t, 'business', 'second');
  const got = await ask({ sql: `WITH one AS (SELECT * FROM txn WHERE ${OCTOBER} AND entity='second') SELECT currency,SUM(income_minor) AS income FROM one GROUP BY currency` });
  assert.deepEqual([got.rows, got.moves.length], [[{ currency: 'USD', income: 90000 }], 1]);
});

test('a reply that is cut for its size still says the move', async t => {
  const reply = await book(t, 'business', 'second').total(" AND entity='second'"), many = Array.from({ length: 4000 }, (_, n) => `USD ${n}.00 for a made up party has no complete party type certificate: ${'x'.repeat(60)}`);
  const said = r => r.confidence.reasons.filter(why => reply.moves.includes(why)).length, long = { ...reply, confidence: { ...reply.confidence, reasons: [...many, ...reply.confidence.reasons] } };
  for (const max of [200_000, 50_000, 8000]) {
    const cut = boundMoneyQueryReply(long, moneyReplyBytes, max);
    assert.deepEqual([said(cut), cut.rows], [1, reply.rows], `${max}`);
    assert.ok(moneyReplyBytes(cut) <= max);
  }
  const inChat = boundMoneyMcpReply(long, moneyReplyBytes, 50_000);
  assert.deepEqual([said(inChat), inChat.rows.length], [1, 1]);
});

test('a question about the business side says what went to the trust, and says nothing about two businesses', async t => {
  for (const [into, moves] of [['trust', 1], ['second', 0]]) await t.test(into, async t =>
    assert.equal((await book(t, 'business', into).total(" AND side='business'")).moves.length, moves));
});

test('the same move in Plaid rows is named and said in the same way', async t => {
  const { ask, total } = book(t, 'business', 'second', { provider: 'plaid' });
  assert.deepEqual((await ask({ sql: "SELECT DISTINCT movement_classification AS kind FROM txn WHERE txn_uid IN ('out','in')" })).rows, [{ kind: NAMED }]);
  assert.equal((await total(" AND entity='second'")).moves.length, 1);
  assert.deepEqual((await total()).rows, WHOLE);
});

test('a move whose other half is not in the bank rows is said as likely, and the rest of its answer is as before', async t => {
  const { ask, total } = book(t, 'business', 'second', { alone: true });
  const [row] = (await ask({ sql: "SELECT income_minor,estimated,estimate_reason,movement_classification AS kind FROM txn WHERE txn_uid='in'" })).rows;
  assert.deepEqual(row, { income_minor: 0, estimated: 1, estimate_reason: 'own_transfer_counter_entry_missing_excluded', kind: NAMED });
  assert.match((await total(" AND entity='second'")).moves[0], /came in from business on 2026-10-02\. It looks like a move between the owner's own companies, so it is not counted/);
});

test('a move inside one business and a move between the business and the household are as before', async t => {
  for (const [into, crossing] of [['sav', 0], ['household', 150000]]) await t.test(into, async t => {
    const { ask, total } = book(t, 'business', into);
    assert.deepEqual((await ask({ sql: "SELECT movement_classification AS kind,cross_side_minor AS crossing FROM txn WHERE txn_uid IN ('out','in')" })).rows,
      [{ kind: 'own_transfer', crossing }, { kind: 'own_transfer', crossing }]);
    assert.deepEqual((await total(" AND entity='business'")).moves, []);
  });
});

test('an owner with many companies gets the eight largest moves by name and the number of the others, never silence', () => {
  const entities = Array.from({ length: 11 }, (_, n) => ({ tenant_id: 'primary', entity_slug: `co-${n}`, legal_name: `Fixture Company ${n}`, kind: 'business' }));
  const rows = entities.slice(1).map((e, n) => ({ id: n + 1, tenant_id: 'primary', account_slug: 'hub', entity: 'co-0', posted_on: '2026-10-02', direction: 'outflow', currency: 'USD', amount_minor: 10000 * (n + 1) }));
  const decisions = rows.map((r, n) => ({ id: r.id, between_entities: { id: null, account_slug: `chk-${n + 1}`, entity: `co-${n + 1}` } }));
  const said = ownEntityMoveGaps({ snapshot: { entities, rows }, decisions, accountSlugs: ['hub'], byEntity: true }).map(g => g.why);
  assert.equal(said.length, 9);
  assert.match(said[0], /^Fixture Company 0: \$1,000\.00 went out to Fixture Company 10 on 2026-10-02\./);
  assert.match(said[8], /^Smaller moves between the owner's own companies or accounts are also not counted as income or spending \(2 more such lines\)\.$/);
});
