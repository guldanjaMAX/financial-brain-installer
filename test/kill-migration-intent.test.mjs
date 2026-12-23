// The process stops between saving "I will add this column" and adding it, or
// the request is lost. The next run must finish the change without an installer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runRestartSafeMigrationStatements } from "../brain.mjs";
import { createMigrationStatementIntentStore } from "../operations/migration-statement-intent.mjs";

const ALTER = "ALTER TABLE notes ADD COLUMN owner_label TEXT", MINUTE = 60_000;
function world(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "migration-intent-kill-")));
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY)");
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const instant = Date.parse("2032-01-01T12:00:00Z");
  t.mock.method(Date, "now", () => instant);
  const store = () => {
    const claims = createMigrationStatementIntentStore({ directory, accountId: "fixture-account", databaseId: "fixture-db", migrationChecksum: "fixture" });
    return { ...claims, claim(sql) {
      const sent = claims.claim(sql);
      if (sent) older(0);
      return sent;
    } };
  };
  const records = () => readdirSync(directory).map(name => join(directory, name));
  // Time passes by making the saved record older: its age is what counts.
  let elapsed = 0;
  const older = ms => {
    elapsed += ms;
    const at = new Date(instant - elapsed);
    for (const file of records()) utimesSync(file, at, at);
  };
  const w = { directory, db, store, records, older, clock: 0, sends: [], send: sql => db.exec(sql) };
  w.columns = () => db.prepare("PRAGMA table_info(notes)").all().map(row => row.name);
  w.inspections = 0;
  w.run = () => runRestartSafeMigrationStatements([ALTER], async sql => { w.sends.push(w.clock); w.send(sql); return { results: [] }; }, {
    statementIntent: store(), inspectStatement: async sql => { w.inspections++; return { results: db.prepare(sql).all() }; },
    now: () => w.clock, sleep: async ms => { w.clock += ms; older(ms); },
  });
  return w;
}
const finished = w => { assert.deepEqual(w.columns(), ["id", "owner_label"]); assert.deepEqual(w.records(), [], "no record stays behind"); };
const lost = () => Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" });

test("a change that was saved but never sent is sent after 15 minutes", async t => {
  const w = world(t);
  assert.equal(w.store().claim(ALTER), true);
  await w.run();
  assert.equal(w.sends.length, 1);
  assert.ok(w.inspections >= 2, "an aged claim alone cannot authorize the change");
  assert.ok(w.sends[0] >= 15 * MINUTE, `not before 15 minutes, was ${w.sends[0] / MINUTE}`);
  finished(w);
});

test("the next day the same change needs one check, not another 15 minutes", async t => {
  const w = world(t);
  w.store().claim(ALTER); w.older(24 * 60 * MINUTE);
  await w.run();
  assert.equal(w.sends.length, 1);
  assert.ok(w.clock <= 2 * MINUTE, `took ${w.clock / MINUTE} minutes`);
  finished(w);
});

test("a computer clock that was put back does not block the change", async t => {
  const w = world(t);
  w.store().claim(ALTER); w.older(-24 * 60 * MINUTE);
  await w.run();
  assert.equal(w.sends.length, 1);
  finished(w);
});

test("a stop while the record is being made leaves an empty one, which the next run completes", async t => {
  const w = world(t);
  w.store().claim(ALTER);
  writeFileSync(w.records()[0], "");
  await w.run();
  assert.deepEqual(w.sends, [0]);
  finished(w);
});

test("a lost request heals inside the same run", async t => {
  const w = world(t);
  let first = true;
  w.send = sql => { if (first) { first = false; throw lost(); } w.db.exec(sql); };
  await w.run();
  assert.equal(w.sends.length, 2);
  assert.ok(w.sends[1] >= 15 * MINUTE);
  finished(w);
});

test("the earlier change arrives at the last moment: the column exists once and the run finishes", async t => {
  const w = world(t);
  w.store().claim(ALTER);
  w.send = sql => { w.db.exec(sql); w.db.exec(sql); };
  await w.run();
  assert.equal(w.sends.length, 1);
  finished(w);
});

test("a change that arrives during the wait is not sent again", async t => {
  const w = world(t);
  let first = true;
  w.send = sql => { if (first) { first = false; w.db.exec(sql); throw lost(); } throw new Error("sent twice"); };
  await w.run();
  assert.equal(w.sends.length, 1);
  finished(w);
});

test("a second lost request still stops with the known message and keeps its record", async t => {
  const w = world(t);
  w.send = () => { throw lost(); };
  await assert.rejects(w.run(), error => error.supportCode === "MIGRATION_STILL_APPLYING");
  assert.equal(w.sends.length, 2);
  assert.equal(w.records().length, 1);
  assert.deepEqual(w.columns(), ["id"]);
});

test("a refused change is not repeated for ever", async t => {
  const w = world(t);
  w.store().claim(ALTER); w.older(24 * 60 * MINUTE);
  w.send = () => { throw new Error("no such table: notes"); };
  await assert.rejects(w.run(), /no such table/u);
  assert.equal(w.sends.length, 1);
  assert.equal(w.records().length, 1);
});

test("a record that another command just removed counts as new, not as an error", t => {
  const w = world(t);
  assert.equal(w.store().age(ALTER), 0);
});

test("a damaged record still blocks the change", async t => {
  const w = world(t);
  w.store().claim(ALTER);
  writeFileSync(w.records()[0], "{"); w.older(24 * 60 * MINUTE);
  await assert.rejects(w.run(), /intent cannot be verified/u);
  assert.equal(w.records().length, 1);
  assert.equal(w.sends.length, 0);
});

test("a missing table inventory never authorizes a retry, even with an old claim", async t => {
  const w = world(t);
  assert.equal(w.store().claim(ALTER), true);
  w.older(60 * MINUTE);
  let checked = 0;
  await assert.rejects(runRestartSafeMigrationStatements([ALTER], async () => { w.sends.push(w.clock); }, {
    statementIntent: w.store(), inspectStatement: async () => { checked++; return { results: [] }; },
    now: () => w.clock, sleep: async ms => { w.clock += ms; },
  }), error => error.supportCode === "MIGRATION_STILL_APPLYING");
  assert.ok(checked > 1);
  assert.deepEqual(w.sends, []);
  assert.equal(w.records().length, 1);
});
