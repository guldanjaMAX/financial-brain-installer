// "How much is each business making" from an owner with two businesses. The
// other recipes add both together under side='business', without any name.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { queryMoney } from '../src/lib/money-query.js';
import { moneyGuideFor, MONEY_GUIDE } from '../src/lib/money-query-contract.js';

const at = '2026-10-02T12:00:00Z', basics = moneyGuideFor({ section: 'basics', now: Date.parse(at) });
const [, rule = '', recipe = ''] = /By business: ([^\n]*?): (SELECT [^;\n]*);/.exec(basics) || [];

function fixture(t) {
  t.mock.method(globalThis, 'fetch', () => assert.fail('network forbidden'));
  const db = new DatabaseSync(':memory:'), dir = new URL('../../migrations/d1/', import.meta.url);
  for (const name of readdirSync(dir).filter(n => n.endsWith('.sql')).sort()) db.exec(readFileSync(new URL(name, dir), 'utf8'));
  t.after(() => db.close());
  const run = (sql, ...binds) => db.prepare(sql).run(...binds);
  const statement = (sql, binds = []) => ({ bind: (...values) => statement(sql, values),
    all: async () => ({ success: true, results: db.prepare(sql).all(...binds) }), first: async () => db.prepare(sql).get(...binds) ?? null });
  const env = { STORAGE: 'd1', DB: { prepare: sql => statement(sql), batch: async list => Promise.all(list.map(s => s.all())) } };
  for (const [slug, legal, label, kind] of [['cafe', 'Fixture Food LLC', 'The Cafe', 'business'], ['rentals', 'Fixture Rentals LLC', null, 'property'], ['home', 'Fixture Household', null, 'household']]) {
    run(`INSERT INTO fin_entities(entity_slug,legal_name,display_label,kind,provenance,basis_state,recorded_at) VALUES (?,?,?,?,'owner_stated','confirmed',?)`, slug, legal, label, kind, at);
    run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,provenance,basis_state,recorded_at)
      VALUES (?,?,?,'Fixture Bank','checking','asset',?,'USD','manual','owner_stated','confirmed',?)`, slug + '-checking', slug, slug + ' checking', { cafe: '4401', rentals: '5503', home: '6604' }[slug], at);
  }
  // Plus is money in.
  for (const [slug, day, cents, text] of [['cafe', '2026-09-04', 900000, 'Lunch counter sales'], ['cafe', '2026-09-11', -310000, 'Fixture Wholesale Foods'], ['cafe', '2026-08-28', 77700, 'August sales'],
    ['rentals', '2026-09-01', 180000, 'Rent unit A'], ['rentals', '2026-09-09', -42000, 'Fixture Roofing'], ['home', '2026-09-15', -6500, 'Fixture Grocer']])
    run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,pending,provenance,basis_state,recorded_at) VALUES (?,?,?,?,?,'USD',?,?,0,'owner_stated','confirmed',?)`,
      slug + day, slug + '-checking', day, Math.abs(cents), cents < 0 ? 'outflow' : 'inflow', text, text, at);
  return { run, ask: async sql => { const r = await queryMoney(env, { sql, period_from: '2026-09-01', period_to: '2026-09-30' }); assert.ok(Array.isArray(r.rows), JSON.stringify(r).slice(0, 300)); return r.rows; } };
}

test('the basic guide gives each business its own line and its own name', async t => {
  assert.ok(recipe, 'the basic guide has a By business recipe');
  assert.deepEqual((await fixture(t).ask(recipe)).map(r => [r.business, r.side, r.income_minor, r.expense_minor]), [
    ['The Cafe', 'business', 900000, 310000], ['Fixture Rentals LLC', 'business', 180000, 42000], ['Fixture Household', 'personal', 0, 6500]]);
});

test('the guide says that the business side is every business added together', () => {
  assert.match(rule, /side='business' adds .*every business/i);
  assert.match(rule, /never .*one business/i);
});

test('the recipe adds no line to the guide, which is at its limit', () => {
  assert.equal(MONEY_GUIDE.split('By business:').length, 2, 'the full guide holds it once');
  assert.ok(MONEY_GUIDE.split('\n').length < 60);
});

test('a replaced name does not double the money', async t => {
  assert.ok(recipe, 'the basic guide has a By business recipe');
  const f = fixture(t);
  f.run(`INSERT INTO fin_entities(entity_slug,legal_name,display_label,kind,provenance,basis_state,recorded_at,superseded_by_id) SELECT entity_slug,'Old Name LLC',NULL,kind,provenance,basis_state,recorded_at,id FROM fin_entities WHERE entity_slug='cafe'`);
  assert.deepEqual((await f.ask(recipe)).filter(r => r.side === 'business').map(r => [r.business, r.income_minor]), [['The Cafe', 900000], ['Fixture Rentals LLC', 180000]]);
});
