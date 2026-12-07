import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cmdConnect, cmdDrain, cmdHealth, cmdMigrate, cmdSecrets, cmdSetup, cmdSetupInteractive, displayPathForTesting, successMark } from "../brain.mjs";
import { buildAuthUrl, SCOPES } from "../connectors/google-auth.mjs";
import { renderCliCommands } from "../operations/cli-guidance.mjs";

const strip = (value) => String(value).replace(/\x1b\[[0-9;]*m/g, "");
const shown = (value) => renderCliCommands(value);
const PRODUCT_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

test("fresh init selects the release company app and reaches Google authorization", async () => {
  const root = mkdtempSync(join(tmpdir(), "setup-google-init-"));
  const target = join(root, "brain.manifest.json");
  const releaseId = ["1234567890", "-initfixture", ".apps.googleusercontent.com"].join("");
  const output = [];
  const initialLog = console.log;
  let authorization;
  let saved;
  try {
    output.push(execFileSync(process.execPath, [
      fileURLToPath(new URL("../brain.mjs", import.meta.url)), "init", target,
      "--name", "Owner Brain", "--slug", "owner-brain", "--account", "a".repeat(32),
    ], { cwd: root, env: {}, encoding: "utf8" }));
    const manifest = readFileSync(target, "utf8");
    assert.equal(JSON.parse(manifest).operations.google_connect, "ours");
    assert.doesNotMatch(manifest, /client_secret|client_id/);
    console.log = (...args) => output.push(args.join(" "));
    await cmdConnect("google", {
      argv: ["node", "brain.mjs", "connect", "google", "--manifest", target],
      env: {},
      readGoogleCompanyClientFile: () => JSON.stringify({
        schema: 1, app_name: "Financial Brain", client_id: releaseId, client_secret: "", review_state: "in_review",
      }),
      withSourceIngestLock: async (_input, action) => action({ assertOwned() {} }),
      googleTokenStorageStatus: () => ({ backend: "file" }),
      googleStorageOptions: { platform: "win32" },
      loadGoogleTokens: () => ({}),
      authorizeGoogle: async (pair) => {
        assert.equal(pair.clientSecret, null);
        authorization = new URL(buildAuthUrl({
          ...pair, challenge: "fixture", state: "fixture",
        }));
        return { scope: SCOPES.drive };
      },
      readGoogleDriveAccountId: async () => "00000000000000000001",
      createGoogleTokenProvider: () => async () => "fixture-old-access",
      fetchConnectedAccountEmail: async () => null,
      saveGoogleTokens: (store) => { saved = store.google; },
      write: (line) => output.push(line),
    });
    assert.equal(authorization?.searchParams.get("client_id"), releaseId);
    assert.equal(authorization?.searchParams.get("scope"), SCOPES.drive);
    assert.equal(authorization?.searchParams.has("client_secret"), false);
    assert.equal(saved?.client_origin, "company");
    assert.ok(!output.join("\n").includes(releaseId));
  } finally {
    console.log = initialLog;
    rmSync(root, { recursive: true, force: true });
  }
});

function browserSetupTransport(account, otherAccount, oauthAccess, events, denyVectorize, failIndexCreate) {
  const database = new DatabaseSync(":memory:");
  const databaseId = "fixture-db";
  const script = "owner-brain-brain";
  const base = `/client/v4/accounts/${account.id}`;
  const indexes = new Map();
  const metadata = new Map();
  const secrets = new Map();
  let databaseRecord = null;
  let schedules = [];
  let uploaded = false;
  const envelope = (result, extra) => Response.json({ success: true, errors: [], result, ...extra });
  const fetch = async (url, options) => {
    const target = new URL(url);
    const path = target.pathname;
    const method = options.method || "GET";
    if (target.hostname === `${script}.fixture-subdomain.workers.dev`) {
      const headers = new Headers(options.headers);
      assert.equal(headers.has("authorization"), false);
      assert.equal(uploaded, true);
      const generation = { version: PRODUCT_VERSION, vector_drain_mode: "active" };
      if (path === "/health") {
        assert.equal(headers.has("x-admin-key"), false);
        if (!target.search) events.push("domain-probe");
        return Response.json({
          ...generation, brain: "owner-brain", ok: true, status: "ok",
          accepting_documents: true, vector_writer_protocol: "lease-v1",
        });
      }
      assert.ok(secrets.has("ADMIN_KEY") && headers.get("x-admin-key") === secrets.get("ADMIN_KEY"),
        "authenticated Worker requests must use the saved Brain key");
      if (path === "/api/admin/brain/drain") {
        return Response.json({
          drained: 0, submitted: 0, waiting: 0, remaining: 0,
          vector_ready: true, expected_vectors: 0, actual_vectors: 0,
        });
      }
      if (path === "/api/admin/brain/documents") {
        return Response.json({
          ...generation, backend: "d1", rows: [],
          vector_backlog: { pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null },
          vector_readiness: {
            ready: true, reason: null, expected_vectors: 0, actual_vectors: 0,
            pending: 0, submitted: 0, oldest_queued_at: null,
          },
        });
      }
      throw new Error(`Unexpected fixture Worker request ${method} ${path}`);
    }
    assert.ok(new Headers(options.headers).get("authorization") === `Bearer ${oauthAccess}`,
      "every Cloudflare request must use the Wrangler session");
    if (path === "/client/v4/accounts") {
      if (!events.includes("accounts")) events.push("accounts");
      const accounts = otherAccount ? [otherAccount, account] : [account];
      return envelope(accounts, { result_info: { page: 1, count: accounts.length, total_count: accounts.length, total_pages: 1 } });
    }
    assert.ok(path === base || path.startsWith(`${base}/`), "requests must stay in the selected account");
    const route = path.slice(base.length);
    if (route === "") return envelope(account);
    if (route === "/workers/scripts") return envelope(uploaded ? [{ id: script }] : []);
    if (route === "/workers/subdomain") {
      assert.ok(events.includes("paid"), "the Paid check must precede product preflight, which can reserve a web address");
      return envelope({ subdomain: "fixture-subdomain" });
    }
    if (route === "/ai/models/search") { events.push("workers-ai"); return envelope([]); }
    if (route === "/d1/database") {
      if (method === "GET") return envelope(databaseRecord ? [databaseRecord] : []);
      assert.equal(method, "POST");
      databaseRecord = { name: JSON.parse(options.body).name, uuid: databaseId };
      events.push("provision-d1");
      return envelope(databaseRecord);
    }
    if (route === `/d1/database/${databaseId}/query`) {
      const { sql, params } = JSON.parse(options.body);
      return envelope([{ results: database.prepare(sql).all(...params) }]);
    }
    if (route === "/vectorize/v2/indexes") {
      if (denyVectorize) return Response.json({
        success: false, errors: [{ code: 10000, message: "Fixture access refused" }],
      }, { status: 403 });
      if (method === "GET") return envelope([...indexes.values()]);
      assert.equal(method, "POST");
      if (failIndexCreate) return Response.json({
        success: false, errors: [{ code: 1001, message: "Fixture temporary failure" }],
      }, { status: 500 });
      const index = JSON.parse(options.body);
      indexes.set(index.name, index);
      events.push("provision-vectorize");
      return envelope(index);
    }
    const metadataRoute = /\/vectorize\/v2\/indexes\/([^/]+)\/metadata_index\/(create|list)$/.exec(route);
    if (metadataRoute) {
      assert.ok(indexes.has(metadataRoute[1]), "the metadata belongs to the created index");
      if (metadataRoute[2] === "list") return envelope({ metadataIndexes: [...metadata.values()] });
      const field = JSON.parse(options.body);
      metadata.set(field.propertyName, field);
      return envelope({ mutationId: field.propertyName });
    }
    if (route === `/workers/scripts/${script}` && method === "PUT") {
      const worker = JSON.parse(await options.body.get("metadata").text());
      assert.ok(worker.bindings.some(binding => binding.type === "ai"));
      assert.ok(worker.bindings.some(binding => binding.type === "d1" && binding.id === databaseId));
      uploaded = true;
      events.push("deploy");
      return envelope({});
    }
    if (route === `/workers/scripts/${script}/subdomain` && method === "POST") {
      assert.equal(JSON.parse(options.body).enabled, true);
      events.push("enable-route");
      return envelope({ enabled: true });
    }
    if (route === `/workers/scripts/${script}/schedules`) {
      if (method === "GET") return envelope(schedules);
      assert.equal(method, "PUT");
      schedules = JSON.parse(options.body);
      events.push("schedule");
      return envelope([]);
    }
    if (route === `/workers/scripts/${script}/secrets`) {
      if (method === "GET") return envelope([...secrets.keys()].map(name => ({ name })));
      assert.equal(method, "PUT");
      const { name, text } = JSON.parse(options.body);
      secrets.set(name, text);
      return envelope({});
    }
    throw new Error(`Unexpected fixture call ${method} ${route}`);
  };
  return {
    fetch,
    close: () => database.close(),
    resources: () => ({ metadata: [...metadata.keys()], schedules, secrets: [...secrets.keys()] }),
  };
}

// All external stages and credential storage are fixtures. Any accidental
// network fallback fails here instead of consulting a real owner install.
async function runSetup({
  flags = {}, checks = [], wired = ["Claude Code", "Codex"], failWiring = false,
  guideStatus = "written", folder = "", browser = false, paid = "PAID",
  multiAccount = false, approvalTimeouts = 0, pinnedAccount = false,
  denyVectorize = false, failIndexCreate = false, callback = false,
  initialized = false, preworkAnswers, googleConnectOptions,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "setup-output-"));
  const target = join(root, "owner-brain", "brain.manifest.json");
  const keyFile = join(root, "fixture-admin-key");
  writeFileSync(keyFile, ["fixture", "setup", "value"].join("-"), { mode: 0o600 });
  const events = [];
  const lines = [];
  const originalLog = console.log;
  const originalFetch = globalThis.fetch;
  console.log = (...values) => {
    const line = strip(values.join(" "));
    lines.push(line);
    if (/^\s+1\. Other account \(/.test(line)) events.push("show-accounts");
  };
  globalThis.fetch = async () => { throw new Error("setup output fixture must remain offline"); };
  let failure;
  let transport;
  try {
    if (initialized) {
      execFileSync(process.execPath, [
        fileURLToPath(new URL("../brain.mjs", import.meta.url)), "init", target,
        "--name", "Owner Brain", "--slug", "owner-brain", "--account", "a".repeat(32),
      ], { cwd: root, env: {} });
    }
    const setupOptions = {
      flags: { name: "Owner Brain", slug: "owner-brain", ...flags },
      preworkAnswers,
      googleConnectOptions: googleConnectOptions ?? {
        env: {},
        withSourceIngestLock: async (_input, action) => action({ assertOwned() {} }),
        loadGoogleTokens: () => ({}),
        readGoogleInstallKitFile: () => { throw new Error("Fixture kit unavailable"); },
        readGoogleCompanyClientFile: () => '{"schema":1,"app_name":"Financial Brain","client_id":"","client_secret":"","review_state":"in_review"}',
      },
      platform: "linux",
      sessionFolder: root,
      doctorRunAll: async () => { events.push("preflight"); return checks; },
      listCloudflareAccounts: async () => [{ id: "a".repeat(32), name: "Owner account" }],
      ask: async (question, fallback) => /folder to load/i.test(question) ? folder : fallback,
      configureStandardAdminKeyStorage: () => ({ changed: false }),
      prepareSetupAdminKey: async () => ({ source: "generated", value: readFileSync(keyFile, "utf8"), plan: { backend: "file", path: keyFile } }),
      cmdVerify: async () => { events.push("verify"); },
      cmdProvision: async () => { events.push("provision"); },
      setupWorkerScriptExists: async () => false,
      cmdMigrate: async () => { events.push("migrate"); },
      cmdDeploy: async () => { events.push("deploy"); },
      cmdSecrets: async () => { events.push("secrets"); },
      cmdDrain: async () => { events.push("drain"); },
      cmdHealth: async () => { events.push("health"); },
      wireAgents: async () => {
        events.push("wire");
        return { wired: failWiring ? [] : wired, failures: failWiring ? ["Claude Code"] : [] };
      },
      writeClaudeWorkspaceGuide: () => { events.push("claude-guide"); return { status: guideStatus, path: join(root, "owner-brain", "CLAUDE.md") }; },
      writeCodexWorkspaceGuide: () => { events.push("codex-guide"); return { status: guideStatus, path: join(root, "owner-brain", "AGENTS.md") }; },
      cmdIngest: async () => { events.push("ingest"); },
      rememberInstalledManifest: () => { events.push("remember"); },
      backlogCount: async () => { events.push("backlog"); return 0; },
    };
    if (browser) {
      const account = { id: "a".repeat(32), name: "Owner account" };
      const otherAccount = { id: "b".repeat(32), name: "Other account" };
      const oauthAccess = ["fixture", "wrangler", "access"].join("-");
      let durableAdminKey;
      let elapsed = 0;
      let attempts = 0;
      let approved = false;
      let profile;
      transport = browserSetupTransport(account, multiAccount ? otherAccount : null, oauthAccess, events, denyVectorize, failIndexCreate);
      globalThis.fetch = transport.fetch;
      await cmdSetupInteractive(target, {
        flags: {
          ...setupOptions.flags, "cloudflare-account": "existing",
          ...(pinnedAccount ? { "cloudflare-account-id": account.id } : {}),
          ...(callback ? { "cloudflare-callback": true } : {}),
        },
        interactive: true,
        localPreflight: async () => { events.push("preflight"); return checks; },
        openBrowserImpl: (url) => {
          events.push(url.includes("/workers/plans") ? "plans" : "device-page");
          return true;
        },
        askFn: async (question, fallback) => {
          assert.ok(approved, "setup must not ask a question before browser approval");
          if (question === "Cloudflare account number") {
            events.push("choose-account");
            return "2";
          }
          if (question.startsWith("Confirm account")) { events.push("paid"); return paid; }
          assert.doesNotMatch(question, /token|key/i);
          return setupOptions.ask(question, fallback);
        },
        oauthOptions: {
          platformName: "darwin",
          now: () => elapsed,
          processRunner: (_command, args, subprocess) => {
            assert.doesNotMatch(args.join(" "), /CLOUDFLARE_API_TOKEN/);
            assert.equal(Object.hasOwn(subprocess.env, "CLOUDFLARE_API_TOKEN"), false);
            if (args.includes("keyring")) events.push("keyring");
            if (args.includes("--device")) {
              events.push("allow");
              subprocess.onOutput(
                "To authorize Wrangler, please visit:\n  https://dash.cloudflare.com/device\n" +
                "and enter the code:\n  TEST-0123\nYou have 1 minute and 13 seconds to approve this request.",
              );
              approved = true;
            }
            if (args.includes("create")) {
              events.push("allow");
              const attemptedProfile = args[args.indexOf("create") + 1];
              profile ??= attemptedProfile;
              assert.equal(attemptedProfile, profile);
              if (++attempts <= approvalTimeouts) {
                elapsed += 120_000;
                return { status: 1, stderr: Buffer.from("Timed out waiting for authorization code, please try again.") };
              }
              approved = true;
            }
            if (args.includes("token")) {
              // A prior interrupted run could already have saved this profile.
              // The fresh ceremony still has to precede any displayed roster.
              if (pinnedAccount) assert.equal(subprocess.env.CLOUDFLARE_ACCOUNT_ID, account.id);
              return { status: 0, stdout: Buffer.from(JSON.stringify({
                type: "oauth", token: oauthAccess,
              })) };
            }
            return { status: 0 };
          },
          fetchImpl: transport.fetch,
        },
        setupOptions: {
          ...setupOptions,
          cmdVerify: undefined,
          cmdProvision: undefined,
          setupWorkerScriptExists: undefined,
          cmdMigrate: async (path, options) => {
            await cmdMigrate(path, { ...options, migrationIntentDirectory: join(root, "migration-intents") });
            events.push("migrate");
          },
          cmdDeploy: undefined,
          cmdSecrets: async (path, options) => {
            const plan = { backend: "keychain", service: "fixture", account: "fixture" };
            await cmdSecrets(path, {
              ...options,
              env: {},
              adminKeyPersistencePlan: () => plan,
              persistAdminKeyDurably: (_locator, key) => {
                durableAdminKey = key;
                return { ...plan, verified: true };
              },
            });
            events.push("secrets");
          },
          cmdDrain: async (path, options) => {
            await cmdDrain(path, { ...options, resolveAdminKey: () => durableAdminKey });
            events.push("drain");
          },
          cmdHealth: async (path, options) => {
            assert.equal(options.durableAdminKeyOnly, true);
            await cmdHealth(path, { ...options, resolveKey: () => durableAdminKey });
            events.push("health");
          },
        },
      });
    } else {
      await cmdSetup(target, setupOptions);
    }
  } catch (error) { failure = error; }
  finally { console.log = originalLog; globalThis.fetch = originalFetch; transport?.close(); }
  const manifest = (() => { try { return JSON.parse(readFileSync(target, "utf8")); } catch { return null; } })();
  rmSync(root, { recursive: true, force: true });
  return { output: lines.join("\n"), events, failure, target, root, manifest, resources: transport?.resources() };
}

const fresh = await runSetup();
test("fresh and resumed setup use the company client only when selected and unsaved", async () => {
  const clientId = ["1234567890", "-setupfixture", ".apps.googleusercontent.com"].join("");
  for (const [options, prior, expected] of [
    [{}, undefined, 1],
    [{ initialized: true, flags: { "google-connect": "ours" } }, undefined, 1],
    [{ initialized: true }, { client_id: "fixture-owner" }, 0],
    [{ preworkAnswers: { google_connect: "own" } }, undefined, 0],
    [{ flags: { "no-connect": true } }, undefined, 0],
  ]) {
    const authorizations = [];
    let saved;
    const run = await runSetup({ ...options, googleConnectOptions: {
      env: {},
      readGoogleCompanyClientFile: () => JSON.stringify({
        schema: 1, app_name: "Financial Brain", client_id: clientId, client_secret: "", review_state: "in_review",
      }),
      readGoogleInstallKitFile: () => { throw new Error("Fixture kit unavailable"); },
      withSourceIngestLock: async (_input, action) => action({ assertOwned() {} }),
      googleTokenStorageStatus: () => ({ backend: "file" }),
      googleStorageOptions: { platform: "win32" },
      loadGoogleTokens: () => prior ? { google: prior } : {},
      authorizeGoogle: async (pair) => {
        authorizations.push(pair);
        return { scope: Object.values(SCOPES).join(" ") };
      },
      readGoogleDriveAccountId: async () => "00000000000000000001",
      createGoogleTokenProvider: () => async () => "fixture-old-access",
      fetchConnectedAccountEmail: async () => null,
      saveGoogleTokens: (store) => { saved = store.google; },
    } });
    assert.ifError(run.failure);
    assert.equal(run.manifest.operations.google_connect, options.preworkAnswers?.google_connect ?? "ours");
    assert.equal(authorizations.length, expected);
    if (expected) {
      assert.ok(authorizations[0].clientId === clientId && authorizations[0].clientSecret === null);
      assert.equal(saved?.client_origin, "company");
      assert.deepEqual(saved?.scopes, ["drive", "gmail", "calendar"]);
    } else {
      assert.equal(saved, undefined);
    }
  }
});
test("fresh browser setup confirms the selected account and reaches every setup stage without recovery", async () => {
  const run = await runSetup({ browser: true });
  assert.ifError(run.failure);
  assert.deepEqual(run.events, ["preflight", "keyring", "allow", "device-page", "accounts", "plans", "paid",
    "workers-ai", "provision-d1", "provision-vectorize", "migrate", "deploy", "enable-route",
    "schedule", "domain-probe", "secrets", "drain", "health", "wire",
    "claude-guide", "codex-guide", "remember", "backlog"]);
  assert.ok(run.resources.metadata.length > 0);
  assert.deepEqual(run.resources.schedules, [{ cron: "* * * * *" }]);
  assert.deepEqual(run.resources.secrets, ["ADMIN_KEY", "RAG_PROXY_KEY", "SESSION_SIGNING_KEY"]);
  assert.equal(run.manifest.infrastructure.cloudflare.account_id, "a".repeat(32));
  assert.ok(run.manifest.infrastructure.cloudflare.auth_profile);
  assert.ok(run.output.includes('Workers Paid check for Cloudflare account "Owner account"'));
  assert.match(run.output, /Cloudflare approval.*code TEST-0123\n.*1 minute and 13 seconds/);
});

test("callback approval refreshes automatically and keeps the pinned account and elapsed time", async () => {
  const run = await runSetup({ browser: true, callback: true, multiAccount: true, pinnedAccount: true, approvalTimeouts: 1 });
  assert.ifError(run.failure);
  assert.deepEqual(run.events.slice(0, 7), ["preflight", "keyring", "allow", "allow", "accounts", "plans", "paid"]);
  assert.equal(run.manifest.infrastructure.cloudflare.account_id, "a".repeat(32));
  assert.match(run.output, /The sign-in link refreshed\. Approve in the new browser tab\./);
  assert.match(run.output, /120s elapsed/);
});

test("three expired callback approvals stop with the existing retry message", async () => {
  const run = await runSetup({ browser: true, callback: true, approvalTimeouts: 3 });
  assert.deepEqual(run.events, ["preflight", "keyring", "allow", "allow", "allow"]);
  assert.match(run.failure?.message, /browser sign-in did not finish/);
  assert.equal(run.manifest, null);
});

test("two accounts are numbered after approval and the selected account owns the Brain", async () => {
  const run = await runSetup({ browser: true, multiAccount: true });
  assert.deepEqual(run.events.slice(0, 9), ["preflight", "keyring", "allow", "device-page", "accounts", "show-accounts", "choose-account", "plans", "paid"]);
  assert.ifError(run.failure);
  assert.match(run.output, /1\. Other account[\s\S]*2\. Owner account/);
  assert.equal(run.manifest.infrastructure.cloudflare.account_id, "a".repeat(32));
});

test("a Free plan on the chosen account stops before creating anything", async () => {
  const run = await runSetup({ browser: true, multiAccount: true, paid: "FREE" });
  assert.match(run.failure?.message, /Owner account.*Nothing was created/);
  assert.deepEqual(run.events, ["preflight", "keyring", "allow", "device-page", "accounts", "show-accounts", "choose-account", "plans", "paid"]);
  assert.equal(run.manifest, null);
});

test("a browser access refusal reaches the owner without offering recovery", async () => {
  const run = await runSetup({ browser: true, denyVectorize: true });
  assert.match(run.failure?.message, /refused browser sign-in access to Vectorize/);
  assert.doesNotMatch(run.failure.message, /recovery|token|key/i);
  assert.deepEqual(run.events, ["preflight", "keyring", "allow", "device-page", "accounts", "plans", "paid"]);
  assert.equal(run.manifest, null);
});

test("an index creation failure keeps the owner on the browser setup path", async () => {
  const run = await runSetup({ browser: true, failIndexCreate: true });
  assert.match(run.failure?.message, /Vectorize could not be provisioned.*Fixture temporary failure/);
  assert.doesNotMatch(run.failure.message, /recovery|token/i);
  assert.equal(run.events.includes("deploy"), false);
});

test("CONTROL: the real setup reaches every stage in its original order and saves the manifest", () => {
  assert.ifError(fresh.failure);
  assert.deepEqual(fresh.events, ["preflight", "verify", "provision", "migrate", "deploy", "secrets", "drain", "health", "wire", "claude-guide", "codex-guide", "remember", "backlog"]);
  assert.equal(fresh.manifest.client.slug, "owner-brain");
  assert.equal(fresh.manifest.infrastructure.cloudflare.account_id, "a".repeat(32));
});
test("every setup heading uses STEP n of 6 with the long wait announced first", () => {
  const headings = [...fresh.output.matchAll(/^  STEP \d of 6 · .+$/gm)].map(([line]) => line);
  assert.equal(headings.length, 6);
  assert.match(headings[2], /^  STEP 3 of 6 · creating your Brain · about 3 min$/);
  assert.match(headings[5], /^  STEP 6 of 6 · your first files/);
});
test("completed steps have one done line each", () => {
  for (let step = 1; step <= 6; step++) {
    assert.equal(fresh.output.split("\n").filter((line) => line.startsWith(`  ✅ STEP ${step} of 6 done: `)).length, 1);
  }
});
test("the setup file uses the display path and the account confirmation shows its name", () => {
  assert.match(fresh.output, /  ✓    Setup file saved: /);
  assert.ok(fresh.output.includes(`Setup file saved: ${displayPathForTesting(fresh.target, process.cwd())}`));
  assert.ok(fresh.output.includes('Cloudflare account "Owner account"'));
  assert.equal(fresh.output.includes("a".repeat(32)), false);
});
test("key and answer copy uses owner words", () => {
  assert.ok(fresh.output.includes("✓    Brain key saved on this computer"));
  assert.ok(fresh.output.includes("Answers: built-in model for now. Next we can switch to Claude (recommended)."));
});
test("a shared Brain folder is shown once for both clients", () => {
  assert.equal(fresh.events.filter((event) => event.endsWith("-guide")).length, 2);
  assert.equal(fresh.output.split("\n").filter((line) => /Your Brain folder:/.test(line)).length, 1);
  const folder = displayPathForTesting(join(fresh.root, "owner-brain"), process.cwd());
  assert.equal(fresh.output.split("\n").filter((line) => line.includes(folder) && !line.includes("brain.manifest.json")).length, 1);
  assert.ok(fresh.output.includes("✓    Connected to Claude Code"));
  assert.ok(fresh.output.includes("Restart Claude Code, then ask a question."));
});
test("normal owner output ends in a truthful check summary without the probe notice", () => {
  assert.ok(fresh.events.includes("backlog"), "the finish decision was reached");
  assert.doesNotMatch(fresh.output, /regression questions|adaptive acceptance|query-visible/);
  assert.match(fresh.output.trimEnd(), /✓    Connected to Codex$/);
});
test("success glyph is a check on and off a TTY", () => {
  assert.equal(successMark(false), "✓");
  assert.equal(strip(successMark(true)), "✓");
});
test("verbose retains technician detail as one notice", async () => {
  const run = await runSetup({ flags: { verbose: true } });
  assert.ifError(run.failure);
  assert.ok(run.events.includes("backlog"));
  assert.equal(run.output.split("\n").filter((line) => /regression questions/.test(line)).length, 1);
  assert.match(run.output, /regression questions[^\n]*query-visible/);
});
const failedChecks = [
  { name: "Node.js", status: "ok", detail: "ready" },
  { name: "Free space", status: "warn", detail: "check space", fix: "Make room for files." },
  { name: "Claude Code", status: "fail", detail: "not signed in", fix: "Open Claude Code once and sign in." },
];
test("machine check says Needs you with the fix underneath, without the init hint", async () => {
  const run = await runSetup({ checks: failedChecks });
  assert.deepEqual(run.events, ["preflight"], "the failing check was reached before any later stage");
  assert.ok(run.failure);
  assert.match(run.output, /  ✓    Node.js/);
  assert.match(run.output, /  !    Free space[^\n]*\n    Make room for files\./);
  assert.match(run.output, /  ✗    Claude Code · Needs you[^\n]*\n    Open Claude Code once and sign in\./);
  assert.doesNotMatch(run.output, /FAIL/);
  assert.doesNotMatch(run.failure.message, /manifest|brain init|token/);
});
test("verbose preserves the first-run init hint without running later stages", async () => {
  const run = await runSetup({ checks: failedChecks, flags: { verbose: true } });
  assert.deepEqual(run.events, ["preflight"]);
  assert.ok(run.failure);
  assert.ok(run.failure.message.includes(shown("brain init <path>")));
});
test("warnings without an owner action stay in verbose output", async () => {
  const checks = [{ name: "Free disk space", status: "warn", detail: "3.1 GiB free" }];
  const owner = await runSetup({ checks });
  assert.ifError(owner.failure);
  assert.ok(owner.events.includes("backlog"), "setup reached the finish with this warning");
  assert.doesNotMatch(owner.output, /Free disk space/);
  const technician = await runSetup({ checks, flags: { verbose: true } });
  assert.ifError(technician.failure);
  assert.ok(technician.events.includes("backlog"));
  assert.match(technician.output, /  !    Free disk space · 3.1 GiB free/);
});
test("CONTROL: setup still rejects unsupported JSON before entering preflight", async () => {
  const run = await runSetup({ flags: { json: true } });
  assert.ok(run.failure);
  assert.match(run.failure.message, /unknown option --json/);
  assert.deepEqual(run.events, []);
});
test("CONTROL: failed wiring reaches the decision and never claims setup is done", async () => {
  const run = await runSetup({ failWiring: true });
  assert.ok(run.failure);
  assert.ok(run.events.includes("wire"));
  assert.equal(run.events.includes("remember"), false);
  assert.doesNotMatch(run.output, /✅ STEP 5 of 6 done:|✓    Connected to Claude Code/);
});
test("skipped connections never appear as connected in the finish summary", async () => {
  const run = await runSetup({ flags: { "no-connect": true } });
  assert.ifError(run.failure);
  assert.ok(run.events.includes("remember"));
  assert.match(run.output, /✅ STEP 5 of 6 done: skipped on this computer/);
  assert.doesNotMatch(run.output, /✓    Connected to/);
});
test("a preserved damaged guide keeps its warning without claiming its rules are ready", async () => {
  const run = await runSetup({ guideStatus: "preserved_damaged_section" });
  assert.ifError(run.failure);
  assert.equal(run.events.filter((event) => event.endsWith("-guide")).length, 2);
  assert.match(run.output, /damaged/);
  assert.doesNotMatch(run.output, /Your Brain folder:/);
});
