import assert from "node:assert/strict";
import test from "node:test";
import { classifyCliCredentialBoundary, cmdConnect, runCliCommandWithCredentialBoundary } from "../brain.mjs";
import { SCOPES } from "../connectors/google-auth.mjs";

const start = Date.UTC(2026, 10, 23, 15);
const day = 86_400_000;
const all = ["drive", "gmail", "calendar"];
const google = {
  client_id: "pilot.apps.googleusercontent.com",
  client_secret: "synthetic-client-value",
  refresh_token: "synthetic-refresh-value",
  scopes: all,
  connected_at: new Date(start).toISOString(),
};

test("Google consent and durability checks bypass Cloudflare credential discovery", async () => {
  for (const [name, args] of [["google-connection", ["--day-8"]], ["connect", ["google", "--stored-client"]]]) {
    const command = classifyCliCredentialBoundary(name, args);
    const result = await runCliCommandWithCredentialBoundary(command, () => "ran", {
      withWranglerSession: () => assert.fail("local Google consent and checks must bypass Wrangler"),
    });
    assert.equal(result, "ran");
  }
});

async function check(at, { args = ["--day-8"], record = google, rejected, denied, missingToken } = {}) {
  const { cmdGoogleConnection } = await import("../operations/google-connection.mjs");
  const requests = [];
  const lines = [];
  const status = await cmdGoogleConnection(args, {
    now: () => at,
    loadStore: () => ({ google: Object.freeze(record) }),
    write: line => lines.push(line),
    fetchImpl: async (url, options) => {
      requests.push(new URL(url).pathname);
      if (requests.length === 1) {
        assert.equal(options.body.get("grant_type"), "refresh_token");
        assert.ok(options.body.get("client_secret") === google.client_secret);
        return rejected
          ? Response.json({ error: rejected }, { status: 400 })
          : Response.json(missingToken ? {} : { access_token: "synthetic-access-value" });
      }
      assert.ok(options.headers.authorization === "Bearer synthetic-access-value");
      assert.equal(options.method, "GET");
      return new Response(null, { status: url.includes(denied ?? "invalid.example") ? 403 : 200 });
    },
  });
  return { status, lines, requests };
}

test("day eight requires seven full days and performs one fresh exchange and three reads", async () => {
  const early = await check(start + 7 * day - 1);
  assert.deepEqual(early.requests, []);
  assert.equal(early.status, 1);
  assert.match(early.lines.join(" "), /day 8/i);
  const ready = await check(start + 7 * day);
  assert.deepEqual(ready.requests.sort(), [
    "/calendar/v3/calendars/primary/events", "/drive/v3/about", "/gmail/v1/users/me/profile", "/token",
  ]);
  assert.equal(ready.status, 0);
  assert.deepEqual(ready.lines, ["Drive: still connected", "Gmail: still connected", "Calendar: still connected"]);
});

test("invalid grant reports expired for all sources without requesting content", async () => {
  const result = await check(start + 8 * day, { rejected: "invalid_grant" });
  assert.deepEqual(result.requests, ["/token"]);
  assert.equal(result.status, 1);
  assert.deepEqual(result.lines.slice(0, 3), ["Drive: expired", "Gmail: expired", "Calendar: expired"]);
});

test("missing grant, partial grant and provider failure cannot pass the pilot", async () => {
  const disconnected = await check(start + 8 * day, { record: null });
  assert.equal(disconnected.status, 1);
  assert.deepEqual(disconnected.requests, []);
  const partial = await check(start + 8 * day, { record: { ...google, scopes: ["drive"] } });
  assert.match(partial.lines.join(" "), /Gmail: not connected/);
  assert.equal(partial.status, 1);
  const denied = await check(start + 8 * day, { denied: "/gmail/" });
  assert.match(denied.lines.join(" "), /Gmail: could not verify/);
  assert.equal(denied.status, 1);
  const rejected = await check(start + 8 * day, { rejected: "temporarily_unavailable" });
  assert.match(rejected.lines.join(" "), /could not verify/);
  assert.doesNotMatch(rejected.lines.join(" "), /expired/);
  assert.equal(rejected.status, 1);
  const missing = await check(start + 8 * day, { missingToken: true });
  assert.deepEqual(missing.requests, ["/token"]);
  assert.equal(missing.status, 1);
});

test("Testing warning starts after six days and is absent for other grants", async () => {
  const record = { ...google, oauth_testing: true };
  const before = await check(start + 6 * day - 1, { args: [], record });
  assert.doesNotMatch(before.lines.join(" "), /Reconnect my Google sources/);
  const due = await check(start + 6 * day, { args: [], record });
  assert.match(due.lines.join(" "), /Reconnect my Google sources/);
  assert.match(due.lines.join(" "), /2026-11-30T15:00:00.000Z/);
  const personal = await check(start + 6 * day, { args: [] });
  assert.doesNotMatch(personal.lines.join(" "), /Reconnect my Google sources/);
});

test("Desktop setup and weekly reconnect preserve client custody and source coverage", async () => {
  let stored;
  let grantAll = true;
  let now = start;
  const lines = [];
  const options = {
    env: {},
    now: () => now,
    write: line => lines.push(line),
    withSourceIngestLock: (_options, run) => run({ assertOwned() {} }),
    loadGoogleTokens: () => ({ google: stored }),
    saveGoogleTokens: store => { stored = store.google; },
    readGoogleClientFile: () => JSON.stringify({ installed: google }),
    authorizeGoogle: async ({ clientId, clientSecret, scopes }) => {
      assert.ok(clientId === google.client_id && clientSecret === google.client_secret);
      assert.deepEqual(scopes, all.map(name => SCOPES[name]));
      return { refresh_token: google.refresh_token, scope: grantAll ? scopes.join(" ") : scopes[0] };
    },
    readGoogleDriveAccountId: async () => "00000000000000000001",
      createGoogleTokenProvider: () => async () => "fixture-old-access",
      fetchConnectedAccountEmail: async () => null,
  };
  const run = (...flags) => cmdConnect("google", { ...options, argv: ["node", "brain", "connect", "google", ...flags] });
  await run("--client-json", "private.json", "--scopes", all.join(","));
  assert.equal(stored.oauth_testing, undefined);
  assert.ok(stored.client_secret === google.client_secret);
  assert.ok(!/synthetic-|googleusercontent|private\.json/.test(lines.join(" ")), "connect output must omit credentials and download path");
  await run("--testing", "--scopes", all.join(","));
  assert.equal(stored.oauth_testing, true);
  assert.match(lines.join(" "), /2026-11-30T15:00:00.000Z/);
  now += 6 * day;
  await cmdConnect("google", {
    ...options,
    env: { GOOGLE_CLIENT_ID: "other.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "other-synthetic-value" },
    argv: ["node", "brain", "connect", "google", "--stored-client"],
  });
  assert.equal(stored.oauth_testing, true);
  assert.deepEqual(stored.scopes, all);
  assert.equal(stored.connected_at, new Date(now).toISOString());
  assert.match(lines.at(-1), /2026-12-06T15:00:00.000Z/);
  grantAll = false;
  await run("--stored-client");
  assert.deepEqual(stored.scopes, ["drive"]);
  assert.match(lines.join("\n"), /Google did not grant access to gmail, calendar, so run brain connect google --stored-client --scopes drive,gmail,calendar/);
});

test("Testing metadata cannot overrule a successful day-eight exchange or prescribe a reconnect loop", async () => {
  const record = { ...google, oauth_testing: true };
  const passed = await check(start + 7 * day, { record });
  assert.equal(passed.requests.length, 4);
  assert.equal(passed.status, 0);
  assert.doesNotMatch(passed.lines.join(" "), /Reconnect|expected expiry/i);
  const failed = await check(start + 7 * day, { record, rejected: "invalid_grant" });
  assert.deepEqual(failed.requests, ["/token"]);
  assert.equal(failed.status, 1);
  assert.match(failed.lines.join(" "), /check.*Testing/i);
  assert.match(failed.lines.join(" "), /seven days/i);
  assert.match(failed.lines.join(" "), /installer.*longer-lived/i);
  const transport = await check(start + 7 * day, { record, rejected: "temporarily_unavailable" });
  assert.deepEqual(transport.requests, ["/token"]);
  assert.match(transport.lines.join(" "), /could not verify refresh/);
  assert.doesNotMatch(transport.lines.join(" "), /expired|Reconnect/i);
});
