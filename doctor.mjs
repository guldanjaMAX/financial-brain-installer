import { LOCAL_CHECK_MS, runLocalCheck, LocalCheckTimeout } from "./operations/local-check.mjs";
import { checkDecision } from './operations/check-policy.mjs';
/**
 * Preflight for an install.
 *
 * WHY THIS EXISTS
 *
 * A clean-room rehearsal on 2026-08-17 found three defects that only appear when
 * you run the whole sequence from nothing: provisioning could not reach Vectorize
 * with any API token, secrets failed because the worker did not exist yet, and a
 * false drift warning fired on every healthy install. Every one of those would
 * have surfaced live, in front of a client, in the first ten minutes.
 *
 * Doctor's job is to find all of that BEFORE the session starts, and to say what
 * to do about each in words the person reading can act on. A check that reports
 * "failed" without a fix has done half a job.
 *
 * EVERY CHECK IS INDEPENDENT AND NON-DESTRUCTIVE. Doctor never creates anything.
 */

import { setupProxyEnvironment } from "./operations/setup-proxy-environment.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statfsSync } from "node:fs";
import { platform } from "node:os";
import { win32 as pathWin32 } from "node:path";
import { tokenStorageStatus, verifyTokenStorageReadable } from "./connectors/google-auth.mjs";
import { probeWindowsDpapi } from "./operations/admin-key-file.mjs";
import { REVIEWED_WRANGLER_SPEC } from "./operations/wrangler-runtime-contract.mjs";
import { manifestBankFeedProvider } from "./worker/src/lib/bank-feed-profiles.js";
import {
  ANTHROPIC_SECRET_NAME,
  answerSetupJournalPath,
  answerSetupOf,
  resolvedAnswerModels,
} from "./operations/answer-setup.mjs";
import {
  HALF_RUN,
  SETUP_BUILT_IN,
  SETUP_CUSTOM,
  SETUP_RECOMMENDED,
} from "./operations/answer-setup-copy.mjs";

export const OK = "ok";
export const WARN = "warn";
export const FAIL = "fail";
export const WRANGLER_PACKAGE = REVIEWED_WRANGLER_SPEC;
export const WRANGLER_AUTH_PROFILE_PATTERN = /^financial-brain-[a-f0-9]{24}$/;
export const MIN_INSTALL_FREE_BYTES = 2n * 1024n * 1024n * 1024n;

/**
 * The ONE description of how Vectorize is reached, so the CLI, the doctor, the
 * README and the template manifest cannot drift apart again. They already had:
 * doctor omitted the Vectorize scope while brain.mjs told clients to add it.
 *
 * What is actually established, measured 2026-08-18:
 *   - An API token CAN reach the Vectorize API. A full-access account-owned
 *     token listed indexes successfully. So the earlier blanket claim that "no
 *     API token can reach Vectorize" was wrong, and is retracted here.
 *   - The tokens that failed simply lacked the permission. Every one of them
 *     returned `Authentication error 10000`, which is indistinguishable from an
 *     invalid token and is why this was misdiagnosed as a platform limit.
 *   - On 2026-08-23 a user-owned token scoped to one account with Vectorize Edit
 *     created a 768-dimensional index and all six metadata indexes through the
 *     API. That proves the bounded automation and recovery path. Normal fresh
 *     owner setup now uses a named Wrangler browser sign-in instead.
 */
/**
 * Plan and limits. Shared, because both the "no token yet" and the "token
 * cannot reach Vectorize" paths need it and only one of them should also be
 * told to RECREATE a token it does not have yet.
 */
export const CF_PLAN_NOTE =
  "  Workers Paid (5 USD monthly minimum) is the supported production baseline.\n" +
  "  Free can create Vectorize, but its vector, daily-write, and CPU limits are\n" +
  "  prototype-scale and can hard-stop a real corpus.";

export const VECTORIZE_REMEDY =
  "  Normal owner path: rerun the supported Brain command in an interactive terminal\n" +
  "  and follow its named Cloudflare browser sign-in. The owner confirms the exact\n" +
  "  account before that isolated session can be used for Vectorize.\n" +
  "  Only an explicitly selected automation or recovery path uses a scoped API token.\n" +
  "  In that path, its minimum permissions include Vectorize: Edit.\n" +
  CF_PLAN_NOTE;

/** The token scopes, in one place, for the same reason. */
export const CF_TOKEN_SCOPES = ["Workers Scripts: Edit", "D1: Edit", "Vectorize: Edit", "Workers AI: Read"];

/**
 * What to do when Cloudflare rejects the credential.
 *
 * One copy, because two commands used to disagree about whose fault it is.
 * `brain verify` routed a rejected token to the unexpected-error handler and
 * told the owner "This is a bug in the installer, not something you did wrong"
 * (bench, 2026-08-28), which is false and is the one sentence that stops a
 * person from fixing the most common install-day mistake there is.
 */
export const CF_TOKEN_REJECTED_REMEDY =
  "Cloudflare did not accept the access key used for this automation or recovery run.\n" +
  "  Ordinary owner setup does not need a token. Rerun the supported Brain command in\n" +
  "  an interactive terminal and use its named Cloudflare browser sign-in.\n" +
  "  If the reviewed automation or recovery plan specifically requires a token, the\n" +
  "  owner can review that bounded credential in My Profile > API Tokens without\n" +
  `  revealing it to the assistant. Leave the start date empty or set it to today; set\n` +
  `  the end at least 7 days from now, with about one year recommended for the owner's saved key. ` +
  `Minimum scopes: ${CF_TOKEN_SCOPES.join(", ")}.`;

/** Does this failure mean the credential was refused, rather than the tool misbehaving? */
export function isCredentialRejection(error) {
  const text = String(error?.message ?? error ?? "");
  if (/\b(9109|10000)\b/.test(text) && /\b40[13]\b/.test(text)) return true;
  return /invalid access token|authentication error|unauthori[sz]ed|token has expired/i.test(text);
}

const IS_WIN = platform() === "win32";

/**
 * Run a command, cross-platform.
 *
 * TWO WINDOWS TRAPS, both of which produce an unbounded retry loop on a live
 * call rather than an error anyone can read.
 *
 * 1. npm-installed CLIs are `.cmd` shims on Windows, and since CVE-2024-27980
 *    Node refuses to spawn them without cmd.exe. A bare spawn also resolves
 *    only .com and .exe, so an npm-installed Claude Code or Codex looks
 *    identical to "not installed" and doctor would send the owner to install
 *    a tool they already have.
 * 2. `shell: true` with an argument array is deprecated (DEP0190) and prints a
 *    warning on the owner's screen, because cmd.exe re-parses the arguments.
 *
 * So npm and npx run through their JavaScript entry points with no shell at
 * all. The other CLIs may be shims. Resolve those through absolute PATH entries
 * so Windows cannot prefer the current directory, and use only the system
 * cmd.exe for .cmd or .bat. Arguments crossing that shell boundary are limited
 * to tokens cmd.exe and the shim cannot reinterpret.
 *
 * NOT YET RUN ON WINDOWS. Written from the platform behaviour and the CVE, and
 * flagged so nobody reads a green macOS run as proof.
 */
const WINDOWS_SHIM_COMMANDS = new Set(["claude", "codex", "wrangler"]);

function windowsCommandError(message, code) {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}

function windowsPathEntries(environment) {
  const value = environment?.PATH || environment?.Path || "";
  return String(value).split(";").map((entry) => {
    const trimmed = entry.trim();
    return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  }).filter((entry) => entry && pathWin32.isAbsolute(entry) && !/["%\0\r\n]/.test(entry));
}

function windowsExecutableExtensions(environment) {
  const configured = String(environment?.PATHEXT || ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => [".com", ".exe", ".bat", ".cmd"].includes(extension));
  return configured.length ? [...new Set(configured)] : [".com", ".exe", ".bat", ".cmd"];
}

function resolveWindowsShimCommand(cmd, environment, existsImpl) {
  for (const directory of windowsPathEntries(environment)) {
    for (const extension of windowsExecutableExtensions(environment)) {
      const candidate = pathWin32.join(directory, `${cmd}${extension}`);
      if (existsImpl(candidate)) return { executable: candidate, extension };
    }
  }
  throw windowsCommandError(`${cmd} was not found in the Windows PATH`, "ENOENT");
}

function windowsSystemCommandShell(environment) {
  const root = environment?.SystemRoot || environment?.SYSTEMROOT || environment?.WINDIR;
  if (!root || !pathWin32.isAbsolute(root) || /["%!^&|<>\0\r\n]/.test(root)) {
    throw windowsCommandError("the Windows system command interpreter is unavailable", "ENOENT");
  }
  return pathWin32.join(root, "System32", "cmd.exe");
}

function safeWindowsCommandToken(value) {
  const text = String(value);
  if (!/^[A-Za-z0-9@._:/=,+-]+$/.test(text)) {
    throw new TypeError("a Windows shim argument must be one safe command token");
  }
  return text;
}

export function platformCommandInvocation(cmd, args, {
  platformName = process.platform,
  nodePath = process.execPath,
  environment = process.env,
  existsImpl = existsSync,
} = {}) {
  if (platformName === "win32" && ["npx", "npm"].includes(cmd)) {
    const script = pathWin32.join(
      pathWin32.dirname(nodePath),
      "node_modules", "npm", "bin", cmd === "npx" ? "npx-cli.js" : "npm-cli.js",
    );
    return { command: nodePath, args: [script, ...args], shell: false };
  }
  if (platformName === "win32" && WINDOWS_SHIM_COMMANDS.has(cmd)) {
    const resolved = resolveWindowsShimCommand(cmd, environment, existsImpl);
    if ([".com", ".exe"].includes(resolved.extension)) {
      return { command: resolved.executable, args: [...args], shell: false };
    }
    if (/["%!^&|<>\0\r\n]/.test(resolved.executable)) {
      throw new TypeError("the Windows shim path cannot cross the command shell safely");
    }
    const commandLine = [`"${resolved.executable}"`, ...args.map(safeWindowsCommandToken)].join(" ");
    return {
      command: windowsSystemCommandShell(environment),
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return { command: cmd, args: [...args], shell: false };
}

// Child CLIs do not need the desktop process's credentials. In particular,
// doctor and wrangler used to inherit ADMIN_KEY plus every provider token just
// to print a version or inspect Cloudflare login state. Keep only process/path
// essentials and explicitly non-secret configuration needed cross-platform.
const LOCAL_TOOL_ENV_ALLOWLIST = Object.freeze([
  "PATH", "Path", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "USER", "USERNAME", "LOGNAME",
  "SystemRoot", "SYSTEMROOT", "WINDIR", "ComSpec", "COMSPEC", "PATHEXT",
  "TEMP", "TMP", "TMPDIR", "LANG", "LANGUAGE", "SHELL", "TERM",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "NPM_CONFIG_CACHE", "npm_config_cache", "NPM_CONFIG_PREFIX", "npm_config_prefix",
  "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLOUDFLARE_ACCOUNT_ID",
]);

/** Build a credential-scrubbed environment for a local CLI child. */
export function localToolEnvironment(environment = process.env, overrides = {}) {
  const clean = {};
  for (const name of LOCAL_TOOL_ENV_ALLOWLIST) {
    const value = environment?.[name];
    if (typeof value === "string" && value) clean[name] = value;
  }
  for (const [name, value] of Object.entries(environment || {})) {
    if (name.startsWith("LC_") && typeof value === "string" && value) clean[name] = value;
  }
  Object.assign(clean, setupProxyEnvironment(environment));
  for (const [name, value] of Object.entries(overrides || {})) {
    if (value === undefined) delete clean[name];
    else clean[name] = String(value);
  }
  return clean;
}

const WINDOWS_CLAUDE_PATH_REPAIR_SCRIPT = [
  "$claudeBin = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE '.local\\bin'))",
  "$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')",
  "$parts = @($userPath -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })",
  "$present = @($parts | Where-Object { [string]::Equals($_, $claudeBin, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0",
  "if (-not $present) { [Environment]::SetEnvironmentVariable('Path', (($parts + $claudeBin) -join ';'), 'User') }",
  "$savedPath = [Environment]::GetEnvironmentVariable('Path', 'User')",
  "$savedParts = @($savedPath -split ';' | ForEach-Object { $_.Trim() } | Where-Object { $_ })",
  "$saved = @($savedParts | Where-Object { [string]::Equals($_, $claudeBin, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0",
  "if (-not $saved) { exit 41 }",
  "$env:Path = $claudeBin + ';' + $env:Path",
  "[Console]::Out.Write('BRAIN_CLAUDE_PATH_OK')",
].join("; ");

function normalizedWindowsPath(value) {
  return pathWin32.normalize(String(value || "").trim()).replace(/[\\/]+$/, "").toLowerCase();
}

/** Identify the official native Windows install without trusting PATH. */
export function windowsClaudePathState({
  environment = process.env,
  existsImpl = existsSync,
} = {}) {
  const profile = String(environment?.USERPROFILE || "").trim();
  if (!pathWin32.isAbsolute(profile)) {
    return Object.freeze({ installed: false, onPath: false, bin: null, executable: null });
  }
  const bin = pathWin32.join(profile, ".local", "bin");
  // Handoff launches with shell:false, so only the official native executable
  // can satisfy this locator. A .cmd shim may be usable for a version probe,
  // but it is not treated as a safe handoff executable.
  const candidates = [pathWin32.join(bin, "claude.exe")];
  const executable = candidates.find((candidate) => {
    try { return existsImpl(candidate); } catch { return false; }
  }) || null;
  const pathValue = String(environment?.PATH || environment?.Path || "");
  const target = normalizedWindowsPath(bin);
  const onPath = pathValue.split(";").some((entry) => normalizedWindowsPath(entry) === target);
  return Object.freeze({ installed: executable !== null, onPath, bin, executable });
}

/**
 * Persist only the missing Claude directory in the current user's PATH.
 * PowerShell's .NET API preserves the full value; setx is deliberately absent
 * because it can truncate an existing PATH. The current process is updated too.
 */
export function persistWindowsClaudePath({
  platformName = process.platform,
  environment = process.env,
  existsImpl = existsSync,
  runPowerShell = spawnSync,
} = {}) {
  if (platformName !== "win32") return Object.freeze({ status: "not_applicable" });
  const state = windowsClaudePathState({ environment, existsImpl });
  if (!state.installed) return Object.freeze({ ...state, status: "not_installed" });
  if (state.onPath) return Object.freeze({ ...state, status: "verified" });
  const systemRoot = environment.SystemRoot || environment.SYSTEMROOT || environment.WINDIR;
  if (!pathWin32.isAbsolute(String(systemRoot || ""))) {
    return Object.freeze({ ...state, status: "failed", issue_code: "CLAUDE_PATH_RUNTIME_UNAVAILABLE" });
  }
  const command = pathWin32.join(
    systemRoot,
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe",
  );
  const result = runPowerShell(command, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-Command", WINDOWS_CLAUDE_PATH_REPAIR_SCRIPT,
  ], {
    encoding: "utf8",
    env: localToolEnvironment(environment),
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    windowsHide: true,
  });
  if (result?.error || result?.status !== 0 || String(result?.stdout || "").trim() !== "BRAIN_CLAUDE_PATH_OK") {
    return Object.freeze({ ...state, status: "failed", issue_code: "CLAUDE_PATH_UPDATE_FAILED" });
  }
  const currentPath = String(environment.PATH || environment.Path || "");
  environment.PATH = [state.bin, currentPath].filter(Boolean).join(";");
  return Object.freeze({ ...state, onPath: true, status: "updated" });
}

function windowsClaudePathRepairText() {
  return "In PowerShell run this non-truncating user PATH repair, then rerun `brain tools`:\n" +
    `  ${WINDOWS_CLAUDE_PATH_REPAIR_SCRIPT}`;
}

/** Preserve a chosen/exported account id, but never an ambient API credential. */
export function cloudflareCliEnvironment(accountId, environment = process.env) {
  return localToolEnvironment(environment, accountId
    ? { CLOUDFLARE_ACCOUNT_ID: accountId }
    : {});
}

/**
 * Give each account-owned install a stable, non-identifying Wrangler auth
 * profile. The account id never appears in the profile label, and two accounts
 * cannot accidentally share the default OAuth session.
 */
export function wranglerProfileName(accountId) {
  const normalized = String(accountId || "").trim();
  if (!normalized) return null;
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
  return `financial-brain-${digest}`;
}

function savedProfileWasSupplied(authProfile) {
  return authProfile !== undefined && authProfile !== null;
}

/**
 * Use the manifest's exact current profile when it has one. Deriving a legacy
 * account-based profile is intentionally limited to older manifests which do
 * not carry auth_profile at all. An invalid saved value must never fall through
 * to a different profile or Wrangler's default session.
 */
export function resolveWranglerProfile(accountId, authProfile) {
  if (savedProfileWasSupplied(authProfile)) {
    const exact = String(authProfile);
    if (!WRANGLER_AUTH_PROFILE_PATTERN.test(exact)) {
      throw new TypeError("invalid saved Financial Brain Wrangler auth profile");
    }
    return exact;
  }
  return wranglerProfileName(accountId);
}

const emptyWranglerEnvFile = (platformName) => platformName === "win32" ? "NUL" : "/dev/null";

/** Add the exact named profile and suppress dotenv without mutating argv. */
export function wranglerProfileArgs(
  args,
  accountId,
  authProfile,
  { platformName = process.platform } = {},
) {
  const profile = resolveWranglerProfile(accountId, authProfile);
  return profile
    ? [...args, "--profile", profile, `--env-file=${emptyWranglerEnvFile(platformName)}`]
    : [...args];
}

export function run(cmd, args = [], {
  timeout = LOCAL_CHECK_MS,
  env,
  inheritEnv = true,
  input,
  maxBuffer,
  platformName = process.platform,
  nodePath = process.execPath,
  existsImpl = existsSync,
  processRunner = spawnSync,
} = {}) {
  // Build the environment EXPLICITLY. spawnSync drops any key whose value is
  // undefined, so spreading `{CLOUDFLARE_ACCOUNT_ID: undefined}` over process.env
  // deletes a value the user deliberately exported. That is intended for the API
  // token and wrong for everything else, and the previous version could not tell
  // the two apart.
  const finalEnv = inheritEnv ? { ...process.env } : {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v === undefined) delete finalEnv[k];
    else finalEnv[k] = String(v);
  }

  try {
    const invocation = platformCommandInvocation(cmd, args, {
      platformName, nodePath, environment: finalEnv, existsImpl,
    });
    // CLI registration writes and remote commands have their own recovery.
    const retry = (args.length === 1 && args[0] === "--version") ||
      (args.length === 2 && ["auth", "login"].includes(args[0]) && args[1] === "status") ||
      (args[0] === "mcp" && ["get", "list"].includes(args[1])) ||
      args.at(-1) === WINDOWS_ELEVATION_PROBE;
    const r = runLocalCheck(processRunner, invocation.command, invocation.args, {
      encoding: "utf-8",
      timeout,
      shell: false,
      env: finalEnv,
      input,
      ...(maxBuffer === undefined ? {} : { maxBuffer }),
      ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      windowsHide: true,
    }, { retry });
    if (r.error instanceof LocalCheckTimeout) {
      return { ok: false, timedOut: true, out: r.error.message, stdout: "", stderr: "", missing: false };
    }
    const stdout = String(r.stdout || "");
    const stderr = String(r.stderr || "");
    return {
      ok: r.status === 0 && !r.error && !r.signal,
      out: `${stdout}${stderr}`,
      stdout,
      stderr,
      missing: r.error?.code === "ENOENT",
    };
  } catch (e) {
    return {
      ok: false,
      out: String(e.message),
      stdout: "",
      stderr: String(e.message),
      missing: e.code === "ENOENT",
    };
  }
}

const check = (name, status, detail, fix) => ({ name, status, detail, fix });

/* ------------------------------------------------------------------ checks */

export function checkNode(version = process.versions.node) {
  const [major, minor] = String(version).split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 16)) return check("Node", OK, `v${version}`);
  return check(
    "Node",
    FAIL,
    `v${version}, but 22.16.0 or newer is required`,
    IS_WIN
      ? "Install Node 22 LTS: winget install OpenJS.NodeJS.LTS\n  Then close this window and open a NEW terminal, or npm will not be on PATH yet."
      : "Install Node 22 LTS from nodejs.org, or: brew install node"
  );
}

function installDriveTarget({
  platformName = process.platform,
  environment = process.env,
  cliPath = process.argv[1],
} = {}) {
  if (platformName === "win32") {
    const localAppData = String(environment?.LOCALAPPDATA || "").trim();
    return localAppData || null;
  }
  return String(cliPath || process.cwd()).trim() || process.cwd();
}

/** Require room for the packaged CLI, local working state, and safe retries. */
export function checkInstallDriveFreeSpace({
  platformName = process.platform,
  environment = process.env,
  cliPath = process.argv[1],
  statfsImpl = statfsSync,
  minimumBytes = MIN_INSTALL_FREE_BYTES,
} = {}) {
  const target = installDriveTarget({ platformName, environment, cliPath });
  if (!target) {
    return check(
      "Install drive",
      FAIL,
      "LOCALAPPDATA is unavailable, so the Windows per-user install drive cannot be checked",
      "Open a normal, non-Administrator PowerShell window for your Windows account, then rerun `brain tools`. The supported install target is inside LOCALAPPDATA.",
    );
  }
  try {
    const stats = statfsImpl(target, { bigint: true });
    const available = BigInt(stats.bavail) * BigInt(stats.bsize);
    const minimum = BigInt(minimumBytes);
    const tenths = (available * 10n) / (1024n * 1024n * 1024n);
    const shown = `${tenths / 10n}.${tenths % 10n}`;
    const location = platformName === "win32"
      ? "the LOCALAPPDATA install drive"
      : "the drive containing this Brain CLI";
    if (available >= minimum) {
      return check("Install drive", OK, `${shown} GiB free on ${location}; 2 GiB is required`);
    }
    return check(
      "Install drive",
      FAIL,
      `only ${shown} GiB is free on ${location}; 2 GiB is required`,
      `Free at least 2 GiB on ${location}, then rerun \`brain tools\`. Do not move the install into an Administrator or system profile.`,
    );
  } catch (error) {
    return check(
      "Install drive",
      FAIL,
      `free space could not be checked on the actual install drive (${String(error?.message || error).slice(0, 100)})`,
      "Check that the per-user install location is available, then rerun `brain tools`. On Windows, use the current user's LOCALAPPDATA drive.",
    );
  }
}

const WINDOWS_ELEVATION_PROBE = [
  "$identity = [Security.Principal.WindowsIdentity]::GetCurrent()",
  "$principal = [Security.Principal.WindowsPrincipal]::new($identity)",
  "$admin = [Security.Principal.WindowsBuiltInRole]::Administrator",
  "if ($principal.IsInRole($admin)) { [Console]::Out.Write('BRAIN_ELEVATED') } else { [Console]::Out.Write('BRAIN_STANDARD_USER') }",
].join("; ");

/** Setup is deliberately per-user and must not inherit root or Administrator ownership. */
export function checkInstallPrivilege({
  platformName = process.platform,
  environment = process.env,
  runCommand = run,
  getEffectiveUserId = process.geteuid,
} = {}) {
  let elevated = null;
  if (platformName === "win32") {
    const systemRoot = environment.SystemRoot || environment.SYSTEMROOT || environment.WINDIR;
    if (pathWin32.isAbsolute(String(systemRoot || ""))) {
      const command = pathWin32.join(
        systemRoot,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      );
      const result = runCommand(command, [
        "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_ELEVATION_PROBE,
      ], {
        timeout: LOCAL_CHECK_MS,
        inheritEnv: false,
        env: localToolEnvironment(environment),
      });
      if (result.timedOut) return check("Install session", FAIL, result.out);
      if (result.ok && /BRAIN_STANDARD_USER/.test(result.out)) elevated = false;
      else if (result.ok && /BRAIN_ELEVATED/.test(result.out)) elevated = true;
    }
  } else if (typeof getEffectiveUserId === "function") {
    elevated = Number(getEffectiveUserId()) === 0;
  }
  if (elevated === false) {
    return check("Install session", OK, "running as the current user, without root or Administrator elevation");
  }
  if (elevated === true) {
    return check(
      "Install session",
      FAIL,
      platformName === "win32" ? "this PowerShell window is running as Administrator" : "this shell is running as root",
      platformName === "win32"
        ? "Close this window, open a normal PowerShell window as your own user, and rerun `brain tools`. Do not choose Run as administrator."
        : "Leave this root shell, open a normal Terminal as your own user, and rerun `brain tools` without `sudo`.",
    );
  }
  return check(
    "Install session",
    FAIL,
    "the installer could not prove that this is a normal, non-elevated user session",
    platformName === "win32"
      ? "Open a normal PowerShell window as your own user, not Run as administrator, then rerun `brain tools`."
      : "Open a normal Terminal as your own user, without `sudo`, then rerun `brain tools`.",
  );
}

export function checkWrangler(runCommand = run) {
  const r = runCommand("npx", [WRANGLER_PACKAGE, "--version"], {
    timeout: 120_000,
    inheritEnv: false,
    env: localToolEnvironment(),
  });
  const version = r.out.match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  if (r.ok && version && Number(version[1]) === 4 && Number(version[2]) >= 127) {
    return check("wrangler", OK, version[0]);
  }
  return check(
    "wrangler",
    FAIL,
    r.ok && version ? `returned ${version[0]}, but 4.127 or newer is required for isolated auth profiles` : "could not be run",
    `wrangler is fetched on demand by npx, so this usually means no network or a blocked npm registry.\n  Test with: npx ${WRANGLER_PACKAGE} --version`
  );
}

/**
 * Wrangler's OAuth session.
 *
 * Optional fallback for an older token that lacks Vectorize Edit.
 */
/**
 * Only set CLOUDFLARE_ACCOUNT_ID when we actually have one.
 *
 * Passing it as undefined means "delete this key", which would remove a value
 * the client deliberately exported and leave wrangler unable to choose between
 * their accounts. Clearing the API token IS intended: wrangler prefers it when
 * set and would authenticate as the wrong identity.
 */
function cfEnv(accountId, environment = process.env) {
  return localToolEnvironment(cloudflareCliEnvironment(accountId, environment), {
    CLOUDFLARE_AUTH_USE_KEYRING: "true",
  });
}

export function checkWranglerLogin(accountId, runCommand = run, {
  authProfile,
  platformName = process.platform,
  environment = process.env,
} = {}) {
  if (!accountId) {
    return check(
      "wrangler login",
      WARN,
      "not checked: the Cloudflare account id is not known yet",
      "Run `brain doctor <manifest>` after setup has selected the account. The fallback uses a separate named Wrangler profile for that install.",
    );
  }
  let profile;
  try {
    profile = resolveWranglerProfile(accountId, authProfile);
  } catch {
    return check(
      "wrangler login",
      FAIL,
      "the manifest's saved Cloudflare auth profile is invalid; no other profile was tried",
      "Run `brain setup <manifest>` in an interactive terminal to create and save a new isolated Cloudflare profile. Doctor itself will not open a browser.",
    );
  }
  const env = cfEnv(accountId, environment);
  const r = runCommand("npx", wranglerProfileArgs([
    WRANGLER_PACKAGE, "vectorize", "list", "--json",
  ], accountId, authProfile, { platformName }), {
    timeout: 120_000,
    inheritEnv: false,
    env,
  });
  if (r.ok) {
    return check(
      "wrangler login",
      OK,
      `${savedProfileWasSupplied(authProfile) ? "saved" : "legacy"} isolated profile confirmed by a read-only Vectorize request to the declared account`,
    );
  }
  if (!/profile.*(?:not found|could not be found)|not logged in|no credentials/i.test(r.out)) {
    return check(
      "wrangler login",
      FAIL,
      "the isolated profile could not confirm read access to Vectorize in the declared account",
      `Run \`brain setup <manifest>\` in an interactive terminal to re-authorize the isolated profile ${profile}.\n` +
        "  Then rerun `brain doctor <manifest>`. Doctor will not act on a profile that cannot read the exact manifest account, and it never opens the browser itself.",
    );
  }
  return check(
    "wrangler login",
    WARN,
    "this install's isolated Wrangler profile is not signed in",
    `Run \`brain setup <manifest>\` in an interactive terminal to authorize ${profile}.\n` +
      "  Setup handles the browser ceremony and keeps the credential in the operating system keyring.\n" +
      "  Doctor remains browser-free and then confirms the exact manifest account through this profile."
  );
}

export async function checkVectorizeApi(accountId, cloudflareToken = process.env.CLOUDFLARE_API_TOKEN) {
  const token = cloudflareToken;
  if (!token) {
    return check(
      "Vectorize",
      WARN,
      "not checked through the optional API-token recovery path",
      "Use the supported Brain command's named Cloudflare browser sign-in in an interactive terminal. " +
        "Low-level automation may use a scoped token only through an approved secret manager, never a pasted shell command.",
    );
  }
  if (!accountId) {
    return check(
      "Vectorize",
      WARN,
      "not checked: Cloudflare account id is not known yet",
      "Run `brain doctor <manifest>` after setup has written the account id. `brain verify` also probes it before provisioning."
    );
  }
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/vectorize/v2/indexes`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(20_000),
    });
    let payload = null;
    try { payload = await res.json(); } catch { /* status below is enough */ }
    if (res.ok && payload?.success !== false) return check("Vectorize", OK, "reachable with the scoped API token");
    const detail = (payload?.errors || []).map((x) => x.message).filter(Boolean).join("; ") || `HTTP ${res.status}`;
    const paid = /workers paid|not entitled|upgrade|subscription|billing/i.test(detail);
    return check(
      "Vectorize",
      FAIL,
      paid ? "the account is not on the Workers Paid plan" : `token cannot reach it: ${detail.slice(0, 120)}`,
      VECTORIZE_REMEDY
    );
  } catch (e) {
    return check("Vectorize", FAIL, `probe failed: ${String(e.message).slice(0, 100)}`, VECTORIZE_REMEDY);
  }
}

export function checkVectorize(accountId, runCommand = run) {
  const identity = checkWranglerLogin(accountId, runCommand);
  return identity.status === OK
    ? check("Vectorize", OK, "reachable through the isolated profile in the declared account")
    : { ...identity, name: "Vectorize" };
}

export function checkClaudeCode({
  runCommand = run,
  required = true,
  platformName = process.platform,
  environment = process.env,
  existsImpl = existsSync,
} = {}) {
  const windowsState = platformName === "win32"
    ? windowsClaudePathState({ environment, existsImpl })
    : null;
  const command = windowsState?.installed && !windowsState.onPath
    ? windowsState.executable
    : "claude";
  const environmentForProbe = localToolEnvironment(environment, windowsState?.installed && !windowsState.onPath
    ? { PATH: [windowsState.bin, environment.PATH || environment.Path || ""].filter(Boolean).join(";") }
    : {});
  const r = runCommand(command, ["--version"], {
    timeout: LOCAL_CHECK_MS,
    inheritEnv: false,
    env: environmentForProbe,
  });
  if (r.timedOut) return check("Claude Code", required ? FAIL : WARN, r.out);
  if (r.ok) {
    const version = (r.out.trim().split("\n")[0] || "present").slice(0, 40);
    if (windowsState?.installed && !windowsState.onPath) {
      return check(
        "Claude Code",
        required ? FAIL : WARN,
        `${version}; installed at the official per-user location but missing from PATH`,
        windowsClaudePathRepairText(),
      );
    }
    const auth = runCommand(command, ["auth", "status"], {
      timeout: LOCAL_CHECK_MS,
      inheritEnv: false,
      env: environmentForProbe,
    });
    if (auth.timedOut) return check("Claude Code", required ? FAIL : WARN, auth.out);
    if (auth.ok) return check("Claude Code", OK, `${version}; signed in`);
    return check(
      "Claude Code",
      required ? FAIL : WARN,
      `${version}; installed but not signed in`,
      "Run `claude auth login` in an interactive terminal and approve the browser sign-in.\n" +
        "  Then run `claude auth status`, `claude doctor`, and `brain doctor` again."
    );
  }
  const install = platformName === "win32"
    ? "In PowerShell run Anthropic's official installer: irm https://claude.ai/install.ps1 | iex\n  Then rerun `brain tools`; it checks the official per-user binary and safely repairs the user PATH when needed.\n  Finally run `claude doctor` in that interactive terminal."
    : "Run: curl -fsSL https://claude.ai/install.sh | bash\n  Close and reopen Terminal, then run: claude --version\n  Finally run `claude doctor` in that interactive terminal.";
  return check(
    "Claude Code",
    required ? FAIL : WARN,
    required ? "required, but not found on PATH" : "not found on PATH",
    `${install}\n  Do not use sudo or a permission-bypass mode. Then re-run \`brain doctor\`.`
  );
}

export function checkWindowsCredentialProtection({
  platformName = process.platform,
  probe = probeWindowsDpapi,
  probeOptions = {},
} = {}) {
  if (platformName !== "win32") {
    return check("Windows credential protection", OK, "not applicable on this platform");
  }
  const result = probe({ platform: "win32", rounds: 25, ...probeOptions });
  const launchRefusals = Number.isSafeInteger(result.launch_refusals) ? result.launch_refusals : 0;
  if (result.passed) {
    // A refused launch that a fresh helper recovered is still worth seeing:
    // it is the Smart App Control signature, not a DPAPI failure.
    const refusalNote = launchRefusals > 0
      ? `; Windows refused ${launchRefusals} helper launch${launchRefusals === 1 ? "" : "es"} (likely Smart App Control) and a freshly compiled helper worked`
      : "";
    return {
      ...check(
      "Windows credential protection",
      OK,
      `${result.rounds} in-memory DPAPI protect/decrypt round trips passed and temporary helper artifacts were cleaned${refusalNote}`,
      ),
      rounds: result.rounds,
      issue_code: null,
      launch_refusals: launchRefusals,
    };
  }
  if (result.stage === "launch_refused") {
    return {
      ...check(
        "Windows credential protection",
        FAIL,
        `Windows refused to run the temporary DPAPI helper after ${result.rounds || 0} completed round trips, even after compiling fresh copies`,
        `Issue code: ${result.issue_code || "WINDOWS_DPAPI_LAUNCH_REFUSED"}. ` +
          "This is most likely Smart App Control blocking the unsigned helper, not a DPAPI or credential failure. " +
          "Nothing was changed; rerun `brain doctor` or the command, which usually works.",
      ),
      rounds: result.rounds || 0,
      issue_code: result.issue_code || "WINDOWS_DPAPI_LAUNCH_REFUSED",
      launch_refusals: launchRefusals,
    };
  }
  if (result.stage === "cleanup_deferred") {
    return {
      ...check(
        "Windows credential protection",
        FAIL,
        `${result.rounds || 0} DPAPI round trips passed, but exact temporary-helper cleanup is still deferred`,
        `Issue code: ${result.issue_code || "WINDOWS_DPAPI_CLEANUP_DEFERRED"}. ` +
          "No credential write was classified as an encryption failure. Close antivirus or file-indexing holds, then rerun `brain doctor` in the same Windows user profile so the captured helper identity can be removed exactly.",
      ),
      rounds: result.rounds || 0,
      issue_code: result.issue_code || "WINDOWS_DPAPI_CLEANUP_DEFERRED",
    };
  }
  const stage = String(result.stage || "unknown").replaceAll("_", " ");
  return {
    ...check(
      "Windows credential protection",
      FAIL,
      `DPAPI failed at the ${stage} stage after ${result.rounds || 0} completed round trips`,
      `Issue code: ${result.issue_code || "WINDOWS_DPAPI_UNKNOWN"}. ` +
        "Keep the prior credential in place. Rerun `brain doctor` in the same Windows user profile after resolving that stage; do not copy the credential into chat or a command.",
    ),
    rounds: result.rounds || 0,
    issue_code: result.issue_code || "WINDOWS_DPAPI_UNKNOWN",
  };
}

export function checkCodex({
  runCommand = run,
  environment = process.env,
} = {}) {
  const childEnvironment = localToolEnvironment(environment);
  const r = runCommand("codex", ["--version"], {
    timeout: LOCAL_CHECK_MS,
    inheritEnv: false,
    env: childEnvironment,
  });
  if (r.timedOut) return { ...check("Codex", WARN, r.out), available: false };
  if (!r.ok) {
    return {
      ...check("Codex", OK, "isn't installed. That's fine unless you want to use your Brain from Codex."),
      available: false,
    };
  }
  const version = (r.out.trim().split("\n")[0] || "present").slice(0, 40);
  const auth = runCommand("codex", ["login", "status"], {
    timeout: LOCAL_CHECK_MS,
    inheritEnv: false,
    env: childEnvironment,
  });
  if (auth.timedOut) return { ...check("Codex", WARN, auth.out), available: true };
  if (auth.ok) return { ...check("Codex", OK, `${version}; signed in`), available: true };
  return {
    ...check(
    "Codex",
    WARN,
    `${version}; installed but not signed in`,
    "Run `codex login` in an interactive terminal, complete the official sign-in, and rerun `brain doctor`."
    ),
    available: true,
  };
}

export function checkAnthropicKey(manifest = {}, { manifestPath = null, pathExists = existsSync } = {}) {
  if (manifest === null) return check("Answer model", WARN, "not checked: the manifest contains no settings");
  const setup = answerSetupOf(manifest);
  const models = resolvedAnswerModels(manifest);
  const setupLine = setup === "built-in" ? SETUP_BUILT_IN
    : setup === "opus-sonnet" ? SETUP_RECOMMENDED
      : SETUP_CUSTOM(models.answer_model, models.gate_model);
  if (manifestPath && pathExists(answerSetupJournalPath(manifestPath))) {
    return check("Answer model", WARN, HALF_RUN(manifestPath), setupLine);
  }
  return check("Answer model", OK, setupLine);
}

/** A configured Claude path is ready only when the deployed Worker names its key. */
export function checkAnthropicWorkerSecret(manifest = {}, {
  workerSecretNames = null,
  inspectionError = null,
} = {}) {
  if (answerSetupOf(manifest) === "built-in") {
    return check("Anthropic Worker key", OK, "not required by the built-in answer models");
  }
  if (inspectionError || !Array.isArray(workerSecretNames)) {
    return check(
      "Anthropic Worker key",
      FAIL,
      `the Worker's ${ANTHROPIC_SECRET_NAME} secret name could not be verified`,
      "Run `brain doctor <manifest>` again. If it still cannot inspect Worker secret names, repair Cloudflare access before acceptance.",
    );
  }
  const names = new Set(workerSecretNames.filter((name) => typeof name === "string"));
  if (!names.has(ANTHROPIC_SECRET_NAME)) {
    return check(
      "Anthropic Worker key",
      FAIL,
      `the Worker's ${ANTHROPIC_SECRET_NAME} secret name is missing`,
      "Run `brain connect anthropic <manifest>` to verify and deploy the owner-provided key, then rerun `brain doctor`.",
    );
  }
  return check("Anthropic Worker key", OK, `the Worker reports the ${ANTHROPIC_SECRET_NAME} secret name`);
}

export function checkGoogleConnection(storageStatus, verify = verifyTokenStorageReadable) {
  const stored = storageStatus ?? tokenStorageStatus();
  if (stored.exists && (stored.migrationPending || stored.backend === "legacy-file")) {
    const windowsLegacy = stored.migrationPending === true || /Windows|DPAPI/i.test(stored.description || "");
    return check(
      "Google connection",
      WARN,
      `token still uses legacy plaintext storage in ${stored.description}`,
      windowsLegacy
        ? "The next Drive, Gmail, or Calendar use migrates a still-valid token to a DPAPI-encrypted file for this Windows user. If Google rejects the old token, reconnect with `brain connect google`."
        : "The next Drive, Gmail, or Calendar use migrates a still-valid token to this Mac's login Keychain. If Google rejects the old token, reconnect with `brain connect google`."
    );
  }
  if (stored.exists) {
    // A file being present is not the same as a credential being readable. On
    // Windows the DPAPI envelope header is 29 plaintext bytes, so a blob
    // written by another Windows user, or one whose master key no longer
    // resolves, looks perfect to a header check and fails on first real use.
    // Open it here, where it is cheap to fix, rather than mid-ingest on
    // install day. No credential value is read back or printed.
    const opened = verify ? verify() : { checked: false, readable: true };
    if (opened.checked && !opened.readable) {
      return check(
        "Google connection",
        FAIL,
        `a credential is stored in ${stored.description} but cannot be opened`,
        `${opened.reason}\n  No credential value was read or printed.\n` +
          "  This usually means the record belongs to a different user or machine than the one running now.\n" +
          "  Fix it with: brain connect google --scopes drive,gmail",
      );
    }
    return check("Google connection", OK, `token stored in ${stored.description}`);
  }
  if (stored.error) {
    return check(
      "Google connection",
      WARN,
      "credential storage could not be checked",
      `${stored.error}\n  No credential value was read or printed.`
    );
  }
  return check(
    "Google connection",
    WARN,
    "not connected",
    "Only needed to ingest from Drive or Gmail. A local folder works without it.\n  Connect with: brain connect google --scopes drive,gmail"
  );
}

/**
 * Validate an API token only when automation, recovery, or an older manifest
 * explicitly selected that lane. Normal owner setup uses a named browser sign-in.
 */
function isCloudflareErrorEntry(entry) {
  return entry !== null && typeof entry === "object" && !Array.isArray(entry);
}

function cloudflareTokenErrors(errors) {
  const entries = Array.isArray(errors) ? errors : [];
  const objects = entries.filter(isCloudflareErrorEntry);
  return {
    malformed: (errors !== undefined && errors !== entries) || objects.length !== entries.length,
    detail: objects.map((entry) => entry.message).filter(Boolean).join("; "),
  };
}

export async function checkCfToken(cloudflareToken = process.env.CLOUDFLARE_API_TOKEN, {
  accountId,
  fetchImpl = fetch,
  timeoutMs = 15_000,
} = {}) {
  if (cloudflareToken) {
    // Presence is not validity. A typo'd, revoked, or expired token used to
    // report "ok  ready to install" and then fail deep inside provisioning,
    // which is the worst place to learn it. One cheap call settles it here.
    const endpoints = [
      { owner: "user-owned", url: "https://api.cloudflare.com/client/v4/user/tokens/verify" },
      ...(accountId ? [{
        owner: "account-owned",
        url: `https://api.cloudflare.com/client/v4/accounts/${accountId}/tokens/verify`,
      }] : []),
    ];
    let activeOwner = null;
    const rejections = [];
    const networkErrors = [];
    let unreadableReply = false;
    for (const endpoint of endpoints) {
      try {
        const res = await fetchImpl(endpoint.url, {
          headers: { authorization: `Bearer ${cloudflareToken}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
        let payload = null;
        try { payload = await res.json(); } catch { /* status below is enough */ }
        if (res.ok && payload?.success && payload?.result?.status === "active") {
          activeOwner = endpoint.owner;
          if (!accountId) {
            return check(
              "Cloudflare token",
              OK,
              `verified and active (${endpoint.owner}); account capabilities will be checked after the manifest selects an account`,
            );
          }
          break;
        }
        const errors = cloudflareTokenErrors(payload?.errors);
        const detail = errors.detail || `HTTP ${res.status}`;
        const status = String(payload?.result?.status || "");
        if (/expired|disabled/i.test(`${status} ${detail}`)) {
          return check(
            "Cloudflare token",
            FAIL,
            /expired/i.test(`${status} ${detail}`) ? "the token has expired" : "the token is disabled",
            `${CF_TOKEN_REJECTED_REMEDY}\n${CF_PLAN_NOTE}`,
          );
        }
        if (errors.malformed) {
          unreadableReply = true;
        } else {
          rejections.push(`${endpoint.owner}: ${detail.slice(0, 80)}`);
        }
      } catch (error) {
        networkErrors.push(`${endpoint.owner}: ${String(error?.message || error).slice(0, 60)}`);
      }
    }
    if (!accountId && rejections.length) {
      // `/user/tokens/verify` only recognises USER API tokens. A `wrangler
      // login` session and an account-owned token both work perfectly for
      // accounts, D1, Workers and Vectorize, and both are rejected there as
      // "Invalid API Token". Before warning, ask the question that actually
      // matters: can this credential see an account? Carried over from the
      // release line, where calling this a failure stopped a working install
      // at the preflight.
      let sawAccountAnswer = false;
      try {
        const probe = await fetchImpl("https://api.cloudflare.com/client/v4/accounts", {
          headers: { authorization: `Bearer ${cloudflareToken}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const accounts = probe.ok ? await probe.json().catch(() => null) : null;
        if (accounts?.success && Array.isArray(accounts.result) && accounts.result.length) {
          return check(
            "Cloudflare credential", OK,
            `browser or account-scoped sign-in, ${accounts.result.length} account(s) visible`,
          );
        }
        // Answered, and the answer was "nothing". That is a verdict, not an
        // unknown, so it must not soften into the warning below.
        sawAccountAnswer = true;
      } catch { /* could not ask; the warning below is the honest verdict */ }
      if (sawAccountAnswer) {
        return check(
          "Cloudflare token", FAIL,
          "Cloudflare rejected this credential and it can see no account either",
          "The value in CLOUDFLARE_API_TOKEN is not a credential Cloudflare will accept.\n" +
          `  Create an account-scoped token with: ${CF_TOKEN_SCOPES.join(", ")}.`,
        );
      }
      return check(
        "Cloudflare token",
        WARN,
        "the user-owned token endpoint rejected it, but no account id is available to check whether it is an account-owned token",
        "Run `brain doctor <manifest>` once the manifest names the Cloudflare account. Doctor will then use read-only account capability probes instead of treating this verification response as an invalid-token verdict.",
      );
    }
    if (accountId) {
      const capabilityProbes = [
        { name: "Workers Scripts: Edit", path: `/accounts/${accountId}/workers/scripts` },
        { name: "D1: Edit", path: `/accounts/${accountId}/d1/database` },
        { name: "Vectorize: Edit", path: `/accounts/${accountId}/vectorize/v2/indexes` },
        { name: "Workers AI: Read", path: `/accounts/${accountId}/ai/models/search?per_page=1` },
      ];
      const confirmed = [];
      const unavailable = [];
      const probeNetworkErrors = [];
      for (const capability of capabilityProbes) {
        try {
          const res = await fetchImpl(`https://api.cloudflare.com/client/v4${capability.path}`, {
            headers: { authorization: `Bearer ${cloudflareToken}` },
            signal: AbortSignal.timeout(timeoutMs),
          });
          let payload = null;
          try { payload = await res.json(); } catch { /* status below is enough */ }
          if (res.ok && payload?.success !== false) {
            confirmed.push(capability.name);
          } else {
            const errors = cloudflareTokenErrors(payload?.errors);
            if (errors.malformed) {
              unreadableReply = true;
            } else {
              const detail = errors.detail || `HTTP ${res.status}`;
              unavailable.push(`${capability.name} (${detail.slice(0, 60)})`);
            }
          }
        } catch (error) {
          probeNetworkErrors.push(`${capability.name} (${String(error?.message || error).slice(0, 50)})`);
        }
      }
      if (confirmed.length === capabilityProbes.length) {
        return check(
          "Cloudflare token",
          OK,
          `all four required account surfaces are reachable through read-only probes${activeOwner ? `; token is active (${activeOwner})` : "; token verification endpoints were not used as the verdict"}. Edit authority remains fail-closed until the provisioning operation that needs it`,
        );
      }
      if (unavailable.length) {
        return check(
          "Cloudflare token",
          FAIL,
          `required account capabilities are unavailable: ${unavailable.join("; ").slice(0, 180)}`,
          "The token was not declared invalid from a verification endpoint. Review the selected Cloudflare account and ensure the token summary includes exactly these required capabilities: " +
            `${CF_TOKEN_SCOPES.join(", ")}. Then rerun ` + "`brain doctor <manifest>`.",
        );
      }
      if (probeNetworkErrors.length) {
        networkErrors.push(...probeNetworkErrors);
      }
    }
    if (unreadableReply) {
      return check("Cloudflare token", WARN,
        "Cloudflare sent a reply this check could not read. Try again in a minute.");
    }
    if (networkErrors.length) {
      // Offline or blocked. Do not claim the token is bad, and do not claim it is good.
      return check(
        "Cloudflare token",
        WARN,
        `set, but every applicable verification path could not be completed (${networkErrors.join("; ").slice(0, 120)})`,
        "The token is present but this machine could not complete verification with api.cloudflare.com.\n" +
          "  Re-run `brain doctor <manifest>` once the network is back. A VPN or corporate filter can\n" +
          "  also block it: Cloudflare WARP in particular breaks this call from inside a VM."
      );
    }
    return check(
      "Cloudflare token",
      WARN,
      `verification endpoints did not confirm this token, and required account capabilities could not be proven: ${rejections.join("; ").slice(0, 140)}`,
      "Do not treat this response alone as proof that the token is invalid. Rerun `brain doctor <manifest>` with the exact account id so its read-only Workers, D1, Vectorize, and Workers AI capability checks can decide readiness.",
    );
  }
  return check(
    "Cloudflare:",
    OK,
    "not connected yet. Setup opens Cloudflare in your browser and asks you to sign in."
  );
}

/**
 * Where a bank returns the account holder's browser after they authorise.
 *
 * Must equal `redirectUriFor()` in `worker/src/lib/bank-feed.js`. The two live
 * in different runtimes — this one runs on the operator's laptop, that one runs
 * in the client's worker — so they are two constants, and
 * `test/bank-feed-secrets.test.mjs` fails if they ever drift apart.
 */
export const BANK_FEED_REDIRECT_PATH = "/app/connect/bank";
export const PLAID_WEBHOOK_PATH = "/api/webhooks/plaid";

export function bankFeedRedirectUri(domain) {
  const host = String(domain).replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `https://${host}${BANK_FEED_REDIRECT_PATH}`;
}

export function plaidWebhookUri(domain) {
  const host = String(domain || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
  return `https://${host}${PLAID_WEBHOOK_PATH}`;
}

export const PLAID_DASHBOARD_API_URL = "https://dashboard.plaid.com/team/api";

export function plaidOwnerReturnAddressCard(returnAddress) {
  return [
    "Plaid needs to know where to send you back after you sign in to your bank.",
    `1. Open the Plaid dashboard: ${PLAID_DASHBOARD_API_URL}`,
    "2. Under Developers > API, find Allowed redirect URIs and choose Add.",
    `3. Copy this return address into Plaid. It is not a page to open: ${returnAddress}`,
    "4. Save the change in Plaid.",
  ].join("\n");
}

/**
 * The check that has to happen BEFORE an operator is sitting with a client.
 *
 * A bank's own login page bounces the browser out and back, and the address it
 * comes back to must be REGISTERED WITH THE PROVIDER IN ADVANCE. Every brain
 * has its own hostname, so every install needs its own registration, and the
 * failure mode is the worst kind: the client authorises at their bank, the bank
 * returns them, and the last step dies. In front of them, mid-session, with
 * nothing to do about it for however long a dashboard edit takes to propagate.
 *
 * So this is a doctor check and not a runtime error. It is offline on purpose:
 * it needs no credential and no network, which means it runs in the quiet hour
 * before the session rather than during it.
 */
export function checkBankFeedRedirect(manifest) {
  const feed = manifest?.corpora?.bank_feed;
  if (!feed?.enabled) return check("Bank feed", OK, "not in use on this brain");

  const domain = manifest?.brain?.domain;
  if (!domain) {
    return check(
      "Bank feed", WARN,
      "this brain has no address yet, so its return address cannot be checked",
      "  Run `brain deploy <manifest>` first. It saves the live address, and this\n" +
      "  check can then tell you the exact return address to register."
    );
  }

  const required = bankFeedRedirectUri(domain);
  const requiredWebhook = plaidWebhookUri(domain);
  const provider = manifestBankFeedProvider(feed);
  if (!["plaid", "simplefin", "custom"].includes(provider) ||
      (feed.environment !== undefined && !["sandbox", "production"].includes(feed.environment))) {
    return check("Bank feed", FAIL, "the bank provider or environment is invalid",
      "  Choose provider plaid, simplefin, or custom and a supported environment.");
  }
  if (provider === "simplefin") {
    if (feed.environment !== undefined && feed.environment !== "production") {
      return check("Bank feed", FAIL, "SimpleFIN has no sandbox environment",
        "  Set corpora.bank_feed.environment to production or remove it. The saved demo fixture is used for offline rehearsal.");
    }
    if (["api_base", "link_sdk_url", "link_global"].some((field) => Object.hasOwn(feed, field))) {
      return check("Bank feed", FAIL, "the SimpleFIN profile has an endpoint override",
        "  Remove api_base, link_sdk_url, and link_global. The one-time Setup Token is claimed only inside the owner's Worker.");
    }
    return check(
      "Bank feed",
      OK,
      `simplefin; production; owner page ${required}; no provider redirect or webhook registration is required`,
    );
  }
  const declared = Array.isArray(feed.registered_redirect_uris) ? feed.registered_redirect_uris : [];
  const missingConfig = provider === "custom" ? [
      !feed.api_base && "corpora.bank_feed.api_base",
      !feed.link_sdk_url && "corpora.bank_feed.link_sdk_url",
      !feed.link_global && "corpora.bank_feed.link_global",
    ].filter(Boolean) : [];

  if (!declared.includes(required)) {
    return check(
      "Bank feed", FAIL,
      "the return address for this brain is not recorded as registered",
      (provider === "plaid"
        ? `  ${plaidOwnerReturnAddressCard(required).split("\n").join("\n  ")}\n\n`
        : `  Register this exact return address in your bank-data provider dashboard: ${required}\n\n`) +
      "  Then record it in the manifest so this check can confirm it:\n" +
      `      corpora.bank_feed.registered_redirect_uris: ["${required}"]`
    );
  }
  // The Plaid webhook needs no dashboard registration: this brain sends it as
  // the webhook field of every new Link token request, so each Item carries it.
  // A recorded registered_webhook_uris list is accepted and is not required.
  if (missingConfig.length) {
    return check(
      "Bank feed", FAIL,
      `return address registered; ${missingConfig.length} setting(s) still undeclared`,
      `  Add to the manifest: ${missingConfig.join(", ")}.\n` +
      "  Without them the worker has no provider host and the connect page has no\n" +
      "  library to load, so the connect button does nothing."
    );
  }
  if (provider === "plaid" && ["api_base", "link_sdk_url", "link_global"].some((field) => Object.hasOwn(feed, field))) {
    return check(
      "Bank feed", FAIL,
      "the Plaid profile has a custom endpoint override",
      "  Remove corpora.bank_feed.api_base, link_sdk_url, and link_global. The named\n" +
      "  Plaid profile pins its reviewed public endpoints and browser SDK. Use\n" +
      "  provider: custom only for a separately reviewed compatible provider."
    );
  }
  const environment = feed.environment === "production" ? "production" : "sandbox";
  const webhook = provider === "plaid" ? requiredWebhook : null;
  return check(
    "Bank feed", OK,
    `return address saved in ${provider === "plaid" ? "Plaid" : "the provider"}; ${environment}` +
      (webhook ? "; the signed webhook is included with each Link request and needs no dashboard registration" : ""),
    environment === "sandbox"
      ? "  Sandbox is right for a rehearsal, and it is what lets an install be practised\n" +
        "  the same day. Switch to production once the client's own provider approval\n" +
        "  lands, and register the same return address in that environment too."
      : undefined
  );
}

export async function checkNetwork() {
  try {
    const res = await fetch("https://api.cloudflare.com/client/v4/user/tokens/verify", {
      method: "GET",
      headers: { authorization: "Bearer probe" },
      signal: AbortSignal.timeout(15_000),
    });
    // A 400 or 401 is a perfectly good answer: it proves we reached Cloudflare.
    return check("Network", OK, `reached api.cloudflare.com (HTTP ${res.status})`);
  } catch (e) {
    return check(
      "Network",
      FAIL,
      `cannot reach api.cloudflare.com: ${String(e.message).slice(0, 80)}`,
      "Check the connection, a VPN, or a corporate proxy. Everything else here needs this."
    );
  }
}

/** Every check, in the order a person should fix them. */
/* --------------------------------- carried over from the release line ----- */
/* Both checks exist only on the release side. The field's doctor never had
   them, and dropping either would remove a real gate: Vectorize needs the
   Workers Paid plan, and an install with no priority slice indexes
   everything before anyone has seen it work. */

/**
 * Whether the account is on Workers Paid, checked BEFORE install — without
 * guessing.
 *
 * What this can and cannot see was measured, not assumed (2026-08-31, live):
 * with a token holding exactly the four install scopes (CF_TOKEN_SCOPES),
 * GET /accounts/{id}/subscriptions answers success:false, errors[0].code
 * 10000 "Authentication error" — the standard subscription surface needs a
 * billing scope the install token deliberately does not carry. A much broader
 * Workers-operations token gave the same refusal, and
 * /workers/account-settings (which IS readable) reports the same
 * default_usage_model on Free and Paid accounts alike, so it carries no plan
 * signal either. There is therefore NO reliable plan read inside the install
 * scopes, and this check says so plainly rather than inventing a verdict:
 * A first run states that setup will ask the owner to confirm the plan. Once
 * a token is intentionally present, unreadable billing remains a WARN with
 * the dashboard path; a readable subscription gets the definitive line.
 */
export async function checkWorkersPaidPlan(
  accountId,
  cloudflareToken = process.env.CLOUDFLARE_API_TOKEN,
  fetchImpl = fetch,
) {
  const name = "Cloudflare plan:";
  if (!cloudflareToken) {
    return check(name, OK, "setup asks you to confirm your plan says Paid. Doctor can't read billing.");
  }
  if (!accountId) {
    return check(name, WARN, "not checked: Cloudflare account id is not known yet",
      "Run `brain doctor <manifest>` after setup has written the account id.\n" + CF_PLAN_NOTE);
  }
  let payload = null;
  let status = 0;
  try {
    const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${accountId}/subscriptions`, {
      headers: { authorization: `Bearer ${cloudflareToken}` },
      signal: AbortSignal.timeout(20_000),
    });
    status = res.status;
    try { payload = await res.json(); } catch { /* judged below */ }
  } catch (e) {
    return check(name, WARN, `not checked: probe failed (${String(e.message).slice(0, 80)})`,
      "Transient network trouble is the usual cause; re-run doctor.\n" + CF_PLAN_NOTE);
  }

  const errors = Array.isArray(payload?.errors) ? payload.errors : [];
  const errorText = errors.filter(isCloudflareErrorEntry).map((x) => `${x?.code} ${x?.message}`).join("; ");
  const scopeRefused =
    payload?.success === false &&
    (/\b(10000|9109)\b/.test(errorText) || /authentication|authori[sz]/i.test(errorText) || status === 401 || status === 403);
  if (scopeRefused) {
    return check(
      name,
      WARN,
      "cannot be read with this token's scopes, so it is not verified here",
      "This is expected with a narrow automation or recovery token: reading the plan needs a\n" +
        "  billing scope it deliberately does not carry, and it should not be widened\n" +
        "  for a check. Before any resources are created, the owner confirms by eye:\n" +
        "    Cloudflare dashboard > Workers & Pages > Plans > Paid\n" + CF_PLAN_NOTE,
    );
  }
  if (payload?.success && Array.isArray(payload.result)) {
    const describe = (sub) =>
      String(sub?.rate_plan?.public_name || sub?.rate_plan?.id || sub?.product?.name || "unnamed plan");
    const workers = payload.result.filter((sub) =>
      /worker/i.test(JSON.stringify([sub?.product?.name, sub?.rate_plan?.id, sub?.rate_plan?.public_name])));
    const paid = workers.find((sub) => !/free/i.test(describe(sub)));
    if (paid) return check(name, OK, `Workers subscription is active: ${describe(paid).slice(0, 60)}`);
    const seen = payload.result.map(describe).filter(Boolean).slice(0, 4).join(", ") || "none";
    return check(
      name,
      WARN,
      `no Workers subscription is visible on this account (saw: ${seen.slice(0, 80)})`,
      "The account may be on the Free plan. Confirm before install:\n" +
        "    Cloudflare dashboard > Workers & Pages > Plans\n" + CF_PLAN_NOTE,
    );
  }
  return check(name, WARN, `not checked: unexpected response (HTTP ${status})`,
    "Re-run doctor; if it persists, confirm the plan in the dashboard:\n" +
      "    Cloudflare dashboard > Workers & Pages > Plans\n" + CF_PLAN_NOTE);
}

/**
 * The priority slice, checked while there is still time to choose one.
 *
 * ingest.priority_slice can improve first-load ordering, but it is not a
 * readiness requirement. Doctor presents an unset slice as optional context;
 * after handoff even that context is no longer relevant.
 */
export function checkPrioritySlice(manifest) {
  const name = "priority slice";
  if (manifest?.handoff?.handoff_completed_at) {
    return check(name, OK, "handoff is complete; first-load ordering no longer applies");
  }
  const slice = manifest?.ingest?.priority_slice;
  const source = typeof slice?.source === "string" ? slice.source.trim() : "";
  if (source) {
    return check(name, OK, `first load is pinned to "${source.slice(0, 48)}"${slice?.since ? ` since ${slice.since}` : ""}`);
  }
  return check(
    name,
    OK,
    "optional: set ingest.priority_slice if you want one useful folder loaded before the rest"
  );
}

const failedChecks = new WeakMap();

export function failedDoctorCheck(error) {
  return failedChecks.get(error);
}

export async function withDoctorCheck(name, run) {
  try {
    return await run();
  } catch (error) {
    // Keep the original exception and the innermost check across credential scopes.
    if (error instanceof Error && !failedChecks.has(error)) failedChecks.set(error, name);
    throw error;
  }
}

export async function runAll({
  accountId,
  cloudflareAuthProfile,
  onResult,
  googleStorageStatus,
  googleStorageCheck = tokenStorageStatus,
  googleStorageReadability = verifyTokenStorageReadable,
  windowsCredentialCheck = checkWindowsCredentialProtection,
  cloudflareToken,
  requireClaudeCode = true,
  allowCodexForExistingBrain = false,
  localRun = run,
  networkCheck = checkNetwork,
  skipCloudflare = false,
  platformName = process.platform,
  environment = process.env,
  cliPath = process.argv[1],
  statfsImpl = statfsSync,
  getEffectiveUserId = process.geteuid,
  manifest = {},
  manifestPath = null,
} = {}) {
  const out = [];
  // Each result is handed to the caller the moment it exists, so a slow check
  // shows the ones before it rather than holding the whole report hostage.
  const push = (x) => {
    const observed = { ...x, ...checkDecision('doctor', x.name, x.status) };
    out.push(observed);
    if (onResult) onResult(observed);
    return observed;
  };
  const checkAndPush = (name, run) => withDoctorCheck(name, async () => push(await run()));
  await checkAndPush("node", checkNode);
  await checkAndPush("install-drive", () => checkInstallDriveFreeSpace({ platformName, environment, cliPath, statfsImpl }));
  await checkAndPush("install-session", () => checkInstallPrivilege({
    platformName,
    environment,
    runCommand: localRun,
    getEffectiveUserId,
  }));
  await checkAndPush("wrangler", () => checkWrangler(localRun));
  await checkAndPush("network", networkCheck);
  if (!skipCloudflare) {
    if (savedProfileWasSupplied(cloudflareAuthProfile)) {
      // Browser OAuth is the normal credential for a current install. Its
      // read-only named-profile probe replaces, rather than supplements, the
      // legacy API-token checks so a missing recovery token is not a failure.
      await checkAndPush("cloudflare-sign-in", () => checkWranglerLogin(accountId, localRun, { authProfile: cloudflareAuthProfile }));
    } else {
      await checkAndPush("cloudflare-token", () => checkCfToken(cloudflareToken, { accountId }));
      await checkAndPush("cloudflare-plan", () => checkWorkersPaidPlan(accountId, cloudflareToken));
      const vectorize = cloudflareToken
        ? await withDoctorCheck("vectorize", () => checkVectorizeApi(accountId, cloudflareToken))
        : null;
      if (vectorize) push(vectorize);
      if (accountId && (!vectorize || vectorize.status !== OK)) {
        // Older manifests have no saved auth_profile. Preserve their derived
        // per-account Wrangler fallback without ever selecting default.
        await checkAndPush("cloudflare-sign-in", () => checkWranglerLogin(accountId, localRun));
      }
    }
  }
  await checkAndPush("anthropic-key", () => checkAnthropicKey(manifest, { manifestPath }));
  const codex = await withDoctorCheck("codex", () => checkCodex({ runCommand: localRun, environment }));
  const codexCanGuideExistingBrain = allowCodexForExistingBrain && codex.status === OK && codex.available === true;
  let claude = await withDoctorCheck("claude-code", () => checkClaudeCode({
    runCommand: localRun,
    required: requireClaudeCode && !codexCanGuideExistingBrain,
    platformName,
    environment,
  }));
  if (codexCanGuideExistingBrain && claude.status !== OK) {
    claude = {
      ...claude,
      detail: `${claude.detail}; Codex is signed in for this existing Brain check`,
      fix:
        "Codex is signed in, so this existing Brain's read-only checks can continue. " +
        "Sign in to Claude Code only if the owner also wants to use this Brain from Claude Code.",
    };
  }
  push(claude);
  if (platformName === "win32") {
    await checkAndPush("windows-credentials", () => windowsCredentialCheck({ platformName }));
  }
  push(codex);
  // Storage metadata and readability are separate native credential boundaries.
  // Isolated callers supply both; owner diagnostics retain the native defaults.
  await checkAndPush("google-connection", () =>
    checkGoogleConnection(googleStorageStatus ?? googleStorageCheck(), googleStorageReadability));
  return out;
}

export function summarize(checks) {
  return {
    fatal: checks.filter((c) => c.status === FAIL).length,
    warnings: checks.filter((c) => c.status === WARN).length,
    ok: checks.filter((c) => c.status === OK).length,
  };
}
