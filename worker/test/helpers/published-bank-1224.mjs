// Made-up bank connections of the published 0.4.80: one through Plaid and one through SimpleFIN.
// The rows in ../fixtures/published-0480-banks.json were written by the timer of the 0.4.80 Worker itself, through these helpers:
//   node worker/test/helpers/published-bank-1224.mjs <folder of 0.4.80 with its packages>
// A test puts the rows in a fresh database and lets the timer of this build go on. Every request to a bank service is kept.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DAY = 86_400_000;
const START = Date.parse("2026-12-10T15:00:00Z"), STORED = fileURLToPath(new URL("../fixtures/published-0480-banks.json", import.meta.url));
const day = time => new Date(time).toISOString().slice(0, 10), json = (value, status = 200) => Response.json(value, { status });
export const published = () => JSON.parse(readFileSync(STORED, "utf8"));

/** The parts of one Worker version that the helpers use. */
export async function worker(root) {
  const at = file => import(pathToFileURL(join(resolve(root), "worker", file)).href);
  return { root: resolve(root), ...await at("test/product-contract-fixture.mjs"), entry: (await at("src/index.js")).default, simplefin: await at("src/lib/simplefin-bank-feed.js"),
    feed: await at("src/lib/bank-feed.js"), assign: await at("src/lib/plaid-account-entities.js") };
}

const ENV = { BANK_FEED_ENV: "production", BANK_FEED_WRAPPING_KEY_V2: `v2.${"A".repeat(43)}`, BRAIN_TIMEZONE: "America/Phoenix" };
const SERVICE = { plaid: { BANK_FEED_PROVIDER: "plaid", BANK_FEED_CLIENT_ID: "fixture-client", BANK_FEED_SECRET: "fixture-production-secret", BANK_FEED_SANDBOX_SECRET: "fixture-sandbox-secret" }, simplefin: { BANK_FEED_PROVIDER: "simplefin" } };
async function database(version, provider, owner) {
  const f = await version.createProductFixture({ productRoot: version.root, env: { ...ENV, ...SERVICE[provider] } });
  f.sqlite.function("unixepoch", { varargs: true }, (...a) => Math.floor((!a.length || a[0] === "now" ? Date.now() : Date.parse(a[0])) / 1000));
  version.seedOwnedEntity(f, "owner-business", "Synthetic business");
  if (!owner) return f;
  const triggers = f.rows("SELECT name,sql FROM sqlite_master WHERE type='trigger'");
  for (const { name } of triggers) f.sqlite.exec(`DROP TRIGGER "${name}"`);
  f.sqlite.exec("PRAGMA foreign_keys=OFF");
  for (const [table, rows] of Object.entries(owner.rows)) for (const row of rows) {
    const names = Object.keys(row);
    f.raw(`INSERT OR REPLACE INTO "${table}" (${names.map(name => `"${name}"`).join(",")}) VALUES (${names.map(() => "?").join(",")})`, ...Object.values(row));
  }
  f.sqlite.exec("PRAGMA foreign_keys=ON");
  for (const { sql } of triggers) f.sqlite.exec(sql);
  return f;
}
/** Every row of the banks and the books that is not in a new, empty database. Search and page texts are left out. */
function changed(f, fresh) {
  const out = {};
  for (const { name } of f.rows("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")) {
    if (!/^(bank_|simplefin_|plaid_|fin_)/.test(name)) continue;
    const old = new Set(fresh.rows(`SELECT * FROM "${name}"`).map(row => JSON.stringify(row))), rows = f.rows(`SELECT * FROM "${name}"`).map(row => ({ ...row })).filter(row => !old.has(JSON.stringify(row)));
    if (rows.length) out[name] = rows;
  }
  return out;
}
/** The Worker's timer, once an hour, until the time is over or `stop` says so. */
async function timer(version, f, until, stop = () => false) {
  for (; Date.now() < until && !stop(); mock.timers.setTime(Date.now() + 3_600_000)) {
    const jobs = [];
    await version.entry.scheduled({ cron: "* * * * *", scheduledTime: Date.now() }, f.env, { waitUntil: job => jobs.push(job) });
    await Promise.all(jobs);
  }
}

// One payment in two months for two years, and one in two days from the first day on.
const PAYMENTS = [...Array.from({ length: 12 }, (_, n) => START - (12 - n) * 60 * DAY), ...Array.from({ length: 8 }, (_, n) => START + 2 * n * DAY - 3_600_000)].map((time, n) => ({ n, time, cents: 100 + n * 7 }));
const known = () => PAYMENTS.filter(row => row.time <= Date.now());
const bank = {
  /** SimpleFIN shows the payments of the asked days. It warns when more than 45 days are asked. */
  simplefin: asked => async request => {
    const query = new URL(typeof request === "string" ? request : request.url).searchParams, from = Number(query.get("start-date")) * 1000, to = Number(query.get("end-date")) * 1000;
    asked.push({ from: day(from), to: day(to - 1), at: day(Date.now()) }); asked.shown = known().map(row => `pay-${row.n}`);
    return json({ errlist: to - from > 45 * DAY ? [{ code: "gen.api", msg: "Requested date range exceeds recommended range of 45 days. In the future, this may be capped." }] : [],
      accounts: [{ id: "main", name: "Checking", currency: "USD", balance: ((900_000 - known().reduce((sum, row) => sum + row.cents, 0)) / 100).toFixed(2), "balance-date": Math.floor(Date.now() / 1000),
        transactions: known().filter(row => row.time >= from && row.time < to).map(row => ({ id: `pay-${row.n}`, posted: Math.floor(row.time / 1000), amount: `-${(row.cents / 100).toFixed(2)}`, description: `SYNTHETIC PAYMENT ${row.n}` })) }] });
  },
  /** Plaid gives three payments a page. `down` makes it fail from that place on. */
  plaid: (asked, down = Infinity) => async (url, init) => {
    const { pathname } = new URL(url), body = JSON.parse(init.body);
    if (pathname === "/accounts/get") return json({ accounts: [{ account_id: "account-main", name: "Checking", mask: "1234", type: "depository", subtype: "checking", balances: { current: "100.00", available: "100.00", iso_currency_code: "USD" } }] });
    if (pathname !== "/transactions/sync") throw new Error(`unexpected request ${pathname}`);
    const from = Number((body.cursor || "place-0").slice(6)), rows = known().slice(from, from + 3);
    if (from >= down) return json({ error_code: "INTERNAL_SERVER_ERROR" }, 500);
    asked.push({ from, count: rows.length }); asked.shown = known().map(row => `pay-${row.n}`);
    return json({ added: rows.map(row => ({ transaction_id: `pay-${row.n}`, account_id: "account-main", amount: (row.cents / 100).toFixed(2), iso_currency_code: "USD", date: day(row.time), pending: false, name: `Synthetic payment ${row.n}` })),
      modified: [], removed: [], next_cursor: `place-${from + rows.length}`, has_more: from + rows.length < known().length, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" });
  },
};
const live = f => f.rows("SELECT external_id AS id FROM fin_transactions WHERE superseded_by_id IS NULL AND removed_at IS NULL").map(row => row.id);

/** Goes on from a saved state for some days. Returns what the service was asked, which payments it had shown by then, and which are in the books. */
export async function goOn(version, provider, owner, days) {
  mock.timers.enable({ apis: ["Date"], now: owner.clock });
  const f = await database(version, provider, owner), asked = [], real = globalThis.fetch;
  globalThis.fetch = bank[provider](asked);
  try { const before = live(f); await timer(version, f, owner.clock + days * DAY); return { asked, before, after: live(f), shown: asked.shown }; }
  finally { globalThis.fetch = real; mock.timers.reset(); f.close(); }
}

/** Written once, with the timer of the published Worker. */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const old = await worker(process.argv[2]), states = {}, real = globalThis.fetch;
  for (const name of ["simplefin_loading", "simplefin_finished", "plaid_loading", "plaid_finished"]) {
    const provider = name.split("_")[0], loading = name.endsWith("loading"), asked = [];
    mock.timers.enable({ apis: ["Date"], now: START });
    const f = await database(old, provider), fresh = await database(old, provider), at = () => new Date().toISOString(), books = () => f.first("SELECT COUNT(*) AS n FROM fin_transactions").n;
    if (provider === "simplefin") {
      const access = Object.assign(new URL("https://bridge.invalid/access"), { username: "synthetic", password: "synthetic" });
      await old.simplefin.claimSimpleFinAccess(f.env, { requestId: "published-claim-0001", now: at(), setupToken: btoa("https://bridge.invalid/claim"), fetchImpl: async () => new Response(access.href) });
      globalThis.fetch = bank.simplefin(asked);
      await timer(old, f, START + DAY, () => f.first("SELECT account_ref FROM simplefin_account_assignments"));
      await old.simplefin.assignSimpleFinAccountEntity(f.env, { request_id: "published-assign-0001", entity_slug: "owner-business", account_ref: f.first("SELECT account_ref FROM simplefin_account_assignments").account_ref }, { now: at() });
      await timer(old, f, START + 4 * DAY, () => { const c = f.first("SELECT backfill_start,backfill_next FROM simplefin_connections"); return loading && c.backfill_next > c.backfill_start; });
    } else {
      const sealed = await old.feed.encryptAccessReference(f.env, "fixture-access-main");
      f.raw("INSERT INTO bank_feed_items (tenant_id,item_ref,access_ciphertext,access_iv,key_version,environment,status,connected_at) VALUES ('primary','main-item',?,?,?,'production','connected',?)", sealed.ciphertext, sealed.iv, sealed.keyVersion, at());
      await old.assign.discoverPlaidAccountAssignments(f.env, { itemRef: "main-item", accounts: [{ providerAccountId: "account-main" }], at: at() });
      f.raw("UPDATE plaid_account_entity_assignments SET entity_slug='owner-business',assigned_at=?", at());
      globalThis.fetch = bank.plaid(asked, loading ? 6 : Infinity);
      await timer(old, f, START + (loading ? 3_600_000 : 2 * DAY));
    }
    states[name] = { clock: Date.now(), rows: changed(f, fresh), asked };
    process.stderr.write(`${name}: ${books()} payments saved, ${asked.length} requests, ${JSON.stringify(states[name]).length} bytes\n`);
    f.close(); fresh.close(); globalThis.fetch = real; mock.timers.reset();
  }
  writeFileSync(STORED, `${JSON.stringify(states)}\n`);
}
