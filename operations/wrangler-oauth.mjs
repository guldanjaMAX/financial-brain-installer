/**
 * Use the client's own `wrangler login` session instead of a pasted API token.
 *
 * The token ceremony is the single most expensive step of an install. It sends
 * a non-technical owner to a page whose templates produce incompatible
 * credentials, omits D1 (the brain's whole database) from the one template we
 * tell them to pick, cannot be submitted at all on an account with no zones,
 * and ends in a 64-character paste into a hidden prompt that REFUSES to run
 * unless stdin is a real terminal. That last point is why an install cannot be
 * driven from an agent session, which is how every install is actually run.
 *
 * `wrangler login` replaces all of it with one browser click. Its OAuth access
 * token is a normal Bearer credential for api.cloudflare.com, verified against
 * the live API on 2026-09-02, so nothing downstream has to change: the same
 * cf() call works with it.
 *
 * The trade is scope. An OAuth session is account-wide user authority, where
 * the documented token is four permissions. It expires in about an hour, the
 * client holds it in their own account, and `wrangler logout` revokes it. The
 * scoped token stays supported for anyone who wants the narrower grant.
 */

import { setupProxyEnvironment } from "./setup-proxy-environment.mjs";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { renderCommandWithEnvironment } from "./command-display.mjs";
import { REVIEWED_WRANGLER_SPEC } from "./wrangler-runtime-contract.mjs";

// This parser keeps compatibility with the legacy default-profile TOML layout,
// but every refresh runs through the same patched runtime as current named
// profiles. A cached older npx package can therefore never be selected here.
export const WRANGLER_SPEC = REVIEWED_WRANGLER_SPEC;

/*
 * The named-profile flow runs `wrangler auth keyring enable`, which Wrangler
 * persists globally in preferences.json. Wrangler 4.131.1 then routes the
 * default profile through its encrypted store too: the first read moves
 * default.toml into default.enc and deletes the plaintext, so this parser
 * finds nothing and "sign in again" loops. CLOUDFLARE_AUTH_USE_KEYRING=false
 * is checked before that preference and selects the plaintext store without
 * touching the preference or the keyring, so named profiles keep theirs.
 * Only the legacy default-profile path uses this; named profiles force "true".
 */
export const LEGACY_WRANGLER_KEYRING_OPT_OUT = Object.freeze({ CLOUDFLARE_AUTH_USE_KEYRING: "false" });

/** The copyable sign-in that writes the legacy plaintext session this parser reads. */
export function legacyWranglerLoginCommand({ platformName = process.platform } = {}) {
  return renderCommandWithEnvironment(LEGACY_WRANGLER_KEYRING_OPT_OUT, `npx ${WRANGLER_SPEC} login`, {
    platformName,
  });
}

const REFRESH_ENV_ALLOWLIST = Object.freeze(["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR",
  "LANG", "LC_ALL"]);

/**
 * The refresh child's whole environment. The keyring opt-out is set after the
 * allowlist so a parent value in either direction can never reach Wrangler.
 */
export function legacyWranglerRefreshEnvironment(source = process.env) {
  const env = Object.fromEntries(REFRESH_ENV_ALLOWLIST
    .filter((key) => typeof source?.[key] === "string").map((key) => [key, source[key]]));
  return { ...env, ...setupProxyEnvironment(source), ...LEGACY_WRANGLER_KEYRING_OPT_OUT };
}

/** Every place wrangler is known to keep its config, newest layout first. */
export function wranglerConfigCandidates(env = process.env, platform = process.platform) {
  const { join } = platform === "win32" ? win32 : posix;
  const home = env.HOME || env.USERPROFILE || homedir();
  const rel = join(".wrangler", "config", "default.toml");
  const out = [];
  if (platform === "win32") {
    if (env.APPDATA) {
      out.push(join(env.APPDATA, "xdg.config", rel));
      out.push(join(env.APPDATA, rel));
    }
    if (env.LOCALAPPDATA) out.push(join(env.LOCALAPPDATA, rel));
  }
  if (env.XDG_CONFIG_HOME) out.push(join(env.XDG_CONFIG_HOME, rel));
  // macOS wrangler writes here, not to ~/.config, so it must be searched before it.
  if (platform === "darwin") out.push(join(home, "Library", "Preferences", rel));
  out.push(join(home, ".config", rel));
  out.push(join(home, rel));
  return out;
}

/** The config file wrangler is actually using, or null. */
export function findWranglerConfig(options = {}) {
  const exists = options.existsSync ?? existsSync;
  for (const path of wranglerConfigCandidates(options.env, options.platform)) {
    if (exists(path)) return path;
  }
  return null;
}

/**
 * Read the session without judging it. Values are returned, never logged: a
 * token that reaches a terminal has reached a screen recording.
 */
export function parseWranglerSession(text) {
  const value = (key) => {
    const match = new RegExp(`${key}\\s*=\\s*"([^"]*)"`).exec(String(text || ""));
    return match ? match[1] : null;
  };
  const expires = value("expiration_time");
  return Object.freeze({
    token: value("oauth_token") || null,
    expiresAt: expires ? Date.parse(expires) : null,
  });
}

/**
 * Refresh through wrangler itself rather than reimplementing the OAuth
 * exchange. CLOUDFLARE_API_TOKEN must be cleared for the child: wrangler
 * prefers it when set and would authenticate as the wrong identity, which is
 * the exact failure that makes an operator's token silently provision into
 * their own account instead of the client's.
 */
export function refreshWranglerSession(options = {}) {
  if (!options.run && (
    options.env?.BRAIN_TEST_CHAIN === "1" || process.env.BRAIN_TEST_CHAIN === "1"
  )) {
    throw new Error(
      "BRAIN_TEST_CHAIN refused real Wrangler session refresh without an injected process runner",
    );
  }
  const run = options.run ?? spawnSync;
  const env = legacyWranglerRefreshEnvironment(options.env ?? process.env);
  const platformName = options.platform ?? process.platform;
  const makeDirectory = options.mkdtempSync ?? mkdtempSync;
  const setMode = options.chmodSync ?? chmodSync;
  const inspect = options.lstatSync ?? lstatSync;
  const remove = options.rmSync ?? rmSync;
  let workingDirectory = null;
  let createdStat = null;
  try {
    // Wrangler writes `.wrangler/cache` and loads dotenv files relative to its
    // cwd. A fresh private directory prevents a planted file in the shared temp
    // root from becoming child configuration, while the explicit null-device
    // argument disables Wrangler's default dotenv search as a second boundary.
    workingDirectory = makeDirectory(join(
      options.tmpDirectory ?? tmpdir(),
      "financial-brain-wrangler-refresh-",
    ));
    setMode(workingDirectory, 0o700);
    createdStat = inspect(workingDirectory);
    if (!createdStat.isDirectory() || createdStat.isSymbolicLink() ||
        (platformName !== "win32" && (createdStat.mode & 0o077) !== 0)) {
      return false;
    }
    const result = run("npx", [
      WRANGLER_SPEC,
      "whoami",
      `--env-file=${platformName === "win32" ? "NUL" : "/dev/null"}`,
    ], {
      cwd: workingDirectory,
      encoding: "utf8",
      timeout: options.timeoutMs ?? 120_000,
      env,
      shell: platformName === "win32",
    });
    return result?.status === 0;
  } catch {
    return false;
  } finally {
    if (workingDirectory && createdStat) {
      try {
        const current = inspect(workingDirectory);
        if (current.isDirectory() && !current.isSymbolicLink() &&
            current.dev === createdStat.dev && current.ino === createdStat.ino) {
          remove(workingDirectory, { recursive: true, force: true });
        }
      } catch {
        // Refresh availability remains the result. A replaced path is left
        // untouched instead of being removed as if it were still ours.
      }
    }
  }
}

/**
 * The client's wrangler token, refreshed if it is close to expiry.
 *
 * Returns null for every "not available" case rather than throwing, because
 * this is one credential source among several and a missing wrangler session
 * is an ordinary state, not an error.
 */
export function readWranglerOAuthToken(options = {}) {
  const path = findWranglerConfig(options);
  if (!path) return null;
  const read = options.readFileSync ?? readFileSync;
  let session;
  try {
    session = parseWranglerSession(read(path, "utf8"));
  } catch {
    return null;
  }
  if (!session.token) return null;

  // Wrangler's access tokens last about an hour. Refresh with a margin rather
  // than at the boundary: an install step that starts valid and expires
  // mid-provision is far worse than one that refreshes first.
  const now = options.now ?? Date.now();
  const marginMs = options.marginMs ?? 5 * 60_000;
  const stale = session.expiresAt === null || session.expiresAt - now < marginMs;
  if (!stale) return session.token;

  if (!(options.refresh ?? refreshWranglerSession)(options)) return null;
  try {
    const after = parseWranglerSession(read(path, "utf8"));
    if (!after.token) return null;
    const goodNow = after.expiresAt === null || after.expiresAt - (options.now ?? Date.now()) > 0;
    return goodNow ? after.token : null;
  } catch {
    return null;
  }
}
