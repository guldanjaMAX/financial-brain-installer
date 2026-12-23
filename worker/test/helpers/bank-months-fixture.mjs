// Two made-up accounts. The bank gives their live SimpleFIN link only the days from LIVE_FROM on. The
// months before that stay empty until a file from the bank's website fills them. No two amounts are
// equal, so a payment that gets lost or counts twice always changes a total.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cmdImportBank, cmdLedger, cmdMoney } from '../../../brain.mjs';
import { createProductFixture } from '../product-contract-fixture.mjs';
import { overviewMoney } from '../../src/lib/money-overview.js';
import { queryMoney } from '../../src/lib/money-query.js';
import { assignSimpleFinAccountEntity, claimSimpleFinAccess, runSimpleFinMaintenance } from '../../src/lib/simplefin-bank-feed.js';

export const FIRST_DAY = '2026-01-01', LAST_FILE_DAY = '2026-08-11', LIVE_FROM = '2026-08-12', TODAY = '2026-12-21';
export const shift = (day, days) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
export const sum = rows => rows.reduce((total, row) => total + row.minor, 0);
/** The payments that the live link does not have. */
export const older = rows => rows.filter(row => row.day <= LAST_FILE_DAY);

const ACCOUNTS = { house: { name: 'House Checking', owner: 'home', first: 1003 }, store2: { name: 'Store Checking 2', owner: 'store-co', first: 2007 } };
const OPENING = 1_000_000, MANIFEST = 'brain.manifest.json';
const at = minute => `${TODAY}T15:${String(minute).padStart(2, '0')}:00.000Z`;
const noon = day => Date.parse(`${day}T12:00:00Z`) / 1000;
const decimal = minor => (minor / 100).toFixed(2);
// A payment every second day, every fifth one income. The last one is from today.
const payments = (id, first) => Array.from({ length: 178 }, (_, n) => ({ id: `${id}-${n}`, day: shift(FIRST_DAY, 2 * n),
  minor: n % 5 ? -(first + 11 * n) : 500_000 + first + 13 * n }));

const csv = rows => ['Date,Description,Debit,Credit', ...rows.map(row => [row.day, `SYNTHETIC ${row.id}`,
  row.minor < 0 ? decimal(-row.minor) : '', row.minor > 0 ? decimal(row.minor) : ''].join(','))].join('\n') + '\n';

/** What a bank gives to Quicken: its own account number, a number for each payment and the balance of the last day. */
function qfx(rows) {
  const plain = day => day.replaceAll('-', ''), last = rows.at(-1).day;
  return `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
ENCODING:USASCII
CHARSET:1252
COMPRESSION:NONE
OLDFILEUID:NONE
NEWFILEUID:NONE

<OFX>
<SIGNONMSGSRSV1>
<SONRS>
<STATUS><CODE>0<SEVERITY>INFO</STATUS>
<DTSERVER>${plain(TODAY)}080000
<LANGUAGE>ENG
</SONRS>
</SIGNONMSGSRSV1>
<BANKMSGSRSV1>
<STMTTRNRS>
<TRNUID>1
<STATUS><CODE>0<SEVERITY>INFO</STATUS>
<STMTRS>
<CURDEF>USD
<BANKACCTFROM>
<BANKID>000000000
<ACCTID>000000007731
<ACCTTYPE>CHECKING
</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>${plain(rows[0].day)}
<DTEND>${plain(last)}
${rows.map(row => `<STMTTRN>
<TRNTYPE>${row.minor < 0 ? 'DEBIT' : 'CREDIT'}
<DTPOSTED>${plain(row.day)}120000
<TRNAMT>${decimal(row.minor)}
<FITID>${row.id}
<NAME>SYNTHETIC ${row.id}
</STMTTRN>`).join('\n')}
</BANKTRANLIST>
<LEDGERBAL>
<BALAMT>${decimal(OPENING + sum(rows))}
<DTASOF>${plain(last)}
</LEDGERBAL>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>
`;
}

/** A Brain with the live link read to the end, and the owner's own commands to work on it. */
export async function createBook(t, ids = ['house', 'store2']) {
  t.mock.method(globalThis, 'fetch', async () => { throw Error('No external calls'); });
  t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(30)) });
  const f = await createProductFixture({ env: { BANK_FEED_PROVIDER: 'simplefin', BANK_FEED_ENV: 'production',
    BANK_FEED_WRAPPING_KEY_V2: 'v2.' + randomBytes(32).toString('base64url'), BRAIN_TIMEZONE: 'UTC' } });
  const folder = mkdtempSync(join(tmpdir(), 'bank-months-'));
  t.after(() => { f.close(); rmSync(folder, { recursive: true, force: true }); });
  for (const [slug, label, kind] of [['home', 'Home', 'household'], ['store-co', 'Store Co', 'business']]) f.raw(`INSERT INTO fin_entities
    (tenant_id,entity_slug,legal_name,display_label,kind,status,relationship,provenance,basis_state,recorded_at)
    VALUES ('primary',?,?,?,?,'active','owned','owner_stated','confirmed',?)`, slug, label, label, kind, at(0));
  const access = new URL('https://bridge.invalid/feed');
  access.username = access.password = 'synthetic';
  await claimSimpleFinAccess(f.env, { requestId: 'months-claim-000001', now: at(0),
    setupToken: btoa('https://bridge.invalid/claim'), fetchImpl: async () => new Response(access.href) });
  f.raw("UPDATE simplefin_connections SET backfill_start='2026-08-01',backfill_next='2026-08-01',backfill_end=?", TODAY);

  const book = new Map(ids.map(id => [id, payments(id, ACCOUNTS[id].first)]));
  const bank = async request => {
    const query = new URL(request.url ?? request).searchParams, start = Number(query.get('start-date')), end = Number(query.get('end-date'));
    return Response.json({ errlist: [], connections: [{ conn_id: 'bank', name: 'Example Bank' }], accounts: ids.map(id => ({ id, conn_id: 'bank',
      name: ACCOUNTS[id].name, currency: 'USD', balance: decimal(OPENING + sum(book.get(id))), 'balance-date': Date.parse(at(0)) / 1000,
      transactions: book.get(id).filter(row => row.day >= LIVE_FROM && noon(row.day) >= start && noon(row.day) < end)
        .map(row => ({ id: row.id, posted: noon(row.day), amount: decimal(row.minor), description: `SYNTHETIC ${row.id}` })) })) });
  };
  const ref = id => f.first('SELECT account_ref FROM simplefin_account_assignments WHERE source_account_id=?', id).account_ref;
  let minute = 1;
  const read = async () => {
    f.raw('UPDATE simplefin_connections SET next_pull_at=?', at(minute));
    const { items } = await runSimpleFinMaintenance(f.env, { now: at(minute++), daily: true, fetchImpl: bank });
    assert.equal(items[0].ok, true, items[0].code);
  };
  await read();
  for (const [i, id] of ids.entries()) await assignSimpleFinAccountEntity(f.env, { request_id: `months-assign-0000${i}`,
    entity_slug: ACCOUNTS[id].owner, account_ref: ref(id) }, { now: at(minute) });
  while (f.first('SELECT backfill_next<=backfill_end AS open FROM simplefin_connections').open) { assert.ok(minute < 12, 'the live history was read'); await read(); }

  const deps = { loadManifest: () => ({ m: { brain: { domain: 'brain.invalid' } } }), resolveAdminKey: () => 'fixture-admin-key',
    resolveBaseUrl: async () => 'https://brain.invalid', write() {},
    fetchImpl: (url, init) => f.worker.fetch(new Request(url, init), f.env, { waitUntil() {}, passThroughOnException() {} }) };
  const importFile = (name, text, flags) => {
    const file = join(folder, name);
    writeFileSync(file, text);
    return cmdImportBank({ brain: { domain: 'brain.invalid' } }, MANIFEST, { file, ...flags }, deps);
  };
  const slug = id => 'simplefin-' + ref(id).slice(4);
  const now = () => Date.parse(at(30));
  const ledger = (action, ...args) => cmdLedger([action, MANIFEST, ...args], deps);
  const ask = async (sql, period_from = FIRST_DAY, period_to = TODAY) => {
    const answer = await queryMoney(f.env, { sql, period_from, period_to, max_rows: 200 }, { now });
    assert.equal(answer.truncated, false);
    return answer;
  };
  const yearCoverage = async () => (await queryMoney(f.env, { preset: 'year_coverage', year: 2026 }, { now })).rows;
  const overview = () => overviewMoney(f.env, { now });
  return {
    f, slug, ask, yearCoverage, overview,
    rows: id => book.get(id),
    importCsv: (name, rows, entity) => importFile(`${name}.csv`, csv(rows), { entity, account: name, institution: 'Example Bank', 'account-kind': 'checking' }),
    importQfx: (rows, entity) => importFile('older.qfx', qfx(rows), { entity }),
    files: () => f.rows("SELECT account_slug FROM fin_accounts WHERE feed_mode='manual' AND superseded_by_id IS NULL ORDER BY id").map(row => row.account_slug),
    remove: (file, ...args) => ledger('remove-import', '--account', file, ...args),
    /** Links as the owner does: look first, then approve exactly that. A refused preview comes back as it is. */
    link: async (file, id, ...rest) => {
      const pair = ['--manual', file, '--live', slug(id), ...rest], plan = await ledger('link-accounts', ...pair, '--preview');
      return plan.blocked ? plan : ledger('link-accounts', ...pair, '--apply', '--approve', plan.plan_hash);
    },
    useBankFeedOnly: (id, answer) => cmdMoney(['feed-replaces', MANIFEST, '--account', slug(id), answer], deps),
    /** Everything the owner can ask about the money, to compare it before and after. */
    answers: async () => {
      const months = await ask(`SELECT account_slug,account_label,entity,substr(posted_on,1,7) AS month,direction,COUNT(*) AS n,SUM(amount_minor) AS minor
        FROM txn GROUP BY 1,2,3,4,5 ORDER BY 1,4,5`);
      return { months: months.rows, sure: months.confidence, coverage: await yearCoverage(), overview: await overview(),
        balances: f.rows('SELECT * FROM fin_balance_snapshots ORDER BY id') };
    },
  };
}
