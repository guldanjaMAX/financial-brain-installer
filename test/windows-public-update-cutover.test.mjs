import { CURRENT_VERSION, PREVIOUS_VERSION } from './helpers/package-version.mjs';
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyCliCredentialBoundary, mcpRegistrationDescriptor, refreshOwnerAssistantConnectionsAfterUpdate, reportWindowsPublicUpdateComplete,
} from "../brain.mjs";
import { verifyWindowsPublicUpdateShadows, windowsClaudeCacheRoot } from "../operations/windows-update-shadow.mjs";

test("Windows cutover replaces only installer-owned Claude entries, then retires the shadow", { skip: process.platform !== "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "brain-cutover-"));
  try {
    const local = join(root, "AppData", "Local");
    const cache = windowsClaudeCacheRoot(local);
    const manifestPath = join(root, "brain.manifest.json");
    const manifest = { client: { slug: "fixture" }, brain: { domain: "fixture.example.invalid" } };
    const baseUrl = "https://fixture.example.invalid";
    const runtime = root => join(root, "node_modules", "brain-installer");
    const mcp = root => join(root, "components", "brain-mcp.mjs");
    function install(prefix, version) {
      const path = runtime(prefix);
      mkdirSync(dirname(mcp(path)), { recursive: true });
      writeFileSync(join(path, "package.json"), JSON.stringify({ name: "brain-installer", version }));
      writeFileSync(join(path, "brain.mjs"), "");
      writeFileSync(mcp(path), "");
      return path;
    }
    const target = install(join(local, `FinancialBrain-v${CURRENT_VERSION}`), CURRENT_VERSION);
    const old = install(join(cache, `FinancialBrain-v${PREVIOUS_VERSION}`), PREVIOUS_VERSION);
    const masked = install(join(cache, `FinancialBrain-v${CURRENT_VERSION}`), CURRENT_VERSION);
    const another = install(join(cache, "FinancialBrain-v0.4.38"), "0.4.38");
    const desired = mcpRegistrationDescriptor(manifest, manifestPath, { baseUrl, serverPath: mcp(target) });
    const registration = { type: "stdio", command: desired.command, args: [mcp(old)], env: desired.env };
    const localOverride = { ...registration, args: [mcp(masked)] };
    const unrelated = { type: "stdio", command: desired.command, args: [mcp(another)] };
    const user = join(root, ".claude.json");
    const project = join(root, ".mcp.json");
    const userInitial = {
      mcpServers: { fixture: registration, other: unrelated },
      projects: {
        [root]: { mcpServers: { other: unrelated } },
        [root.toUpperCase()]: { mcpServers: { fixture: localOverride, other: unrelated } },
      },
    };
    const projectInitial = { mcpServers: { fixture: registration, other: unrelated } };
    const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2));
    save(user, userInitial);
    save(project, { mcpServers: { fixture: unrelated, other: unrelated } });
    const run = () => refreshOwnerAssistantConnectionsAfterUpdate(manifest, manifestPath, {
      baseUrl,
      agentOptions: {
        platform: "win32", environment: { USERPROFILE: root, CLAUDE_CONFIG_DIR: root, LOCALAPPDATA: local },
        serverPath: mcp(target), updateClaudeConfigInPlace: true, targets: ["claude-code-mcp"],
        adminKeyPersistencePlan: () => null, readAdminKeyDurably: () => "synthetic-readiness-marker",
        verifyMcpRuntime: () => true,
        runCommand: () => assert.fail("No Claude CLI required"),
      },
      reportInfo: () => {}, reportOk: () => {}, reportWarning: () => {},
    });
    const collision = await run();
    assert.equal(collision.claudeOwnerEntryCollision, true);
    assert.deepEqual(JSON.parse(readFileSync(user)), userInitial);
    save(project, projectInitial);
    assert.deepEqual((await run()).wired, ["Claude Code"]);
    const configs = [user, project].map(path => JSON.parse(readFileSync(path)));
    assert.deepEqual(configs.map(config => config.mcpServers.other), [unrelated, unrelated]);
    assert.deepEqual(configs[0].projects, {
      [root]: { mcpServers: { other: unrelated } },
      [root.toUpperCase()]: { mcpServers: { other: unrelated } },
    });
    assert.deepEqual(configs.map(config => config.mcpServers.fixture.args), [[mcp(target)], [mcp(target)]]);
    verifyWindowsPublicUpdateShadows(desired, configs, { localAppData: local, quarantine: true });
    verifyWindowsPublicUpdateShadows(desired, configs, { localAppData: local });
    assert.deepEqual(readdirSync(cache).map(name => name.split(".quarantine-")[0]).sort(),
      ["FinancialBrain-v0.4.38", `FinancialBrain-v${PREVIOUS_VERSION}`, `FinancialBrain-v${CURRENT_VERSION}`]);
    assert.equal(readdirSync(cache).filter(name => name.includes(".quarantine-")).length, 2);
    const snapshots = [user, project].map(path => readFileSync(path));
    assert.deepEqual((await run()).wired, ["Claude Code"]);
    assert.deepEqual([user, project].map(path => readFileSync(path)), snapshots);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("native Windows PowerShell reads case-only Claude project keys without rewriting the file", {
  skip: process.platform !== "win32",
}, t => {
  const root = mkdtempSync(join(tmpdir(), "brain-config-read-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, ".claude.json");
  const contents = Buffer.from(JSON.stringify({
    projects: { "C:\\TEST Brain": { unrelated: 1 }, "C:\\test brain": { unrelated: 2 } },
    mcpServers: { "test-brain": { command: "synthetic-private-command" } },
  }, null, 2));
  writeFileSync(config, contents);

  const shell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const probe = fileURLToPath(new URL("./windows-claude-mcp-readback.ps1", import.meta.url));
  const run = name => spawnSync(shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", probe, "-ConfigPath", config, "-ServerName", name], { encoding: "utf8", windowsHide: true });
  const result = run("test-brain");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split(/\r?\n/u), [
    "Claude config read: PASS", "Case-only project paths: present", "Requested user MCP entry: present",
  ]);
  const missing = run("TEST-BRAIN");
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stdout, /Requested user MCP entry: missing/u);
  assert.deepEqual(readFileSync(config), contents);
});

test("Windows public update has one completion and one desktop restart line", () => {
  const lines = [];
  reportWindowsPublicUpdateComplete(CURRENT_VERSION, line => lines.push(line));
  assert.deepEqual(lines, [
    `Done. Your Brain is now on version ${CURRENT_VERSION} and passed its checks.`,
    "Please close Claude fully and open it again.",
  ]);
});

test("the Windows helper apply mode uses the update boundary for its exact argv", () => {
  const marker = "--windows-public-update";
  const manifest = String.raw`C:\TEST Brain\brain.manifest.json`;
  const boundary = argv => classifyCliCredentialBoundary("update", argv);
  const expected = process.platform === "win32" ? "update" : "update-preview";
  assert.equal(boundary([marker]), expected);
  assert.equal(boundary([manifest, marker]), expected);
  for (const argv of [
    [marker, manifest], [manifest, marker, marker], ["-bad", marker],
    ["--force", marker], [manifest, "--preview", marker],
    [manifest, marker, "--windows-public-check"],
  ]) {
    assert.equal(boundary(argv), "update-preview", argv.join(" "));
  }
});
