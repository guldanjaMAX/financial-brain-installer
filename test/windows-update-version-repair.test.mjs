import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { mcpRegistrationDescriptor, windowsPublicUpdateCheckpoint } from "../brain.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";
import { CURRENT_VERSION } from "./helpers/package-version.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

test("mixed tools, manifest and Worker versions resume through the Windows gate and real update", async t => {
  const f = updateFixture(t, { resume: true, acceptanceOptions: { healthyRetrieval: true } });
  const messages = [];
  t.mock.method(console, "log", line => messages.push(String(line)));
  const environment = cliTestEnvironment(f.root);
  const serverPath = join(environment.LOCALAPPDATA, `FinancialBrain-v${CURRENT_VERSION}`, "node_modules", "brain-installer", "components", "brain-mcp.mjs");
  mkdirSync(dirname(serverPath), { recursive: true });
  writeFileSync(serverPath, "throw new Error('old entry is never executed');\n");
  const desired = mcpRegistrationDescriptor(f.manifest(), f.manifestPath, { serverPath, environment, baseUrl: "https://brain.example.invalid" });
  const config = join(f.root, ".claude.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { fixture: { type: "stdio", command: desired.command, args: desired.args, env: desired.env } } }));
  const options = { receiptRoot: f.root, agentOptions: { environment, claudeConfigPath: config, serverPath },
    dailyOptions: { planDailyRefresh: () => ({ identity: { id: "v1-fixture" }, enabled: false, ready: true, sources: [] }),
      schedulerAdapter: { read: () => ({ exists: false }) }, schedulerOptions: { home: f.root }, existingSchedulerOwners: [] } };
  // A formerly completed local commitment must not prevent recovery from an
  // interrupted mixed generation. Only this fixture setup changes the bytes.
  const original = readFileSync(f.manifestPath);
  writeFileSync(f.manifestPath, JSON.stringify({ ...f.manifest(), brain: { ...f.manifest().brain, version: CURRENT_VERSION } }));
  assert.equal(await windowsPublicUpdateCheckpoint(f.manifestPath, { ...options, complete: true }), true);
  writeFileSync(f.manifestPath, original);
  assert.equal(new Set([CURRENT_VERSION, f.manifest().brain.version, f.workerVersion()]).size, 3);
  assert.equal(f.state().enabled, false, "the real persisted daily recovery starts paused");
  assert.equal(await windowsPublicUpdateCheckpoint(f.manifestPath, options), false, "mixed owned generations select repair instead of a preflight refusal");
  assert.deepEqual(readFileSync(f.manifestPath), original, "the gate does not change the recorded generation");
  await f.run();
  assert.ok(f.events.includes("migration") && f.events.includes("deploy:active") && f.events.includes("health:exact"), "the real updater reached all injected cloud boundaries");
  assert.deepEqual([f.manifest().brain.version, f.workerVersion(), f.recordedVersion()], [CURRENT_VERSION, CURRENT_VERSION, CURRENT_VERSION]);
  assert.equal(f.state().enabled, true);
  assert.equal(f.transaction(), null);
  assert.equal(await windowsPublicUpdateCheckpoint(f.manifestPath, { ...options, complete: true }), true);
  assert.match(messages.join("\n"), /Done\. Your Brain is now on version/u);
});
