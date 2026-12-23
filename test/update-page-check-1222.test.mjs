import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as brain from "../brain.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";
import { CURRENT_VERSION, PREVIOUS_VERSION } from "./helpers/package-version.mjs";

// The Windows step asks this first. "Yes" ends it with the words "Your Brain
// tools, daily imports and Claude connection are already up to date."
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "page-check-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const environment = cliTestEnvironment(home);
  const manifestPath = join(home, "brain.manifest.json");
  const manifest = { client: { slug: "fixture" }, brain: { version: CURRENT_VERSION, domain: "fixture.invalid" } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const serverPath = join(environment.LOCALAPPDATA, `FinancialBrain-v${CURRENT_VERSION}`, "node_modules", "brain-installer", "components", "brain-mcp.mjs");
  mkdirSync(dirname(serverPath), { recursive: true });
  writeFileSync(serverPath, "throw new Error('never started here');");
  const desired = brain.mcpRegistrationDescriptor(manifest, manifestPath, { baseUrl: "https://fixture.invalid", serverPath, environment });
  const claudeConfigPath = join(home, ".claude.json");
  writeFileSync(claudeConfigPath, JSON.stringify({ mcpServers: { fixture: desired } }));
  const checkpoint = { receiptRoot: home, agentOptions: { platform: "win32", environment, claudeConfigPath, serverPath },
    dailyOptions: { planDailyRefresh: () => ({ identity: { id: "v1-fixture" }, ready: true, enabled: false, sources: [] }),
      schedulerAdapter: { read: () => ({ exists: false }) }, schedulerOptions: { home }, existingSchedulerOwners: [] } };
  const asked = [];
  return { asked, finish: () => brain.windowsPublicUpdateCheckpoint(manifestPath, { ...checkpoint, complete: true }),
    // A source without the online question answers from this computer alone.
    check: answer => (brain.windowsPublicUpdateIsCurrent ?? ((path, options) => brain.windowsPublicUpdateCheckpoint(path, options.checkpoint)))(
      manifestPath, { checkpoint, http: async url => { asked.push(url); return answer(); } }) };
}
const online = (version, mode) => () => new Response(JSON.stringify({ ok: true, version, vector_drain_mode: mode,
  accepting_documents: mode === "active" }));

test("a paused online Brain is not called up to date", async t => {
  const f = fixture(t);
  assert.equal(await f.finish(), true, "the update once finished on this computer");
  assert.equal(await f.check(online(CURRENT_VERSION, "active")), true, "a healthy Brain ends the step at once");
  // brain rollback, or a second update that was stopped halfway, leaves this.
  assert.equal(await f.check(online(CURRENT_VERSION, "paused-for-upgrade")), false, "the step must go on and finish the Brain");
  assert.equal(await f.check(online(PREVIOUS_VERSION, "active")), false, "an older online Brain needs the update");
  assert.deepEqual([...new Set(f.asked)], ["https://fixture.invalid/health"], "only the public health page is read");
});

test("no answer, or a newer online Brain, changes nothing for the owner", async t => {
  const f = fixture(t);
  await f.finish();
  assert.equal(await f.check(() => { throw new Error("no internet"); }), true);
  assert.equal(await f.check(() => new Response("sign in", { status: 403 })), true);
  assert.equal(await f.check(online("99.0.0", "paused-for-upgrade")), true, "another computer has newer tools and is at work");
});
