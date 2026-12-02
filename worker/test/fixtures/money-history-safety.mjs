// Independent in-memory D1 adapter; no CLI, owner files, or external service.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { queryMoney } from '../../src/lib/money-query.js';
import { overviewMoney } from '../../src/lib/money-overview.js';
import { readBankExport } from '../../src/lib/bank-export.js';
import { validateBankEnvelope } from '../../src/lib/fin-upload.js';
import { prepareBankExportImport } from '../../src/lib/fin-import.js';

export const NOW = Date.parse('2026-11-01T18:00:00Z');
export const STAMP = '2026-11-01T17:00:00Z';
export const OCT = { period_from: '2026-10-01', period_to: '2026-10-31', time_zone: 'America/Phoenix' };

export function fixture(t) {
  let networkAttempts = 0;
  t.mock.method(globalThis, 'fetch', () => { networkAttempts++; throw Error('offline harness forbids endpoint contact'); });
  t.after(() => { if (networkAttempts) throw Error('unexpected ambient network attempt'); });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const dir = new URL('../../../migrations/d1/', import.meta.url);
  const migrations = readdirSync(dir).filter(n => n.endsWith('.sql')).sort();
  for (const file of migrations) db.exec(readFileSync(new URL(file, dir), 'utf8'));
  db.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at,ring) VALUES(1,'fixture','0.4.36',?,0,'2026-09-01T00:00:00Z','test')").run(Math.max(...migrations.map(n=>Number.parseInt(n,10))));
  const calls = [];
  const faults = { intercept: null, hits: 0 };
  const execute = (sql, binds, mode) => {
    calls.push({ sql, mode });
    const read = () => {
      const s = db.prepare(sql);
      if (mode === 'all') return { success: true, results: s.all(...binds) };
      if (mode === 'first') return s.get(...binds) ?? null;
      const r = s.run(...binds);
      return { success: true, results: [], meta: { changes: Number(r.changes) } };
    };
    return faults.intercept ? faults.intercept({ sql, binds, mode, read }) : read();
  };
  const prepare = (sql, binds = []) => ({ sql, binds,
    bind: (...values) => prepare(sql, values),
    all: async () => execute(sql, binds, 'all'),
    first: async () => execute(sql, binds, 'first'),
    run: async () => execute(sql, binds, 'run'),
  });
  const env = { STORAGE: 'd1', BRAIN_TIMEZONE: 'America/Phoenix', DB: { prepare,
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const s of statements) {
          const mode = /^\s*(SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(s.sql) && !/\b(INSERT|UPDATE|DELETE)\b/i.test(s.sql) || /\bRETURNING\b/i.test(s.sql) ? 'all' : 'run';
          results.push(execute(s.sql, s.binds, mode));
        }
        db.exec('COMMIT');
        return results;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  } };
  const run = (sql, ...values) => db.prepare(sql).run(...values);
  run(`INSERT INTO fin_entities(entity_slug,legal_name,kind,relationship,provenance,basis_state,recorded_at)
    VALUES ('business','Owner business','business','owned','owner_stated','confirmed',?)`, STAMP);
  function account(slug = 'operating', { kind = 'checking', mask = '1111', mode = 'manual', currency = 'USD' } = {}) {
    run(`INSERT INTO fin_accounts(account_slug,entity_slug,label,institution,account_kind,balance_role,mask,currency,feed_mode,status,provenance,basis_state,recorded_at)
      VALUES (?,'business',?,'Synthetic bank',?,?,?,?,?,'open','owner_stated','confirmed',?)`,
    slug, slug, kind, kind === 'card' ? 'liability' : 'asset', mask, currency, mode, STAMP);
  }
  function row(uid, slug, amount, { day = '2026-10-15', direction = 'outflow', memo = 'Office supplies', payee = 'Supply vendor', pending = 0, currency = 'USD', category = null } = {}) {
    run(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,payee,category,category_basis_state,pending,provenance,basis_state,recorded_at)
      VALUES (?,?,?,?,?,?,?,?,?,'confirmed',?,'owner_stated','confirmed',?)`, uid, slug, day, amount, direction, currency, memo, payee, category, pending, STAMP);
  }
  function coverage(slug, from = '2026-10-01', through = '2026-10-31', status = 'complete') {
    run(`INSERT INTO fin_account_coverage(account_slug,coverage_status,covered_from,covered_to,provenance,basis_state,computed_at,recorded_at)
      VALUES (?,?,?,?,'owner_stated','confirmed',?,?)`, slug, status, from, through, STAMP, STAMP);
  }
  function connection(slug, provider = 'plaid') {
    const ref = (provider === 'plaid' ? 'acct_' : 'sfa_') + createHash('sha256').update(slug).digest('hex').slice(0, 32);
    run('UPDATE fin_accounts SET feed_mode=\'live\',external_ref=?,source_feed=? WHERE account_slug=?', ref, 'bank-feed:' + slug, slug);
    run(`INSERT INTO bank_feed_items(item_ref,access_ciphertext,access_iv,environment,status,connected_at,last_synced_at)
      VALUES (?,?,?,'production','connected',?,?)`, slug, Buffer.from('synthetic storage only').toString('base64'), Buffer.from('synthetic iv').toString('base64'), STAMP, STAMP);
    if (provider === 'plaid') run(`INSERT INTO plaid_account_entity_assignments(item_ref,provider_account_id,account_ref,entity_slug,discovered_at,last_seen_at,assigned_at,updated_at)
      VALUES (?,?,?,'business',?,?,?,?)`, slug, slug, ref, STAMP, STAMP, STAMP, STAMP);
    else {
      run(`INSERT INTO simplefin_connections(item_ref,backfill_start,backfill_next,backfill_end,next_pull_at,updated_at)
        VALUES (?,'2026-10-01','2026-11-01','2026-10-31',?,?)`, slug, STAMP, STAMP);
      run(`INSERT INTO simplefin_account_assignments(item_ref,provider_account_id,account_ref,currency,entity_slug,first_seen_at,last_seen_at,assigned_at)
        VALUES (?,?,?,'USD','business',?,?,?)`, slug, slug, ref, STAMP, STAMP, STAMP);
    }
    run(`INSERT INTO bank_feed_health(tenant_id,item_ref,last_successful_sync_at,data_through) VALUES ('primary',?,?,?)`, slug, STAMP, '2026-10-31');
    return ref;
  }
  function importStatement(csv) {
    const input = readBankExport(new TextEncoder().encode(csv), { name: 'synthetic.csv', format: 'csv', currency: 'USD',
      sourceDocUid: 'synthetic-statement', accountHint: { accountKey: 'operating', accountKind: 'checking', mask: '1111' } });
    const validation = validateBankEnvelope(input);
    if (!validation.ok) throw Error('independent statement rejected: ' + validation.error);
    const plan = prepareBankExportImport(validation.envelope, { entitySlug: 'business', now: STAMP,
      origin: { provenance: 'extracted', sourceDocUid: 'synthetic-statement' } });
    if (!plan.receipt.imported) throw Error('independent statement import did not reach writer');
    for (const [sql, binds] of plan.statements) run(sql, ...binds);
    return plan.receipt;
  }
  return { db, env, calls, faults, run, account, row, coverage, connection, importStatement,
    first: (sql, ...binds) => db.prepare(sql).get(...binds),
    ask: (sql, period = OCT, options = {}) => queryMoney(env, { sql, ...period }, { now: () => NOW, ...options }),
    overview: (options = {}) => overviewMoney(env, { now: () => NOW, ...options }),
  };
}
