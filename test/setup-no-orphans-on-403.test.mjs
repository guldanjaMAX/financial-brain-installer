/**
 * A real Windows install hit `brain setup` step 3 of 6 after it had ALREADY
 * created D1, a Vectorize index, applied every migration, uploaded the
 * Worker, and enabled the workers.dev route. The last thing step 3 does is
 * read the account's workers.dev subdomain so it can save a token-free URL,
 * and on the browser-sign-in path that read can answer 401/403 (or find no
 * credential at all) while every call around it succeeds. Before this fix,
 * persistWorkersDevDomain died unconditionally on that read failing, which
 * left the owner holding billable, already-created resources with no address
 * for them and a message that pointed at a Cloudflare setting rather than the
 * actual denial.
 *
 * cmdDeploy is the exact function that failed (it is the last thing setup's
 * step 3 runs), so these exercise it directly rather than the full six-step
 * `brain setup` orchestration, which has its own dedicated test files for its
 * D1/Vectorize/migration machinery. Nothing here touches a network: every
 * Cloudflare and Worker call is answered by an injected fetch.
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  cmdDeploy,
  cmdProvision,
  VECTOR_METADATA_INDEXES,
  ensureMetadataIndex,
  cmdSetup,
  commandPath,
  detectWorkersPlan,
  displayPathForTesting,
  ensureVectorDrainSchedule,
  persistWorkersDevDomain,
  renderCliCommands,
  withCloudflareControlCredential,
} from "../brain.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

const ACCOUNT_ID = "a".repeat(32);
const AUTH_PROFILE = `financial-brain-${"b".repeat(24)}`;
const SLUG = "acme";
const SCRIPT_NAME = "acme-brain";
const ACCOUNT_DISPLAY_NAME = "display-fixture";
const SUBDOMAIN_LABEL = "exact-fixture-subdomain";
const CANDIDATE_DOMAIN = `${SCRIPT_NAME}.${SUBDOMAIN_LABEL}.workers.dev`;
const DISPLAY_NAME_DOMAIN = `${SCRIPT_NAME}.${ACCOUNT_DISPLAY_NAME}.workers.dev`;

const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-setup-403-")));
after(() => rmSync(sandbox, { recursive: true, force: true }));

let manifestCounter = 0;
function writeManifest(brain = {}) {
  const path = join(sandbox, `fixture-${manifestCounter++}.manifest.json`);
  const value = {
    client: { slug: SLUG, display_name: "Acme" },
    brain: { worker_name: SCRIPT_NAME, ...brain },
    infrastructure: {
      cloudflare: {
        account_id: ACCOUNT_ID,
        d1_database_id: "db-403-fixture",
        storage: "d1",
        vectorize_index: SCRIPT_NAME,
        drain_cron: "* * * * *",
      },
    },
  };
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function apiResponse(result, { success = true, status = 200, code = 1000, message = "fixture denial" } = {}) {
  return new Response(JSON.stringify({
    success,
    result: success ? result : null,
    errors: success ? [] : [{ code, message }],
  }), { status, headers: { "content-type": "application/json" } });
}

function healthResponse(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/**
 * Every Cloudflare and Worker call cmdDeploy's fresh-install path actually
 * makes, for one D1-storage manifest naming `SCRIPT_NAME`. `subdomainRead`
 * selects the account-level `/workers/subdomain` GET's outcome (the exact
 * call the field report's 403 came from); `health` selects what the resulting
 * candidate's `/health` answers. Anything not modeled throws, so a call this
 * fix does not expect is loud rather than silently unanswered.
 */
function harness({ subdomainRead, health = null, initialSchedules = [], scheduleInventory = "ok" }) {
  const calls = [];
  const healthHosts = [];
  let schedules = initialSchedules.map(cron => ({ cron }));
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init.method || "GET";
    calls.push(`${method} ${path}`);
    if (path === "/client/v4/accounts" && method === "GET") {
      return apiResponse([{ id: ACCOUNT_ID, name: ACCOUNT_DISPLAY_NAME }]);
    }
    if (path.endsWith(`/workers/scripts/${SCRIPT_NAME}`) && method === "PUT") {
      return apiResponse({});
    }
    if (path.endsWith(`/workers/scripts/${SCRIPT_NAME}/subdomain`) && method === "POST") {
      return apiResponse({ enabled: true });
    }
    if (path === `/client/v4/accounts/${ACCOUNT_ID}/workers/subdomain` && method === "GET") {
      return subdomainRead === "denied"
        ? apiResponse(null, { success: false, status: 403, code: 10000, message: "Authentication error" })
        : apiResponse({ subdomain: SUBDOMAIN_LABEL });
    }
    if (path.endsWith(`/workers/scripts/${SCRIPT_NAME}/schedules`) && method === "GET") {
      if (scheduleInventory === "unreadable") {
        return apiResponse(null, { success: false, status: 403 });
      }
      return apiResponse(schedules);
    }
    if (path.endsWith(`/workers/scripts/${SCRIPT_NAME}/schedules`) && method === "PUT") {
      if (scheduleInventory === "paid-required") {
        return apiResponse(null, { success: false, status: 400, message: "Workers Paid required" });
      }
      if (scheduleInventory === "missing-subdomain") {
        return apiResponse(null, { success: false, status: 400, code: 10063 });
      }
      if (scheduleInventory !== "lost-write") schedules = JSON.parse(init.body);
      return apiResponse([]);
    }
    if (path === "/health") {
      healthHosts.push(url.hostname);
      if (Array.isArray(health)) {
        // A scripted route: each probe consumes the next answer, and the last
        // one repeats, so "permanent" outcomes need only one entry.
        const step = health[Math.min(healthHosts.length - 1, health.length - 1)];
        if (step === "fetch-error") throw new Error("fetch failed: connection reset (fixture)");
        if (step === "healthy") return healthResponse({ brain: SLUG, version: VERSION });
        if (step === "stale") return healthResponse({ brain: SLUG, version: "0.0.1" });
        if (step === "wrong-brain") return healthResponse({ brain: "someone-else", version: VERSION });
        return healthResponse({ error: "fixture" }, { status: step });
      }
      if (health === "healthy") return healthResponse({ brain: SLUG, version: VERSION });
      if (health === "wrong-brain") return healthResponse({ brain: "someone-else", version: VERSION });
      if (health === "down") throw new Error("fetch failed: connection refused (fixture)");
      throw new Error("this scenario must never probe /health");
    }
    throw new Error(`offline fixture has no response for ${method} ${path}`);
  };
  return { fetchImpl, calls, healthHosts, schedules: () => schedules.map(row => row.cron) };
}

for (const arm of ["fresh", "existing", "unreadable", "lost-write"]) {
  test(`deploy schedule inventory and exact readback: ${arm}`, async () => {
    const h = harness({ subdomainRead: "ok", health: "healthy",
      initialSchedules: arm === "fresh" ? [] : ["7 6 * * *"],
      scheduleInventory: arm,
    });
    const run = () => withFixture(h.fetchImpl, () => cmdDeploy(writeManifest()));
    if (arm === "unreadable") await assert.rejects(run, /schedule inventory could not be verified/);
    else if (arm === "lost-write") await assert.rejects(run, /required schedules did not read back/);
    else await run();
    assert.ok(h.calls.some(call => call === `PUT /client/v4/accounts/${ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}`),
      "all arms reached the actual Worker upload");
    const scheduleCalls = h.calls.filter(call => call.endsWith("/schedules"));
    assert.deepEqual(scheduleCalls.map(call => call.split(" ")[0]),
      arm === "unreadable" ? ["GET"] : ["GET", "PUT", "GET"],
      "unknown inventory refuses before replacement; every write needs exact readback");
    assert.deepEqual(h.schedules(), arm === "fresh" ? ["* * * * *"]
      : arm === "existing" ? ["7 6 * * *", "* * * * *"] : ["7 6 * * *"]);
  });
}

let namedProfileTokenReReads = 0;

const SETUP_SCHEDULE_RETRY = "Setup could not confirm your Brain's indexing schedule. Nothing needs undoing. Wait a minute, then run the same setup command again.";
const SETUP_SCHEDULE_PAID = "Your Cloudflare account needs the Workers Paid plan so your Brain can index new documents. Nothing is broken and nothing needs undoing. Turn on the plan, then run the same setup command again.";

for (const { arm, initialSchedules, methods, failure } of [
  { arm: "empty", initialSchedules: [], methods: ["GET", "PUT", "GET"] },
  { arm: "present", initialSchedules: ["* * * * *"], methods: ["GET"] },
  { arm: "paid-required", initialSchedules: [], methods: ["GET", "PUT"], failure: SETUP_SCHEDULE_PAID },
  { arm: "missing-subdomain", initialSchedules: [], methods: ["GET", "PUT", "GET", "PUT"],
    failure: "Cloudflare could not confirm the workers.dev subdomain needed for your Brain's indexing schedule. Check the subdomain under Workers & Pages, then run the same command again." },
  { arm: "unreadable", initialSchedules: [], methods: ["GET"], failure: SETUP_SCHEDULE_RETRY },
  { arm: "lost-write", initialSchedules: [], methods: ["GET", "PUT", "GET"], failure: SETUP_SCHEDULE_RETRY },
]) {
  test(`live setup schedule: ${arm}`, async () => {
    const h = harness({ subdomainRead: "ok", initialSchedules, scheduleInventory: arm });
    const target = writeManifest({ domain: "fixture.invalid" });
    const stages = [];
    let thrown;
    const lines = await captureOutput(async () => {
      try {
        await withFixture(h.fetchImpl, () => cmdSetup(target, {
          flags: {},
          ask: async (_message, fallback) => fallback,
          doctorRunAll: async () => [],
          configureStandardAdminKeyStorage: () => ({ changed: false }),
          prepareSetupAdminKey: async () => ({ source: "durable", value: "k".repeat(48), plan: { backend: "file" } }),
          cmdVerify: async () => {},
          cmdProvision: async () => {},
          setupWorkerScriptExists: async () => true,
          probeExistingWorkerHealth: async () => {
            stages.push("live");
            return { version: VERSION, acceptingDocuments: true };
          },
          cmdMigrate: async () => { stages.push("migrate"); },
          cmdDeploy: async () => { stages.push("deploy"); },
          cmdSecrets: async () => { stages.push("secrets"); },
          cmdDrain: async () => {},
          cmdHealth: async () => {},
          wireAgents: async () => ({ wired: [], failures: [], skipped: [] }),
          backlogCount: async () => 0,
          installedManifestOptions: { home: sandbox, stateDirectory: join(sandbox, "installed-state") },
        }));
      } catch (error) {
        thrown = error;
      }
    });
    assert.equal(stages[0], "live", "reached the same-release Worker decision");
    const schedulePath = `/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/${SCRIPT_NAME}/schedules`;
    assert.deepEqual(h.calls.filter(call => call.endsWith("/schedules")), methods.map(method => `${method} ${schedulePath}`));
    assert.deepEqual(h.schedules(), failure ? initialSchedules : ["* * * * *"]);
    if (failure) assert.equal(thrown?.message, failure);
    else assert.equal(thrown, undefined);
    assert.deepEqual(stages, failure ? ["live"] : ["live", "secrets"]);
    assert.equal(lines.some(line => line.includes("Brain setup complete")), !failure);
  });
}

const workerRoot = `/client/v4/accounts/${ACCOUNT_ID}/workers`;
const refused = (code, status = 400) => apiResponse(null, { success: false, status, code });

test("10063 reserves and verifies a subdomain, then rereads schedules before retrying once", async () => {
  const calls = [];
  let label, schedules;
  const fetchImpl = async (url, { method, body }) => {
    const path = new URL(url).pathname.slice(workerRoot.length);
    calls.push(method + " " + path);
    if (path === "/subdomain") {
      if (method === "PUT") label = JSON.parse(body).subdomain;
      return label ? apiResponse({ subdomain: label }) : refused(10007, 404);
    }
    if (method === "PUT") {
      if (!label) return refused(10063);
      schedules = JSON.parse(body);
    }
    return apiResponse(schedules ?? (label ? [{ cron: "5 6 * * *" }] : []));
  };
  await withFixture(fetchImpl, () => ensureVectorDrainSchedule({
    accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, cfg: {}, context: "setup",
  }));
  const path = "/scripts/" + SCRIPT_NAME + "/schedules";
  assert.deepEqual(calls, ["GET " + path, "PUT " + path, "GET /subdomain", "PUT /subdomain",
    "GET /subdomain", "GET " + path, "PUT " + path, "GET " + path]);
  assert.deepEqual(schedules, [{ cron: "5 6 * * *" }, { cron: "* * * * *" }]);
});

async function probe(...responses) {
  const calls = [], warnings = [];
  let cleanup;
  const plan = await withFixture(async (url, init) => {
    calls.push({ path: new URL(url).pathname, method: init.method, body: init.body });
    const reply = responses.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  }, () => detectWorkersPlan({ id: ACCOUNT_ID }, {
    warn: line => warnings.push(line), onCleanupFailure: value => { cleanup = value; },
  }));
  assert.equal(responses.length, 0);
  assert.equal(calls[0].path, workerRoot + "/subdomain");
  const scripts = calls.filter(call => call.path !== workerRoot + "/subdomain");
  for (const call of scripts) {
    assert.match(call.path, new RegExp("^" + workerRoot + "/scripts/fb-plancheck-[a-f0-9]{32}$"));
    assert.equal(call.path, scripts[0].path);
  }
  return { plan, warnings, cleanup, calls, methods: calls.map(call => call.method) };
}

const address = () => apiResponse({ subdomain: SUBDOMAIN_LABEL });
test("plan probe recognizes only a structured 100328 and leaves Free alone", async () => {
  const result = await probe(address(), refused(100328));
  assert.equal(result.plan, "free");
  assert.deepEqual(result.methods, ["GET", "PUT"]);
  const form = result.calls[1].body;
  const metadata = JSON.parse(await form.get("metadata").text());
  assert.deepEqual(metadata, { main_module: "index.js", limits: { cpu_ms: 50 } });
  assert.equal(form.get(metadata.main_module).type, "application/javascript+module");
  const other = await probe(address(), apiResponse(null, { status: 400, success: false, message: "100328" }));
  assert.equal(other.plan, "unknown");
  assert.deepEqual(other.methods, ["GET", "PUT"]);
});

test("plan probe requires DELETE and a 404 for the same random script before Paid", async () => {
  const result = await probe(address(), apiResponse({}), apiResponse(null), refused(10007, 404));
  assert.equal(result.plan, "paid");
  assert.deepEqual(result.methods, ["GET", "PUT", "DELETE", "GET"]);
  assert.deepEqual(result.warnings, []);
});

test("plan probe rechecks the subdomain on 10063 and retries the same upload once", async () => {
  const result = await probe(address(), refused(10063), address(), apiResponse({}), apiResponse(null), refused(10007, 404));
  assert.equal(result.plan, "paid");
  assert.deepEqual(result.methods, ["GET", "PUT", "GET", "PUT", "DELETE", "GET"]);
  assert.equal(result.calls[2].path, workerRoot + "/subdomain");
});

test("a failed 10063 repair is unknown and cannot trigger a delete or a Free result", async () => {
  const result = await probe(address(), refused(10063), refused(100328));
  assert.equal(result.plan, "unknown");
  assert.deepEqual(result.methods, ["GET", "PUT", "GET"]);
  assert.deepEqual(result.warnings, []);
});

test("a 404 on DELETE cannot stand in for a confirmed readback", async () => {
  const result = await probe(address(), apiResponse({}), refused(10007, 404));
  assert.equal(result.plan, "unknown");
  assert.equal(result.warnings.length, 1);
});

for (const failure of ["delete refused", "still present", "readback denied"]) {
  test("plan cleanup reports the exact Worker and support code when " + failure, async () => {
    const responses = failure === "delete refused" ? [refused(10000, 403)]
      : [apiResponse(null), failure === "still present" ? apiResponse({}) : refused(10000, 403)];
    const result = await probe(address(), apiResponse({}), ...responses);
    assert.equal(result.plan, "unknown");
    assert.equal(result.calls[2].method, "DELETE");
    assert.equal(result.cleanup.worker, result.calls[1].path.split("/").at(-1));
    assert.equal(result.cleanup.supportCode, "CLOUDFLARE_PLAN_CHECK_CLEANUP");
    assert.equal(result.warnings.length, 1);
    assert.ok(result.warnings[0].includes(result.cleanup.worker));
    assert.ok(result.warnings[0].includes(result.cleanup.supportCode));
  });
}

test("plan network failures stay unknown, including an upload whose reply was lost", async () => {
  const offline = await probe(new Error("offline"));
  assert.equal(offline.plan, "unknown");
  assert.deepEqual(offline.methods, ["GET"]);
  const lost = await probe(address(), new Error("offline"), apiResponse(null), refused(10007, 404));
  assert.equal(lost.plan, "unknown");
  assert.deepEqual(lost.methods, ["GET", "PUT", "DELETE", "GET"]);
});

async function withFixture(fetchImpl, run, { workersSubdomain = SUBDOMAIN_LABEL } = {}) {
  namedProfileTokenReReads = 0;
  const priorFetch = globalThis.fetch;
  const priorToken = process.env.CLOUDFLARE_API_TOKEN;
  try {
    globalThis.fetch = fetchImpl;
    delete process.env.CLOUDFLARE_API_TOKEN;
    return await withCloudflareControlCredential(run, {
      accountId: ACCOUNT_ID,
      authProfile: AUTH_PROFILE,
      interactive: false,
      allowBrowserReauth: false,
      allowTokenRecovery: false,
      // A rejected named-profile request tries one token re-read. The fixture
      // answers it offline as unavailable instead of spawning Wrangler.
      oauthOptions: {
        processRunner: () => {
          namedProfileTokenReReads += 1;
          return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        },
      },
      withOAuthSession: async ({ action }) => action({
        token: Buffer.from("named-profile-fixture-token"),
        profile: AUTH_PROFILE,
        account: { id: ACCOUNT_ID, name: ACCOUNT_DISPLAY_NAME },
        preflight: {
          status: "ready",
          account: { id: ACCOUNT_ID, name: ACCOUNT_DISPLAY_NAME },
          checks: ["account", "workers", "workers_subdomain", "d1", "vectorize", "workers_ai"],
          ...(workersSubdomain ? { workersSubdomain } : {}),
        },
      }),
    });
  } finally {
    globalThis.fetch = priorFetch;
    if (priorToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = priorToken;
  }
}

function writeProvisionRecoveryManifest(label) {
  const path = join(sandbox, `provision-${label}-${manifestCounter++}.manifest.json`);
  writeFileSync(path, JSON.stringify({
    client: { slug: "fixture", display_name: "Fixture Owner" },
    brain: { worker_name: "fixture-brain" },
    infrastructure: {
      cloudflare: {
        account_id: ACCOUNT_ID,
        auth_profile: AUTH_PROFILE,
        d1_database_name: "fixture-brain",
        storage: "d1",
        vectorize_index: "fixture-403-index",
        drain_cron: "* * * * *",
      },
    },
    safety: { ocr: { enabled: false } },
    sources: [],
    testing: { probe_questions: [] },
  }));
  return path;
}

async function runProvisionRecoveryScenario(mode, { platform = "darwin" } = {}) {
  const manifestPath = writeProvisionRecoveryManifest(mode);
  const calls = [];
  const metadata = new Map();
  let databaseCreated = false;
  let indexCreated = false;
  let refusalIssued = false;
  let verifyCalls = 0;
  let storedLoads = 0;
  const wranglerCalls = [];
  const prompts = [];
  const oauthToken = "o".repeat(40);
  const recoveryToken = "t".repeat(40);
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init.method || "GET";
    const authorization = String(init.headers?.Authorization || init.headers?.authorization || "");
    const recovery = authorization.includes(recoveryToken);
    calls.push({ method, path, recovery });

    if (path === "/client/v4/accounts" && method === "GET") {
      return apiResponse([{ id: ACCOUNT_ID, name: "Fixture Account" }]);
    }
    if (path === `/client/v4/accounts/${ACCOUNT_ID}/d1/database` && method === "GET") {
      return apiResponse(databaseCreated ? [{ name: "fixture-brain", uuid: "fixture-database" }] : []);
    }
    if (path === `/client/v4/accounts/${ACCOUNT_ID}/d1/database` && method === "POST") {
      databaseCreated = true;
      return apiResponse({ name: "fixture-brain", uuid: "fixture-database" });
    }
    if (path === `/client/v4/accounts/${ACCOUNT_ID}/d1/database/fixture-database/query` && method === "POST") {
      return apiResponse({ results: [] });
    }
    if (path === `/client/v4/accounts/${ACCOUNT_ID}/vectorize/v2/indexes` && method === "GET") {
      if (["wrangler-create-refusal", "wrangler-metadata-refusal"].includes(mode)) {
        return apiResponse(null, { success: false, status: 500, code: 1000, message: "fixture API fallback" });
      }
      return apiResponse(indexCreated ? [{ name: "fixture-403-index", config: { dimensions: 768, metric: "cosine" } }] : []);
    }
    if (path === `/client/v4/accounts/${ACCOUNT_ID}/vectorize/v2/indexes` && method === "POST") {
      if (!recovery && !refusalIssued && ["server", "network", "already-exists", "forbidden-no-code", "recovery-refusal"].includes(mode)) {
        refusalIssued = true;
        if (mode === "network") throw new Error("network unavailable for fixture-403-index");
        if (mode === "server") {
          return apiResponse(null, { success: false, status: 500, code: 1000, message: "fixture-403-index temporary failure" });
        }
        if (mode === "already-exists") {
          return apiResponse(null, { success: false, status: 409, code: 1000, message: "fixture-403-index already exists" });
        }
        if (mode === "forbidden-no-code") {
          return apiResponse(null, { success: false, status: 403, code: 1000, message: "fixture permission refusal" });
        }
        return apiResponse(null, { success: false, status: 403, code: 10000, message: "Authentication error" });
      }
      if (mode === "recovery-refusal" && recovery) {
        return apiResponse(null, { success: false, status: 403, code: 10000, message: "Authentication error" });
      }
      indexCreated = true;
      return apiResponse({ name: "fixture-403-index" });
    }
    const metadataList = new RegExp(`/vectorize/v2/indexes/fixture-403-index/metadata_index/list$`).test(path);
    if (metadataList && method === "GET") {
      if (mode === "metadata-list-refusal" && !recovery && !refusalIssued) {
        refusalIssued = true;
        return apiResponse(null, { success: false, status: 403, code: 10000, message: "Authentication error" });
      }
      return apiResponse({
        metadataIndexes: [...metadata].map(([propertyName, indexType]) => ({ propertyName, indexType })),
      });
    }
    const metadataCreate = new RegExp(`/vectorize/v2/indexes/fixture-403-index/metadata_index/create$`).test(path);
    if (metadataCreate && method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      metadata.set(body.propertyName, body.indexType);
      return apiResponse({ mutationId: `fixture-${body.propertyName}` });
    }
    throw new Error(`offline provision fixture has no response for ${method} ${path}`);
  };

  const priorFetch = globalThis.fetch;
  const priorLog = console.log;
  const priorError = console.error;
  const longWranglerRefusal =
    `${"fixture diagnostic ".repeat(12)}A request to the Cloudflare API failed. ` +
    "Vectorize permission was refused [code: 10000]";
  const wranglerCommand = (args) => {
    wranglerCalls.push([...args]);
    if (mode === "wrangler-metadata-refusal" && args.includes("list-metadata-index")) {
      return { ok: true, out: "[]", stdout: "[]", stderr: "" };
    }
    if (mode === "wrangler-metadata-refusal" && args.includes("create-metadata-index")) {
      return { ok: false, out: longWranglerRefusal, stdout: "", stderr: longWranglerRefusal };
    }
    if (args.includes("create")) {
      return mode === "wrangler-create-refusal"
        ? { ok: false, out: longWranglerRefusal, stdout: "", stderr: longWranglerRefusal }
        : { ok: true, out: "", stdout: "", stderr: "" };
    }
    return { ok: true, out: "", stdout: "", stderr: "" };
  };
  let outcome;
  try {
    globalThis.fetch = fetchImpl;
    console.log = () => {};
    console.error = () => {};
    outcome = await withCloudflareControlCredential(() => cmdSetup(manifestPath, {
      flags: { "no-connect": true },
      preflightChecks: [],
      ask: async () => "",
      configureStandardAdminKeyStorage: () => ({ changed: false }),
      prepareSetupAdminKey: async () => ({ source: "durable", value: "fixture-admin-key" }),
      cmdVerify: async () => { verifyCalls += 1; },
      ...(["wrangler-create-refusal", "wrangler-metadata-refusal"].includes(mode) ? {
        cmdProvision: (path, options) => cmdProvision(path, { ...options, wranglerCommand }),
      } : {}),
      cmdMigrate: async () => {},
      cmdDeploy: async () => {},
      ...(mode === "browser-only" ? {
        domainSaveOptions: {
          verifyWorkersDevCandidate: async () => ({ ok: true }),
        },
      } : {}),
      setupWorkerScriptExists: async () => false,
      cmdSecrets: async () => {},
      cmdDrain: async () => {},
      cmdHealth: async () => {},
      rememberInstalledManifest: () => {},
      backlogCount: async () => 0,
      connectAgents: false,
    }), {
      manifestPath,
      accountId: ACCOUNT_ID,
      authProfile: AUTH_PROFILE,
      interactive: true,
      allowBrowserReauth: true,
      allowTokenRecovery: mode !== "browser-only",
      browserOnly: mode === "browser-only",
      // The recovery offer and the saved recovery token below are the macOS
      // lane. The win32 rule they stand for is proved by "on win32 a mid-setup
      // search-index refusal keeps its real refusal and offers no recovery".
      platform,
      resumeCommand: `brain setup ${commandPath(manifestPath)}`,
      recoveryCommand: `brain setup ${commandPath(manifestPath)} --cloudflare-token`,
      askFn: async (question) => { prompts.push(question); return "y"; },
      loadStoredCloudflareToken: () => { storedLoads += 1; return Buffer.from(recoveryToken); },
      storedTokenReference: () => "fixture protected store",
      oauthOptions: {
        processRunner: () => ({
          status: 0,
          signal: null,
          error: null,
          stdout: Buffer.from(JSON.stringify({ type: "oauth", token: oauthToken })),
          stderr: Buffer.alloc(0),
        }),
      },
      withOAuthSession: async (request) => request.action({
        token: Buffer.from(oauthToken),
        profile: AUTH_PROFILE,
        account: { id: ACCOUNT_ID, name: "Fixture Account" },
        preflight: {
          status: "ready",
          checks: ["account", "workers", "d1", "vectorize", "workers_ai"],
          ...(mode === "browser-only" ? { workersSubdomain: SUBDOMAIN_LABEL } : {}),
        },
      }),
    }).then((value) => ({ value }), (error) => ({ error }));
  } finally {
    globalThis.fetch = priorFetch;
    console.log = priorLog;
    console.error = priorError;
  }
  return {
    ...outcome,
    manifestPath,
    calls,
    databaseCreated,
    indexCreated,
    metadata,
    verifyCalls,
    storedLoads,
    prompts,
    wranglerCalls,
    longWranglerRefusal,
  };
}

test("Wrangler access alone creates and verifies D1, Vectorize and its metadata indexes", async () => {
  const run = await runProvisionRecoveryScenario("browser-only");
  assert.ifError(run.error);
  assert.equal(run.databaseCreated, true);
  assert.equal(run.indexCreated, true);
  assert.ok(run.metadata.size > 0);
  assert.equal(run.calls.some((call) => call.recovery), false);
  const metadataCalls = run.calls.filter((call) => call.path.includes("/metadata_index/"));
  assert.equal(metadataCalls.at(-1)?.method, "GET");
  assert.match(metadataCalls.at(-1)?.path, /metadata_index\/list$/);
  assert.deepEqual(run.prompts, []);
  assert.equal(run.storedLoads, 0);
});

test("setup recovers a real metadata-list refusal and adopts the D1 it already created", async () => {
  const run = await runProvisionRecoveryScenario("metadata-list-refusal");
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.verifyCalls, 2, "both the refused setup and its approved recovery rerun must reach verification");
  assert.equal(run.storedLoads, 1, "the recovery credential decision point must be reached once");
  assert.equal(run.prompts.length, 2, "the recovery offer and saved credential each require approval");
  assert.equal(run.calls.filter((call) => call.method === "POST" && call.path.endsWith("/d1/database")).length, 1,
    "the rerun must adopt the first D1 instead of creating another");
  assert.ok(run.calls.some((call) => call.recovery && call.path.endsWith("/d1/database/fixture-database/query")),
    "the recovery rerun must reach the D1 adoption proof");
  assert.equal(run.metadata.size, 6, "all search filters must be active after the recovery rerun");
  const saved = JSON.parse(readFileSync(run.manifestPath, "utf8"));
  assert.equal(saved.infrastructure.cloudflare.d1_database_id, "fixture-database");
  assert.equal(saved.infrastructure.cloudflare.vectorize_index, "fixture-403-index");
});

test("on win32 a mid-setup search-index refusal keeps its real refusal and offers no recovery", async () => {
  const run = await runProvisionRecoveryScenario("metadata-list-refusal", { platform: "win32" });
  assert.ok(run.error, "win32 must fail closed instead of entering the recovery lane");
  assert.equal(run.verifyCalls, 1, "the refused setup must reach the real provision path exactly once");
  assert.ok(run.calls.some((call) => !call.recovery && call.path.endsWith("/metadata_index/list")),
    "the browser sign-in refusal decision point must be reached");
  assert.equal(run.storedLoads, 0, "win32 must not load a saved recovery token");
  assert.deepEqual(run.prompts, [], "win32 must not offer a recovery its hidden prompt would refuse");
  assert.equal(run.calls.filter((call) => call.recovery).length, 0, "no recovery credential may reach Cloudflare");
  assert.equal(run.calls.filter((call) => call.method === "POST" && call.path.endsWith("/d1/database")).length, 1,
    "the D1 created before the refusal must be the only one");
  assert.equal(run.error?.code, "REMOTE_PERMISSION_DENIED", run.error?.message);
  assert.match(run.error.message, /cannot request the Vectorize permission this install requires/);
  assert.match(run.error.message, /Workers Scripts Edit[\s\S]*D1 Edit[\s\S]*Vectorize Edit[\s\S]*Workers AI Read/i);
  assert.doesNotMatch(run.error.message, /Nothing was changed/, "setup made progress, so it must not claim otherwise");
  assert.match(run.error.message,
    /Windows has no saved Cloudflare-token recovery or supported hidden token entry in this release\. Stop here and ask the technician for an approved recovery plan; this command will not ask you to type a key\./);
  assert.doesNotMatch(run.error.message, /--cloudflare-token|recovery API token|saved Cloudflare key/,
    "Windows must not be offered a token route it refuses");
  assert.match(run.error.message, /Issue: CLOUDFLARE_OAUTH_SCOPE_MISSING\./);
  assert.doesNotMatch(run.error.message, /opens the protected recovery flow/,
    "Windows must not be sent to a recovery switch whose hidden prompt it refuses");
});

for (const mode of ["server", "network", "already-exists", "forbidden-no-code"]) {
  test(`setup does not convert a ${mode} Vectorize failure into credential recovery`, async () => {
    const run = await runProvisionRecoveryScenario(mode);
    assert.ok(run.error, "the control failure must remain a failure");
    assert.equal(run.verifyCalls, 1, "the setup action must reach the real provision path once");
    assert.equal(run.storedLoads, 0, "the recovery credential path must not run");
    assert.deepEqual(run.prompts, [], "the owner must not receive a credential offer for this failure");
  });
}

test("a scope refusal on the recovery token is not converted into another recovery", async () => {
  const run = await runProvisionRecoveryScenario("recovery-refusal");
  assert.ok(run.error, "the second credential refusal must remain a failure");
  assert.equal(run.verifyCalls, 2, "the original and recovery actions must each reach real provision once");
  assert.equal(run.storedLoads, 1, "only one recovery credential decision is allowed");
  assert.equal(run.prompts.length, 2, "only the initial recovery offer and saved-token approval may be asked");
  assert.equal(run.error?.constructor?.name, "Fatal",
    "the recovery token's own refusal must keep the provision failure type");
  assert.match(run.error?.message || "", /Vectorize could not be provisioned/i);
  assert.doesNotMatch(run.error?.message || "", /browser sign-in was refused/i,
    "a recovery-token refusal must not be relabeled as a browser-session refusal");
});

test("a failed Wrangler index create keeps Cloudflare's complete refusal", async () => {
  const run = await runProvisionRecoveryScenario("wrangler-create-refusal");
  assert.ok(run.error, "the injected Wrangler create refusal must remain a failure");
  assert.ok(run.wranglerCalls.some((args) => args.includes("create")),
    "the real Wrangler create decision point must be reached");
  assert.ok((run.error?.message || "").includes(run.longWranglerRefusal),
    "the owner must receive the complete Wrangler and Cloudflare refusal");
  assert.match(run.error?.message || "", /code: 10000/i);
});

test("a failed Wrangler search-filter create keeps Cloudflare's final reason", async () => {
  const run = await runProvisionRecoveryScenario("wrangler-metadata-refusal");
  assert.ok(run.error, "the injected Wrangler search-filter refusal must remain a failure");
  assert.ok(run.wranglerCalls.some((args) => args.includes("create-metadata-index")),
    "the real Wrangler search-filter create decision point must be reached");
  assert.match(run.error?.message || "", /code: 10000/i,
    "the final Cloudflare reason must survive owner-facing truncation");
});

test("the named-profile lane probes and persists only the exact preflight subdomain", async () => {
  const target = writeManifest();
  const { fetchImpl, calls, healthHosts } = harness({ subdomainRead: "denied", health: "healthy" });
  await withFixture(fetchImpl, () => cmdDeploy(target, { wait: async () => {} }));
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, CANDIDATE_DOMAIN);
  assert.deepEqual(healthHosts, [CANDIDATE_DOMAIN],
    "only the hostname derived from the authenticated preflight subdomain may be probed");
  assert.ok(!healthHosts.includes(DISPLAY_NAME_DOMAIN),
    "the account display name must never become a workers.dev hostname");
  assert.ok(!calls.includes(`GET /client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`),
    "the carried authenticated receipt must avoid a second control-plane read");
});

test("a lane without a preflight receipt reads, probes, and persists the exact fallback subdomain", async () => {
  const target = writeManifest();
  const { fetchImpl, calls, healthHosts } = harness({ subdomainRead: "ok", health: "healthy" });
  await withFixture(fetchImpl, () => cmdDeploy(target, { wait: async () => {} }), {
    workersSubdomain: null,
  });
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, CANDIDATE_DOMAIN);
  assert.ok(calls.includes(`GET /client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`),
    "the no-receipt lane must reach the authenticated fallback decision point");
  assert.deepEqual(healthHosts, [CANDIDATE_DOMAIN]);
});

test("an exact preflight hostname that fails identity is neither persisted nor replaced by a fallback read", async () => {
  const target = writeManifest();
  const { fetchImpl, calls, healthHosts } = harness({ subdomainRead: "ok", health: "wrong-brain" });
  await assert.rejects(
    () => withFixture(fetchImpl, () => cmdDeploy(target, { wait: async () => {} })),
    /exact account hostname was not confirmed as this brain/i,
  );
  assert.deepEqual(healthHosts, [CANDIDATE_DOMAIN],
    "the refusal decision must be reached through the exact authenticated hostname");
  assert.ok(!calls.includes(`GET /client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`),
    "a carried receipt must not be replaced after its exact hostname fails identity");
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, undefined);
});

test("a fallback hostname whose /health answers for a different brain is refused and never saved", async () => {
  const target = writeManifest();
  const { fetchImpl, calls, healthHosts } = harness({ subdomainRead: "ok", health: "wrong-brain" });
  await assert.rejects(
    () => withFixture(fetchImpl, () => cmdDeploy(target, { wait: async () => {} }), {
      workersSubdomain: null,
    }),
    (error) => {
      assert.match(error.message, /exact account hostname was not confirmed as this brain/i);
      assert.match(error.message, /identified itself as "someone-else"/);
      assert.match(error.message, /No address was saved and no admin key was sent to that host/);
      return true;
    },
  );
  assert.ok(calls.includes(`GET /client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`),
    "the no-receipt lane must reach the authenticated fallback decision point");
  assert.deepEqual(healthHosts, [CANDIDATE_DOMAIN],
    "the refusal decision must be reached through the exact fallback hostname");
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, undefined);
});

test("the named-profile lane gives only an owner action after both URL proof and API fallback fail", async () => {
  const target = writeManifest();
  const { fetchImpl, calls, healthHosts } = harness({ subdomainRead: "denied", health: "down" });
  await assert.rejects(
    () => withFixture(fetchImpl, () => cmdDeploy(target, { wait: async () => {} }), {
      workersSubdomain: null,
    }),
    (error) => {
      assert.match(error.message, /confirm the brain's public address/);
      assert.match(error.message, /sign in again/i, "the message must name an action the owner can take");
      assert.match(error.message, /Do not change the Workers subdomain setting/i);
      assert.doesNotMatch(error.message, /Workers Scripts Read|needs a permission|Grant /i,
        "the browser-sign-in path must not diagnose a scope for the owner");
      assert.doesNotMatch(error.message, /Nothing is stranded|picks up|instead of recreating/i,
        "the failure must not promise an unproved safe setup resume");
      return true;
    },
  );
  assert.ok(calls.includes(`GET /client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`),
    "the refusal must follow an attempted authenticated fallback read");
  assert.equal(namedProfileTokenReReads, 1,
    "the rejected named-profile read must try exactly one token re-read");
  assert.equal(
    calls.filter((call) => call === `GET /client/v4/accounts/${ACCOUNT_ID}/workers/subdomain`).length,
    1,
    "without a changed token the rejected read must not be repeated",
  );
  assert.deepEqual(healthHosts, [],
    "without an exact subdomain receipt, no guessed hostname may be probed");
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, undefined);
});

test("the no-credential fallback preserves the wrangler-login and no-shell-token guidance", async () => {
  const target = writeManifest();
  const manifest = JSON.parse(readFileSync(target, "utf8"));
  const priorToken = process.env.CLOUDFLARE_API_TOKEN;
  try {
    delete process.env.CLOUDFLARE_API_TOKEN;
    await assert.rejects(
      persistWorkersDevDomain(target, manifest, { id: ACCOUNT_ID, name: "not a label" }, SCRIPT_NAME),
      (error) => {
        assert.match(error.message, /wrangler@[^\s]+ login/);
        assert.match(error.message, /never paste it\s+into a shell command/i);
        assert.doesNotMatch(error.message, /Workers Scripts Read|subdomain really is unset/i);
        return true;
      },
    );
  } finally {
    if (priorToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = priorToken;
  }
});

/** An injected sleep that records every requested delay and never waits. */
function recordingWait() {
  const delays = [];
  return { delays, wait: async (ms) => { delays.push(ms); } };
}

// A brand-new workers.dev route routinely takes longer than a few seconds to
// answer as the new Worker. The identity gate must give it at least the budget
// cmdHealth gives the same propagation lag (six probes five seconds apart).
const MIN_PROPAGATION_BUDGET_MS = 25_000;

test("a fresh workers.dev route that 404s five times while propagating is still confirmed and saved", async () => {
  const target = writeManifest();
  const { fetchImpl, healthHosts } = harness({
    subdomainRead: "ok",
    health: [404, 404, 404, 404, 404, "healthy"],
  });
  const { delays, wait } = recordingWait();
  await withFixture(fetchImpl, () => cmdDeploy(target, { wait }));
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, CANDIDATE_DOMAIN);
  assert.equal(healthHosts.length, 6, "the gate must keep probing through propagation 404s");
  assert.ok(healthHosts.every((host) => host === CANDIDATE_DOMAIN));
  assert.equal(delays.length, 5, "each propagation miss waits exactly once before the next probe");
});

test("edge 5xx answers and fetch errors while a route propagates are retried, not fatal", async () => {
  const target = writeManifest();
  const { fetchImpl, healthHosts } = harness({
    subdomainRead: "ok",
    health: ["fetch-error", 503, 522, "fetch-error", "healthy"],
  });
  const { delays, wait } = recordingWait();
  await withFixture(fetchImpl, () => cmdDeploy(target, { wait }));
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, CANDIDATE_DOMAIN);
  assert.equal(healthHosts.length, 5);
  assert.equal(delays.length, 4);
});

test("this brain still answering its previous version three times is retried until the new version is live", async () => {
  const target = writeManifest();
  const { fetchImpl, healthHosts } = harness({
    subdomainRead: "ok",
    health: ["stale", "stale", "stale", "healthy"],
  });
  const { delays, wait } = recordingWait();
  await withFixture(fetchImpl, () => cmdDeploy(target, { wait }));
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, CANDIDATE_DOMAIN);
  assert.equal(healthHosts.length, 4, "a stale version of THIS brain is propagation, not a refusal");
  assert.equal(delays.length, 3);
});

test("a workers.dev host that answers for a different brain is refused at once, without retries", async () => {
  const target = writeManifest();
  const { fetchImpl, healthHosts } = harness({
    subdomainRead: "ok",
    health: ["wrong-brain", "healthy"],
  });
  const { delays, wait } = recordingWait();
  await assert.rejects(
    () => withFixture(fetchImpl, () => cmdDeploy(target, { wait })),
    (error) => {
      assert.match(error.message, /identified itself as "someone-else"/);
      assert.match(error.message, /No address was saved and no admin key was sent to that host/);
      return true;
    },
  );
  assert.deepEqual(healthHosts, [CANDIDATE_DOMAIN],
    "the identity refusal must be reached on the first probe and never retried");
  assert.deepEqual(delays, [], "a different brain is not propagation, so nothing waits");
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, undefined);
});

test("a route that never stops 404ing dies after the full propagation budget and names the resume command", async () => {
  const target = writeManifest();
  const { fetchImpl, healthHosts } = harness({ subdomainRead: "ok", health: [404] });
  const { delays, wait } = recordingWait();
  const resume = renderCliCommands(`brain setup ${commandPath(displayPathForTesting(target, process.cwd()))}`);
  await assert.rejects(
    () => withFixture(fetchImpl, () => cmdDeploy(target, { wait })),
    (error) => {
      assert.match(error.message, /exact account hostname was not confirmed as this brain/i);
      assert.match(error.message, /\/health returned 404/);
      assert.ok(renderCliCommands(error.message).includes(resume),
        `the final refusal must name the resume command ${resume}`);
      return true;
    },
  );
  assert.ok(healthHosts.length >= 6, `expected at least six probes, saw ${healthHosts.length}`);
  assert.ok(healthHosts.every((host) => host === CANDIDATE_DOMAIN));
  assert.equal(delays.length, healthHosts.length - 1, "no sleep after the final probe");
  const waited = delays.reduce((sum, ms) => sum + ms, 0);
  assert.ok(waited >= MIN_PROPAGATION_BUDGET_MS,
    `the gate waited ${waited} ms in total, less than the propagation budget`);
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, undefined);
});

/** Capture everything the CLI prints while `run` executes. */
async function captureOutput(run) {
  const lines = [];
  const priorLog = console.log;
  const priorError = console.error;
  console.log = (...args) => { lines.push(args.join(" ")); };
  console.error = (...args) => { lines.push(args.join(" ")); };
  try {
    await run();
  } finally {
    console.log = priorLog;
    console.error = priorError;
  }
  // Strip ANSI styling so the assertions read the words the owner reads.
  return lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, ""));
}

// The identity gate can sit for about a minute after "workers.dev route
// enabled". A silent minute reads as a hang, so each retry says what it is
// waiting for in the same words the drain warm-up already uses.
test("each propagation retry of the identity gate prints its progress like the drain warm-up", async () => {
  const target = writeManifest();
  const { fetchImpl, healthHosts } = harness({ subdomainRead: "ok", health: [404, 404, 503, "fetch-error", "stale", "healthy"] });
  const { delays, wait } = recordingWait();
  const lines = await captureOutput(() => withFixture(fetchImpl, () => cmdDeploy(target, { wait })));
  assert.equal(healthHosts.length, 6);
  const progress = lines.filter((line) => /Retrying \d+\/\d+ in \d+ second\(s\)\./.test(line));
  assert.equal(progress.length, delays.length, "every wait must be announced, and only waits");
  assert.equal(progress.length, 5);
  const seconds = Math.ceil(delays[0] / 1_000);
  assert.ok(progress[0].includes(
    `the brain's address is not answering yet (404). This is normal just after a deploy. Retrying 1/12 in ${seconds} second(s).`,
  ), progress[0]);
  assert.ok(progress[1].includes("Retrying 2/12 in"), progress[1]);
  assert.ok(progress[2].includes("the brain's address is not answering yet (503)."), progress[2]);
  assert.ok(progress[3].includes("Retrying 4/12 in"), progress[3]);
  assert.match(progress[4], /previous build.*Retrying 5\/12 in \d+ second\(s\)\./);
});

// A probe whose fetch hangs used to be allowed 15 seconds each, so twelve
// probes plus eleven waits could hold setup silently for about four minutes.
// Each probe's own timeout now comes out of the same one-minute budget.
test("hanging identity probes stay inside the propagation budget instead of multiplying it", async () => {
  const target = writeManifest();
  const { fetchImpl } = harness({ subdomainRead: "ok", health: "healthy" });
  let clock = 0;
  const timeouts = [];
  const request = async (_url, _init, { timeoutMs } = {}) => {
    timeouts.push(timeoutMs);
    clock += timeoutMs;
    throw new Error(`the health check timed out after ${timeoutMs} ms (fixture)`);
  };
  const wait = async (ms) => { clock += ms; };
  await assert.rejects(
    () => withFixture(fetchImpl, () => cmdDeploy(target, { wait, request, now: () => clock })),
    (error) => {
      assert.match(error.message, /exact account hostname was not confirmed as this brain/i);
      assert.match(error.message, /did not answer/);
      return true;
    },
  );
  assert.ok(timeouts.length >= 2, `expected more than one probe inside the budget, saw ${timeouts.length}`);
  assert.ok(timeouts.every((ms) => Number.isInteger(ms) && ms > 0 && ms <= 10_000),
    `each probe must be bounded, saw ${JSON.stringify(timeouts)}`);
  assert.ok(clock <= 65_000, `the gate held setup for ${clock} ms, far past its one-minute budget`);
  assert.ok(clock >= MIN_PROPAGATION_BUDGET_MS, `the gate gave up after ${clock} ms, before the propagation budget`);
  const saved = JSON.parse(readFileSync(target, "utf8"));
  assert.equal(saved.brain?.domain, undefined);
});

function planTimer() {
  let elapsed = 0;
  const waits = [];
  return { waits, now: () => elapsed, sleep: async ms => {
    assert.ok(ms > 0 && elapsed + ms <= 180_000);
    waits.push(ms);
    elapsed += ms;
  } };
}

const planStop = "Cloudflare still doesn’t show Workers Paid for this account. Please check the plan and try again.";

for (const code of [10027, 100328]) {
  test("plan delay " + code + " rechecks D1 before a second create", async () => {
    const path = writeProvisionRecoveryManifest("delay");
    const planWait = planTimer(), calls = [];
    const db = { name: "fixture-brain", uuid: "fixture-db" };
    const run = withFixture(async (url, { method }) => {
      if (url.endsWith("/accounts")) return apiResponse([{ id: ACCOUNT_ID }]);
      if (url.endsWith("/vectorize/v2/indexes")) return apiResponse(method === "GET" ? [] : {});
      if (url.endsWith("/metadata_index/list")) return apiResponse({ metadataIndexes: VECTOR_METADATA_INDEXES });
      assert.ok(url.endsWith("/d1/database"));
      calls.push(method);
      if (method === "GET") return apiResponse([]);
      return calls.length === 2 ? refused(code) : apiResponse(db);
    }, () => cmdProvision(path, { planWait }));
    await run;
    assert.deepEqual(calls, ["GET", "POST", "GET", "POST"]);
    assert.ok(planWait.now() > 0 && planWait.now() < 180_000);
    assert.equal(JSON.parse(readFileSync(path)).infrastructure.cloudflare.d1_database_id, db.uuid);
  });
}

test("a paid-plan retry never recreates or adopts a database that appeared during the wait", async () => {
  for (const inventory of [[{ name: "fixture-brain", uuid: "other" }], null]) {
    const path = writeProvisionRecoveryManifest("appeared");
    const planWait = planTimer(), calls = [];
    await assert.rejects(withFixture(async (url, { method }) => {
      if (url.endsWith("/accounts")) return apiResponse([{ id: ACCOUNT_ID }]);
      assert.ok(url.endsWith("/d1/database"));
      calls.push(method);
      return method === "POST" ? refused(10027) : apiResponse(calls.length === 1 ? [] : inventory);
    }, () => cmdProvision(path, { planWait })));
    assert.ok(planWait.now() > 0);
    assert.deepEqual(calls, ["GET", "POST", "GET"]);
    assert.equal(JSON.parse(readFileSync(path)).infrastructure.cloudflare.d1_database_id, undefined);
  }
});

test("the Worker upload waits for Workers Paid and checks the exact script before retrying", async () => {
  for (const appeared of [false, true]) {
    const h = harness({ subdomainRead: "ok", health: "healthy" });
    const planWait = planTimer(), calls = [];
    const run = withFixture(async (url, init) => {
      if (url.endsWith("/scripts/" + SCRIPT_NAME) && init.method === "PUT") {
        calls.push("upload");
        if (calls.length === 1) return refused(100328);
      }
      if (url.endsWith("/scripts/" + SCRIPT_NAME + "/settings") && init.method === "GET") {
        calls.push("check");
        return appeared ? apiResponse({}) : refused(10007, 404);
      }
      return h.fetchImpl(url, init);
    }, () => cmdDeploy(writeManifest(), { planWait }));
    if (appeared) await assert.rejects(run);
    else await run;
    assert.deepEqual(calls, appeared ? ["upload", "check"] : ["upload", "check", "upload"]);
    assert.ok(planWait.now() > 0);
  }
});

test("a schedule retry reads again, preserves new schedules and verifies the result", async () => {
  const planWait = planTimer(), calls = [];
  let rows = [];
  await withFixture(async (url, { method, body }) => {
    assert.ok(url.endsWith("/schedules"));
    calls.push(method);
    if (method === "GET") return apiResponse(rows);
    if (calls.length === 2) {
      rows.push({ cron: "5 6 * * *" });
      return refused(10027, 403);
    }
    rows = JSON.parse(body);
    return apiResponse([]);
  }, () => ensureVectorDrainSchedule({ accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, cfg: {}, context: "setup", planWait }));
  assert.deepEqual(calls, ["GET", "PUT", "GET", "PUT", "GET"]);
  assert.deepEqual(rows, [{ cron: "5 6 * * *" }, { cron: "* * * * *" }]);
  assert.ok(planWait.now() > 0);
});

test("a plan delay stops at three minutes, without replaying ambiguous or unrelated failures", async () => {
  for (const failure of ["plan", "text", "mixed", "lost", "server", "throttled"]) {
    const planWait = planTimer(), calls = [];
    const run = withFixture(async (url, { method }) => {
      assert.ok(url.endsWith("/schedules"));
      calls.push(method);
      if (method === "GET") return apiResponse([]);
      if (failure === "lost") throw Error("fixture lost reply");
      if (failure === "text") return apiResponse(null, { success: false, status: 400, message: "10027" });
      if (failure === "mixed") return Response.json({ success: false, errors: [{code: 10027}, {code: 10000}] }, {status: 400});
      return refused(100328, failure === "server" ? 503 : failure === "throttled" ? 429 : 400);
    }, () => ensureVectorDrainSchedule({ accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, cfg: {}, context: "setup", planWait }));
    if (failure === "plan") {
      await assert.rejects(run, { message: planStop });
      assert.ok(calls.length > 2);
      assert.equal(planWait.now(), 180_000);
      assert.ok(calls.every((method, i) => method === (i % 2 ? "PUT" : "GET")));
    } else {
      await assert.rejects(run);
      assert.deepEqual(calls, ["GET", "PUT"]);
      assert.deepEqual(planWait.waits, []);
    }
  }
});

test("plan delays on the search index and filters share one deadline", async () => {
  const path = writeProvisionRecoveryManifest("filters");
  const planWait = planTimer(), calls = [];
  let created = false;
  const run = withFixture(async (url, { method }) => {
    if (url.endsWith("/accounts")) return apiResponse([{ id: ACCOUNT_ID }]);
    if (url.endsWith("/d1/database")) return apiResponse(method === "GET" ? [] : { uuid: "fixture-db" });
    if (url.endsWith("/vectorize/v2/indexes")) {
      calls.push(method + " index");
      if (method === "GET") return apiResponse([]);
      if (calls.length === 2) return refused(10027);
      created = true;
      return apiResponse({});
    }
    if (url.endsWith("/metadata_index/list")) {
      calls.push("read filters");
      return apiResponse({ metadataIndexes: [] });
    }
    assert.ok(url.endsWith("/metadata_index/create"));
    calls.push("create filter");
    return refused(100328);
  }, () => cmdProvision(path, { planWait }));
  await assert.rejects(run, { message: planStop });
  assert.ok(created);
  assert.deepEqual(calls.slice(0, 4), ["GET index", "POST index", "GET index", "POST index"]);
  assert.ok(calls.length > 6);
  assert.ok(calls.slice(4).every((step, i) => step === (i % 2 ? "create filter" : "read filters")));
  assert.equal(planWait.now(), 180_000);
});

test("a lost filter create reply is checked before sending the create again", async () => {
  const calls = [];
  const indexes = [{ propertyName: "source", indexType: "string" }];
  await ensureMetadataIndex({ indexes, sleep: async () => {}, log() {},
    async list() { calls.push("read"); return calls.length === 1 ? [] : indexes; },
    async create() { calls.push("create"); if (calls.length === 2) throw Error("fixture lost reply"); },
  });
  assert.equal(calls[0], "read");
  assert.equal(calls[1], "create");
  assert.equal(calls[2], "read");
  assert.equal(calls.filter(step => step === "create").length, 1);
});

test("a plan recheck that used up the window cannot dispatch a late write", async () => {
  const planWait = planTimer(), calls = [];
  await assert.rejects(withFixture(async (url, { method }) => {
    assert.ok(url.endsWith("/schedules"));
    calls.push(method);
    if (calls.length === 3) await planWait.sleep(180_000 - planWait.now());
    return method === "GET" ? apiResponse([]) : refused(10027);
  }, () => ensureVectorDrainSchedule({ accountId: ACCOUNT_ID, scriptName: SCRIPT_NAME, cfg: {}, context: "setup", planWait })),
  { message: planStop });
  assert.deepEqual(calls, ["GET", "PUT", "GET"]);
});
