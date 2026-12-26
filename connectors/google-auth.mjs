import { LOCAL_CHECK_MS, runLocalCheck, LocalCheckTimeout } from "../operations/local-check.mjs";
import { installerChildEnvironment, verifiedInstallerSession, installerPause } from "../operations/installer-session.mjs";
/**
 * A release can carry the Financial Brain Desktop app's public client ID.
 * Owners can also use a Desktop app from their own Google Cloud project.
 * The refresh token stays on the owner's computer and never reaches the company.
 * Company sign-ins require the macOS Keychain or Windows DPAPI protection.
 *
 * External Testing refresh tokens for these scopes expire after seven days.
 * Desktop sign-in uses the system browser, PKCE and a loopback callback.
 */

import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync,
  fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { join, dirname, basename } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { TextDecoder } from "node:util";
import { restrictWindowsFileToCurrentUser } from "../operations/current-user-file.mjs";
import { startSignInHandoff } from "../operations/desktop-browser.mjs";
import { helpProviderReceipt } from "../worker/src/lib/help-provider-diagnostics.js";
import {
  disposeWindowsDpapiSession, prepareWindowsDpapiSession, recordWindowsDpapiHelperInvocation,
  runDpapiBridgeCheck,
  runWithWindowsDpapiHelper,
} from "../operations/windows-dpapi-session.mjs";

export const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

export const SCOPES = {
  drive: "https://www.googleapis.com/auth/drive.readonly",
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
  calendar: "https://www.googleapis.com/auth/calendar.events.readonly",
};

/**
 * A predictable local callback for the installed-app flow. Google Desktop OAuth
 * clients allow loopback redirects automatically; there is no redirect-URI
 * field to add manually in the Cloud console.
 */
export const DEFAULT_PORT = 47811;
export const redirectUri = (port = DEFAULT_PORT) => `http://127.0.0.1:${port}`;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const CHILD_ENV_BASICS = Object.freeze(["HOME", "USER", "LOGNAME", "TMPDIR"]);
const BROWSER_ENV_BASICS = Object.freeze([
  "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "DESKTOP_SESSION",
]);

/**
 * Return only the OS/session variables Google auth helper children need. In
 * particular, no credential inherited by the desktop process reaches browser,
 * Keychain, Expect, ACL, or DPAPI helpers.
 */
export function googleAuthChildEnvironment(
  environment = process.env,
  { platform = process.platform, browser = false } = {},
) {
  const clean = platform === "win32"
    ? {}
    : { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" };
  for (const name of CHILD_ENV_BASICS) {
    const value = environment?.[name];
    if (typeof value === "string" && value) clean[name] = value;
  }
  if (platform === "win32") {
    const systemRoot = environment?.SystemRoot || environment?.SYSTEMROOT || environment?.WINDIR;
    if (typeof systemRoot === "string" && systemRoot) clean.SystemRoot = systemRoot;
    // CurrentUser DPAPI needs the loaded profile's runtime locators. This is a
    // fixed allowlist, so API keys and other inherited credentials stay out.
    for (const name of [
      "TEMP", "TMP", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
      "APPDATA", "LOCALAPPDATA", "USERNAME", "USERDOMAIN", "ComSpec",
    ]) {
      const value = environment?.[name];
      if (typeof value === "string" && value) clean[name] = value;
    }
  }
  if (browser) {
    for (const name of BROWSER_ENV_BASICS) {
      const value = environment?.[name];
      if (typeof value === "string" && value) clean[name] = value;
    }
  }
  Object.assign(clean, installerChildEnvironment(environment));
  return clean;
}

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** PKCE. Required for installed apps, and it costs nothing to do properly. */
export function pkce() {
  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export function readDesktopOAuthClient(path, read = readFileSync) {
  if (typeof path !== "string" || !path.trim()) {
    throw new Error("--client-json needs the path to the Google Desktop OAuth client download.");
  }
  try {
    const { installed } = JSON.parse(read(path, "utf8").replace(/^\uFEFF/, ""));
    const { client_id: clientId, client_secret: clientSecret } = installed;
    if (typeof clientId === "string" && /^[a-z0-9-]+\.apps\.googleusercontent\.com$/i.test(clientId) &&
        typeof clientSecret === "string" && /^\S+$/.test(clientSecret)) {
      return { clientId, clientSecret };
    }
  } catch {
    // File and JSON errors can include the download name or credential text.
  }
  throw new Error("Could not read a Google Desktop OAuth client ID and secret. Select the JSON download for the Desktop app client.");
}

export const GOOGLE_COMPANY_CLIENT_FILE = new URL("./google-company-client.json", import.meta.url);
export const GOOGLE_COMPANY_CLIENT_REFUSAL = "The Financial Brain Google app configuration could not be read. Use your own Google app or reinstall Financial Brain.";

// The release file supplies the active ID so rehearsal builds can use their own project.
export function parseGoogleCompanyClient(config) {
  const keys = ["schema", "app_name", "client_id", "client_secret", "review_state"];
  if (!config || Object.keys(config).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(config, key)) ||
      config.schema !== 1 || config.app_name !== "Financial Brain" ||
      !["in_review", "verified"].includes(config.review_state) ||
      typeof config.client_id !== "string" || typeof config.client_secret !== "string" ||
      (config.client_id !== "" && !/^[0-9]{1,30}-[0-9a-z]{8,80}\.apps\.googleusercontent\.com$/.test(config.client_id)) ||
      (config.client_secret !== "" && (!config.client_id || !/^GOCSPX-[A-Za-z0-9_-]{10,100}$/.test(config.client_secret)))) {
    throw new Error(GOOGLE_COMPANY_CLIENT_REFUSAL);
  }
  return config.client_id ? { clientId: config.client_id, clientSecret: config.client_secret || null } : null;
}

export function loadGoogleCompanyClient(read = readFileSync) {
  try {
    return parseGoogleCompanyClient(JSON.parse(read(GOOGLE_COMPANY_CLIENT_FILE, "utf8")));
  } catch {
    // File and parser errors can contain credential material.
    throw new Error(GOOGLE_COMPANY_CLIENT_REFUSAL);
  }
}

export function buildAuthUrl({ clientId, scopes, challenge, state, port = DEFAULT_PORT }) {
  const u = new URL(AUTH_URL);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirectUri(port));
  u.searchParams.set("response_type", "code");
  u.searchParams.set("scope", scopes.join(" "));
  // offline + consent is what actually produces a refresh token. Without
  // prompt=consent, a re-authorisation returns an access token and NO refresh
  // token, and the next unattended run fails with nothing to refresh from.
  u.searchParams.set("access_type", "offline");
  u.searchParams.set("prompt", "consent");
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("state", state);
  return u.toString();
}

const escapePageText = (value) => String(value).replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const PAGE = (title, body, code = "") =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
  `<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapePageText(title)}</title>` +
  `<style>*{box-sizing:border-box}html{color-scheme:light}body{margin:0;background:#faf9f6;color:#1a1a1a;font:16px/1.55 system-ui,sans-serif}` +
  `main{max-width:40rem;margin:0 auto;padding:48px 16px;overflow-wrap:anywhere}h1{font-size:1.5rem;line-height:1.2;margin:0 0 16px}` +
  `p{margin:0}.code{font-size:0.875rem;color:#5c6472;margin-top:16px}</style></head>` +
  `<body><main><h1>${escapePageText(title)}</h1><p>${escapePageText(body)}</p>` +
  `${code ? `<p class="code">Code: ${escapePageText(code)}</p>` : ""}</main></body></html>`;

/**
 * Run the consent flow. Returns { refresh_token, access_token, expires_at, scope }.
 *
 * Blocks until the browser redirects back, the user cancels, or it times out.
 */
export async function authorize(options = {}) {
  return options.installerSession ? authorizeInstaller(options) : authorizeOrdinary(options);
}

// Provider text is untrusted and can include private details. Only fixed copy leaves this boundary.
function googleSignInFailure(reason) {
  if (reason === 'admin_policy_enforced') return {
    code: 'google_admin_approval_required',
    message: 'Your Google Workspace administrator needs to approve this app. Return to Financial Brain Setup and open the help note for your installer. Repeating sign-in will not change this policy.'
  };
  if (reason === 'org_internal') return {
    code: 'google_organization_required',
    message: 'This Google app is limited to an organization. Return to Financial Brain Setup and ask your installer to check the approved app and account.'
  };
  if (reason === 'access_denied') return {
    code: 'google_access_denied',
    message: 'Google access was cancelled or denied. Return to Financial Brain Setup to review the account and permissions with your installer.'
  };
  return { code: 'google_sign_in_failed', message: 'Google sign-in did not finish. Return to Financial Brain Setup and open the help note for your installer.' };
}

async function authorizeInstaller({ clientId, clientSecret, scopes, port = DEFAULT_PORT, timeoutMs = 300_000, open = true,
  installerSession, installerBinding, deferInstallerFinish, createServerImpl = createServer, fetchImpl = fetch,
} = {}) {
  if (!clientId) throw new Error("clientId is required");
  if (!scopes?.length) throw new Error("at least one scope is required");

  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(16));
  const url = buildAuthUrl({ clientId, scopes, challenge, state, port });

  const session = await verifiedInstallerSession(installerSession);
  if (session && open !== true) throw installerPause("INSTALLER_BROWSER_REQUIRED");
  const operation = session ? await session.openProvider({operation: randomBytes(16).toString("hex"), provider: "google", binding: installerBinding?.digest, mode: "browser"}) : null;
  let timer, server, navigation = Promise.resolve();
  try {
  const code = await new Promise((resolve, reject) => {
    server = createServerImpl((req, res) => {
      const got = new URL(req.url, redirectUri(port));
      if (got.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      const err = got.searchParams.get("error");
      const returnedState = got.searchParams.get("state");
      const finish = (status, page) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(page);
        server.close();
      };
      if (err) {
        const failure = googleSignInFailure(err);
        finish(400, PAGE('Google is not connected', failure.message, failure.code));
        reject(Object.assign(new Error(failure.message), { code: failure.code }));
        return;
      }
      // A mismatched state means this redirect did not come from the request we
      // made. Refusing it is the entire point of sending one.
      if (returnedState !== state) {
        finish(400, PAGE("Not connected", "The response did not match the request. Nothing was connected. Go back to Financial Brain Setup if you started there, or return to Claude to try again.", "state_mismatch"));
        reject(new Error("state mismatch: the redirect did not come from this authorisation request"));
        return;
      }
      const c = got.searchParams.get("code");
      if (!c) {
        finish(400, PAGE("Not connected", "Google did not send a sign-in confirmation. Nothing was connected. Go back to Financial Brain Setup if you started there, or return to Claude to try again.", "missing_code"));
        reject(new Error("no authorisation code in the redirect"));
        return;
      }
      // The callback has a code. The exchange and protected store write still have to succeed.
      finish(200, PAGE("Google sign-in received", session
        ? "You can close this tab and return to Financial Brain Setup. Setup is checking the connection."
        : "Go back to Financial Brain Setup if you started there. Otherwise, return to Claude to check the connection. You can close this tab."));
      resolve(c);
    });

    server.on("error", (e) =>
      reject(
        new Error(
          e.code === "EADDRINUSE"
            ? `port ${port} is already in use, so the sign-in cannot complete. Close whatever is using it, or pass --port with a different value.`
            : e.message
        )
      )
    );

    // Bound to loopback only. Nothing on the network can reach it.
    server.listen(port, "127.0.0.1", () => {
      const browserFailed = () => {
        server.close();
        reject(new Error("Could not open a browser. Run Google connect again from a desktop session with a default browser."));
      };
      if (operation) {
        navigation = operation.navigate(url);
        navigation.catch(browserFailed);
      } else if (open && !openBrowser(url, { onError: browserFailed })) browserFailed();
    });

    timer = setTimeout(() => {
      server.close();
      reject(Object.assign(new Error("timed out waiting for the browser to complete sign-in"), { code: "callback_timeout" }));
    }, timeoutMs).unref();
  });

  await navigation;
  const result = await exchangeInstallerCode({ clientId, clientSecret, code, verifier, port, fetchImpl });
  if (operation) {
    if (!scopes.every(scope => String(result.scope || "").split(" ").includes(scope))) throw installerPause("INSTALLER_GOOGLE_SCOPES_MISSING");
    if (deferInstallerFinish) deferInstallerFinish(operation);
    else await operation.finish("verified", "provider_verified");
  }
  return result;
  } catch (error) {
    if (operation) {
      try {await operation.finish("failed", "provider_failed");} catch {}
      throw installerPause("INSTALLER_GOOGLE_UNFINISHED");
    }
    throw error;
  } finally {clearTimeout(timer);server?.close();}
}

async function exchangeInstallerCode({ clientId, clientSecret, code, verifier, port = DEFAULT_PORT, fetchImpl = fetch,
  timeoutSignal = ms => AbortSignal.timeout(ms) }) {
  const body = new URLSearchParams({
    client_id: clientId,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: redirectUri(port),
  });
  if (clientSecret) body.set("client_secret", clientSecret);

  const signal = timeoutSignal(30_000);
  let res, json;
  try {
    res = await fetchImpl(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body, signal,
    });
    json = await res.json();
  } catch {
    const timedOut = signal.aborted;
    throw Object.assign(new Error(timedOut
      ? 'Google took too long to finish connecting. Keep Setup open and return to Setup for help before trying sign-in again.'
      : 'The Google connection was interrupted. Keep Setup open and return to Setup for help before trying sign-in again.'),
      { code: timedOut ? 'google_exchange_timeout' : 'google_exchange_interrupted' });
  }
  if (!res.ok) throw new Error(`token exchange failed (${res.status})`);
  if (!json.refresh_token) {
    throw new Error(
      "Google did not return a refresh token. Without one this connection stops working in an hour. " +
        "Revoke the app at myaccount.google.com/permissions and connect again."
    );
  }
  return {
    refresh_token: json.refresh_token,
    access_token: json.access_token,
    expires_at: Date.now() + (json.expires_in || 3600) * 1000,
    scope: json.scope,
  };
}

async function authorizeOrdinary({
  clientId, clientSecret, scopes, port = DEFAULT_PORT, timeoutMs = 300_000, open = true,
  openImpl, copyLink, log,
} = {}) {
  if (!clientId) throw new Error("clientId is required");
  if (!scopes?.length) throw new Error("at least one scope is required");

  const { verifier, challenge } = pkce();
  const state = b64url(randomBytes(16));
  const url = buildAuthUrl({ clientId, scopes, challenge, state, port });

  const code = await new Promise((resolve, reject) => {
    let stopHandoff;
    const server = createServer((req, res) => {
      const got = new URL(req.url, redirectUri(port));
      if (got.pathname !== "/") {
        res.writeHead(404).end();
        return;
      }
      const err = got.searchParams.get("error");
      const returnedState = got.searchParams.get("state");
      const finish = (status, page) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(page);
        stopHandoff?.();
        server.close();
      };
      if (err) {
        finish(400, err === "access_denied"
          ? PAGE("Not connected", "You chose Cancel on Google's page. Nothing was connected. Go back to Claude to try again.")
          : PAGE("Not connected", "Google could not connect. Nothing was connected. Go back to Claude to try again.", "provider_failure"));
        reject(new Error(err === "access_denied" ? "Google sign-in was cancelled or denied" : "Google sign-in failed. Check your app audience and permissions."));
        return;
      }
      // A mismatched state means this redirect did not come from the request we
      // made. Refusing it is the entire point of sending one.
      if (returnedState !== state) {
        finish(400, PAGE("Not connected", "The response did not match the request. Nothing was connected. Go back to Claude to try again.", "state_mismatch"));
        reject(new Error("state mismatch: the redirect did not come from this authorisation request"));
        return;
      }
      const c = got.searchParams.get("code");
      if (!c) {
        finish(400, PAGE("Not connected", "Google did not send a sign-in confirmation. Nothing was connected. Go back to Claude to try again.", "missing_code"));
        reject(new Error("no authorisation code in the redirect"));
        return;
      }
      // The callback has a code. The exchange and protected store write still have to succeed.
      finish(200, PAGE("Google sign-in received", "You can close this window and go back to Claude to check the connection."));
      resolve(c);
    });

    server.on("error", (e) => {
      stopHandoff?.();
      reject(
        new Error(
          e.code === "EADDRINUSE"
            ? `port ${port} is already in use, so the sign-in cannot complete. Close whatever is using it, or pass --port with a different value.`
            : e.message
        )
      );
    });

    // Bound to loopback only. Nothing on the network can reach it.
    server.listen(port, "127.0.0.1", () => {
      stopHandoff = startSignInHandoff(url, {
        open, timeoutMs, launch: openImpl, copy: copyLink, write: log,
        onFailure: (timedOut) => {
          stopHandoff();
          server.close();
          reject(timedOut
            ? Object.assign(new Error("timed out waiting for the browser to complete sign-in"), { code: "callback_timeout" })
            : Object.assign(new Error("Could not open the sign-in page. Run Google connect again from a desktop session with a default browser."), { code: "browser_unavailable" }));
        },
      });
    });
  });

  return exchangeCode({ clientId, clientSecret, code, verifier, port });
}

export async function exchangeCode({ clientId, clientSecret, code, verifier, port = DEFAULT_PORT, fetchImpl = fetch }) {
  const body = new URLSearchParams({
    client_id: clientId,
    code,
    code_verifier: verifier,
    grant_type: "authorization_code",
    redirect_uri: redirectUri(port),
  });
  if (clientSecret) body.set("client_secret", clientSecret);

  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`token exchange failed (${res.status})`);
  if (!json.refresh_token) {
    throw new Error(
      "Google did not return a refresh token. Without one this connection stops working in an hour. " +
        "Revoke the app at myaccount.google.com/permissions and connect again."
    );
  }
  return {
    refresh_token: json.refresh_token,
    access_token: json.access_token,
    expires_at: Date.now() + (json.expires_in || 3600) * 1000,
    scope: json.scope,
  };
}

/**
 * Which Google account actually granted this token.
 *
 * The consent screen is the only place the account gets chosen, and a person
 * with a personal and a work Google account picks the wrong one silently —
 * then loads someone else's mailbox into the brain. Echoing the address back
 * right after consent is the cheapest possible tripwire.
 *
 * The generic userinfo endpoint is NOT used, deliberately: it requires an
 * identity scope (openid/email) this product never requests, and widening the
 * consent screen for an echo would be backwards. Every granted scope already
 * carries its own identity read — Drive answers /drive/v3/about?fields=user,
 * Gmail answers users/me/profile — so the echo works with exactly what was
 * consented to. calendar.events.readonly alone carries no identity read, and
 * the echo says nothing rather than asking for more.
 *
 * Fail-soft on purpose: this runs immediately after a connect that just
 * succeeded, and a hiccup here must never turn that success into a failure.
 * Nothing read here is stored.
 */
export async function fetchConnectedAccountEmail(accessToken, scopeNames = [], fetchImpl = fetch) {
  const names = Array.isArray(scopeNames) ? scopeNames : [];
  const probes = [];
  if (names.includes("drive")) {
    probes.push({
      url: "https://www.googleapis.com/drive/v3/about?fields=user",
      pick: (json) => json?.user?.emailAddress,
    });
  }
  if (names.includes("gmail")) {
    probes.push({
      url: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      pick: (json) => json?.emailAddress,
    });
  }
  for (const probe of probes) {
    try {
      const res = await fetchImpl(probe.url, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) continue;
      const address = probe.pick(await res.json());
      if (typeof address === "string" && address.includes("@")) return address;
    } catch {
      // The next probe, or null: never an error out of an echo.
    }
  }
  return null;
}

/* ------------------------------------------------------------ token storage */

export const tokenPath = (home = homedir()) => join(home, ".brain", "google-tokens.json");

/**
 * One item per local OS user. The service and account are deliberately explicit
 * so a person can find, audit, or delete this exact credential in Keychain
 * Access without guessing which generic-password entry belongs to the brain.
 */
export const GOOGLE_KEYCHAIN_SERVICE = "brain-installer.google-oauth";
export const GOOGLE_KEYCHAIN_ACCOUNT = "local-google-connection";
export const GOOGLE_TOKEN_STORE_ENV = "BRAIN_GOOGLE_TOKEN_STORE";

const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);

function storageOptions(value) {
  // The old public API accepted a path as the second argument. Preserve it as
  // an explicit request for file storage, which also keeps focused tests and
  // downstream callers backwards-compatible.
  if (typeof value === "string") return { backend: "file", path: value };
  return { ...(value || {}) };
}

/**
 * Which environment variable selects the backend.
 *
 * Google's name is the default and nothing about Google changes. A second
 * credential class (the IMAP connector's mailbox app password) needs its OWN
 * name, or BRAIN_GOOGLE_TOKEN_STORE would silently decide where a mailbox
 * password lives — and the Drive scheduler's `childEnvironmentOf`, which sets
 * or deletes exactly that variable, would carry Google's semantics onto a
 * connector it was never about.
 */
const storeEnvName = (options = {}) => options.storeEnv || GOOGLE_TOKEN_STORE_ENV;

function storageBackend(options = {}) {
  const envName = storeEnvName(options);
  const requested = options.backend || options.env?.[envName] || process.env[envName] || "auto";
  if (!["auto", "keychain", "file"].includes(requested)) {
    throw new Error(`${envName} must be "keychain" or "file" (received "${requested}")`);
  }
  const platform = options.platform || process.platform;
  const backend = requested === "auto" ? (platform === "darwin" ? "keychain" : "file") : requested;
  if (backend === "keychain" && platform !== "darwin") {
    throw new Error(`macOS Keychain storage was requested on a non-macOS system; use ${envName}=file`);
  }
  return backend;
}

function filePath(options = {}) {
  return options.path || tokenPath(options.home || homedir());
}

function parseStore(text, source, { strict = false } = {}) {
  try {
    const value = JSON.parse(text);
    if (!isRecord(value)) throw new Error("the stored value is not an object");
    return value;
  } catch {
    if (!strict) return {};
    // JSON parser errors can include nearby source text. Never attach that
    // error as a cause because the nearby text may be a token or client secret.
    throw new Error(`${source} does not contain a valid Google credential record`);
  }
}

const WINDOWS_DPAPI_HEADER = Buffer.from("BRAIN-GOOGLE-TOKENS-DPAPI-V1\n", "ascii");
const MAX_TOKEN_STORE_BYTES = 2 * 1024 * 1024;
const MAX_DPAPI_OUTPUT_BYTES = MAX_TOKEN_STORE_BYTES + 64 * 1024;
const WINDOWS_DPAPI_HELPER = fileURLToPath(new URL("../operations/windows-dpapi.ps1", import.meta.url));
const WINDOWS_DPAPI_BRIDGE = fileURLToPath(new URL("../operations/windows-dpapi-bridge.mjs", import.meta.url));

function lstatIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function sameFile(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino);
}

function removeIfSame(path, identity) {
  const current = lstatIfPresent(path);
  if (!sameFile(current, identity)) return false;
  try {
    unlinkSync(path);
    return lstatIfPresent(path) === null;
  } catch {
    return false;
  }
}

function validateTokenDirectory(path, platform, options, { prepare = false } = {}) {
  const directory = dirname(path);
  if (prepare) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const identity = lstatIfPresent(directory);
  if (!identity || identity.isSymbolicLink() || !identity.isDirectory()) {
    throw new Error("the Google token directory must be a real existing directory");
  }
  if (platform !== "win32") {
    const getUid = options.getUid || process.getuid;
    const expectedUid = typeof getUid === "function" ? getUid() : null;
    if (expectedUid !== null && identity.uid !== expectedUid) {
      throw new Error("the Google token directory must be owned by the current user");
    }
    if (prepare) {
      try { chmodSync(directory, 0o700); } catch {
        throw new Error("the Google token directory could not be restricted to the current user");
      }
    }
  }
  return identity;
}

function validateExistingTokenFile(path, platform, options) {
  const identity = lstatIfPresent(path);
  if (!identity) return null;
  if (identity.isSymbolicLink() || !identity.isFile() || identity.nlink !== 1) {
    throw new Error("the Google token file must be a private regular file with no links");
  }
  if (platform !== "win32") {
    const getUid = options.getUid || process.getuid;
    const expectedUid = typeof getUid === "function" ? getUid() : null;
    if (expectedUid !== null && identity.uid !== expectedUid) {
      throw new Error("the Google token file must be owned by the current user");
    }
    if ((identity.mode & 0o777) !== 0o600) {
      throw new Error("the Google token file permissions must be exactly 0600");
    }
  }
  return identity;
}

function childResultBuffer(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value === undefined || value === null) return Buffer.alloc(0);
  return Buffer.from(String(value), "utf8");
}

function wipeChildResult(result) {
  if (Buffer.isBuffer(result?.stdout)) result.stdout.fill(0);
  if (Buffer.isBuffer(result?.stderr)) result.stderr.fill(0);
}

function windowsRuntime(options) {
  const environment = options.environment || process.env;
  const env = googleAuthChildEnvironment(environment, { platform: "win32" });
  const systemRoot = env.SystemRoot;
  if (!systemRoot && process.platform === "win32" && !options.runPowerShell) {
    throw new Error("Windows could not locate its system runtime directory");
  }
  return {
    command: options.powerShellPath || (systemRoot
      ? join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe"),
    env,
  };
}

function runWindowsDpapi(input, options, operation) {
  const { command, env } = windowsRuntime(options);
  if (!Buffer.isBuffer(input) || input.length < 1 || input.length > MAX_DPAPI_OUTPUT_BYTES) {
    throw new Error("Windows DPAPI received an invalid Google credential payload size");
  }
  const powerShellArgs = [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", WINDOWS_DPAPI_HELPER,
    "-Operation", operation,
    "-ExpectedLength", String(input.length),
  ];
  let result;
  let stdout;
  let stderr;
  const failureMessage = operation === "protect"
    ? "Windows could not protect the Google credential record with DPAPI"
    : "Windows could not decrypt the Google credential record with DPAPI for the current user";
  try {
    // Production shares the process-scoped helper with admin-key operations.
    // Prepare and capture its identity before the bridge receives token bytes.
    // The direct PowerShell runner remains an explicit unit-test seam. The
    // shared launch retry replaces a helper Windows refused to start.
    const runner = options.runPowerShell ?? options.runDpapiBridge ?? spawnSync;
    const runnerCommand = options.runPowerShell ? command : process.execPath;
    const invoke = (session) => runDpapiBridgeCheck(runner, runnerCommand, options.runPowerShell ? powerShellArgs : [
      WINDOWS_DPAPI_BRIDGE,
      "--helper", session.helper,
      "--sha256", session.sha256,
      "--size", String(session.size),
      "--dev", session.dev,
      "--ino", session.ino,
      "--operation", operation,
      "--length", String(input.length),
      "--max", String(MAX_DPAPI_OUTPUT_BYTES),
    ], {
      encoding: null,
      env,
      input,
      maxBuffer: MAX_DPAPI_OUTPUT_BYTES,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.timeoutMs ? {timeout: options.timeoutMs} : {}),
      windowsHide: true,
    });
    result = options.runPowerShell ? invoke(null) : runWithWindowsDpapiHelper(invoke, {
      prepare: () => (options.prepareWindowsDpapiSession ?? prepareWindowsDpapiSession)({
        ...(options.dpapiSessionOptions || {}),
        environment: env,
      }),
      dispose: () => (options.disposeWindowsDpapiSession ?? disposeWindowsDpapiSession)(),
    });
    if (result?.error instanceof LocalCheckTimeout) throw result.error;
    stdout = childResultBuffer(result?.stdout);
    stderr = childResultBuffer(result?.stderr);
    if (result?.status !== 0 || result?.error || !stdout.length ||
        stdout.length > MAX_DPAPI_OUTPUT_BYTES) {
      throw new Error(failureMessage);
    }
    if (!options.runPowerShell) {
      (options.recordWindowsDpapiHelperInvocation ?? recordWindowsDpapiHelperInvocation)();
    }
    return Buffer.from(stdout);
  } catch (caught) {
    // Only the fixed launch-refusal text is safe to add; any other raw error
    // may carry child or credential data and is replaced by the fixed message.
    if (caught instanceof LocalCheckTimeout || caught?.stage === "timeout") throw new LocalCheckTimeout();
    if (caught?.code === "WINDOWS_DPAPI_LAUNCH_REFUSED") {
      throw Object.assign(new Error(`${failureMessage}. ${caught.message}`), {
        code: caught.code,
        stage: caught.stage,
      });
    }
    throw new Error(failureMessage);
  } finally {
    if (stdout) stdout.fill(0);
    if (stderr) stderr.fill(0);
    wipeChildResult(result);
  }
}

function parseDpapiEnvelope(bytes) {
  const body = bytes.subarray(WINDOWS_DPAPI_HEADER.length).toString("ascii");
  if (!/^[A-Za-z0-9+/]+={0,2}\r?\n?$/.test(body)) {
    throw new Error("the Windows Google token DPAPI envelope is malformed");
  }
  const encoded = body.replace(/\r?\n$/, "");
  if (!encoded || encoded.length % 4 !== 0) {
    throw new Error("the Windows Google token DPAPI envelope is malformed");
  }
  const protectedBytes = Buffer.from(encoded, "base64");
  if (!protectedBytes.length || protectedBytes.toString("base64") !== encoded) {
    protectedBytes.fill(0);
    throw new Error("the Windows Google token DPAPI envelope is malformed");
  }
  return protectedBytes;
}

function protectWindowsPayload(payload, options) {
  let protectedBytes;
  try {
    protectedBytes = runWindowsDpapi(payload, options, "protect");
    return Buffer.from(
      `${WINDOWS_DPAPI_HEADER.toString("ascii")}${protectedBytes.toString("base64")}\n`,
      "ascii",
    );
  } finally {
    if (protectedBytes) protectedBytes.fill(0);
  }
}

function decodeStoreBytes(bytes, path, options, { strict = true } = {}) {
  const platform = options.platform || process.platform;
  let payload;
  let protectedBytes;
  const encrypted = bytes.subarray(0, WINDOWS_DPAPI_HEADER.length).equals(WINDOWS_DPAPI_HEADER);
  try {
    if (encrypted) {
      if (platform !== "win32") {
        throw new Error("a Windows DPAPI Google token file can only be read by its Windows user");
      }
      protectedBytes = parseDpapiEnvelope(bytes);
      payload = runWindowsDpapi(protectedBytes, options, "unprotect");
    } else {
      payload = Buffer.from(bytes);
    }
    if (!payload.length || payload.length > MAX_TOKEN_STORE_BYTES) {
      throw new Error("the Google token file is empty or oversized");
    }
    let text;
    try { text = UTF8_DECODER.decode(payload); } catch {
      throw new Error("the Google token file does not contain valid UTF-8 JSON");
    }
    const store = parseStore(text, path, { strict: strict || encrypted });
    return { encrypted, payload: Buffer.from(payload), store };
  } finally {
    if (protectedBytes) protectedBytes.fill(0);
    if (payload) payload.fill(0);
  }
}

function readIdentityBytes(path, identity, options, phase) {
  let descriptor;
  let loaded;
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const current = fstatSync(descriptor);
    if (!sameFile(current, identity) || !current.isFile() || current.nlink !== 1) {
      throw new Error(`the Google token ${phase} identity changed before verification`);
    }
    try {
      loaded = options.readFileForVerification
        ? options.readFileForVerification(path, descriptor, phase)
        : readFileSync(descriptor);
    } catch {
      throw new Error(`the Google token ${phase} payload could not be read safely`);
    }
    const bytes = Buffer.isBuffer(loaded)
      ? Buffer.from(loaded)
      : Buffer.from(String(loaded ?? ""), "utf8");
    if (!bytes.length || bytes.length > MAX_DPAPI_OUTPUT_BYTES * 2) {
      bytes.fill(0);
      throw new Error(`the Google token ${phase} payload has an invalid size`);
    }
    return bytes;
  } finally {
    if (Buffer.isBuffer(loaded)) loaded.fill(0);
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* preserve the verification error */ }
    }
  }
}

function readFileStoreState(path, options = {}) {
  if (!lstatIfPresent(path)) return null;
  const platform = options.platform || process.platform;
  validateTokenDirectory(path, platform, options);
  const identity = validateExistingTokenFile(path, platform, options);
  if (!identity) return null;
  const bytes = readIdentityBytes(path, identity, options, "stored");
  try {
    const decoded = decodeStoreBytes(bytes, path, options, {
      strict: options.strict === true || platform === "win32",
    });
    try {
      return { encrypted: decoded.encrypted, store: decoded.store };
    } finally {
      decoded.payload.fill(0);
    }
  } finally {
    bytes.fill(0);
  }
}

function readFileStore(path, options = {}) {
  return readFileStoreState(path, options)?.store ?? null;
}

function serializeStore(store) {
  try {
    const text = JSON.stringify(store, null, 2);
    if (typeof text !== "string") throw new Error("not serializable");
    const payload = Buffer.from(text, "utf8");
    if (!payload.length || payload.length > MAX_TOKEN_STORE_BYTES) {
      payload.fill(0);
      throw new Error("invalid size");
    }
    return payload;
  } catch {
    throw new Error("the Google credential record could not be serialized safely");
  }
}

function writeAll(descriptor, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("the Google token write made no progress");
    offset += written;
  }
}

function runWindowsAcl(path, options, label) {
  return restrictWindowsFileToCurrentUser(path, {
    ...options,
    label: `the Google token ${label}`,
  });
}

function createPrivatePayloadFile(path, bytes, platform, options, label) {
  let descriptor;
  let identity;
  try {
    descriptor = openSync(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW || 0),
      0o600,
    );
    identity = fstatSync(descriptor);
    if (!identity.isFile() || identity.nlink !== 1) {
      throw new Error(`the Google token ${label} was not created as a private regular file`);
    }
    if (platform !== "win32") {
      try {
        (options.fchmodFile || fchmodSync)(descriptor, 0o600);
      } catch {
        throw new Error(`the Google token ${label} could not be restricted to the current user`);
      }
      const restricted = fstatSync(descriptor);
      if (!sameFile(restricted, identity) || (restricted.mode & 0o777) !== 0o600) {
        throw new Error(`the Google token ${label} was not restricted to the current user`);
      }
    }
    fsyncSync(descriptor);

    // The file is empty while its Windows DACL is replaced. Every byte written
    // afterward is already DPAPI ciphertext, including rollback backups made
    // while migrating a legacy plaintext record. Keep this exact handle open
    // across icacls and recheck both it and the destination before any write.
    if (platform === "win32") runWindowsAcl(path, options, label);

    const secured = fstatSync(descriptor);
    if (!sameFile(secured, identity) || !sameFile(lstatIfPresent(path), identity) ||
        !secured.isFile() || secured.nlink !== 1) {
      throw new Error(`the Google token ${label} identity changed before its payload was written`);
    }
    writeAll(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    return identity;
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* preserve the persistence error */ }
    }
    if (identity) removeIfSame(path, identity);
    throw error;
  }
}

function hasWindowsDpapiHeader(path, identity) {
  let descriptor;
  const prefix = Buffer.alloc(WINDOWS_DPAPI_HEADER.length);
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    const opened = fstatSync(descriptor);
    if (!sameFile(opened, identity) || !opened.isFile() || opened.nlink !== 1) {
      throw new Error("the Google token file identity changed while its format was checked");
    }
    let offset = 0;
    while (offset < prefix.length) {
      const count = readSync(descriptor, prefix, offset, prefix.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    if (!sameFile(lstatIfPresent(path), identity)) {
      throw new Error("the Google token file identity changed while its format was checked");
    }
    return offset === prefix.length && prefix.equals(WINDOWS_DPAPI_HEADER);
  } finally {
    prefix.fill(0);
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* preserve the format-check result */ }
    }
  }
}

function verifyFilePayload(path, identity, expectedPayload, options, phase) {
  const bytes = readIdentityBytes(path, identity, options, phase);
  try {
    let decoded;
    try {
      decoded = decodeStoreBytes(bytes, path, options, { strict: true });
    } catch {
      throw new Error(`the Google token ${phase} payload could not be decoded and verified`);
    }
    try {
      if (!decoded.payload.equals(expectedPayload)) {
        throw new Error(`the Google token ${phase} payload did not read back exactly`);
      }
      return decoded.store;
    } finally {
      decoded.payload.fill(0);
    }
  } finally {
    bytes.fill(0);
  }
}

function directorySyncUnsupported(error, platform) {
  if (["EINVAL", "ENOSYS", "ENOTSUP", "EOPNOTSUPP"].includes(error?.code)) return true;
  return platform === "win32" &&
    ["EACCES", "EBADF", "EISDIR", "EPERM"].includes(error?.code);
}

function syncTokenDirectory(path, platform, options, phase, required = true) {
  let descriptor;
  let failure;
  try {
    if (options.syncParentDirectory) {
      options.syncParentDirectory(dirname(path), phase);
    } else {
      descriptor = openSync(dirname(path), fsConstants.O_RDONLY);
      fsyncSync(descriptor);
    }
  } catch (error) {
    failure = error;
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch (error) { failure ||= error; }
    }
  }
  if (!failure) return true;
  if (directorySyncUnsupported(failure, platform)) return false;
  if (required) {
    throw new Error(`the Google token ${phase} directory state could not be synchronized safely`);
  }
  return false;
}

/** Stage and verify before replacement. Ordinary edits roll back on failure;
 * an externally rotated credential must retain its fenced replacement. */
function writeFileStore(path, store, options = {}) {
  const platform = options.platform || process.platform;
  validateTokenDirectory(path, platform, options, { prepare: true });
  const prior = validateExistingTokenFile(path, platform, options);
  const payload = serializeStore(store);
  let encoded;
  let suffix;
  try {
    encoded = platform === "win32"
      ? protectWindowsPayload(payload, options)
      : Buffer.from(payload);
  } catch (error) {
    payload.fill(0);
    throw error;
  }
  try {
    const entropy = (options.randomBytes || randomBytes)(8);
    suffix = Buffer.from(entropy).toString("hex");
    if (!/^[0-9a-f]{16}$/.test(suffix)) {
      throw new Error("Google token staging entropy must contain exactly 8 bytes");
    }
  } catch {
    payload.fill(0);
    if (encoded) encoded.fill(0);
    throw new Error("Google token staging entropy could not be generated safely");
  }
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${suffix}.tmp`);
  const backup = join(directory, `.${basename(path)}.${process.pid}.${suffix}.bak`);
  const renameFile = options.renameFile || renameSync;
  let stagedIdentity;
  let backupIdentity;
  let priorBytes;
  let priorPayload;
  let backupBytes;
  let committed = false;
  try {
    stagedIdentity = createPrivatePayloadFile(
      temporary, encoded, platform, options, "staging file",
    );
    verifyFilePayload(temporary, stagedIdentity, payload, options, "staged");

    const currentPrior = lstatIfPresent(path);
    if ((prior === null) !== (currentPrior === null) ||
        (prior && !sameFile(prior, currentPrior))) {
      throw new Error("the Google token destination changed while it was being prepared");
    }

    if (prior) {
      priorBytes = readIdentityBytes(path, prior, options, "prior snapshot");
      const priorDecoded = decodeStoreBytes(priorBytes, path, options, { strict: true });
      priorPayload = priorDecoded.payload;
      backupBytes = platform === "win32"
        ? (priorDecoded.encrypted ? Buffer.from(priorBytes) : protectWindowsPayload(priorPayload, options))
        : Buffer.from(priorBytes);
      backupIdentity = createPrivatePayloadFile(
        backup, backupBytes, platform, options, "rollback backup",
      );
      verifyFilePayload(backup, backupIdentity, priorPayload, options, "rollback backup");
    }

    const finalPrior = lstatIfPresent(path);
    if ((prior === null) !== (finalPrior === null) ||
        (prior && !sameFile(prior, finalPrior))) {
      throw new Error("the Google token destination changed before replacement");
    }
    syncTokenDirectory(path, platform, options, "prepared");
    try { renameFile(temporary, path); } catch {
      throw new Error("the Google token replacement could not be committed");
    }
    committed = true;
    const verified = verifyFilePayload(path, stagedIdentity, payload, options, "persisted");
    syncTokenDirectory(path, platform, options, "persisted");

    if (backupIdentity) {
      if (!removeIfSame(backup, backupIdentity)) {
        throw new Error("the Google token rollback backup could not be removed safely");
      }
      backupIdentity = undefined;
      syncTokenDirectory(path, platform, options, "backup cleanup", false);
    }
    return verified;
  } catch (error) {
    if (!committed) {
      if (stagedIdentity) removeIfSame(temporary, stagedIdentity);
      if (backupIdentity) removeIfSame(backup, backupIdentity);
      throw error;
    }

    if (options.preserveReplacementOnFailure === true) {
      // The provider may have consumed the previous refresh token already.
      // The caller includes a reconnect fence in this replacement, so keeping
      // it is safe even when readback fails. Never resurrect the backup.
      if (backupIdentity) removeIfSame(backup, backupIdentity);
      syncTokenDirectory(path, platform, options, "retained replacement", false);
      throw new Error("the newest credential replacement was retained but could not be verified");
    }

    let restored = false;
    if (prior && backupIdentity && priorPayload) {
      try {
        if (!sameFile(lstatIfPresent(path), stagedIdentity) ||
            !sameFile(lstatIfPresent(backup), backupIdentity)) {
          throw new Error("transaction identities changed");
        }
        renameFile(backup, path);
        const restoredIdentity = lstatIfPresent(path);
        if (!sameFile(restoredIdentity, backupIdentity)) {
          throw new Error("rollback identity did not become durable");
        }
        verifyFilePayload(path, restoredIdentity, priorPayload, options, "rollback");
        backupIdentity = undefined;
        syncTokenDirectory(path, platform, options, "rollback");
        restored = true;
      } catch {
        restored = false;
      }
    } else if (!prior) {
      restored = removeIfSame(path, stagedIdentity) && lstatIfPresent(path) === null;
      if (restored) {
        try { syncTokenDirectory(path, platform, options, "absence rollback"); }
        catch { restored = false; }
      }
    }
    throw new Error(
      restored
        ? prior
          ? "the Google token replacement was not verified; the prior credential record was restored and verified"
          : "the Google token replacement was not verified; no token destination was left behind"
        : "the Google token replacement was not verified and rollback could not be verified; a protected transaction artifact was retained",
    );
  } finally {
    payload.fill(0);
    encoded.fill(0);
    if (priorBytes) priorBytes.fill(0);
    if (priorPayload) priorPayload.fill(0);
    if (backupBytes) backupBytes.fill(0);
  }
}

function security(options, args, input) {
  const runSecurity = options.runSecurity || ((securityArgs, runOptions) =>
    spawnSync(options.securityPath || "/usr/bin/security", securityArgs, runOptions));
  const platform = options.platform || process.platform;
  const environment = options.environment || process.env;
  try {
    return runLocalCheck((_command, argv, settings) => runSecurity(argv, settings), options.securityPath || "/usr/bin/security", args, {
      encoding: "utf-8",
      env: googleAuthChildEnvironment(environment, { platform }),
      input,
      maxBuffer: 2 * 1024 * 1024,
      shell: false,
      stdio: input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      timeout: options.timeoutMs || LOCAL_CHECK_MS,
      windowsHide: true,
    }, {retry: args[0] === "find-generic-password"});
  } catch {
    return { status: 1, stdout: "", stderr: "" };
  }
}

function securityPasswordWrite(options, args, payload) {
  // Injected runners keep the storage contract independently testable without
  // touching a developer's real Keychain.
  if (options.runSecurity && !options.runExpect) return security(options, args, `${payload}\n`);

  // `security ... -w` reads from /dev/tty, not a normal stdin pipe. Expect gives
  // it that terminal while the helper disables all transcript output. This
  // avoids the insecure alternative of putting the credential in `security`'s
  // argv, where another process could read it with `ps`.
  const helper = options.expectScriptPath || join(dirname(fileURLToPath(import.meta.url)), "keychain-write.exp");
  const platform = options.platform || process.platform;
  const environment = options.environment || process.env;
  try {
    return runLocalCheck(options.runExpect || spawnSync, options.expectPath || "/usr/bin/expect", [
      helper,
      options.securityPath || "/usr/bin/security",
      ...args,
    ], {
      encoding: "utf-8",
      env: googleAuthChildEnvironment(environment, { platform }),
      input: `${payload}\n`,
      maxBuffer: 2 * 1024 * 1024,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: options.timeoutMs || LOCAL_CHECK_MS,
      windowsHide: true,
    }, {retry: false});
  } catch {
    return { status: 1, stdout: "", stderr: "" };
  }
}

const keychainNotFound = (result) =>
  result?.status === 44 || /could not be found|item not found/i.test(String(result?.stderr || ""));

const KEYCHAIN_CHUNK_SIZE = 96;
const keychainService = (options) => options.keychainService || GOOGLE_KEYCHAIN_SERVICE;
const keychainAccount = (options) => options.keychainAccount || GOOGLE_KEYCHAIN_ACCOUNT;
const resultText = (result) => String(result?.stdout || "").replace(/\r?\n$/, "");

function readKeychainValue(options, account, { metadataOnly = false } = {}) {
  const args = [
    "find-generic-password",
    "-a", account,
    "-s", keychainService(options),
  ];
  if (!metadataOnly) args.push("-w");
  const result = security(options, args);
  if (result?.error instanceof LocalCheckTimeout) throw result.error;
  if (result?.status === 0) return metadataOnly ? "present" : resultText(result);
  if (keychainNotFound(result)) return null;
  throw new Error(
    "macOS Keychain could not be read. Unlock the login keychain and try again, " +
      `or explicitly use the mode-0600 fallback with ${storeEnvName(options)}=file.`
  );
}

function writeKeychainValue(options, account, value) {
  if (Buffer.byteLength(value, "utf-8") > 120) {
    throw new Error("the Keychain transport refused an oversized credential part");
  }
  const args = [
    "add-generic-password", "-U",
    "-a", account,
    "-s", keychainService(options),
    "-D", "application password",
    // The label a person sees in Keychain Access. It must name the credential
    // it actually holds: a mailbox password filed under "Google OAuth" defeats
    // the whole reason these names are explicit.
    "-j", options.keychainComment || "Google OAuth credentials for Brain Installer",
    // Keeping -w last makes `security` prompt through the private terminal. The
    // value never appears in argv, shell history, process listings, or output.
    "-w",
  ];
  const result = securityPasswordWrite(options, args, value);
  if (result?.error instanceof LocalCheckTimeout || result?.status === 91) throw new LocalCheckTimeout();
  if (result?.status !== 0) {
    throw new Error(
      "macOS Keychain could not store the connection. Unlock the login keychain and try again, " +
        `or explicitly use the mode-0600 fallback with ${storeEnvName(options)}=file.`
    );
  }
  if (readKeychainValue(options, account) !== value) {
    throw new Error("macOS Keychain verification failed; the existing token file was left untouched");
  }
}

function deleteKeychainValue(options, account) {
  const result = security(options, [
    "delete-generic-password",
    "-a", account,
    "-s", keychainService(options),
  ]);
  if (result?.status !== 0 && !keychainNotFound(result)) {
    throw new Error("macOS Keychain could not remove an obsolete Google credential part");
  }
}

function descriptor(raw) {
  try {
    const value = JSON.parse(raw);
    if (
      value?.v === 1 && /^[a-f0-9]{16}$/.test(value.g) &&
      Number.isInteger(value.n) && value.n > 0 && value.n < 10_000 &&
      typeof value.h === "string"
    ) return value;
  } catch {
    // A pre-v1 item may contain the record itself. Its strict parse happens in
    // readKeychainStore so corruption still fails loudly.
  }
  return null;
}

function partAccount(options, generation, index) {
  return `${keychainAccount(options)}.${generation}.${String(index).padStart(4, "0")}`;
}

function readKeychainStore(options = {}, { metadataOnly = false } = {}) {
  const raw = readKeychainValue(options, keychainAccount(options), { metadataOnly });
  if (raw === null || metadataOnly) return raw === null ? null : {};

  const manifest = descriptor(raw);
  if (!manifest) return parseStore(raw, "the macOS Keychain item", { strict: true });

  let encoded = "";
  for (let index = 0; index < manifest.n; index++) {
    const part = readKeychainValue(options, partAccount(options, manifest.g, index));
    if (part === null) throw new Error("the macOS Keychain Google credential is incomplete; reconnect Google");
    encoded += part;
  }
  const payload = Buffer.from(encoded, "base64url").toString("utf-8");
  const digest = b64url(createHash("sha256").update(payload).digest());
  if (digest !== manifest.h) throw new Error("the macOS Keychain Google credential failed its integrity check; reconnect Google");
  return parseStore(payload, "the macOS Keychain item", { strict: true });
}

function cleanupGeneration(options, manifest) {
  if (!manifest) return;
  for (let index = 0; index < manifest.n; index++) {
    deleteKeychainValue(options, partAccount(options, manifest.g, index));
  }
}

function writeKeychainStore(options = {}, store) {
  const payload = JSON.stringify(store);
  const encoded = Buffer.from(payload, "utf-8").toString("base64url");
  const parts = encoded.match(new RegExp(`.{1,${KEYCHAIN_CHUNK_SIZE}}`, "g")) || [""];
  const next = {
    v: 1,
    g: randomBytes(8).toString("hex"),
    n: parts.length,
    h: b64url(createHash("sha256").update(payload).digest()),
  };
  const manifestValue = JSON.stringify(next);
  const account = keychainAccount(options);
  const previousRaw = readKeychainValue(options, account);
  const previous = previousRaw ? descriptor(previousRaw) : null;
  let switched = false;
  let verified;

  try {
    for (let index = 0; index < parts.length; index++) {
      writeKeychainValue(options, partAccount(options, next.g, index), parts[index]);
    }
    // The short manifest is the atomic switch. Until it verifies, the prior
    // generation remains the active complete record.
    switched = true;
    // The helper writes before its own readback. Treat even a helper readback
    // failure as a possible descriptor switch, not as uncommitted staging.
    writeKeychainValue(options, account, manifestValue);

  // Do not remove a legacy file until the exact object can be read back. This
  // turns migration into a verified move rather than a hopeful copy-and-delete.
    verified = readKeychainStore(options);
    if (JSON.stringify(verified) !== payload) {
      throw new Error("macOS Keychain verification failed; the existing token file was left untouched");
    }
  } catch (error) {
    if (switched && options.preserveReplacementOnFailure === true) {
      // Keep the active descriptor and all of its parts. The fenced new
      // generation may contain the only refresh token the provider accepts.
      throw new Error("the newest credential replacement was retained but could not be verified");
    }
    if (switched) {
      try {
        if (previousRaw !== null) writeKeychainValue(options, account, previousRaw);
        else deleteKeychainValue(options, account);
      } catch {
        // The legacy file is still intentionally retained, so recovery remains
        // possible even if restoring an earlier Keychain manifest fails.
      }
    }
    try { cleanupGeneration(options, next); } catch { /* orphaned data stays inside Keychain */ }
    throw error;
  }

  // The verified descriptor switch is the commit. Old-generation deletion is
  // garbage collection after that point, not part of the transaction. If it
  // fails halfway through, restoring the old descriptor would point at an
  // incomplete generation and deleting `next` would destroy the valid token.
  // Leaving obsolete Keychain parts is harmless and a later save can retry.
  try { cleanupGeneration(options, previous); } catch { /* keep the committed generation authoritative */ }
  return verified;
}

function removeMatchingLegacyFile(options, store, previousStore) {
  const path = filePath(options);
  const legacy = readFileStore(path, { ...options, strict: true });
  if (!legacy) return;
  const snapshot = JSON.stringify(legacy);
  if (snapshot === JSON.stringify(store) || snapshot === JSON.stringify(previousStore)) unlinkSync(path);
}

/**
 * Tokens live on the CLIENT's machine and never transit us. macOS uses the
 * login Keychain by default. Windows uses a DPAPI CurrentUser encrypted file.
 * Linux, and macOS users who explicitly set BRAIN_GOOGLE_TOKEN_STORE=file, use
 * an atomic mode-0600 plaintext file.
 *
 * The record also holds the client id and secret because unattended syncs need
 * them to refresh. The file fallback directory remains on the ingest walker's
 * skip list, and the worker credential gate remains a second line of defence.
 */
export function saveTokens(store, value, { previousStore } = {}) {
  if (!isRecord(store)) throw new Error("Google token store must be an object");
  const options = storageOptions(value);
  if (storageBackend(options) === "file") {
    writeFileStore(filePath(options), store, options);
    return;
  }
  writeKeychainStore(options, store);
  // A reconnect can replace a legacy grant directly after consent. Remove
  // the matching plaintext only once the replacement verifies in Keychain.
  removeMatchingLegacyFile(options, store, previousStore);
}

export function loadTokens(value) {
  const options = storageOptions(value);
  if (storageBackend(options) === "file") {
    const platform = options.platform || process.platform;
    const path = filePath(options);
    const state = readFileStoreState(path, { ...options, strict: platform === "win32" });
    if (!state) return {};
    if (platform === "win32" && !state.encrypted && options.migrateLegacy !== false) {
      // A pre-DPAPI Windows file remains readable, but never remains plaintext
      // after a successful use. The transactional writer retains or restores
      // its credential record if encryption cannot be verified.
      //
      // migrateLegacy:false is how a STATUS read or an ordinary inspection says
      // "tell me what is there, do not rewrite it". The migration is a write,
      // and a write belongs to the one caller holding the shared lock, not to
      // every reader that happens to glance at the file first.
      return writeFileStore(path, state.store, options);
    }
    return state.store;
  }

  const path = filePath(options);
  let stored;
  try {
    stored = readKeychainStore(options);
  } catch (error) {
    // A valid legacy file is a safe recovery source for an interrupted or old
    // Keychain migration. Never discard it unless the replacement verifies.
    if (!existsSync(path) || options.migrateLegacy === false) throw error;
  }
  if (stored) return stored;
  if (!existsSync(path) || options.migrateLegacy === false) return {};
  const legacy = readFileStore(path, { strict: true });
  const verified = writeKeychainStore(options, legacy);
  removeMatchingLegacyFile(options, verified);
  return verified;
}

/**
 * Open the complete Google credential record without changing its storage.
 *
 * Dry-run source readers need the actual refresh token, so the sanitized
 * readiness inspector is not enough. They must still leave a legacy Windows
 * plaintext file or macOS file-to-Keychain migration untouched. Keep this
 * separate from loadTokens so a preview cannot opt into migration by accident.
 */
export function loadTokensReadOnly(value) {
  const options = storageOptions(value);
  const path = filePath(options);
  if (storageBackend(options) === "file") {
    const platform = options.platform || process.platform;
    return readFileStoreState(path, {
      ...options,
      strict: platform === "win32",
    })?.store ?? {};
  }

  let stored;
  try {
    stored = readKeychainStore(options);
  } catch (error) {
    // A valid legacy file remains the read-only recovery source when Keychain
    // cannot be opened. The preview may use it, but never moves or deletes it.
    if (!existsSync(path)) throw error;
  }
  if (stored) return stored;
  if (!existsSync(path)) return {};
  return readFileStore(path, { ...options, strict: true }) ?? {};
}

/** Human-readable storage location for CLI success and support messages. */
/**
 * Actually open the credential store, rather than confirming a file is there.
 *
 * `tokenStorageStatus` deliberately never decrypts: it is called in cheap,
 * frequent contexts and has a test holding it to inspecting only the envelope
 * header. That is the right call for status, and it leaves a real gap, because
 * on Windows the header is 29 plaintext bytes. A DPAPI blob written by a
 * different Windows user, or one whose master key no longer resolves after a
 * profile rebuild, still carries a perfect header and still reports `exists`.
 * `brain doctor` then prints a healthy Google connection, and the first real
 * Drive or Gmail ingest is what discovers otherwise, usually on install day.
 *
 * So this is the opt-in counterpart: it performs one genuine round trip and
 * reports whether the stored credential can be read AT ALL. It never returns,
 * logs, or reveals any part of the credential, only whether it opened.
 *
 * Read-only on purpose. It goes through readFileStoreState rather than
 * loadTokens, because loadTokens migrates a legacy Windows plaintext file to
 * DPAPI as a side effect, and a diagnostic must not rewrite the thing it is
 * diagnosing.
 */
export function verifyTokenStorageReadable(value) {
  const options = storageOptions(value);
  const status = tokenStorageStatus(options);
  if (!status.exists) {
    return { checked: false, readable: false, reason: status.error || "no credential is stored" };
  }

  try {
    if (storageBackend(options) === "file") {
      const state = readFileStoreState(filePath(options), {
        ...options,
        strict: (options.platform || process.platform) === "win32",
      });
      if (!state || !state.store || typeof state.store !== "object") {
        return { checked: true, readable: false, reason: "the stored credential record could not be decoded" };
      }
      return { checked: true, readable: true };
    }

    const stored = readKeychainStore(options);
    if (!stored || typeof stored !== "object") {
      return { checked: true, readable: false, reason: "the stored credential record could not be decoded" };
    }
    return { checked: true, readable: true };
  } catch (error) {
    // The message is ours, not the credential's. Every throw on this path is
    // already written to name the failure without quoting a value.
    return { checked: true, readable: false, reason: error.message };
  }
}

/**
 * Read-only Google connection readiness for a state-bound repair preview.
 *
 * Unlike loadTokens(), this never migrates a legacy file. It returns only
 * booleans and normalized scope names, never any OAuth value. That lets a
 * preview prove that this computer can open the credential it will need
 * without turning the preview itself into a credential-store write.
 */
export function inspectGoogleTokenStorage(value) {
  const options = storageOptions(value);
  const status = tokenStorageStatus(options);
  if (!status.exists) {
    return {
      checked: false,
      readable: false,
      connected: false,
      backend: status.backend,
      scopes: [],
      reason: status.error || "no credential is stored",
    };
  }

  try {
    let store;
    if (storageBackend(options) === "file") {
      store = readFileStoreState(filePath(options), {
        ...options,
        strict: (options.platform || process.platform) === "win32",
      })?.store;
    } else {
      store = readKeychainStore(options);
      // An older macOS file is a readable recovery source but must remain
      // untouched during preview. The ordinary connection use may migrate it.
      if (!store && existsSync(filePath(options))) {
        store = readFileStoreState(filePath(options), { ...options, strict: true })?.store;
      }
    }
    if (!store || typeof store !== "object" || Array.isArray(store)) {
      return {
        checked: true,
        readable: false,
        connected: false,
        backend: status.backend,
        scopes: [],
        reason: "the stored credential record could not be decoded",
      };
    }
    const google = store.google;
    const scopes = Array.isArray(google?.scopes)
      ? [...new Set(google.scopes.map((scope) => String(scope || "").trim()).filter(Boolean))].sort()
      : [];
    // Installed-app OAuth clients may legitimately have no client secret.
    // The existing refresh path accepts that shape; readiness must not reject
    // a connection the real connector can use. A PRESENT secret still has to
    // be a string, so corrupt stores fail closed.
    const clientSecretValid = google?.client_secret === undefined || google?.client_secret === null ||
      typeof google?.client_secret === "string";
    const connected = [google?.client_id, google?.refresh_token]
      .every((entry) => typeof entry === "string" && entry.length > 0) && clientSecretValid;
    const canonicalCredential = (item) => {
      if (Array.isArray(item)) return item.map(canonicalCredential);
      if (!item || typeof item !== "object") return item;
      return Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonicalCredential(item[key])]));
    };
    // The digest is used only as an equality fence. The decoded credential and
    // its account/client values never leave this function. Reconnecting a
    // different Google account, even with identical scopes, must make a prior
    // source-rewalk approval stale.
    const recordFingerprint = google && typeof google === "object" && !Array.isArray(google)
      ? createHash("sha256").update(JSON.stringify(canonicalCredential(google))).digest("hex")
      : null;
    return {
      checked: true,
      readable: true,
      connected,
      backend: status.backend,
      scopes,
      record_fingerprint: recordFingerprint,
      ...(connected ? {} : { reason: "the stored Google connection is incomplete" }),
    };
  } catch (error) {
    return {
      checked: true,
      readable: false,
      connected: false,
      backend: status.backend,
      scopes: [],
      reason: error.message,
    };
  }
}

export function tokenStorageDescription(value) {
  const options = storageOptions(value);
  if (storageBackend(options) === "file") {
    return (options.platform || process.platform) === "win32"
      ? `${filePath(options)} (Windows DPAPI CurrentUser encrypted file)`
      : `${filePath(options)} (atomic mode 0600 file)`;
  }
  return `macOS Keychain (service "${options.keychainService || GOOGLE_KEYCHAIN_SERVICE}", account "${options.keychainAccount || GOOGLE_KEYCHAIN_ACCOUNT}")`;
}

/**
 * Metadata-only probe for doctor. It never asks Keychain or DPAPI to reveal a
 * secret; on Windows it reads only the fixed envelope-header width.
 */
export function tokenStorageStatus(value) {
  const options = storageOptions(value);
  const backend = storageBackend(options);
  if (backend === "file") {
    const path = filePath(options);
    const platform = options.platform || process.platform;
    try {
      const present = lstatIfPresent(path);
      if (!present) {
        return { exists: false, backend, description: tokenStorageDescription(options) };
      }
      validateTokenDirectory(path, platform, options);
      const identity = validateExistingTokenFile(path, platform, options);
      if (platform !== "win32" || hasWindowsDpapiHeader(path, identity)) {
        return {
          exists: true,
          backend,
          description: tokenStorageDescription(options),
          ...(platform === "win32" ? { encrypted: true, migrationPending: false } : {}),
        };
      }
      return {
        exists: true,
        backend: "legacy-file",
        description: `${path} (legacy Windows plaintext file; DPAPI migration pending)`,
        encrypted: false,
        migrationPending: true,
      };
    } catch (error) {
      return {
        exists: false,
        backend,
        description: tokenStorageDescription(options),
        error: error.message,
      };
    }
  }
  try {
    if (readKeychainStore(options, { metadataOnly: true })) {
      return { exists: true, backend, description: tokenStorageDescription(options) };
    }
    const path = filePath(options);
    if (existsSync(path)) {
      return { exists: true, backend: "legacy-file", description: `${path} (will migrate to macOS Keychain on next use)` };
    }
    return { exists: false, backend, description: tokenStorageDescription(options) };
  } catch (error) {
    return { exists: false, backend, description: tokenStorageDescription(options), error: error.message };
  }
}

/**
 * Access tokens from a stored refresh token, cached until shortly before expiry.
 *
 * A 400 invalid_grant here is not a transient error and must not be retried: it
 * means the refresh token is dead. The usual causes are the seven-day Testing
 * expiry, the user revoking access, six months of disuse, or a password change
 * while Gmail scopes are attached. The message says so, because "400" alone
 * sends people looking in the wrong place.
 */
export function createTokenProvider({
  clientId, clientSecret, refreshToken, fetchImpl = fetch, skewMs = 60_000,
  // Every other Google call in this codebase bounds itself (connectors/
  // google-drive.mjs api() uses 60s). This one did not, and a token POST that
  // connects but never answers could therefore hang forever. Sharing a refresh
  // across concurrent callers makes that missing bound especially costly: one
  // unresolved request would hold every caller waiting on the shared result.
  requestTimeoutMs = 30_000,
} = {}) {
  let cached = null;
  let expiresAt = 0;
  // One refresh at a time. The Gmail lane now has several fetches in flight,
  // and when the access token ages out they all notice in the same moment;
  // without this each would POST its own refresh. Google tolerates that, but
  // it is a burst of identical round trips for one answer, and any caller that
  // arrives mid-refresh should simply share the result.
  let inflight = null;
  const refresh = async ({ deadlineAt = Infinity, now = Date.now } = {}) => {
    const remaining = deadlineAt - now();
    if (remaining <= 0) {
      const error = new Error("Google read deadline reached before token refresh");
      error.reason = "requestDeadline";
      throw error;
    }
    const timeout = Math.max(1, Math.min(Number(requestTimeoutMs) || 30_000, remaining));
    const body = new URLSearchParams({ client_id: clientId, refresh_token: refreshToken, grant_type: "refresh_token" });
    if (clientSecret) body.set("client_secret", clientSecret);
    const signal = Number(timeout) > 0 &&
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(Math.floor(timeout))
      : undefined;
    let res;
    try {
      res = await fetchImpl(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      // A timeout here must SAY it was a timeout. "fetch failed" sent an
      // operator looking for a network outage when the request was simply
      // never answered.
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      const e = new Error(
        timedOut
          ? `the Google token refresh did not answer within ${Math.ceil(Number(timeout) / 1000)}s. ` +
            "This is usually a transient network fault; re-running the command is safe."
          : `the Google token refresh could not be sent: ${error?.message || error}`
      );
      e.retryable = true;
      e.cause = error;
      throw e;
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (json.error === "invalid_grant" && res.status !== 429 && res.status < 500) {
        const e = new Error(
          "the Google connection is no longer valid and cannot be refreshed. Reconnect with `brain connect google`.\n" +
            "  Common causes: the OAuth consent screen is still in Testing (those refresh tokens expire after 7 days,\n" +
            "  see docs/google-oauth-setup.md), access was revoked at myaccount.google.com/permissions, six months of disuse,\n" +
            "  or a password change with Gmail scopes attached."
        );
        e.needsReauth = true;
        e.provider_help = helpProviderReceipt("google", { code: json.error, message: json.error_description });
        e.providerAuthCode = 'invalid_grant';
        throw e;
      }
      throw new Error(`token refresh failed (${res.status})`);
    }
    cached = json.access_token;
    expiresAt = Date.now() + (json.expires_in || 3600) * 1000;
    return cached;
  };
  return async function getAccessToken({ force = false, deadlineAt = Infinity, now = Date.now } = {}) {
    if (!force && cached && Date.now() < expiresAt - skewMs) return cached;
    if (!inflight) inflight = refresh({ deadlineAt, now }).finally(() => { inflight = null; });
    return inflight;
  };
}
