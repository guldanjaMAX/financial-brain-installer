import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

test("the real CLI preflight crash gives an actionable sentence without blaming the installer", t => {
  const home = mkdtempSync(join(tmpdir(), "update-preflight-copy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [
    "--import", fileURLToPath(new URL("./fixtures/unexpected-crash.mjs", import.meta.url)),
    fileURLToPath(new URL("../brain.mjs", import.meta.url)), "update", "--help",
  ], { encoding: "utf8", env: cliTestEnvironment(home, { BRAIN_TEST_UNEXPECTED_ERROR: "UPDATE_PREFLIGHT_DECISION_REACHED" }) });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1);
  assert.match(output, /UPDATE_PREFLIGHT_DECISION_REACHED/u, "the probe reached the real crash renderer");
  assert.doesNotMatch(output, /This is a bug in the installer/u);
  assert.match(output, /Ask your installer to review this check, then try again\./u);
});
