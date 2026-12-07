import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { cmdConnect } from "../brain.mjs";
import { EventEmitter } from "node:events";
import { exchangeCode, createTokenProvider, buildAuthUrl, pkce, redirectUri, DEFAULT_PORT, SCOPES } from "../connectors/google-auth.mjs";
import { copyWindowsSignInLink, openBrowser, startSignInHandoff } from "../operations/desktop-browser.mjs";
import { DONE_LINES } from "../operations/answer-setup-copy.mjs";
import { displayResetTime } from "../operations/answer-setup.mjs";

import {
  CONTRACT_SECTION,
  CHECK_PROBLEM,
  GAP_DETAIL,
  HALF_RUN,
  MONEY_RULES_LINE,
  SKILL_CONSOLE_PARAGRAPH,
  SKILL_CREDENTIAL_LINE,
  SKILL_DECISION_STEP,
  SKILL_DECISION_TEXT,
  SKILL_ON_REQUEST,
  SKILL_WINDOWS_LINE,
  KEY_SHAPE,
  MODEL_NOT_REVIEWED,
  ROLLBACK_INCOMPLETE,
} from "../operations/answer-setup-copy.mjs";
import { renderCliCommands } from "../operations/cli-guidance.mjs";
import { GAP_DETAIL as WORKER_GAP_DETAIL } from "../worker/src/lib/answer-render.js";

const text = (relative) => readFileSync(new URL(`../${relative}`, import.meta.url), "utf8");

test("reviewed answer-setup copy stays byte-identical across its packaged consumers", () => {
  const skill = text("skills/financial-brain-technician/SKILL.md");
  for (const reviewed of [
    SKILL_CONSOLE_PARAGRAPH,
    SKILL_WINDOWS_LINE,
    SKILL_DECISION_STEP,
    SKILL_CREDENTIAL_LINE,
    SKILL_ON_REQUEST,
  ]) assert.ok(skill.includes(reviewed));

  assert.ok(text("templates/owner-contract/answer-contract-v1.md").includes(CONTRACT_SECTION));
  for (const name of ["money-rules-v3.md", "money-rules-v3-windows.md"]) {
    assert.ok(text(`templates/owner-contract/${name}`).includes(MONEY_RULES_LINE));
  }
  assert.equal(WORKER_GAP_DETAIL, GAP_DETAIL);
});

test("the technician skill quotes the approved answer decision byte for byte", () => {
  const skill = text("skills/financial-brain-technician/SKILL.md");
  const quoted = SKILL_DECISION_TEXT
    .split("\n")
    .map((line) => line ? `> ${line}` : ">")
    .join("\n");
  assert.ok(skill.includes(`${SKILL_DECISION_STEP}\n\n${quoted}\n`));
});

test("the approved answer decision keeps the confirmed cap and measured unit cost", () => {
  assert.match(SKILL_DECISION_TEXT, /\$5\b/);
  assert.match(SKILL_DECISION_TEXT, /5\.5 cents/);
  assert.doesNotMatch(SKILL_DECISION_TEXT, /\$16\b|\$66\b/);
});

test("the update guidance names the exact legacy exception and keeps the stored key", () => {
  assert.match(SKILL_ON_REQUEST, /claude-sonnet-5.*Opus answers, Sonnet checks/);
  assert.match(SKILL_ON_REQUEST, /same stored key/);
});

test("answer setup remedies avoid the older-version cleanup loop and describe check failures", () => {
  assert.match(KEY_SHAPE, /--key-set-in-dashboard/);
  const remedy = MODEL_NOT_REVIEWED({
    field: "answer_model", id: "fixture-unreviewed", manifest: "/fixture/brain.manifest.json",
  });
  assert.equal(remedy, "This model name isn't supported for updates yet. Nothing was changed. Contact your partner.");
  assert.match(CHECK_PROBLEM, /check.*could not be read/i);
  assert.doesNotMatch(CHECK_PROBLEM, /key|evidence did not support|refused the test message/i);
});

test("interrupted answer copy never recommends removing a stored key", () => {
  const rows = [
    { name: "pre-existing half-run", render: HALF_RUN },
    { name: "rollback could not finish", render: ROLLBACK_INCOMPLETE },
  ];

  for (const row of rows) {
    const held = row.render("<manifest>", true);
    assert.match(held, /Claude setup was interrupted part way/i, row.name);
    assert.match(held, /do not remove the Claude connection.*removes your stored key/i, row.name);
    assert.match(held, /ask the person who set up your Brain for help/i, row.name);
    assert.doesNotMatch(held, /disconnect/i, `${row.name}: no unsafe action name is shown`);
    assert.doesNotMatch(held, /\bbrain\s+(?:connect|disconnect)\b/u,
      `${row.name}: no CLI command is shown`);
    assert.doesNotMatch(held, /<manifest>/u, `${row.name}: the unused command locator is not shown`);

    const noStoredKey = renderCliCommands(row.render("<manifest>", false));
    assert.ok(noStoredKey.includes(renderCliCommands("brain disconnect anthropic <manifest>")),
      `${row.name}: no-stored-key control retains the prior recovery command`);
  }
});

// Execute the real callback and browser-message code with an in-memory server.
// No port, browser, credential helper or provider can be reached by this probe.
const source = readFileSync(new URL("../connectors/google-auth.mjs", import.meta.url), "utf8");
const callbackSource = source.slice(source.includes("const escapePageText") ? source.indexOf("const escapePageText") : source.indexOf("const PAGE ="), source.indexOf("export async function exchangeCode"))
  .replace("export async function authorize", "async function authorize");

async function callbackProbe({ opens = true, error, mismatch = false, missingCode = false } = {}) {
  const seen = { pages: [], logs: [], requests: 0, opens: 0, exchanges: 0, closes: 0 };
  const authorize = runInNewContext(`${callbackSource}\nauthorize`, {
    URL, DEFAULT_PORT, pkce, buildAuthUrl, redirectUri,
    b64url: (buffer) => buffer.toString("base64url"),
    randomBytes: (length) => Buffer.alloc(length, 1),
    console: { log: (line) => seen.logs.push(line) },
    startSignInHandoff: (url, options) => startSignInHandoff(url, {
      ...options,
      launch: () => { seen.opens++; return opens; },
      copy: () => false,
      write: line => seen.logs.push(line),
    }),
    exchangeCode: async () => { seen.exchanges++; return { fixture: true }; },
    createServer: (handle) => ({
      on() {}, close() { seen.closes++; },
      listen(port, host, ready) {
        assert.equal(host, "127.0.0.1");
        ready();
        if (!opens) return;
        const state = Buffer.alloc(16, 1).toString("base64url");
        const query = new URLSearchParams({ state: mismatch ? "different" : state });
        if (error) query.set("error", error);
        else if (!missingCode) query.set("code", "fixture");
        seen.requests++;
        handle({ url: `/?${query}` }, {
          writeHead(status, headers) {
            return { end(html) { seen.pages.push({ status, headers, html }); } };
          },
        });
      },
    }),
  });
  await authorize({ clientId: "fixture", scopes: ["fixture"] }).catch((error) => { seen.error = error.message; });
  assert.equal(seen.requests, opens ? 1 : 0);
  assert.equal(seen.opens, 1, "the browser-open decision was reached");
  assert.equal(seen.pages.length, opens ? 1 : 0);
  assert.equal(seen.closes, 1);
  return seen;
}

test("callback control preserves successful exchange and HTML status", async () => {
  const seen = await callbackProbe();
  assert.equal(seen.pages[0].status, 200);
  assert.match(seen.pages[0].headers["content-type"], /text\/html/);
  assert.equal(seen.exchanges, 1);
});

test("Google callback leaves connection confirmation to the terminal and uses a phone-sized column", async () => {
  const { html } = (await callbackProbe()).pages[0];
  assert.match(html, /<meta name="viewport" content="width=device-width,initial-scale=1">/);
  assert.match(html, /Google sign-in received/);
  assert.doesNotMatch(html, /Google connected/);
  assert.doesNotMatch(html, /terminal/i);
  assert.match(html, /max-width:\s*40rem/);
  assert.match(html, /padding:[^;}]*16px/);
  assert.match(html, /system-ui/);
});

test("Cancel explains the choice without a raw provider code", async () => {
  const seen = await callbackProbe({ error: "access_denied" });
  assert.equal(seen.pages[0].status, 400);
  assert.equal(seen.exchanges, 0);
  assert.match(seen.pages[0].html.replaceAll("&#39;", "'"), /You chose Cancel on Google's page\. Nothing was connected\. Go back to Claude to try again\./);
  assert.doesNotMatch(seen.pages[0].html, /<code>access_denied<\/code>/);
});

test("other callback failures show a fixed diagnostic code", async () => {
  for (const [options, code] of [
    [{ error: "provider_failure" }, "provider_failure"],
    [{ mismatch: true }, "state_mismatch"],
    [{ missingCode: true }, "missing_code"],
  ]) {
    const seen = await callbackProbe(options);
    assert.equal(seen.pages[0].status, 400);
    assert.equal(seen.exchanges, 0);
    assert.match(seen.pages[0].html, new RegExp(`class="code">Code: ${code}`));
    assert.match(seen.pages[0].html, /\.code\s*\{[^}]*font-size:[^}]*color:/);
  }
  const seen = await callbackProbe({ error: '<script>fixture</script>' });
  assert.doesNotMatch(seen.pages[0].html, /<script>fixture/);
});

test("browser handoff displays the sign-in request for both accepted and failed launch", async () => {
  const opened = await callbackProbe();
  assert.equal(opened.exchanges, 1);
  assert.match(opened.logs[0], /^Sign in here: https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
  const fallback = await callbackProbe({ opens: false });
  assert.equal(fallback.exchanges, 0);
  assert.match(fallback.error, /Could not open the sign-in page/);
  assert.match(fallback.logs[0], /^Sign in here: https:\/\/accounts\.google\.com\/o\/oauth2\/v2\/auth\?/);
});

test("Google CLI confirms storage with owner words and a masked account", async () => {
  const calls = [], lines = [];
  const log = console.log;
  console.log = (...values) => lines.push(values.join(" "));
  try {
    await cmdConnect("google", {
      argv: ["node", "brain.mjs", "connect", "google", "--scopes", "drive,gmail"],
      env: { GOOGLE_CLIENT_ID: "fixture" },
      withSourceIngestLock: async (_input, action) => action({ assertOwned() {} }),
      authorizeGoogle: async ({ scopes }) => { calls.push("authorize"); return { access_token: "fixture", refresh_token: "fixture", scope: scopes.join(" ") }; },
      readGoogleDriveAccountId: async () => "00000000000000000001",
      createGoogleTokenProvider: () => async () => "fixture-old-access",
      fetchConnectedAccountEmail: async () => { calls.push("identity"); return "owner@example.invalid"; },
      loadGoogleTokens: () => ({}),
      saveGoogleTokens: () => { calls.push("save"); assert.doesNotMatch(lines.join("\n"), /✓ Google connected/); },
      tokenStorageDescription: () => { calls.push("storage-description"); return "fixture storage"; },
    });
  } finally { console.log = log; }
  assert.deepEqual(calls, ["authorize", "identity", "save"]);
  const output = lines.join("\n");
  assert.match(output, /✓ Google connected \(o…@example\.invalid\)/);
  assert.equal(output.includes(renderCliCommands("brain ingest")), false);
  assert.doesNotMatch(output, /owner@example\.invalid|Token stored|Keychain|requesting:|now run:|https:\/\//);
});

test("Claude done lines use checks and daily local-time words", () => {
  const reset = displayResetTime("2026-10-23T00:00:00.000Z", "America/Phoenix");
  assert.equal(reset, "5:00 PM Arizona time");
  const lines = DONE_LINES({ cap: 5, reset, clipboard: true });
  assert.equal(lines.length, 3, "the clipboard success decision is included");
  assert.ok(lines.every((line) => line.startsWith("✓ ")));
  assert.match(lines[1], /resets every day at 5:00 PM Arizona time/);
  assert.doesNotMatch(lines.join("\n"), /2026|America\/Phoenix/);
  assert.equal(DONE_LINES({ cap: 5, reset }).length, 2, "non-clipboard control keeps two lines");
});

test("Google Desktop download supplies one credential pair and emits only credential-safe connection messages", async () => {
  const clientId = "1234567890-syntheticfixture.apps.googleusercontent.com";
  const clientSecret = "synthetic-desktop-secret";
  const download = "desktop-client.json";
  let store = { google: { client_id: "old-client", client_secret: "old-secret" } };
  let calls = 0;
  const lines = [];
  const original = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...values) => lines.push(values.join(" "));
  try {
    await cmdConnect("google", {
      argv: ["node", "brain.mjs", "connect", "google", "--client-json", download, "--scopes", "drive,gmail"],
      env: { GOOGLE_CLIENT_ID: "launcher-client", GOOGLE_CLIENT_SECRET: "launcher-secret" },
      withSourceIngestLock: async (_input, action) => action({ assertOwned() {} }),
      readGoogleClientFile: (path) => {
        assert.equal(path, download);
        return JSON.stringify({ installed: { client_id: clientId, client_secret: clientSecret } });
      },
      authorizeGoogle: async (credentials) => {
        calls++;
        assert.ok(credentials.clientId === clientId && credentials.clientSecret === clientSecret, "uses the downloaded pair");
        return { access_token: "synthetic-access", refresh_token: "synthetic-refresh", scope: [SCOPES.drive, SCOPES.gmail].join(" ") };
      },
      readGoogleDriveAccountId: async () => "00000000000000000001",
      createGoogleTokenProvider: () => async () => "fixture-old-access",
      fetchConnectedAccountEmail: async () => "owner@example.invalid",
      loadGoogleTokens: () => store,
      saveGoogleTokens: (next) => { store = next; },
    });
    assert.equal(calls, 1);
    assert.ok(store.google.client_id === clientId && store.google.client_secret === clientSecret, "stores the consented pair");
    for (const value of [clientId, clientSecret, "synthetic-access", "synthetic-refresh"]) {
      assert.ok(!lines.join("\n").includes(value), "CLI output excludes credential material");
    }
    assert.equal(lines.length, 2, "no receipt or extra output is emitted");
    assert.match(lines[0], /Check the connected account/);
    assert.match(lines[1], /Google connected/);
  } finally {
    [console.log, console.warn, console.error] = original;
  }
});

// Rotate sibling inputs reproducibly so every source is independently required.
const googleSeed = 0x5a04352d;
const googleSources = Object.keys(SCOPES);
const scopeRows = googleSources.map((_, index) => {
  const missing = googleSources[(googleSeed + index) % googleSources.length];
  const names = [missing, ...googleSources.filter((name) => name !== missing)];
  const full = [...names.map((name) => SCOPES[name]).reverse(), "https://example.invalid/extra-scope"].join("  ");
  return { missing, names, full, partial: names.slice(1).map((name) => SCOPES[name]).join(" ") };
});

async function probeGoogleConnect(args, tokenScope, { invalidDownload = false, traceLock = false } = {}) {
  const prior = Object.freeze({ client_id: "prior", scopes: ["drive", "gmail"] });
  const record = { google: prior };
  const calls = [];
  const lines = [];
  const original = console.log;
  console.log = (...values) => lines.push(values.join(" "));
  let error;
  try {
    await cmdConnect("google", {
      argv: ["node", "brain.mjs", "connect", "google", ...args],
      env: {},
      withSourceIngestLock: async (_input, action) => {
        if (traceLock) calls.push("lock");
        return action({ assertOwned() {} });
      },
      readGoogleClientFile: (path) => {
        calls.push(["read", path]);
        return invalidDownload ? "{}" : JSON.stringify({
          installed: { client_id: "fixture.apps.googleusercontent.com", client_secret: "synthetic-fixture" },
        });
      },
      loadGoogleTokens: () => { calls.push("load"); return record; },
      authorizeGoogle: async ({ clientId, scopes }) => {
        calls.push(["authorize", clientId === "fixture.apps.googleusercontent.com", scopes]);
        return { access_token: "fixture", refresh_token: "fixture", scope: tokenScope };
      },
      readGoogleDriveAccountId: async () => "00000000000000000001",
      createGoogleTokenProvider: () => async () => "fixture-old-access",
      fetchConnectedAccountEmail: async () => { calls.push("identity"); return null; },
      saveGoogleTokens: () => calls.push("save"),
    });
  } catch (cause) {
    error = cause.message;
  } finally {
    console.log = original;
  }
  return { calls, error, output: lines.join("\n"), preserved: record.google === prior, scopes: record.google.scopes };
}

for (const [index, { missing, names, full, partial }] of scopeRows.entries()) {
  const download = `desktop=${googleSeed + index}.json`;
  const scopes = names.join(",");
  const args = ["--client-json", download, "--scopes", scopes];
  const attempt = ["authorize", true, names.map((name) => SCOPES[name])];
  const prefix = [["read", download], "load", attempt];

  test(`Google normalizes inline import and scopes for ${missing}`, async () => {
    const control = await probeGoogleConnect(args, full);
    const inline = [`--client-json=${download}`, `--scopes=${scopes}`];
    const imported = await probeGoogleConnect(inline, full);
    assert.deepEqual(control.calls, [...prefix, "identity", "save"]);
    assert.deepEqual(control.scopes, names);
    assert.match(control.output, /Google connected/);
    assert.deepEqual(imported, control);
    for (const spelling of [args, inline]) {
      const refused = await probeGoogleConnect(spelling, full, { invalidDownload: true });
      assert.deepEqual(refused.calls, [["read", download]]);
      assert.match(refused.error, /Could not read a Google Desktop OAuth client/);
      assert.equal(refused.preserved, true);
      assert.doesNotMatch(refused.output, /Google connected/);
    }
  });

  test(`Google only saves confirmed grants when ${missing} is unconfirmed`, async () => {
    const control = await probeGoogleConnect(args, full);
    assert.deepEqual(control.calls, [...prefix, "identity", "save"]);
    assert.deepEqual(control.scopes, names);
    assert.match(control.output, /Google connected/);
    for (const grant of [partial, partial + " " + SCOPES[missing].toUpperCase()]) {
      const connected = await probeGoogleConnect(args, grant);
      assert.deepEqual(connected.calls, [...prefix, "identity", "save"]);
      assert.deepEqual(connected.scopes, names.slice(1));
      assert.equal(connected.error, undefined);
      assert.match(connected.output, new RegExp(`Google did not grant.*\\b${missing}\\b`));
    }
    for (const grant of [undefined, "", { scope: full }]) {
      const refused = await probeGoogleConnect(args, grant);
      assert.deepEqual(refused.calls.slice(0, 3), prefix, "received the grant for this import");
      assert.match(refused.error, new RegExp(`Google did not grant.*\\b${missing}\\b`));
      assert.match(refused.error, /rerun the same command with your Desktop client download/);
      assert.deepEqual(refused.calls, prefix);
      assert.equal(refused.preserved, true);
      assert.doesNotMatch(refused.output, /Google connected/);
    }
    const malformed = await probeGoogleConnect(args, partial + "," + SCOPES[missing]);
    assert.equal(malformed.error, undefined);
    assert.deepEqual(malformed.calls, [...prefix, "identity", "save"]);
    assert.deepEqual(malformed.scopes, names.slice(1, -1));
  });
}

const optionSeed = 0x6b0435a2;
const googleOptions = [
  ["client-json", `desktop=${optionSeed}.json`, "other.json"],
  ["scopes", "drive,gmail", "drive"],
  ["port", String(40000 + (optionSeed % 10000)), "49152"],
];

for (const [index, [name, value, replacement]] of googleOptions.entries()) {
  const forms = [
    (key, input) => [`--${key}`, input],
    (key, input) => [`--${key}=${input}`],
  ];
  const siblings = googleOptions.filter(([key]) => key !== name)
    .flatMap(([key, input], offset) => forms[(optionSeed + index + offset) % forms.length](key, input));
  const grant = [SCOPES.drive, SCOPES.gmail].join(" ");
  const download = googleOptions[0][1];
  const attempts = [
    ...forms.flatMap((first) => forms.map((second) => ({
      valid: first(name, value), extra: second(name, replacement),
      error: new RegExp(`--${name} can only be supplied once`),
    }))),
    { valid: [`--${name}`, value], invalid: [`--${name}:${value}`], error: /Unsupported Google connect option/ },
    { valid: [`--${name}`, value], invalid: [`--${name.toUpperCase()}=${value}`], error: /Unsupported Google connect option/ },
    { valid: [`--${name}`, value], invalid: [`-${name}=${value}`], error: /Unsupported Google connect option/ },
    { valid: [`--${name}`, value], invalid: [`--${name}`, "-x"], error: /needs a value/ },
    { valid: [`--${name}`, value], invalid: [`--${name}=`], error: /needs a value/ },
    { valid: [`--${name}`, value], invalid: [`--${name}`], error: /needs a value/ },
  ];
  if (name === "scopes") {
    for (const invalid of [["--scope=gmail"], ["--"], ["fixture-positional"], ["--__proto__=fixture"]]) {
      attempts.push({ valid: [`--${name}`, value], invalid, error: /Unsupported Google connect option/ });
    }
  }
  for (const [row, { valid, extra, invalid, error }] of attempts.entries()) {
    test(`Google validates ${name} option case ${row + 1} before taking the credential lease`, async () => {
      const control = await probeGoogleConnect([...siblings, ...valid], grant, { traceLock: true });
      assert.deepEqual(control.calls, ["lock", ["read", download], "load",
        ["authorize", true, [SCOPES.drive, SCOPES.gmail]], "identity", "save"]);
      assert.deepEqual(control.scopes, ["drive", "gmail"]);
      assert.match(control.output, /Google connected/);
      const args = extra ? [...siblings, ...valid, ...extra] : [...siblings, ...invalid];
      const refused = await probeGoogleConnect(args, grant, { traceLock: true });
      assert.match(refused.error ?? "", error, "the option validation decision was reached");
      assert.deepEqual(refused.calls, []);
      assert.equal(refused.preserved, true);
      assert.equal(refused.output, "");
    });
  }
}

const googleSwitchOptions = [
  ["stored-client", [], [
    [["--stored-client=fixture"], /^Use --stored-client without a value\.$/],
    [["--stored-client", "fixture"], /^Use --stored-client without a value\.$/],
    [["--stored-client", "--stored-client"], /^--stored-client can only be supplied once\.$/],
    [["--stored-client", "--client-json", "fixture.json"], /^Choose either --stored-client or --client-json\.$/],
    [["--client-json", "fixture.json", "--stored-client"], /^Choose either --stored-client or --client-json\.$/],
    [["--stored-client", "--unknown=fixture"], /^Unsupported Google connect option\./],
  ]],
  ["testing", ["--scopes", "drive,gmail"], [
    [["--testing=fixture"], /^Use --testing without a value\.$/],
    [["--testing", "fixture"], /^Use --testing without a value\.$/],
    [["--testing", "--testing"], /^--testing can only be supplied once\.$/],
  ]],
];

for (const [name, siblings, attempts] of googleSwitchOptions) {
  for (const [row, [invalid, error]] of attempts.entries()) {
    test(`Google validates ${name} switch case ${row + 1} before taking the credential lease`, async () => {
      const scopes = [SCOPES.drive, SCOPES.gmail];
      const grant = scopes.join(" ");
      const control = await probeGoogleConnect([...siblings, `--${name}`], grant, { traceLock: true });
      assert.deepEqual(control.calls, ["lock", "load", ["authorize", false, scopes], "identity", "save"]);
      assert.match(control.output, /Google connected/);
      const refused = await probeGoogleConnect([...siblings, ...invalid], grant, { traceLock: true });
      assert.match(refused.error ?? "", error, "the option validation decision was reached");
      assert.deepEqual(refused.calls, []);
      assert.equal(refused.preserved, true);
      assert.equal(refused.output, "");
    });
  }
}

test("Google stored-client reconnect requests saved scopes unless explicitly overridden", async () => {
  for (const [flags, scopes] of [
    [[], [SCOPES.drive, SCOPES.gmail]],
    [["--scopes", "calendar"], [SCOPES.calendar]],
  ]) {
    const result = await probeGoogleConnect(["--stored-client", ...flags], scopes.join(" "), { traceLock: true });
    assert.deepEqual(result.calls, ["lock", "load", ["authorize", false, scopes], "identity", "save"]);
    assert.match(result.output, /Google connected/);
  }
});

test("Windows browser receives the exact URL on stdin and reports a sanitized launch result", async () => {
  const url = "https://example.invalid/authorize?state=fixture&scope=one%2Btwo&last=kept";
  for (const event of [0, 1, "error", "timeout"]) {
    const child = new EventEmitter();
    child.stdin = new EventEmitter();
    child.unref = () => {};
    let killed = false;
    child.kill = () => { killed = true; };
    let sent;
    child.stdin.end = text => { sent = text; };
    const result = openBrowser(url, {
      platform: "win32", timeoutMs: 20,
      environment: { SystemRoot: "D:\\Windows", GOOGLE_CLIENT_SECRET: "fixture" },
      spawnChild(command, args, options) {
        assert.equal(command, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        assert.match(args.at(-1), /UseShellExecute/);
        assert.ok(args.every(arg => !arg.includes(url)));
        assert.equal(options.shell, false);
        assert.equal(options.detached, false);
        assert.deepEqual(options.stdio, ["pipe", "ignore", "ignore"]);
        assert.deepEqual(options.env, { SystemRoot: "D:\\Windows" });
        return child;
      },
    });
    assert.equal(sent, url);
    if (event === "error") child.emit("error", new Error(url));
    else if (event !== "timeout") child.emit("exit", event);
    assert.equal(await result, event === 0);
    assert.equal(killed, event === "timeout");
  }
  assert.equal(await openBrowser(url, { platform: "win32", environment: {} }), false);
});

test("Windows clipboard fallback uses private stdin and excludes clipboard history", async () => {
  const url = "https://example.invalid/authorize?state=fixture&last=kept";
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.unref = () => {};
  child.stdin.end = text => {
    assert.equal(text, url);
    queueMicrotask(() => child.emit("exit", 0));
  };
  const copied = await copyWindowsSignInLink(url, {
    platform: "win32", environment: { SystemRoot: "C:\\Windows" },
    spawnChild(_command, args, options) {
      assert.match(args.at(-1), /ExcludeClipboardContentFromMonitorProcessing/);
      assert.doesNotMatch(args.join(" "), /state=fixture/);
      assert.equal(options.shell, false);
      return child;
    },
  });
  assert.equal(copied, true);
});

test("failed launch and callback timeout each allow one private clipboard retry", async () => {
  const url = "https://example.invalid/authorize?state=fixture&last=kept";
  for (const accepted of [false, true]) {
    const copies = [], lines = [], failures = [];
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await new Promise(resolve => {
        const stop = startSignInHandoff(url, {
          open: true, timeoutMs: 20,
          launch: () => accepted,
          copy: (text) => { copies.push(text); return true; },
          write: line => lines.push(line),
          onFailure: timedOut => { failures.push(timedOut); stop(); resolve(); },
        });
      });
      assert.deepEqual(copies, [url]);
      assert.deepEqual(failures, [true]);
      assert.equal(lines.length, 2);
      assert.equal(lines[0], `Sign in here: ${url}`);
      assert.match(lines[1], /Paste.*clipboard.*browser/);
      assert.doesNotMatch(lines[1], /https:|state=fixture/);
    } finally {
      clearTimeout(keepAlive);
    }
  }
});

test("Google OAuth failures omit credential material echoed by the provider", async () => {
  const clientSecret = "synthetic-echoed-secret";
  const clientId = "synthetic-echoed-client";
  const fetchImpl = async () => new Response(
    JSON.stringify({ error: "invalid_client", error_description: `${clientId} ${clientSecret}` }),
    { status: 401 },
  );
  const check = (error) => {
    assert.match(error.message, /401/);
    assert.ok(!error.message.includes(clientSecret) && !error.message.includes(clientId), "provider errors exclude credentials");
    return true;
  };
  await assert.rejects(exchangeCode({ clientId, clientSecret, fetchImpl }), check);
  await assert.rejects(createTokenProvider({ clientId, clientSecret, refreshToken: "synthetic", fetchImpl })(), check);
});

test("Google OAuth callback does not echo arbitrary provider error text", async () => {
  const credential = "synthetic-callback-credential";
  const seen = await callbackProbe({ error: credential });
  assert.equal(seen.pages[0].status, 400);
  assert.equal(seen.exchanges, 0);
  assert.ok(!seen.pages[0].html.includes(credential) && !seen.error.includes(credential),
    "callback failures exclude arbitrary provider text");
});
