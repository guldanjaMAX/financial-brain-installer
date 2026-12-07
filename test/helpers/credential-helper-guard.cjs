// Test-only tripwire. Injected storage runners never reach child_process.
// Do not record argv, helper output, credential locators, or environment values.
const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const { appendFileSync } = require("node:fs");

function isCredentialHelper(command, args = []) {
  const executable = String(command).split(/[\\/]/u).at(-1).toLowerCase();
  if (/^(?:security|cmdkey|vaultcmd|secret-tool|git-credential[^/]*)(?:\.exe)?$/u.test(executable)) return true;
  if (/^(?:node|node\.exe)$/u.test(executable)) {
    // The JS bridge must validate helper identity before input is read. It
    // inherits this preload; the native DPAPI executable remains blocked.
    return false;
  }
  if (/^windows-dpapi-helper\.exe$/u.test(executable)) return true;
  // Data arguments to ls/git are not executable credential operations. Only
  // interpreters (and exec's complete shell command) need argument inspection.
  if (!/^(?:powershell|pwsh|expect|sh|bash|zsh|cmd|rundll32|cscript|wscript|python3?)(?:\.exe)?$/u.test(executable) &&
      !/\s/u.test(String(command))) return false;
  const text = [command, ...args].filter(value => typeof value === "string").join(" ");
  return /(?:^|[\\/\s"'])security(?:\.exe)?(?:$|[\s"'])|keychain|credential[-_]?manager|cmdkey|vaultcmd|windows-dpapi|ProtectedData|CryptUnprotectData|CredRead|CredEnumerate|Get-StoredCredential|PasswordVault|SecItemCopyMatching|secret-tool|git-credential|keytar/iu.test(text);
}

const installed = Symbol.for("brain.test.credentialHelperGuard");
if (!globalThis[installed]) {
  const state = { attempts: 0 };
  const fixtureRuntime = Object.fromEntries([
    "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP", "APPDATA", "LOCALAPPDATA",
  ].filter(key => typeof process.env[key] === "string").map(key => [key, process.env[key]]));
  globalThis[installed] = state;
  // Setup catches optional Google failures. A caught tripwire must still make
  // the test red, including when the caller explicitly exits zero.
  process.on("exit", () => { if (state.attempts) process.exitCode = 1; });
  for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    const original = childProcess[name];
    childProcess[name] = function(command, ...rest) {
      const args = Array.isArray(rest[0]) ? rest[0] : [];
      if (isCredentialHelper(name === "fork" ? process.execPath : command, name === "fork" ? [command, ...args] : args)) {
        state.attempts++;
        const marker = "TEST_CREDENTIAL_HELPER_ATTEMPT";
        if (process.env.BRAIN_TEST_CREDENTIAL_LOG) {
          appendFileSync(process.env.BRAIN_TEST_CREDENTIAL_LOG, `${JSON.stringify({
            marker, pid: process.pid, dispatch: name,
            source: [...(new Error().stack.matchAll(/\/(?:operations|connectors|components|test|scripts)\/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js):\d+:\d+/gu))].slice(0, 6).map(match => match[0].slice(1)),
            test: process.argv.find(value => /(?:test|eval)[/\\].*\.mjs$/u.test(value))?.replace(/^.*?((?:worker[/\\])?test[/\\])/u, "$1") ?? "test-child",
          })}\n`);
        }
        process.stderr.write(`${marker}\n`);
        throw Object.assign(new Error(marker), { code: marker });
      }
      // Keep the tripwire in grandchildren even when a product helper passes
      // an allowlisted environment. This is test instrumentation only. CJS
      // preloads run before CLI --require hooks, including the sealed-runtime
      // resolution guard; no resolution check needs an exception for tests.
      const index = Array.isArray(rest[0]) ? 1 : 0;
      const options = rest[index] && typeof rest[index] === "object" ? rest[index] : {};
      const env = {
        ...fixtureRuntime, ...(options.env ?? process.env),
        BRAIN_NO_WRANGLER_LOGIN: "1", BRAIN_TEST_CHAIN: "1",
      };
      const existing = env.NODE_OPTIONS || "";
      if (!existing.includes(__filename)) {
        env.NODE_OPTIONS = `--require ${JSON.stringify(__filename)} ${existing}`.trim();
      }
      if (typeof rest[index] === "function") rest.splice(index, 0, { ...options, env });
      else rest[index] = { ...options, env };
      return Reflect.apply(original, this, [command, ...rest]);
    };
  }
  syncBuiltinESMExports();
}

exports.isCredentialHelper = isCredentialHelper;
exports.credentialHelperGuard = globalThis[installed];
