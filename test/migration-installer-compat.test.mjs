import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
const product = process.env.BRAIN_JOIN_PRODUCT_ROOT
  ? pathToFileURL(resolve(process.env.BRAIN_JOIN_PRODUCT_ROOT) + "/") : new URL("../", import.meta.url);
const { cmdMigrate, splitStatements } = await import(new URL("brain.mjs", product));
const { legacyAnswerSelfcheckMigration, legacyProductMigration, readMigrationLedger } = await import(new URL("operations/migration-ledger.mjs", product));
const { validateMigrationContract } = await import(new URL("operations/cloudflare-recovery-adapter.mjs", product));

const directory = new URL("migrations/d1/", product);
const checksum = sql => createHash("sha256").update(sql).digest("hex").slice(0, 16);
const migrations = readdirSync(directory).filter(name => /^\d+_.*\.sql$/.test(name)).sort().map(file => {
  const sql = readFileSync(new URL(file, directory), "utf8");
  return { version: Number.parseInt(file, 10), name: file.slice(0, -4), sql, checksum: checksum(sql) };
});
// Exact supplied Setup SQL; migrations 0001-0072 match the product byte for byte.
const installerSQL = readFileSync(new URL("fixtures/installer-attempts.sql", import.meta.url), "utf8");
const installer = { version: -1, name: "installer_0001_attempts", checksum: checksum(installerSQL) };
const stamp = "2026-01-01T00:00:00.000Z";

function record(db, migration) {
  db.prepare("INSERT INTO schema_migrations(version,name,checksum,applied_at) VALUES(?,?,?,?)")
    .run(migration.version, migration.name, migration.checksum, stamp);
}

function setupDB({ namespaced = false, product = false, through = migrations.at(-1).version } = {}) {
  const db = new DatabaseSync(":memory:");
  for (const migration of migrations.filter(m => m.version <= (product ? through : 72))) {
    for (const sql of splitStatements(migration.sql)) db.exec(sql);
    record(db, migration);
  }
  if (!product) {
    db.exec(installerSQL);
    record(db, namespaced ? installer : { ...installer, version: 73, name: "0073_installer_attempts" });
    db.prepare(`INSERT INTO installer_auth_attempts
      (attempt_id,account_id,rp_id,invite_hash,created_at,expires_at)
      VALUES(?,?,?,?,?,?)`).run("a".repeat(24), "b".repeat(32), "fixture.invalid", "c".repeat(64), 100, 200);
  }
  db.exec(`INSERT INTO install_state
    (id,client_slug,product_version,schema_version,gate_version,installed_at,ring)
    VALUES(1,'fixture','0.4.36',72,0,'${stamp}','test');
    INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash)
    VALUES('fixture-document','folder','fixture-original','Synthetic record',1,'fixture-hash');
    INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,
      provenance,basis_state,recorded_at)
    VALUES('fixture-txn','fixture-account','2026-01-01',12345,'outflow','owner_stated','confirmed','${stamp}');`);
  return db;
}

function adapter(db, log, crash = 0) {
  let mutations = 0;
  return async (_account, _database, sql, params = []) => {
    log.push({ sql, params });
    if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return { results: db.prepare(sql).all(...params) };
    const result = db.prepare(sql).run(...params);
    if (++mutations === crash) throw new Error("synthetic crash after committed statement");
    return { results: [], meta: { changes: Number(result.changes) } };
  };
}

function fixture(t) {
  const scratch = mkdtempSync(join(tmpdir(), "brain-installer-compat-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const manifest = join(scratch, "fixture.json");
  writeFileSync(manifest, JSON.stringify({
    client: { slug: "fixture" }, brain: { ring: "test" },
    infrastructure: { cloudflare: { account_id: "fixture-account", d1_database_id: "fixture-database" } },
  }));
  return (db, log = [], crash = 0, options = {}) => cmdMigrate(manifest, {
    silent: true, resolveAccount: async () => ({ id: "fixture-account" }),
    d1Query: adapter(db, log, crash), migrationIntentDirectory: join(scratch, "intents"), ...options,
  });
}

const schema = db => db.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master
  WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '%installer_auth_attempts%'
  ORDER BY type,name`).all();
const rows = (db, table) => db.prepare(`SELECT * FROM ${table}`).all();
const writes = log => log.filter(({ sql }) => !/^\s*(SELECT|PRAGMA)\b/i.test(sql));
const ledgerInsertions = log => log.filter(({ sql }) => /^INSERT INTO schema_migrations\b/u.test(sql));

test("schema 88 keeps its receipts and saved reports through the combined migrations", async t => {
  const migrate = fixture(t);
  const db = setupDB({ product: true, through: 88 });
  t.after(() => db.close());
  db.exec("UPDATE install_state SET schema_version=88");
  db.exec(installerSQL);
  record(db, installer);
  const insertVersion = db.prepare(`INSERT INTO owner_report_versions
    (name,version,action,recipe_json,request_id,request_hash,recorded_at)
    VALUES('Fixture report',?,?,?,?,?,?)`);
  insertVersion.run(1, "save", "{}", "fixture-save", "a".repeat(64), stamp);
  insertVersion.run(2, "update", '{"fixture":true}', "fixture-update", "b".repeat(64), stamp);
  insertVersion.run(3, "delete", null, "fixture-delete", "c".repeat(64), stamp);
  const preserved = ["schema_migrations", "owner_report_versions", "documents", "fin_transactions"];
  const snapshots = Object.fromEntries(preserved.map(table => [table, rows(db, table)]));
  const log = [];
  const plan = await readMigrationLedger({ migrations, query: adapter(db, log) });
  const expected = [
    "0089_plaid_transfer_evidence", "0090_monthly_report_packs", "0091_source_progress",
    "0092_provider_signin", "0093_bank_balance_checks", "0094_drive_account_identity",
    "0095_answer_selfcheck_newest", "0096_connector_save_consent", "0097_answer_selfcheck_citation_index",
    "0098_plaid_refresh_owner", "0099_microsoft_cloud", "0100_cloud_sync_status", "0101_history_load", "0102_conversation_summaries", "0103_conversation_summaries_on_request", "0104_owner_saved_images", "0105_feed_replaces_import", "0106_folder_photo_originals",
  ];
  assert.deepEqual(plan.pending.map(({ name }) => name), expected);
  assert.equal((await migrate(db, log)).applied, expected.length);
  assert.deepEqual(ledgerInsertions(log).map(({ params }) => params.slice(0, 2)),
    expected.map((name, index) => [89 + index, name]));
  assert.deepEqual(rows(db, "schema_migrations").filter(row => row.version <= 88), snapshots.schema_migrations);
  for (const table of preserved.slice(1)) assert.deepEqual(rows(db, table), snapshots[table]);
  assert.equal(rows(db, "install_state")[0].schema_version, 106);
  assert.deepEqual(rows(db, "fin_plaid_transaction_evidence"), []);
  assert.deepEqual(rows(db, "qbd_monthly_report_revisions"), []);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_documents_answer_selfcheck_newest'").get());
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const repeat = [];
  assert.equal((await migrate(db, repeat)).applied, 0);
  assert.deepEqual(ledgerInsertions(repeat), []);
});

for (const [through, expected] of [
  [91, [92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106]],
  [97, [98, 99, 100, 101, 102, 103, 104, 105, 106]],
  [101, [102, 103, 104, 105, 106]],
]) test(`schema ${through} walks to 106 once without changing retained data`, async t => {
  const migrate = fixture(t), db = setupDB({ product: true, through });
  t.after(() => db.close());
  const originVersion = through === 101 ? "0.4.45" : "0.4.36";
  db.prepare("UPDATE install_state SET schema_version=?,product_version=?").run(through, originVersion);
  assert.equal(rows(db, "install_state")[0].product_version, originVersion, "recorded update origin reached");
  db.prepare(`INSERT INTO owner_report_versions
    (name,version,action,recipe_json,request_id,request_hash,recorded_at)
    VALUES('Fixture report',1,'save','{}','fixture-save',?,'2026-01-01T00:00:00.000Z')`).run("a".repeat(64));
  const preserved = ["schema_migrations", "documents", "fin_transactions", "owner_report_versions"];
  const saved = Object.fromEntries(preserved.map(table => [table, rows(db, table)]));
  const log = [];
  const plan = await readMigrationLedger({ migrations, query: adapter(db, log) });
  assert.deepEqual(plan.pending.map(m => m.version), expected, "nonempty upgrade decision reached");
  assert.equal(writes(log).length, 0, "ledger planning never writes");
  assert.deepEqual(await migrate(db, log), { applied: 106 - through, schemaVersion: 106 });
  assert.deepEqual(rows(db, "schema_migrations").filter(row => row.version <= through), saved.schema_migrations);
  for (const table of preserved.slice(1)) assert.deepEqual(rows(db, table), saved[table]);
  assert.equal(rows(db, "fin_transactions")[0].amount_minor, 12345);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  const after = rows(db, "schema_migrations"), repeat = [];
  assert.deepEqual(await migrate(db, repeat), { applied: 0, schemaVersion: 106 });
  assert.deepEqual(ledgerInsertions(repeat), []);
  assert.ok(!writes(repeat).some(({ sql }) => /^\s*(CREATE|ALTER|DROP)\b/i.test(sql)));
  assert.deepEqual(rows(db, "schema_migrations"), after);
  assert.equal(rows(db, "install_state")[0].product_version, originVersion, "migration alone cannot advance the verified product version");
});

test("a populated marker-only schema 95 receives the citation index on ordinary migrate", async t => {
  const migrate = fixture(t), db = setupDB({ product: true, through: 95 });
  t.after(() => db.close());
  db.exec("UPDATE install_state SET schema_version=95");
  const before = rows(db, "schema_migrations");
  const documents = rows(db, "documents"), transactions = rows(db, "fin_transactions");
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_documents_answer_selfcheck_newest'").get(), undefined);
  const log = [];
  const plan = await readMigrationLedger({ migrations, query: adapter(db, log) });
  assert.deepEqual(plan.pending.map(m => m.version), [96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106], "ordinary upgrade decision reached");
  assert.deepEqual(await migrate(db, log), { applied: 11, schemaVersion: 106 });
  assert.deepEqual(rows(db, "schema_migrations").filter(row => row.version <= 95), before);
  assert.deepEqual(rows(db, "documents"), documents);
  assert.deepEqual(rows(db, "fin_transactions"), transactions);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_documents_answer_selfcheck_newest'").get());
  assert.deepEqual(await migrate(db), { applied: 0, schemaVersion: 106 });
});

test("the exact original 0095 receipt stays applied and verified recovery retains its SQL", async t => {
  const migrate = fixture(t);
  const db = setupDB({ product: true, through: 94 });
  t.after(() => db.close());
  const original = legacyAnswerSelfcheckMigration(migrations.find(m => m.version === 95), "12c8854557fec522");
  assert.equal(createHash("sha256").update(original.sql).digest("hex"),
    "12c8854557fec52223221220cae35721a2f905f0ecf3a77aa175d9a16f6ccf28");
  db.exec(original.sql);
  record(db, original);
  const before = rows(db, "schema_migrations");
  assert.deepEqual(validateMigrationContract(before).at(-1), original);
  assert.deepEqual(await migrate(db), { applied: 11, schemaVersion: 106 });
  assert.deepEqual(rows(db, "schema_migrations").filter(row => row.version <= 95), before);
  assert.equal(rows(db, "schema_migrations").at(-1).version, 106);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_documents_answer_selfcheck_newest'").get());
  db.exec("UPDATE schema_migrations SET checksum='unrecognized' WHERE version=95");
  await assert.rejects(migrate(db), /was already applied but its content has changed/);
});

test("an existing SAVEBUILD receipt keeps its exact 0096 SQL and applies 0097 through 0106", async t => {
  const migrate = fixture(t), db = setupDB({ product: true, through: 95 });
  t.after(() => db.close());
  const original = legacyProductMigration(migrations.find(m => m.version === 96), "364d43fe6a6edece");
  assert.equal(createHash("sha256").update(original.sql).digest("hex"),
    "364d43fe6a6edece91e96c9245d83fb3eb79ae8cfe8cef9c9e51d29b923cf087");
  db.exec(original.sql);
  record(db, original);
  db.exec("UPDATE install_state SET schema_version=96");
  const before = rows(db, "schema_migrations");
  assert.deepEqual(validateMigrationContract(before).at(-1), original);
  assert.deepEqual(await migrate(db), { applied: 10, schemaVersion: 106 });
  assert.deepEqual(rows(db, "schema_migrations").slice(0, 96), before);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='drive_folder_work'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='index' AND name='idx_documents_answer_selfcheck_newest'").get());
  assert.deepEqual(await migrate(db), { applied: 0, schemaVersion: 106 });
  db.exec("UPDATE schema_migrations SET checksum='unrecognized' WHERE version=96");
  await assert.rejects(migrate(db), /was already applied but its content has changed/);
});

test("persistent 7429 exhausts backoff, leaves ALTER unrecorded and permits a normal retry", async t => {
  const migrate = fixture(t);
  const db = setupDB({ product: true, through: 88 });
  t.after(() => db.close());
  const before = rows(db, "schema_migrations");
  const query = adapter(db, []);
  const sleeps = [];
  let attempts = 0;
  const error = Object.assign(new Error("7429: D1 DB is overloaded"), { status: 429, cloudflareErrorCodes: [7429] });
  await assert.rejects(migrate(db, [], 0, {
    migrationPoll: { sleep: async ms => { sleeps.push(ms); } },
    d1Query: async (...args) => {
      if (args[2].startsWith("ALTER TABLE plaid_sync_stage_transactions")) {
        attempts++;
        throw error;
      }
      return query(...args);
    },
  }), failure => failure === error);
  assert.equal(attempts, 4);
  assert.deepEqual(sleeps, [10_000, 20_000, 30_000]);
  assert.deepEqual(rows(db, "schema_migrations"), before);
  assert.deepEqual(await migrate(db), { applied: 18, schemaVersion: 106 });
});

function assertUpgraded(db, expectedSchema, saved) {
  assert.deepEqual(schema(db), expectedSchema);
  assert.deepEqual(rows(db, "documents"), saved.documents);
  assert.deepEqual(rows(db, "installer_auth_attempts"), saved.attempts);
  assert.deepEqual(rows(db, "fin_transactions"), saved.transactions);
  assert.deepEqual(db.prepare("SELECT version,name,checksum FROM schema_migrations WHERE version>0 ORDER BY version").all().map(row => ({ ...row })),
    migrations.map(({ version, name, checksum }) => ({ version, name, checksum })));
  assert.deepEqual(db.prepare("SELECT version,name,checksum,applied_at FROM schema_migrations WHERE version<0").all().map(row => ({ ...row })),
    [{ ...installer, applied_at: stamp }]);
  assert.equal(rows(db, "install_state")[0].schema_version, migrations.at(-1).version);
  assert.equal(rows(db, "install_state")[0].product_version, "0.4.36", "schema migration cannot claim a verified deployment");
}

test("installer fixture pins the supplied SQL digest", () => {
  assert.equal(createHash("sha256").update(installerSQL).digest("hex"),
    "7de7b0137171174750150e57e6c644555e0b8716904a917e905c4d82b64d1808");
  assert.equal(splitStatements(installerSQL).length, 1);
});

for (const namespaced of [false, true]) {
  test(`cmdMigrate upgrades ${namespaced ? "namespaced" : "legacy"} Setup to the fresh product schema`, async t => {
    const migrate = fixture(t), db = setupDB({ namespaced }), fresh = setupDB({ product: true });
    t.after(() => { db.close(); fresh.close(); });
    const saved = { documents: rows(db, "documents"), attempts: rows(db, "installer_auth_attempts"), transactions: rows(db, "fin_transactions") };
    const log = [];
    const plan = await readMigrationLedger({ migrations, query: adapter(db, log) });
    assert.deepEqual(plan.pending.map(m => m.version), [73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 106]);
    assert.equal(writes(log).length, 0, "update preflight recognizes the row without writes");
    const result = await migrate(db, log);
    assert.equal(result.applied, plan.pending.length);
    assertUpgraded(db, schema(fresh), saved);
    assert.equal(log.filter(({ sql }) => /^UPDATE schema_migrations SET version/.test(sql)).length, namespaced ? 0 : 1);
    const rerunLog = [];
    assert.equal((await migrate(db, rerunLog)).applied, 0);
    assert.equal(writes(rerunLog).filter(({ sql }) => /schema_migrations|CREATE|ALTER|DROP/i.test(sql)).length, 0);
    assertUpgraded(db, schema(fresh), saved);
  });
}

test("cmdMigrate preserves a populated product-75 ledger through the joined schema and repeat", async t => {
  const migrate = fixture(t), db = setupDB({ product: true, through: 75 });
  const fresh = setupDB({ product: true });
  t.after(() => { db.close(); fresh.close(); });
  db.exec("UPDATE install_state SET schema_version=75,product_version='0.4.39'");
  assert.equal(rows(db, "install_state")[0].product_version, "0.4.39", "ordinary origin is product 0.4.39/schema 75");
  for (const table of ["owner_financial_map_key_state", "source_original_id_key_state"])
    db.prepare(`INSERT INTO ${table}(tenant_id,signing_salt) VALUES('primary',?)`).run("a".repeat(64));
  const saved = { documents: rows(db, "documents"), transactions: rows(db, "fin_transactions"),
    receipts: rows(db, "schema_migrations"), ownerKey: rows(db, "owner_financial_map_key_state"),
    originalKey: rows(db, "source_original_id_key_state") };
  const log = [];
  assert.equal((await migrate(db, log)).applied, 106 - 75);
  assert.deepEqual(ledgerInsertions(log).map(({ params }) => [params[0], params[1], params[3]]),
    migrations.slice(75).map(({ version, name, checksum }) => [version, name, checksum]));
  assert.ok(log.some(({ sql }) => /SELECT version, checksum, name, applied_at/.test(sql)), "product ledger decision reached");
  assert.equal(log.filter(({ sql }) => /^UPDATE schema_migrations SET version/.test(sql)).length, 0);
  assert.deepEqual(schema(db), schema(fresh));
  assert.deepEqual(rows(db, "documents"), saved.documents);
  assert.deepEqual(rows(db, "fin_transactions"), saved.transactions);
  assert.deepEqual(rows(db, "schema_migrations").filter(row => row.version <= 75), saved.receipts);
  assert.equal(rows(db, "schema_migrations").length, 106);
  assert.equal(rows(db, "install_state")[0].schema_version, 106);
  assert.equal(rows(db, "install_state")[0].product_version, "0.4.39", "only verified update advances the product version");
  assert.deepEqual(rows(db, "owner_financial_map_key_state"), saved.ownerKey);
  assert.deepEqual(rows(db, "source_original_id_key_state"), saved.originalKey);
  const before = rows(db, "schema_migrations"), repeat = [];
  assert.equal((await migrate(db, repeat)).applied, 0);
  assert.equal(writes(repeat).filter(({ sql }) => /schema_migrations|CREATE|ALTER|DROP/i.test(sql)).length, 0);
  assert.deepEqual(rows(db, "schema_migrations"), before);
  assert.deepEqual(rows(db, "documents"), saved.documents);
  assert.deepEqual(rows(db, "fin_transactions"), saved.transactions);
  assert.deepEqual(rows(db, "owner_financial_map_key_state"), saved.ownerKey);
  assert.deepEqual(rows(db, "source_original_id_key_state"), saved.originalKey);
});

test("cmdMigrate preserves owner report recipes and versions across repeated update migration", async t => {
  const migrate = fixture(t), db = setupDB({ product: true });
  t.after(() => db.close());
  const recipe = JSON.stringify({ name: 'Synthetic monthly report', owner_wording: 'My month end report',
    date_rule: 'previous_month_end', entity_filter: ['fixture'], output_shape: 'table',
    sections: [{ title: 'Statements', lines: [{ id: 'cash', label: 'Cash', currency: 'USD', source: { kind: 'missing', need: 'a dated statement' } }] }] });
  for (const [version, action] of [[1, 'save'], [2, 'update']]) db.prepare(`INSERT INTO owner_report_versions
    (name,version,action,recipe_json,request_id,request_hash,recorded_at) VALUES (?,?,?,?,?,?,?)`)
    .run('Synthetic monthly report', version, action, recipe, `update-survival-${version}`, 'a'.repeat(64), stamp);
  const saved = rows(db, 'owner_report_versions'), log = [];
  assert.equal((await migrate(db, log)).applied, 0);
  assert.ok(log.some(({ sql }) => /SELECT version, checksum, name, applied_at/.test(sql)), 'real updater ledger path reached');
  assert.deepEqual(rows(db, 'owner_report_versions'), saved);
  assert.equal((await migrate(db, [])).applied, 0);
  assert.deepEqual(rows(db, 'owner_report_versions'), saved);
});

test("cmdMigrate restarts after every committed rekey, SQL, receipt and seed statement", async t => {
  const migrate = fixture(t), probe = setupDB(), fresh = setupDB({ product: true });
  t.after(() => { probe.close(); fresh.close(); });
  const log = [];
  await migrate(probe, log);
  const boundaries = writes(log).length;
  assert.ok(boundaries >= 13, "rekey and the entire product suffix must be reached");
  for (let crash = 1; crash <= boundaries; crash++) {
    const db = setupDB();
    try {
      const saved = { documents: rows(db, "documents"), attempts: rows(db, "installer_auth_attempts"), transactions: rows(db, "fin_transactions") };
      const crashedLog = [];
      await assert.rejects(migrate(db, crashedLog, crash), /synthetic crash/);
      assert.equal(writes(crashedLog).length, crash);
      await migrate(db);
      assertUpgraded(db, schema(fresh), saved);
    } finally { db.close(); }
  }
  t.diagnostic(`${boundaries} committed-statement crash boundaries recovered`);
});

const invalid = [
  ["wrong legacy checksum", "UPDATE schema_migrations SET checksum='wrong' WHERE version=73"],
  ["different unknown name", "UPDATE schema_migrations SET name='0073_unknown' WHERE version=73"],
  ["legacy name at another key", "UPDATE schema_migrations SET version=76 WHERE version=73"],
  ["unknown row after the legacy row", "INSERT INTO schema_migrations VALUES(76,'0076_unknown','fixed','wrong')"],
  ["prefix checksum drift", "UPDATE schema_migrations SET checksum='wrong' WHERE version=72"],
  ["prefix gap", "DELETE FROM schema_migrations WHERE version=71"],
  ["duplicate installer receipts", `INSERT INTO schema_migrations VALUES(-1,'${installer.name}','${stamp}','${installer.checksum}')`],
  ["wrong namespaced checksum", `UPDATE schema_migrations SET version=-1,name='${installer.name}',checksum='wrong' WHERE version=73`],
  ["unknown negative key", "UPDATE schema_migrations SET version=-2 WHERE version=73"],
  ["unknown namespaced name with the right checksum", "UPDATE schema_migrations SET version=-1,name='installer_unknown' WHERE version=73"],
];
for (const [name, sql] of invalid) {
  test(`cmdMigrate rejects ${name} before any write`, async t => {
    const migrate = fixture(t), db = setupDB();
    t.after(() => db.close());
    db.exec(sql);
    const before = db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), log = [];
    await assert.rejects(migrate(db, log), /ledger|content has changed/);
    assert.ok(log.some(({ sql }) => /SELECT version, checksum, name, applied_at/.test(sql)), "ledger decision was reached");
    assert.equal(writes(log).length, 0);
    assert.deepEqual(db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(), before);
  });
}

test("cmdMigrate requires exact receipt readback before applying product SQL", async t => {
  const scratch = mkdtempSync(join(tmpdir(), "brain-installer-readback-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const manifest = join(scratch, "fixture.json");
  writeFileSync(manifest, JSON.stringify({ infrastructure: { cloudflare: { d1_database_id: "fixture" } } }));
  const db = setupDB(), log = [];
  t.after(() => db.close());
  const query = adapter(db, log);
  let moves = 0;
  await assert.rejects(cmdMigrate(manifest, {
    silent: true, resolveAccount: async () => ({ id: "fixture" }),
    d1Query: async (...args) => {
      if (/^UPDATE schema_migrations SET version/.test(args[2])) {
        moves++;
        return { results: [], meta: { changes: 0 } };
      }
      return query(...args);
    },
  }), /receipt move could not be verified/);
  assert.equal(moves, 1, "the move was attempted");
  assert.equal(log.filter(({ sql }) => /SELECT version, checksum, name, applied_at/.test(sql)).length, 2);
  assert.equal(writes(log).length, 0, "no product statement may follow an unverified move");
});
