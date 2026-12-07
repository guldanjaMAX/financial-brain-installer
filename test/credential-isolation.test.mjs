import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCredentialHelper } from "./helpers/credential-helper-guard.cjs";

for (const [command, args] of [
  ["/usr/bin/security", ["find-generic-password"]],
  ["C:\\Windows\\System32\\cmdkey.exe", ["/list"]],
  ["vaultcmd.exe", ["/list"]],
  ["powershell.exe", ["[Security.Cryptography.ProtectedData]::Unprotect"]],
  ["powershell.exe", ["CredRead"]],
  ["powershell.exe", ["-File", "operations/windows-dpapi.ps1"]],
  ["windows-dpapi-helper.exe", []],
  ["/usr/bin/expect", ["keychain-write.exp"]],
  ["secret-tool", ["lookup"]],
  ["git-credential-osxkeychain", ["get"]],
]) assert.equal(isCredentialHelper(command, args), true);
for (const [command, args] of [
  [process.execPath, ["test/admin-key-keychain-probe.test.mjs"]],
  ["node", ["test/windows-dpapi-session.test.mjs"]],
  ["git", ["status", "--short"]],
  ["/bin/ls", ["-lde", "/fixture/v048-disposable-field-keychain-prep.json"]],
  ["git", ["show", "HEAD:test/windows-dpapi-session.test.mjs"]],
  [process.execPath, ["operations/windows-dpapi-bridge.mjs"]],
]) assert.equal(isCredentialHelper(command, args), false);

const sandbox = mkdtempSync(join(tmpdir(), "brain-credential-guard-"));
try {
  const forkScript = join(sandbox, "fork-native-probe.mjs");
  writeFileSync(forkScript, `
    import cp from 'node:child_process';
    try { cp.spawnSync(${JSON.stringify(join(sandbox, "windows-dpapi-helper.exe"))}); } catch {}
    process.exit(0);
  `);
  // Each control points at a nonexistent scratch helper, never an OS helper.
  // The marker proves the boundary was reached before native dispatch. Catching
  // the throw and exiting zero must still produce a failed child process.
  for (const method of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const log = join(sandbox, `${method}.jsonl`);
    const helper = join(sandbox, "security");
    const code = method === "fork" ? `
      import cp from 'node:child_process';
      const child = cp.fork(${JSON.stringify(forkScript)}, [], { execArgv: [] });
      child.on('exit', code => process.exit(code));
    ` : `
      import cp from 'node:child_process';
      try { cp[${JSON.stringify(method)}](${JSON.stringify(helper)}); }
      catch (error) { if (error.code !== 'TEST_CREDENTIAL_HELPER_ATTEMPT') throw error; }
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, [
      "--require", fileURLToPath(new URL("./helpers/credential-helper-guard.cjs", import.meta.url)),
      "--input-type=module", "-e", code,
    ], { encoding: "utf8", env: { ...process.env, BRAIN_TEST_CREDENTIAL_LOG: log } });
    assert.equal(result.status, 1, `${method}: a swallowed credential attempt cannot pass`);
    assert.equal(result.error, undefined);
    assert.match(result.stderr, /TEST_CREDENTIAL_HELPER_ATTEMPT/u);
    const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.equal(events.length, 1, `${method}: the real dispatch decision was reached once`);
    assert.equal(events[0].marker, "TEST_CREDENTIAL_HELPER_ATTEMPT");
    assert.equal(existsSync(helper), false);
  }
  const log = join(sandbox, "grandchild.jsonl");
  const grandchildCode = `
    import assert from 'node:assert/strict';
    import cp from 'node:child_process';
    assert.equal(process.env.HOME, ${JSON.stringify(process.env.HOME)}, 'a scrubbed child retains the fixture HOME');
    assert.equal(process.env.TMPDIR, ${JSON.stringify(process.env.TMPDIR)}, 'a scrubbed child retains the fixture temporary directory');
    assert.equal(process.env.BRAIN_NO_WRANGLER_LOGIN, '1');
    assert.equal(process.env.BRAIN_TEST_CHAIN, '1');
    try { cp.execFileSync(${JSON.stringify(join(sandbox, "security"))}); } catch {}
    process.exit(0);
  `;
  const childCode = `
    import cp from 'node:child_process';
    const child = cp.spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(grandchildCode)}], {
      env: { BRAIN_TEST_CREDENTIAL_LOG: ${JSON.stringify(log)} }, encoding: 'utf8',
    });
    process.stderr.write(child.stderr);
    process.exit(child.status);
  `;
  const grandchild = spawnSync(process.execPath, ["--input-type=module", "-e", childCode], {
    env: { ...process.env, BRAIN_TEST_CREDENTIAL_LOG: log }, encoding: "utf8",
  });
  assert.equal(grandchild.status, 1, "a scrubbed grandchild environment cannot drop the tripwire");
  assert.match(grandchild.stderr, /TEST_CREDENTIAL_HELPER_ATTEMPT/u);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1, "the grandchild reached the protected dispatch once");
  console.log("credential isolation: 16 classifications and 8/8 scratch tripwire controls passed; no native helper dispatched");
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
