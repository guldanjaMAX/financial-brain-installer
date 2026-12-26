import { CURRENT_VERSION } from "../helpers/package-version.mjs";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleHealthDaily } from "../../worker/src/lib/health-causes.js";

const migrations = new URL("../../migrations/d1/", import.meta.url);
export function brain() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(migrations).filter(f => f.endsWith(".sql")).sort()) sqlite.exec(readFileSync(new URL(file, migrations), "utf8"));
  const schema = Math.max(...readdirSync(migrations).filter(f => f.endsWith(".sql")).map(f => Number(f.slice(0, 4))));
  sqlite.prepare("INSERT INTO install_state(id,client_slug,product_version,schema_version,installed_at) VALUES(1,'synthetic',?,?,'2026-12-01T00:00:00.000Z')").run(CURRENT_VERSION, schema);
  const statement = (sql, binds = []) => ({
    bind: (...values) => statement(sql, values),
    first: async column => { const row = sqlite.prepare(sql).get(...binds); return row === undefined ? null : column ? row[column] : { ...row }; },
    all: async () => ({ results: sqlite.prepare(sql).all(...binds).map(row => ({ ...row })), success: true, meta: {} }),
    run: async () => ({ success: true, meta: { changes: Number(sqlite.prepare(sql).run(...binds).changes) } }),
  });
  const DB = { prepare: sql => statement(sql), batch: async list => Promise.all(list.map(s => s.all())) };
  const env = { STORAGE: "d1", DB, BRAIN_NAME: "synthetic", ADMIN_KEY: "synthetic-key", BRAIN_ADMIN_KEY: "synthetic-key" };
  const source = (name, kind, seconds) => sqlite.prepare("INSERT INTO sources(name,kind,status,created_at,expected_refresh_seconds) VALUES(?,?,'ready','2026-12-01T00:00:00.000Z',?)").run(name, kind, seconds);
  source("calendar", "calendar", 86400); source("bank_activity", "bank_activity", 86400);
  return { env, sqlite, report: body => handleHealthDaily(env, new Request("https://brain.test/api/admin/brain/health-daily", { method: "POST", body: JSON.stringify(body) })),
    age: at => sqlite.prepare("UPDATE source_events SET at=? WHERE event='health_daily_v1'").run(new Date(at).toISOString()) };
}
