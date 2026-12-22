import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { win32 as path } from "node:path";

// Wrangler 4.131.1 passes its absolute --prefix unquoted through cmd.exe.
// Use the same per-user destination and pinned binding with a literal prefix.
export function prepareWindowsWranglerKeyring(env, { run = spawnSync, timeout = 120_000 } = {}) {
  const started = Date.now();
  const home = env.USERPROFILE || env.HOME;
  const legacy = home && path.join(home, ".wrangler");
  const roaming = env.APPDATA || (home && path.join(home, "AppData", "Roaming"));
  const configHome = env.XDG_CONFIG_HOME || (roaming && path.join(roaming, "xdg.config"));
  // Match Wrangler's existing legacy-directory precedence so its credential
  // location and the native binding lookup stay together.
  const config = legacy && statSync(legacy, { throwIfNoEntry: false })?.isDirectory()
    ? legacy : configHome && path.join(configHome, ".wrangler");
  if (!config || !path.isAbsolute(config) || !/\s/.test(config)) return;

  const cwd = path.join(config, "native", "keyring");
  const binding = "./node_modules/@napi-rs/keyring";
  if (existsSync(path.join(cwd, binding, "index.js"))) {
    // Reserve a third of the existing budget for the following enable step.
    const probe = runLocalCheck(run, process.execPath, ["-e", `require(${JSON.stringify(binding)})`], {
      cwd, env, stdio: "ignore", timeout: Math.min(Math.floor(timeout / 3) || 1, LOCAL_CHECK_MS), windowsHide: true,
    });
    if (probe.error?.code === "ETIMEDOUT") return probe;
    if (probe.status === 0 && !probe.error && !probe.signal) return;
  }
  mkdirSync(cwd, { recursive: true });
  // Every shell argument is fixed. The profile path travels in cwd, and npm
  // receives the same allowlisted environment as Wrangler.
  const install = run("npm", ["install", "@napi-rs/keyring@1.3.0", "--prefix", ".",
    "--global=false", "--include=optional", "--no-save", "--no-audit", "--no-fund",
    "--no-package-lock", "--ignore-scripts"], {
    cwd, env, stdio: ["ignore", "inherit", "inherit"], shell: true,
    timeout: Math.max(1, timeout - (Date.now() - started)),
  });
  if (install.status !== 0 || install.error || install.signal) return install;
  // The subsequent pinned Wrangler command must load the binding and enable
  // protected storage before Brain proceeds to browser sign-in.
}
