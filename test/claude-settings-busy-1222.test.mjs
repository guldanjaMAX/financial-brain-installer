import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { mcpRegistrationDescriptor, refreshOwnerAssistantConnectionsAfterUpdate } from "../brain.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";
import { CURRENT_VERSION } from "./helpers/package-version.mjs";
import { injectRenameFaults, refusedThenReplaced } from "./helpers/rename-faults.mjs";

// The owner's Claude still starts an old program. The update writes the new
// one into Claude's settings file while Claude itself is running the update.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "settings-busy-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const environment = cliTestEnvironment(home);
  const manifestPath = join(home, "brain.manifest.json");
  const manifest = { client: { slug: "fixture" }, brain: { version: CURRENT_VERSION, domain: "fixture.invalid" } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const serverPath = join(environment.LOCALAPPDATA, `FinancialBrain-v${CURRENT_VERSION}`, "node_modules", "brain-installer", "components", "brain-mcp.mjs");
  mkdirSync(dirname(serverPath), { recursive: true });
  writeFileSync(serverPath, "throw new Error('never started here');");
  const desired = mcpRegistrationDescriptor(manifest, manifestPath, { baseUrl: "https://fixture.invalid", serverPath, environment });
  const config = join(home, ".claude.json");
  const old = { type: "stdio", command: join(home, "old-node", process.platform === "win32" ? "node.exe" : "node"), args: desired.args, env: desired.env };
  const save = starts => writeFileSync(config, JSON.stringify({ numStartups: starts, mcpServers: { fixture: old } }));
  save(4);
  return { home, config, desired, save, read: () => JSON.parse(readFileSync(config, "utf8")),
    reconnect: () => refreshOwnerAssistantConnectionsAfterUpdate(manifest, manifestPath, {
      baseUrl: "https://fixture.invalid", reportInfo() {}, reportOk() {}, reportWarning() {},
      agentOptions: { platform: "win32", environment, claudeConfigPath: config, serverPath, targets: ["claude-code-mcp"],
        updateClaudeConfigInPlace: true, adminKeyPersistencePlan: () => null, readAdminKeyDurably: () => "made-up-marker",
        verifyMcpRuntime: () => true, runCommand: () => assert.fail("no other program may start") },
    }) };
}
const connected = (f, result) => {
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.wired, ["Claude Code"]);
  assert.equal(f.read().mcpServers.fixture.command, f.desired.command);
  assert.deepEqual(readdirSync(f.home).filter(name => name.endsWith(".write")), [], "no half-written file stays");
};

test("Claude is connected although Windows holds its settings file for a moment", {
  skip: process.platform !== "win32" && "only Windows refuses to replace a file that is being read",
}, async t => {
  const f = fixture(t);
  const faults = injectRenameFaults(t, (_from, to, attempt) => to === f.config && attempt <= 2 ? "EPERM" : null);
  const result = await f.reconnect();
  faults.restore();
  assert.ok(faults.calls.some(call => call.code), "the settings write met the lock");
  connected(f, result);
  assert.ok(refusedThenReplaced(faults.calls));
});

test("Claude is connected although it saves its own settings at the same moment", async t => {
  const f = fixture(t);
  const open = fs.openSync;
  let saves = 0;
  fs.openSync = (path, ...rest) => {
    // Claude writes its start counter after the update has read the file.
    if (String(path).endsWith(".write") && saves++ === 0) f.save(5);
    return open(path, ...rest);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.openSync = open; syncBuiltinESMExports(); });
  const result = await f.reconnect();
  assert.ok(saves > 0, "both programs wrote at the same moment");
  connected(f, result);
  assert.equal(f.read().numStartups, 5, "Claude's own newer setting is kept");
});
