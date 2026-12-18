import { setupProxyEnvironment } from "./setup-proxy-environment.mjs";
import { installerChildEnvironment, verifiedInstallerSession, assertVerifiedInstallerSession, installerPause } from "./installer-session.mjs";
/**
 * Cloudflare control-plane OAuth custody for one Financial Brain install.
 *
 * Wrangler owns refresh-token persistence. This module never reads Wrangler's
 * credential files and never activates a directory or default profile. Every
 * credential-bearing operation names the profile derived from the install's
 * stable, non-secret identity, and Wrangler is forced to use its OS-keyring
 * backend. The short-lived access token is captured into a zeroable Buffer,
 * never printed or persisted by this module, and wiped after the action. Node's
 * HTTP client necessarily creates a transient header value while a request is
 * in flight, so this is bounded in-memory custody rather than a claim that no
 * runtime string can ever exist.
 */

import { ensureWorkersDevSubdomain, maskedSubdomainMessage } from "./workers-subdomain.mjs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { REVIEWED_WRANGLER_SPEC } from "./wrangler-runtime-contract.mjs";
import { runCloudflareDeviceApproval, runDeviceProcess } from "./cloudflare-device-approval.mjs";
import { findWranglerPackageOnPath, reviewedWranglerCliPath } from "./wrangler-named-device.mjs";
import { cloudflareKeyringFailureMessage } from "./cloudflare-keyring-guidance.mjs";
import { launchWindowsCloudflareSignIn, WINDOWS_SIGNIN_EXIT } from "./windows-update-signin.mjs";
import { prepareWindowsWranglerKeyring } from "./windows-wrangler-keyring.mjs";
import { runSetupCloudflareSignIn, runSetupWrangler } from "./installer-cloudflare-return.mjs";

export const CLOUDFLARE_OAUTH_WRANGLER_PACKAGE = REVIEWED_WRANGLER_SPEC;
export const CLOUDFLARE_OAUTH_CALLBACK_HOST = "localhost";
export const CLOUDFLARE_OAUTH_CALLBACK_PORT = 8976;
// The pinned Wrangler starts a two-minute timer inside its OAuth callback server.
// The child-process timeout also covers npx startup and credential storage.
const WRANGLER_APPROVAL_SECONDS = 120;
const WRANGLER_CALLBACK_TIMEOUT = "Timed out waiting for authorization code, please try again.";
const MAX_APPROVAL_ATTEMPTS = 3;

function runWranglerApproval(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["inherit", "inherit", "pipe"] });
    // Forward the diagnostic and keep only the timeout match. The marker can
    // straddle chunks, so keep a bounded suffix until the next chunk arrives.
    let callbackTimedOut = false;
    const tail = Buffer.alloc(WRANGLER_CALLBACK_TIMEOUT.length - 1);
    let tailLength = 0;
    child.stderr.on("data", (chunk) => {
      if (!callbackTimedOut) {
        const window = Buffer.concat([tail.subarray(0, tailLength), chunk]);
        callbackTimedOut = window.includes(WRANGLER_CALLBACK_TIMEOUT);
        tailLength = Math.min(tail.length, window.length);
        window.copy(tail, 0, window.length - tailLength);
        window.fill(0);
      }
      process.stderr.write(chunk);
    });
    child.once("error", (error) => resolve({ error }));
    child.once("close", (status, signal) => {
      tail.fill(0);
      resolve({ status, signal, callbackTimedOut });
    });
  });
}

// These are the narrow Wrangler 4.131.1 OAuth scope keys available to
// `wrangler auth create`: enumerate memberships, deploy/configure Workers,
// manage D1, and configure Workers AI. T1a (2026-11-17, test-account
// browser Allow) proved workers_scripts:write lets the sign-in read the
// workers.dev address with HTTP 200. Registration (T1b) remains unproven;
// a failed PUT must still stop with its registration issue and help link.
// Wrangler's browser client exposes no
// Vectorize key. The exact Vectorize read below therefore remains in preflight
// as the fail-closed decision point that routes an owner to explicitly selected
// recovery-token access before any mutation. Never add `vectorize:write` here:
// this pinned Wrangler rejects it before opening the browser.
export const CLOUDFLARE_OAUTH_SCOPES = Object.freeze([
  "account:read",
  "user:read",
  "workers:write",
  "workers_scripts:write",
  "d1:write",
  "ai:write",
]);

const CLOUDFLARE_API_ORIGIN = "https://api.cloudflare.com";
const CLOUDFLARE_API_PREFIX = "/client/v4";
const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
const PROFILE_PATTERN = /^financial-brain-[a-f0-9]{24}$/;
const MAX_TOKEN_JSON_BYTES = 16 * 1024;
const MIN_TOKEN_BYTES = 16;
const MAX_TOKEN_BYTES = 8 * 1024;
const MAX_API_RESPONSE_BYTES = 1024 * 1024;
const MAX_ACCOUNT_PAGES = 100;
const ACCOUNTS_PER_PAGE = 50;
// Wrangler otherwise loads `.env` and `.env.local` from the caller's current
// directory before resolving auth. An explicit OS null-device env file
// suppresses that default without creating another local file. The equals form
// also survives Wrangler's Node launcher treating `--env-file` as a Node flag.
const emptyWranglerEnvFile = (platformName) => platformName === "win32" ? "NUL" : "/dev/null";

// This is an allowlist, not a filter. In particular it excludes every ambient
// Cloudflare/API/provider credential, CI (which disables browser login),
// NODE_OPTIONS, ambient proxy URL, and npm-token variable inherited by the desktop.
// The separate Setup proxy context below admits only reviewed, credential-free routes.
const CHILD_ENV_ALLOWLIST = Object.freeze([
  "PATH", "Path", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "ALLUSERSPROFILE",
  "USER", "USERNAME", "LOGNAME", "USERDOMAIN",
  "SystemRoot", "SYSTEMROOT", "WINDIR", "SystemDrive",
  "ComSpec", "COMSPEC", "PATHEXT",
  "TEMP", "TMP", "TMPDIR",
  "LANG", "LANGUAGE", "SHELL", "TERM", "COLORTERM", "NO_COLOR",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "NPM_CONFIG_CACHE", "npm_config_cache", "NPM_CONFIG_PREFIX", "npm_config_prefix",
]);

const SUBDOMAIN_PREFLIGHT = Object.freeze({ name: "workers_subdomain", suffix: "/workers/subdomain" });
const PREFLIGHT_PATHS = Object.freeze([
  Object.freeze({ name: "workers", suffix: "/workers/scripts" }),
  SUBDOMAIN_PREFLIGHT,
  Object.freeze({ name: "d1", suffix: "/d1/database" }),
  Object.freeze({ name: "vectorize", suffix: "/vectorize/v2/indexes" }),
  Object.freeze({ name: "workers_ai", suffix: "/ai/models/search?per_page=1" }),
]);

export class CloudflareOAuthSessionError extends Error {
  constructor(code, phase, message) {
    super(message);
    this.name = "CloudflareOAuthSessionError";
    this.code = code;
    this.phase = phase;
  }
}

function oauthError(code, phase, message) {
  return new CloudflareOAuthSessionError(code, phase, message);
}

function cleanInstallIdentity(value) {
  if (typeof value !== "string" || value !== value.trim() ||
      value.length < 16 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw oauthError(
      "CLOUDFLARE_OAUTH_INSTALL_IDENTITY_INVALID",
      "profile",
      "the stable install identity is missing or invalid",
    );
  }
  return value;
}

function cleanProfileName(value) {
  const profile = String(value ?? "");
  if (!PROFILE_PATTERN.test(profile)) {
    throw oauthError(
      "CLOUDFLARE_OAUTH_PROFILE_INVALID",
      "profile",
      "the Financial Brain Cloudflare auth profile is invalid",
    );
  }
  return profile;
}

function requestedProfile({ profile = null, installIdentity = null } = {}) {
  if (profile) {
    const exact = cleanProfileName(profile);
    if (installIdentity && cloudflareOAuthProfileName(installIdentity) !== exact) {
      throw oauthError(
        "CLOUDFLARE_OAUTH_PROFILE_MISMATCH",
        "profile",
        "the saved Cloudflare auth profile does not match this install identity",
      );
    }
    return exact;
  }
  return cloudflareOAuthProfileName(installIdentity);
}

function cleanAccountId(value, { required = true } = {}) {
  if ((value === undefined || value === null || value === "") && !required) return null;
  const accountId = String(value ?? "").trim().toLowerCase();
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_ID_INVALID",
      "account",
      "the Cloudflare account id is invalid",
    );
  }
  return accountId;
}

/** Stable, non-identifying, per-install Wrangler profile name. */
export function cloudflareOAuthProfileName(installIdentity) {
  const identity = cleanInstallIdentity(installIdentity);
  const digest = createHash("sha256")
    .update("financial-brain/cloudflare-oauth-profile/v1\0", "utf8")
    .update(identity, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `financial-brain-${digest}`;
}

/**
 * Build the only environment a Wrangler OAuth child may receive.
 * CLOUDFLARE_ACCOUNT_ID is included only after the owner selected it.
 */
export function cloudflareOAuthChildEnvironment({
  environment = process.env,
  accountId = null,
} = {}) {
  const clean = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = environment?.[name];
    if (typeof value === "string" && value) clean[name] = value;
  }
  for (const [name, value] of Object.entries(environment || {})) {
    if (name.startsWith("LC_") && typeof value === "string" && value) clean[name] = value;
  }
  Object.assign(clean, setupProxyEnvironment(environment));
  Object.assign(clean, installerChildEnvironment(environment));
  clean.CLOUDFLARE_AUTH_USE_KEYRING = "true";
  const selectedAccount = cleanAccountId(accountId, { required: false });
  if (selectedAccount) clean.CLOUDFLARE_ACCOUNT_ID = selectedAccount;
  return clean;
}

/**
 * Report why a directory cannot receive a Wrangler cache write, or null when
 * it can. The code is returned rather than the error so nothing about the
 * caller's filesystem is carried further than the classification needs.
 */
function directoryWriteFailure(path, { statImpl = statSync, accessImpl = accessSync } = {}) {
  if (typeof path !== "string" || !path) return "ENOENT";
  try {
    if (!statImpl(path).isDirectory()) return "ENOTDIR";
    accessImpl(path, fsConstants.W_OK);
    return null;
  } catch (error) {
    return String(error?.code || "EACCES");
  }
}

/**
 * The directory the Wrangler child runs in.
 *
 * Wrangler writes `.wrangler/cache` under its own working directory during the
 * browser callback ceremony. A child that inherits the caller's directory
 * therefore discards a sign-in that COMPLETED at Cloudflare whenever the owner
 * happens to be standing somewhere unwritable, which on Windows is the default
 * shell location `C:\Windows\system32`. The child is given a directory that
 * belongs to this install instead, and `process.cwd()` is never inherited: the
 * last resort is the OS temporary directory, which is writable by definition
 * for the account running the install.
 */
export function cloudflareOAuthWorkingDirectory({
  workingDirectory = null,
  tmpDirectory = null,
  statImpl = statSync,
  accessImpl = accessSync,
} = {}) {
  const fallback = typeof tmpDirectory === "string" && tmpDirectory ? tmpDirectory : tmpdir();
  const candidates = [];
  if (typeof workingDirectory === "string" && workingDirectory) candidates.push(workingDirectory);
  candidates.push(fallback);
  for (const candidate of candidates) {
    if (!directoryWriteFailure(candidate, { statImpl, accessImpl })) return candidate;
  }
  // Nothing is writable. Still refuse the caller's directory: the failure is
  // then classified against this exact path and named to the owner.
  return fallback;
}

function quoteWindowsArgument(value) {
  const text = String(value);
  return /[\s"^&|<>()]/.test(text) ? `"${text.replaceAll('"', '\\"')}"` : text;
}

// CI may exercise only this credential-free subcommand, on a real Windows
// host, with a separate explicit opt-in. No auth create/token call qualifies.
export function isWindowsKeyringEnableTest(args, {
  allowWindowsKeyringEnableTest = false,
  platformName = process.platform,
  hostPlatform = process.platform,
  environment = process.env,
} = {}) {
  return allowWindowsKeyringEnableTest === true && hostPlatform === "win32" &&
    platformName === "win32" && environment.BRAIN_TEST_WINDOWS_KEYRING_ENABLE === "1" &&
    args.length === 5 && args[0] === "--yes" &&
    args[1] === CLOUDFLARE_OAUTH_WRANGLER_PACKAGE &&
    args[2] === "auth" && args[3] === "keyring" && args[4] === "enable";
}

function runWrangler(args, {
  processRunner,
  platformName = process.platform,
  environment = process.env,
  accountId = null,
  timeoutMs,
  stdio,
  maxBuffer,
  workingDirectory = null,
  tmpDirectory = null,
  statImpl = statSync,
  accessImpl = accessSync,
  allowWindowsKeyringEnableTest = false,
  windowsHide = true,
  device = false,
  capturesToken = false,
  quiet = false,
  locateRuntime = false,
  directCli = null,
  devicePackagePath,
  onOutput,
} = {}) {
  const keyringTest = isWindowsKeyringEnableTest(args, {
    allowWindowsKeyringEnableTest, platformName, environment,
  });
  if (!processRunner && (
    environment?.BRAIN_TEST_CHAIN === "1" || process.env.BRAIN_TEST_CHAIN === "1"
  ) && !keyringTest) {
    throw new Error(
      "BRAIN_TEST_CHAIN refused real Wrangler authentication without an injected process runner",
    );
  }
  // Windows argv has already been quoted for the command-line parser below.
  const run = processRunner ?? ((command, argv, options) => options.shell
    ? spawnSync([command, ...argv].join(" "), [], options)
    : spawnSync(command, argv, options));
  const useNode = device || directCli !== null;
  const useShell = !useNode && platformName === "win32";
  const cliArgs = directCli === null ? args : ["--no-warnings", directCli, ...args.slice(1)];
  const exactArgs = locateRuntime ? cliArgs : [...cliArgs, `--env-file=${emptyWranglerEnvFile(platformName)}`];
  const argv = useShell ? exactArgs.map(quoteWindowsArgument) : exactArgs;
  try {
    return run(useNode ? process.execPath : "npx", argv, {
      cwd: cloudflareOAuthWorkingDirectory({ workingDirectory, tmpDirectory, statImpl, accessImpl }),
      encoding: null,
      env: {
        ...cloudflareOAuthChildEnvironment({ environment, accountId }),
        // Keyring enable is local and should send no telemetry.
        ...(args.includes("keyring") ? { WRANGLER_SEND_METRICS: "false" } : {}),
        // Wrangler's auth token command prints the full grant through its logger.
        ...(device || capturesToken || quiet ? {
          WRANGLER_SEND_METRICS: "false",
          WRANGLER_SEND_ERROR_REPORTS: "false",
          WRANGLER_WRITE_LOGS: "false",
        } : {}),
        ...(device && devicePackagePath ? { BRAIN_DEVICE_WRANGLER_PACKAGE: devicePackagePath } : {}),
      },
      maxBuffer,
      shell: useShell,
      stdio,
      timeout: timeoutMs,
      windowsHide,
      ...(device ? { onOutput } : {}),
    });
  } catch (error) {
    // Keep only a closed error-code vocabulary, never the exception's text.
    const code = ["ENOENT", "ETIMEDOUT"].includes(error?.code) ? error.code : "UNKNOWN";
    return { status: null, error: { code }, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  }
}

function locatePinnedWrangler(options) {
  const located = runWrangler([
    "--yes", `--package=${CLOUDFLARE_OAUTH_WRANGLER_PACKAGE}`, "--", "node", "-p", "process.env.PATH",
  ], {
    ...options, locateRuntime: true, accountId: null,
    timeoutMs: options.keyringTimeoutMs ?? 120_000,
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024,
  });
  try {
    return processSucceeded(located) && Buffer.isBuffer(located.stdout)
      ? findWranglerPackageOnPath(located.stdout.toString("utf8").trim())
      : null;
  } finally {
    wipeProcessOutput(located);
  }
}

function wipeProcessOutput(result) {
  if (Buffer.isBuffer(result?.stdout)) result.stdout.fill(0);
  if (Buffer.isBuffer(result?.stderr)) result.stderr.fill(0);
}

function processSucceeded(result) {
  return result?.status === 0 && !result?.error && !result?.signal;
}

function keyringFailureReason(result) {
  if (result?.error?.code === "ETIMEDOUT") return "timeout";
  // cmd.exe reports a missing command as 9009; POSIX launchers use ENOENT/127.
  if (result?.error?.code === "ENOENT" || [127, 9009].includes(result?.status)) return "npx_unavailable";
  const missing = "`@napi-rs/keyring` is required for OS keyring storage on Windows but is not installed.";
  if ([result?.stdout, result?.stderr].some((bytes) => Buffer.isBuffer(bytes) && bytes.includes(missing))) {
    return "binding_missing";
  }
  return "other";
}

function releaseOwnerConsole(input, suspendPrompts = () => () => {}) {
  const wasRaw = Boolean(input.isRaw);
  const wasFlowing = input.readableFlowing;
  const restorePrompts = suspendPrompts(input);
  const restore = () => {
    try {
      if (typeof input.setRawMode === "function") input.setRawMode(wasRaw);
    } finally {
      restorePrompts();
      if (wasFlowing === true) input.resume?.();
      else input.pause?.();
    }
  };
  try {
    input.pause?.();
    if (typeof input.setRawMode === "function") input.setRawMode(false);
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

/**
 * Require Wrangler's encrypted credential backend before a profile is created
 * or read. A missing macOS Keychain or Windows Credential Manager is a hard
 * stop; there is no plaintext credential-file fallback.
 */
export function enableCloudflareOAuthKeyring(options = {}) {
  const platformName = options.platformName ?? process.platform;
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const ownerConsole = !options.installerSession && platformName === "win32" && Boolean(input.isTTY && output.isTTY);
  const restoreConsole = ownerConsole ? releaseOwnerConsole(input, options.suspendPrompts) : () => {};
  let result;
  try {
    const started = Date.now();
    const timeout = options.keyringTimeoutMs ?? 120_000;
    // Keep test-chain refusals ahead of any credential-related subprocess.
    if (ownerConsole && !options.processRunner &&
        options.environment?.BRAIN_TEST_CHAIN !== "1" && process.env.BRAIN_TEST_CHAIN !== "1") {
      try {
        result = prepareWindowsWranglerKeyring(cloudflareOAuthChildEnvironment(options), { timeout });
      } catch (error) {
        result = { status: null, error: { code: error?.code === "ETIMEDOUT" ? "ETIMEDOUT" : "UNKNOWN" } };
      }
    }
    result ??= runWrangler([
      ...(platformName === "win32" ? ["--yes"] : []),
      CLOUDFLARE_OAUTH_WRANGLER_PACKAGE,
      "auth", "keyring", "enable",
    ], {
      ...options,
      accountId: null,
      timeoutMs: Math.max(1, timeout - (Date.now() - started)),
      stdio: ownerConsole ? "inherit" : ["ignore", "pipe", "pipe"],
      windowsHide: !ownerConsole,
      maxBuffer: MAX_TOKEN_JSON_BYTES,
    });
    if (!processSucceeded(result)) {
      const reason = keyringFailureReason(result);
      const error = oauthError(
        "CLOUDFLARE_KEYRING_UNAVAILABLE",
        "keyring",
        cloudflareKeyringFailureMessage(reason, platformName, { ownerConsole }),
      );
      error.reason = reason;
      error.platformName = platformName;
      error.ownerConsole = ownerConsole;
      throw error;
    }
  } finally {
    wipeProcessOutput(result);
    restoreConsole();
  }
}

/** Run the owner-visible ceremony for the exact named profile. */
export function createCloudflareOAuthProfile({ installIdentity = null, profile = null, ...options } = {}) {
  const exactProfile = requestedProfile({ profile, installIdentity });
  if (options.installerSession) assertVerifiedInstallerSession(options.installerSession);
  if (options.installerSession && (options.approvalMode !== "callback" || !options.installerCallbackSignal))
    throw installerPause("INSTALLER_CALLBACK_ADAPTER_REQUIRED");
  const useDevice = options.approvalMode === "device" ||
    (options.approvalMode !== "callback" && options.registrationContext === "setup");
  if (!useDevice && options.windowsSignInWindow === true && (options.platformName ?? process.platform) === "win32" &&
      !((options.input ?? process.stdin).isTTY && (options.output ?? process.stdout).isTTY)) {
    const result = launchWindowsCloudflareSignIn({
      profile: exactProfile,
      workingDirectory: cloudflareOAuthWorkingDirectory(options),
      environment: cloudflareOAuthChildEnvironment({ environment: options.environment }),
      processRunner: options.processRunner,
      // The console child uses the fixed two-minute keyring and ten-minute
      // browser bounds; the launcher adds one minute for startup and cleanup.
    });
    const succeeded = processSucceeded(result);
    wipeProcessOutput(result);
    if (succeeded) return exactProfile;
    const keyring = result?.status === WINDOWS_SIGNIN_EXIT.keyring;
    const workdir = result?.status === WINDOWS_SIGNIN_EXIT.workdir;
    const error = oauthError(keyring ? "CLOUDFLARE_KEYRING_UNAVAILABLE"
      : workdir ? "CLOUDFLARE_OAUTH_WORKDIR_UNWRITABLE" : "CLOUDFLARE_OAUTH_REAUTH_REQUIRED",
    keyring ? "keyring" : "authorize", "The separate Cloudflare sign-in window did not complete.");
    error.platformName = "win32";
    throw error;
  }
  enableCloudflareOAuthKeyring(options);
  if (useDevice) {
    const platformName = options.platformName ?? process.platform;
    const deviceArgs = [
      fileURLToPath(new URL("./wrangler-named-device-cli.mjs", import.meta.url)),
      exactProfile, "login", "--device", "--no-browser",
      "--scopes", ...(options.scopes ?? CLOUDFLARE_OAUTH_SCOPES),
    ];
    const runner = options.processRunner ?? (
      options.environment?.BRAIN_TEST_CHAIN === "1" || process.env.BRAIN_TEST_CHAIN === "1"
        ? undefined : runDeviceProcess
    );
    let devicePackagePath;
    if (!options.processRunner && runner) {
      // Ask pinned npx where it installed Wrangler, then launch Node directly
      // so spaces in the runtime and install paths never cross npm's shell.
      devicePackagePath = locatePinnedWrangler(options);
      if (!devicePackagePath) {
        throw oauthError(
          "CLOUDFLARE_OAUTH_REAUTH_REQUIRED", "authorize",
          "The pinned Wrangler device sign-in runtime could not start",
        );
      }
    }
    return runCloudflareDeviceApproval({
      run: onOutput => runWrangler(deviceArgs, {
        ...options,
        device: true,
        devicePackagePath,
        processRunner: runner,
        accountId: null,
        timeoutMs: options.oauthTimeoutMs ?? 10 * 60_000,
        stdio: ["ignore", "pipe", "pipe"],
        onOutput,
      }),
      finish,
      write: options.writeLine,
      now: options.now,
      showProgress: options.showApprovalProgress,
      openBrowser: options.openBrowserImpl,
      browserOptions: { platformName, environment: cloudflareOAuthChildEnvironment(options) },
    });
  }
  const args = [
    CLOUDFLARE_OAUTH_WRANGLER_PACKAGE,
    "auth", "create", exactProfile,
    "--scopes", ...(options.scopes ?? CLOUDFLARE_OAUTH_SCOPES),
    "--browser",
    "--callback-host", CLOUDFLARE_OAUTH_CALLBACK_HOST,
    "--callback-port", String(CLOUDFLARE_OAUTH_CALLBACK_PORT),
  ];
  const runOptions = {
    ...options,
    accountId: null,
    timeoutMs: options.oauthTimeoutMs ?? 10 * 60_000,
    // The OAuth link and callback status belong in the owner's direct terminal.
    // `auth token` below is a separate captured invocation.
    stdio: "inherit",
  };
  if (options.installerSession) {
    return (async () => {
      if (!options.processRunner && (options.environment?.BRAIN_TEST_CHAIN === "1" || process.env.BRAIN_TEST_CHAIN === "1"))
        throw installerPause("INSTALLER_CALLBACK_ADAPTER_REQUIRED");
      const signal = options.installerCallbackSignal;
      // Launch the reviewed CLI directly so cancelling can close its listener
      // with the process handle, even in a standard Windows session.
      const directCli = options.processRunner ? null : reviewedWranglerCliPath(locatePinnedWrangler(options));
      const runner = options.processRunner
        ? (command, argv, settings) => options.processRunner(command, argv, { ...settings, signal })
        : (command, argv, settings) => runSetupWrangler(command, argv, settings, { signal });
      const result = await runWrangler(args, {
        ...runOptions, directCli, quiet: true, stdio: ["ignore", "pipe", "pipe"], processRunner: runner,
      });
      try {
        return finish(result);
      } catch (error) {
        error.setupReason = result?.reason;
        throw error;
      } finally { wipeProcessOutput(result); }
    })();
  }
  if (options.showApprovalProgress) {
    const write = options.writeLine ?? console.log;
    const now = options.now ?? Date.now;
    const started = now();
    const limit = options.refreshExpiredApproval ? MAX_APPROVAL_ATTEMPTS : 1;
    const refreshNote = limit > 1 ? ` · up to ${limit} attempts` : "";
    const progress = () => {
      const elapsed = Math.floor((now() - started) / 1000);
      write(`  Cloudflare approval · waiting for you to click Allow in the browser · ${elapsed}s elapsed · Wrangler allows ${WRANGLER_APPROVAL_SECONDS}s after the approval page opens${refreshNote}`);
    };
    progress();
    const timer = setInterval(progress, 15_000);
    const runner = options.processRunner ?? (
      options.environment?.BRAIN_TEST_CHAIN === "1" || process.env.BRAIN_TEST_CHAIN === "1"
        ? undefined : runWranglerApproval
    );
    return Promise.resolve().then(runApprovalAttempts).finally(() => clearInterval(timer));

    async function runApprovalAttempts() {
      for (let attempt = 1; ; attempt++) {
        const result = await runWrangler(args, { ...runOptions, processRunner: runner });
        const expired = result?.callbackTimedOut ||
          (Buffer.isBuffer(result?.stderr) && result.stderr.includes(WRANGLER_CALLBACK_TIMEOUT));
        if (processSucceeded(result) || result?.signal || !expired || attempt === limit) return finish(result);
        wipeProcessOutput(result);
        write("  The sign-in link refreshed. Approve in the new browser tab.");
        progress();
      }
    }
  }
  return finish(runWrangler(args, runOptions));

  function finish(result) {
    if (!processSucceeded(result)) {
      wipeProcessOutput(result);
      // Distinguish the two failures the owner cannot tell apart from outside:
      // a browser step that was genuinely abandoned, and a completed sign-in
      // whose credential Wrangler could not write down.
      const attempted = cloudflareOAuthWorkingDirectory(options);
      const writeFailure = directoryWriteFailure(attempted, options);
      if (writeFailure) {
        throw oauthError(
          "CLOUDFLARE_OAUTH_WORKDIR_UNWRITABLE",
          "authorize",
          `the Cloudflare browser sign-in completed, but Wrangler could not save its result into ${attempted} (${writeFailure})`,
        );
      }
      throw oauthError(
        "CLOUDFLARE_OAUTH_REAUTH_REQUIRED",
        "authorize",
        "Cloudflare browser authorization did not complete for this install profile",
      );
    }
    wipeProcessOutput(result);
    return exactProfile;
  }
}

function isJsonWhitespace(byte) {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function tokenJsonFailure() {
  return oauthError(
    "CLOUDFLARE_OAUTH_TOKEN_RESPONSE_INVALID",
    "token",
    "Wrangler returned an invalid OAuth token response",
  );
}

function skipWhitespace(bytes, start) {
  let index = start;
  while (index < bytes.length && isJsonWhitespace(bytes[index])) index++;
  return index;
}

// Wrangler 4.131.1 emits these fields through JSON.stringify. Reject escaped
// or non-ASCII fields rather than using JSON.parse, which would create an
// immutable JavaScript string containing the access token.
function readSimpleJsonString(bytes, start) {
  if (bytes[start] !== 0x22) throw tokenJsonFailure();
  let index = start + 1;
  while (index < bytes.length) {
    const byte = bytes[index];
    if (byte === 0x22) return { start: start + 1, end: index, next: index + 1 };
    if (byte < 0x20 || byte > 0x7e || byte === 0x5c) throw tokenJsonFailure();
    index++;
  }
  throw tokenJsonFailure();
}

function segmentEquals(bytes, segment, ascii) {
  if (segment.end - segment.start !== ascii.length) return false;
  for (let index = 0; index < ascii.length; index++) {
    if (bytes[segment.start + index] !== ascii.charCodeAt(index)) return false;
  }
  return true;
}

/**
 * Strictly parse Wrangler 4.131.1 `{ "type": "oauth", "token": "..." }`
 * bytes without materializing the token as an immutable string.
 * The returned Buffer belongs to the caller and must be zeroed.
 */
export function parseWranglerOAuthTokenJson(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 2 || bytes.length > MAX_TOKEN_JSON_BYTES) {
    throw tokenJsonFailure();
  }
  let token = null;
  let succeeded = false;
  try {
    let index = skipWhitespace(bytes, 0);
    if (bytes[index++] !== 0x7b) throw tokenJsonFailure();
    let sawType = false;
    let sawToken = false;
    let memberCount = 0;

    for (;;) {
      index = skipWhitespace(bytes, index);
      if (bytes[index] === 0x7d) {
        index++;
        break;
      }
      if (memberCount > 0) {
        if (bytes[index++] !== 0x2c) throw tokenJsonFailure();
        index = skipWhitespace(bytes, index);
      }
      const key = readSimpleJsonString(bytes, index);
      index = skipWhitespace(bytes, key.next);
      if (bytes[index++] !== 0x3a) throw tokenJsonFailure();
      index = skipWhitespace(bytes, index);
      const value = readSimpleJsonString(bytes, index);
      index = value.next;
      memberCount++;

      if (segmentEquals(bytes, key, "type")) {
        if (sawType || !segmentEquals(bytes, value, "oauth")) throw tokenJsonFailure();
        sawType = true;
      } else if (segmentEquals(bytes, key, "token")) {
        if (sawToken) throw tokenJsonFailure();
        const length = value.end - value.start;
        if (length < MIN_TOKEN_BYTES || length > MAX_TOKEN_BYTES) throw tokenJsonFailure();
        // Small Buffer.from copies may share Node's pooled ArrayBuffer with the
        // captured stdout. Use an unpooled allocation so wiping either buffer
        // cannot leave the other token bytes reachable through its `.buffer`.
        token = Buffer.allocUnsafeSlow(length);
        bytes.copy(token, 0, value.start, value.end);
        sawToken = true;
      } else {
        throw tokenJsonFailure();
      }
      if (memberCount > 2) throw tokenJsonFailure();
    }

    index = skipWhitespace(bytes, index);
    if (index !== bytes.length || !sawType || !sawToken || memberCount !== 2 || !token) {
      throw tokenJsonFailure();
    }
    succeeded = true;
    return token;
  } finally {
    if (!succeeded && token) token.fill(0);
  }
}

/** Capture only the exact profile's short-lived OAuth token JSON. */
export function captureCloudflareOAuthToken({ profile, accountId = null, ...options } = {}) {
  const exactProfile = cleanProfileName(profile);
  const selectedAccount = cleanAccountId(accountId, { required: false });
  const result = runWrangler([
    CLOUDFLARE_OAUTH_WRANGLER_PACKAGE,
    "auth", "token", "--json",
    "--profile", exactProfile,
  ], {
    ...options,
    accountId: selectedAccount,
    capturesToken: true,
    timeoutMs: options.tokenTimeoutMs ?? 120_000,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: MAX_TOKEN_JSON_BYTES,
  });
  try {
    if (!processSucceeded(result) || !Buffer.isBuffer(result.stdout)) {
      throw oauthError(
        "CLOUDFLARE_OAUTH_REAUTH_REQUIRED",
        "token",
        "this install's Cloudflare OAuth profile must be authorized again",
      );
    }
    return parseWranglerOAuthTokenJson(result.stdout);
  } finally {
    wipeProcessOutput(result);
  }
}

function assertTokenBuffer(token) {
  if (!Buffer.isBuffer(token) || token.length < MIN_TOKEN_BYTES || token.length > MAX_TOKEN_BYTES) {
    throw oauthError(
      "CLOUDFLARE_OAUTH_TOKEN_INVALID",
      "request",
      "the in-memory Cloudflare OAuth token is invalid",
    );
  }
}

async function readBoundedResponse(response, token, subdomainRequest = false) {
  if (!response || typeof response.status !== "number" ||
      typeof response.arrayBuffer !== "function") {
    throw oauthError(
      "CLOUDFLARE_OAUTH_RESPONSE_INVALID",
      "request",
      "Cloudflare returned an invalid response",
    );
  }
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > MAX_API_RESPONSE_BYTES) {
    throw oauthError(
      "CLOUDFLARE_OAUTH_RESPONSE_INVALID",
      "request",
      "Cloudflare returned an oversized response",
    );
  }
  let bytes;
  try {
    bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_API_RESPONSE_BYTES) {
      throw oauthError(
        "CLOUDFLARE_OAUTH_RESPONSE_INVALID",
        "request",
        "Cloudflare returned an oversized response",
      );
    }
    let body;
    try {
      body = JSON.parse(bytes.toString("utf8"));
    } catch {
      // Authorization status is authoritative even without a JSON envelope.
      if (response.status !== 401 && response.status !== 403) {
        throw oauthError(
          "CLOUDFLARE_OAUTH_RESPONSE_INVALID",
          "request",
          "Cloudflare returned invalid JSON",
        );
      }
    }
    const refusal = (error) => {
      if (!subdomainRequest) return error;
      error.status = response.status;
      error.cloudflareErrorCodes = Object.freeze(Array.isArray(body?.errors)
        ? body.errors.map(entry => entry?.code).filter(Number.isInteger) : []);
      error.providerMessage = maskedSubdomainMessage(Array.isArray(body?.errors)
        ? body.errors.map(entry => entry?.message || "").join("; ") : "Cloudflare returned no message", [token]);
      return error;
    };
    if (response.status === 401) {
      throw refusal(oauthError(
        "CLOUDFLARE_OAUTH_REAUTH_REQUIRED",
        "request",
        "this install's Cloudflare OAuth profile must be authorized again",
      ));
    }
    if (response.status === 403) {
      throw refusal(oauthError(
        "CLOUDFLARE_OAUTH_SCOPE_MISSING",
        "request",
        "the Cloudflare OAuth approval is missing a required install permission",
      ));
    }
    if (response.status < 200 || response.status >= 300 ||
        body?.success !== true || !Array.isArray(body.errors) || body.errors.length !== 0 ||
        !Object.hasOwn(body, "result")) {
      const refused = oauthError(
        "CLOUDFLARE_OAUTH_REQUEST_FAILED",
        "request",
        "Cloudflare refused the read-only OAuth preflight request",
      );
      // Other surfaces retain numeric codes only. The subdomain boundary
      // additionally carries a masked message in memory for reservation help.
      refused.cloudflareErrorCodes = Object.freeze(Array.isArray(body?.errors)
        ? body.errors.map((entry) => entry?.code).filter(Number.isInteger)
        : []);
      throw refusal(refused);
    }
    return body;
  } finally {
    if (bytes) bytes.fill(0);
  }
}

async function cloudflareGet(path, token, {
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = 30_000,
  signal,
  method = "GET",
  body,
} = {}) {
  assertTokenBuffer(token);
  if (typeof fetchImpl !== "function") {
    throw oauthError(
      "CLOUDFLARE_OAUTH_FETCH_UNAVAILABLE",
      "request",
      "the Cloudflare request client is unavailable",
    );
  }
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw oauthError(
      "CLOUDFLARE_OAUTH_REQUEST_INVALID",
      "request",
      "the Cloudflare API request path is invalid",
    );
  }
  const url = new URL(`${CLOUDFLARE_API_PREFIX}${path}`, CLOUDFLARE_API_ORIGIN);
  if (url.origin !== CLOUDFLARE_API_ORIGIN || !url.pathname.startsWith(`${CLOUDFLARE_API_PREFIX}/`)) {
    throw oauthError(
      "CLOUDFLARE_OAUTH_REQUEST_INVALID",
      "request",
      "the Cloudflare API request target is invalid",
    );
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const response = await fetchImpl(url, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        Authorization: `Bearer ${token.toString("utf8")}`,
      },
      signal: requestSignal,
    });
    return await readBoundedResponse(response, token, path.endsWith("/workers/subdomain"));
  } catch (error) {
    if (error instanceof CloudflareOAuthSessionError) throw error;
    if (controller.signal.aborted) {
      throw oauthError(
        "CLOUDFLARE_OAUTH_REQUEST_TIMEOUT",
        "request",
        "the read-only Cloudflare OAuth preflight timed out",
      );
    }
    throw oauthError(
      "CLOUDFLARE_OAUTH_REQUEST_FAILED",
      "request",
      "the read-only Cloudflare OAuth preflight could not reach Cloudflare",
    );
  } finally {
    clearTimeout(timeout);
  }
}

function normalizeAccount(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_LIST_INVALID",
      "accounts",
      "Cloudflare returned an invalid account list",
    );
  }
  let id;
  try {
    id = cleanAccountId(value.id);
  } catch {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_LIST_INVALID",
      "accounts",
      "Cloudflare returned an invalid account list",
    );
  }
  if (typeof value.name !== "string" || value.name !== value.name.trim() ||
      value.name.length < 1 || value.name.length > 256 || /[\u0000-\u001f\u007f]/.test(value.name)) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_LIST_INVALID",
      "accounts",
      "Cloudflare returned an invalid account list",
    );
  }
  return Object.freeze({ id, name: value.name });
}

function annotatePreflightFailure(error, accountId, requiredSurface) {
  if (error instanceof CloudflareOAuthSessionError) {
    // The account id and failed product surface are non-secret decision data.
    // Subdomain failures may carry masked provider detail, never a raw body.
    error.selectedAccountId = accountId;
    error.requiredSurface = requiredSurface;
  }
  return error;
}

function validateResultInfo(value, requestedPage, resultCount) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid");
  const integers = ["page", "count", "total_count", "total_pages"];
  if (integers.some((key) => !Number.isInteger(value[key]) || value[key] < 0)) throw new Error("invalid");
  if (value.page !== requestedPage || value.count !== resultCount ||
      value.total_pages > MAX_ACCOUNT_PAGES || value.total_count < resultCount ||
      (value.total_pages === 0 && (requestedPage !== 1 || resultCount !== 0 || value.total_count !== 0)) ||
      (value.total_pages > 0 && requestedPage > value.total_pages)) {
    throw new Error("invalid");
  }
  return { totalCount: value.total_count, totalPages: value.total_pages };
}

/** List every account visible to the exact OAuth profile, with strict paging. */
export async function listCloudflareOAuthAccounts(token, options = {}) {
  const accounts = [];
  const seen = new Set();
  let expectedTotal = null;
  let expectedPages = null;

  for (let page = 1; page <= (expectedPages ?? 1); page++) {
    const body = await cloudflareGet(
      `/accounts?page=${page}&per_page=${ACCOUNTS_PER_PAGE}`,
      token,
      options,
    );
    if (!Array.isArray(body.result)) {
      throw oauthError(
        "CLOUDFLARE_ACCOUNT_LIST_INVALID",
        "accounts",
        "Cloudflare returned an invalid account list",
      );
    }
    let pageInfo;
    try {
      pageInfo = validateResultInfo(body.result_info, page, body.result.length);
    } catch {
      throw oauthError(
        "CLOUDFLARE_ACCOUNT_LIST_INVALID",
        "accounts",
        "Cloudflare returned invalid account pagination",
      );
    }
    if (expectedTotal === null) {
      expectedTotal = pageInfo.totalCount;
      expectedPages = pageInfo.totalPages;
    } else if (pageInfo.totalCount !== expectedTotal || pageInfo.totalPages !== expectedPages) {
      throw oauthError(
        "CLOUDFLARE_ACCOUNT_LIST_INVALID",
        "accounts",
        "Cloudflare changed the account list during selection",
      );
    }
    for (const raw of body.result) {
      const account = normalizeAccount(raw);
      if (seen.has(account.id)) {
        throw oauthError(
          "CLOUDFLARE_ACCOUNT_LIST_INVALID",
          "accounts",
          "Cloudflare returned a duplicate account identity",
        );
      }
      seen.add(account.id);
      accounts.push(account);
    }
  }
  if (accounts.length !== expectedTotal) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_LIST_INVALID",
      "accounts",
      "Cloudflare returned an incomplete account list",
    );
  }
  return Object.freeze(accounts);
}

/**
 * Select by exact account id. Names are display-only because two memberships
 * may use the same name. A bound update never prompts for a different account.
 */
export async function selectCloudflareOAuthAccount(accounts, {
  expectedAccountId = null,
  prompt,
  installerSession = null,
} = {}) {
  if (!Array.isArray(accounts)) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_LIST_INVALID",
      "accounts",
      "Cloudflare returned an invalid account list",
    );
  }
  if (installerSession) {
    await verifiedInstallerSession(installerSession);
    if (accounts.some(a => !/^[a-f0-9]{32}$/.test(a?.id || "")) ||
        (expectedAccountId !== null && !/^[a-f0-9]{32}$/.test(expectedAccountId))) throw installerPause("INSTALLER_ACCOUNT_INVALID");
  }
  let normalized = Object.freeze(accounts.map(normalizeAccount));
  const expected = cleanAccountId(expectedAccountId, { required: false });
  if (expected) {
    const match = normalized.find((account) => account.id === expected);
    if (!match) {
      throw oauthError(
        "CLOUDFLARE_ACCOUNT_BINDING_MISMATCH",
        "account_selection",
        "this OAuth profile cannot reach the Cloudflare account bound to this Brain",
      );
    }
    if (!installerSession) return match;
    normalized = Object.freeze([match]);
  }
  if (normalized.length === 0) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_NONE",
      "account_selection",
      "this Cloudflare login has no account available for installation",
    );
  }
  if (normalized.length === 1 && !installerSession) return normalized[0];
  if (typeof prompt !== "function") {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_SELECTION_REQUIRED",
      "account_selection",
      "choose the exact Cloudflare account for this Brain before setup continues",
    );
  }
  const answer = await prompt(Object.freeze({
    kind: "cloudflare_account",
    answer: "account_id",
    accounts: normalized,
  }));
  const chosenId = typeof answer === "string" ? (installerSession ? answer : answer.trim().toLowerCase()) : "";
  if (!chosenId) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_SELECTION_CANCELLED",
      "account_selection",
      "Cloudflare account selection was cancelled before any resource change",
    );
  }
  const chosen = ACCOUNT_ID_PATTERN.test(chosenId)
    ? normalized.find((account) => account.id === chosenId)
    : null;
  if (!chosen) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_SELECTION_INVALID",
      "account_selection",
      "the selected Cloudflare account is not visible to this OAuth profile",
    );
  }
  return chosen;
}

/** Prove exact-account access; only explicit setup may reserve a missing address. */
export async function preflightCloudflareOAuthAccount(token, account, options = {}) {
  const selected = normalizeAccount(account);
  let reached;
  try {
    const accountBody = await cloudflareGet(`/accounts/${selected.id}`, token, options);
    reached = normalizeAccount(accountBody.result);
  } catch (error) {
    throw annotatePreflightFailure(error, selected.id, "account");
  }
  if (reached.id !== selected.id) {
    throw oauthError(
      "CLOUDFLARE_ACCOUNT_BINDING_MISMATCH",
      "preflight",
      "Cloudflare did not confirm the exact selected account",
    );
  }
  // Recovery verifies its pinned Worker/DB after this exact-account proof.
  if (options.preflightMode === "passkey-recovery") return Object.freeze({
    status: "ready", account: reached, checks: Object.freeze(["account"]),
  });
  // Legacy callers review the dashboard before the product checks. Fresh
  // installer sessions need the verified subdomain for their plan check.
  await options.beforeProductPreflight?.(reached);
  const checks = ["account"];
  let workersSubdomain = null;
  const workersSubdomainRequired = options.workersSubdomainRequired !== false;
  const setupPreflight = options.registrationContext === "setup" ||
    ["device", "callback"].includes(options.approvalMode);
  const productChecks = [...PREFLIGHT_PATHS];
  if (options.r2Required === true) productChecks.push({ name: "r2", suffix: "/r2/buckets" });
  if (options.registrationContext === "setup") {
    // The subdomain check reads first and can register a missing address.
    // All other required reads must finish before it reaches a write.
    productChecks.splice(productChecks.indexOf(SUBDOMAIN_PREFLIGHT), 1);
    productChecks.push(SUBDOMAIN_PREFLIGHT);
  }
  for (const check of productChecks) {
    if (check.name === "workers_subdomain") {
      // A saved address or custom domain needs no account address lookup.
      if (!workersSubdomainRequired) continue;
      try {
        workersSubdomain = await ensureWorkersDevSubdomain({
          accountId: selected.id,
          request: async (path, requestOptions = {}) => (await cloudflareGet(path, token, { ...options, ...requestOptions })).result,
          registrationContext: options.registrationContext,
          generateLabel: options.generateSubdomainLabel,
          writeLine: options.writeLine,
          secrets: [token],
        });
      } catch (error) {
        if (error?.code === "CLOUDFLARE_WORKERS_SUBDOMAIN_UNREGISTERED") {
          throw oauthError(error.code, "preflight", error.message);
        }
        if (error?.code === "CLOUDFLARE_OAUTH_RESPONSE_INVALID" && !(error instanceof CloudflareOAuthSessionError)) {
          const invalid = oauthError(error.code, "preflight", error.message);
          if (error.reservationAttempted === true) invalid.reservationAttempted = true;
          error = invalid;
        }
        throw annotatePreflightFailure(error, selected.id, check.name);
      }
    } else {
      try {
        const body = await cloudflareGet(`/accounts/${selected.id}${check.suffix}`, token, options);
        // R2 lists buckets inside an object. The four other product lists are arrays.
        if (setupPreflight && check.name !== "r2" && !Array.isArray(body.result)) {
          throw oauthError("CLOUDFLARE_OAUTH_RESPONSE_INVALID", "preflight", "Cloudflare returned an invalid product list");
        }
      } catch (error) {
        throw annotatePreflightFailure(error, selected.id, check.name);
      }
    }
    checks.push(check.name);
  }
  return Object.freeze({
    status: "ready",
    account: reached,
    checks: Object.freeze(checks),
    ...(workersSubdomain !== null ? { workersSubdomain } : {}),
    ...(!workersSubdomainRequired ? { workersSubdomainSkipped: true } : {}),
  });
}

/** Inspect grants through pinned Wrangler, never by reading its credential files. */
export function readCloudflareOAuthGrantedScopes({ profile, ...options } = {}) {
  const result = runWrangler([
    CLOUDFLARE_OAUTH_WRANGLER_PACKAGE, "whoami", "--json", "--profile", cleanProfileName(profile),
  ], { ...options, stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_TOKEN_JSON_BYTES,
    timeoutMs: options.tokenTimeoutMs ?? 120_000 });
  try {
    if (!processSucceeded(result) || !Buffer.isBuffer(result.stdout) || result.stdout.length > MAX_TOKEN_JSON_BYTES) return null;
    const info = JSON.parse(result.stdout.toString("utf8"));
    if (info.loggedIn !== true || info.authType !== "OAuth Token" ||
        !Array.isArray(info.tokenPermissions) || info.tokenPermissions.length > 100 ||
        info.tokenPermissions.some(scope => typeof scope !== "string" || !/^[a-z0-9_]+(?::[a-z]+)?$/.test(scope))) return null;
    return Object.freeze([...info.tokenPermissions]);
  } catch { return null; } finally { wipeProcessOutput(result); }
}

/**
 * Establish an exact-account session and zero the access token after `action`.
 * `reauthorize` is true for first setup/recovery and false for routine update;
 * both paths require the same named profile and OS keyring.
 */
export async function withCloudflareOAuthSession({
  installIdentity = null,
  profile: savedProfile = null,
  expectedAccountId = null,
  reauthorize = false,
  readOnlyExistingProfile = false,
  prompt,
  action,
  ...options
} = {}) {
  if (options.installerSession) {
    await verifiedInstallerSession(options.installerSession);
    if (expectedAccountId !== null && !/^[a-f0-9]{32}$/.test(expectedAccountId)) throw installerPause("INSTALLER_ACCOUNT_INVALID");
  }
  const profile = requestedProfile({ profile: savedProfile, installIdentity });
  const boundAccountId = cleanAccountId(expectedAccountId, { required: false });
  if (!reauthorize && !readOnlyExistingProfile) {
    enableCloudflareOAuthKeyring(options);
  }

  async function authenticatedAccounts(signal) {
    const token = captureCloudflareOAuthToken({ profile, accountId: boundAccountId, ...options });
    try {
      const accounts = await listCloudflareOAuthAccounts(token, { ...options, signal });
      return { token, accounts };
    } catch (error) {
      token.fill(0);
      throw annotatePreflightFailure(error, boundAccountId, "accounts");
    }
  }

  async function signIn() {
    if (!options.installerSession) {
      await createCloudflareOAuthProfile({ profile, ...options });
      return authenticatedAccounts(options.signal);
    }
    return runSetupCloudflareSignIn({
      session: options.installerSession,
      binding: options.installerBinding,
      discard: ({ token }) => token.fill(0),
      attempt: async signal => {
        try {
          await createCloudflareOAuthProfile({ profile, ...options, installerCallbackSignal: signal });
        } catch (error) { return { reason: error.setupReason }; }
        if (signal.aborted) return { reason: "cancelled" };
        const value = await authenticatedAccounts(signal);
        if (!value.accounts.length || boundAccountId && !value.accounts.some(account => account.id === boundAccountId)) {
          value.token.fill(0);
          return { reason: "wrong-account" };
        }
        return { value };
      },
    });
  }

  let needsSignIn = reauthorize;
  for (;;) {
    const { token, accounts } = await (needsSignIn ? signIn() : authenticatedAccounts(options.signal));
    try {
      let account;
      try {
        account = await selectCloudflareOAuthAccount(accounts, {
          expectedAccountId: boundAccountId,
          prompt,
          installerSession: options.installerSession,
        });
      } catch (error) {
        if (!options.installerSession || error?.code !== "INSTALLER_CLOUDFLARE_SWITCH") throw error;
        needsSignIn = true;
        continue;
      }
      let preflight;
      try {
        preflight = await preflightCloudflareOAuthAccount(token, account, options);
        if (options.installerSession && options.registrationContext === "setup" && options.reviewSetupPlan) {
          // Keep account switching inside the sign-in loop. Only the status
          // travels with the receipt, never the short-lived credential.
          const { workersPlan, workersPlanCleanup } = await options.reviewSetupPlan(preflight, token);
          preflight = Object.freeze({
            ...preflight, workersPlan, ...(workersPlanCleanup ? { workersPlanCleanup } : {}),
          });
        }
      } catch (error) {
        if (options.installerSession && error?.code === "INSTALLER_CLOUDFLARE_SWITCH") {
          needsSignIn = true;
          continue;
        }
        // Re-Allow helps only when the current shipped list can request the
        // missing grant. Old profiles keep their grant until one fresh Allow.
        if (!needsSignIn && error?.requiredSurface === "workers_subdomain" &&
          [401, 403].includes(error.status) &&
          (options.scopes ?? CLOUDFLARE_OAUTH_SCOPES).includes("workers_scripts:write")) {
          const grants = readCloudflareOAuthGrantedScopes({ ...options, profile });
          if (grants !== null) error.grantedScopes = grants;
        }
        throw error;
      }
      const safeSession = Object.freeze({ profile, account: preflight.account, preflight });
      if (typeof action !== "function") return safeSession;
      return await action({ ...safeSession, token });
    } finally {
      token.fill(0);
    }
  }
}

/** Bounded fixed-origin control-plane transport; never targets a Brain URL. */
export async function cloudflareOAuthRequest(path, token, options = {}) {
  return (await cloudflareGet(path, token, options)).result;
}
