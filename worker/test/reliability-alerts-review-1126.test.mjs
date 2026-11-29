import assert from "node:assert/strict";
import test from "node:test";
import { ownerReliabilityAlerts } from "../src/lib/reliability-alerts.js";

const now = Date.parse("2026-11-25T12:00:00Z");
const drive = {
  name: "Drive",
  kind: "gdrive",
  status: "ready",
  last_ingest_at: new Date(now).toISOString(),
  expected_refresh_seconds: 86400,
};

function alertsFor(source) {
  const DB = {
    prepare(sql) {
      if (/FROM sources s\b/.test(sql)) return { all: async () => ({ results: [source] }) };
      if (/FROM sync_runs sr\b/.test(sql)) return { all: async () => ({ results: [] }) };
      if (/FROM vector_outbox_retry_state\b/.test(sql)) {
        return { bind() { return this; }, first: async () => null };
      }
      throw new Error("Unexpected fixture query");
    },
  };
  return ownerReliabilityAlerts({ DB }, { now });
}

test("a Drive review hold triggers an aggregate source-attention warning", async () => {
  const result = await alertsFor({ ...drive, stale_reason: "SAFETY_REVIEW_REQUIRED" });
  assert.equal(result.status, "attention");
  assert.deepEqual(result.alerts, [{
    id: "sources_need_attention",
    severity: "warning",
    count: 1,
    broken: 0,
    message: "1 source needs attention before the Brain can claim current coverage.",
  }]);
});

for (const [state, overrides, status, severity, broken] of [
  ["ok", {}, "ok"],
  ["broken", { status: "error" }, "action_required", "critical", 1],
  ["stale", { last_ingest_at: "2026-11-22T12:00:00Z" }, "attention", "warning", 0],
  ["unscheduled", { expected_refresh_seconds: null }, "ok"],
]) {
  test(`a ${state} source keeps its owner alert status`, async () => {
    const result = await alertsFor({ ...drive, ...overrides });
    assert.equal(result.status, status);
    assert.equal(result.alerts.length, severity ? 1 : 0);
    if (severity) {
      const [alert] = result.alerts;
      assert.equal(alert.id, "sources_need_attention");
      assert.equal(alert.severity, severity);
      assert.equal(alert.count, 1);
      assert.equal(alert.broken, broken);
    }
  });
}
