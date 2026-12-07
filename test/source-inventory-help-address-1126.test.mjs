import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { SOURCE_INVENTORY_HELP_URL } from "../operations/source-inventory-pages.mjs";

const expectedHelp = "https://financialbrain.ai/help/SOURCE_INVENTORY_UNAVAILABLE";
const reason = "source_inventory_unavailable: source freshness could not be read.";

async function runWithInventoryOutage(t, inventoryDiagnostic) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "inventory-help-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}\n");
  const lines = [];
  const result = await runDailyRefreshCli(manifestPath, {
    brainModule: {},
    buildPlan: async () => ({
      ready: true,
      enabled: true,
      identity: { id: "v1-inventoryhelp" },
      manifest_path: manifestPath,
      max_runtime_minutes: 45,
      sources: [{ key: "drive", class: "machine-pull", owner: "daily-task", status: "ready" }],
    }),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => ({ status: "complete" }),
    readFreshness: async () => {
      throw Object.assign(new Error("synthetic inventory outage"), { inventoryDiagnostic });
    },
    readUpdateTransaction: () => null,
    writeReceipt: () => {},
    writeFailureLog: () => {},
    home,
    now: () => new Date("2026-10-02T00:00:00.000Z"),
    log: line => lines.push(line),
  });
  const line = lines.find(value => value.startsWith("Needs you: drive."));
  assert.ok(line, "daily refresh printed the source line");
  return { result, line, otherLines: lines.filter(value => value !== line) };
}

test("inventory help uses the exact public address for its code", () => {
  assert.ok(SOURCE_INVENTORY_HELP_URL === expectedHelp, "inventory help must use its public code URL");
});

test("daily source output includes certificate guidance and the public help suffix", async t => {
  const { line } = await runWithInventoryOutage(t, {
    stage: "request", failure_class: "tls", http_status: null,
    mode: "freshness", pages_read: 0, retry_exhausted: false,
  });
  assert.match(line, /TLS certificate was rejected/);
  assert.ok(line.endsWith(` | ${reason} Help: ${expectedHelp}`));
});

test("inventory help contains no local install path", () => {
  assert.ok(!/^file:|(?:^|\/)[a-z]:|\\|\/(?:home|users|node_modules|financialbrain|onboarding)\//i
    .test(SOURCE_INVENTORY_HELP_URL), "inventory help must not expose a local path");
});

test("daily refresh prints the public help address for unavailable inventory", async t => {
  const { line } = await runWithInventoryOutage(t);
  assert.ok(line.endsWith(` | ${reason} Help: ${expectedHelp}`) && !line.includes("file:"),
    "the daily source line must end with the public help address");
});

test("daily refresh retains the inventory code, reason, and other help output", async t => {
  const { result, line, otherLines } = await runWithInventoryOutage(t);
  assert.equal(result.sources[0].reason_code, "source_inventory_unavailable");
  const [beforeHelp, , ...extraHelp] = line.split(" Help: ");
  assert.ok(beforeHelp.endsWith(` | ${reason}`), "daily refresh retains the reason text");
  assert.deepEqual(extraHelp, []);
  assert.deepEqual(otherLines.filter(value => value.includes(" Help: ")), []);
});
