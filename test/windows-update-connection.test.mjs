import assert from "node:assert/strict";
import fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { syncBuiltinESMExports } from "node:module";
import * as brain from "../brain.mjs";
import { CURRENT_VERSION, PREVIOUS_VERSION } from "./helpers/package-version.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "update-connection-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const environment = cliTestEnvironment(home);
  const manifestPath = join(home, "brain.manifest.json");
  const manifest = { client: { slug: "fixture" }, brain: { version: CURRENT_VERSION, domain: "fixture.invalid" } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const serverPath = join(environment.LOCALAPPDATA, `FinancialBrain-v${CURRENT_VERSION}`, "node_modules", "brain-installer", "components", "brain-mcp.mjs");
  mkdirSync(dirname(serverPath), { recursive: true });
  writeFileSync(serverPath, "throw new Error('old entry must never execute');");
  const desired = brain.mcpRegistrationDescriptor(manifest, manifestPath, { baseUrl: "https://fixture.invalid", serverPath, environment });
  const config = join(home, ".claude.json");
  const agentOptions = { platform: "win32", environment, claudeConfigPath: config, serverPath };
  const dailyOptions = { planDailyRefresh: () => ({ identity: { id: "v1-fixture" }, ready: true, enabled: false, sources: [] }),
    schedulerAdapter: { read: () => ({ exists: false }) }, schedulerOptions: { home }, existingSchedulerOwners: [] };
  return { home, environment, manifest, manifestPath, desired, config,
    checkpoint: complete => brain.windowsPublicUpdateCheckpoint(manifestPath, { complete, receiptRoot: home, agentOptions, dailyOptions }),
    reconcile: () => brain.refreshOwnerAssistantConnectionsAfterUpdate(manifest, manifestPath, {
      baseUrl: "https://fixture.invalid", reportInfo() {}, reportOk() {}, reportWarning() {},
      agentOptions: { ...agentOptions, targets: ["claude-code-mcp"], updateClaudeConfigInPlace: true,
        adminKeyPersistencePlan: () => null, readAdminKeyDurably: () => "synthetic-marker",
        verifyMcpRuntime: () => true, runCommand: () => assert.fail("no old command or credential helper may execute") },
    }) };
}

for (const shape of ["dead-node", "cli-entry", "missing-entry", "stale-completion"]) test(`Windows preflight repairs owned ${shape} and retains exact config rollback`, async t => {
  const f = fixture(t);
  const entry = { type: "stdio", command: f.desired.command, args: f.desired.args, env: f.desired.env };
  if (shape === "stale-completion") {
    writeFileSync(f.config, JSON.stringify({ mcpServers: { fixture: entry } }));
    assert.equal(await f.checkpoint(true), true, "control publishes a verified completion receipt");
    const stale = structuredClone(f.manifest);
    stale.brain.version = PREVIOUS_VERSION;
    writeFileSync(f.manifestPath, JSON.stringify(stale));
    entry.command = join(f.home, "removed-node", process.platform === "win32" ? "node.exe" : "node");
  } else if (shape === "dead-node") entry.command = join(f.home, "removed-node", process.platform === "win32" ? "node.exe" : "node");
  else if (shape === "cli-entry") entry.args = [join(dirname(dirname(f.desired.args[0])), "brain.mjs"), "mcp-server", f.manifestPath];
  const bytes = Buffer.from(`{ "unchanged": 9007199254740993, "mcpServers": ${JSON.stringify(shape === "missing-entry" ? {} : { fixture: entry })} }\n`);
  writeFileSync(f.config, bytes);
  assert.equal(await f.checkpoint(), false, "the real public precheck selects repair instead of refusing");
  assert.deepEqual(readFileSync(f.config), bytes, "preflight never rewrites the connection");
  const result = await f.reconcile();
  assert.deepEqual(result.wired, ["Claude Code"], "the real update reconciliation reached its injected runtime handshake");
  if (shape === "stale-completion") writeFileSync(f.manifestPath, JSON.stringify(f.manifest));
  assert.equal(await f.checkpoint(true), true);
  const root = join(f.home, ".brain", "update-local-rollback");
  const receipt = join(root, readdirSync(root)[0]);
  assert.equal(brain.restoreWindowsPublicUpdateConnection(receipt, { environment: f.environment, durableKey: "synthetic-marker" }).verified, true);
  assert.deepEqual(readFileSync(f.config), bytes, "rollback restores whitespace, precision and original entry bytes");
});

for (const shape of ["foreign-command", "foreign-manifest"]) test(`Windows ${shape} stops before any config change`, async t => {
  const f = fixture(t);
  const entry = { type: "stdio", command: f.desired.command, args: f.desired.args, env: { ...f.desired.env } };
  if (shape === "foreign-command") entry.command = join(f.home, "python");
  else { entry.env.BRAIN_MANIFEST = join(f.home, "other.json"); entry.env.BRAIN_URL = "https://other.invalid"; }
  const bytes = Buffer.from(JSON.stringify({ mcpServers: { fixture: entry } }));
  writeFileSync(f.config, bytes);
  await assert.rejects(f.checkpoint(), /Ask your installer to review the other app's Claude connection before updating your Brain\./u);
  assert.deepEqual(readFileSync(f.config), bytes);
  assert.equal(existsSync(join(f.home, ".brain", "update-local-rollback")), false);
});

test("a failed second Claude config write restores both exact originals", async t => {
  const f = fixture(t);
  const entry = { type: "stdio", command: join(f.home, "removed-node", "node"), args: f.desired.args, env: f.desired.env };
  const project = join(f.home, ".mcp.json");
  const codeBytes = Buffer.from(`{ "mcpServers": ${JSON.stringify({ fixture: entry })}, "precise": 9007199254740993 }\n`);
  const projectBytes = Buffer.from(`{\n "mcpServers": ${JSON.stringify({ fixture: entry })} }\n`);
  writeFileSync(f.config, codeBytes);
  writeFileSync(project, projectBytes);
  const rename = fs.renameSync;
  let refused = 0;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === project && !refused) { refused++; throw new Error("synthetic second-config write failure"); }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = await f.reconcile();
  assert.equal(refused, 1, "the real second config mutation was reached");
  assert.ok(result.failures.includes("Claude Code"));
  assert.deepEqual(readFileSync(f.config), codeBytes);
  assert.deepEqual(readFileSync(project), projectBytes);
});
