/**
 * One process-scoped verified helper for Windows DPAPI operations.
 *
 * The pinned signed package image is preferred before any compiler discovery.
 * Only missing or hash-mismatched bytes permit compilation in a private ACL
 * directory. Both paths pass exact identity and SHA-256 to the bridge before
 * credential input. Cleanup never removes the packaged image.
 */

import { LOCAL_CHECK_MS, runLocalCheck, LocalCheckTimeout, guardLocalRetry } from "./local-check.mjs";
import { inspectWindowsDpapiSignedHelper } from "./windows-dpapi-signed.mjs";

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WINDOWS_DPAPI_SOURCE = fileURLToPath(new URL("./windows-dpapi.cs", import.meta.url));
const WINDOWS_RUNTIME_ENV = Object.freeze([
  "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "USERNAME", "USERDOMAIN", "ComSpec",
]);

let activeSession = null;
let exitHookInstalled = false;
let exitCleanupAttempted = false;
let sessionMetrics = freshMetrics();

// Smart App Control (and other Code Integrity policy) can refuse to start the
// freshly compiled, unsigned helper. Field evidence: the refusal is
// intermittent, a refused FILE stays refused on every later launch, and a new
// compile in a new folder usually runs. Three total launches bound the extra
// compile work while making a lone refusal invisible to the owner.
export const WINDOWS_DPAPI_LAUNCH_ATTEMPTS = 3;
// libuv reports the Code Integrity refusal as UNKNOWN (-4094); access and
// permission refusals are the other ways Windows declines to start an image.
const LAUNCH_REFUSAL_CODES = new Set(["UNKNOWN", "EACCES", "EPERM"]);
const LAUNCH_REFUSED_MESSAGE =
  "Windows refused to run the temporary DPAPI helper, even after compiling a fresh copy. " +
  "This is most likely Smart App Control blocking the unsigned helper. " +
  "Nothing was changed; re-running the command usually works.";

function freshMetrics() {
  return { signed_helper_count: 0, fallback_reason: null, compile_count: 0, helper_invocations: 0, launch_refusals: 0, max_launch_attempts: 0 };
}

function staged(stage, message) {
  const error = new Error(message);
  error.stage = stage;
  error.code = `WINDOWS_DPAPI_${stage.toUpperCase()}`;
  return error;
}

function sameFile(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

function wipeResult(result) {
  if (Buffer.isBuffer(result?.stdout)) result.stdout.fill(0);
  if (Buffer.isBuffer(result?.stderr)) result.stderr.fill(0);
}

function runtime(environment = process.env) {
  const systemRoot = environment.SystemRoot || environment.SYSTEMROOT || environment.WINDIR;
  const temporaryRoot = environment.TEMP || environment.TMP;
  const username = environment.USERNAME;
  if (!isAbsolute(systemRoot || "") || !isAbsolute(temporaryRoot || "") ||
      typeof username !== "string" || !username.trim()) {
    throw staged("runtime_discovery", "Windows DPAPI runtime is unavailable");
  }
  const compilerCandidates = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const compiler = compilerCandidates.find((candidate) => {
    try {
      const identity = lstatSync(candidate);
      // Windows services .NET Framework binaries through the component store,
      // so the fixed SystemRoot compiler may legitimately have multiple hard
      // links. Hard-link refusal still applies to our packaged source and every
      // generated helper artifact below. For this OS-owned input, require the
      // exact constructed path, a regular non-link file, and a bounded size.
      return identity.isFile() && !identity.isSymbolicLink() &&
        identity.size >= 1 && identity.size <= 16 * 1024 * 1024 &&
        // The JavaScript resolver still resolves linked ancestors while
        // retaining a legitimate Windows 8.3 spelling. The native resolver
        // expands that spelling and can falsely reject the fixed OS path.
        resolve(realpathSync(candidate)).toLowerCase() === resolve(candidate).toLowerCase();
    } catch {
      return false;
    }
  });
  if (!compiler) throw staged("runtime_discovery", "Windows C# compiler is unavailable");

  const env = { SystemRoot: systemRoot };
  for (const name of WINDOWS_RUNTIME_ENV) {
    if (typeof environment[name] === "string" && environment[name]) env[name] = environment[name];
  }
  return Object.freeze({
    compiler,
    env: Object.freeze(env),
    icacls: join(systemRoot, "System32", "icacls.exe"),
    identity: environment.USERDOMAIN ? `${environment.USERDOMAIN}\\${username}` : username,
    temporaryRoot: realpathSync.native(temporaryRoot),
  });
}

function assertFixedSource(path = WINDOWS_DPAPI_SOURCE) {
  if (!isAbsolute(path) || basename(path).toLowerCase() !== "windows-dpapi.cs") {
    throw staged("source_validation", "invalid DPAPI source path");
  }
  const identity = lstatSync(path);
  if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1 ||
      identity.size < 1 || identity.size > 64 * 1024 ||
      // The JavaScript resolver retains a legitimate Windows 8.3 spelling but
      // still resolves a linked ancestor. The native resolver expands 8.3
      // names and would falsely reject a package installed through one.
      resolve(realpathSync(path)).toLowerCase() !== resolve(path).toLowerCase()) {
    throw staged("source_validation", "invalid DPAPI source file");
  }
}

function privateDirectory(details, run) {
  const directory = mkdtempSync(join(details.temporaryRoot, "brain-dpapi-"));
  const result = runLocalCheck(run, details.icacls, [
    directory,
    "/inheritance:r",
    "/grant:r", `${details.identity}:(OI)(CI)F`,
  ], {
    encoding: null,
    env: details.env,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: LOCAL_CHECK_MS,
    windowsHide: true,
  }, { beforeRetry: guardLocalRetry(directory) });
  const passed = result?.status === 0 && !result?.error;
  wipeResult(result);
  if (!passed) {
    try { rmdirSync(directory); } catch {}
    if (result?.error instanceof LocalCheckTimeout) throw staged("timeout", result.error.message);
    throw staged("build_acl", "Windows could not restrict the DPAPI build directory");
  }
  return directory;
}

function compile(details, directory, source, run) {
  const helper = join(directory, "windows-dpapi-helper.exe");
  const revalidate = guardLocalRetry(directory);
  const result = runLocalCheck(run, details.compiler, [
    "/nologo", "/target:exe", "/optimize+", `/out:${helper}`,
    "/reference:System.Security.dll", source,
  ], {
    encoding: null,
    env: details.env,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: LOCAL_CHECK_MS,
    windowsHide: true,
  }, { beforeRetry() {
    revalidate();
    assertFixedSource(source);
    // Do not overwrite an incomplete or unrecognized compiler artifact.
    if (readdirSync(directory).length) throw staged("timeout", "DPAPI compilation timed out");
  } });
  const passed = result?.status === 0 && !result?.error;
  wipeResult(result);
  if (result?.error instanceof LocalCheckTimeout) throw staged("timeout", result.error.message);
  if (!passed) throw staged("compile", "Windows could not compile the DPAPI helper");
  const identity = lstatSync(helper);
  if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1 ||
      identity.size < 1 || identity.size > 4 * 1024 * 1024) {
    throw staged("compile", "Windows produced an invalid DPAPI helper");
  }
  const bytes = readFileSync(helper);
  try {
    return Object.freeze({
      path: helper,
      identity,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  } finally {
    bytes.fill(0);
  }
}

function capturedArtifacts(directory) {
  return Object.freeze(readdirSync(directory).map((name) => {
    const path = join(directory, name);
    const identity = lstatSync(path);
    if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) {
      throw staged("compile", "Windows produced an unexpected DPAPI build artifact");
    }
    return Object.freeze({ path, identity });
  }));
}

function cleanupOnce(session, options = {}) {
  const removeFile = options.unlink ?? unlinkSync;
  const removeDirectory = options.rmdir ?? rmdirSync;
  for (const artifact of session.artifacts) {
    let current;
    try { current = lstatSync(artifact.path); } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    if (!sameFile(current, artifact.identity) || !current.isFile() ||
        current.isSymbolicLink() || current.nlink !== 1) {
      throw staged("cleanup_identity", "DPAPI cleanup identity changed");
    }
    removeFile(artifact.path);
  }
  const directoryIdentity = lstatSync(session.directory);
  if (!sameFile(directoryIdentity, session.directoryIdentity) ||
      !directoryIdentity.isDirectory() || directoryIdentity.isSymbolicLink() ||
      readdirSync(session.directory).length !== 0) {
    throw staged("cleanup_identity", "DPAPI build directory identity changed");
  }
  removeDirectory(session.directory);
}

function synchronousPause(milliseconds) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  } catch { /* process exit may not permit waiting */ }
}

export function disposeWindowsDpapiSession({ attempts = 5, pause = synchronousPause, unlink, rmdir } = {}) {
  const session = activeSession;
  if (session?.public?.kind === "signed") {
    activeSession = null;
    return Object.freeze({ status: "clean", attempts: 0 });
  }
  if (!session) return Object.freeze({ status: "clean", attempts: 0 });
  let error = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      cleanupOnce(session, { unlink, rmdir });
      activeSession = null;
      return Object.freeze({ status: "clean", attempts: attempt });
    } catch (caught) {
      error = caught;
      if (attempt < attempts) pause(100 * attempt);
    }
  }
  return Object.freeze({
    status: "cleanup_deferred",
    attempts,
    issue_code: error?.code === "WINDOWS_DPAPI_CLEANUP_IDENTITY"
      ? error.code
      : "WINDOWS_DPAPI_CLEANUP_DEFERRED",
  });
}

export function finalizeWindowsDpapiSession({ report, ...disposeOptions } = {}) {
  const result = disposeWindowsDpapiSession(disposeOptions);
  if (result.status === "cleanup_deferred") {
    const line = `BRAIN_DPAPI_HYGIENE:cleanup_deferred issue_code=${result.issue_code}\n`;
    try {
      if (report) report(line);
      else writeSync(2, Buffer.from(line, "ascii"));
    } catch { /* reporting hygiene must not change crypto or credential-write success */ }
  }
  return result;
}

function cleanupAtProcessExit() {
  if (exitCleanupAttempted) return;
  exitCleanupAttempted = true;
  finalizeWindowsDpapiSession();
}

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("beforeExit", cleanupAtProcessExit);
  process.once("exit", cleanupAtProcessExit);
}

export function resetWindowsDpapiSessionMetrics() {
  if (activeSession) {
    throw staged("metrics", "Windows DPAPI metrics cannot reset while a helper session is active");
  }
  sessionMetrics = freshMetrics();
}

export function recordWindowsDpapiHelperInvocation() {
  if (!activeSession?.public) {
    throw staged("metrics", "Windows DPAPI helper invocation has no active session");
  }
  sessionMetrics.helper_invocations += 1;
}

export function readWindowsDpapiSessionMetrics() {
  return Object.freeze({ ...sessionMetrics });
}

export function prepareWindowsDpapiSession(options = {}) {
  if (activeSession?.public) return activeSession.public;
  if (activeSession) {
    const cleanup = disposeWindowsDpapiSession();
    if (cleanup.status !== "clean") {
      throw staged("cleanup_deferred", "the prior DPAPI helper cleanup is still deferred");
    }
  }
  const signed = inspectWindowsDpapiSignedHelper(options.signedHelperPath);
  if (!signed.reason) {
    activeSession = { public: Object.freeze({
      helper: signed.path, sha256: signed.sha256, size: signed.identity.size,
      dev: String(signed.identity.dev), ino: String(signed.identity.ino), kind: "signed",
    }) };
    sessionMetrics.signed_helper_count += 1;
    installExitHook();
    return activeSession.public;
  }
  sessionMetrics.fallback_reason = signed.reason;
  // Only absent or hash-mismatched package bytes authorize unsigned fallback.
  // Never include a path, credential, or native error in this diagnostic.
  const line = `BRAIN_DPAPI_FALLBACK:${signed.reason}\n`;
  try {
    if (options.report) options.report(line);
    else writeSync(2, Buffer.from(line, "ascii"));
  } catch { /* diagnostics must not change the credential result */ }
  const run = options.spawnSync ?? spawnSync;
  const source = options.sourcePath ?? WINDOWS_DPAPI_SOURCE;
  assertFixedSource(source);
  const details = runtime(options.environment ?? process.env);
  let directory = null;
  try {
    directory = privateDirectory(details, run);
    const helper = compile(details, directory, source, run);
    const session = {
      directory,
      directoryIdentity: lstatSync(directory),
      artifacts: capturedArtifacts(directory),
      public: Object.freeze({
        kind: "compiled",
        helper: helper.path,
        sha256: helper.sha256,
        size: helper.identity.size,
        dev: String(helper.identity.dev),
        ino: String(helper.identity.ino),
      }),
    };
    activeSession = session;
    sessionMetrics.compile_count += 1;
    installExitHook();
    return session.public;
  } catch (error) {
    if (directory) {
      try {
        const artifacts = capturedArtifacts(directory);
        activeSession = {
          directory,
          directoryIdentity: lstatSync(directory),
          artifacts,
          public: null,
        };
        installExitHook();
        disposeWindowsDpapiSession();
      } catch { /* no safe captured identity was available to remove */ }
    }
    throw error;
  }
}

// The helper has its own 60s watchdog. Both that exact bridge report and
// the outer watchdog consume the same one retry. A fresh bridge revalidates
// the pinned image before accepting input. Launch refusals remain separate.
export function runDpapiBridgeCheck(run, command, args, options) {
  return runLocalCheck((program, argv, settings) => {
    const result = run(program, argv, settings);
    if (result?.status === 1 && !result.error && !result.signal && !outputLength(result.stdout) &&
        String(result.stderr) === "BRAIN_DPAPI_STAGE:timeout\n") {
      return {...result, error: new LocalCheckTimeout()};
    }
    return result;
  }, command, args, {timeout: 90_000, ...options});
}

function outputLength(value) {
  if (Buffer.isBuffer(value)) return value.length;
  return value === undefined || value === null ? 0 : String(value).length;
}

/**
 * True only when a bridge result proves the helper never produced a DPAPI
 * answer because Windows would not start it: a launch-class spawn error, or
 * the bridge's own launch stage, with no output at all. A helper that ran and
 * failed reports its protect or unprotect stage instead, and a wrong-user
 * decrypt or corrupt ciphertext must never be retried as if it were transient.
 */
export function isWindowsDpapiLaunchRefusal(result) {
  if (!result || (result.status === 0 && !result.error)) return false;
  if (outputLength(result.stdout) !== 0) return false;
  if (LAUNCH_REFUSAL_CODES.has(String(result.error?.code || ""))) return true;
  const stderr = Buffer.isBuffer(result.stderr)
    ? result.stderr.toString("ascii")
    : String(result.stderr || "");
  return /(?:^|\n)BRAIN_DPAPI_STAGE:launch(?:\r?\n|$)/.test(stderr);
}

function recordLaunchAttempts(attempts) {
  sessionMetrics.max_launch_attempts = Math.max(sessionMetrics.max_launch_attempts, attempts);
}

/**
 * The one shared launch retry for every DPAPI caller (admin key and Google
 * credential record). `invoke(session)` runs the bridge against that session's
 * captured helper and returns the raw child result for the caller to judge.
 *
 * Only an unsigned fallback launch refusal replaces the helper. A signed-image refusal
 * fails closed without compiling. The unsigned helper is disposed through the
 * normal captured-identity cleanup, and the next prepare compiles a new helper
 * into a new random private folder with the same compiler discovery, ACL, and
 * hard-link checks. This loop does not retry preparation or compilation.
 */
export function runWithWindowsDpapiHelper(invoke, {
  prepare = prepareWindowsDpapiSession,
  dispose = disposeWindowsDpapiSession,
  attempts = WINDOWS_DPAPI_LAUNCH_ATTEMPTS,
} = {}) {
  for (let attempt = 1; ; attempt++) {
    const session = prepare();
    const result = invoke(session);
    if (!isWindowsDpapiLaunchRefusal(result)) {
      recordLaunchAttempts(attempt);
      return result;
    }
    wipeResult(result);
    sessionMetrics.launch_refusals += 1;
    // Never launch that exact file again. If its removal is deferred, the
    // session still holds it, so a retry would only reuse the refused file.
    const cleanup = dispose();
    if (session.kind === "signed" || attempt >= attempts || cleanup?.status !== "clean") {
      recordLaunchAttempts(attempt);
      const error = staged("launch_refused", session.kind === "signed"
        ? "Windows refused to run the signed DPAPI helper. Check Windows application control policy before retrying."
        : LAUNCH_REFUSED_MESSAGE);
      error.attempts = attempt;
      throw error;
    }
  }
}
