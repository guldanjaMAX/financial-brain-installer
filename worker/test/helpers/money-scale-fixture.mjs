// Shared synthetic scale seed for SQLite limits and native D1 regressions.
export function seedMoneyScaleFixture(f, count, environment, STAMP) {
  f.env.BANK_FEED_PROVIDER = 'plaid'; f.env.BANK_FEED_ENV = environment;
  f.run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,provenance,basis_state,recorded_at)
    VALUES ('business','Synthetic business','business','owner_stated','confirmed',?)`, STAMP);
  for (const slug of ['deposit-a', 'deposit-b', 'loan', 'import-a', 'import-b']) {
    const live = !slug.startsWith('import');
    f.account(slug, live ? 'live' : 'manual');
    f.run('UPDATE fin_accounts SET mask=? WHERE account_slug=?', String(1001 + ['deposit-a', 'deposit-b', 'loan', 'import-a', 'import-b'].indexOf(slug)), slug);
    if (slug === 'loan') f.run("UPDATE fin_accounts SET account_kind='loan',balance_role='liability' WHERE account_slug=?", slug);
    if (live) f.connection(slug, 'plaid', 'connected', environment);
    if (slug === 'deposit-a' || slug === 'import-a') {
      f.run("UPDATE fin_accounts SET entity_slug='business' WHERE account_slug=?", slug);
      f.run("UPDATE plaid_account_entity_assignments SET entity_slug='business' WHERE item_ref=?", slug);
    }
    f.coverage(slug, '2026-01-01', '2026-12-04');
  }
  f.run('UPDATE bank_feed_items SET last_synced_at=?', STAMP);
  const slugs = ['deposit-a', 'deposit-b', 'loan', 'import-a', 'import-b'];
  f.db.exec('BEGIN');
  for (let i = 0; i < count; i++) {
    const slug = slugs[i % slugs.length];
    const day = i < 200 ? (i % 2 ? '2026-11-28' : '2026-10-15') : '2026-02-12';
    const cents = 1000 + i;
    f.row(`synthetic-${i}`, slug, day, cents, i % 3 ? 'outflow' : 'inflow', { description: 'Synthetic ordinary merchant purchase' });
    if (i % 5 < 3) {
      f.run(`UPDATE fin_transactions SET provenance='feed',source_provider='plaid',source_feed=?,external_id=?,
        source_locator=?,raw_amount_minor=?,raw_sign_convention='feed_positive_amount_is_outflow',source_amount_decimal=? WHERE txn_uid=?`,
      'bank-feed:' + slug, `provider-${i}`, `plaid/transactions/provider-${i}`, i % 3 ? cents : -cents, (cents / 100).toFixed(2), `synthetic-${i}`);
      const raw = JSON.stringify({ transaction_id: `provider-${i}`, account_id: 'synthetic', amount: cents / 100,
        date: day, name: 'Synthetic merchant', pending: false, iso_currency_code: 'USD',
        personal_finance_category: { primary: 'GENERAL_MERCHANDISE', detailed: 'GENERAL_MERCHANDISE_OTHER', confidence_level: 'HIGH' },
        location: { address: '100 Synthetic Road', city: 'Example', region: 'AZ', postal_code: '00000', country: 'US', lat: null, lon: null },
        counterparties: [{ name: 'Synthetic merchant', type: 'merchant', confidence_level: 'HIGH', website: 'https://example.invalid', logo_url: null }],
        payment_meta: { reference_number: 'synthetic-reference', payment_method: 'ach', ppd_id: null },
        original_description: 'SYNTHETIC ORDINARY MERCHANT PURCHASE', authorized_date: day, transaction_code: null });
      f.run(`INSERT INTO plaid_sync_stage_transactions(window_ref,page_index,operation,provider_transaction_id,provider_account_id,
        account_slug,amount_decimal,amount_minor,direction,iso_currency_code,posted_on,pending,description,provenance_json)
        VALUES ('synthetic-window',0,'added',?,'synthetic',?,?,?,?,'USD',?,0,'Synthetic merchant',?)`,
      `provider-${i}`, slug, (cents / 100).toFixed(2), cents, i % 3 ? 'outflow' : 'inflow', day, raw);
    }
  }
  f.run(`UPDATE fin_transactions SET payee='Synthetic merchant',category='GENERAL_MERCHANDISE_OTHER',
    category_basis_state='proposed',source_iso_currency_code='USD' WHERE source_provider='plaid'`);
  f.run(`UPDATE plaid_sync_stage_transactions SET merchant_name='Synthetic merchant',
    category_primary='GENERAL_MERCHANDISE',category_detailed='GENERAL_MERCHANDISE_OTHER'`);
  for (let i = 0; i < 234; i++) f.run(`INSERT INTO fin_balance_snapshots(account_slug,as_of_date,current_minor,currency,
    provenance,source_feed,basis_state,recorded_at) VALUES (?,?,?,'USD','feed',?,'confirmed',?)`,
  slugs[i % 3], new Date(Date.UTC(2026, 0, 1 + Math.floor(i / 3))).toISOString().slice(0, 10), 100000 + i, 'bank-feed:' + slugs[i % 3], STAMP);
  f.db.exec('COMMIT');
}
