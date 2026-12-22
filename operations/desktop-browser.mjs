import { LOCAL_CHECK_MS } from "./local-check.mjs";
import { spawn } from "node:child_process";
import { win32 } from "node:path";
import { windowsFileChildEnvironment } from "./current-user-file.mjs";

const OPEN_URI = [
  "$start = New-Object Diagnostics.ProcessStartInfo",
  "$start.FileName = $value",
  "$start.UseShellExecute = $true",
  "[void][Diagnostics.Process]::Start($start)",
].join("; ");

// Exclude this clipboard item from Windows clipboard history and cloud sync.
const COPY_LINK = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$data = New-Object Windows.Forms.DataObject",
  "$data.SetText($value, [Windows.Forms.TextDataFormat]::UnicodeText)",
  "$marker = [IO.MemoryStream]::new([byte[]]@(0))",
  "$data.SetData('ExcludeClipboardContentFromMonitorProcessing', $false, $marker)",
  "[Windows.Forms.Clipboard]::SetDataObject($data, $true, 5, 100)",
].join("; ");

function windowsProtocolCommand(environment, script) {
  const env = windowsFileChildEnvironment(environment);
  if (!/^[a-z]:[\\/]/i.test(env.SystemRoot ?? "")) return null;
  return {
    command: win32.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command",
      "$ErrorActionPreference = 'Stop'; try { $value = [Console]::In.ReadToEnd(); " +
      "if (!$value) { exit 1 }; " + script + " } catch { exit 1 }"],
    env,
  };
}

function validUri(uri, schemes) {
  return typeof uri === "string" && !/[\x00-\x20\x7f"]/.test(uri) &&
    URL.canParse(uri) && schemes.includes(new URL(uri).protocol);
}

function dispatch({ command, args, env }, { input, spawnChild = spawn, timeoutMs = LOCAL_CHECK_MS } = {}) {
  return new Promise(resolve => {
    let child;
    let timer;
    const finish = success => {
      clearTimeout(timer);
      resolve(success);
    };
    try {
      child = spawnChild(command, args, {
        // DETACHED_PROCESS can make Windows PowerShell exit 0 without reading
        // stdin or running the command, even with a valid inherited pipe.
        detached: input === undefined, env, shell: false, windowsHide: true,
        stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"],
      });
      // Child errors may carry launch arguments. Only return a boolean.
      child.once("error", () => finish(false));
      child.once("exit", code => finish(code === 0));
      timer = setTimeout(() => {
        child.kill();
        finish(false);
      }, timeoutMs);
      if (input !== undefined) {
        child.stdin.on("error", () => finish(false));
        child.stdin.end(input);
      }
      child.unref();
    } catch {
      finish(false);
    }
  });
}

/** Report whether the OS accepted the hand-off. Only the browser can prove navigation. */
export async function openBrowser(uri, { platform = process.platform, environment = process.env, ...options } = {}) {
  if (!validUri(uri, ["https:", "http:", "mailto:"])) return false;
  if (platform === "win32") {
    const launch = windowsProtocolCommand(environment, OPEN_URI);
    // ShellExecute dispatches to the registered protocol handler. The URL travels
    // over stdin as data and never becomes part of PowerShell code or its argv.
    return launch ? dispatch(launch, { ...options, input: uri }) : false;
  }
  const env = { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
  for (const name of ["HOME", "USER", "LOGNAME", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY",
    "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "DESKTOP_SESSION"]) {
    if (typeof environment[name] === "string" && environment[name]) env[name] = environment[name];
  }
  const command = platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  return dispatch({ command, args: [uri], env }, options);
}

export async function copyWindowsSignInLink(uri, { platform = process.platform, environment = process.env, ...options } = {}) {
  if (platform !== "win32" || !validUri(uri, ["https:"])) return false;
  const copy = windowsProtocolCommand(environment, COPY_LINK);
  return copy ? dispatch(copy, { ...options, input: uri }) : false;
}

// Start only after the loopback listener is ready. If the OS refuses the
// hand-off or the first wait expires, keep this exact request alive for one
// bounded clipboard retry. Closing the listener ends the recovery as well.
export function startSignInHandoff(url, {
  open, timeoutMs, launch = openBrowser, copy = copyWindowsSignInLink, write = console.log, onFailure,
}) {
  // This is the authorization request, never a token or callback code. Show it
  // before OS dispatch: an accepted or hung launcher cannot prove navigation.
  write(`Sign in here: ${url}`);
  let active = true;
  let attemptedFallback = false;
  let timer;
  const arm = (wait, expire) => {
    timer = setTimeout(expire, wait);
    timer.unref();
  };
  async function recover(timedOut) {
    if (!active || attemptedFallback) return;
    attemptedFallback = true;
    clearTimeout(timer);
    const copied = await Promise.resolve().then(() => copy(url)).catch(() => false);
    if (!active) return;
    if (!copied) {
      onFailure(timedOut);
      return;
    }
    write(timedOut
      ? "Sign-in is still waiting. Paste the sign-in link copied to your clipboard into your browser now."
      : "The browser could not open automatically. Paste the sign-in link copied to your clipboard into your browser now.");
    arm(Math.min(timeoutMs, 120_000), () => onFailure(true));
  }
  arm(timeoutMs, () => open ? void recover(true) : onFailure(true));
  if (open) {
    void (async () => {
      let accepted = false;
      try { accepted = await launch(url); } catch { /* Launch failures carry no details. */ }
      if (!accepted) await recover(false);
    })();
  }
  return () => {
    active = false;
    clearTimeout(timer);
  };
}
