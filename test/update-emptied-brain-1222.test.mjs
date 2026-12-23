import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { splitStatements } from "../brain.mjs";
import { rememberUpdateCorpus } from "../operations/update-corpus-guard.mjs";

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "emptied-brain-")));
  const db = new DatabaseSync(":memory:");
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const folder = new URL("../migrations/d1/", import.meta.url);
  for (const name of readdirSync(folder).filter(name => /^\d+.*\.sql$/u.test(name)).sort()) {
    for (const statement of splitStatements(readFileSync(new URL(name, folder), "utf8"))) db.exec(statement);
  }
  db.exec("INSERT INTO install_state(id,client_slug,product_version,schema_version,gate_version,installed_at) VALUES(1,'fixture','0.4.80',106,5,'2026-11-01T00:00:00Z')");
  const event = (source, kind, documents) =>
    db.prepare("INSERT INTO source_events(source_name,event,at,documents) VALUES(?,?,'2026-12-01T00:00:00Z',?)").run(source, kind, documents);
  return {
    loseHistory() { db.exec("DELETE FROM source_events WHERE event = 'ingest'"); },
    load(source) {
      db.prepare("INSERT INTO documents(doc_uid,source,source_id,title,ingested_at,content_hash) VALUES(?,?,?,'made up',1793491200000,?)")
        .run(`${source}:one`, source, `${source}-one`, source);
      event(source, "ingest", 1);
    },
    // The same two records the online Brain writes when the owner removes a whole source.
    remove(source) { this.lose(source); event(source, "forget", 1); },
    lose(source) { db.prepare("DELETE FROM documents WHERE source=?").run(source); },
    update: () => rememberUpdateCorpus({ accountId: "made-up-account", databaseId: "made-up-database", schemaVersion: 106,
      queryDatabase: async (_account, _database, sql) => ({ results: db.prepare(sql).all() }) },
    { directory: join(root, "history"), macAcl() {}, windowsAcl() {} }),
  };
}

test("an owner who removed every source can still update", async t => {
  const f = fixture(t);
  f.load("mail");
  f.load("folder");
  assert.equal(await f.update(), true, "the first update saw the documents");
  f.remove("mail");
  f.remove("folder");
  assert.equal(await f.update(), false, "an empty Brain is what the owner asked for");
  assert.equal(await f.update(), false, "and it stays so on the next try");
});

test("documents that vanished without a removal still stop the update", async t => {
  const f = fixture(t);
  f.load("mail");
  f.load("folder");
  await f.update();
  f.remove("mail");
  f.lose("folder");
  await assert.rejects(f.update(), /Possible data loss/u);
});

test("documents that vanished after a new import still stop the update", async t => {
  const f = fixture(t);
  f.load("mail");
  f.remove("mail");
  f.load("mail");
  f.lose("mail");
  await assert.rejects(f.update(), /Possible data loss/u);
});

test("a forget event alone cannot explain documents seen before history was lost", async t => {
  const f = fixture(t);
  f.load("folder");
  assert.equal(await f.update(), true);
  f.lose("folder");
  f.loseHistory();
  f.remove("other");
  await assert.rejects(f.update(), /Possible data loss/u);
});
