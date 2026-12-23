// The daily line about Google Drive may not say OK while the status page asks for a review of many files.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";

const NOW = Date.parse("2026-12-05T15:00:00.000Z");

async function line(t, damaged) {
  const home = mkdtempSync(join(tmpdir(), "daily-damaged-")), path = join(home, "brain.manifest.json");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(path, "{}\n");
  const lines = [];
  let ran = 0;
  await runDailyRefreshCli(path, {
    home, platform: "linux", brainModule: {}, readUpdateTransaction: () => null, writeReceipt() {}, writeFailureLog() {},
    log: text => lines.push(text), now: () => new Date(ran ? NOW + 2000 : NOW),
    buildPlan: async () => ({ ready: true, enabled: true, identity: { id: "v1-damaged" }, manifest_path: path,
      sources: [{ key: "google_drive", run_key: "google_drive", source_names: ["drive"], class: "machine-pull", owner: "daily-task", status: "ready" }] }),
    acquireLock: () => ({ assertOwned() {}, release() {} }),
    runSource: async () => { ran++; return { entries: [{ key: "google_drive", status: "loaded" }] }; },
    readFreshness: async () => ({ drive: { kind: "drive", status: "ready", state: "ok",
      last_successful_run_at: new Date(ran ? NOW + 1000 : NOW - 86_400_000).toISOString(),
      last_failure: { version: 2, operation_class: "drive_changes_check", error_class: "file_attention", retry_state: "owner_action",
        reason_counts: { parse: damaged }, feed_caught_up: true, retained_old_count: 0 },
      latest_run: { run_id: ran ? "today" : "yesterday", lane: "incremental", metrics_version: 1, outcome: "completed", docs_added: 1, docs_failed: 0, docs_refused: 0,
        started_at: new Date(ran ? NOW : NOW - 86_401_000).toISOString(), finished_at: new Date(ran ? NOW + 1000 : NOW - 86_400_000).toISOString() } } }),
  });
  assert.equal(ran, 1);
  return lines.join("\n");
}

test("26 damaged Drive files are named and ask for a review", async t => {
  const said = await line(t, 26);
  assert.doesNotMatch(said, /OK: Google Drive/);
  assert.match(said, /Needs you: Google Drive[^\n]*26 files/);
});

test("22 damaged Drive files stay OK and are named", async t => {
  assert.match(await line(t, 22), /OK: Google Drive[^\n]*22 files/);
});
