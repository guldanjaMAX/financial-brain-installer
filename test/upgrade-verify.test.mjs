import { isolateUpdateSchedulers } from "./fixtures/isolated-update-schedulers.mjs";
// From the second field report, 2026-08-19.
//
// `brain upgrade` probed /health, got a 200 from the worker it was REPLACING,
// printed that worker's version, and declared the new one verified:
//
//     ok deployed "owner-brain"
//     ok /health 200 {"ok":true,"version":"0.1.1", ...}
//     ok upgrade verified, now at 0.1.2
//
// Sixteen seconds later /health returned 0.1.2, so nothing was harmed that time.
// But the check would pass green on a deploy that genuinely failed, which makes
// it worse than no check: it converts an unknown into a false assurance.

import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ACCELERATED_BOOTSTRAP_MAX_MS,
  ACCELERATED_BOOTSTRAP_MAX_ROUNDS,
  cloudflareTokenAvailable,
  cmdAcceleratedBootstrap,
  cmdDrain,
  cmdHealth,
  cmdRollback,
  cmdRollbackInteractive,
  cmdUpdate as cmdUpdateWithNativeSchedulers,
  cmdUpgrade as cmdUpgradeWithRealQuiescence,
  commitManifestVersion,
  pinUpdateManifest,
  renderCliCommands,
  compareSemver,
  documentsReceiptVerdict,
  healthProbeVerdict,
  runAcceleratedBootstrap,
  validateAcceleratedBootstrapBusyReceipt,
  validateAcceleratedBootstrapCompletion,
  validateAcceleratedBootstrapProgress,
  validateAcceleratedBootstrapReceipt,
  VECTOR_DRAIN_CUTOVER_QUIESCENCE_MS,
  VECTOR_DRAIN_CUTOVER_POLL_MS,
  waitForVectorDrainCutover,
} from "../brain.mjs";
const cmdUpdate = isolateUpdateSchedulers(cmdUpdateWithNativeSchedulers);
import { DRAIN_LEASE_TTL_MS } from "../worker/src/lib/store-d1.js";
import { Acceptance, credentialGateRefusalVerdict } from "../acceptance.mjs";
import {
  installedManifestPointerPath,
  readInstalledManifest,
  rememberInstalledManifest,
} from "../operations/installed-manifest.mjs";
import {
  CLAUDE_TECHNICIAN_SKILL_MARKER,
  installTechnicianSkillEverywhere,
  technicianSkillPaths,
} from "../operations/claude-skill.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { createUpgradeBookmarkWriter } from "./fixtures/upgrade-bookmark-writer.mjs";

// Every fixture below that says "the running package version" means exactly
// that, so it is read from package.json rather than hardcoded. A literal here
// broke the suite on every release bump (found 0.1.16 -> 0.1.17) while
// asserting nothing extra: the version-alignment invariants live in
// current-version.test.mjs.
const RUNNING_VERSION = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"),
).version;
const NEWER_VERSION = `${Number(RUNNING_VERSION.split(".")[0]) + 1}.0.0`;

const upgradeSource = readFileSync(new URL("../brain.mjs", import.meta.url), "utf8");
if (!upgradeSource.includes("Updating your Brain from ${fromVersion} to ${toVersion}. For part of this your Brain won't accept new documents; asking questions keeps working. Keep this window open.")) {
  throw new Error("update opening copy is missing from the real upgrade path");
}

const powershellLiteral = (value) => `'${String(value).replaceAll("'", "''")}'`;
const expectedBrainCliPrefix = process.platform === "win32"
  ? `& ${powershellLiteral(process.execPath)} ${powershellLiteral(fileURLToPath(new URL("../brain.mjs", import.meta.url)))}`
  : "brain";

// Native receipt protection and the full cutover grace have dedicated tests.
// Simulated upgrades must not pay for PowerShell startup on Windows runners.
const bookmarkWriter = createUpgradeBookmarkWriter();
const cmdUpgrade = async (manifestPath, options = {}) => {
  // Independent upgrade scenarios must never inherit a populated-corpus witness
  // from another synthetic database that happens to use the same fixture id.
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "upgrade-corpus-")));
  try {
    return await cmdUpgradeWithRealQuiescence(manifestPath, {
      saveUpgradeBookmark: bookmarkWriter.saveUpgradeBookmark,
      waitForVectorDrainQuiescence: async () => {},
      cmdBootstrap: async () => bootstrapCompletion(),
      cmdDrain: async () => {},
      readUpdateBacklog: async () => ({ pending: 0 }),
      corpusGuardOptions: { home, directory: join(home, "corpus-history"), windowsAcl() {}, macAcl() {} },
      ...options,
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
};

let fail = 0, ran = 0;
const check = (n, c, d = "") => { ran++; console.log((c ? "PASS  " : "FAIL  ") + n + (c ? "" : "  " + String(d).slice(0, 200))); if (!c) fail++; };

const V = (o) => healthProbeVerdict(o);
const D = (o) => documentsReceiptVerdict(o);
const cutoverBody = (v, mode, protocol = "lease-v1") => JSON.stringify({
  ok: mode === "active",
  status: mode === "active" ? "ok" : "paused-for-upgrade",
  accepting_documents: mode === "active",
  brain: "x",
  version: v,
  vector_writer_protocol: protocol,
  vector_drain_mode: mode,
});
const body = (v) => cutoverBody(v, "active");
const readyProjectionInventory = (overrides = {}) => {
  const expected = overrides.expectedVectors ?? 1_700_726;
  const actual = overrides.actualVectors ?? expected;
  const pending = overrides.pending ?? 0;
  const submitted = overrides.submitted ?? 0;
  const upserts = overrides.upserts ?? pending;
  const deletes = overrides.deletes ?? 0;
  const oldestQueuedAt = pending > 0 ? (overrides.oldestQueuedAt ?? Date.now()) : null;
  return {
    backend: overrides.backend ?? "d1",
    rows: overrides.rows ?? [],
    version: overrides.version ?? RUNNING_VERSION,
    vector_drain_mode: overrides.drainMode ?? "paused-for-upgrade",
    vector_backlog: {
      pending,
      pending_is_capped: false,
      pending_display: String(pending),
      upserts,
      deletes,
      submitted,
      component_counts_exact: true,
      oldest_queued_at: oldestQueuedAt,
    },
    vector_readiness: {
      ready: overrides.ready ?? (pending === 0 && actual === expected),
      reason: Object.hasOwn(overrides, "reason")
        ? overrides.reason
        : pending > 0
          ? "vector_work_queued"
          : actual === expected ? null : "vector_count_mismatch",
      expected_vectors: expected,
      actual_vectors: actual,
      pending,
      pending_is_capped: false,
      submitted,
      submitted_counts_exact: true,
      oldest_queued_at: oldestQueuedAt,
    },
  };
};

/* ---- the mandatory writer grace cannot look like a hung installer ---- */
{
  const output = [];
  const priorLog = console.log;
  let waited = null;
  try {
    console.log = (...values) => output.push(values.map(String).join(" "));
    await waitForVectorDrainCutover(async (milliseconds) => { waited = milliseconds; });
  } finally {
    console.log = priorLog;
  }
  const rendered = output.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  check(
    "the writer safety pause names its full duration and tells the owner to keep the window open",
    waited === VECTOR_DRAIN_CUTOVER_QUIESCENCE_MS &&
      /waiting 20 minutes/i.test(rendered) && /keep this window open/i.test(rendered) &&
      /migration has not started yet/i.test(rendered) && /pause complete; starting database migration/i.test(rendered),
    rendered,
  );
}
/* ---- with a probe, the pause ends as soon as the brain proves it is quiet ---- */
{
  const quiet = { leaseFree: true, inFlight: 0 };
  const busy = { leaseFree: false, inFlight: 3 };
  const silence = () => { const prior = console.log; console.log = () => {}; return () => { console.log = prior; }; };

  let restore = silence();
  let clock = 0;
  const waiter = async (ms) => { clock += ms; };
  const readings = [quiet, quiet];
  const r1 = await waitForVectorDrainCutover(waiter, { probe: async () => readings.shift() ?? quiet, now: () => clock, pollMs: 15_000 });
  restore();
  check("an idle brain is released after two quiet readings, not twenty minutes",
    r1.proven === true && r1.waitedMs === 15_000, JSON.stringify(r1));

  restore = silence();
  clock = 0;
  const seq = [busy, busy, quiet, busy, quiet, quiet];
  const r2 = await waitForVectorDrainCutover(waiter, { probe: async () => seq.shift() ?? quiet, now: () => clock, pollMs: 15_000 });
  restore();
  check("a busy brain keeps waiting and a single quiet reading does not count",
    r2.proven === true && r2.waitedMs === 5 * 15_000, JSON.stringify(r2));

  restore = silence();
  clock = 0;
  const r3 = await waitForVectorDrainCutover(waiter, { probe: async () => busy, now: () => clock, pollMs: 60_000 });
  restore();
  check("a brain that never goes quiet still gets exactly the full grace",
    r3.proven === false && r3.waitedMs === VECTOR_DRAIN_CUTOVER_QUIESCENCE_MS, JSON.stringify(r3));

  restore = silence();
  clock = 0;
  const r4 = await waitForVectorDrainCutover(waiter, { probe: async () => { throw new Error("D1 unavailable"); }, now: () => clock });
  restore();
  check("a probe that cannot read falls back to the full grace rather than shortening it",
    r4.proven === false && r4.waitedMs === VECTOR_DRAIN_CUTOVER_QUIESCENCE_MS, JSON.stringify(r4));
}

const manifestFixture = (version = "0.1.9") => ({
  client: { slug: "fixture" },
  brain: { worker_name: "fixture-brain", version },
  infrastructure: {
    cloudflare: {
      account_id: "fixture-account",
      d1_database_id: "fixture-database",
      storage: "d1",
    },
  },
  retrieval: { answer_model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", rerank: false },
});

const touchOnlyManifestTime = (path) => {
  const before = lstatSync(path);
  utimesSync(path, new Date(before.atimeMs), new Date(before.mtimeMs + 120_000));
  const after = lstatSync(path);
  return {
    changed: before.mtimeMs !== after.mtimeMs,
    sameIdentity: before.dev === after.dev && before.ino === after.ino &&
      before.uid === after.uid && before.gid === after.gid &&
      before.mode === after.mode && before.size === after.size &&
      before.nlink === after.nlink,
  };
};

const legacyUpgradeOptions = (overrides = {}) => {
  let d1Version = null;
  return {
    resolveAccount: async () => ({ id: "fixture-account" }),
    d1Query: async (_account, _database, sql) => {
      if (/sqlite_master/i.test(sql)) return { results: [] };
      if (/UPDATE install_state/i.test(sql)) d1Version = RUNNING_VERSION;
      if (/SELECT product_version FROM install_state/i.test(sql)) {
        return { results: [{ product_version: d1Version }] };
      }
      return { results: [] };
    },
    cf: async () => ({ bookmark: "metadata-fixture-bookmark" }),
    cmdMigrate: async () => {},
    cmdDeploy: async () => {},
    reconcileWorkerProviderSecrets: async () => {},
    cmdHealth: async () => {},
    cmdTest: async () => {},
    ...overrides,
  };
};

const bootstrapReceipt = (overrides = {}) => ({
  protocol: "bootstrap-v2",
  phase: "building",
  epoch: 1,
  total: 3_000,
  confirmed: 1_000,
  queued: 1_000,
  submitted: 1_000,
  remaining: 2_000,
  in_flight_batches: 2,
  failed: 0,
  complete: false,
  vector_ready: false,
  expected_vectors: 3_000,
  actual_vectors: 1_000,
  ...overrides,
});

const bootstrapResponse = (receipt, status = 200) => new Response(JSON.stringify(receipt), {
  status,
  headers: { "content-type": "application/json" },
});

const bootstrapCompletion = () => ({
  epoch: 1,
  total: 3_000,
  confirmed: 3_000,
  remaining: 0,
  rounds: 3,
  complete: true,
  vector_ready: true,
});

const convergenceDrainOptions = ({ responses, output = [] } = {}) => {
  let clock = 0;
  let calls = 0;
  const queue = [...responses];
  return {
    options: {
      loadManifest: () => ({ m: { brain: { domain: "fixture.invalid" } } }),
      resolveBaseUrl: async () => "https://fixture.invalid",
      resolveAdminKey: () => "fixture-admin-label",
      http: async () => {
        calls += 1;
        const response = queue.length > 1 ? queue.shift() : queue[0];
        return response.clone();
      },
      sleep: async (milliseconds) => { clock += milliseconds; },
      now: () => clock,
      maxDurationMs: 130_000,
      retryPausedCorpusPropagation: true,
    },
    calls: () => calls,
    clock: () => clock,
    output,
  };
};

const drainResponse = (body, status) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

/* ---- update convergence retries only the stale paused-generation refusal ---- */
{
  const fixture = await createProductFixture();
  fixture.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  const workerResponse = await fixture.post(
    "/api/admin/brain/drain",
    {},
    { "X-Admin-Key": "fixture-admin-key" },
  );
  const pausedStatus = workerResponse.status;
  const pausedText = await workerResponse.text();
  fixture.close();
  const pausedBody = JSON.parse(pausedText);
  check("the retry fixture is the real Worker paused-guard response",
    pausedStatus === 503 && pausedBody.paused === true && !Object.hasOwn(pausedBody, "code"),
    pausedText);
  const paused = drainResponse(pausedBody, pausedStatus);
  const ready = drainResponse({
    drained: 0, submitted: 0, waiting: 0, remaining: 0, vector_ready: true,
    expected_vectors: 9, actual_vectors: 9,
  }, 200);
  const run = convergenceDrainOptions({ responses: [paused, ready] });
  const priorLog = console.log;
  const lines = [];
  let result = null;
  try {
    console.log = (...values) => lines.push(values.map(String).join(" "));
    result = await cmdDrain("fixture.manifest.json", run.options);
  } finally {
    console.log = priorLog;
  }
  check("the last-stage paused guard retries and then returns verified readiness",
    run.calls() === 2 && result?.vector_ready === true && result?.actual_vectors === 9,
    JSON.stringify({ calls: run.calls(), result }));
  check("the retry is visible and reaches the exact decision point",
    lines.some((line) => /still reaching every server; retrying 1\/24 in 5 second\(s\)\./.test(line)) &&
      run.clock() === 5_000,
    JSON.stringify({ lines, clock: run.clock() }));

  const bare = convergenceDrainOptions({ responses: [paused, ready] });
  delete bare.options.retryPausedCorpusPropagation;
  let bareError = null;
  try { await cmdDrain("fixture.manifest.json", bare.options); }
  catch (error) { bareError = error; }
  check("a bare brain drain does not retry the upgrade propagation refusal",
    bare.calls() === 1 && bare.clock() === 0 && /drain failed \(503\)/.test(bareError?.message || ""),
    JSON.stringify({ calls: bare.calls(), clock: bare.clock(), error: bareError?.message }));

  const other = convergenceDrainOptions({
    responses: [drainResponse({ error: "fixture upstream unavailable" }, 503)],
  });
  let otherError = null;
  try { await cmdDrain("fixture.manifest.json", other.options); }
  catch (error) { otherError = error; }
  check("an unrelated 503 still fails closed without a retry",
    other.calls() === 1 && other.clock() === 0 && /fixture upstream unavailable/.test(otherError?.message || ""),
    otherError?.message);

  const bounded = convergenceDrainOptions({ responses: [paused] });
  let boundedError = null;
  try { await cmdDrain("fixture.manifest.json", bounded.options); }
  catch (error) { boundedError = error; }
  check("the paused-guard retry is bounded to about two minutes",
    bounded.calls() === 25 && bounded.clock() === 120_000 && /drain failed \(503\)/.test(boundedError?.message || ""),
    JSON.stringify({ calls: bounded.calls(), clock: bounded.clock(), error: boundedError?.message }));
}

/* ---- the exact failure the field report saw ---- */
{
  const v = V({ ok: true, body: body("0.1.1"), expectVersion: "0.1.2", attempt: 1, attempts: 6 });
  check("a 200 from the OLD worker is not accepted as the new one", v !== "accept", `got ${v}`);
  check("it retries instead, because propagation is normal", v === "retry", `got ${v}`);
}

{
  check("paused cutover health requires the expected mode and leased writer protocol",
    V({
      ok: true,
      body: cutoverBody(RUNNING_VERSION, "paused-for-upgrade"),
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "paused-for-upgrade",
      attempt: 1,
      attempts: 6,
    }) === "accept");
  check("version-only old health cannot masquerade as a paused compatibility worker",
    V({
      ok: true,
      body: body(RUNNING_VERSION),
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "paused-for-upgrade",
      attempt: 6,
      attempts: 6,
    }) === "fail");
  check("a paused compatibility Worker is retried while active mode propagates",
    V({
      ok: true,
      body: cutoverBody(RUNNING_VERSION, "paused-for-upgrade"),
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "active",
      attempt: 1,
      attempts: 6,
    }) === "retry");
  check("a compatibility Worker still paused after the retry budget fails closed",
    V({
      ok: true,
      body: cutoverBody(RUNNING_VERSION, "paused-for-upgrade"),
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "active",
      attempt: 6,
      attempts: 6,
    }) === "fail");
  check("active mode is accepted only with the leased writer protocol",
    V({
      ok: true,
      body: cutoverBody(RUNNING_VERSION, "active"),
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "active",
      attempt: 2,
      attempts: 6,
    }) === "accept");
  check("the rolling-upgrade grace is never shorter than one supported writer lease",
    VECTOR_DRAIN_CUTOVER_QUIESCENCE_MS >= DRAIN_LEASE_TTL_MS,
    `${VECTOR_DRAIN_CUTOVER_QUIESCENCE_MS} < ${DRAIN_LEASE_TTL_MS}`);

  const publicActive = V({
    ok: true,
    body: cutoverBody(RUNNING_VERSION, "active"),
    expectVersion: RUNNING_VERSION,
    expectDrainMode: "active",
    attempt: 1,
    attempts: 6,
  });
  const pausedDocuments = {
    version: RUNNING_VERSION,
    vector_drain_mode: "paused-for-upgrade",
  };
  check("the explicit expected-paused cutover still accepts one exact paused generation",
    V({
      ok: true,
      body: cutoverBody(RUNNING_VERSION, "paused-for-upgrade"),
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "paused-for-upgrade",
      attempt: 1,
      attempts: 6,
    }) === "accept" &&
      D({
        inventory: pausedDocuments,
        expectVersion: RUNNING_VERSION,
        expectDrainMode: "paused-for-upgrade",
        attempt: 1,
        attempts: 15,
      }) === "accept");
  check("an active public probe cannot splice with a paused authenticated readiness generation",
    publicActive === "accept" &&
      D({ inventory: pausedDocuments, expectVersion: RUNNING_VERSION, expectDrainMode: "active", attempt: 1, attempts: 15 }) === "retry" &&
      D({ inventory: pausedDocuments, expectVersion: RUNNING_VERSION, expectDrainMode: "active", attempt: 15, attempts: 15 }) === "fail");
  check("authenticated readiness is accepted only when its own version and mode match",
    D({
      inventory: { version: RUNNING_VERSION, vector_drain_mode: "active" },
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "active",
      attempt: 1,
      attempts: 15,
    }) === "accept" &&
      D({
        inventory: { version: "0.0.0-fixture-old", vector_drain_mode: "active" },
        expectVersion: RUNNING_VERSION,
        expectDrainMode: "active",
        attempt: 15,
        attempts: 15,
      }) === "fail");
  check("an authenticated receipt with no explicit binding expectation fails closed",
    D({
      inventory: { version: RUNNING_VERSION, vector_drain_mode: "active" },
      expectVersion: null,
      expectDrainMode: null,
      attempt: 1,
      attempts: 1,
    }) === "fail");
}

/* ---- expected paused reach-only retries one stale authenticated edge ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-health-paused-edge-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      client: { slug: "fixture" },
      brain: { domain: "fixture.invalid", worker_name: "fixture" },
      infrastructure: { cloudflare: { storage: "d1" } },
    }));
    let documentCalls = 0;
    const waits = [];
    await cmdHealth(manifestPath, {
      expectVersion: RUNNING_VERSION,
      expectDrainMode: "paused-for-upgrade",
      reachOnly: true,
      resolveKey: () => "fixture-admin-label",
      wait: async (milliseconds) => { waits.push(milliseconds); },
      request: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/health") {
          return new Response(cutoverBody(RUNNING_VERSION, "paused-for-upgrade"), { status: 200 });
        }
        if (path !== "/api/admin/brain/documents") throw new Error(`unexpected request ${path}`);
        documentCalls++;
        const inventory = documentCalls === 1
          ? { backend: "d1", rows: [], vector_drain_mode: "paused-for-upgrade" }
          : { backend: "d1", rows: [], version: RUNNING_VERSION, vector_drain_mode: "paused-for-upgrade" };
        return new Response(JSON.stringify(inventory), { status: 200 });
      },
    });
    check("expected-paused reachOnly retries a stale versionless documents edge, then accepts one exact generation",
      documentCalls === 2 && waits.join(",") === "4000", JSON.stringify({ documentCalls, waits }));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- paused update migration requires one exact authenticated aggregate ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-health-paused-projection-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      client: { slug: "fixture" },
      brain: { domain: "fixture.invalid", worker_name: "fixture" },
      infrastructure: { cloudflare: { storage: "d1" } },
    }));
    const runGate = async (inventoryOrFactory) => {
      let documentCalls = 0;
      let authenticated = false;
      const waits = [];
      let error = null;
      try {
        await cmdHealth(manifestPath, {
          expectVersion: RUNNING_VERSION,
          expectDrainMode: "paused-for-upgrade",
          reachOnly: true,
          requireProjectionReady: true,
          resolveKey: () => "fixture-admin-label",
          wait: async (milliseconds) => { waits.push(milliseconds); },
          request: async (url, init = {}) => {
            const path = new URL(url).pathname;
            if (path === "/health") {
              return new Response(cutoverBody(RUNNING_VERSION, "paused-for-upgrade"), { status: 200 });
            }
            if (path !== "/api/admin/brain/documents") throw new Error(`unexpected request ${path}`);
            documentCalls++;
            authenticated = init.headers?.["X-Admin-Key"] === "fixture-admin-label";
            const inventory = typeof inventoryOrFactory === "function"
              ? inventoryOrFactory(documentCalls)
              : inventoryOrFactory;
            return new Response(JSON.stringify(inventory), { status: 200 });
          },
        });
      } catch (caught) { error = caught; }
      return { authenticated, documentCalls, waits, error };
    };

    const exact = await runGate(readyProjectionInventory());
    check("the paused pre-migration gate accepts one same-response exact D1 projection",
      exact.error === null && exact.authenticated && exact.documentCalls === 1 && exact.waits.length === 0,
      JSON.stringify({ ...exact, error: exact.error?.message }));

    const transientSkew = await runGate((attempt) => attempt <= 3
      ? readyProjectionInventory({ drainMode: "active" })
      : readyProjectionInventory());
    check("the paused pre-migration gate retries three skewed generations and accepts the fourth",
      transientSkew.error === null && transientSkew.authenticated &&
        transientSkew.documentCalls === 4 && transientSkew.waits.join(",") === "4000,4000,4000",
      JSON.stringify({ ...transientSkew, error: transientSkew.error?.message }));

    const persistentSkew = await runGate(readyProjectionInventory({ version: "0.0.0-fixture-old" }));
    check("the paused pre-migration gate exhausts the receipt ladder on persistent generation skew",
      persistentSkew.error !== null && persistentSkew.authenticated &&
        persistentSkew.documentCalls === 15 && persistentSkew.waits.length === 14 &&
        /the authenticated documents receipt did not match the public Worker's version and writer mode/.test(
          persistentSkew.error?.message || "",
        ),
      JSON.stringify({
        documentCalls: persistentSkew.documentCalls,
        waits: persistentSkew.waits,
        error: persistentSkew.error?.message,
      }));

    const mismatches = [
      ["D1 backend", readyProjectionInventory({ backend: "supabase" })],
      ["vector totals", readyProjectionInventory({ expectedVectors: 9, actualVectors: 8 })],
      ["non-empty queue", readyProjectionInventory({
        expectedVectors: 9,
        actualVectors: 8,
        pending: 1,
        submitted: 0,
        upserts: 1,
      })],
      ["query readiness", readyProjectionInventory({ ready: false, reason: "projection_unverified" })],
    ];
    for (const [name, inventory] of mismatches) {
      const result = await runGate(inventory);
      check(`the paused pre-migration gate fails once on a ${name} mismatch`,
        result.error !== null && result.authenticated &&
          result.documentCalls === 1 && result.waits.length === 0,
        JSON.stringify({
          name,
          documentCalls: result.documentCalls,
          waits: result.waits,
          error: result.error?.message,
        }));
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- ordinary health never waits on an unnamed deployment expectation ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-health-ordinary-malformed-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      client: { slug: "fixture" },
      brain: { domain: "fixture.invalid", worker_name: "fixture" },
      infrastructure: { cloudflare: { storage: "d1" } },
    }));
    let requestCalls = 0;
    const waits = [];
    let error = null;
    try {
      await cmdHealth(manifestPath, {
        resolveKey: () => "fixture-admin-label",
        wait: async (milliseconds) => { waits.push(milliseconds); },
        request: async () => {
          requestCalls++;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
    } catch (caught) { error = caught; }
    check("ordinary malformed public health fails on one snapshot without an empty propagation wait",
      requestCalls === 1 && waits.length === 0 &&
        /did not return one exact Worker version and writer state/i.test(error?.message || ""),
      JSON.stringify({ requestCalls, waits, error: error?.message }));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- schema-13 bootstrap receipts are aggregate-only and exact ---- */
{
  const complete = bootstrapReceipt({
    phase: "complete",
    confirmed: 3_000,
    queued: 0,
    submitted: 0,
    remaining: 0,
    in_flight_batches: 0,
    complete: true,
    vector_ready: true,
    expected_vectors: 3_000,
    actual_vectors: 3_000,
  });
  const validated = validateAcceleratedBootstrapReceipt(complete);
  check("a complete bulk-bootstrap receipt proves exact query-visible equality",
    validated.complete === true && validated.confirmed === 3_000 && validated.remaining === 0);
  check("the bootstrap runner has a generous but finite production boundary",
    ACCELERATED_BOOTSTRAP_MAX_MS === 6 * 60 * 60 * 1_000 &&
      ACCELERATED_BOOTSTRAP_MAX_ROUNDS === 20_000);
  check("the active-deploy gate accepts only the runner's exact completion proof",
    validateAcceleratedBootstrapCompletion(bootstrapCompletion()).complete === true);

  let completionShapeError = null;
  try {
    validateAcceleratedBootstrapCompletion({ ...bootstrapCompletion(), failed: 0 });
  } catch (error) { completionShapeError = error; }
  check("the active-deploy gate rejects every extra completion field",
    /aggregate-only response contract/.test(completionShapeError?.message || ""),
    completionShapeError?.message);

  let malformedError = null;
  try {
    validateAcceleratedBootstrapReceipt({
      ...complete,
      source_id: "private-fixture-that-must-not-be-printed",
    });
  } catch (error) { malformedError = error; }
  check("an unexpected identifier field is rejected without echoing it",
    /aggregate-only response contract/.test(malformedError?.message || "") &&
      !/private-fixture/.test(malformedError?.message || ""),
    malformedError?.message);

  let countError = null;
  try {
    validateAcceleratedBootstrapReceipt(bootstrapReceipt({ remaining: 1_999 }));
  } catch (error) { countError = error; }
  check("bootstrap counts must reconcile exactly",
    /counts did not reconcile/.test(countError?.message || ""), countError?.message);

  const busy = validateAcceleratedBootstrapBusyReceipt({
    protocol: "bootstrap-v2",
    busy: true,
    remaining: 2_000,
    retry_after_seconds: 3,
  });
  check("the bounded busy receipt carries only aggregate retry state",
    busy.remaining === 2_000 && busy.retryAfterSeconds === 3);
}

/* ---- the bootstrap loop is sequential, pinned, monotonic, and resumable ---- */
{
  const responses = [
    bootstrapReceipt({
      phase: "legacy_drain",
      confirmed: 0,
      queued: 0,
      submitted: 0,
      remaining: 3_000,
      in_flight_batches: 0,
      actual_vectors: 3_000,
    }),
    bootstrapReceipt(),
    bootstrapReceipt({
      phase: "waiting",
      queued: 0,
      submitted: 2_000,
      in_flight_batches: 2,
      actual_vectors: 2_000,
    }),
    bootstrapReceipt({
      phase: "complete",
      confirmed: 3_000,
      queued: 0,
      submitted: 0,
      remaining: 0,
      in_flight_batches: 0,
      complete: true,
      vector_ready: true,
      expected_vectors: 3_000,
      actual_vectors: 3_000,
    }),
  ];
  const events = [];
  let clock = 0;
  const result = await runAcceleratedBootstrap({
    request: async ({ round, attempt, timeoutMs }) => {
      events.push(`request:${round}.${attempt}`);
      check("each accelerated request receives a bounded timeout",
        timeoutMs >= 1_000 && timeoutMs <= 180_000, String(timeoutMs));
      return bootstrapResponse(responses.shift());
    },
    beforeRequest: async ({ round, attempt }) => events.push(`pin-before:${round}.${attempt}`),
    afterRequest: async ({ round, attempt }) => events.push(`pin-after:${round}.${attempt}`),
    now: () => clock,
    sleep: async (milliseconds) => { events.push(`sleep:${milliseconds}`); clock += milliseconds; },
  });
  check("the accelerated loop finishes only on the exact complete receipt",
    result.complete === true && result.confirmed === 3_000 && result.rounds === 4,
    JSON.stringify(result));
  check("every remote bootstrap attempt is bracketed by manifest pin checks",
    events.filter((event) => event.startsWith("pin-before:")).length === 4 &&
      events.filter((event) => event.startsWith("pin-after:")).length === 4 &&
      events.every((event, index) => !event.startsWith("request:") || (
        events[index - 1] === event.replace("request:", "pin-before:") &&
        events[index + 1] === event.replace("request:", "pin-after:")
      )),
    events.join(","));
  check("legacy cleanup and provider waiting poll instead of hot-looping",
    events.filter((event) => event === "sleep:3000").length === 2, events.join(","));

  let noProgressError = null;
  try {
    const same = validateAcceleratedBootstrapReceipt(bootstrapReceipt({ submitted: 0, in_flight_batches: 0, queued: 2_000 }));
    validateAcceleratedBootstrapProgress(same, same);
  } catch (error) { noProgressError = error; }
  check("a building response cannot claim progress while every aggregate is unchanged",
    /without aggregate progress/.test(noProgressError?.message || ""), noProgressError?.message);
  {
    const busy = validateAcceleratedBootstrapReceipt(bootstrapReceipt({ submitted: 100, in_flight_batches: 1, queued: 1_900 }));
    let busyError = null;
    try { validateAcceleratedBootstrapProgress(busy, busy); } catch (error) { busyError = error; }
    check("identical receipts with a batch in flight are a wait, not a stall claim", busyError === null, busyError?.message);
  }
}

/* ---- receipt transport, busy ownership, and legacy stalls are bounded ---- */
{
  const complete = bootstrapReceipt({
    phase: "complete",
    confirmed: 3_000,
    queued: 0,
    submitted: 0,
    remaining: 0,
    in_flight_batches: 0,
    complete: true,
    vector_ready: true,
    actual_vectors: 3_000,
  });
  let attempts = 0;
  let postChecks = 0;
  const retrySleeps = [];
  const retried = await runAcceleratedBootstrap({
    request: async () => {
      attempts++;
      if (attempts === 1) {
        return {
          status: 200,
          ok: true,
          text: async () => { throw new Error("synthetic private stream detail"); },
        };
      }
      return bootstrapResponse(complete);
    },
    afterRequest: async () => { postChecks++; },
    sleep: async (milliseconds) => { retrySleeps.push(milliseconds); },
  });
  check("an interrupted durable receipt is retried inside the pinned attempt boundary",
    retried.complete === true && attempts === 2 && postChecks === 2 && retrySleeps[0] === 2_000,
    JSON.stringify({ attempts, postChecks, retrySleeps }));

  let clock = 0;
  const busySleeps = [];
  const busyResponses = [
    bootstrapResponse({
      protocol: "bootstrap-v2",
      busy: true,
      remaining: 3_000,
      retry_after_seconds: 180,
    }, 409),
    bootstrapResponse(complete),
  ];
  const afterBusy = await runAcceleratedBootstrap({
    request: async () => busyResponses.shift(),
    now: () => clock,
    sleep: async (milliseconds) => { busySleeps.push(milliseconds); clock += milliseconds; },
  });
  check("a busy bootstrap honors the Worker's requested ownership delay",
    afterBusy.complete === true && busySleeps[0] === 180_000,
    JSON.stringify(busySleeps));

  clock = 0;
  let legacyRequests = 0;
  const legacySleeps = [];
  const legacy = bootstrapReceipt({
    phase: "legacy_drain",
    confirmed: 0,
    queued: 0,
    submitted: 0,
    remaining: 3_000,
    in_flight_batches: 0,
    actual_vectors: 3_000,
  });
  const afterLegacy = await runAcceleratedBootstrap({
    request: async () => {
      legacyRequests++;
      return bootstrapResponse(legacyRequests < 3 ? legacy : complete);
    },
    now: () => clock,
    sleep: async (milliseconds) => { legacySleeps.push(milliseconds); clock += milliseconds; },
  });
  check("an unchanged legacy drain polls with bounded backoff instead of issuing a hot loop",
    afterLegacy.complete === true && legacyRequests === 3 &&
      legacySleeps.join(",") === "3000,3000",
    JSON.stringify({ legacyRequests, legacySleeps }));
}

/* ---- interruption preserves durable progress and a rerun resumes it ---- */
{
  let firstError = null;
  try {
    await runAcceleratedBootstrap({
      request: async () => bootstrapResponse(bootstrapReceipt()),
      maxRounds: 1,
    });
  } catch (error) { firstError = error; }
  check("a bounded interruption gives the exact safe rerun action",
    /1-round safety limit/.test(firstError?.message || "") &&
      /Completed batches are durable.*brain update.*resume/is.test(firstError?.message || ""),
    firstError?.message);

  const resumed = [
    bootstrapReceipt({
      confirmed: 2_000,
      queued: 0,
      submitted: 1_000,
      remaining: 1_000,
      in_flight_batches: 1,
      actual_vectors: 2_000,
    }),
    bootstrapReceipt({
      phase: "complete",
      confirmed: 3_000,
      queued: 0,
      submitted: 0,
      remaining: 0,
      in_flight_batches: 0,
      complete: true,
      vector_ready: true,
      actual_vectors: 3_000,
    }),
  ];
  const result = await runAcceleratedBootstrap({
    request: async () => bootstrapResponse(resumed.shift()),
  });
  check("a later runner accepts the same epoch's advanced durable counters",
    result.complete === true && result.confirmed === 3_000 && result.rounds === 2,
    JSON.stringify(result));
}

/* ---- a provider stall reaches the wall-clock gate without a green exit ---- */
{
  let clock = 0;
  let timedOut = null;
  try {
    await runAcceleratedBootstrap({
      request: async () => bootstrapResponse(bootstrapReceipt({
        phase: "waiting",
        confirmed: 0,
        queued: 0,
        submitted: 3_000,
        remaining: 3_000,
        in_flight_batches: 3,
        actual_vectors: 0,
      })),
      now: () => clock,
      sleep: async (milliseconds) => { clock += milliseconds; },
      maxDurationMs: 1_000,
    });
  } catch (error) { timedOut = error; }
  check("the bootstrap wall-clock limit fails closed with a resumable action",
    /wall-clock safety limit/.test(timedOut?.message || "") &&
      /3000 aggregate row\(s\) remaining/.test(timedOut?.message || "") &&
      /Worker remains paused/.test(timedOut?.message || ""),
    timedOut?.message);
}

/* ---- the endpoint uses admin auth and an empty POST body ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-bootstrap-http-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    const calls = [];
    await cmdAcceleratedBootstrap(manifestPath, {
      resolveAccount: async () => ({ id: "fixture-account" }),
      baseUrl: "https://fixture.invalid",
      adminKey: "fixture-admin-key",
      http: async (url, init, transport) => {
        calls.push({ url, init, transport });
        return bootstrapResponse(bootstrapReceipt({
          phase: "complete",
          confirmed: 3_000,
          queued: 0,
          submitted: 0,
          remaining: 0,
          in_flight_batches: 0,
          complete: true,
          vector_ready: true,
          actual_vectors: 3_000,
        }));
      },
    });
    check("the accelerated endpoint is an authenticated empty POST",
      calls.length === 1 &&
        calls[0].url === "https://fixture.invalid/api/admin/brain/bootstrap" &&
        calls[0].init.method === "POST" && calls[0].init.redirect === "error" &&
        calls[0].init.headers["X-Admin-Key"] === "fixture-admin-key" &&
        !Object.prototype.hasOwnProperty.call(calls[0].init, "body") &&
        calls[0].transport.timeoutMs <= 180_000,
      JSON.stringify(calls.map((call) => ({ url: call.url, method: call.init.method }))));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- full acceptance independently enforces the deployed version ---- */
{
  const suite = new Acceptance({
    base: "https://fixture.invalid",
    adminKey: "fixture-admin-key",
    manifest: {},
    expectVersion: RUNNING_VERSION,
    fetchImpl: async () => new Response(body("0.1.9"), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });
  await suite.tierReach();
  check("the full acceptance suite rejects an old Worker version",
    suite.results[0]?.status === "fail" &&
      (suite.results[0]?.detail || "").includes(`expected version ${RUNNING_VERSION}`),
    JSON.stringify(suite.results));
}

/* ---- provider acceptance is not semantic visibility ---- */
{
  const inventory = (readiness) => ({
    backend: "d1",
    rows: [{ source_type: "message", total: 1, embedded: 1, last_ingested: new Date().toISOString() }],
    vector_backlog: { pending: readiness.pending, submitted: readiness.submitted },
    vector_readiness: readiness,
  });
  const lagged = new Acceptance({
    base: "https://fixture.invalid",
    adminKey: "fixture-admin-key",
    manifest: manifestFixture(RUNNING_VERSION),
    fetchImpl: async () => new Response(JSON.stringify(inventory({
      ready: false,
      reason: "accepted_mutation_processing",
      expected_vectors: 1,
      actual_vectors: 0,
      pending: 1,
      submitted: 1,
      action: "Run brain drain",
    })), { status: 200, headers: { "content-type": "application/json" } }),
  });
  await lagged.tierData();
  const laggedGate = lagged.results.find((result) => result.name === "semantic index is query-ready");
  check("full acceptance fails while an accepted vector is not query-visible",
    laggedGate?.status === "fail" && /0\/1 vector/.test(laggedGate.detail || ""),
    JSON.stringify(lagged.results));

  const converged = new Acceptance({
    base: "https://fixture.invalid",
    adminKey: "fixture-admin-key",
    manifest: manifestFixture(RUNNING_VERSION),
    fetchImpl: async () => new Response(JSON.stringify(inventory({
      ready: true,
      reason: null,
      expected_vectors: 1,
      actual_vectors: 1,
      pending: 0,
      submitted: 0,
      action: null,
    })), { status: 200, headers: { "content-type": "application/json" } }),
  });
  await converged.tierData();
  check("full acceptance passes exact vector visibility after convergence",
    converged.results.find((result) => result.name === "semantic index is query-ready")?.status === "pass",
    JSON.stringify(converged.results));

  const omittedStorage = manifestFixture(RUNNING_VERSION);
  delete omittedStorage.infrastructure.cloudflare.storage;
  const misbound = new Acceptance({
    base: "https://fixture.invalid",
    adminKey: "fixture-admin-key",
    manifest: omittedStorage,
    fetchImpl: async () => new Response(JSON.stringify({
      backend: "supabase",
      rows: inventory({
        ready: true,
        expected_vectors: 1,
        actual_vectors: 1,
        pending: 0,
        submitted: 0,
      }).rows,
    }), { status: 200, headers: { "content-type": "application/json" } }),
  });
  await misbound.tierData();
  check("omitted manifest storage still requires D1 and refuses a Supabase-bound Worker",
    misbound.results.some((result) =>
      result.name === "storage backend matches manifest" && result.status === "fail" &&
      /expected d1, received supabase/.test(result.detail || "")),
    JSON.stringify(misbound.results));
}

{
  // A brain that is keyword-only for good now gets the bounded post-activation
  // retry before the verdict is taken. Inject the sleep so this test pins the
  // giving-up, not a minute of real waiting.
  const degradedWaits = [];
  const degraded = new Acceptance({
    base: "https://fixture.invalid",
    adminKey: "fixture-admin-key",
    manifest: manifestFixture(RUNNING_VERSION),
    sleepImpl: async (ms) => { degradedWaits.push(ms); },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || "{}"));
      return new Response(JSON.stringify({
        results: [{ title: "keyword-only fixture" }],
        degraded: "vector",
        answer: "Keyword-only fixture [1]",
        gaps: [],
        q: body.q,
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  await degraded.tierRetrieval(["fixture query"]);
  check("full acceptance cannot pass keyword-only fallback as semantic retrieval",
    degraded.results.some((result) => result.name === "semantic retrieval is active" && result.status === "fail") &&
      degraded.results.some((result) => result.name === "think uses semantic retrieval" && result.status === "fail"),
    JSON.stringify(degraded.results));
  check("it retried the keyword-only probe and the answer path, spaced, then gave up",
    degradedWaits.length === 8 && degradedWaits.every((ms) => ms === 15_000),
    JSON.stringify(degradedWaits));
}

/* ---- it must eventually give up rather than pass ---- */
{
  const v = V({ ok: true, body: body("0.1.1"), expectVersion: "0.1.2", attempt: 6, attempts: 6 });
  check("if the old version is STILL serving on the last attempt, it FAILS", v === "fail", `got ${v}`);
}

/* ---- the happy path still works ---- */
{
  check("the expected version is accepted immediately",
    V({ ok: true, body: body("0.1.2"), expectVersion: "0.1.2", attempt: 1, attempts: 6 }) === "accept");
  check("a plain health check accepts only an exact active Worker receipt",
    V({ ok: true, body: body("0.1.1"), expectVersion: null, attempt: 1, attempts: 6 }) === "accept");
  check("a plain 200 without exact writer state fails closed",
    V({
      ok: true,
      body: JSON.stringify({ ok: true, version: "0.1.1" }),
      expectVersion: null,
      attempt: 6,
      attempts: 6,
    }) === "fail");
}

/* ---- a body that cannot be parsed must not be read as success ---- */
{
  const v = V({ ok: true, body: "<html>gateway</html>", expectVersion: "0.1.2", attempt: 1, attempts: 6 });
  check("an unparseable body is not treated as the right version", v !== "accept", `got ${v}`);
  const last = V({ ok: true, body: "<html>gateway</html>", expectVersion: "0.1.2", attempt: 6, attempts: 6 });
  check("and fails once the attempts are spent", last === "fail", `got ${last}`);
}

/* ---- a version-less body is not a pass either ---- */
{
  const v = V({ ok: true, body: JSON.stringify({ ok: true }), expectVersion: "0.1.2", attempt: 6, attempts: 6 });
  check("a 200 carrying no version at all fails rather than passing", v === "fail", `got ${v}`);
}

/* ---- non-200s keep the old retry behaviour ---- */
{
  check("a 404 retries while attempts remain", V({ ok: false, body: "", attempt: 1, attempts: 6 }) === "retry");
  check("and fails when they are spent", V({ ok: false, body: "", attempt: 6, attempts: 6 }) === "fail");
}

/* ---- a normal upgrade reconciles provider secrets before health passes ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-provider-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    const keychainManifest = manifestFixture();
    keychainManifest.operations = {
      admin_key_secret: "keychain://fixture-brain-admin/owner-fixture",
    };
    const syntheticKeychainValue = `fixture-${"private-value".repeat(4)}`;
    writeFileSync(manifestPath, JSON.stringify(keychainManifest));
    const events = [];
    let accountChecks = 0;
    const executionPaths = new Set();
    let privateExecutionPath = null;
    let privateExecutionDirectory = null;
    let d1Version = "0.1.9";
    let convergenceCalls = 0;
    let convergenceClock = 0;
    let verifiedHistoryStatus = null;
    await cmdUpgrade(manifestPath, {
      resolveAccount: async () => {
        accountChecks++;
        return { id: "fixture-account" };
      },
      d1Query: async (_account, _database, sql, params = []) => {
        if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
        if (/SELECT \* FROM install_state/i.test(sql)) {
          events.push("state");
          return { results: [{ client_slug: "fixture", product_version: d1Version }] };
        }
        if (/UPDATE install_state/i.test(sql)) {
          events.push("version");
          d1Version = RUNNING_VERSION;
        }
        if (/SELECT product_version FROM install_state/i.test(sql)) {
          events.push("readback");
          return { results: [{ product_version: d1Version }] };
        }
        if (/INSERT INTO upgrade_runs/i.test(sql)) {
          events.push("log");
          verifiedHistoryStatus = params[4] || null;
        }
        return { results: [] };
      },
      cf: async () => {
        events.push("bookmark");
        return { bookmark: "fixture-bookmark" };
      },
      cmdMigrate: async (path, options) => {
        executionPaths.add(path);
        privateExecutionPath = path;
        privateExecutionDirectory = dirname(path);
        events.push("migrate");
        // The paused-writer cutover authorizes the migration; the probe result
        // is reported separately and honestly. This fixture is a pre-lease
        // brain with no probe, so quiescence is NOT verifiable and must not be
        // claimed (run A migrated 100 unconfirmed batches under such a claim).
        check("only the cutover protocol authorizes live writer migrations",
          options?.vectorDrainPauseCompleted === true, JSON.stringify(options));
        check("an unverifiable quiescence is never reported to migrate as verified",
          options?.vectorDrainQuiesced === false, JSON.stringify(options));
        check("a Keychain-backed execution copy is outside the synced manifest parent",
          dirname(path) !== sandbox && !path.startsWith(`${sandbox}/`), path);
        if (process.platform !== "win32") {
          check("the private execution directory is owner-only",
            (lstatSync(dirname(path)).mode & 0o777) === 0o700, String(lstatSync(dirname(path)).mode & 0o777));
          check("the private execution manifest is owner-only",
            (lstatSync(path).mode & 0o777) === 0o600, String(lstatSync(path).mode & 0o777));
        }
        const executionBytes = readFileSync(path, "utf8");
        check("the execution copy carries only the non-secret Keychain locator",
          executionBytes.includes("keychain://fixture-brain-admin/owner-fixture") &&
            !executionBytes.includes(syntheticKeychainValue), executionBytes);
        const originalDuringUpdate = JSON.parse(readFileSync(manifestPath, "utf8"));
        check("the original synced manifest remains separately pinned during remote stages",
          originalDuringUpdate.brain.version === "0.1.9" &&
            originalDuringUpdate.operations.admin_key_secret === keychainManifest.operations.admin_key_secret,
          JSON.stringify(originalDuringUpdate));
      },
      cmdBootstrap: async (path, options) => {
        executionPaths.add(path);
        events.push("bootstrap");
        check("the paused bootstrap receives per-request manifest pin guards",
          typeof options?.beforeRequest === "function" && typeof options?.afterRequest === "function");
        // A large corpus can need hundreds of requests. These guards must pin
        // local bytes without multiplying Cloudflare account-list calls.
        for (let round = 1; round <= 100; round++) {
          await options.beforeRequest({ round, attempt: 1 });
          await options.afterRequest({ round, attempt: 1 });
        }
        return bootstrapCompletion();
      },
      cmdDeploy: async (path, options) => {
        executionPaths.add(path);
        events.push(options?.pauseVectorDrainForUpgrade ? "deploy-paused" : "deploy-active");
        // Model cmdDeploy's legacy no-domain behavior. Without the explicit
        // update override this write changes the pinned execution artifact and
        // the next lifecycle revalidation fails after a live deployment.
        if (options?.persistDomain !== false) {
          const value = JSON.parse(readFileSync(path, "utf8"));
          value.brain.domain = "fixture-brain.owner.workers.dev";
          writeFileSync(path, JSON.stringify(value));
        }
        check("legacy update deploy cannot persist into the pinned manifest",
          options?.persistDomain === false, JSON.stringify(options));
      },
      waitForVectorDrainQuiescence: async (milliseconds) => {
        events.push("quiescence");
        check("upgrade waits one complete supported drain window",
          milliseconds === VECTOR_DRAIN_CUTOVER_QUIESCENCE_MS, String(milliseconds));
      },
      reconcileWorkerProviderSecrets: async (_manifest, account, scriptName, allowed) => {
        events.push("reconcile");
        check("upgrade reconciliation uses the resolved account", account.id === "fixture-account");
        check("upgrade reconciliation targets only this worker", scriptName === "fixture-brain");
        check("standard D1 upgrade allows no provider secrets", Array.isArray(allowed) && allowed.length === 0);
      },
      cmdDrain: async (path, options) => {
        executionPaths.add(path);
        events.push("drain");
        check("upgrade enables the bounded paused-generation convergence retry",
          options?.retryPausedCorpusPropagation === true, JSON.stringify(options));
        const responses = [
          drainResponse({
            error: "brain corpus writes are paused for a verified upgrade or rollback",
            paused: true,
          }, 503),
          drainResponse({
            drained: 0, submitted: 0, waiting: 0, remaining: 0, vector_ready: true,
            expected_vectors: 9, actual_vectors: 9,
          }, 200),
        ];
        return cmdDrain(path, {
          ...options,
          loadManifest: () => ({ m: { brain: { domain: "fixture.invalid" } } }),
          resolveBaseUrl: async () => "https://fixture.invalid",
          resolveAdminKey: () => "fixture-admin-label",
          http: async () => {
            convergenceCalls += 1;
            return (responses.shift() || responses[0]).clone();
          },
          sleep: async (milliseconds) => { convergenceClock += milliseconds; },
          now: () => convergenceClock,
          maxDurationMs: 130_000,
        });
      },
      cmdHealth: async (path, options) => {
        executionPaths.add(path);
        events.push(options.expectDrainMode === "paused-for-upgrade"
          ? "health-paused"
          : options.reachOnly
            ? "health-active-cutover"
            : "health-active-final");
        check("upgrade health requires the running package version", options.expectVersion === RUNNING_VERSION);
        if (options.expectDrainMode === "paused-for-upgrade") {
          check("the compatibility health probe requires one exact paused projection before migration",
            options.reachOnly === true && options.requireProjectionReady === true,
            JSON.stringify(options));
        } else if (options.reachOnly) {
          check("the cutover health probe proves active mode before convergence",
            options.expectDrainMode === "active" && options.requireProjectionReady !== true,
            JSON.stringify(options));
        } else {
          check("the final health probe proves vector draining is active",
            options.expectDrainMode === "active", JSON.stringify(options));
        }
      },
      cmdTest: async (path, options) => {
        executionPaths.add(path);
        events.push("test");
        check("upgrade acceptance requires the running package version", options.expectVersion === RUNNING_VERSION);
      },
      commitManifestVersion: (path, version) => {
        events.push("manifest");
        check("manifest advances only to the running package version", version === RUNNING_VERSION);
        return commitManifestVersion(path, version);
      },
    });
    check("the healthy upgrade reaches the injected receipt writer exactly once", bookmarkWriter.receipts.length === 1);
    check(
      "upgrade proves active propagation before secret reconciliation and vector convergence",
      events.join(",") === "state,bookmark,deploy-paused,health-paused,quiescence,migrate,bootstrap,deploy-active,health-active-cutover,reconcile,drain,health-active-final,test,version,readback,manifest,log",
      events.join(","),
    );
    check("one green paused aggregate advances each remaining update stage exactly once",
      ["health-paused", "quiescence", "migrate", "bootstrap", "deploy-active"]
        .every((event) => events.filter((observed) => observed === event).length === 1),
      events.join(","));
    check("a retried convergence drain is recorded as a verified upgrade",
      convergenceCalls === 2 && convergenceClock === 5_000 && verifiedHistoryStatus === "verified",
      JSON.stringify({ convergenceCalls, convergenceClock, verifiedHistoryStatus }));
    check("remote account revalidation is lifecycle-bounded, not bootstrap-round-bounded",
      accountChecks >= 10 && accountChecks < 30, String(accountChecks));
    check(
      "mutating and acceptance stages use one pinned execution manifest",
      executionPaths.size === 1 && !executionPaths.has(manifestPath),
      JSON.stringify([...executionPaths]),
    );
    check(
      "the private execution manifest and its owner-only directory are removed after success",
      privateExecutionPath && privateExecutionDirectory &&
        !existsSync(privateExecutionPath) && !existsSync(privateExecutionDirectory) &&
        !readdirSync(sandbox).some((name) => name.includes(".brain-update-")),
    );
    const committedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    check("the original manifest commit preserves its Keychain locator without copying a credential",
      committedManifest.brain.version === RUNNING_VERSION &&
        committedManifest.operations.admin_key_secret === keychainManifest.operations.admin_key_secret &&
        !readFileSync(manifestPath, "utf8").includes(syntheticKeychainValue),
      JSON.stringify(committedManifest));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- a legacy non-D1 install has no D1 outbox writer to quiesce ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-non-d1-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    const value = manifestFixture();
    value.infrastructure.cloudflare.storage = "supabase";
    writeFileSync(manifestPath, JSON.stringify(value));
    const events = [];
    let d1Version = "0.1.9";
    await cmdUpgrade(manifestPath, {
      resolveAccount: async () => ({ id: "fixture-account" }),
      d1Query: async (_account, _database, sql) => {
        if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
        if (/SELECT \* FROM install_state/i.test(sql)) {
          events.push("state");
          return { results: [{ client_slug: "fixture", product_version: d1Version }] };
        }
        if (/UPDATE install_state/i.test(sql)) {
          events.push("version");
          d1Version = RUNNING_VERSION;
        }
        if (/SELECT product_version/i.test(sql)) {
          events.push("readback");
          return { results: [{ product_version: d1Version }] };
        }
        if (/INSERT INTO upgrade_runs/i.test(sql)) events.push("log");
        return { results: [] };
      },
      cf: async () => { events.push("bookmark"); return { bookmark: "non-d1-bookmark" }; },
      cmdMigrate: async (path, options) => {
        events.push("migrate");
        check("a legacy adjacent-key manifest keeps its execution copy beside the manifest",
          dirname(path) === sandbox && path !== manifestPath, path);
        check("non-D1 migration does not claim a vector-writer cutover",
          options?.vectorDrainQuiesced !== true, JSON.stringify(options));
      },
      cmdDeploy: async (_path, options) => {
        events.push("deploy");
        check("non-D1 upgrade uses one ordinary deployment",
          options?.pauseVectorDrainForUpgrade === undefined, JSON.stringify(options));
      },
      waitForVectorDrainQuiescence: async () => { events.push("unexpected-wait"); },
      reconcileWorkerProviderSecrets: async () => { events.push("reconcile"); },
      cmdHealth: async (_path, options) => {
        events.push("health");
        check("non-D1 final health has no D1 drain-mode requirement",
          options.expectDrainMode === null, JSON.stringify(options));
      },
      cmdTest: async () => { events.push("test"); },
      commitManifestVersion: (path, version) => {
        events.push("manifest");
        return commitManifestVersion(path, version);
      },
    });
    check("non-D1 upgrade skips the compatibility pause and grace",
      events.join(",") === "state,bookmark,migrate,deploy,reconcile,health,test,version,readback,manifest,log",
      events.join(","));

    const failedManifestPath = join(sandbox, "failed-non-d1.manifest.json");
    const failedValue = manifestFixture();
    failedValue.infrastructure.cloudflare.storage = "supabase";
    writeFileSync(failedManifestPath, JSON.stringify(failedValue));
    let nonD1Error = null;
    try {
      await cmdUpgrade(failedManifestPath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async (_account, _database, sql) => {
          if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
          if (/SELECT \* FROM install_state/i.test(sql)) {
            return { results: [{ client_slug: "fixture", product_version: "0.1.9" }] };
          }
          return { results: [] };
        },
        cf: async () => ({ bookmark: "failed-non-d1-bookmark" }),
        cmdMigrate: async () => { throw new Error("synthetic non-D1 migration failure"); },
        cmdDeploy: async () => { throw new Error("non-D1 failure must stop before deploy"); },
      });
    } catch (error) { nonD1Error = error; }
    check("non-D1 failure guidance claims no paused reindex or drain restriction",
      /does not use the D1 Vectorize outbox cutover/i.test(nonD1Error?.message || "") &&
        /no paused reindex or drain\s+restriction is being claimed/i.test(nonD1Error?.message || "") &&
        !/CANNOT ACCEPT DOCUMENTS|reindex and drain are\s+refused|remain unavailable/i.test(
          nonD1Error?.message || ""),
      nonD1Error?.message);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- no restore bookmark means no mutation at all ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-bookmark-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    const mutations = [];
    let error = null;
    try {
      await cmdUpgrade(manifestPath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async (_a, _d, sql) => {
          if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
          if (/^SELECT \* FROM install_state/i.test(sql)) {
            return { results: [{ client_slug: "fixture", product_version: "0.1.9" }] };
          }
          // The migration-ledger read happens before the bookmark and is a read, not a mutation.
          if (/^SELECT version, checksum, name, applied_at FROM schema_migrations\b/i.test(sql)) {
            return { results: [] };
          }
          mutations.push(`d1:${sql.slice(0, 12)}`);
          return { results: [] };
        },
        cf: async () => ({}),
        cmdMigrate: async () => mutations.push("migrate"),
        cmdDeploy: async () => mutations.push("deploy"),
      });
    } catch (caught) { error = caught; }
    check("a missing bookmark aborts before every mutation",
      /required D1 restore bookmark/.test(error?.message || "") && mutations.length === 0,
      `${error?.message}; ${mutations.join(",")}`);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- acceptance failure cannot advance either version ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-acceptance-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    let versionWrites = 0;
    let manifestWrites = 0;
    let error = null;
    try {
      await cmdUpgrade(manifestPath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async (_a, _d, sql) => {
          if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
          if (/UPDATE install_state/i.test(sql)) versionWrites++;
          if (/SELECT \* FROM install_state/i.test(sql)) {
            return { results: [{ client_slug: "fixture", product_version: "0.1.9" }] };
          }
          return { results: [] };
        },
        cf: async () => ({ bookmark: "fixture-required-bookmark" }),
        cmdMigrate: async () => {},
        cmdDeploy: async () => {},
        reconcileWorkerProviderSecrets: async () => {},
        cmdHealth: async () => {},
        cmdTest: async () => { throw new Error("acceptance fixture failed"); },
        commitManifestVersion: () => { manifestWrites++; },
      });
    } catch (caught) { error = caught; }
    check("failed acceptance leaves D1 and manifest versions unchanged",
      versionWrites === 0 && manifestWrites === 0 &&
        JSON.parse(readFileSync(manifestPath, "utf8")).brain.version === "0.1.9",
      `d1=${versionWrites} manifest=${manifestWrites}`);
    check("every post-snapshot failure preserves the recovery bookmark",
      /fixture-required-bookmark/.test(error?.message || "") && /full acceptance test/.test(error?.message || ""),
      error?.message);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- cutover failures stay fail-closed and never advance versions ---- */
{
  const privateRowSentinel = "private-row-must-never-enter-failure-output";
  const pausedAggregateFailures = new Map([
    ["paused-generation", readyProjectionInventory({
      version: "0.0.0-fixture-old",
      rows: [{ source: privateRowSentinel }],
    })],
    ["paused-mode", readyProjectionInventory({ drainMode: "active" })],
    ["paused-backend", readyProjectionInventory({ backend: "supabase" })],
    ["paused-totals", readyProjectionInventory({ expectedVectors: 9, actualVectors: 8 })],
    ["paused-queue", readyProjectionInventory({
      expectedVectors: 9,
      actualVectors: 8,
      pending: 1,
      submitted: 0,
      upserts: 1,
    })],
    ["paused-readiness", readyProjectionInventory({ ready: false, reason: "projection_unverified" })],
  ]);
  const runFailure = async (failureStage) => {
    const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), `brain-cutover-${failureStage}-`)));
    const manifestPath = join(sandbox, "brain.manifest.json");
    const manifest = manifestFixture();
    if (pausedAggregateFailures.has(failureStage)) manifest.brain.domain = "fixture.invalid";
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const events = [];
    let versionWrites = 0;
    let manifestWrites = 0;
    let pausedDocumentCalls = 0;
    let pausedHealthWaits = 0;
    let pausedRequestAuthenticated = false;
    let error = null;
    try {
      await cmdUpgrade(manifestPath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async (_account, _database, sql) => {
          if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
          if (/SELECT \* FROM install_state/i.test(sql)) {
            return { results: [{ client_slug: "fixture", product_version: "0.1.9" }] };
          }
          if (/UPDATE install_state/i.test(sql)) versionWrites++;
          return { results: [] };
        },
        cf: async () => ({ bookmark: `${failureStage}-bookmark` }),
        cmdDeploy: async (_path, options) => {
          const mode = options.pauseVectorDrainForUpgrade ? "paused" : "active";
          events.push(`deploy-${mode}`);
          if (failureStage === "paused-deploy" && mode === "paused") {
            throw new Error("synthetic pause upload refusal");
          }
          if (failureStage === "active-deploy" && mode === "active") {
            throw new Error("synthetic final upload ambiguity");
          }
        },
        cmdHealth: async (_path, options) => {
          const mode = options.expectDrainMode === "paused-for-upgrade" ? "paused" : "active";
          events.push(`health-${mode}${options.reachOnly ? "-reach" : "-full"}`);
          if (mode === "paused") {
            check("every D1 update requires the exact paused projection gate before migration",
              options.reachOnly === true && options.requireProjectionReady === true,
              JSON.stringify(options));
          }
          if (mode === "paused" && pausedAggregateFailures.has(failureStage)) {
            return cmdHealth(_path, {
              ...options,
              resolveKey: () => "fixture-admin-label",
              wait: async () => { pausedHealthWaits++; },
              request: async (url, init = {}) => {
                const requestPath = new URL(url).pathname;
                if (requestPath === "/health") {
                  return new Response(cutoverBody(RUNNING_VERSION, "paused-for-upgrade"), { status: 200 });
                }
                if (requestPath !== "/api/admin/brain/documents") {
                  throw new Error(`unexpected request ${requestPath}`);
                }
                pausedDocumentCalls++;
                pausedRequestAuthenticated = init.headers?.["X-Admin-Key"] === "fixture-admin-label";
                return new Response(JSON.stringify(pausedAggregateFailures.get(failureStage)), { status: 200 });
              },
            });
          }
          if (failureStage === "active-health" && mode === "active" && options.reachOnly) {
            throw new Error("synthetic paused deployment still serving");
          }
        },
        waitForVectorDrainQuiescence: async () => { events.push("wait"); },
        cmdMigrate: async (_path, options) => {
          // The ordering assertions below name the AUTHORIZATION, which is the
          // completed cutover. The separately-carried probe result must stay
          // false on this pre-lease fixture rather than be assumed.
          check("the migration never receives an unearned quiescence claim",
            options?.vectorDrainQuiesced === false, JSON.stringify(options));
          events.push(`migrate-${options?.vectorDrainPauseCompleted === true}`);
          if (failureStage === "migration") throw new Error("synthetic migration failure");
        },
        cmdBootstrap: async (_path, options) => {
          events.push("bootstrap");
          if (failureStage === "bootstrap-pin-drift") {
            await options.beforeRequest({ round: 1, attempt: 1 });
            events.push("bootstrap-receipt");
            const changed = JSON.parse(readFileSync(manifestPath, "utf8"));
            changed.client.slug = "changed-after-receipt";
            writeFileSync(manifestPath, JSON.stringify(changed));
            await options.afterRequest({ round: 1, attempt: 1 });
          }
          if (failureStage === "bootstrap") {
            return { ...bootstrapCompletion(), complete: false, vector_ready: false, remaining: 1_000 };
          }
          return bootstrapCompletion();
        },
        reconcileWorkerProviderSecrets: async () => { events.push("reconcile"); },
        cmdDrain: async () => {
          events.push("converge");
          if (failureStage === "convergence") throw new Error("synthetic bootstrap deadline");
        },
        cmdTest: async () => { events.push("acceptance"); },
        commitManifestVersion: () => { manifestWrites++; },
      });
    } catch (caught) { error = caught; }
    const manifestVersion = JSON.parse(readFileSync(manifestPath, "utf8")).brain.version;
    rmSync(sandbox, { recursive: true, force: true });
    return {
      events,
      error,
      versionWrites,
      manifestWrites,
      manifestVersion,
      pausedDocumentCalls,
      pausedHealthWaits,
      pausedRequestAuthenticated,
    };
  };

  const prePauseFailure = await runFailure("paused-deploy");
  check("an unacknowledged pause upload warns of an uncertain pause and requires health verification",
    prePauseFailure.events.join(",") === "deploy-paused" &&
      /MAY NOT ACCEPT DOCUMENTS/i.test(prePauseFailure.error?.message || "") &&
      /may be paused/i.test(prePauseFailure.error?.message || "") &&
      !/working normally/i.test(prePauseFailure.error?.message || "") &&
      /health verifies active mode/i.test(prePauseFailure.error?.message || ""),
    prePauseFailure.error?.message);

  for (const failureStage of pausedAggregateFailures.keys()) {
    const pausedProjectionFailure = await runFailure(failureStage);
    const generationSkew = ["paused-generation", "paused-mode"].includes(failureStage);
    const expectedDocumentCalls = generationSkew ? 15 : 1;
    const expectedWaits = generationSkew ? 14 : 0;
    check(`${failureStage} stops after its bounded authenticated check and before every later update stage`,
      pausedProjectionFailure.events.join(",") === "deploy-paused,health-paused-reach" &&
        pausedProjectionFailure.pausedDocumentCalls === expectedDocumentCalls &&
        pausedProjectionFailure.pausedHealthWaits === expectedWaits &&
        pausedProjectionFailure.pausedRequestAuthenticated === true &&
        pausedProjectionFailure.versionWrites === 0 && pausedProjectionFailure.manifestWrites === 0 &&
        pausedProjectionFailure.manifestVersion === "0.1.9" &&
        /paused vector-drain health verification/.test(pausedProjectionFailure.error?.message || "") &&
        new RegExp(`${failureStage}-bookmark`).test(pausedProjectionFailure.error?.message || ""),
      JSON.stringify({ ...pausedProjectionFailure, error: pausedProjectionFailure.error?.message }));
    check(`${failureStage} leaves the compatibility Worker paused without exposing document rows`,
      /CANNOT ACCEPT DOCUMENTS/i.test(pausedProjectionFailure.error?.message || "") &&
        /do not clear VECTOR_DRAIN_MODE by hand/i.test(pausedProjectionFailure.error?.message || "") &&
        !(pausedProjectionFailure.error?.message || "").includes(privateRowSentinel),
      pausedProjectionFailure.error?.message);
  }

  const migrationFailure = await runFailure("migration");
  check("migration failure leaves the compatibility Worker paused and versions uncommitted",
    migrationFailure.events.join(",") === "deploy-paused,health-paused-reach,wait,migrate-true" &&
      migrationFailure.versionWrites === 0 && migrationFailure.manifestWrites === 0 &&
      migrationFailure.manifestVersion === "0.1.9" &&
      /migration-bookmark/.test(migrationFailure.error?.message || "") &&
      /run brain update again/i.test(migrationFailure.error?.message || ""),
    JSON.stringify({ ...migrationFailure, error: migrationFailure.error?.message }));

  // The pause itself is correct: a half-migrated schema must not meet live
  // writers. What was wrong is that the operator was never told, so one field
  // install sat unable to accept a document for eight days while /health
  // reported ok. A failure inside the paused window has to say so.
  const pausedWarning = /CANNOT ACCEPT DOCUMENTS/i;
  check("a failure inside the paused window tells the operator the brain is not accepting documents",
    /The update stopped partway with a confirmed pause upload\./i.test(migrationFailure.error?.message || "") &&
      /If it stops again at the same step, run brain support --preview and send us that note\./i.test(migrationFailure.error?.message || "") &&
      /For your installer:/i.test(migrationFailure.error?.message || "") &&
      pausedWarning.test(migrationFailure.error?.message || "") &&
      /do not clear VECTOR_DRAIN_MODE by hand/i.test(migrationFailure.error?.message || "") &&
      /brain health/i.test(migrationFailure.error?.message || ""),
    migrationFailure.error?.message);
  check("paused-window recovery names only the restriction that is actually serving",
    /Reindex and drain are\s+refused while the paused generation may still be serving/i.test(
      migrationFailure.error?.message || ""),
    migrationFailure.error?.message);

  const deployFailure = await runFailure("active-deploy");
  check("an ambiguous final upload stops before health, acceptance, and version commits",
    deployFailure.events.join(",") === "deploy-paused,health-paused-reach,wait,migrate-true,bootstrap,deploy-active" &&
      deployFailure.versionWrites === 0 && deployFailure.manifestWrites === 0 &&
      deployFailure.manifestVersion === "0.1.9" &&
      /active-deploy-bookmark/.test(deployFailure.error?.message || "") &&
      /active vector-drain deployment/.test(deployFailure.error?.message || ""),
    JSON.stringify({ ...deployFailure, error: deployFailure.error?.message }));
  check("an ambiguous active upload retains the possibly-paused warning",
    pausedWarning.test(deployFailure.error?.message || ""), deployFailure.error?.message);

  const bootstrapPinDrift = await runFailure("bootstrap-pin-drift");
  check("manifest drift after receipt bytes arrive prevents the active deployment",
    bootstrapPinDrift.events.join(",") ===
      "deploy-paused,health-paused-reach,wait,migrate-true,bootstrap,bootstrap-receipt" &&
      bootstrapPinDrift.versionWrites === 0 && bootstrapPinDrift.manifestWrites === 0 &&
      bootstrapPinDrift.manifestVersion === "0.1.9" &&
      /manifest changed during accelerated legacy vector bootstrap request 1\.1 receipt/.test(
        bootstrapPinDrift.error?.message || "") &&
      /bootstrap-pin-drift-bookmark/.test(bootstrapPinDrift.error?.message || ""),
    JSON.stringify({ ...bootstrapPinDrift, error: bootstrapPinDrift.error?.message }));

  const bootstrapFailure = await runFailure("bootstrap");
  check("an incomplete accelerated bootstrap cannot deploy active mode",
    bootstrapFailure.events.join(",") ===
      "deploy-paused,health-paused-reach,wait,migrate-true,bootstrap" &&
      bootstrapFailure.versionWrites === 0 && bootstrapFailure.manifestWrites === 0 &&
      bootstrapFailure.manifestVersion === "0.1.9" &&
      /accelerated legacy vector bootstrap/.test(bootstrapFailure.error?.message || "") &&
      /bootstrap-bookmark/.test(bootstrapFailure.error?.message || ""),
    JSON.stringify({ ...bootstrapFailure, error: bootstrapFailure.error?.message }));

  const activeHealthFailure = await runFailure("active-health");
  check("a still-paused deployment stops before reconciliation, convergence, and version commits",
    activeHealthFailure.events.join(",") ===
      "deploy-paused,health-paused-reach,wait,migrate-true,bootstrap,deploy-active,health-active-reach" &&
      activeHealthFailure.versionWrites === 0 && activeHealthFailure.manifestWrites === 0 &&
      activeHealthFailure.manifestVersion === "0.1.9" &&
      /active vector-drain health verification/.test(activeHealthFailure.error?.message || "") &&
      /active-health-bookmark/.test(activeHealthFailure.error?.message || ""),
    JSON.stringify({ ...activeHealthFailure, error: activeHealthFailure.error?.message }));
  check("active-mode propagation failure still warns that the paused generation may be serving",
    pausedWarning.test(activeHealthFailure.error?.message || "") &&
      /paused generation may still be serving/i.test(activeHealthFailure.error?.message || ""),
    activeHealthFailure.error?.message);

  const convergenceFailure = await runFailure("convergence");
  check("a failure after writes resume does NOT claim the brain is paused",
    !/CANNOT ACCEPT DOCUMENTS/i.test(convergenceFailure.error?.message || "") &&
      !/reindex and drain are\s+refused|remain unavailable/i.test(convergenceFailure.error?.message || "") &&
      /The update is incomplete\. Active writer mode was verified, but all required checks did not finish\./i.test(convergenceFailure.error?.message || "") &&
      /does not claim that reindex or drain are blocked/i.test(convergenceFailure.error?.message || ""),
    convergenceFailure.error?.message);
  check("an incomplete projection bootstrap blocks health, acceptance, and every version commit",
    convergenceFailure.events.join(",") ===
      "deploy-paused,health-paused-reach,wait,migrate-true,bootstrap,deploy-active,health-active-reach,reconcile,converge" &&
      convergenceFailure.versionWrites === 0 && convergenceFailure.manifestWrites === 0 &&
      convergenceFailure.manifestVersion === "0.1.9" &&
      /vector projection convergence/.test(convergenceFailure.error?.message || "") &&
      /convergence-bookmark/.test(convergenceFailure.error?.message || ""),
    JSON.stringify({ ...convergenceFailure, error: convergenceFailure.error?.message }));
}

/* ---- manifest version commit is atomic and verified ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-manifest-version-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture(), null, 2) + "\n");
    commitManifestVersion(manifestPath, RUNNING_VERSION);
    const committed = JSON.parse(readFileSync(manifestPath, "utf8"));
    check("the local manifest records the verified package version", committed.brain.version === RUNNING_VERSION);
    check("the manifest commit leaves no temporary file", !readdirSync(sandbox).some((name) => name.endsWith(".tmp")));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- sync metadata changes between stages do not masquerade as tampering ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-metadata-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    const originalBytes = JSON.stringify(manifestFixture());
    writeFileSync(manifestPath, originalBytes);
    let touch = null;
    let error = null;
    try {
      await cmdUpgrade(manifestPath, legacyUpgradeOptions({
        cmdMigrate: async (executionPath) => {
          check("a private execution copy, not the original, runs migration",
            executionPath !== manifestPath);
          touch = touchOnlyManifestTime(manifestPath);
          check("the simulated sync touched only original-manifest timestamps",
            touch.changed && touch.sameIdentity && readFileSync(manifestPath, "utf8") === originalBytes,
            JSON.stringify(touch));
        },
      }));
    } catch (caught) { error = caught; }
    check("a timestamp-only touch between upgrade stages still reaches verified commit",
      touch?.changed && !error &&
        JSON.parse(readFileSync(manifestPath, "utf8")).brain.version === RUNNING_VERSION,
      error?.message);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- a sync touch inside the atomic version commit's pre-rename window is safe ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-commit-metadata-")));
  const originalFsync = fs.fsyncSync;
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    let touch = null;
    fs.fsyncSync = (...args) => {
      if (!touch) touch = touchOnlyManifestTime(manifestPath);
      return originalFsync(...args);
    };
    syncBuiltinESMExports();
    let error = null;
    try { commitManifestVersion(manifestPath, RUNNING_VERSION); }
    catch (caught) { error = caught; }
    check("a timestamp-only touch after the commit pin but before rename allows the commit",
      touch?.changed && touch.sameIdentity && !error &&
        JSON.parse(readFileSync(manifestPath, "utf8")).brain.version === RUNNING_VERSION,
      error?.message);
  } finally {
    fs.fsyncSync = originalFsync;
    syncBuiltinESMExports();
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- persistent content, inode, and mode changes remain separate refusals ---- */
for (const tamper of [
  {
    name: "content edit",
    mutate: (path, bytes) => {
      writeFileSync(path, bytes.replace('"0.1.9"', '"0.1.8"'));
      return readFileSync(path, "utf8") !== bytes;
    },
  },
  {
    name: "byte-identical inode swap",
    mutate: (path, bytes) => {
      const before = lstatSync(path);
      const replacement = join(dirname(path), "replacement.manifest.json");
      writeFileSync(replacement, bytes);
      unlinkSync(path);
      renameSync(replacement, path);
      const after = lstatSync(path);
      return readFileSync(path, "utf8") === bytes && before.size === after.size &&
        before.mode === after.mode && (before.dev !== after.dev || before.ino !== after.ino);
    },
  },
  {
    name: "permission change",
    mutate: (path, bytes) => {
      const before = lstatSync(path);
      chmodSync(path, 0o444);
      const after = lstatSync(path);
      return readFileSync(path, "utf8") === bytes && before.mode !== after.mode;
    },
  },
]) {
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-tamper-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    const originalBytes = JSON.stringify(manifestFixture());
    writeFileSync(manifestPath, originalBytes);
    let observedMutation = false;
    let accountChecks = 0;
    let d1Reads = 0;
    let error = null;
    try {
      await cmdUpgrade(manifestPath, legacyUpgradeOptions({
        resolveAccount: async () => {
          accountChecks++;
          if (accountChecks === 1) observedMutation = tamper.mutate(manifestPath, originalBytes);
          return { id: "fixture-account" };
        },
        d1Query: async () => { d1Reads++; return { results: [] }; },
      }));
    } catch (caught) { error = caught; }
    check(`a ${tamper.name} is refused before D1 work`,
      observedMutation && /update manifest changed during account preflight/.test(error?.message || "") &&
        d1Reads === 0,
      error?.message);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- each individual pin remains strict during both open and read ---- */
for (const boundary of ["open", "read"]) {
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-pin-time-")));
  const method = boundary === "open" ? "openSync" : "readFileSync";
  const originalMethod = fs[method];
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    let touch = null;
    fs[method] = (...args) => {
      if (!touch && (boundary === "open"
        ? args[0] === manifestPath
        : typeof args[0] === "number")) {
        touch = touchOnlyManifestTime(manifestPath);
      }
      return originalMethod(...args);
    };
    syncBuiltinESMExports();
    let error = null;
    try { pinUpdateManifest(manifestPath); }
    catch (caught) { error = caught; }
    check(`one pin refuses a timestamp change between ${boundary === "open" ? "stat and open" : "open and read"}`,
      touch?.changed && touch.sameIdentity &&
        /update manifest changed while it was being (opened|read)/.test(error?.message || ""),
      error?.message);
  } finally {
    fs[method] = originalMethod;
    syncBuiltinESMExports();
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- the private execution copy still refuses a real mid-stage edit ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-execution-tamper-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    const originalBytes = JSON.stringify(manifestFixture());
    writeFileSync(manifestPath, originalBytes);
    let editedCopy = false;
    let error = null;
    try {
      await cmdUpgrade(manifestPath, legacyUpgradeOptions({
        cmdMigrate: async (executionPath) => {
          editedCopy = executionPath !== manifestPath;
          writeFileSync(executionPath, JSON.stringify(manifestFixture("0.1.8")));
        },
      }));
    } catch (caught) { error = caught; }
    check("a changed execution copy stops the upgrade without changing the original",
      editedCopy && /update manifest changed during migration/.test(error?.message || "") &&
        readFileSync(manifestPath, "utf8") === originalBytes,
      error?.message);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- the credential gate is proven by its exact structured contract ---- */
{
  const refusal = {
    error: "refused: content carries live credential(s)",
    labels: ["cloudflare_token_new", "env_assignment"],
    detail: "Rotate them, strip them from the source, then re-ingest. Nothing was written.",
  };
  check(
    "credential acceptance requires the production HTTP 422 structure",
    credentialGateRefusalVerdict({ status: 422, text: JSON.stringify(refusal) }).accepted,
  );
  check(
    "a bare 422 is not mistaken for the credential scanner",
    !credentialGateRefusalVerdict({ status: 422, text: "unprocessable" }).accepted,
  );
  check(
    "an unrelated structured 422 is not mistaken for the credential scanner",
    !credentialGateRefusalVerdict({ status: 422, text: JSON.stringify({ error: "refused" }) }).accepted,
  );
  check(
    "a refusal that does not name the Cloudflare canary is not accepted",
    !credentialGateRefusalVerdict({ status: 422, text: JSON.stringify({ ...refusal, labels: ["env_assignment"] }) }).accepted,
  );
  check(
    "the right body on the wrong HTTP status is not accepted",
    !credentialGateRefusalVerdict({ status: 400, text: JSON.stringify(refusal) }).accepted,
  );
}

/* ---- semantic-version ordering refuses a downgrade before mutation ---- */
{
  check("semantic versions compare numeric components", compareSemver("0.1.11", "0.1.10") > 0);
  check("a release sorts after its prerelease", compareSemver("1.0.0", "1.0.0-rc.1") > 0);

  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-downgrade-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture(NEWER_VERSION)));
    let mutations = 0;
    let error = null;
    try {
      await cmdUpgrade(manifestPath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async (_account, _database, sql) => /sqlite_master/i.test(sql)
          ? { results: [{ name: "install_state" }] }
          : { results: [{ client_slug: "fixture", product_version: NEWER_VERSION }] },
        cf: async () => { mutations++; return { bookmark: "must-not-exist" }; },
        cmdMigrate: async () => { mutations++; },
        cmdDeploy: async () => { mutations++; },
      });
    } catch (caught) { error = caught; }
    check(
      "a newer installed version is never downgraded by an older CLI",
      /refused to downgrade/.test(error?.message || "") && mutations === 0,
      `${error?.message}; mutations=${mutations}`,
    );
    check(
      "downgrade refusal cleans its pinned execution manifest",
      !readdirSync(sandbox).some((name) => name.includes(".brain-update-")),
    );

    const localNewerPath = join(sandbox, "local-newer.manifest.json");
    writeFileSync(localNewerPath, JSON.stringify(manifestFixture(NEWER_VERSION)));
    let localNewerError = null;
    try {
      await cmdUpgrade(localNewerPath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async (_account, _database, sql) => /sqlite_master/i.test(sql)
          ? { results: [{ name: "install_state" }] }
          : { results: [{ client_slug: "fixture", product_version: "0.1.9" }] },
        cf: async () => { mutations++; return { bookmark: "must-not-exist" }; },
      });
    } catch (caught) { localNewerError = caught; }
    check(
      "a newer pinned manifest also prevents an older CLI from mutating D1",
      /refused to downgrade/.test(localNewerError?.message || "") && mutations === 0,
      `${localNewerError?.message}; mutations=${mutations}`,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- absent legacy state is allowed; an unreadable state is not ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-state-")));
  try {
    const unreadablePath = join(sandbox, "unreadable.manifest.json");
    writeFileSync(unreadablePath, JSON.stringify(manifestFixture()));
    let remoteMutations = 0;
    let unreadableError = null;
    try {
      await cmdUpgrade(unreadablePath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async () => { throw new Error("synthetic D1 outage"); },
        cf: async () => { remoteMutations++; return { bookmark: "not-allowed" }; },
        cmdMigrate: async () => { remoteMutations++; },
      });
    } catch (caught) { unreadableError = caught; }
    check(
      "a D1 read failure stops before bookmark or migration",
      /install state could not be read/.test(unreadableError?.message || "") && remoteMutations === 0,
      unreadableError?.message,
    );

    const legacyPath = join(sandbox, "legacy.manifest.json");
    writeFileSync(legacyPath, JSON.stringify(manifestFixture()));
    let d1Version = null;
    await cmdUpgrade(legacyPath, {
      resolveAccount: async () => ({ id: "fixture-account" }),
      d1Query: async (_account, _database, sql) => {
        if (/sqlite_master/i.test(sql)) return { results: [] };
        if (/UPDATE install_state/i.test(sql)) d1Version = RUNNING_VERSION;
        if (/SELECT product_version FROM install_state/i.test(sql)) {
          return { results: [{ product_version: d1Version }] };
        }
        return { results: [] };
      },
      cf: async () => ({ bookmark: "legacy-bookmark" }),
      cmdMigrate: async () => {},
      cmdDeploy: async () => {},
      reconcileWorkerProviderSecrets: async () => {},
      cmdHealth: async () => {},
      cmdTest: async () => {},
    });
    check(
      "a successful empty install_state read follows the legacy migration path",
      JSON.parse(readFileSync(legacyPath, "utf8")).brain.version === RUNNING_VERSION,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- unsafe manifest paths stop before account or database access ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-path-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    const symlinkPath = join(sandbox, "linked.manifest.json");
    let remoteReads = 0;
    let symlinkAvailable = true;
    try {
      symlinkSync(manifestPath, symlinkPath);
    } catch (caught) {
      if (process.platform !== "win32" || caught?.code !== "EPERM") throw caught;
      symlinkAvailable = false;
      console.log("SKIP  symlink manifest rejection (symlink creation denied on this host: EPERM)");
    }
    if (symlinkAvailable) {
      let symlinkError = null;
      try {
        await cmdUpgrade(symlinkPath, {
          resolveAccount: async () => { remoteReads++; return { id: "fixture-account" }; },
        });
      } catch (caught) { symlinkError = caught; }
      check(
        "a symlink manifest is refused before any Cloudflare access",
        /regular file, not a link/.test(symlinkError?.message || "") && remoteReads === 0,
        symlinkError?.message,
      );
    }

    const hardlinkPath = join(sandbox, "hardlinked.manifest.json");
    linkSync(manifestPath, hardlinkPath);
    let hardlinkError = null;
    try {
      await cmdUpgrade(hardlinkPath, {
        resolveAccount: async () => { remoteReads++; return { id: "fixture-account" }; },
      });
    } catch (caught) { hardlinkError = caught; }
    check(
      "a hard-linked manifest is refused before any Cloudflare access",
      /regular file, not a link/.test(hardlinkError?.message || "") && remoteReads === 0,
      hardlinkError?.message,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- manifest and account identity stay pinned between every stage ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-upgrade-drift-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    let deployed = 0;
    let error = null;
    try {
      await cmdUpgrade(manifestPath, {
        resolveAccount: async () => ({ id: "fixture-account" }),
        d1Query: async (_account, _database, sql) => {
          if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
          if (/SELECT \* FROM install_state/i.test(sql)) {
            return { results: [{ client_slug: "fixture", product_version: "0.1.9" }] };
          }
          return { results: [] };
        },
        cf: async () => ({ bookmark: "drift-bookmark" }),
        cmdMigrate: async () => {
          writeFileSync(manifestPath, JSON.stringify(manifestFixture("0.1.8")));
        },
        cmdDeploy: async () => { deployed++; },
        cmdHealth: async () => {},
      });
    } catch (caught) { error = caught; }
    check(
      "a manifest fingerprint change stops before the next remote stage",
      /manifest changed during migration/.test(error?.message || "") && deployed === 1,
      error?.message,
    );
    check(
      "beginner failure guidance does not present incomplete rollback as one command",
      !/brain rollback/.test(error?.message || "") && /does not restore Vectorize/.test(error?.message || ""),
      error?.message,
    );
    check(
      "failed drift detection removes the pinned execution manifest",
      !readdirSync(sandbox).some((name) => name.includes(".brain-update-")),
    );

    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    let resolvedAccount = "fixture-account";
    let secondDeploy = 0;
    let accountError = null;
    try {
      await cmdUpgrade(manifestPath, {
        resolveAccount: async () => ({ id: resolvedAccount }),
        d1Query: async (_account, _database, sql) => {
          if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
          if (/SELECT \* FROM install_state/i.test(sql)) {
            return { results: [{ client_slug: "fixture", product_version: "0.1.9" }] };
          }
          return { results: [] };
        },
        cf: async () => ({ bookmark: "account-bookmark" }),
        cmdMigrate: async () => { resolvedAccount = "other-account"; },
        cmdDeploy: async () => { secondDeploy++; },
        cmdHealth: async () => {},
      });
    } catch (caught) { accountError = caught; }
    check(
      "a changed token account stops before the next remote stage",
      /account identity changed during accelerated legacy vector bootstrap/.test(accountError?.message || "") && secondDeploy === 1,
      accountError?.message,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- rollback is a preview until explicit confirmation ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-rollback-confirmation-")));
  try {
    const manifestPath = join(sandbox, "brain.manifest.json");
    const rollbackManifest = manifestFixture();
    rollbackManifest.infrastructure.cloudflare.vectorize_index = "fixture-index";
    writeFileSync(manifestPath, JSON.stringify(rollbackManifest));
    let accountReads = 0;
    let remoteMutations = 0;
    let historyWrites = 0;
    const output = [];
    const priorLog = console.log;
    let preview;
    try {
      console.log = (...values) => output.push(values.map(String).join(" "));
      preview = await cmdRollback(manifestPath, "fixture-bookmark", {
        resolveAccount: async () => { accountReads++; return { id: "fixture-account" }; },
        cf: async () => { remoteMutations++; },
        d1Query: async () => { historyWrites++; },
      });
    } finally {
      console.log = priorLog;
    }
    const rendered = output.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    check(
      "direct rollback preview routes clean-index recovery through update before active-only commands",
      preview?.confirmed === false && preview?.restored === false &&
        /nothing was changed/i.test(rendered) && /D1 restore is DESTRUCTIVE/i.test(rendered) &&
        /does not restore Vectorize/i.test(rendered) && /supervised clean-index recovery/i.test(rendered) &&
        rendered.includes(`${expectedBrainCliPrefix} update <manifest>`) &&
        /active-only reindex or drain/i.test(rendered) &&
        /--yes/.test(rendered),
      rendered,
    );
    check(
      "direct rollback preview performs no account read, Cloudflare mutation, or history write",
      accountReads === 0 && remoteMutations === 0 && historyWrites === 0,
      JSON.stringify({ accountReads, remoteMutations, historyWrites }),
    );

    let invalidBookmarkError = null;
    let invalidBookmarkTokenPrompts = 0;
    try {
      await cmdRollbackInteractive(manifestPath, "not\na\nvalid\nbookmark", {
        readCloudflareToken: async () => {
          invalidBookmarkTokenPrompts++;
          return Buffer.from("x".repeat(24), "ascii");
        },
      });
    } catch (caught) { invalidBookmarkError = caught; }
    check(
      "an invalid rollback bookmark is refused before the token boundary",
      /bookmark is invalid/.test(invalidBookmarkError?.message || "") && invalidBookmarkTokenPrompts === 0,
      invalidBookmarkError?.message,
    );

    const actions = [];
    const restored = await cmdRollback(manifestPath, "fixture-bookmark", {
      confirmed: true,
      withBrainLifecycleLock: async (_opts, task) => task({ assertOwned() {} }),
      resolveAccount: async () => { actions.push("account"); return { id: "fixture-account" }; },
      cmdDeploy: async (_path, options) => {
        actions.push(options.pauseVectorDrainForUpgrade ? "deploy-paused" : "deploy-active");
        check("rollback deploys only explicit paused or active writer mode",
          options.persistDomain === false && typeof options.pauseVectorDrainForUpgrade === "boolean",
          JSON.stringify(options));
      },
      cmdHealth: async (_path, options) => {
        actions.push(options.expectDrainMode === "paused-for-upgrade" ? "health-paused" : "health-active");
        check("rollback proves exact paused writer mode before restore",
          options.expectVersion === RUNNING_VERSION && options.reachOnly === true &&
            options.expectDrainMode === "paused-for-upgrade",
          JSON.stringify(options));
      },
      waitForVectorDrainQuiescence: async (milliseconds) => {
        actions.push("quiesce");
        // R5 requires two observed quiet readings rather than an unproved delay.
        check("rollback separates its two verified quiet readings before D1 time travel",
          milliseconds === VECTOR_DRAIN_CUTOVER_POLL_MS, String(milliseconds));
      },
      cf: async (path, request) => {
        if (path.endsWith("/fixture-index/info")) return { vectorCount: 0, processedUpToMutation: null };
        actions.push("restore");
        check(
          "confirmed rollback restores only the pinned database bookmark",
          request?.method === "POST" &&
            path === "/accounts/fixture-account/d1/database/fixture-database/time_travel/restore?bookmark=fixture-bookmark",
          `${request?.method} ${path}`,
        );
      },
      d1Query: async (_account, _database, sql) => {
        if (/SELECT schema_version, vector_drain_lease_owner/.test(sql)) {
          actions.push("idle-proof");
          return { results: [{ schema_version:65, owner:null, expires_at:null, in_flight:0,
              pending:0, ambiguous:0, bootstrap_pending:0, projection_status:"verified", mutation_id:null, submitted_at:null }] };
        }
        if (/SELECT schema_version FROM install_state/.test(sql)) {
          actions.push("schema");
          return { results: [{ schema_version: 13 }] };
        }
        if (/UPDATE install_state/.test(sql)) {
          actions.push("invalidate");
          check("rollback clears restored lease ownership before supervised recovery",
            /vector_drain_lease_owner\s*=\s*NULL/.test(sql) &&
              /vector_drain_lease_expires_at\s*=\s*NULL/.test(sql) &&
              /vector_projection_bootstrap_protocol\s*=\s*NULL/.test(sql) &&
              /vector_projection_bootstrap_base_count\s*=\s*0/.test(sql), sql);
          return { results: [], meta: { changes: 1 } };
        }
        if (/DELETE FROM vector_bootstrap_batches/.test(sql)) {
          actions.push("reset-batches");
          return { results: [], meta: { changes: 2 } };
        }
        if (/UPDATE vector_outbox/.test(sql)) {
          actions.push("reset-receipts");
          check("rollback clears provider receipts and bulk batch tags together",
            /bootstrap_epoch\s*=\s*NULL/.test(sql) &&
              /bootstrap_batch\s*=\s*NULL/.test(sql), sql);
          return { results: [], meta: { changes: 1 } };
        }
        if (/SELECT vector_projection_status/.test(sql)) {
          actions.push("readback");
          return { results: [{
            status: "bootstrap_required",
            lease_owner: null,
            lease_expires_at: null,
            mutation_id: null,
            mutation_submitted_at: null,
            cursor: null,
            high_water: "fixture#9",
            chunk_high_water: "fixture#9",
            submitted_rows: 0,
            bootstrap_protocol: null,
            bootstrap_base_count: 0,
            bootstrap_batch_count: 0,
            tagged_rows: 0,
          }] };
        }
        actions.push("history");
        check("confirmed rollback marks its history as rolled back", /status = 'rolled_back'/.test(sql), sql);
        return { results: [] };
      },
    });
    check(
      "explicit confirmation is the only path that performs the restore",
      restored?.confirmed === true && restored?.restored === true &&
        restored?.requiresVectorizeRecreation === true &&
        actions.join(",") === "account,deploy-paused,health-paused,idle-proof,quiesce,idle-proof,restore,schema,invalidate,reset-batches,reset-receipts,readback,history",
      actions.join(","),
    );
    check("rollback never reactivates a Worker against an orphaned provider index",
      !actions.includes("deploy-active") && !actions.includes("health-active"), actions.join(","));

    const schema12Sql = [];
    const schema12Restore = await cmdRollback(manifestPath, "fixture-bookmark", {
      confirmed: true,
      withBrainLifecycleLock: async (_opts, task) => task({ assertOwned() {} }),
      resolveAccount: async () => ({ id: "fixture-account" }),
      cmdDeploy: async () => {},
      cmdHealth: async () => {},
      waitForVectorDrainQuiescence: async () => {},
      cf: async () => ({ vectorCount: 0, processedUpToMutation: null }),
      d1Query: async (_account, _database, sql) => {
        schema12Sql.push(sql);
        if (/SELECT schema_version, vector_drain_lease_owner/.test(sql)) {
          return { results: [{ schema_version:65, owner:null, expires_at:null, in_flight:0,
              pending:0, ambiguous:0, bootstrap_pending:0, projection_status:"verified", mutation_id:null, submitted_at:null }] };
        }
        if (/SELECT schema_version FROM install_state/.test(sql)) {
          return { results: [{ schema_version: 12 }] };
        }
        if (/SELECT vector_projection_status/.test(sql)) {
          return { results: [{
            status: "bootstrap_required",
            lease_owner: null,
            lease_expires_at: null,
            mutation_id: null,
            mutation_submitted_at: null,
            cursor: null,
            high_water: "fixture#9",
            chunk_high_water: "fixture#9",
            submitted_rows: 0,
          }] };
        }
        return { results: [], meta: { changes: 1 } };
      },
    });
    check("a schema-12 restore uses its prefix-safe receipt reset without schema-13 names",
      schema12Restore?.restored === true &&
        schema12Sql.some((sql) => /UPDATE install_state/.test(sql)) &&
        schema12Sql.some((sql) => /UPDATE vector_outbox/.test(sql)) &&
        // The pre-restore proof checks the current schema; this assertion is
        // about invalidating the restored schema-12 database only.
        !schema12Sql.filter(sql => !sql.includes("AS in_flight")).some((sql) =>
          /vector_bootstrap_batches|vector_projection_bootstrap_protocol|\bbootstrap_epoch\s*=\s*NULL|\bbootstrap_batch\s*=/.test(sql)),
      schema12Sql.join("\n"));

    const prefixActions = [];
    let prefixRollbackError = null;
    try {
      await cmdRollback(manifestPath, "fixture-bookmark", {
        confirmed: true,
      withBrainLifecycleLock: async (_opts, task) => task({ assertOwned() {} }),
        resolveAccount: async () => ({ id: "fixture-account" }),
        cmdDeploy: async (_path, options) => {
          prefixActions.push(options.pauseVectorDrainForUpgrade ? "deploy-paused" : "DEPLOY-ACTIVE");
        },
        cmdHealth: async (_path, options) => {
          prefixActions.push(`health:${options.expectDrainMode}`);
        },
        waitForVectorDrainQuiescence: async () => { prefixActions.push("quiesce"); },
        cf: async (path) => {
          if (path.endsWith("/fixture-index/info")) return { vectorCount: 0, processedUpToMutation: null };
          prefixActions.push("restore-prefix");
        },
        d1Query: async (_account, _database, sql) => {
          if (/SELECT schema_version, vector_drain_lease_owner/.test(sql)) {
            prefixActions.push("idle-proof");
            return { results: [{ schema_version:65, owner:null, expires_at:null, in_flight:0,
              pending:0, ambiguous:0, bootstrap_pending:0, projection_status:"verified", mutation_id:null, submitted_at:null }] };
          }
          prefixActions.push("schema-prefix-read");
          if (/SELECT schema_version FROM install_state/.test(sql)) {
            return { results: [{ schema_version: 11 }] };
          }
          throw new Error("unexpected prefix mutation");
        },
      });
    } catch (caught) { prefixRollbackError = caught; }
    check(
      "a pre-schema12 bookmark fails closed after restore with the Worker still paused",
      /Worker remains paused.*brain update.*forward-migrate/is.test(prefixRollbackError?.message || "") &&
        prefixActions.join(",") ===
          "deploy-paused,health:paused-for-upgrade,idle-proof,quiesce,idle-proof,restore-prefix,schema-prefix-read" &&
        !prefixActions.includes("DEPLOY-ACTIVE"),
      `${prefixRollbackError?.message}; ${prefixActions.join(",")}`,
    );

    let ownershipError = null;
    let wrongAccountMutation = 0;
    try {
      await cmdRollback(manifestPath, "fixture-bookmark", {
        confirmed: true,
      withBrainLifecycleLock: async (_opts, task) => task({ assertOwned() {} }),
        resolveAccount: async () => ({ id: "wrong-account" }),
        cf: async () => { wrongAccountMutation++; },
      });
    } catch (caught) { ownershipError = caught; }
    check(
      "confirmed rollback still refuses a token account outside the pinned manifest",
      /token account does not match/.test(ownershipError?.message || "") && wrongAccountMutation === 0,
      ownershipError?.message,
    );

    let manifestDriftError = null;
    let driftMutation = 0;
    try {
      await cmdRollback(manifestPath, "fixture-bookmark", {
        confirmed: true,
      withBrainLifecycleLock: async (_opts, task) => task({ assertOwned() {} }),
        resolveAccount: async () => {
          writeFileSync(manifestPath, JSON.stringify(manifestFixture("0.1.8")));
          return { id: "fixture-account" };
        },
        cf: async () => { driftMutation++; },
      });
    } catch (caught) { manifestDriftError = caught; }
    check(
      "confirmed rollback revalidates the pinned manifest before restore",
      /manifest changed during rollback preflight/.test(manifestDriftError?.message || "") && driftMutation === 0,
      manifestDriftError?.message,
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ---- direct beginner update and rollback wrappers own the token lifecycle ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-update-command-")));
  const priorDirectory = process.cwd();
  const priorToken = process.env.CLOUDFLARE_API_TOKEN;
  try {
    delete process.env.CLOUDFLARE_API_TOKEN;
    const manifestPath = join(sandbox, "brain.manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifestFixture()));
    const installedManifestOptions = {
      home: sandbox,
      stateDirectory: join(sandbox, "installed-state"),
    };
    const skillHome = join(sandbox, "skill-home");
    const skillOptions = { home: skillHome };
    const skillRefreshOk = [];
    const skillRefreshWarnings = [];
    const skillRefreshTokenStates = [];
    const ownerAgentRefreshCalls = [];
    const ownerAgentRefreshMessages = [];
    const workspaceGuideRefreshCalls = [];
    const workspaceGuideRefreshMessages = [];
    const installTemporarySkills = (options) => {
      skillRefreshTokenStates.push(cloudflareTokenAvailable());
      return installTechnicianSkillEverywhere(options);
    };
    const updateSkillOptions = {
      claudeSkillOptions: skillOptions,
      installTechnicianSkills: installTemporarySkills,
      reportSkillRefreshOk: (message) => skillRefreshOk.push(message),
      reportSkillRefreshWarning: (message) => skillRefreshWarnings.push(message),
      lifecycleLockOptions: { machineLockRoot: join(sandbox, "lifecycle-locks") },
    };
    process.chdir(sandbox);
    let failedVerifyError = null;
    let failedVerifyUpgrade = 0;
    try {
      await cmdUpdate(undefined, {
        ...updateSkillOptions,
        installedManifestOptions,
        readCloudflareToken: async () => Buffer.from("f".repeat(24), "ascii"),
        cmdVerify: async () => { throw new Error("fixture custody refusal"); },
        cmdUpgrade: async () => { failedVerifyUpgrade++; },
      });
    } catch (caught) { failedVerifyError = caught; }
    check(
      "a failed custody check does not remember the wrong manifest",
      /fixture custody refusal/.test(failedVerifyError?.message || "") &&
        !existsSync(installedManifestPointerPath(installedManifestOptions)) &&
        failedVerifyUpgrade === 0 && skillRefreshTokenStates.length === 0 && !cloudflareTokenAvailable(),
      failedVerifyError?.message,
    );

    const events = [];
    const upgradeResultSentinel = { updated: "fixture" };
    const successfulUpdateResult = await cmdUpdate(undefined, {
      ...updateSkillOptions,
      installedManifestOptions,
      reconcileExistingOwnerAgents: async (manifest, path, agentOptions) => {
        ownerAgentRefreshCalls.push({
          manifest,
          path,
          agentOptions,
          tokenAvailable: cloudflareTokenAvailable(),
        });
        return {
          wired: ["Claude Code"],
          skipped: ["Codex"],
          preserved: [],
          failures: [],
        };
      },
      resolveUpdateAgentBaseUrl: async () => "https://fixture.invalid",
      reportAgentRefreshOk: (message) => ownerAgentRefreshMessages.push(message),
      reportAgentRefreshInfo: (message) => ownerAgentRefreshMessages.push(message),
      reportAgentRefreshWarning: (message) => ownerAgentRefreshMessages.push(`warning:${message}`),
      writeClaudeWorkspaceGuideAfterUpdate: (path, guideOptions) => {
        workspaceGuideRefreshCalls.push({
          path,
          guideOptions,
          tokenAvailable: cloudflareTokenAvailable(),
        });
        return { path: join(dirname(path), "CLAUDE.md"), changed: true, status: "written" };
      },
      reportWorkspaceGuideRefreshOk: (message) => workspaceGuideRefreshMessages.push(message),
      reportWorkspaceGuideRefreshInfo: (message) => workspaceGuideRefreshMessages.push(message),
      reportWorkspaceGuideRefreshWarning: (message) => workspaceGuideRefreshMessages.push(`warning:${message}`),
      readCloudflareToken: async () => Buffer.from("x".repeat(24), "ascii"),
      cmdVerify: async (path) => {
        events.push(`verify:${path}`);
        check("update verification runs inside the command-scoped token", cloudflareTokenAvailable());
      },
      cmdUpgrade: async (path) => {
        events.push(`upgrade:${path}`);
        check("update execution keeps the command-scoped token", cloudflareTokenAvailable());
        return upgradeResultSentinel;
      },
    });
    check(
      "brain update discovers the local manifest once and verifies before upgrade",
      events.join(",") === `verify:${manifestPath},upgrade:${manifestPath}`,
      events.join(","),
    );
    const installedSkillPaths = technicianSkillPaths(skillOptions);
    const installedSkillBytes = installedSkillPaths.map((path) => readFileSync(path, "utf8"));
    check(
      "a successful update returns its original result and refreshes the current Claude Code skill",
      successfulUpdateResult === upgradeResultSentinel &&
        installedSkillBytes.length === 1 &&
        installedSkillBytes.every((content) =>
          content === installedSkillBytes[0] &&
          content.includes(CLAUDE_TECHNICIAN_SKILL_MARKER) &&
          /update my Brain/i.test(content)
        ) &&
        skillRefreshOk.filter((message) => /installed after update/.test(message)).length === 1 &&
        skillRefreshWarnings.length === 0,
      JSON.stringify({ successfulUpdateResult, skillRefreshOk, skillRefreshWarnings }),
    );
    check(
      "the local skill refresh runs only after the command-scoped token is cleared",
      skillRefreshTokenStates.length === 1 && skillRefreshTokenStates.every((available) => !available),
      JSON.stringify(skillRefreshTokenStates),
    );
    check(
      "a successful update upgrades only existing registrations through the strict Owner assistant migration mode",
      ownerAgentRefreshCalls.length === 1 &&
        ownerAgentRefreshCalls[0].path === manifestPath &&
        ownerAgentRefreshCalls[0].manifest.client.slug === "fixture" &&
        ownerAgentRefreshCalls[0].tokenAvailable === false &&
        ownerAgentRefreshCalls[0].agentOptions.existingOnly === true &&
        ownerAgentRefreshCalls[0].agentOptions.rotationOnly === false &&
        ownerAgentRefreshCalls[0].agentOptions.ownerAssistantMigrationOnly === true &&
        ownerAgentRefreshCalls[0].agentOptions.baseUrl === "https://fixture.invalid" &&
        ownerAgentRefreshMessages.some((message) => /can now use Owner assistant access/i.test(message)) &&
        ownerAgentRefreshMessages.some((message) => /keep normal per-call approvals enabled/i.test(message)) &&
        ownerAgentRefreshMessages.some((message) => /did not add (?:any|a) missing/i.test(message)) &&
        !ownerAgentRefreshMessages.some((message) => message.startsWith("warning:")),
      JSON.stringify({ ownerAgentRefreshCalls, ownerAgentRefreshMessages }),
    );
    check(
      "a successful update refreshes only an existing managed CLAUDE.md after credentials are cleared",
      workspaceGuideRefreshCalls.length === 1 &&
        workspaceGuideRefreshCalls[0].path === manifestPath &&
        workspaceGuideRefreshCalls[0].tokenAvailable === false &&
        workspaceGuideRefreshCalls[0].guideOptions.existingOnly === true &&
        workspaceGuideRefreshMessages.some((message) => /CLAUDE\.md refreshed/i.test(message)) &&
        !workspaceGuideRefreshMessages.some((message) => message.startsWith("warning:")),
      JSON.stringify({ workspaceGuideRefreshCalls, workspaceGuideRefreshMessages }),
    );

    let unverifiedClaudeGuideWrites = 0;
    const codexOnlyUpdateResult = await cmdUpdate(undefined, {
      ...updateSkillOptions,
      installTechnicianSkills: () => [
        { root: ".claude", status: "verified" },
        { root: ".codex", status: "verified" },
      ],
      reportSkillRefreshOk: () => {},
      reportSkillRefreshWarning: () => {},
      installedManifestOptions,
      reconcileExistingOwnerAgents: async () => ({
        wired: ["Codex"],
        skipped: ["Claude Code"],
        preserved: [],
        failures: [],
      }),
      resolveUpdateAgentBaseUrl: async () => "https://fixture.invalid",
      reportAgentRefreshOk: () => {},
      reportAgentRefreshInfo: () => {},
      reportAgentRefreshWarning: () => {},
      writeClaudeWorkspaceGuideAfterUpdate: () => {
        unverifiedClaudeGuideWrites++;
        return { status: "written" };
      },
      readCloudflareToken: async () => Buffer.from("g".repeat(24), "ascii"),
      cmdVerify: async () => {},
      cmdUpgrade: async () => upgradeResultSentinel,
    });
    check(
      "update preserves CLAUDE.md unless this exact Claude Owner assistant connection was verified",
      codexOnlyUpdateResult === upgradeResultSentinel && unverifiedClaudeGuideWrites === 0,
      JSON.stringify({ codexOnlyUpdateResult, unverifiedClaudeGuideWrites }),
    );
    check(
      "the first update remembers the canonical manifest without storing credentials",
      readInstalledManifest(installedManifestOptions) === manifestPath &&
        Object.keys(JSON.parse(readFileSync(installedManifestPointerPath(installedManifestOptions), "utf8")))
          .sort().join(",") === "manifest_path,schema_version",
    );
    const durabilityStateDirectory = join(sandbox, "durability-order-state");
    let synchronizedAfterRename = false;
    const durabilityOptions = {
      home: sandbox,
      stateDirectory: durabilityStateDirectory,
      syncStateDirectory: (directory, phase) => {
        const pointerPath = installedManifestPointerPath({ stateDirectory: directory });
        synchronizedAfterRename = phase === "persisted" && existsSync(pointerPath) &&
          JSON.parse(readFileSync(pointerPath, "utf8")).manifest_path === manifestPath;
      },
    };
    rememberInstalledManifest(manifestPath, durabilityOptions);
    check(
      "the pointer durability barrier runs after the atomic rename",
      synchronizedAfterRename && readInstalledManifest(durabilityOptions) === manifestPath,
    );

    const failingDurabilityState = join(sandbox, "durability-failure-state");
    let durabilityError = null;
    try {
      rememberInstalledManifest(manifestPath, {
        home: sandbox,
        stateDirectory: failingDurabilityState,
        syncStateDirectory: () => {
          throw Object.assign(new Error("synthetic private filesystem detail"), { code: "EIO" });
        },
      });
    } catch (caught) { durabilityError = caught; }
    check(
      "an unexpected directory durability failure is never reported as success",
      durabilityError?.code === "INSTALLED_MANIFEST_STATE_DURABILITY" &&
        !String(durabilityError?.message || durabilityError).includes("synthetic private filesystem detail") &&
        !readdirSync(failingDurabilityState).some((name) => name.endsWith(".tmp")),
      durabilityError?.message,
    );
    const windowsFallbackOptions = {
      home: sandbox,
      platform: "win32",
      stateDirectory: join(sandbox, "windows-directory-sync-fallback"),
      syncStateDirectory: () => {
        throw Object.assign(new Error("synthetic unsupported directory handle"), { code: "EINVAL" });
      },
    };
    rememberInstalledManifest(manifestPath, windowsFallbackOptions);
    check(
      "Windows directory-fsync limitations fall back to a verified final-file flush",
      readInstalledManifest(windowsFallbackOptions) === manifestPath,
    );
    if (process.platform !== "win32") {
      check(
        "the remembered location is private",
        (lstatSync(installedManifestPointerPath(installedManifestOptions)).mode & 0o777) === 0o600 &&
          (lstatSync(installedManifestOptions.stateDirectory).mode & 0o777) === 0o700,
      );
    }
    check("the prompted Cloudflare token is gone after update", !cloudflareTokenAvailable());

    const unrelatedManifest = join(sandbox, "unrelated.manifest.json");
    writeFileSync(unrelatedManifest, "{}\n");
    let unrelatedError = null;
    let unrelatedVerify = 0;
    const refreshesBeforeRejectedUpgrade = skillRefreshTokenStates.length;
    try {
      await cmdUpdate(unrelatedManifest, {
        ...updateSkillOptions,
        installedManifestOptions,
        readCloudflareToken: async () => Buffer.from("q".repeat(24), "ascii"),
        cmdVerify: async () => { unrelatedVerify++; },
      });
    } catch (caught) { unrelatedError = caught; }
    check(
      "an unrelated JSON object is not remembered when upgrade preflight rejects it",
      unrelatedVerify === 1 &&
        /no d1_database_id in the manifest/i.test(unrelatedError?.message || "") &&
        readInstalledManifest(installedManifestOptions) === manifestPath &&
        skillRefreshTokenStates.length === refreshesBeforeRejectedUpgrade &&
        !cloudflareTokenAvailable(),
      unrelatedError?.message,
    );

    const freshDirectory = join(sandbox, "a completely different folder");
    mkdirSync(freshDirectory);
    process.chdir(freshDirectory);
    const reopenedEvents = [];
    await cmdUpdate(undefined, {
      ...updateSkillOptions,
      installedManifestOptions,
      readCloudflareToken: async () => Buffer.from("r".repeat(24), "ascii"),
      cmdVerify: async (path) => reopenedEvents.push(`verify:${path}`),
      cmdUpgrade: async (path) => reopenedEvents.push(`upgrade:${path}`),
    });
    check(
      "after Terminal is reopened, brain update works from an unrelated folder",
      reopenedEvents.join(",") === `verify:${manifestPath},upgrade:${manifestPath}`,
      reopenedEvents.join(","),
    );
    check(
      "repeating a successful update verifies the same managed skill bytes idempotently",
      technicianSkillPaths(skillOptions).every((path) =>
        readFileSync(path, "utf8") === installedSkillBytes[0]
      ) &&
        skillRefreshOk.filter((message) => /verified after update/.test(message)).length === 1 &&
        skillRefreshWarnings.length === 0 &&
        skillRefreshTokenStates.length === 2 &&
        skillRefreshTokenStates.every((available) => !available),
      JSON.stringify({ skillRefreshOk, skillRefreshWarnings, skillRefreshTokenStates }),
    );
    check("the reopened update also clears its prompted token", !cloudflareTokenAvailable());
    process.chdir(sandbox);

    const collisionSkillHome = join(sandbox, "collision-skill-home");
    mkdirSync(join(collisionSkillHome, ".codex"), { recursive: true });
    const [collisionClaudeSkill, collisionCodexSkill] = technicianSkillPaths({ home: collisionSkillHome });
    const unmanagedSkillBytes = "# Owner's custom skill\n\nDo not replace this file.\n";
    mkdirSync(dirname(collisionClaudeSkill), { recursive: true });
    writeFileSync(collisionClaudeSkill, unmanagedSkillBytes);
    const collisionWarnings = [];
    const collisionSuccesses = [];
    const collisionAgentWarnings = [];
    const collisionAgentTokenStates = [];
    let collisionRefreshHadToken = null;
    const collisionUpgradeResult = { updated: "collision-fixture" };
    const collisionResult = await cmdUpdate(undefined, {
      lifecycleLockOptions: updateSkillOptions.lifecycleLockOptions,
      installedManifestOptions,
      claudeSkillOptions: { home: collisionSkillHome },
      installTechnicianSkills: (options) => {
        collisionRefreshHadToken = cloudflareTokenAvailable();
        return installTechnicianSkillEverywhere(options);
      },
      reportSkillRefreshOk: (message) => collisionSuccesses.push(message),
      reportSkillRefreshWarning: (message) => collisionWarnings.push(message),
      reconcileExistingOwnerAgents: async () => {
        collisionAgentTokenStates.push(cloudflareTokenAvailable());
        throw new Error(`private agent config detail: ${sandbox}`);
      },
      resolveUpdateAgentBaseUrl: async () => "https://fixture.invalid",
      reportAgentRefreshWarning: (message) => collisionAgentWarnings.push(message),
      readCloudflareToken: async () => Buffer.from("c".repeat(24), "ascii"),
      cmdVerify: async () => {},
      cmdUpgrade: async () => collisionUpgradeResult,
    });
    const collisionWarning = collisionWarnings.join("\n");
    check(
      "a blocked unmanaged Claude skill is preserved while the Codex skill still refreshes",
      collisionResult === collisionUpgradeResult && collisionRefreshHadToken === false &&
        readFileSync(collisionClaudeSkill, "utf8") === unmanagedSkillBytes &&
        readFileSync(collisionCodexSkill, "utf8").includes(CLAUDE_TECHNICIAN_SKILL_MARKER) &&
        collisionSuccesses.length === 1 && /Codex/.test(collisionSuccesses[0]) &&
        collisionWarnings.length === 1 && /Claude Code/.test(collisionWarning) &&
        /software update is verified/i.test(collisionWarning) &&
        /protected and unmanaged skill files were left unchanged/i.test(collisionWarning) &&
        /financialbrain\.ai\/update\/agent\.md/.test(collisionWarning) &&
        /do not rerun brain update/i.test(collisionWarning) &&
        collisionAgentTokenStates.length === 1 && collisionAgentTokenStates[0] === false &&
        collisionAgentWarnings.length === 1 &&
        /software update is verified/i.test(collisionAgentWarnings[0]) &&
        /not add a missing connection/i.test(collisionAgentWarnings[0]) &&
        !collisionAgentWarnings[0].includes(sandbox) &&
        !collisionWarning.includes(collisionSkillHome),
      JSON.stringify({ collisionSuccesses, collisionWarnings, collisionAgentWarnings, collisionAgentTokenStates }),
    );

    const refreshExceptionWarnings = [];
    let refreshExceptionHadToken = null;
    const refreshExceptionUpgradeResult = { updated: "refresh-exception-fixture" };
    const refreshExceptionResult = await cmdUpdate(undefined, {
      lifecycleLockOptions: updateSkillOptions.lifecycleLockOptions,
      installedManifestOptions,
      claudeSkillOptions: { home: join(sandbox, "exception-skill-home") },
      installTechnicianSkills: () => {
        refreshExceptionHadToken = cloudflareTokenAvailable();
        throw new Error(`private local path: ${sandbox}`);
      },
      reportSkillRefreshOk: () => {},
      reportSkillRefreshWarning: (message) => refreshExceptionWarnings.push(message),
      readCloudflareToken: async () => Buffer.from("e".repeat(24), "ascii"),
      cmdVerify: async () => {},
      cmdUpgrade: async () => refreshExceptionUpgradeResult,
    });
    check(
      "a local skill refresh exception warns without changing a successful update result",
      refreshExceptionResult === refreshExceptionUpgradeResult && refreshExceptionHadToken === false &&
        refreshExceptionWarnings.length === 1 &&
        /software update is verified/i.test(refreshExceptionWarnings[0]) &&
        /do not rerun brain update/i.test(refreshExceptionWarnings[0]) &&
        !refreshExceptionWarnings[0].includes(sandbox) && !cloudflareTokenAvailable(),
      JSON.stringify(refreshExceptionWarnings),
    );

    const successReporterWarnings = [];
    const successReporterUpgradeResult = { updated: "success-reporter-fixture" };
    const successReporterResult = await cmdUpdate(undefined, {
      lifecycleLockOptions: updateSkillOptions.lifecycleLockOptions,
      installedManifestOptions,
      claudeSkillOptions: { home: join(sandbox, "success-reporter-skill-home") },
      reportSkillRefreshOk: () => {
        throw new Error(`private success reporter detail: ${sandbox}`);
      },
      reportSkillRefreshWarning: (message) => successReporterWarnings.push(message),
      readCloudflareToken: async () => Buffer.from("o".repeat(24), "ascii"),
      cmdVerify: async () => {},
      cmdUpgrade: async () => successReporterUpgradeResult,
    });
    check(
      "a failing skill success reporter cannot reclassify the verified software update",
      successReporterResult === successReporterUpgradeResult &&
        successReporterWarnings.length === 1 &&
        /software update is verified/i.test(successReporterWarnings[0]) &&
        !successReporterWarnings[0].includes(sandbox) && !cloudflareTokenAvailable(),
      JSON.stringify(successReporterWarnings),
    );

    const warningReporterOutput = [];
    const warningReporterUpgradeResult = { updated: "warning-reporter-fixture" };
    const priorLog = console.log;
    let warningReporterResult;
    try {
      console.log = (...values) => warningReporterOutput.push(values.map(String).join(" "));
      warningReporterResult = await cmdUpdate(undefined, {
        lifecycleLockOptions: updateSkillOptions.lifecycleLockOptions,
        installedManifestOptions,
        claudeSkillOptions: { home: join(sandbox, "warning-reporter-skill-home") },
        installTechnicianSkills: () => [{
          root: ".claude",
          status: "failed",
          error: `private failed path: ${sandbox}`,
        }],
        reportSkillRefreshWarning: () => {
          throw new Error(`private warning reporter detail: ${sandbox}`);
        },
        readCloudflareToken: async () => Buffer.from("w".repeat(24), "ascii"),
        cmdVerify: async () => {},
        cmdUpgrade: async () => warningReporterUpgradeResult,
      });
    } finally {
      console.log = priorLog;
    }
    const renderedWarningReporterOutput = warningReporterOutput.join("\n")
      .replace(/\x1b\[[0-9;]*m/g, "");
    check(
      "a failing skill warning reporter falls back safely without changing the update result",
      warningReporterResult === warningReporterUpgradeResult &&
        /!\s+The Brain software update is verified/i.test(renderedWarningReporterOutput) &&
        renderedWarningReporterOutput.includes(`Do not rerun ${expectedBrainCliPrefix} update for this local guide warning.`) &&
        !renderedWarningReporterOutput.includes(sandbox) && !cloudflareTokenAvailable(),
      renderedWarningReporterOutput,
    );

    if (process.platform !== "win32") {
      const pointerPath = installedManifestPointerPath(installedManifestOptions);
      chmodSync(pointerPath, 0o644);
      let unsafeError = null;
      let unsafePrompts = 0;
      let unsafeVerify = 0;
      try {
        await cmdUpdate(undefined, {
          ...updateSkillOptions,
          installedManifestOptions,
          readCloudflareToken: async () => {
            unsafePrompts++;
            return Buffer.from("u".repeat(24), "ascii");
          },
          cmdVerify: async () => { unsafeVerify++; },
        });
      } catch (caught) { unsafeError = caught; }
      check(
        "an unsafe saved location fails closed before token entry or Cloudflare work",
        /saved Brain location is not private/i.test(unsafeError?.message || "") &&
          unsafePrompts === 0 && unsafeVerify === 0 && !cloudflareTokenAvailable(),
        unsafeError?.message,
      );
      await cmdUpdate(manifestPath, {
        ...updateSkillOptions,
        installedManifestOptions,
        readCloudflareToken: async () => Buffer.from("m".repeat(24), "ascii"),
        cmdVerify: async () => {},
        cmdUpgrade: async () => {},
      });
      check(
        "one custody-verified explicit update repairs an unsafe pointer mode",
        readInstalledManifest(installedManifestOptions) === manifestPath &&
          (lstatSync(pointerPath).mode & 0o777) === 0o600,
      );

      const symlinkTarget = join(sandbox, "pointer-symlink-target");
      const symlinkTargetBytes = "do not change this target\n";
      writeFileSync(symlinkTarget, symlinkTargetBytes, { mode: 0o600 });
      rmSync(pointerPath);
      symlinkSync(symlinkTarget, pointerPath);
      await cmdUpdate(manifestPath, {
        ...updateSkillOptions,
        installedManifestOptions,
        readCloudflareToken: async () => Buffer.from("s".repeat(24), "ascii"),
        cmdVerify: async () => {},
        cmdUpgrade: async () => {},
      });
      check(
        "explicit repair replaces a pointer symlink without touching its target",
        readFileSync(symlinkTarget, "utf8") === symlinkTargetBytes &&
          lstatSync(pointerPath).isFile() && !lstatSync(pointerPath).isSymbolicLink() &&
          readInstalledManifest(installedManifestOptions) === manifestPath,
      );
    }

    const staleManifest = join(sandbox, "old-brain.manifest.json");
    writeFileSync(staleManifest, JSON.stringify(manifestFixture()));
    rememberInstalledManifest(staleManifest, installedManifestOptions);
    rmSync(staleManifest);
    await cmdUpdate(manifestPath, {
      ...updateSkillOptions,
      installedManifestOptions,
      readCloudflareToken: async () => Buffer.from("p".repeat(24), "ascii"),
      cmdVerify: async () => {},
      cmdUpgrade: async () => {},
    });
    check(
      "one explicit full-path update repairs a stale saved location",
      readInstalledManifest(installedManifestOptions) === manifestPath,
      readInstalledManifest(installedManifestOptions),
    );
    check("the repair update clears its prompted token", !cloudflareTokenAvailable());

    let rollbackCalled = 0;
    let rollbackTokenPrompts = 0;
    const rollbackPreview = await cmdRollbackInteractive(manifestPath, "fixture-bookmark", {
      readCloudflareToken: async () => {
        rollbackTokenPrompts++;
        return Buffer.from("y".repeat(24), "ascii");
      },
      cmdRollback: async () => { rollbackCalled++; },
    });
    check(
      "rollback preview does not prompt for a token or enter the destructive command",
      rollbackPreview?.restored === false && rollbackTokenPrompts === 0 && rollbackCalled === 0 &&
        !cloudflareTokenAvailable(),
      JSON.stringify({ rollbackPreview, rollbackTokenPrompts, rollbackCalled }),
    );

    await cmdRollbackInteractive(manifestPath, "fixture-bookmark", {
      confirmed: true,
      readCloudflareToken: async () => Buffer.from("y".repeat(24), "ascii"),
      cmdRollback: async (_path, bookmark, rollbackOptions) => {
        rollbackCalled++;
        check("rollback runs inside the same hidden-token boundary", cloudflareTokenAvailable());
        check("rollback receives the explicit bookmark", bookmark === "fixture-bookmark");
        check("rollback receives explicit confirmation", rollbackOptions.confirmed === true);
      },
    });
    check("the rollback wrapper calls the destructive command exactly once", rollbackCalled === 1);
    check("the prompted Cloudflare token is gone after rollback", !cloudflareTokenAvailable());

    let upgradeCalled = 0;
    let driftError = null;
    try {
      await cmdUpdate("./brain.manifest.json", {
        ...updateSkillOptions,
        installedManifestOptions,
        readCloudflareToken: async () => Buffer.from("z".repeat(24), "ascii"),
        cmdVerify: async () => {
          writeFileSync(manifestPath, JSON.stringify(manifestFixture("0.1.8")));
        },
        cmdUpgrade: async () => { upgradeCalled++; },
      });
    } catch (caught) { driftError = caught; }
    check(
      "update revalidates its manifest after account verification",
      /manifest changed during update verification/.test(driftError?.message || "") && upgradeCalled === 0,
      driftError?.message,
    );
    check("the default manifest still exists after lifecycle tests", existsSync(manifestPath));
  } finally {
    process.chdir(priorDirectory);
    if (priorToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = priorToken;
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// npm.cmd adds a shell process that can survive spawnSync's timeout on Windows
// and keep the install prefix or working directory open. Reach the verified npm
// CLI directly with this Node executable; never fall back to PATH or a shell.
function resolvePackedNpmCli(environment = process.env) {
  if (!environment.npm_execpath) throw new Error("npm_cli_unavailable_run_through_npm_script");
  const cli = realpathSync(environment.npm_execpath);
  const info = lstatSync(cli);
  if (!info.isFile() || info.isSymbolicLink() || basename(cli) !== "npm-cli.js") {
    throw new Error("npm_cli_locator_refused");
  }
  const pkg = JSON.parse(readFileSync(join(dirname(cli), "..", "package.json"), "utf8"));
  if (pkg.name !== "npm" || !/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(String(pkg.version || ""))) {
    throw new Error("npm_cli_package_refused");
  }
  return cli;
}

const NPM_LOG_MAX_FILES = 4;
const NPM_LOG_MAX_BYTES = 256 * 1024;
const NPM_TIMING_STAGES = new Set([
  "npm", "npm:load", "command:pack", "command:install", "idealTree", "idealTree:init",
  "idealTree:userRequests", "idealTree:buildDeps", "idealTree:fixDepFlags", "reify",
  "reify:loadTrees", "reify:diffTrees", "reify:retireShallow", "reify:createSparse",
  "reify:loadBundles", "reify:unpack", "reify:unretire", "reify:build", "reify:save",
  "reify:removeTrash", "build", "build:queue", "build:deps", "build:link", "reifyNode",
]);
function npmTimingStage(value) {
  if (NPM_TIMING_STAGES.has(value)) return value;
  for (const prefix of ["reifyNode:", "idealTree:", "build:link:"]) {
    if (value.startsWith(prefix)) return prefix.slice(0, -1);
  }
  return null;
}

function npmLogSummary(directory) {
  const summary = { files: [], refused_files: 0, bounded: false, completed_timings: [], last_logged_stage: null };
  let names;
  try { names = readdirSync(directory).sort(); } catch { return { ...summary, unavailable: true }; }
  summary.bounded = names.length > NPM_LOG_MAX_FILES;
  for (const name of names.slice(0, NPM_LOG_MAX_FILES)) {
    // A phase has its own private directory. Never follow links or print raw
    // npm metadata: it includes argv, configuration paths and package names.
    try {
      const path = join(directory, name);
      const info = lstatSync(path);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > NPM_LOG_MAX_BYTES) {
        summary.refused_files++;
        continue;
      }
      let data;
      const fd = openSync(path, "r");
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== info.dev || opened.ino !== info.ino) {
          throw new Error("npm_log_identity_changed");
        }
        const buffer = Buffer.alloc(NPM_LOG_MAX_BYTES + 1);
        const length = readSync(fd, buffer, 0, buffer.length, 0);
        if (length > NPM_LOG_MAX_BYTES) throw new Error("npm_log_grew_beyond_limit");
        data = buffer.subarray(0, length);
      } finally { closeSync(fd); }
      summary.files.push({ bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") });
      // Final timing JSON may not exist after a forced termination. Parse only
      // completed/logged debug events; these do not identify the active stage.
      for (const line of data.toString("utf8").split(/\r?\n/)) {
        const complete = /^\d+ timing (\S+) Completed in (\d{1,10})ms$/.exec(line);
        const logged = /^\d+ (?:silly|verbose) (idealTree|reify|build)(?:\s|$)/.exec(line);
        if (complete) {
          const stage = npmTimingStage(complete[1]);
          if (stage) {
            summary.completed_timings.push({ stage, elapsed_ms: Number(complete[2]) });
            summary.completed_timings = summary.completed_timings.slice(-8);
            summary.last_logged_stage = stage;
          }
        } else if (logged) summary.last_logged_stage = logged[1];
      }
    } catch { summary.refused_files++; }
  }
  return summary;
}

function npmPrefixSummary(prefix, maxEntries = 2048) {
  const summary = { files: 0, directories: 0, symlinks: 0, bytes: 0, unreadable_entries: 0, bounded: false };
  const pending = [prefix];
  let visited = 0;
  while (pending.length && visited < maxEntries) {
    const path = pending.pop(); visited++;
    try {
      const info = lstatSync(path);
      if (info.isSymbolicLink()) summary.symlinks++;
      else if (info.isFile()) { summary.files++; summary.bytes += info.size; }
      else if (info.isDirectory()) {
        summary.directories++;
        const names = readdirSync(path);
        const capacity = Math.max(0, maxEntries - visited - pending.length);
        if (names.length > capacity) summary.bounded = true;
        for (const name of names.slice(0, capacity)) pending.push(join(path, name));
      }
    } catch (error) { if (error.code !== "ENOENT") summary.unreadable_entries++; }
  }
  summary.bounded ||= pending.length > 0;
  return summary;
}

// The reviewed install budget is 60s. The Windows lanes were later given a
// larger hard ceiling because a real run stalled at reify:createSparse with 490
// of 495 files and 18.9 MB already written, which is ongoing progress rather
// than a hang. That relaxation is only honest if a run that would have failed
// under the reviewed budget still says so out loud, so a creeping regression
// cannot be silently absorbed by the larger ceiling. A slow install is reported,
// not failed: failing the release on a slow hosted runner trades a real signal
// for a flaky gate.
const REVIEWED_INSTALL_BASELINE_MS = 60_000;

function runPackedNpm(cli, args, { cwd, env, timeout = 60_000, stage, logsDirectory, prefix, diagnosticFixture = false,
  reviewedBaselineMs = REVIEWED_INSTALL_BASELINE_MS }) {
  const started = performance.now();
  if (stage && !["pack", "initial_install", "reinstall"].includes(stage)) throw new Error("npm_diagnostic_stage_refused");
  if (stage) {
    const verified = resolvePackedNpmCli({ npm_execpath: cli });
    const npmVersion = JSON.parse(readFileSync(join(dirname(verified), "..", "package.json"), "utf8")).version;
    if (!/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(npmVersion)) throw new Error("npm_diagnostic_version_refused");
    mkdirSync(logsDirectory, { recursive: true, mode: 0o700 });
    console.log(`PACKED_NPM ${JSON.stringify({ event: "start", stage, test_fixture: diagnosticFixture, node: process.versions.node, npm: npmVersion, platform: process.platform, arch: process.arch, timeout_ms: timeout })}`);
  }
  const result = spawnSync(process.execPath, [cli, ...args,
    ...(stage ? ["--timing", "--logs-dir", logsDirectory, "--logs-max=2"] : []),
  ], {
    cwd, env, encoding: "utf8", shell: false, timeout, maxBuffer: 16 * 1024 * 1024,
  });
  if (stage) {
    const failed = result.status !== 0 || result.error || result.signal;
    const elapsed = Math.round(performance.now() - started);
    // Only an install carries the reviewed budget; pack is a different unit of work.
    const overBaseline = !failed && stage !== "pack" && elapsed > reviewedBaselineMs;
    result.diagnostic = { event: "end", stage, test_fixture: diagnosticFixture, elapsed_ms: elapsed, timeout_ms: timeout,
      status: result.status, signal: /^SIG[A-Z]+$/.test(result.signal || "") ? result.signal : null,
      error: /^[A-Z][A-Z0-9_]{0,63}$/.test(result.error?.code || "") ? result.error.code : null,
      ...(overBaseline ? { exceeded_reviewed_baseline_ms: reviewedBaselineMs } : {}),
      // The same bounded, sanitized evidence a failure gets, so the slow stage is
      // identifiable without rerunning and without printing paths or argv.
      ...(failed || overBaseline ? { npm_logs: npmLogSummary(logsDirectory), prefix_progress: npmPrefixSummary(prefix) } : {}),
    };
    console.log(`PACKED_NPM ${JSON.stringify(result.diagnostic)}`);
    if (overBaseline) {
      console.log(`PACKED_NPM_SLOW ${JSON.stringify({ stage, test_fixture: diagnosticFixture, elapsed_ms: elapsed,
        reviewed_baseline_ms: reviewedBaselineMs, timeout_ms: timeout,
        note: "passed the larger ceiling but would have failed the reviewed budget" })}`);
    }
  }
  return result;
}

function packedProcessDetail(result) {
  // --timing stderr may contain npm's full local log path. Report stable
  // process fields; the bounded diagnostic above carries safe failure detail.
  return `status=${result.status ?? "null"} signal=${result.signal ?? "none"} error=${result.error?.code ?? "none"}`;
}

/* ---- the npm fixture runner is direct, bounded and rejects an unverified locator ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-npm-runner-")));
  try {
    const npmRoot = join(sandbox, "npm with spaces");
    mkdirSync(join(npmRoot, "bin"), { recursive: true });
    const cli = join(npmRoot, "bin", "npm-cli.js");
    writeFileSync(join(npmRoot, "package.json"), JSON.stringify({ name: "npm", version: "1.0.0" }));
    writeFileSync(cli, 'if(process.argv.includes("--wait")){setInterval(()=>{},1000)}else{console.log(JSON.stringify(process.argv.slice(2)))}');
    const verified = resolvePackedNpmCli({ npm_execpath: cli });
    const literalArgs = ["literal argument with spaces", "$HOME", "a&b", "semi;colon"];
    const direct = runPackedNpm(verified, literalArgs, { cwd: sandbox, env: {} });
    check("the npm runner preserves literal arguments with no shell or PATH lookup",
      direct.status === 0 && direct.stdout.trim() === JSON.stringify(literalArgs), packedProcessDetail(direct));
    let missing = false;
    try { resolvePackedNpmCli({}); } catch (error) { missing = /npm_cli_unavailable/.test(error.message); }
    check("the npm runner refuses a missing runtime locator instead of launching npm.cmd", missing);
    writeFileSync(join(npmRoot, "package.json"), JSON.stringify({ name: "not-npm", version: "1.0.0" }));
    let invalid = false;
    try { resolvePackedNpmCli({ npm_execpath: cli }); } catch (error) { invalid = /npm_cli_package_refused/.test(error.message); }
    check("the npm runner refuses a locator outside the npm package", invalid);
    const timedOut = runPackedNpm(verified, ["--wait"], { cwd: sandbox, env: {}, timeout: 250 });
    let childGone = false;
    try { process.kill(timedOut.pid, 0); } catch (error) { childGone = error.code === "ESRCH"; }
    check("a timed-out npm process is reaped before cleanup", timedOut.error?.code === "ETIMEDOUT" && childGone,
      packedProcessDetail(timedOut));
    check("npm failure diagnostics retain timeout, signal and status", /status=null.*signal=\S+.*error=ETIMEDOUT/.test(packedProcessDetail(timedOut)));
    const logs = join(sandbox, "private-phase-logs");
    mkdirSync(logs);
    const sentinel = "private-fixture-path-and-credential-marker";
    writeFileSync(join(logs, "0-debug.log"), [
      `0 verbose argv ${sentinel}`,
      `1 timing reify:loadTrees Completed in 17ms`,
      `2 timing ${sentinel} Completed in 99ms`,
      `3 timing reifyNode:${sentinel} Completed in 23ms`,
      `4 silly reify ${sentinel}`,
      JSON.stringify({ metadata: { argv: [sentinel] }, unfinishedTimers: { [sentinel]: [1, 2] } }),
    ].join("\n"));
    const safeLogs = npmLogSummary(logs);
    check("npm diagnostics disclose only allowlisted timing stages and aggregate metadata",
      safeLogs.completed_timings.length === 2 && safeLogs.completed_timings[0].elapsed_ms === 17 &&
      safeLogs.completed_timings[1].stage === "reifyNode" && safeLogs.last_logged_stage === "reify" &&
      !JSON.stringify(safeLogs).includes(sentinel) && !Object.hasOwn(safeLogs, "active_stage"), JSON.stringify(safeLogs));
    writeFileSync(join(logs, "1-oversized.log"), "x".repeat(NPM_LOG_MAX_BYTES + 1));
    mkdirSync(join(logs, "2-directory"));
    const shared = join(sandbox, "shared-log-source");
    writeFileSync(shared, sentinel);
    linkSync(shared, join(logs, "3-hardlink.log"));
    writeFileSync(join(logs, "4-outside-file-limit.log"), sentinel);
    const boundedLogs = npmLogSummary(logs);
    check("npm diagnostic log collection refuses oversized, directory and multiply linked inputs",
      boundedLogs.bounded && boundedLogs.refused_files === 3 && boundedLogs.files.length === 1 &&
      !JSON.stringify(boundedLogs).includes(sentinel), JSON.stringify(boundedLogs));
    const prefixProgress = npmPrefixSummary(sandbox, 4);
    check("partial npm-prefix progress is bounded and never prints paths",
      prefixProgress.bounded && prefixProgress.files + prefixProgress.directories + prefixProgress.symlinks <= 4 &&
      !JSON.stringify(prefixProgress).includes(sandbox), JSON.stringify(prefixProgress));
    check("missing npm logs are honestly unavailable", npmLogSummary(join(sandbox, "missing-logs")).unavailable === true);
    check("captured npm stderr and stdout are absent from public failure details",
      !packedProcessDetail({ status: 1, stdout: sentinel, stderr: sentinel }).includes(sentinel));
    writeFileSync(join(npmRoot, "package.json"), JSON.stringify({ name: "npm", version: "1.0.0" }));
    const diagnosticTimeout = runPackedNpm(verified, ["--wait"], { cwd: sandbox, env: {}, timeout: 250,
      stage: "initial_install", logsDirectory: logs, prefix: sandbox, diagnosticFixture: true });
    let diagnosticChildGone = false;
    try { process.kill(diagnosticTimeout.pid, 0); } catch (error) { diagnosticChildGone = error.code === "ESRCH"; }
    check("a timed-out npm child retains sanitized diagnostics before strict cleanup",
      diagnosticTimeout.error?.code === "ETIMEDOUT" && diagnosticChildGone &&
      diagnosticTimeout.diagnostic.status === null && diagnosticTimeout.diagnostic.test_fixture === true && diagnosticTimeout.diagnostic.timeout_ms === 250 &&
      diagnosticTimeout.diagnostic.npm_logs.last_logged_stage === "reify" &&
      !JSON.stringify(diagnosticTimeout.diagnostic).includes(sentinel));
    // A run that succeeds under the larger Windows ceiling but exceeds the
    // reviewed 60s budget must still say so, or the relaxation hides a
    // regression. The fixture sleeps past a deliberately tiny baseline.
    writeFileSync(cli, 'if(process.argv.includes("--wait")){setInterval(()=>{},1000)}'
      + 'else if(process.argv.includes("--slow")){const t=Date.now();while(Date.now()-t<80){}}'
      + 'else{console.log(JSON.stringify(process.argv.slice(2)))}');
    const slow = runPackedNpm(resolvePackedNpmCli({ npm_execpath: cli }), ["--slow"], {
      cwd: sandbox, env: {}, timeout: 30_000, stage: "initial_install", logsDirectory: logs,
      prefix: sandbox, diagnosticFixture: true, reviewedBaselineMs: 50 });
    check("an install that beats the ceiling but exceeds the reviewed budget is still recorded",
      slow.status === 0 && slow.diagnostic.exceeded_reviewed_baseline_ms === 50 &&
      slow.diagnostic.elapsed_ms > 50 && slow.diagnostic.npm_logs.last_logged_stage === "reify" &&
      slow.diagnostic.prefix_progress.files >= 0 &&
      !JSON.stringify(slow.diagnostic).includes(sentinel), JSON.stringify(slow.diagnostic?.exceeded_reviewed_baseline_ms));
    const withinBudget = runPackedNpm(resolvePackedNpmCli({ npm_execpath: cli }), ["--slow"], {
      cwd: sandbox, env: {}, timeout: 30_000, stage: "initial_install", logsDirectory: logs,
      prefix: sandbox, diagnosticFixture: true, reviewedBaselineMs: 30_000 });
    check("an install inside the reviewed budget carries no slow record and stays quiet",
      withinBudget.status === 0 && !Object.hasOwn(withinBudget.diagnostic, "exceeded_reviewed_baseline_ms") &&
      !Object.hasOwn(withinBudget.diagnostic, "npm_logs"), JSON.stringify(withinBudget.diagnostic));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
    check("the timed-out direct npm fixture leaves no locked sandbox", !existsSync(sandbox));
  }
}

/* ---- the packed user-prefix launcher rediscovers setup state in a fresh process ---- */
{
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-installed-update-")));
  try {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const packDirectory = join(sandbox, "pack");
    const fakeHome = join(sandbox, "home");
    const fakeLocalAppData = join(sandbox, "local-app-data");
    const prefix = process.platform === "win32"
      ? join(fakeLocalAppData, "FinancialBrain")
      : join(fakeHome, ".financial-brain");
    const firstDirectory = join(sandbox, "first shell");
    const reopenedDirectory = join(sandbox, "reopened somewhere else");
    const reinstalledDirectory = join(sandbox, "reopened after reinstall");
    mkdirSync(packDirectory, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(fakeLocalAppData, { recursive: true });
    mkdirSync(firstDirectory, { recursive: true });
    mkdirSync(reopenedDirectory, { recursive: true });
    mkdirSync(reinstalledDirectory, { recursive: true });
    const npmCli = resolvePackedNpmCli();
    const cache = join(sandbox, "npm-cache");
    const userConfig = join(sandbox, "empty-user.npmrc");
    const globalConfig = join(sandbox, "empty-global.npmrc");
    const npmLogs = join(sandbox, "npm-logs");
    writeFileSync(userConfig, "");
    writeFileSync(globalConfig, "");
    const npmEnvironment = { HOME: fakeHome, USERPROFILE: fakeHome, LOCALAPPDATA: fakeLocalAppData, NO_COLOR: "1" };
    for (const key of ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR"]) {
      if (typeof process.env[key] === "string") npmEnvironment[key] = process.env[key];
    }
    // The release bundles every runtime dependency. An empty cache plus offline
    // install proves this package is self-contained and avoids registry retries.
    const npmFlags = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund",
      "--cache", cache, "--userconfig", userConfig, "--globalconfig", globalConfig];
    const pack = runPackedNpm(npmCli, [
      "pack", "--json", ...npmFlags, "--pack-destination", packDirectory,
    ], { cwd: root, env: npmEnvironment, stage: "pack", logsDirectory: join(npmLogs, "pack"), prefix });
    let archive = null;
    try { archive = JSON.parse(pack.stdout)?.[0]?.filename || null; } catch { /* fixed check below */ }
    check(
      "the rediscovery acceptance test can build the real release package",
      pack.status === 0 && Boolean(archive),
      packedProcessDetail(pack),
    );

    if (pack.status === 0 && archive) {
      // A real `npm install --global --prefix` of the whole 494-file, ~19 MB release.
      // POSIX finishes in about half a second; the Windows runners take 12-19s on a
      // good run, and one run was still extracting at 60s with the full payload
      // already written, no error and no registry retry. Same budget as
      // test/packed-fresh-setup.test.mjs, which performs this identical install.
      const installPacked = (stage) => runPackedNpm(npmCli, [
          "install", "--global", ...npmFlags,
          "--prefix", prefix, join(packDirectory, archive),
        ], { cwd: root, env: npmEnvironment, stage, logsDirectory: join(npmLogs, stage), prefix,
             timeout: process.platform === "win32" ? 300_000 : 180_000 });
      const install = installPacked("initial_install");
      check(
        "the real package installs into a user-owned prefix without sudo",
        install.status === 0,
        packedProcessDetail(install),
      );

      if (install.status === 0) {
        const installedRoot = process.platform === "win32"
          ? join(prefix, "node_modules", "brain-installer")
          : join(prefix, "lib", "node_modules", "brain-installer");
        const installedModule = join(installedRoot, "operations", "installed-manifest.mjs");
        const installedLauncher = process.platform === "win32"
          ? join(prefix, "brain.cmd")
          : join(prefix, "bin", "brain");
        const manifestPath = join(sandbox, "Financial Brain", "brain.manifest.json");
        // The admin key's folder must be owner-only, exactly as setup leaves it.
        mkdirSync(join(sandbox, "Financial Brain"), { recursive: true, mode: 0o700 });
        const installedFixture = manifestFixture();
        installedFixture.brain.domain = "brain.example.invalid";
        writeFileSync(manifestPath, JSON.stringify(installedFixture));
        // `brain update` reads the authenticated documents backlog before any
        // adoption, verification, or deployment. This preload is the fake
        // Worker for that one route: every other request is refused locally,
        // and every request is logged so a test can prove which stage the
        // launcher reached.
        const fakeWorker = join(sandbox, "fake-worker.mjs");
        const fakeWorkerAdminKey = ["fixture-", "packed-la", "uncher-ad", "min-key-", "0001"].join("");
        writeFileSync(fakeWorker, `
import { appendFileSync } from "node:fs";
const documentsRoute = "https://brain.example.invalid/api/admin/brain/documents";
const adminKey = ${JSON.stringify(fakeWorkerAdminKey)};
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url ?? input);
  const authenticated = new Headers(init.headers || {}).get("x-admin-key") === adminKey;
  appendFileSync(process.env.FAKE_WORKER_LOG, JSON.stringify({ url, authenticated }) + "\\n");
  if (url !== documentsRoute) throw new Error("unexpected fixture route");
  if (!authenticated) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
  const pending = Number(process.env.FAKE_WORKER_PENDING || 0);
  const ready = pending === 0;
  return new Response(JSON.stringify({
    version: "0.1.9",
    backend: "d1",
    vector_drain_mode: "active",
    rows: [],
    vector_backlog: {
      pending, upserts: pending, deletes: 0, submitted: 0,
      oldest_queued_at: ready ? null : 1750000000000,
    },
    vector_readiness: {
      ready, reason: ready ? null : "vector_work_queued",
      expected_vectors: 4, actual_vectors: 4, pending, submitted: 0,
      oldest_queued_at: ready ? null : 1750000000000,
    },
  }), { status: 200, headers: { "content-type": "application/json" } });
};
`, "utf8");
        const fakeWorkerRequests = (log) => existsSync(log)
          ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
          : [];
        const isolatedEnvironment = {
          PATH: process.env.PATH || "",
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          LOCALAPPDATA: fakeLocalAppData,
          NO_COLOR: "1",
          BRAIN_NO_WRANGLER_LOGIN: "1",
          BRAIN_LIFECYCLE_LOCK_ROOT: join(sandbox, "lifecycle-locks"),
          BRAIN_TEST_LIFECYCLE_ROOT: sandbox,
          ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
          ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
        };
        const fakeWorkerEnvironment = (log, pending = 0) => ({
          ...isolatedEnvironment,
          NODE_OPTIONS: `--import=${pathToFileURL(join(root, "test/fixtures/lifecycle-lock-tripwire.mjs")).href} --import=${pathToFileURL(fakeWorker).href}`,
          FAKE_WORKER_LOG: log,
          FAKE_WORKER_PENDING: String(pending),
        });
        const setupReceipt = spawnSync(process.execPath, [
          "--input-type=module",
          "--eval",
          "const {pathToFileURL}=await import('node:url');" +
            "const installed=await import(pathToFileURL(process.env.INSTALLED_MODULE).href);" +
            "installed.rememberInstalledManifest(process.env.INSTALLED_MANIFEST);" +
            "const keys=await import(pathToFileURL(process.env.INSTALLED_KEY_MODULE).href);" +
            "const {dirname,join}=await import('node:path');" +
            "keys.writeAdminKeyFile(join(dirname(process.env.INSTALLED_MANIFEST),'.brain-admin-key')," +
            "process.env.FIXTURE_ADMIN_KEY,{username:process.env.USERNAME||process.env.USER});",
        ], {
          cwd: firstDirectory,
          encoding: "utf8",
          env: {
            ...isolatedEnvironment,
            INSTALLED_MODULE: installedModule,
            INSTALLED_KEY_MODULE: join(installedRoot, "operations", "admin-key-file.mjs"),
            INSTALLED_MANIFEST: manifestPath,
            FIXTURE_ADMIN_KEY: fakeWorkerAdminKey,
            ...(process.env.USERNAME ? { USERNAME: process.env.USERNAME } : {}),
          },
          timeout: 30_000,
        });
        check(
          "a successful setup process can persist discovery state from the packed module",
          setupReceipt.status === 0,
          setupReceipt.stderr || setupReceipt.stdout,
        );

        const expectedAuthRefusal = (result) => {
          // Fatal guidance is on stdout, deliberately avoiding PowerShell's
          // NativeCommandError wrapper. The informational preamble is no proof.
          const output = String(result.stdout || "").replace(/\x1b\[[0-9;]*m/g, "");
          const failureOutput = output.match(/(?:^|\n)fail {2}([\s\S]*)$/)?.[1] || "";
          const shown = (text) => renderCliCommands(text, {
            scriptPath: join(installedRoot, "brain.mjs"), env: isolatedEnvironment,
          });
          const adoption = shown("brain update <manifest> --adopt-cloudflare-profile");
          return result.status === 1 && /Cloudflare access is not available/.test(failureOutput) &&
            !/The update is incomplete|saved checkpoint/u.test(failureOutput) &&
            failureOutput.includes(shown("brain support --explain AUTH_REQUIRED")) &&
            (process.platform === "win32"
              ? failureOutput.split(adoption).length === 2 &&
                /Claude should follow the update page's Windows sign-in guidance/i.test(failureOutput) &&
                /will not ask you to type a key/.test(failureOutput) &&
                !/--cloudflare-token|--browser-sign-in|hidden token entry|recovery API.token|Stop here/i.test(failureOutput)
              : /terminal cannot prompt securely/i.test(failureOutput) &&
                failureOutput.includes(shown("brain update <manifest>")));
        };

        const reopenedLog = join(sandbox, "fake-worker-reopened.jsonl");
        const reopened = setupReceipt.status === 0
          ? spawnSync(installedLauncher, ["update"], {
              cwd: reopenedDirectory,
              encoding: "utf8",
              env: fakeWorkerEnvironment(reopenedLog),
              shell: process.platform === "win32",
              timeout: 30_000,
            })
          : { status: null, stdout: "", stderr: "setup receipt failed" };
        const reopenedOutput = `${reopened.stdout || ""}\n${reopened.stderr || ""}`;
        check(
          "the installed launcher rediscovers the manifest after Terminal reopens anywhere",
          expectedAuthRefusal(reopened) &&
            !/no installed Brain was found|no manifest found/i.test(reopenedOutput),
          reopenedOutput,
        );
        check(
          "the reopened launcher read an empty authenticated backlog before continuing",
          fakeWorkerRequests(reopenedLog).some((entry) =>
            entry.url === "https://brain.example.invalid/api/admin/brain/documents" && entry.authenticated),
          JSON.stringify(fakeWorkerRequests(reopenedLog)),
        );

        const reinstall = setupReceipt.status === 0
          ? installPacked("reinstall")
          : { status: null, stdout: "", stderr: "setup receipt failed" };
        check(
          "the same packed release reinstalls into the same user prefix",
          reinstall.status === 0,
          packedProcessDetail(reinstall),
        );

        const afterReinstallLog = join(sandbox, "fake-worker-reinstalled.jsonl");
        const afterReinstall = reinstall.status === 0
          ? spawnSync(installedLauncher, ["update"], {
              cwd: reinstalledDirectory,
              encoding: "utf8",
              env: fakeWorkerEnvironment(afterReinstallLog),
              shell: process.platform === "win32",
              timeout: 30_000,
            })
          : { status: null, stdout: "", stderr: "second package install failed" };
        const afterReinstallOutput = `${afterReinstall.stdout || ""}\n${afterReinstall.stderr || ""}`;
        check(
          "the reinstalled launcher keeps the remembered manifest in a fresh process and folder",
          expectedAuthRefusal(afterReinstall) &&
            !/no installed Brain was found|no manifest found/i.test(afterReinstallOutput),
          afterReinstallOutput,
        );

        const reinstalledRequests = fakeWorkerRequests(afterReinstallLog);
        check(
          "the reinstalled launcher also reached the exact authenticated backlog read",
          reinstalledRequests.length === 1 &&
            reinstalledRequests[0].url === "https://brain.example.invalid/api/admin/brain/documents" &&
            reinstalledRequests[0].authenticated === true,
          JSON.stringify(reinstalledRequests),
        );

        // Same installed launcher, same remembered manifest, but the fake
        // Worker now reports queued vector work. The refusal must come from
        // the backlog decision itself, before adoption and so before any
        // verification, control-plane read, or deployment.
        const pendingLog = join(sandbox, "fake-worker-pending.jsonl");
        const pendingUpdate = reinstall.status === 0
          ? spawnSync(installedLauncher, ["update"], {
              cwd: reinstalledDirectory,
              encoding: "utf8",
              env: fakeWorkerEnvironment(pendingLog, 5),
              shell: process.platform === "win32",
              timeout: 30_000,
            })
          : { status: null, stdout: "", stderr: "second package install failed" };
        const pendingOutput = `${pendingUpdate.stdout || ""}\n${pendingUpdate.stderr || ""}`;
        const pendingRequests = fakeWorkerRequests(pendingLog);
        check(
          "the installed launcher refuses an update while the fake Worker reports queued vector work",
          pendingUpdate.status !== 0 &&
            !/The update is incomplete|saved checkpoint/u.test(pendingOutput) &&
            /still indexing 5 recent items so they can be found by meaning/i.test(pendingOutput) &&
            /nothing was changed/i.test(pendingOutput),
          pendingOutput,
        );
        check(
          "the queued-work refusal reached the backlog decision and nothing after it",
          pendingRequests.length === 1 &&
            pendingRequests[0].url === "https://brain.example.invalid/api/admin/brain/documents" &&
            pendingRequests[0].authenticated === true &&
            !/Cloudflare access is not available|terminal cannot prompt securely|deploy/i.test(pendingOutput),
          JSON.stringify({ pendingRequests, pendingOutput }),
        );
      }
    }
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
    check("the real packed install and reinstall sandbox is completely removed", !existsSync(sandbox));
  }
}

// Q3 also runs in the standalone light suite, without this file's packed-install gate.
{
  const { verifyDomainUpgradeCases } = await import("./fixtures/domain-upgrade-cases.mjs");
  await verifyDomainUpgradeCases(cmdUpgrade);
  check("verified update persists a missing address without changing saved or custom addresses or prompting on denial", true);
}

console.log(`\nupgrade verification: ${ran - fail}/${ran} passed`);
if (fail) process.exit(1);
