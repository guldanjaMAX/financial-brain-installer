/**
 * Zero-network CLI exit tests for the two commands that establish whether the
 * required infrastructure is actually usable. This file doubles as its own
 * `--import` fixture so no second helper or real credential is needed.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import os from "node:os";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderCliCommands } from "../operations/cli-guidance.mjs";
import { HEALTH_KEY_MISSING, HEALTH_NEXT_STEP } from "../operations/answer-setup-copy.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

const SCENARIO = String(process.env.BRAIN_HEALTH_VERIFY_SCENARIO || "");
const FIXTURE_ADMIN = "fixture-admin-label";
const FIXTURE_TOKEN = "fixture-cloudflare-label";
const CLAUDE_RETRIEVAL = Object.freeze({
  answer_model: "claude-opus-5-5",
  gate_model: "claude-sonnet-5-5",
});
const PRODUCT_VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
).version;

function json(body, status = 200) {
  if (body && typeof body === "object" && body.backend &&
      SCENARIO !== "health-documents-version-missing" &&
      !Object.prototype.hasOwnProperty.call(body, "version")) {
    body = { ...body, version: "0.1.9" };
  }
  if (body && typeof body === "object" && body.backend &&
      SCENARIO !== "health-documents-mode-missing" &&
      !Object.prototype.hasOwnProperty.call(body, "vector_drain_mode")) {
    body = {
      ...body,
      vector_drain_mode: [
        "health-paused-ready",
        "health-paused-vector-count-mismatch",
        "health-mixed-generation-vector-count-mismatch",
      ].includes(SCENARIO) ? "paused-for-upgrade" : "active",
    };
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function boundedDocumentsReceipt(body) {
  const rows = (body.rows || []).map((row) => ({
    ...row,
    documents: null,
    logical_documents: null,
    stored_documents: null,
    document_counts_exact: false,
    chunks: null,
    chunk_counts_exact: false,
    total: null,
    embedded: null,
    pending_vectors: null,
  }));
  const backlog = body.vector_backlog;
  const readiness = body.vector_readiness;
  const capped = backlog?.pending === 10_001;
  return {
    ...body,
    rows,
    summary: {
      status: "informational",
      complete: false,
      exact_counts_available_from: "brain report",
    },
    vector_backlog: {
      ...backlog,
      pending_is_capped: capped,
      pending_display: capped ? "10,000+" : String(backlog.pending),
      component_counts_exact: !capped,
    },
    vector_readiness: {
      ...readiness,
      pending_is_capped: capped,
      submitted_counts_exact: !capped,
    },
  };
}

// The exact outbox receipt every Worker before the bounded documents summary
// emits: SELECT count(*) totals with none of the three bounded-summary fields.
function preSummaryDocumentsReceipt(pending, backlogExtras = {}) {
  const oldestQueuedAt = pending > 0 ? Date.now() - 1_000 : null;
  return {
    backend: "d1",
    rows: [{ source_type: "synthetic", has_documents: true }],
    vector_backlog: {
      pending,
      upserts: pending,
      deletes: 0,
      submitted: pending > 0 ? 200 : 0,
      oldest_queued_at: oldestQueuedAt,
      ...backlogExtras,
    },
    vector_readiness: {
      ready: pending === 0,
      reason: pending === 0 ? null : "accepted_mutation_needs_confirmation",
      expected_vectors: pending,
      actual_vectors: 0,
      pending,
      submitted: pending > 0 ? 200 : 0,
      oldest_queued_at: oldestQueuedAt,
    },
  };
}

// Every partial or malformed arrangement of the three bounded-summary fields.
// None of these is a shape any shipped Worker emits, so each must refuse.
const PARTIAL_BOUNDED_BACKLOGS = {
  "health-partial-capped-only": { pending_is_capped: false },
  "health-partial-display-only": { pending_display: "84075" },
  "health-partial-exact-only": { component_counts_exact: true },
  "health-partial-capped-display": { pending_is_capped: false, pending_display: "84075" },
  "health-partial-capped-exact": { pending_is_capped: false, component_counts_exact: true },
  "health-partial-display-exact": { pending_display: "84075", component_counts_exact: true },
  "health-partial-capped-without-display": {
    pending_is_capped: true, pending_display: null, component_counts_exact: false,
  },
  "health-partial-wrong-types": {
    pending_is_capped: "false", pending_display: 84075, component_counts_exact: "true",
  },
};

function requestUrl(input) {
  return new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url);
}

function childIsolationFailures(environment, userRoot) {
  const expected = [
    ["HOME", userRoot],
    ["USERPROFILE", userRoot],
    ["BRAIN_NO_WRANGLER_LOGIN", "1"],
    ["BRAIN_TEST_LAUNCHCTL", join(userRoot, "launchctl-refused")],
    ["BRAIN_TEST_ADMIN_KEY_FILE", join(userRoot, ".brain-admin-key")],
    ["ADMIN_KEY", undefined],
  ];
  return expected
    .filter(([name, value]) => environment[name] !== value)
    .map(([name]) => name);
}

function isolatedChildEnvironment(userRoot, overrides = {}) {
  return cliTestEnvironment(userRoot, {
    BRAIN_TEST_LAUNCHCTL: join(userRoot, "launchctl-refused"),
    BRAIN_TEST_ADMIN_KEY_FILE: join(userRoot, ".brain-admin-key"),
    ...overrides,
  });
}

if (SCENARIO) {
  const userRoot = String(process.env.BRAIN_HEALTH_VERIFY_USER_ROOT || "");
  if (!userRoot) throw new Error("BRAIN_HEALTH_VERIFY_USER_ROOT is required");
  const isolationFailures = childIsolationFailures(process.env, userRoot);
  if (isolationFailures.length > 0) {
    throw new Error(`health CLI child isolation guard missing: ${isolationFailures.join(",")}`);
  }
  if (globalThis[Symbol.for("brain.test.cli-side-effect-tripwire.installed")] !== true) {
    throw new Error("health CLI child network and process tripwire is required");
  }

  const adminKeyPath = process.env.BRAIN_TEST_ADMIN_KEY_FILE;
  if (existsSync(adminKeyPath)) process.env.ADMIN_KEY = readFileSync(adminKeyPath, "utf8");

  const adminKeyFile = new URL("../operations/admin-key-file.mjs", import.meta.url).href;
  const adminKeyPersistence = new URL("../operations/admin-key-persistence.mjs", import.meta.url).href;
  registerHooks({
    load(url, context, nextLoad) {
      if (url === adminKeyFile) {
        const original = `${adminKeyFile}?health-cli-isolated-file-store`;
        return {
          format: "module",
          shortCircuit: true,
          source: `export * from ${JSON.stringify(original)};
            import { writeSync } from "node:fs";
            const refused = () => {
              writeSync(2, "TEST_CREDENTIAL_STORE_BLOCKED\\n");
              process.exit(86);
            };
            export const readAdminKeyFile = refused;
            export const writeAdminKeyFile = refused;`,
        };
      }
      if (url === adminKeyPersistence) {
        const original = `${adminKeyPersistence}?health-cli-isolated-keychain`;
        return {
          format: "module",
          shortCircuit: true,
          source: `export * from ${JSON.stringify(original)};
            import { writeSync } from "node:fs";
            const refused = () => {
              writeSync(2, "TEST_KEYCHAIN_ADAPTER_BLOCKED\\n");
              process.exit(86);
            };
            export const readAdminKeyFromKeychain = refused;
            export const writeAdminKeyToKeychain = refused;
            export const readAdminKeyDurably = refused;
            export const persistAdminKeyDurably = refused;`,
        };
      }
      return nextLoad(url, context);
    },
  });

  if (SCENARIO.startsWith("isolation-")) {
    console.log(`TEST_ISOLATION_DECISION_REACHED:${SCENARIO}`);
    if (SCENARIO === "isolation-adapter-control") {
      await import(adminKeyFile);
      await import(adminKeyPersistence);
      console.log("TEST_ISOLATION_CONTROL_PASSED");
      process.exit(0);
    }
    if (SCENARIO === "isolation-credential-store-probe") {
      const { readAdminKeyFile } = await import(adminKeyFile);
      readAdminKeyFile(adminKeyPath);
      throw new Error("credential-store probe continued past the refusing adapter");
    }
    if (SCENARIO === "isolation-keychain-probe") {
      const { readAdminKeyFromKeychain } = await import(adminKeyPersistence);
      readAdminKeyFromKeychain({ backend: "keychain", service: "fixture", account: "fixture" });
      throw new Error("keychain probe continued past the refusing adapter");
    }
    if (SCENARIO === "isolation-launchctl-probe") {
      spawnSync(process.env.BRAIN_TEST_LAUNCHCTL, ["print", "fixture"]);
      throw new Error("launchctl probe continued past the process tripwire");
    }
    if (SCENARIO === "isolation-network-probe") {
      const { get } = await import("node:https");
      get("https://fixture.invalid");
      throw new Error("network probe continued past the network tripwire");
    }
    throw new Error("unknown health CLI isolation probe");
  }

  os.homedir = () => userRoot;
  syncBuiltinESMExports();
  let documentRequests = 0;
  const blockUnexpectedFetch = globalThis.fetch;

  globalThis.fetch = async (input, options = {}) => {
    const url = requestUrl(input);

    if (url.hostname === "fixture.invalid" && url.pathname === "/health") {
      if (["health-paused-ready", "health-paused-vector-count-mismatch"].includes(SCENARIO)) {
        return json({
          ok: false,
          status: "paused-for-upgrade",
          accepting_documents: false,
          version: "0.1.9",
          vector_writer_protocol: "lease-v1",
          vector_drain_mode: "paused-for-upgrade",
        });
      }
      if (SCENARIO === "health-public-incomplete") {
        return json({ ok: true, version: "0.1.9" });
      }
      return json({
        ok: true,
        status: "ok",
        accepting_documents: true,
        version: "0.1.9",
        vector_writer_protocol: "lease-v1",
        vector_drain_mode: "active",
      });
    }
    if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/documents") {
      if (new Headers(options.headers).get("X-Admin-Key") !== FIXTURE_ADMIN) {
        return json({ error: "fixture unauthorized" }, 401);
      }
      documentRequests++;
      if ((SCENARIO === "health-documents-timeout-once" && documentRequests === 1) ||
          (SCENARIO === "health-documents-timeout-twice" && documentRequests <= 2)) {
        // A translated timeout must never echo even the inert credential used
        // by this isolated fixture.
        const error = new Error(`fixture timeout while using ${new Headers(options.headers).get("X-Admin-Key")}`);
        error.name = "TimeoutError";
        throw error;
      }
      if (SCENARIO === "health-documents-nonretryable-then-healthy" && documentRequests === 1) {
        throw new Error("fixture permanent transport refusal");
      }
      if (SCENARIO === "health-documents-http-then-healthy" && documentRequests === 1) {
        return json({ error: "fixture temporary-looking HTTP response" }, 503);
      }
      if (SCENARIO === "health-documents-unreachable") {
        return json({ error: "fixture documents unavailable" }, 503);
      }
      if (SCENARIO === "health-documents-invalid") {
        return new Response("<html>fixture gateway</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (SCENARIO === "health-backlog-error") {
        return json({ backend: "d1", rows: [], vector_backlog: { error: "fixture D1 failure" } });
      }
      if (SCENARIO === "health-backlog-missing") {
        return json({ backend: "d1", rows: [] });
      }
      if (SCENARIO === "health-backlog-malformed") {
        return json({
          backend: "d1",
          rows: [],
          vector_backlog: { pending: "0", upserts: 0, deletes: 0 },
        });
      }
      if (SCENARIO === "health-pre-summary-queued") {
        return json(preSummaryDocumentsReceipt(84_075));
      }
      if (SCENARIO === "health-pre-summary-empty") {
        return json(preSummaryDocumentsReceipt(0));
      }
      if (Object.hasOwn(PARTIAL_BOUNDED_BACKLOGS, SCENARIO)) {
        return json(preSummaryDocumentsReceipt(84_075, PARTIAL_BOUNDED_BACKLOGS[SCENARIO]));
      }
      if (SCENARIO === "health-backlog-oldest-missing") {
        return json(boundedDocumentsReceipt({
          backend: "d1",
          rows: [{ source_type: "synthetic", has_documents: true }],
          vector_backlog: { pending: 1, upserts: 1, deletes: 0, submitted: 0 },
          vector_readiness: {
            ready: false, reason: "vector_work_queued",
            expected_vectors: 1, actual_vectors: 0, pending: 1, submitted: 0,
          },
        }));
      }
      if (SCENARIO === "health-backlog-old") {
        const oldestQueuedAt = Date.now() - 181 * 60 * 1000;
        return json(boundedDocumentsReceipt({
          backend: "d1",
          rows: [{ source_type: "synthetic", has_documents: true }],
          vector_backlog: {
            pending: 10_001,
            upserts: 10_000,
            deletes: 1,
            submitted: 0,
            oldest_queued_at: oldestQueuedAt,
          },
          vector_readiness: {
            ready: false, reason: "vector_work_queued",
            expected_vectors: 10_240, actual_vectors: 0, pending: 10_001, submitted: 0,
            oldest_queued_at: oldestQueuedAt,
          },
        }));
      }
      if (SCENARIO === "health-vector-processing") {
        const oldestQueuedAt = Date.now() - 1_000;
        return json(boundedDocumentsReceipt({
          backend: "d1",
          rows: [{ source_type: "synthetic", has_documents: true }],
          vector_backlog: {
            pending: 1,
            upserts: 1,
            deletes: 0,
            submitted: 1,
            oldest_queued_at: oldestQueuedAt,
          },
          vector_readiness: {
            ready: false, reason: "accepted_mutation_processing",
            expected_vectors: 1, actual_vectors: 0, pending: 1, submitted: 1,
            oldest_queued_at: oldestQueuedAt,
          },
        }));
      }
      if (SCENARIO === "health-vector-settling-empty-queue") {
        return json(boundedDocumentsReceipt({
          backend: "d1",
          rows: [{ source_type: "synthetic", has_documents: true }],
          vector_backlog: {
            pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null,
          },
          vector_readiness: {
            ready: false, reason: "accepted_mutation_processing",
            expected_vectors: 1, actual_vectors: 0, pending: 0, submitted: 0,
            oldest_queued_at: null,
          },
        }));
      }
      if ([
        "health-vector-count-mismatch",
        "health-paused-vector-count-mismatch",
        "health-mixed-generation-vector-count-mismatch",
        "health-documents-mode-missing",
      ].includes(SCENARIO)) {
        return json(boundedDocumentsReceipt({
          backend: "d1",
          rows: [{ source_type: "synthetic", has_documents: true }],
          vector_backlog: {
            pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null,
          },
          vector_readiness: {
            ready: false, reason: "vector_count_mismatch",
            expected_vectors: 10, actual_vectors: 0, pending: 0, submitted: 0,
            oldest_queued_at: null,
          },
        }));
      }
      if (SCENARIO === "health-vector-count-excess") {
        return json(boundedDocumentsReceipt({
          backend: "d1",
          rows: [{ source_type: "synthetic", has_documents: true }],
          vector_backlog: {
            pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null,
          },
          vector_readiness: {
            ready: false, reason: "vector_count_mismatch",
            expected_vectors: 10, actual_vectors: 13, pending: 0, submitted: 0,
            oldest_queued_at: null,
          },
        }));
      }
      if (SCENARIO === "health-mixed-generation-ready") {
        return json(boundedDocumentsReceipt({
          backend: "d1",
          version: "0.1.8",
          vector_drain_mode: "active",
          rows: [{ source_type: "synthetic", has_documents: true }],
          vector_backlog: {
            pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null,
          },
          vector_readiness: {
            ready: true, reason: null,
            expected_vectors: 0, actual_vectors: 0, pending: 0, submitted: 0,
            oldest_queued_at: null,
          },
        }));
      }
      if (SCENARIO === "health-backend-mismatch") {
        return json({ backend: "supabase", rows: [] });
      }
      if (SCENARIO === "health-backend-case-bypass") {
        return json({ backend: "D1", rows: [] });
      }
      if (SCENARIO === "health-backend-unknown") {
        return json({ backend: "fixture-store", rows: [] });
      }
      if (SCENARIO === "health-default-backend-mismatch") {
        return json({ backend: "supabase", rows: [] });
      }
      const healthyReceipt = boundedDocumentsReceipt({
        backend: "d1",
        rows: [{ source_type: "synthetic", has_documents: true }],
        vector_backlog: {
          pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null,
        },
        vector_readiness: {
          ready: true, reason: null,
          expected_vectors: 0, actual_vectors: 0, pending: 0, submitted: 0,
          oldest_queued_at: null,
        },
      });
      if (SCENARIO === "health-answer-provider-fallback") {
        healthyReceipt.anthropic_key_missing = true;
      }
      return json(healthyReceipt);
    }

    if (url.hostname === "api.cloudflare.com" && url.pathname === "/client/v4/accounts") {
      return json({ success: true, result: [{ id: "fixture-account", name: "Fixture account" }] });
    }
    if (url.hostname === "api.cloudflare.com" && url.pathname.endsWith("/r2/buckets")) {
      // A manifest with no bucket must never reach this endpoint. Throwing here
      // names a reintroduced probe instead of letting it pass as one more warning.
      if (SCENARIO === "verify-no-r2") {
        throw new Error("verify probed R2 for a manifest that asks for no bucket");
      }
      if (SCENARIO === "verify-optional-warnings") {
        return json({ success: false, errors: [{ code: 9109, message: "fixture R2 unavailable" }] }, 403);
      }
      return json({ success: true, result: { buckets: [] } });
    }
    if (url.hostname === "api.cloudflare.com" && url.pathname.endsWith("/d1/database")) {
      if (SCENARIO === "verify-d1-unreachable") {
        return json({ success: false, errors: [{ code: 9109, message: "fixture D1 unavailable" }] }, 403);
      }
      return json({ success: true, result: [] });
    }
    if (url.hostname === "api.cloudflare.com" && url.pathname.endsWith("/workers/scripts")) {
      return json({ success: true, result: [] });
    }
    if (url.hostname === "api.cloudflare.com" && url.pathname.endsWith("/vectorize/v2/indexes")) {
      if (SCENARIO === "verify-optional-warnings") {
        return json({ success: false, errors: [{ code: 9109, message: "fixture Vectorize unavailable" }] }, 403);
      }
      return json({ success: true, result: [] });
    }

    return blockUnexpectedFetch(input, options);
  };
} else {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const CLI = join(HERE, "..", "brain.mjs");
  const THIS_FILE = import.meta.url;
  const SIDE_EFFECT_TRIPWIRE = new URL("./fixtures/cli-side-effect-tripwire.mjs", import.meta.url).href;
  const SUPPORT_ACL = new URL("./fixtures/support-journal-acl-preload.mjs", import.meta.url).href;
  let fail = 0;
  let ran = 0;
  const check = (name, condition, detail = "") => {
    ran++;
    console.log((condition ? "PASS  " : "FAIL  ") + name +
      (condition ? "" : "  " + String(detail).slice(0, 300)));
    if (!condition) fail++;
  };
  const strip = (text) => String(text).replace(/\x1b\[[0-9;]*m/g, "");
  // Status lines start with a mark: ✓ for success and ! for a warning (older
  // releases printed ok and warn). Each guard below has a control that proves
  // its pattern matches a line a real run prints.
  const GREEN_DOCUMENTS_LINE = /^\s*(?:ok|✓)\s+documents endpoint/imu;
  const warningLine = (text) => new RegExp(String.raw`^\s*(?:warn|!)\s+${text}`, "imu");

  function runScenario(scenario, command, {
    adminKey = false,
    cloudflareToken = false,
    platform = null,
  } = {}) {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-health-verify-exit-")));
    const userRoot = join(directory, "isolated-user-root");
    const manifestPath = join(directory, "fixture.manifest.json");
    mkdirSync(userRoot, { recursive: true });
    const adminKeyPath = join(userRoot, ".brain-admin-key");
    const cloudflare = { account_id: "fixture-account" };
    if (scenario !== "health-default-backend-mismatch") cloudflare.storage = "d1";
    // Verify only probes R2 for a manifest that asks for a bucket (F-09). The
    // optional-warnings scenario is about an install that WANTS R2 and cannot
    // reach it, so it has to name one; verify-no-r2 deliberately names none.
    if (scenario === "verify-optional-warnings") cloudflare.r2_bucket = "fixture-assets";
    writeFileSync(manifestPath, JSON.stringify({
      client: { slug: "fixture-brain" },
      brain: { domain: "fixture.invalid", worker_name: "fixture-brain" },
      infrastructure: { cloudflare },
      ...(scenario === "health-answer-provider-fallback" ? { retrieval: CLAUDE_RETRIEVAL } : {}),
    }));

    const environment = isolatedChildEnvironment(userRoot, {
      BRAIN_HEALTH_VERIFY_SCENARIO: scenario,
      BRAIN_HEALTH_VERIFY_USER_ROOT: userRoot,
    });
    if (adminKey) writeFileSync(adminKeyPath, FIXTURE_ADMIN, { mode: 0o600 });
    if (cloudflareToken) environment.CLOUDFLARE_API_TOKEN = FIXTURE_TOKEN;

    const orderedPreload = `data:text/javascript,${encodeURIComponent(
      `${platform ? `Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });\n` : ""}` +
      `await import(${JSON.stringify(SIDE_EFFECT_TRIPWIRE)});\n` +
      `await import(${JSON.stringify(SUPPORT_ACL)});\n` +
      `await import(${JSON.stringify(THIS_FILE)});\n`,
    )}`;
    const result = spawnSync(process.execPath, [
      "--import", orderedPreload, CLI, command, manifestPath,
    ], {
      encoding: "utf-8",
      env: environment,
      timeout: 30_000,
    });
    const output = strip(`${result.stdout || ""}${result.stderr || ""}`);
    rmSync(directory, { recursive: true, force: true });
    if (!scenario.startsWith("isolation-") &&
        (result.status === 86 || output.includes("TEST_SIDE_EFFECT_BLOCKED:"))) {
      throw new Error(`health scenario ${scenario} reached an uninjected host boundary`);
    }
    return { code: result.status, output, error: result.error, manifestPath };
  }

  {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-health-isolation-contract-")));
    const userRoot = join(directory, "isolated-user-root");
    mkdirSync(userRoot, { recursive: true });
    const control = isolatedChildEnvironment(userRoot);
    const guards = [
      "HOME",
      "USERPROFILE",
      "BRAIN_NO_WRANGLER_LOGIN",
      "BRAIN_TEST_LAUNCHCTL",
      "BRAIN_TEST_ADMIN_KEY_FILE",
      "ADMIN_KEY",
    ];
    for (const guard of guards) {
      const mutant = { ...control };
      if (guard === "ADMIN_KEY") mutant[guard] = "forbidden-direct-fixture";
      else delete mutant[guard];
      check(`health CLI isolation rejects a missing ${guard} and accepts the complete control`,
        childIsolationFailures(mutant, userRoot).includes(guard) &&
          childIsolationFailures(control, userRoot).length === 0,
        JSON.stringify({ guard, mutant: childIsolationFailures(mutant, userRoot) }));
    }
    rmSync(directory, { recursive: true, force: true });
  }

  for (const [scenario, refusal, expectedCode] of [
    ["isolation-credential-store-probe", "TEST_CREDENTIAL_STORE_BLOCKED", 86],
    ["isolation-keychain-probe", "TEST_KEYCHAIN_ADAPTER_BLOCKED", 86],
    ["isolation-launchctl-probe", "TEST_SIDE_EFFECT_BLOCKED:child_process.spawnSync", 86],
    ["isolation-network-probe", "TEST_SIDE_EFFECT_BLOCKED:https.get", 86],
  ]) {
    const refused = runScenario(scenario, "health");
    const control = runScenario("isolation-adapter-control", "health");
    check(`${scenario} reaches and refuses its boundary with a green control`,
      refused.code === expectedCode &&
        refused.output.includes(`TEST_ISOLATION_DECISION_REACHED:${scenario}`) &&
        refused.output.includes(refusal) &&
        control.code === 0 &&
        control.output.includes("TEST_ISOLATION_CONTROL_PASSED"),
      JSON.stringify({ scenario, refused, control }));
  }

  const windowsFailure = runScenario("health-documents-unreachable", "health", {
    adminKey: true,
    platform: "win32",
  });
  const windowsControl = runScenario("health-ok", "health", {
    adminKey: true,
    platform: "win32",
  });
  check("simulated Windows support recording preserves the health refusal behind the tripwire",
    windowsFailure.code === 1 &&
      windowsFailure.output.includes("TEST_SUPPORT_ACL_REACHED") &&
      /Brain is up but couldn't check its documents just now/isu.test(windowsFailure.output) &&
      windowsControl.code === 0 &&
      /documents endpoint 200/u.test(windowsControl.output),
    JSON.stringify({ windowsFailure, windowsControl }));

  const missingKey = runScenario("health-ok", "health");
  check("health exits nonzero when no admin key is available",
    missingKey.code === 1 && /no admin key.*authenticated documents endpoint/is.test(missingKey.output),
    missingKey.output);
  check("missing-key health never claims the documents endpoint passed",
    !GREEN_DOCUMENTS_LINE.test(missingKey.output), missingKey.output);

  const documentsDown = runScenario("health-documents-unreachable", "health", { adminKey: true });
  check("health exits nonzero when authenticated documents cannot be reached",
    documentsDown.code === 1 && /Brain is up but couldn't check its documents just now/is.test(documentsDown.output) &&
      documentsDown.output.includes(renderCliCommands("Wait a minute and run `brain health` again")),
    documentsDown.output);
  check("an unavailable documents endpoint never prints green",
    !GREEN_DOCUMENTS_LINE.test(documentsDown.output), documentsDown.output);

  {
    const { cmdHealth } = await import("../brain.mjs");
    const directory = mkdtempSync(join(tmpdir(), "brain-health-key-mismatch-"));
    const manifestPath = join(directory, "fixture.manifest.json");
    writeFileSync(manifestPath, JSON.stringify({
      client: { slug: "fixture" },
      brain: { domain: "fixture.invalid", worker_name: "fixture" },
      infrastructure: { cloudflare: { storage: "d1" } },
    }));
    let documentCalls = 0;
    let failure = null;
    try {
      await cmdHealth(manifestPath, {
        resolveKey: () => FIXTURE_ADMIN,
        wait: async () => {},
        request: async (url) => {
          if (String(url).includes("/health")) return json({
            ok: true, status: "ok", accepting_documents: true, version: PRODUCT_VERSION,
            vector_writer_protocol: "lease-v1", vector_drain_mode: "active",
          });
          documentCalls++;
          return json({ error: "fixture unauthorized" }, 401);
        },
      });
    } catch (error) {
      failure = error;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    check("fifteen rejected key checks reach ADMIN_KEY_MISMATCH",
      documentCalls === 15 && failure?.code === "ADMIN_KEY_MISMATCH" &&
        /didn't accept this computer's key after 15 tries/.test(failure?.message || ""),
      JSON.stringify({ documentCalls, code: failure?.code, message: failure?.message }));
    check("key mismatch recovery preserves documents and gives the setup then health sequence",
      /documents are safe and nothing changed/i.test(failure?.message || "") &&
        /brain setup <manifest>/.test(failure?.message || "") &&
        /puts the saved key back on your Brain/.test(failure?.message || "") &&
        /`brain health` again/.test(failure?.message || ""), failure?.message);
  }

  {
    const { cmdHealth } = await import("../brain.mjs");
    const runCountReceipt = async (countFields, providerFields = {}, {
      platform = process.platform,
      retrieval = null,
    } = {}) => {
      const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-health-source-counts-")));
      const manifestLeaf = platform === "win32" && process.platform !== "win32"
        ? String.raw`Owner Folder\fixture.manifest.json`
        : platform === "win32"
          ? join("Owner Folder", "fixture.manifest.json")
          : "fixture.manifest.json";
      const manifestPath = join(directory, manifestLeaf);
      mkdirSync(dirname(manifestPath), { recursive: true });
      writeFileSync(manifestPath, JSON.stringify({
        client: { slug: "fixture" },
        brain: { domain: "fixture.invalid", worker_name: "fixture" },
        infrastructure: { cloudflare: { storage: "d1" } },
        ...(retrieval ? { retrieval } : {}),
      }));
      const logged = [];
      const originalLog = console.log;
      const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
      let failure = null;
      try {
        Object.defineProperty(process, "platform", {
          ...originalPlatform,
          value: platform,
        });
        console.log = (...values) => logged.push(strip(values.join(" ")));
        await cmdHealth(manifestPath, {
          resolveKey: () => FIXTURE_ADMIN,
          wait: async () => {},
          request: async (url) => {
            if (String(url).includes("/health")) return json({
              ok: true, status: "ok", accepting_documents: true, version: "0.1.9",
              vector_writer_protocol: "lease-v1", vector_drain_mode: "active",
              ...(countFields || {}),
            });
            return json(boundedDocumentsReceipt({
              backend: "d1",
              rows: [{ source_type: "synthetic", has_documents: true }],
              ...providerFields,
              vector_backlog: {
                pending: 0, upserts: 0, deletes: 0, submitted: 0, oldest_queued_at: null,
              },
              vector_readiness: {
                ready: true, reason: null,
                expected_vectors: 0, actual_vectors: 0, pending: 0, submitted: 0,
                oldest_queued_at: null,
              },
            }));
          },
        });
      } catch (error) {
        failure = error;
      } finally {
        console.log = originalLog;
        Object.defineProperty(process, "platform", originalPlatform);
        rmSync(directory, { recursive: true, force: true });
      }
      return { logged, failure, manifestPath };
    };

    const valid = await runCountReceipt({
      sources_total: 5,
      sources_stale: 2,
      sources_unscheduled: 1,
    });
    const sourceSummary = /source update[s]? (?:is|are) not fully confirmed/;
    const sourceLines = valid.logged.filter((line) => sourceSummary.test(line));
    check("C1 valid source counts print exactly once without failing health",
      valid.failure === null && sourceLines.length === 1 &&
        sourceLines[0] === "  ·    3 source updates are not fully confirmed; saved records are still available. Sources shows progress and any action needed." &&
        valid.logged.some((line) => /vector index is query-ready/.test(line)),
      JSON.stringify({ sourceLines, failure: valid.failure?.message, logged: valid.logged }));

    const olderWorker = await runCountReceipt(null);
    check("C2 an older Worker prints no source-count line and still succeeds",
      olderWorker.failure === null && !olderWorker.logged.some((line) => sourceSummary.test(line)) &&
        olderWorker.logged.some((line) => /vector index is query-ready/.test(line)),
      JSON.stringify({ failure: olderWorker.failure?.message, logged: olderWorker.logged }));

    const malformedReceipts = [
      { sources_total: 5, sources_stale: -1, sources_unscheduled: 1 },
      { sources_total: 5, sources_stale: "2", sources_unscheduled: 1 },
      { sources_total: 5, sources_stale: 1.5, sources_unscheduled: 1 },
      { sources_total: 2, sources_stale: 2, sources_unscheduled: 1 },
    ];
    let malformedPassed = true;
    const malformedDetails = [];
    for (const receipt of malformedReceipts) {
      const result = await runCountReceipt(receipt);
      const printed = result.logged.some((line) => sourceSummary.test(line));
      malformedDetails.push({ receipt, printed, failure: result.failure?.message || null });
      if (result.failure !== null || printed ||
          !result.logged.some((line) => /vector index is query-ready/.test(line))) malformedPassed = false;
    }
    check("C3 malformed source counts stay silent without changing health",
      malformedPassed, JSON.stringify(malformedDetails));

    const runnerPatterns = [
      /UPGRADE_FAILED/u,
      /THIS BRAIN CANNOT ACCEPT DOCUMENTS/u,
      /upgrade verified|Done[.] Your Brain is now on version/iu,
      /accepting_documents[^A-Za-z]+true|accepting documents/iu,
      /\b0[.]4[.]9\b/u,
      /^\s*\[\d+\]\s+/u,
      /Step\s+(\d+)\s+of\s+6/iu,
      /still waiting for the .+ index to become active/iu,
      /required D1 restore bookmark captured/iu,
      /Updating your Brain from /iu,
      /deployed "/iu,
      /safety pause:/iu,
      /schema up to date|applying \d+/iu,
      /newly confirmed this run[)]/iu,
      /upgrade verified, now at/iu,
      /inventory agree on \S+\/active\b/iu,
      /([\d,]*\d)\s+vector operation[(]s[)]/iu,
      /over ([\d,]*\d) pieces\b/iu,
      /([\d,]*\d) accepted(?: by Vectorize)?[)]/iu,
      /oldest queued ([\d,]*\d) min ago/iu,
      /not query-visible yet|vector operation[(]s[)] are still processing/iu,
      /paused for an update|paused for an upgrade|paused-for-upgrade/iu,
      /Vectorize holds [\d,]+ vector[(]s[)], but D1 requires/iu,
    ];
    const inventoryLine = valid.logged.find((line) => /inventory agree on \S+\/active\b/iu.test(line));
    check("C4 source-count wording is not a runner signal and the control signal is present",
      sourceLines.length === 1 && runnerPatterns.every((pattern) => !pattern.test(sourceLines[0])) &&
        typeof inventoryLine === "string",
      JSON.stringify({ sourceLine: sourceLines[0], inventoryLine }));

    const providerWarning = await runCountReceipt(null, { anthropic_key_missing: true }, {
      retrieval: CLAUDE_RETRIEVAL,
    });
    const providerWarningNextStep = renderCliCommands(HEALTH_NEXT_STEP(providerWarning.manifestPath));
    check("health reports paused Claude answers and the manifest-bound reconnect step",
      providerWarning.failure === null && providerWarning.logged.some((line) =>
        line.includes(HEALTH_KEY_MISSING)) && providerWarning.logged.some((line) =>
        line.includes(providerWarningNextStep)) && providerWarning.logged.some((line) =>
        line.includes("Answer setup: Opus answers, Sonnet checks")) && providerWarning.logged.every((line) =>
        !line.includes("Answer setup: built-in Cloudflare model")),
      JSON.stringify({ failure: providerWarning.failure?.message, logged: providerWarning.logged }));

    for (const platform of ["darwin", "win32"]) {
      const seam = await runCountReceipt(null, { anthropic_key_missing: true }, {
        platform,
        retrieval: CLAUDE_RETRIEVAL,
      });
      const rawNextStep = HEALTH_NEXT_STEP(seam.manifestPath);
      const expectedNextStep = renderCliCommands(rawNextStep, { platform });
      const rendererControl = platform === "win32"
        ? seam.manifestPath.includes("\\") && expectedNextStep !== rawNextStep
        : expectedNextStep === rawNextStep;
      check(`health ${platform} seam keeps configured Claude answers and the reconnect step`,
        rendererControl && seam.failure === null && seam.logged.some((line) =>
          line.includes("authenticated inventory confirmed")) && seam.logged.some((line) =>
          line.includes("Answer setup: Opus answers, Sonnet checks")) && seam.logged.some((line) =>
          line.includes(HEALTH_KEY_MISSING)) && seam.logged.some((line) =>
          line.includes(expectedNextStep)) && seam.logged.every((line) =>
          !line.includes("Answer setup: built-in Cloudflare model")),
        JSON.stringify({
          platform,
          manifestPath: seam.manifestPath,
          rendererControl,
          failure: seam.failure?.message,
          logged: seam.logged,
        }));
    }
  }

  const invalidDocuments = runScenario("health-documents-invalid", "health", { adminKey: true });
  check("health rejects a 200 that is not a real documents inventory",
    invalidDocuments.code === 1 && /did not return JSON.*authenticated access was not proven/is.test(invalidDocuments.output),
    invalidDocuments.output);

  const healthy = runScenario("health-ok", "health", { adminKey: true });
  check("health still succeeds after authenticated documents are proven",
    healthy.code === 0 && /documents endpoint 200/.test(healthy.output) &&
      /vector index is query-ready/.test(healthy.output), healthy.output);
  check("CONTROL: a healthy run prints the green documents line the missing-key and unavailable guards refuse",
    GREEN_DOCUMENTS_LINE.test(healthy.output), healthy.output);

  const providerFallback = runScenario("health-answer-provider-fallback", "health", { adminKey: true });
  const providerFallbackNextStep = renderCliCommands(HEALTH_NEXT_STEP(providerFallback.manifestPath));
  check("health warns when configured Claude answers are paused for a missing key",
    providerFallback.code === 0 &&
      providerFallback.output.includes(HEALTH_KEY_MISSING) &&
      providerFallback.output.includes(providerFallbackNextStep) &&
      /Answer setup: Opus answers, Sonnet checks/i.test(providerFallback.output) &&
      !/Answer setup: built-in Cloudflare model/i.test(providerFallback.output) &&
      /vector index is query-ready/.test(providerFallback.output),
    providerFallback.output);

  const timeoutThenHealthy = runScenario("health-documents-timeout-once", "health", { adminKey: true });
  check("health retries one retryable documents transport timeout and then verifies normally",
    timeoutThenHealthy.code === 0 && /still checking once more/i.test(timeoutThenHealthy.output) &&
      /documents endpoint 200/.test(timeoutThenHealthy.output) &&
      /vector index is query-ready/.test(timeoutThenHealthy.output),
    timeoutThenHealthy.output);

  const twoTimeouts = runScenario("health-documents-timeout-twice", "health", { adminKey: true });
  check("health stops after one documents transport retry",
    twoTimeouts.code === 1 && /still checking once more/i.test(twoTimeouts.output) &&
      /private readiness check timed out after 60s/i.test(twoTimeouts.output) &&
      !/documents endpoint 200|vector index is query-ready/i.test(twoTimeouts.output),
    twoTimeouts.output);

  const nonretryable = runScenario("health-documents-nonretryable-then-healthy", "health", { adminKey: true });
  check("health does not retry a nonretryable documents transport failure",
    nonretryable.code === 1 && /fixture permanent transport refusal/i.test(nonretryable.output) &&
      !/still checking once more|documents endpoint 200|vector index is query-ready/i.test(nonretryable.output),
    nonretryable.output);

  const httpFailure = runScenario("health-documents-http-then-healthy", "health", { adminKey: true });
  check("health does not retry an HTTP documents failure",
    httpFailure.code === 1 && /Brain is up but couldn't check its documents just now/i.test(httpFailure.output) &&
      !/still checking once more|documents endpoint 200|vector index is query-ready/i.test(httpFailure.output),
    httpFailure.output);

  const incompletePublic = runScenario("health-public-incomplete", "health", { adminKey: true });
  check("health rejects a 200 public response that cannot prove an exact Worker state",
    incompletePublic.code === 1 && /did not return one exact Worker version and writer state/i.test(incompletePublic.output) &&
      !/documents endpoint 200/.test(incompletePublic.output), incompletePublic.output);

  const versionlessDocuments = runScenario("health-documents-version-missing", "health", { adminKey: true });
  check("health rejects authenticated readiness that carries no Worker version",
    versionlessDocuments.code === 1 && /could not prove its Worker version/i.test(versionlessDocuments.output) &&
      !/vector index is query-ready/.test(versionlessDocuments.output),
    versionlessDocuments.output);

  for (const scenario of ["health-backlog-error", "health-backlog-missing", "health-backlog-malformed"]) {
    const invalidBacklog = runScenario(scenario, "health", { adminKey: true });
    check(`${scenario} exits nonzero instead of claiming semantic indexing is healthy`,
      invalidBacklog.code === 1 && /could not prove a valid D1 vector backlog/is.test(invalidBacklog.output) &&
        !/vector index is query-ready/.test(invalidBacklog.output), invalidBacklog.output);
  }

  const preSummaryQueued = runScenario("health-pre-summary-queued", "health", { adminKey: true });
  check("a pre-summary Worker's exact backlog is read, not refused as invalid",
    preSummaryQueued.code === 1 &&
      !/could not prove a valid D1 vector backlog/i.test(preSummaryQueued.output) &&
      /84,075 vector operation\(s\) are not query-visible yet \(200 accepted by Vectorize\)/
        .test(preSummaryQueued.output) &&
      /older Worker.*exact count/is.test(preSummaryQueued.output) &&
      !/10,000\+|over 10,000/i.test(preSummaryQueued.output) &&
      !/vector index is query-ready/.test(preSummaryQueued.output),
    preSummaryQueued.output);

  const preSummaryEmpty = runScenario("health-pre-summary-empty", "health", { adminKey: true });
  check("a pre-summary Worker's exact zero backlog is healthy and ready",
    preSummaryEmpty.code === 0 && /vector index is query-ready/.test(preSummaryEmpty.output) &&
      !/could not prove a valid D1 vector backlog/i.test(preSummaryEmpty.output),
    preSummaryEmpty.output);

  for (const scenario of Object.keys(PARTIAL_BOUNDED_BACKLOGS)) {
    const partial = runScenario(scenario, "health", { adminKey: true });
    check(`${scenario} still refuses as an invalid D1 vector backlog`,
      partial.code === 1 && /could not prove a valid D1 vector backlog/i.test(partial.output) &&
        !/vector index is query-ready|84,075/.test(partial.output),
      partial.output);
  }

  const missingOldest = runScenario("health-backlog-oldest-missing", "health", { adminKey: true });
  check("health rejects queued work whose age cannot be proven",
    missingOldest.code === 1 && /without a valid oldest timestamp/is.test(missingOldest.output),
    missingOldest.output);

  const oldQueue = runScenario("health-backlog-old", "health", { adminKey: true });
  check("an old active queue stays non-green without being called stalled from one snapshot",
    oldQueue.code === 1 && /over 10,000 pieces are still processing.*oldest queued/is.test(oldQueue.output) &&
      /Age alone does not prove a stall.*one snapshot cannot tell/is.test(oldQueue.output) &&
      !/vector operation\(s\) are stalled/i.test(oldQueue.output) &&
      !/vector index is caught up/.test(oldQueue.output), oldQueue.output);
  check("a falling pending count is explicitly working, not a reason to start an update",
    /pending count is falling between checks, indexing is.*working/is.test(oldQueue.output) &&
      oldQueue.output.includes(renderCliCommands(
        "Do not start `brain update` merely to accelerate a healthy active-mode queue;"
      )),
    oldQueue.output);

  const processing = runScenario("health-vector-processing", "health", { adminKey: true });
  check("health cannot green an accepted mutation before query visibility",
    processing.code === 1 && /not query-visible yet.*accepted by Vectorize/is.test(processing.output) &&
      !/vector index is query-ready/.test(processing.output),
    processing.output);

  const settling = runScenario("health-vector-settling-empty-queue", "health", { adminKey: true });
  check("an active empty queue reaches the query-visibility decision without prescribing drain",
    settling.code === 1 && /accepted work that is not query-visible yet/.test(settling.output) &&
      /Leave the Brain alone/.test(settling.output) &&
      !settling.output.includes(renderCliCommands("brain drain")), settling.output);

  // A manual drain takes the same lease the scheduled drain holds, so the two
  // exclude each other rather than adding up, and the manual runner is slower.
  // Health used to hand an old-queue operator that exact command. Assert it never
  // INSTRUCTS one again, and that the snapshot says what it cannot prove, rather than merely
  // never naming the command.
  // The warning names a command, and on Windows the CLI renders that command as a
  // runnable invocation rather than the bare word. Build the expectation through
  // the product's own renderer, or this assertion passes on macOS and fails on the
  // one platform the warning exists for.
  check("health never instructs a manual drain, and warns against it for an old queue",
    !/(Clear it now with|Finish and confirm visibility with|Re-run `brain drain)/i
        .test(oldQueue.output + processing.output) &&
      oldQueue.output.includes(renderCliCommands("Do NOT run `brain drain`")),
    oldQueue.output + processing.output);

  const countMismatch = runScenario("health-vector-count-mismatch", "health", { adminKey: true });
  check("health rejects an empty queue when Vectorize is still missing vectors",
    countMismatch.code === 1 && /Vectorize holds 0 vector\(s\), but D1 requires 10/is.test(countMismatch.output) &&
      countMismatch.output.includes(renderCliCommands("brain diagnose <manifest>")) &&
      countMismatch.output.includes(renderCliCommands("brain reindex <manifest> --yes")),
    countMismatch.output);

  const pausedCountMismatch = runScenario("health-paused-vector-count-mismatch", "health", { adminKey: true });
  check("ordinary health cannot pass a same-generation paused brain",
    pausedCountMismatch.code === 1 &&
      /paused for an update.*ordinary health cannot pass/is.test(pausedCountMismatch.output) &&
      pausedCountMismatch.output.includes(renderCliCommands("brain update <manifest>")) &&
      !pausedCountMismatch.output.includes(renderCliCommands("brain reindex <manifest> --yes")),
    pausedCountMismatch.output);

  const pausedReady = runScenario("health-paused-ready", "health", { adminKey: true });
  check("a query-ready receipt cannot turn a paused brain green",
    pausedReady.code === 1 && /paused for an update.*ordinary health cannot pass/is.test(pausedReady.output) &&
      !/vector index is query-ready/.test(pausedReady.output), pausedReady.output);

  const mixedGeneration = runScenario("health-mixed-generation-vector-count-mismatch", "health", { adminKey: true });
  check("health refuses to splice an active public receipt with paused authenticated readiness",
    mixedGeneration.code === 1 &&
      /did not match the public Worker's version and writer mode/is.test(mixedGeneration.output) &&
      !mixedGeneration.output.includes(renderCliCommands("brain reindex <manifest> --yes")) &&
      !mixedGeneration.output.includes(renderCliCommands("brain drain <manifest>")),
    mixedGeneration.output);

  const mixedReady = runScenario("health-mixed-generation-ready", "health", { adminKey: true });
  check("two individually healthy generations cannot produce a false-green readiness result",
    mixedReady.code === 1 && /did not match the public Worker's version and writer mode/is.test(mixedReady.output) &&
      !/vector index is query-ready/.test(mixedReady.output), mixedReady.output);

  const unboundMode = runScenario("health-documents-mode-missing", "health", { adminKey: true });
  check("health refuses recovery commands when readiness carries no same-generation writer mode",
    unboundMode.code === 1 && /could not prove its vector writer mode/i.test(unboundMode.output) &&
      !unboundMode.output.includes(renderCliCommands("brain reindex <manifest> --yes")) &&
      !unboundMode.output.includes(renderCliCommands("brain drain <manifest>")),
    unboundMode.output);

  const countExcess = runScenario("health-vector-count-excess", "health", { adminKey: true });
  check("health does not claim reindex alone can remove provider-only excess vectors",
    countExcess.code === 1 && /Vectorize holds 13 vector\(s\), but D1 requires 10/is.test(countExcess.output) &&
      /provider-only excess vectors.*reindex cannot enumerate or remove/is.test(countExcess.output) &&
      /supervised recovery.*recreate\/rebind a clean/is.test(countExcess.output),
    countExcess.output);

  const mismatch = runScenario("health-backend-mismatch", "health", { adminKey: true });
  check("health rejects a valid endpoint serving a backend different from the manifest",
    mismatch.code === 1 && /different storage backend than this manifest/is.test(mismatch.output),
    mismatch.output);

  const caseBypass = runScenario("health-backend-case-bypass", "health", { adminKey: true });
  check("backend normalization cannot turn a malformed D1 identity into readiness",
    caseBypass.code === 1 && /did not report the exact D1 backend label/is.test(caseBypass.output),
    caseBypass.output);

  const unknownBackend = runScenario("health-backend-unknown", "health", { adminKey: true });
  check("health rejects an unsupported backend instead of treating authentication as readiness",
    unknownBackend.code === 1 && /unsupported storage backend/is.test(unknownBackend.output),
    unknownBackend.output);

  const defaultMismatch = runScenario("health-default-backend-mismatch", "health", { adminKey: true });
  check("an omitted manifest storage field still expects the standard D1 backend",
    defaultMismatch.code === 1 && /different storage backend than this manifest/is.test(defaultMismatch.output),
    defaultMismatch.output);

  const d1Down = runScenario("verify-d1-unreachable", "verify", { cloudflareToken: true });
  check("verify exits nonzero when required D1 is unreachable",
    d1Down.code === 1 && /D1 is not reachable.*required database cannot be verified/is.test(d1Down.output),
    d1Down.output);
  check("unreachable D1 is never downgraded to a warning",
    !warningLine(String.raw`D1 (?:is )?not reachable`).test(d1Down.output), d1Down.output);

  const noR2 = runScenario("verify-no-r2", "verify", { cloudflareToken: true });
  check("verify does not probe R2 for a manifest that has no bucket",
    noR2.code === 0 && !/R2 is not ready/.test(noR2.output) &&
      /does not use R2 file storage/.test(noR2.output),
    noR2.output);

  const optionalWarnings = runScenario("verify-optional-warnings", "verify", { cloudflareToken: true });
  check("optional R2 and Vectorize access remain warnings with the ordinary owner path",
    optionalWarnings.code === 0 && /R2 is not ready/.test(optionalWarnings.output) &&
      /Provision can use browser sign-in as a temporary fallback/.test(optionalWarnings.output) &&
      /D1 is reachable/.test(optionalWarnings.output) && /Workers is reachable/.test(optionalWarnings.output),
    optionalWarnings.output);
  check("CONTROL: an optional R2 problem prints the warning mark the D1 downgrade guard refuses",
    warningLine("R2 is not ready").test(optionalWarnings.output), optionalWarnings.output);

  const outputs = [
    missingKey, documentsDown, invalidDocuments, healthy,
    timeoutThenHealthy, twoTimeouts, nonretryable, httpFailure,
    d1Down, optionalWarnings,
  ]
    .map((result) => result.output).join("\n");
  check("fixtures never expose even their inert credential labels",
    !outputs.includes(FIXTURE_ADMIN) && !outputs.includes(FIXTURE_TOKEN), outputs);

  console.log(fail ? `\n${fail} FAILURES` : `\nhealth/verify exits: all ${ran} tests passed`);
  if (fail) process.exit(1);
}
