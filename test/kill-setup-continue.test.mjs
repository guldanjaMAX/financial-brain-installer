// A first setup that stops part-way through building the database must continue
// when the owner starts it again. Synthetic database only.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cmdMigrate } from "../brain.mjs";

const ACCOUNT = "a".repeat(32), DATABASE = "11111111-2222-4333-8444-555555555555";
function world(t, { databaseId = DATABASE } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "setup-continue-")));
  const db = new DatabaseSync(":memory:");
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const manifest = join(root, "brain.manifest.json"), intents = join(root, "intents");
  writeFileSync(manifest, JSON.stringify({
    client: { slug: "synthetic", display_name: "Synthetic" }, brain: { worker_name: "synthetic-brain", ring: "stable" },
    infrastructure: { cloudflare: { account_id: ACCOUNT, d1_database_id: databaseId, storage: "d1" } },
  }));
  const state = { changes: 0, stopAfter: 0 };
  const run = (options = {}) => cmdMigrate(manifest, {
    silent: true, resolveAccount: async () => ({ id: ACCOUNT }), migrationIntentDirectory: intents,
    d1Query: async (_account, _database, sql, params = []) => {
      if (/^\s*(?:SELECT|PRAGMA|WITH)\b/iu.test(sql)) return { results: db.prepare(sql).all(...params) };
      const result = db.prepare(sql).run(...params);
      // The change is stored, then the process stops before it hears so.
      if (++state.changes === state.stopAfter) throw Object.assign(new Error("fixture: process stopped"), { stopped: true });
      return { results: [], meta: { changes: Number(result.changes) } };
    }, ...options,
  });
  const stopAt = async n => {
    state.stopAfter = state.changes + n;
    await assert.rejects(run({ migrationPoll: { sleep: async () => { throw new Error("fixture: process stopped"); } } }), /process stopped/u);
    state.stopAfter = 0;
  };
  const receipts = () => { try { return readdirSync(intents).filter(name => name.startsWith("fresh-")); } catch { return []; } };
  const count = sql => Number(db.prepare(sql).get().n);
  return { root, db, state, run, stopAt, receipts, count, intents };
}
const complete = w => {
  assert.equal(w.count("SELECT COUNT(*) n FROM install_state"), 1);
  assert.equal(w.count("SELECT COUNT(*) n FROM schema_migrations"), w.count("SELECT MAX(version) n FROM schema_migrations"));
  assert.equal(w.count("SELECT COUNT(*) n FROM owner_financial_map_key_state"), 1);
  assert.equal(w.count("SELECT COUNT(*) n FROM source_original_id_key_state"), 1);
  assert.deepEqual(w.receipts(), [], "a finished setup leaves no receipt");
};

for (const n of [1, 2, 3, 40, 150, 400]) test(`setup continues after a stop at database change ${n}`, async t => {
  const w = world(t);
  await w.stopAt(n);
  assert.equal(w.count("SELECT COUNT(*) n FROM sqlite_master WHERE name = 'install_state'"), 1, "the stop left a half-built database");
  await w.run();
  complete(w);
});

test("setup continues after two stops in one evening", async t => {
  const w = world(t);
  await w.stopAt(30); await w.stopAt(60);
  await w.run();
  complete(w);
});

test("a half-built database that this computer did not start is still refused without a change", async t => {
  const w = world(t);
  await w.stopAt(40);
  const before = w.state.changes;
  await assert.rejects(w.run({ migrationIntentDirectory: join(w.root, "another-computer") }), /existing brain needs.*paused-writer cutover/is);
  const other = w.receipts().length;
  assert.equal(w.state.changes, before);
  assert.ok(other <= 1);
});

test("the receipt of another database does not count", async t => {
  const first = world(t);
  await first.stopAt(40);
  const second = world(t, { databaseId: "99999999-2222-4333-8444-555555555555" });
  await second.stopAt(40);
  const before = second.state.changes;
  await assert.rejects(second.run({ migrationIntentDirectory: first.intents }), /existing brain needs.*paused-writer cutover/is);
  assert.equal(second.state.changes, before);
});

test("a receipt next to an installed Brain does not open the direct path", async t => {
  const w = world(t);
  await w.stopAt(40);
  w.db.exec("INSERT INTO install_state (id, client_slug, product_version, schema_version, installed_at) VALUES (1, 'synthetic', '0.1.0', 1, '2026-01-01T00:00:00.000Z')");
  const before = w.state.changes;
  await assert.rejects(w.run(), /existing brain needs.*paused-writer cutover/is);
  assert.equal(w.state.changes, before);
});

test("a database that already holds other tables is refused and gets no receipt", async t => {
  const w = world(t);
  w.db.exec("CREATE TABLE somebody_elses (id INTEGER)");
  await assert.rejects(w.run(), /not provably fresh/iu);
  assert.equal(w.state.changes, 0);
  assert.deepEqual(w.receipts(), []);
});
