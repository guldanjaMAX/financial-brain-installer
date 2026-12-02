import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { splitStatements } from "../../brain.mjs";
import { commit, openWriter, prepare, reader } from "../src/lib/commit-boundary.js";

const START = Date.parse("2026-01-01T00:00:00Z");
const migrations = new URL("../../migrations/d1/", import.meta.url);
const allowlist = JSON.parse(readFileSync(new URL("./fixtures/commit-boundary-allowlist.json", import.meta.url)));
const isGuard = sql => /\bAS commit_boundary_guard\b/.test(sql);

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const f = { now: START, guards: 0, beforeBatch: null, enforce: true };
  for (const file of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    for (const sql of splitStatements(readFileSync(new URL(file, migrations), "utf8"))) db.exec(sql);
  }
  db.function("unixepoch", { varargs: true }, (...args) => {
    assert.deepEqual(args, ["subsec"]);
    return f.now / 1000;
  });
  db.exec("CREATE TABLE fixture_record (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)");
  db.exec("CREATE TABLE fixture_debt (id INTEGER PRIMARY KEY)");
  function prepared(sql, args = []) {
    return {
      sql, args,
      bind: (...next) => prepared(sql, next),
      async first() { return execute(this).results[0] ?? null; },
      async all() { return execute(this); },
    };
  }
  function execute({ sql, args }) {
    if (isGuard(sql)) f.guards++;
    const statement = db.prepare(sql);
    if (statement.columns().length) return { results: statement.all(...args) };
    const { changes } = statement.run(...args);
    return { results: [], meta: { changes } };
  }
  f.env = { DB: {
    prepare: prepared,
    async batch(statements, file = "lib/commit-boundary.js") {
      f.beforeBatch?.();
      const writes = statements.some(({ sql }) => !/^\s*SELECT\b/i.test(sql));
      if (f.enforce && writes && !Object.hasOwn(allowlist, file) && !isGuard(statements[0].sql)) {
        throw new Error("unguarded fixture write batch");
      }
      db.exec("BEGIN");
      try {
        const results = statements.map(execute);
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } };
  f.gate = state => db.prepare("UPDATE write_barrier SET state=?,epoch=epoch+1 WHERE id=1").run(state);
  f.open = (options = {}) => openWriter(f.env, { family: "ingest", startedAt: START, ...options });
  f.commit = (writer, options = {}, env = f.env) => commit(env, writer, {
    writeClass: "record", identity: { kind: "fixture", id: "synthetic" },
    revision: { id: "fixture-revision-1", order: 1 },
    idempotencyKey: "fixture-operation-1",
    statements: [prepare("INSERT OR REPLACE INTO fixture_record VALUES (1, 10)")],
    ...options,
  });
  f.value = () => db.prepare("SELECT value FROM fixture_record WHERE id=1").get()?.value;
  f.receipts = () => db.prepare("SELECT count(*) AS count FROM commit_receipts").get().count;
  return f;
}

for (const writeClass of ["record", "authority", "projection", "ephemeral"]) {
  test(`durable pause handles ${writeClass} and leaves reads available`, async t => {
    const f = fixture(t);
    const writer = await f.open();
    assert.equal((await f.commit(writer, { writeClass })).outcome, "committed");
    f.gate("paused");
    const before = f.guards;
    const attempt = f.commit(writer, { writeClass, idempotencyKey: "fixture-paused" });
    if (writeClass === "ephemeral") assert.deepEqual(await attempt, { outcome: "superseded", results: [] });
    else await assert.rejects(attempt, { name: "WritePaused" });
    assert.equal(f.guards, before + 1);
    assert.equal(f.receipts(), 1);
    assert.equal((await reader(f.env).prepare("SELECT value FROM fixture_record").first()).value, 10);
    await assert.rejects(f.open(), { name: "WritePaused" });
  });
}

test("epoch changes between writer open and batch admission", async t => {
  const f = fixture(t);
  const writer = await f.open({ epoch: 999 });
  assert.equal(writer.epoch, 1);
  // Test the SQL fence independently of the adapter's batch-shape assertion.
  f.enforce = false;
  let flips = 0;
  f.beforeBatch = () => { f.gate("paused"); f.gate("open"); flips++; };
  await assert.rejects(f.commit(writer), { name: "StaleEpoch" });
  assert.equal(flips, 1);
  assert.equal(f.guards, 1);
  assert.equal(f.value(), undefined);
  assert.equal(f.receipts(), 0);
  f.beforeBatch = null;
  assert.equal((await f.commit(await f.open())).outcome, "committed");
});

test("deadline is enforced by the batch at exactly ten minutes", async t => {
  const f = fixture(t);
  const writer = await f.open();
  assert.equal(writer.deadline, START + 600_000);
  f.now = START + 600_000;
  await assert.rejects(f.commit(writer), { name: "DeadlinePassed" });
  assert.equal(f.guards, 1);
  assert.equal(f.value(), undefined);
  assert.equal(f.receipts(), 0);
  f.now--;
  assert.equal((await f.commit(writer)).outcome, "committed");
});

test("deployment pause refuses a writer even with the gate open", async t => {
  const f = fixture(t);
  const writer = await f.open();
  f.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  await assert.rejects(f.commit(writer), { name: "WritePaused" });
  assert.equal(f.guards, 1);
  assert.equal(f.receipts(), 0);
  delete f.env.VECTOR_DRAIN_MODE;
  assert.equal((await f.commit(writer)).outcome, "committed");
});

test("a replay runs no caller statements and keeps exactly one receipt", async t => {
  const f = fixture(t);
  const writer = await f.open();
  assert.equal((await f.commit(writer)).outcome, "committed");
  const forbidden = prepare("INSERT INTO fixture_record VALUES (1, 99)");
  assert.deepEqual(await f.commit(writer, { statements: [forbidden] }), { outcome: "replayed", results: [] });
  assert.equal(f.guards, 2);
  assert.equal(f.value(), 10);
  assert.equal(f.receipts(), 1);
});

test("revision order, including tombstones, prevents late overwrites", async t => {
  const f = fixture(t);
  const writer = await f.open();
  assert.equal((await f.commit(writer, {
    revision: { id: "a", order: 2 }, idempotencyKey: "fixture-newer",
    statements: [], tombstone: prepare("DELETE FROM fixture_record WHERE id=1"),
    debt: prepare("INSERT INTO fixture_debt VALUES (1)"),
  })).outcome, "committed");
  assert.deepEqual(await f.commit(writer, { revision: { id: "z", order: 1 } }), {
    outcome: "superseded", results: [],
  });
  assert.equal(f.guards, 2);
  assert.equal(f.value(), undefined);
  assert.equal(f.receipts(), 1);
  assert.equal((await reader(f.env).prepare("SELECT count(*) AS count FROM fixture_debt").first()).count, 1);
});

test("a payload failure rolls back its writes, debt and receipt", async t => {
  const f = fixture(t);
  const writer = await f.open();
  const duplicate = prepare("INSERT INTO fixture_debt VALUES (1)");
  await assert.rejects(f.commit(writer, { debt: [duplicate, duplicate] }), /UNIQUE constraint failed/);
  assert.equal(f.guards, 1);
  assert.equal(f.value(), undefined);
  assert.equal(f.receipts(), 0);
  assert.equal((await reader(f.env).prepare("SELECT count(*) AS count FROM fixture_debt").first()).count, 0);
  assert.equal((await f.commit(writer, { debt: duplicate })).outcome, "committed");
});

test("reader rejects writes and cannot replace SQL through its returned handle", async t => {
  const f = fixture(t);
  const read = reader(f.env);
  assert.equal((await read.prepare("SELECT ? AS value").bind("semicolon;").first()).value, "semicolon;");
  assert.equal((await read.prepare("WITH x AS (SELECT replace('a-b','-',' ') AS value) SELECT value FROM x").first()).value, "a b");
  for (const sql of ["DELETE FROM fixture_record", "SELECT 1; DELETE FROM fixture_record",
    "WITH x AS (SELECT 1) DELETE FROM fixture_record",
    "WITH x AS (SELECT 1) REPLACE INTO fixture_record SELECT 1, 2", "PRAGMA user_version=1"]) {
    assert.throws(() => read.prepare(sql), TypeError);
  }
  const select = read.prepare("SELECT 1");
  assert.throws(() => { select.sql = "DELETE FROM fixture_record"; }, TypeError);
});

test("fixture rejects unguarded batches outside the allowlist", async t => {
  const f = fixture(t);
  const statements = [f.env.DB.prepare("INSERT INTO fixture_record VALUES (1, 20)")];
  await assert.rejects(f.env.DB.batch(statements, "lib/fixture.js"), /unguarded fixture write batch/);
  assert.equal(f.value(), undefined);
  assert.equal(f.guards, 0);
  await f.env.DB.batch(statements, "lib/store.js");
  assert.equal(f.value(), 20);
  assert.equal((await f.commit(await f.open())).outcome, "committed");
  assert.equal(f.guards, 1);
});

// Fixed seed varies opaque keys and identifiers while each row keeps its own control.
let seed = 0x11260071;
const nextId = () => `fixture-${(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)}`;
for (const [label, options, expected] of [
  ["family", { family: "bank-sync" }, "committed"],
  ["identity kind", { identity: { kind: nextId(), id: "synthetic" } }, "IdempotencyConflict"],
  ["identity id", { identity: { kind: "fixture", id: nextId() } }, "IdempotencyConflict"],
  ["revision id", { revision: { id: nextId(), order: 1 } }, "IdempotencyConflict"],
  ["revision order", { revision: { id: "fixture-revision-1", order: 2 } }, "IdempotencyConflict"],
  ["equal-order different revision", { revision: { id: nextId(), order: 1 }, idempotencyKey: nextId() }, "RevisionConflict"],
  ["equal-order same revision", { idempotencyKey: nextId() }, "committed"],
]) {
  test(`receipt comparison covers ${label}`, async t => {
    const f = fixture(t);
    const writer = await f.open();
    assert.equal((await f.commit(writer)).outcome, "committed");
    const { family, ...input } = options;
    const candidate = family ? await f.open({ family }) : writer;
    const attempt = f.commit(candidate, input);
    if (expected === "committed") {
      assert.equal((await attempt).outcome, expected);
      assert.equal(f.receipts(), 2);
    } else {
      await assert.rejects(attempt, { name: expected });
      assert.equal(f.receipts(), 1);
    }
    assert.equal(f.guards, 2);
    assert.equal((await f.commit(writer)).outcome, "replayed");
    assert.equal(f.guards, 3);
  });
}

for (const pause of ["gate", "deployment"]) {
  test(`ephemeral writer opens during ${pause} pause and drops at commit`, async t => {
    const f = fixture(t);
    const options = { writeClass: "ephemeral" };
    const setPause = enabled => {
      if (pause === "gate") f.gate(enabled ? "paused" : "open");
      else f.env.VECTOR_DRAIN_MODE = enabled ? "paused-for-upgrade" : undefined;
    };
    setPause(true);
    await assert.rejects(f.open(), { name: "WritePaused" });
    const writer = await f.open(options);
    assert.equal((await f.commit(writer, options)).outcome, "superseded");
    assert.equal(f.guards, 1);
    assert.equal(f.receipts(), 0);
    setPause(false);
    assert.equal((await f.commit(writer, options)).outcome, "superseded");
    assert.equal(f.guards, 2);
    assert.equal(f.receipts(), 0);
    assert.equal((await f.commit(await f.open(options), options)).outcome, "committed");
    assert.equal(f.guards, 3);
  });
}

test("ephemeral open remembers a deployment pause that clears during gate read", async t => {
  const f = fixture(t);
  const originalPrepare = f.env.DB.prepare;
  let reads = 0;
  f.env.DB.prepare = sql => {
    const statement = originalPrepare(sql);
    if (!sql.includes("SELECT state, epoch")) return statement;
    return {
      async first() {
        const gate = await statement.first();
        delete f.env.VECTOR_DRAIN_MODE;
        reads++;
        return gate;
      },
    };
  };
  const options = { writeClass: "ephemeral" };
  f.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  const writer = await f.open(options);
  assert.equal(reads, 1);
  assert.equal((await f.commit(writer, options)).outcome, "superseded");
  assert.equal(f.guards, 1);
  assert.equal(f.receipts(), 0);
  assert.equal((await f.commit(await f.open(options), options)).outcome, "committed");
  assert.equal(reads, 2);
  assert.equal(f.guards, 2);
});

for (const [prefix, nested] of [["bad JSON path:", false], ["JSON path error near", true]]) {
  test(`guard classifies ${prefix} on replay`, async t => {
    const f = fixture(t);
    const batch = f.env.DB.batch;
    f.env.DB.batch = async (...args) => {
      try {
        return await batch(...args);
      } catch (error) {
        const marker = /(?:bad JSON path:|JSON path error near) '([^']+)'/.exec(error.message)?.[1];
        assert.match(marker ?? "", /^replay-/);
        const rewritten = new Error(`${prefix} '${marker}'`);
        throw nested ? new Error("wrapped database error", { cause: rewritten }) : rewritten;
      }
    };
    const writer = await f.open();
    assert.equal((await f.commit(writer)).outcome, "committed");
    assert.equal((await f.commit(writer)).outcome, "replayed");
    assert.equal(f.guards, 2);
    assert.equal(f.receipts(), 1);
  });
}

test("writer custody preserves the original deployment pause environment", async t => {
  const f = fixture(t);
  const writer = await f.open();
  f.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  await assert.rejects(f.commit(writer, {}, { DB: f.env.DB }), /writer opened for this environment/);
  assert.equal(f.guards, 0);
  await assert.rejects(f.commit(writer), { name: "WritePaused" });
  assert.equal(f.guards, 1);
  delete f.env.VECTOR_DRAIN_MODE;
  assert.equal((await f.commit(writer)).outcome, "committed");
});

test("reserved and unknown families cannot open a writer", async t => {
  const f = fixture(t);
  for (const family of ["cloud-source-sync", nextId()]) {
    await assert.rejects(f.open({ family }), /Unknown or reserved commit family/);
  }
  assert.equal((await f.commit(await f.open())).outcome, "committed");
});
