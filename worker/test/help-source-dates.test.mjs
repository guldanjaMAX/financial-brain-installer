import assert from "node:assert/strict";
import test from "node:test";
import { createProductFixture } from "./product-contract-fixture.mjs";
import { freshnessReport } from "../src/lib/store-d1.js";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
for (const scenario of ["failed-newer", "incomplete-newer", "legacy-newer", "all-failed", "partial-drive"]) {
  test("freshness last good run uses proven successful work: " + scenario, async () => {
    const f = await createProductFixture();
    try {
      f.raw(`INSERT INTO sources (name,kind,status,created_at,last_ingest_at,expected_refresh_seconds,stale_reason)
        VALUES ('fixture','drive','error','2026-11-01','2026-11-30T11:00:00.000Z',86400,'INGEST_FAILED')`);
      const insert = (id, start, finish, complete, failed, metrics, error, added = 0) => f.raw(
        `INSERT INTO sync_runs (run_id,source,lane,started_at,finished_at,walk_complete,docs_failed,metrics_version,error,docs_added)
         VALUES (?,'fixture','incremental',?,?,?,?,?,?,?)`, id, start, finish, complete, failed, metrics, error, added);
      if (scenario !== "all-failed") insert('good','2026-11-28T10:00:00.000Z','2026-11-28T11:00:00.000Z',1,0,1,null);
      insert('latest','2026-11-30T10:00:00.000Z','2026-11-30T11:00:00.000Z',
        ["failed-newer", "all-failed", "legacy-newer"].includes(scenario) ? 1 : 0,
        ["failed-newer", "all-failed", "partial-drive"].includes(scenario) ? 1 : 0,
        scenario === "legacy-newer" ? 0 : 1,
        ["failed-newer", "all-failed", "partial-drive"].includes(scenario) ? 'INGEST_FAILED' : null,
        scenario === "partial-drive" ? 2 : 0);
      const report = await freshnessReport(f.env, { now: NOW });
      assert.equal(report.sources.length, 1, "real SQL freshness projection reached");
      assert.ok(f.seen.sql.some(sql => /FROM sync_runs/.test(sql)), "run evidence was read");
      assert.equal(report.sources[0].last_good_run_at, scenario === "all-failed" ? null : '2026-11-28T11:00:00.000Z');
      if (scenario === "partial-drive") {
        assert.equal(report.sources[0].state, "broken", "unclassified file failures cannot soften a source error");
        assert.equal(report.sources[0].drive_partial_failed_count, undefined);
      }
      assert.ok(f.seen.sql.every(sql => /^\s*(SELECT|WITH)/i.test(sql)), "diagnostics never write");
    } finally { f.close(); }
  });
}
