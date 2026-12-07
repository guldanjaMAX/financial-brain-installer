import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import { cmdConnect, cmdIngestRemote, reportAnticipatedCliFailure } from "../brain.mjs";
import { buildAuthUrl, createTokenProvider, DEFAULT_PORT, loadGoogleCompanyClient,
  pkce, redirectUri, SCOPES } from "../connectors/google-auth.mjs";
import { startSignInHandoff } from "../operations/desktop-browser.mjs";
import { cmdGoogleConnection } from "../operations/google-connection.mjs";
import { renderCliCommands } from "../operations/cli-guidance.mjs";

const companyId = ["1234567890", "-fixturecompany", ".apps.googleusercontent.com"].join("");
const fixtureSecret = ["GOC", "SPX", "-", "fictionalDesktopProofOnly"].join("");
const config = { schema: 1, app_name: "Financial Brain", client_id: "", client_secret: "", review_state: "in_review" };
const setupMessage = "Set up a Google Desktop OAuth client and run " +
  "brain connect google --client-json <file> --scopes drive,gmail. " +
  "See docs/google-oauth-setup.md for Google Workspace and personal Gmail steps.";

async function connect({ args = [], release = config, env = {}, prior, status = { backend: "keychain" },
  platform = "darwin", download, driveAccount = "00000000000000000001", scopes = SCOPES.drive, authorize, identify, kit, kitDownload,
  store = prior ? { google: prior } : {} } = {}) {
  const calls = [];
  const output = [];
  const journal = [];
  let tokens;
  let savedStore;
  const logs = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...parts) => output.push(parts.join(" "));
  let error;
  try {
    await cmdConnect("google", {
      argv: ["node", "brain.mjs", "connect", "google", ...args],
      env,
      withSourceIngestLock: async (_input, action) => action({ assertOwned() {} }),
      readGoogleCompanyClientFile: () => JSON.stringify(release),
      readGoogleClientFile: () => JSON.stringify({ installed: download }),
      readGoogleInstallKitFile: () => {
        if (kitDownload === undefined) throw new Error("Fixture kit unavailable");
        return kitDownload;
      },
      ...(kit ? { installedManifestOptions: { cwd: kit, home: kit, stateDirectory: kit } }
        : { discoverInstalledManifest: () => null }),
      googleTokenStorageStatus: () => status,
      googleStorageOptions: { platform },
      loadGoogleTokens: () => store,
      saveGoogleTokens: (value) => { calls.push("save"); savedStore = structuredClone(value); },
      authorizeGoogle: async (pair) => {
        calls.push(pair);
        tokens = authorize ? await authorize(pair) : {
          access_token: ["ya29.", "fixture-access"].join(""),
          refresh_token: ["1", "//fixture-refresh"].join(""),
          scope: scopes,
        };
        return tokens;
      },
      createGoogleTokenProvider: () => async () => "fixture-old-access",
      readGoogleDriveAccountId: async () => driveAccount,
      fetchConnectedAccountEmail: identify ?? (async () => null),
      write: (line) => output.push(line),
    });
  } catch (cause) {
    error = cause.message;
    reportAnticipatedCliFailure(cause, {
      write: (line) => output.push(line),
      support: {
        command: "connect",
        record: (entry) => { journal.push(entry); return { event_id: "fixture-event" }; },
      },
    });
  } finally {
    [console.log, console.warn, console.error] = logs;
  }
  const printed = [...output, error, JSON.stringify(journal)].join("\n");
  // The requested fallback link necessarily contains the public OAuth client
  // identifier. Only that parameter may appear, only on the authorization URL.
  const withoutPublicId = [...output.map(line => {
    if (!line.startsWith('Sign in here: ')) return line;
    const url = new URL(line.slice('Sign in here: '.length));
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.pathname, '/o/oauth2/v2/auth');
    url.searchParams.delete('client_id');
    return url.href;
  }), error, JSON.stringify(journal)].join('\n');
  for (const value of [companyId, prior?.client_id, download?.client_id, env.GOOGLE_CLIENT_ID]) {
    if (value) assert.ok(!withoutPublicId.includes(value), 'public client identity appears only in the sign-in link');
  }
  for (const value of [fixtureSecret, release?.client_secret, prior?.client_secret,
    download?.client_secret, env.GOOGLE_CLIENT_SECRET,
    tokens?.access_token, tokens?.refresh_token]) {
    if (value) assert.ok(!printed.includes(value), "connection output excludes credential material");
  }
  return { calls, stored: store.google, savedStore, output, error, journal };
}

test("empty company config preserves the setup refusal verbatim", async () => {
  const result = await connect();
  assert.equal(result.error, setupMessage);
  assert.deepEqual(result.calls, []);
  assert.equal(result.stored, undefined);
});

const configured = { ...config, client_id: companyId, client_secret: fixtureSecret };
const ownerId = ["1234567890", "-fixtureownerapp", ".apps.googleusercontent.com"].join("");
const ownerSecret = ["GOC", "SPX", "-", "fictionalOwnerSecretOnly"].join("");

for (const [label, kitId, releaseSecret, notice] of [
  ["matching ID and ID-only release", companyId, "", true],
  ["matching ID and different release secret", companyId, ownerSecret, true],
  ["rotated ID", ownerId, "", true],
  ["identical pair", companyId, fixtureSecret, false],
]) {
  test(`install kit follows release policy for ${label}`, async () => {
    const kit = mkdtempSync(join(tmpdir(), "fb-google-kit-policy-"));
    try {
      writeFileSync(join(kit, "brain.manifest.json"), JSON.stringify({ operations: { google_connect: "ours" } }));
      const result = await connect({
        kit, kitDownload: JSON.stringify({ installed: { client_id: kitId, client_secret: fixtureSecret } }),
        release: { ...configured, client_secret: releaseSecret },
      });
      assert.equal(result.error, undefined);
      assert.ok(result.calls[0]?.clientId === companyId, "authorization uses the release ID");
      assert.ok(result.calls[0]?.clientSecret === (releaseSecret || null), "authorization uses the release secret policy");
      assert.ok(result.savedStore?.google.client_id === companyId &&
        result.savedStore.google.client_secret === (releaseSecret || null), "the saved grant uses the release pair");
      assert.equal(result.savedStore.google.client_origin, "company");
      const output = result.output.join("\n");
      assert.ok(!output.includes(kitId), "connection output excludes the kit ID");
      assert.equal(/this release.*install kit/i.test(output), notice);
    } finally {
      rmSync(kit, { recursive: true, force: true });
    }
  });
}
const ownerDownload = { client_id: ownerId, client_secret: ownerSecret };
const ownerStored = { ...ownerDownload, scopes: ["drive"], client_origin: "own" };
const companyStored = { client_id: "old-company-fixture", client_secret: ownerSecret, scopes: ["drive"], client_origin: "company" };
const env = { GOOGLE_CLIENT_ID: "launcher-fixture", GOOGLE_CLIENT_SECRET: ownerSecret };

test("switching to a distinct owner app cannot erase withdrawn company provenance", async () => {
  const store = { google: { ...companyStored, client_id: companyId } };
  const args = ["--app", "own", "--client-json", "fixture.json"];
  const switched = await connect({ store, args, download: ownerDownload, platform: "linux" });
  assert.equal(switched.error, undefined);
  assert.equal(switched.stored.client_origin, "own");
  const retry = await connect({ store: switched.savedStore, args, download: configured, platform: "linux" });
  assert.equal(retry.error, "Choose a client from your own Google app.");
  assert.equal(retry.calls.length, 0);
  assert.equal(retry.stored.client_origin, "own");
  const launcher = await connect({
    store: switched.savedStore, env: { GOOGLE_CLIENT_ID: companyId }, platform: "linux",
  });
  assert.match(launcher.error, /no longer configured/);
  assert.equal(launcher.calls.length, 0);
});

for (const [label, choice, file, prior, expected] of [
  ["new owner chose ours", "ours", "valid", undefined, "company"],
  ["new owner chose own", "own", "valid", undefined, "manual"],
  ["existing own app with an ours preference", "ours", "valid", ownerStored, "own"],
  ["legacy unmarked own app with an ours preference", "ours", "valid", { ...ownerDownload, scopes: ["drive"] }, "own"],
  ["existing manifest has no recorded choice", undefined, "valid", undefined, "manual"],
  ["new owner has no kit download", "ours", undefined, undefined, "fallback"],
  ["new owner has a malformed kit download", "ours", "invalid", undefined, "fallback"],
  ["new owner has a kit download with an invalid client pair", "ours", "wrong-client", undefined, "fallback"],
]) {
  test(`install kit: ${label}`, async () => {
    const kit = mkdtempSync(join(tmpdir(), "fb-google-kit-"));
    try {
      writeFileSync(join(kit, "brain.manifest.json"), JSON.stringify({ operations: { google_connect: choice } }));
      const installed = file === "wrong-client" ? { ...configured, client_secret: "invalid" } : configured;
      const kitDownload = !file ? undefined :
        file === "invalid" ? `invalid ${fixtureSecret}` : JSON.stringify({ installed });
      const result = await connect({ prior, kit, kitDownload, release: choice === "own" ? configured : config });
      if (expected === "own" || expected === "company") {
        assert.equal(result.error, undefined);
        assert.equal(result.stored.client_origin, expected);
        assert.ok(result.calls[0].clientId === (expected === "own" ? ownerId : companyId));
        if (expected === "company") assert.ok(result.calls[0].clientSecret === fixtureSecret);
      } else {
        assert.equal(result.error, setupMessage);
        assert.equal(result.calls.length, 0);
      }
      assert.equal(result.output.filter((line) => /install kit/i.test(line)).length, expected === "fallback" ? 1 : 0);
      if (expected === "fallback") {
        const fallback = await connect({ kit, kitDownload, release: { ...configured, client_secret: "" } });
        assert.equal(fallback.error, undefined);
        assert.ok(fallback.calls[0]?.clientId === companyId);
        assert.equal(fallback.calls[0]?.clientSecret, null);
        assert.equal(fallback.stored?.client_origin, "company");
      }
      if (expected === "company") {
        const args = ["--manifest", join(kit, "brain.manifest.json")];
        const unsupported = await connect({ kit, kitDownload, args, platform: "linux", status: { backend: "file" } });
        assert.match(unsupported.error, /protected store/);
        assert.equal(unsupported.calls.length, 0);
        const failed = await connect({ kit, kitDownload, args, authorize: async () => { throw new Error(fixtureSecret); } });
        assert.match(failed.error, /Could not complete Google sign-in/);
        assert.equal(failed.calls.length, 1);
        assert.equal(failed.savedStore, undefined);
      }
    } finally {
      rmSync(kit, { recursive: true, force: true });
    }
  });
}

const withdrawnRows = [];
for (const source of ["saved", "launcher ID", "launcher pair", "download"])
  for (const app of [undefined, "own"])
    for (const storedSecret of [null, ownerSecret])
      for (const release of source === "saved" ? [config] : [config, configured])
        withdrawnRows.push({ source, app, storedSecret, release });

let withdrawalSeed = 0x436b290f;
for (let index = withdrawnRows.length - 1; index > 0; index--) {
  withdrawalSeed = (Math.imul(withdrawalSeed, 1664525) + 1013904223) >>> 0;
  const swap = withdrawalSeed % (index + 1);
  [withdrawnRows[index], withdrawnRows[swap]] = [withdrawnRows[swap], withdrawnRows[index]];
}

const retiredId = ["1234567890", "-fixtureretiredapp", ".apps.googleusercontent.com"].join("");
for (const [index, { source, app, storedSecret, release }] of withdrawnRows.entries()) {
  test(`withdrawn company ID row ${index + 1} (${source})`, async () => {
    const prior = { ...companyStored, client_id: retiredId, client_secret: storedSecret };
    const args = ["--scopes", "drive", ...(app ? ["--app", app] : []),
      ...(source === "download" ? ["--client-json", "fixture.json"] : [])];
    const input = (client_id) => ({
      args,
      prior,
      release,
      download: { ...ownerDownload, client_id },
      env: source.startsWith("launcher") ? {
        GOOGLE_CLIENT_ID: client_id,
        ...(source === "launcher pair" ? { GOOGLE_CLIENT_SECRET: ownerSecret } : {}),
      } : {},
    });
    const options = input(prior.client_id);
    const control = await connect(source === "saved"
      ? { ...input(ownerId), prior: ownerStored }
      : input(ownerId));
    assert.equal(control.error, undefined);
    assert.equal(control.calls.length, 2);
    assert.ok(control.calls[0].clientId === ownerId);
    assert.equal(control.stored.client_origin, "own");

    const refusal = await connect(options);
    const expected = source === "saved" ? setupMessage : app === "own"
      ? "Choose a client from your own Google app."
      : "This Google client is no longer configured for the Financial Brain app. Use --stored-client to reconnect.";
    assert.equal(refusal.error, expected);
    assert.equal(refusal.journal.length, 1);
    assert.deepEqual(refusal.calls, []);
    assert.ok(refusal.stored === options.prior, "prior record untouched");

    const stored = await connect({ release, prior, args: ["--stored-client", "--scopes", "drive"] });
    assert.equal(stored.error, undefined);
    assert.equal(stored.calls.length, 2);
    assert.ok(stored.calls[0].clientId === (release === configured ? companyId : prior.client_id));
    assert.ok(stored.calls[0].clientSecret === (release === configured ? fixtureSecret : storedSecret));
    assert.equal(stored.stored.client_origin, "company");
  });
}

test("Google setup instructions describe partial replacement and explicit stored-client reconnect", async () => {
  const guide = readFileSync(new URL("../docs/google-oauth-setup.md", import.meta.url), "utf8");
  const step = guide.split("## Connect from your computer")[1].match(/^3\. .+/m)[0];
  const command = step.match(/`brain connect google ([^`]*--scopes [^`]+)`/)[1];
  const prior = { ...ownerStored, scopes: ["drive", "gmail", "calendar"] };
  const result = await connect({ args: command.split(" "), prior, scopes: SCOPES.drive });
  assert.equal(result.error, undefined);
  assert.equal(result.calls.length, 2);
  assert.deepEqual(result.stored.scopes, ["drive"]);
  assert.match(step, /replaces your existing connection with the sources Google granted/);
  assert.match(step, /If Google grants none, Brain keeps your existing connection/);
  assert.match(command, /--stored-client --scopes drive,gmail,calendar/);
});

const rows = [];
for (const download of [false, true])
  for (const stored of [false, true])
    for (const launcher of [false, true])
      for (const prior of [undefined, ownerStored, companyStored, { ...ownerStored, client_origin: undefined }])
        for (const release of [config, configured])
          for (const app of [undefined, "company", "own"])
            for (const testing of [false, true])
              rows.push({ download, stored, launcher, prior, release, app, testing });

let seed = 0x436a7e51;
for (let index = rows.length - 1; index > 0; index--) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  const swap = seed % (index + 1);
  [rows[index], rows[swap]] = [rows[swap], rows[index]];
}

for (const [index, row] of rows.entries()) {
  test(`Google client precedence row ${index + 1}`, async () => {
    const { download, stored, launcher, prior, release, app, testing } = row;
    const args = [
      ...(download ? ["--client-json", "fixture.json"] : []),
      ...(stored ? ["--stored-client"] : []),
      ...(app ? ["--app", app] : []),
      ...(testing ? ["--testing"] : []),
    ];
    const choices = [
      [app === "company", release === configured && "company"],
      [download, "download"],
      [stored, prior === companyStored ? "previous company" : prior && "previous own"],
      [launcher, "launcher"],
      [!!prior && prior !== companyStored, "previous own"],
      [app !== "own" && release === configured, "company"],
    ];
    const expected = choices.find(([eligible]) => eligible)?.[1];
    const company = typeof expected === "string" && expected.includes("company");
    const result = await connect({ args, release, prior, download: ownerDownload, env: launcher ? env : {} });
    const refuse = (stored && download) || (app === "company" && (stored || download || testing)) ||
      !expected || (company && (app === "own" || testing));
    if (refuse) {
      assert.ok(result.error, "selection refused");
      assert.equal(result.journal.length, 1);
      assert.deepEqual(result.calls, []);
      assert.ok(result.stored === prior, "prior record untouched");
      const control = await connect({ args: ["--app", "own", "--client-json", "fixture.json"],
        release, prior, download: ownerDownload });
      assert.equal(control.error, undefined);
      assert.equal(control.calls.length, 2);
      return;
    }
    const ids = {
      company: companyId, download: ownerId, launcher: env.GOOGLE_CLIENT_ID,
      "previous own": ownerId, "previous company": release === configured ? companyId : companyStored.client_id,
    };
    const id = ids[expected];
    assert.equal(result.error, undefined);
    assert.equal(result.calls.length, 2);
    assert.ok(result.calls[0].clientId === id, "selected client matches");
    assert.ok(result.calls[0].clientSecret === (id === companyId ? fixtureSecret : ownerSecret), "paired secret matches");
    assert.equal(result.stored.client_origin, company ? "company" : "own");
    assert.equal(result.stored.oauth_testing === true, testing);
  });
}

test("legacy matching company ID and fresh company config do not inherit stored or ambient secrets", async () => {
  const release = { ...configured, client_secret: "" };
  const prior = { client_id: companyId, client_secret: fixtureSecret, scopes: ["drive"], oauth_testing: true };
  for (const args of [[], ["--stored-client"], ["--app", "company"]]) {
    const result = await connect({ args, release, prior, env: { GOOGLE_CLIENT_SECRET: ownerSecret } });
    assert.equal(result.error, undefined);
    assert.equal(result.stored.client_origin, "company");
    assert.equal(result.stored.client_secret, null);
    assert.equal(result.stored.oauth_testing, undefined);
  }
  for (const options of [
    { args: ["--app", "company"], release, prior: ownerStored, env: { GOOGLE_CLIENT_SECRET: ownerSecret } },
    { release, prior, env: { GOOGLE_CLIENT_ID: ownerId } },
    { release, prior: ownerStored, env: { GOOGLE_CLIENT_ID: companyId } },
    { release, prior, env: { GOOGLE_CLIENT_ID: companyId } },
    { release, prior, env: { GOOGLE_CLIENT_ID: companyId, GOOGLE_CLIENT_SECRET: ownerSecret } },
  ]) {
    const result = await connect(options);
    assert.equal(result.error, undefined);
    assert.equal(result.stored.client_secret, null);
  }
  const currentPair = await connect({
    release: configured, prior,
    env: { GOOGLE_CLIENT_ID: companyId, GOOGLE_CLIENT_SECRET: ownerSecret },
  });
  assert.equal(currentPair.error, undefined);
  assert.ok(currentPair.calls[0].clientSecret === fixtureSecret, "authorization uses the current release pair");
});

test("invalid company config refuses with fixed words while owner credentials remain usable", async () => {
  const syntheticId = ["123456789012", "-fixturefixturefixturefixtureabcd",
    ".apps.googleusercontent.com"].join("");
  const client = loadGoogleCompanyClient(() => JSON.stringify({ ...config, client_id: syntheticId }));
  assert.ok(client?.clientId === syntheticId, "synthetic ID passes the Desktop shape");
  for (const release of [
    { ...configured, extra: fixtureSecret }, { ...configured, client_id: 2 },
    { ...configured, client_id: "bad shape" }, { ...configured, client_secret: "invalid" },
    { ...configured, review_state: "done" }, { ...config, client_secret: fixtureSecret }, null,
  ]) {
    const refusal = await connect({ release });
    assert.match(refusal.error, /configuration could not be read/);
    assert.deepEqual(refusal.calls, []);
    assert.equal(refusal.stored, undefined);
    const control = await connect({ release, prior: ownerStored });
    assert.equal(control.error, undefined);
    assert.equal(control.stored.client_origin, "own");
  }
  assert.throws(() => loadGoogleCompanyClient(() => { throw new Error(fixtureSecret); }),
    /^Error: The Financial Brain Google app configuration could not be read\./);
});

test("a matching company ID always uses the release pair", async () => {
  const release = { ...configured, client_secret: "" };
  const oldPair = { client_id: companyId, client_secret: ownerSecret };
  for (const options of [
    { args: ["--client-json", "fixture.json"], download: oldPair },
    { prior: { ...oldPair, client_origin: "own" } },
    { args: ["--stored-client", "--scopes", "drive"], prior: { ...oldPair, client_origin: "own" } },
  ]) {
    const result = await connect({ ...options, release });
    assert.equal(result.error, undefined);
    assert.equal(result.stored.client_origin, "company");
    assert.ok(result.calls[0].clientSecret === null, "authorization uses the release pair");
    assert.ok(result.stored.client_secret === null, "saved grant uses the release pair");
  }
});

for (const [platform, status, protectedStore] of [
  ["darwin", { backend: "file" }, false],
  ["linux", { backend: "file" }, false],
  ["darwin", { backend: "keychain" }, true],
  ["win32", { backend: "file", encrypted: true }, true],
]) {
  test(`Google app storage on ${platform}/${status.backend}`, async () => {
    const options = { release: configured, platform, status };
    const company = await connect(options);
    if (protectedStore) {
      assert.equal(company.error, undefined);
      assert.equal(company.stored.client_origin, "company");
    } else {
      assert.match(company.error, /needs this computer's protected store\. Nothing was changed\./);
      assert.equal(company.stored, undefined);
      assert.deepEqual(company.calls, []);
    }
    const owner = await connect({ ...options, prior: ownerStored });
    assert.equal(owner.error, undefined);
    assert.equal(owner.stored.client_origin, "own");
  });
}

test("company-marked records refresh using the stored pair with or without a secret", async () => {
  for (const client_secret of [fixtureSecret, null]) {
    const result = await connect({ release: { ...configured, client_secret: client_secret ?? "" } });
    const { client_id, refresh_token, client_origin } = result.stored;
    assert.equal(client_origin, "company");
    const provider = createTokenProvider({
      clientId: client_id, clientSecret: result.stored.client_secret, refreshToken: refresh_token,
      fetchImpl: async (_url, { body }) => {
        assert.ok(body.get("client_id") === companyId && body.get("refresh_token") === refresh_token);
        assert.ok(body.get("client_secret") === client_secret);
        return { ok: true, json: async () => ({ access_token: ["ya29.", "refresh-control"].join("") }) };
      },
    });
    assert.ok(await provider());
    const status = [];
    let refreshCalls = 0;
    const access = ["ya29.", "connection-check"].join("");
    assert.equal(await cmdGoogleConnection([], {
      loadStore: () => ({ google: result.stored }),
      fetchImpl: async (_url, { method, body, headers }) => {
        if (method === "POST") {
          refreshCalls++;
          assert.ok(body.get("client_id") === client_id && body.get("client_secret") === client_secret &&
            body.get("refresh_token") === refresh_token);
          return { ok: true, json: async () => ({ access_token: access }) };
        }
        assert.ok(headers.authorization === `Bearer ${access}`);
        return { ok: true };
      },
      write: (line) => status.push(line),
    }), 0);
    assert.equal(refreshCalls, 1);
    assert.deepEqual(status, ["Drive: still connected"]);
  }
});

test("company consent uses the system browser, S256, loopback, state and exactly the read-only grants", async () => {
  const source = readFileSync(new URL("../connectors/google-auth.mjs", import.meta.url), "utf8");
  const callbackSource = source.slice(source.indexOf("const escapePageText"),
    source.indexOf("export async function exchangeCode"))
    .replace("export async function authorize", "async function authorize");
  const permissions = [
    "https://www.googleapis.com/auth/drive.readonly",
    "https://www.googleapis.com/auth/gmail.readonly",
    "https://www.googleapis.com/auth/calendar.events.readonly",
  ];
  for (const kind of ["complete", "wrong state", "missing permission"]) {
    let browserUrl;
    let exchanges = 0;
    let callbackStatus;
    const authorize = runInNewContext(`${callbackSource}\nauthorize`, {
      URL, DEFAULT_PORT, pkce, buildAuthUrl, redirectUri,
      b64url: (buffer) => buffer.toString("base64url"),
      randomBytes: (length) => Buffer.alloc(length, 1),
      startSignInHandoff: (url, options) => startSignInHandoff(url, {
        ...options, launch: link => { browserUrl = new URL(link); return true; },
      }),
      createServer: (handle) => ({
        on() {}, close() {},
        listen(port, host, ready) {
          assert.equal(host, "127.0.0.1");
          ready();
          const params = browserUrl.searchParams;
          assert.ok(params.get("client_id") === companyId);
          assert.equal(params.get("redirect_uri"), `http://127.0.0.1:${port}`);
          assert.equal(params.get("code_challenge_method"), "S256");
          assert.equal(params.get("access_type"), "offline");
          assert.equal(params.get("prompt"), "consent");
          assert.deepEqual(params.get("scope").split(" "), permissions);
          assert.equal(Buffer.from(params.get("state"), "base64url").length, 16);
          const query = new URLSearchParams({
            code: "loopback-fixture",
            state: kind === "wrong state" ? "different" : params.get("state"),
          });
          handle({ url: `/?${query}` }, {
            writeHead(status) { callbackStatus = status; return { end() {} }; },
          });
        },
      }),
      exchangeCode: async ({ verifier }) => {
        exchanges++;
        assert.equal(browserUrl.searchParams.get("code_challenge"),
          createHash("sha256").update(verifier).digest("base64url"));
        return {
          access_token: ["ya29.", "loopback-access"].join(""),
          refresh_token: ["1", "//loopback-refresh"].join(""),
          scope: (kind === "missing permission" ? permissions.slice(0, 2) : permissions).join(" "),
        };
      },
    });
    const result = await connect({ args: ["--scopes", "drive,gmail,calendar"], release: configured, authorize });
    assert.equal(callbackStatus, kind === "wrong state" ? 400 : 200);
    assert.equal(exchanges, kind === "wrong state" ? 0 : 1);
    if (kind !== "wrong state") {
      assert.equal(result.error, undefined);
      assert.equal(result.stored.client_origin, "company");
      assert.deepEqual(result.stored.scopes, kind === "complete" ? ["drive", "gmail", "calendar"] : ["drive", "gmail"]);
      if (kind === "missing permission") assert.match(result.output.join("\n"), /Google did not grant access to calendar/);
    } else {
      assert.match(result.error, /state mismatch/);
      assert.equal(result.stored, undefined);
      assert.equal(result.calls.length, 1);
    }
  }
});

test("release setter atomically saves only the public ID and clears the config", async () => {
  const { setGoogleCompanyClient } = await import("../scripts/set-google-company-client.mjs");
  const dir = mkdtempSync(join(tmpdir(), "google-app-fixture-"));
  const path = join(dir, "config.json");
  const read = () => JSON.stringify({ installed: { client_id: companyId, client_secret: fixtureSecret } });
  try {
    let candidate;
    setGoogleCompanyClient(["--client-json", "fixture.json"], {
      read, path, write: (_path, bytes) => { candidate = JSON.parse(bytes); },
    });
    assert.ok(candidate?.client_secret === "", "the default setter must exclude the client secret");
    for (const [args, present, expected] of [
      [["--client-json", "fixture.json"], "no", { ...configured, client_secret: "" }],
      [["--client-json", "fixture.json", "--without-secret"], "no", { ...configured, client_secret: "" }],
      [["--clear"], "no", config],
    ]) {
      assert.equal(setGoogleCompanyClient(args, { read, path }),
        `Financial Brain Google app configuration saved. Secret present ${present}.`);
      assert.ok(JSON.stringify(JSON.parse(readFileSync(path, "utf8"))) === JSON.stringify(expected));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("configured release connects and saves company provenance with no owner client", async () => {
  const result = await connect({ release: { ...config, client_id: companyId } });
  assert.equal(result.error, undefined);
  assert.ok(result.calls[0]?.clientId === companyId);
  assert.equal(result.stored?.client_origin, "company");
  assert.match(result.output.join("\n"), /through the Financial Brain Google app/);
});
test("release setter refuses a web download and preserves the config", async () => {
  const { setGoogleCompanyClient } = await import("../scripts/set-google-company-client.mjs");
  const installed = { client_id: companyId, client_secret: fixtureSecret };
  let writes = 0;
  assert.throws(() => setGoogleCompanyClient(["--client-json", "fixture.json"], {
    read: () => JSON.stringify({ installed, web: installed }),
    write: () => { writes++; },
  }), /Google Desktop OAuth client/);
  assert.equal(writes, 0);
});

test("shared prose leaves Desktop client IDs to release configuration", () => {
  for (const path of ["../connectors/google-auth.mjs", "../docs/README-developer.md"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.ok(!/\b[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com\b/.test(source),
      "release client ID is absent from shared prose");
  }
});

test("output guard catches either credential returned by custom authorization", async () => {
  const access = ["ya29.", "privacy-probe"].join("");
  const refresh = ["1", "//privacy-probe"].join("");
  for (const leaked of [access, refresh]) {
    await assert.rejects(connect({
      release: configured,
      authorize: async () => {
        console.log(leaked);
        return { access_token: access, refresh_token: refresh, scope: SCOPES.drive };
      },
    }), /output excludes credential material/);
  }
});

test("an exact supported grant returned outside the current request is saved", async () => {
  const result = await connect({
    release: configured,
    scopes: `${SCOPES.drive} ${SCOPES.gmail}`,
  });
  assert.deepEqual(result.calls[0].scopes, [SCOPES.drive]);
  assert.deepEqual(result.stored.scopes, ["drive", "gmail"]);
});

const consentSources = ["drive", "gmail", "calendar"];
for (const [label, granted] of [
  ["all", consentSources], ["none", []],
  ...consentSources.map(missing => [`without ${missing}`, consentSources.filter(name => name !== missing)]),
]) {
  test(`granular consent ${label} only enables exact read-only grants`, async () => {
    const args = ["--scopes", consentSources.join(",")];
    const run = async (allowed, scopeOverride) => {
      const identity = [];
      const result = await connect({
        args, release: configured,
        scopes: scopeOverride === undefined ? [
          ...allowed.map(name => SCOPES[name]),
          ...consentSources.filter(name => !allowed.includes(name)).map(name => SCOPES[name].replace(/\.readonly$/, "")),
        ].join(" ") : scopeOverride,
        identify: async (_token, names) => { identity.push(...names); return null; },
      });
      assert.deepEqual(result.calls[0]?.scopes, consentSources.map(name => SCOPES[name]));
      assert.deepEqual(identity, allowed);
      const requests = [];
      let refreshes = 0;
      await cmdGoogleConnection([], {
        loadStore: () => ({ google: result.stored }),
        fetchImpl: async (url, { method }) => {
          if (method === "POST") {
            refreshes++;
            return { ok: true, json: async () => ({ access_token: ["ya29.", "fixture-check"].join("") }) };
          }
          requests.push(new URL(url).pathname.split("/")[1]);
          return { ok: true };
        },
        write() {},
      });
      assert.equal(refreshes, allowed.length ? 1 : 0);
      assert.deepEqual(requests.sort(), [...allowed].sort());
      if (allowed.length) {
        assert.equal(result.error, undefined);
        assert.deepEqual(result.stored.scopes, allowed);
      } else {
        assert.equal(result.stored, undefined);
        assert.equal(result.calls.length, 1);
      }
      const missing = consentSources.filter(name => !allowed.includes(name));
      const text = result.output.join("\n");
      if (missing.length) {
        // Partial grants use the injected writer. With no grants, the CLI error reporter renders the line.
        const notice = `Google did not grant access to ${missing.join(", ")}, so run brain connect google --scopes drive,gmail,calendar and approve access to reconnect.`;
        assert.ok(text.includes(allowed.length ? notice : renderCliCommands(notice)));
      } else {
        assert.doesNotMatch(text, /did not grant/);
      }
    };
    await run(consentSources);
    await run(granted);
    if (!granted.length) {
      await run(granted, "");
      await run(granted, null);
    }
  });
}

test('Drive identity: local reconnect retains its stable account and increments grant generation',async()=>{
 const prior={client_id:ownerId,client_secret:ownerSecret,refresh_token:'fixture-old-refresh',scopes:['drive'],drive_account_id:'00000000000000000001',grant_generation:4};
 const r=await connect({args:['--stored-client'],prior});assert.equal(r.error,undefined);
 assert.equal(r.savedStore.google.drive_account_id,prior.drive_account_id);assert.equal(r.savedStore.google.grant_generation,5);
});
test('Drive identity: a second local Google account cannot replace the saved Drive grant',async()=>{
 const prior={client_id:ownerId,client_secret:ownerSecret,refresh_token:'fixture-old-refresh',scopes:['drive'],drive_account_id:'00000000000000000001',grant_generation:4};
 const r=await connect({args:['--stored-client'],prior,driveAccount:'00000000000000000002'});
 assert.ok(r.calls.some(c=>typeof c==='object'),'real consent decision reached');
 assert.match(r.error,/different Google account/i);assert.ok(!r.calls.includes('save'));assert.deepEqual(r.stored,prior);
});

test('Drive identity: the real local loader fences an account switch before its capability or content reads',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'drive-account-source-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const manifestPath=join(dir,'brain.manifest.json');writeFileSync(manifestPath,'{}');
 const manifest={brain:{domain:'brain.invalid'},corpora:{google_drive:{enabled:true,root_folder_ids:['approved']}},safety:{ocr:{enabled:false}}};
 const state={version:1,done:{},skipped:{},sync_token:'fixture-checkpoint',drive_account_id:'00000000000000000001',drive_grant_generation:1};
 let checked=0,reached=0,saved=0;const getToken=async()=> 'fixture-access';
 getToken.driveIdentity=async()=>{checked++;return {account_id:'00000000000000000002',grant_generation:2};};
 const options={getAccessToken:getToken,bindDriveSourceAccount:async()=>{reached++;throw Error('fixture-binding-reached');},withSourceIngestLock:async(_i,run)=>run({assertOwned(){}}),
 resolveBaseUrl:async()=> 'https://brain.invalid',resolveAdminKey:()=> 'fixture-admin',
 ingestLib:async()=>({loadState:()=>state,saveState:()=>{saved++;}}),
 verifyDriveIncrementalWorker:async()=>{reached++;throw Error('fixture-capability-reached');}};
 await assert.rejects(()=>cmdIngestRemote(manifest,manifestPath,{from:'drive'},options),/different Google account/i);
 assert.equal(checked,1,'real local account decision reached');assert.equal(reached,0);assert.equal(saved,0);assert.equal(state.sync_token,'fixture-checkpoint');
 getToken.driveIdentity=async()=>({account_id:'00000000000000000001',grant_generation:2});
 await assert.rejects(()=>cmdIngestRemote(manifest,manifestPath,{from:'drive'},options),/fixture-binding-reached/);
 assert.equal(reached,1,'same-account control reached the real next decision');assert.equal(state.sync_token,'fixture-checkpoint');assert.equal(state.drive_grant_generation,1);assert.equal(saved,0,'remote admission precedes local checkpoint changes');
});

for(const id of ['', ' 00000000000000000001', '00000000000000000001 ', 1, null, 'a'.repeat(257)])test('Drive identity: invalid provider account identity is never normalized or accepted '+JSON.stringify(id)?.slice(0,35),async()=>{
 const {readDriveAccountId}=await import('../worker/src/lib/drive-account-identity.js');let reads=0;
 await assert.rejects(()=>readDriveAccountId('fixture-access',async()=>{reads++;return Response.json({user:{permissionId:id,emailAddress:'same@example.invalid'}});}),/could not be verified/);
 assert.equal(reads,1,'real identity response validation reached');
});
test('Drive identity: account verification requests only permissionId and keeps email changes irrelevant',async()=>{
 const {readDriveAccountId}=await import('../worker/src/lib/drive-account-identity.js');let calls=0;
 for(const emailAddress of ['first@example.invalid','second@example.invalid'])assert.equal(await readDriveAccountId('fixture-access',async(url,options)=>{
  calls++;assert.equal(new URL(url).searchParams.get('fields'),'user(permissionId)');assert.equal(options.redirect,'error');assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.Authorization,'Bearer fixture-access');return Response.json({user:{permissionId:'00000000000000000001',emailAddress}});
 }),'00000000000000000001');assert.equal(calls,2);
});
for(const kind of ['denied','oversized','malformed','redirected'])test('Drive identity: '+kind+' identity response preserves a private actionable failure',async()=>{
 const {readDriveAccountId}=await import('../worker/src/lib/drive-account-identity.js');let reads=0;
 await assert.rejects(()=>readDriveAccountId('fixture-access',async()=>{reads++;
  if(kind==='denied')return new Response('fixture-private-error',{status:403});
  if(kind==='oversized')return new Response('x'.repeat(16385));
  if(kind==='malformed')return new Response('{fixture-private-error');
  const response=Response.json({user:{permissionId:'00000000000000000001'}});Object.defineProperty(response,'redirected',{value:true});return response;
 }),error=>error.code==='drive_identity_unverified' && !error.message.includes('fixture-private-error'));
 assert.equal(reads,1,'provider boundary reached');
});

test('Drive identity: reconnect retains original-grant proof without promoting a new grant into legacy proof',async()=>{
 const legacy={client_id:ownerId,client_secret:ownerSecret,refresh_token:'fixture-old-refresh',scopes:['drive']};
 const upgraded=await connect({args:['--stored-client'],prior:legacy});assert.equal(upgraded.error,undefined);assert.equal(upgraded.savedStore.google.drive_legacy_verified,true);
 const fresh=await connect({args:['--client-json','fixture.json'],download:{client_id:ownerId,client_secret:ownerSecret}});
 assert.equal(fresh.error,undefined);assert.equal(fresh.savedStore.google.drive_legacy_verified,false);
 const repeated=await connect({args:['--stored-client'],store:fresh.savedStore});assert.equal(repeated.error,undefined);assert.equal(repeated.savedStore.google.drive_legacy_verified,false);
});
