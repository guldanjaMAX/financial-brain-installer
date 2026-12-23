// The recovery job of an interrupted update may run while the package folder is
// away. Everything it starts, the hidden Windows host too, must live outside it.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { preparePendingUpdateRecovery } from "../operations/pending-update-recovery.mjs";

test("the Windows recovery job starts nothing from the package folder", { skip: process.platform !== "win32" }, t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "recovery host ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const plan = { identity: { id: "v1-0123456789abcdef", principal: "sid:S-1-5-21-101-202-303-1001" },
    manifest_path: join(home, "brain.manifest.json"), manifest_path_hash: "sha256:path",
    manifest_content_hash: "sha256:content", source_plan_hash: "sha256:sources", cron: "0 9 * * *", timezone: "UTC" };
  let task = null;
  const adapter = { read: () => task, install: definition => { task = { exists: true, owned: true, enabled: true, definition }; } };
  const job = preparePendingUpdateRecovery(plan, { home, platform: "win32", adapter, nodePath: process.execPath, restrictDirectory() {} });
  const host = task.definition.native_contract.arguments.match(/"([^"]+daily-refresh-host\.js)" "/)[1];
  assert.equal(host, join(dirname(job.entry), "operations", "daily-refresh-host.js"));
  assert.deepEqual(readFileSync(host), readFileSync(new URL("../operations/daily-refresh-host.js", import.meta.url)));
});
