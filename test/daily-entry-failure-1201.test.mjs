import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";
import { dailyObservationStatus } from "../operations/daily-refresh-observation.mjs";

const NOW = new Date("2026-12-01T15:00:00Z");
for (const mode of ["missing", "invalid", "principal"]) test(`daily entry records ${mode} bootstrap failure without private exception text`, async t => {
  const home = mkdtempSync(join(process.env.HOME, "daily-entry-failure-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "manifest.json");
  if (mode !== "missing") writeFileSync(path, mode === "invalid" ? "PRIVATE-MARKER" : JSON.stringify({ brain: { domain: "brain.invalid" } }));
  let plans = 0;
  await assert.rejects(runDailyRefreshCli(path, {
    home, now: () => NOW, expectedDefinitionHash: `sha256:${"a".repeat(64)}`,
    platform: process.platform,
    resolvePrincipal: () => { throw new Error("SID discovery failed: PRIVATE-MARKER"); },
    brainModule: {}, buildPlan: () => { plans++; assert.fail("plan must not run"); },
  }), mode === "principal" ? /SID/ : /manifest could not be read/);
  assert.equal(plans, 0);
  const root = join(home, ".brain", "logs");
  const directories = readdirSync(root);
  assert.equal(directories.length, 1, "the reached bootstrap failure has durable evidence");
  const lines = readFileSync(join(root, directories[0], "daily.log"), "utf8");
  assert.doesNotMatch(lines, /PRIVATE-MARKER|manifest\.json|brain\.invalid|ENOENT|SID/);
  assert.deepEqual(lines.trim().split("\n").map(line => JSON.parse(line).result), ["running", "failed"]);
  const status = dailyObservationStatus({ identity: { id: "v1-canonical" }, manifest_path: path },
    { enabled: false }, { known: true, running: false }, true, { home, now: () => NOW });
  assert.equal(status.last_result, "failed", "schedule status finds the early failure by invocation path");
});
