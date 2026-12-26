/** A separate current-user console owns only the Windows sign-in ceremony. */
import { spawnSync } from "node:child_process";
import { win32 } from "node:path";
import { updateStopWords } from "./owner-commands.mjs";
import { fileURLToPath } from "node:url";

export const WINDOWS_SIGNIN_EXIT = Object.freeze({
  keyring: 20, workdir: 21, unfinished: 22, unavailable: 23, noConsole: 24,
});

const literal = value => `'${String(value).replaceAll("'", "''")}'`;
// Start-Process joins ArgumentList into one Windows command line. Quote for
// Node's argv parser, then encode that whole line as a PowerShell literal.
const argument = value => `"${String(value).replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/u, "$1$1")}"`;

export function launchWindowsCloudflareSignIn({
  profile, workingDirectory, environment, processRunner, nodePath = process.execPath,
  timeoutMs = 13 * 60_000,
} = {}) {
  if (!processRunner && (environment?.BRAIN_TEST_CHAIN === "1" || process.env.BRAIN_TEST_CHAIN === "1")) {
    throw new Error("BRAIN_TEST_CHAIN refused a real sign-in window without an injected process runner");
  }
  const systemRoot = environment?.SystemRoot || environment?.SYSTEMROOT || environment?.WINDIR;
  const helper = fileURLToPath(new URL("./windows-update-signin-cli.mjs", import.meta.url));
  if (!/^financial-brain-[a-f0-9]{24}$/u.test(profile || "") ||
      !win32.isAbsolute(systemRoot || "") ||
      [systemRoot, workingDirectory, nodePath, helper].some(value =>
        typeof value !== "string" || !value || /[\0\r\n]/u.test(value))) {
    return { status: WINDOWS_SIGNIN_EXIT.unavailable };
  }
  const argv = [helper, profile].map(argument).join(" ");
  // Start-Process -Wait includes descendants such as the browser. Retain
  // the helper's handle for Windows PowerShell exit-code readback and wait
  // only for that process. The caller still verifies the exact profile.
  const script = `$ErrorActionPreference = 'Stop'
try {
  $child = Start-Process -FilePath ${literal(nodePath)} -ArgumentList ${literal(argv)} -WorkingDirectory ${literal(workingDirectory)} -WindowStyle Normal -PassThru
  $null = $child.Handle
  $child.WaitForExit()
  if ($null -eq $child.ExitCode) { exit ${WINDOWS_SIGNIN_EXIT.unavailable} }
  exit $child.ExitCode
} catch { exit ${WINDOWS_SIGNIN_EXIT.unavailable} }`;
  const run = processRunner ?? spawnSync;
  try {
    // Start-Process creates a new console. Inheriting the updater's redirected
    // handles, windowsHide:false alone, or detached:true cannot establish one.
    // No sign-in URL or credential output flows back to the assistant process.
    return run(win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ], { env: environment, cwd: workingDirectory, shell: false, stdio: "ignore",
      windowsHide: true, timeout: timeoutMs });
  } catch {
    return { status: WINDOWS_SIGNIN_EXIT.unavailable };
  }
}

export function windowsUpdatePlatform(options = {}) {
  return options.platform ?? options.oauthOptions?.platformName ?? process.platform;
}

/** Fixed owner copy never turns a stopped background task into CLI homework. */
export function windowsUpdateStopMessage(error) {
  const codes = [error?.code, error?.supportCode];
  const is = (...names) => names.some(name => codes.includes(name));
  if (is("MIGRATION_STILL_APPLYING")) return updateStopWords(true);
  const reason = is("CLOUDFLARE_KEYRING_UNAVAILABLE", "AUTH_EXPIRED", "CLOUDFLARE_OAUTH_REAUTH_REQUIRED", "AUTH_REQUIRED")
    ? "Cloudflare sign-in did not finish."
    : is("NETWORK_UNREACHABLE") ? "This computer could not reach your Brain."
      : is("UPDATE_BRAIN_BUSY") ? "Your Brain is busy with other work."
        : "Your update did not finish.";
  return `${reason} Say "Help with my Brain" in this chat.`;
}
