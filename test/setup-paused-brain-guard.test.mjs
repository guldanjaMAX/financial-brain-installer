/**
 * A BRAIN PAUSED MID-UPGRADE MUST NOT BE HANDED TO `brain setup`.
 *
 * `probeExistingWorkerHealth` answers one question: is this a FINISHED brain on
 * the current writer protocol? It returns null for anything else, and a brain
 * whose vector drain is `paused-for-upgrade` is "anything else". Setup read
 * that null as "an older Worker that needs the compatibility cutover" and ran
 * the cutover again: pause, migrate, redeploy. On a brain that was already
 * paused because an earlier update stopped half way, that is the same wrong
 * move that took a working install off documents once already.
 *
 * So setup has to read the live drain mode for itself, and refuse. The refusal
 * names `brain update`, and it must not send anyone back to setup or to drain,
 * because neither can finish an upgrade and both make the pause worse.
 *
 * EVERY HEALTH BODY HERE COMES FROM THE REAL WORKER. The first attempt at this
 * guard passed thirteen checks and never fired in the field, because its
 * fixture hand-wrote `ok: true` into a paused body. The Worker sets `ok:
 * !paused` (worker/src/index.js), so a genuinely paused brain answers 200 with
 * `ok: false`, the shared body reader rejected it as unreadable, and the drain
 * probe saw null. A fixture that a human types can disagree with the product;
 * one the product serves cannot. cmdSetup is driven below through the REAL
 * probes with only the socket replaced.
 *
 * The last section is the message an operator meets FIRST in that state. When
 * Cloudflare access cannot be established, the AUTH_REQUIRED failure must name
 * `brain update` and the explicit non-interactive consent flag, never setup or
 * a persistent customer environment-variable workaround.
 */
import "./helpers/credential-helper-guard.cjs";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as brain from "../brain.mjs";
import worker from "../worker/src/index.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PRODUCT_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const ACCOUNT_ID = "3c9a71b0e4d5426f8a1b7c0d9e2f3a4b";
const DOMAIN = "riverbend-brain.owner-subdomain.workers.dev";

let fail = 0, ran = 0;
const check = (name, condition, detail = "") => {
  ran++;
  console.log((condition ? "PASS  " : "FAIL  ") + name + (condition ? "" : "  " + String(detail).slice(0, 400)));
  if (!condition) fail++;
};

const priorLog = console.log;
const quiet = async (task) => {
  console.log = () => {};
  try { return await task(); } finally { console.log = priorLog; }
};

/** A finished install's manifest: this release's template with the live ids filled in. */
function installedManifest() {
  const m = brain.buildSetupManifest({
    display: "Riverbend Studio",
    slug: "riverbend",
    accountId: ACCOUNT_ID,
  });
  m.brain.domain = DOMAIN;
  m.infrastructure.cloudflare.d1_database_id = "8f2b1c4d-5e6a-4b7c-9d0e-1f2a3b4c5d6e";
  m.infrastructure.cloudflare.vectorize_index = "riverbend-brain";
  m.infrastructure.cloudflare.kv_namespace_id = "0123456789abcdef0123456789abcdef";
  return m;
}

/** The Worker's own env for each drain mode. Nothing here is written by hand. */
const workerEnv = (drainMode) => ({
  BRAIN_NAME: "riverbend",
  BRAIN_VERSION: PRODUCT_VERSION,
  ...(drainMode === "paused-for-upgrade" ? { VECTOR_DRAIN_MODE: "paused-for-upgrade" } : {}),
});

/** The transport the probes get: the REAL Worker answering /health, unedited. */
const liveHealth = (drainMode) => async () =>
  worker.fetch(new Request(`https://${DOMAIN}/health`), workerEnv(drainMode), { waitUntil() {} });

const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), "setup-paused-guard-")));
try {
  const manifestPath = join(sandbox, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify(installedManifest(), null, 2) + "\n");
  const installedManifestOptions = { home: sandbox, stateDirectory: join(sandbox, "installed-state") };

  /* ------------------------------------------------------------------------
   * 0. what a paused brain ACTUALLY serves
   *
   * Pinned first, because the previous fix was built on a body the product
   * never produces. If this section ever fails, every probe below is testing
   * fiction.
   * --------------------------------------------------------------------- */

  const pausedResponse = await liveHealth("paused-for-upgrade")();
  const pausedBody = JSON.parse(await pausedResponse.text());
  check("a paused brain answers /health with HTTP 200 so probes can still reach it",
    pausedResponse.status === 200, String(pausedResponse.status));
  check("and reports ok:false, because it cannot do its job while paused",
    pausedBody.ok === false, JSON.stringify(pausedBody));
  check("and names the pause in vector_drain_mode, with documents refused",
    pausedBody.status === "paused-for-upgrade" &&
      pausedBody.vector_drain_mode === "paused-for-upgrade" &&
      pausedBody.accepting_documents === false,
    JSON.stringify(pausedBody));

  const activeBody = JSON.parse(await (await liveHealth("active")()).text());
  check("a live brain reports ok:true and an active drain",
    activeBody.ok === true && activeBody.vector_drain_mode === "active",
    JSON.stringify(activeBody));

  /* ------------------------------------------------------------------------
   * 1. setup can SEE a pause at all
   * --------------------------------------------------------------------- */

  check("the installer exports a probe for the live vector drain mode",
    typeof brain.probeExistingWorkerDrainMode === "function",
    typeof brain.probeExistingWorkerDrainMode);

  const readDrainMode = async (drainMode) =>
    typeof brain.probeExistingWorkerDrainMode === "function"
      ? brain.probeExistingWorkerDrainMode(manifestPath, { http: liveHealth(drainMode) })
      : "<no probe>";

  const pausedMode = await readDrainMode("paused-for-upgrade");
  check("it reads paused-for-upgrade off a paused brain's own /health body",
    pausedMode === "paused-for-upgrade", JSON.stringify(pausedMode));

  const activeMode = await readDrainMode("active");
  check("and reads active off a live one", activeMode === "active", JSON.stringify(activeMode));

  // Why a second probe exists at all: the finished-brain probe cannot answer
  // this, by design, and that blindness is what let the guard never fire.
  const pausedAsFinished = await brain.probeExistingWorkerHealth(manifestPath, {
    http: liveHealth("paused-for-upgrade"),
  });
  check("the finished-brain probe still declines to call a paused brain finished",
    pausedAsFinished === null, JSON.stringify(pausedAsFinished));

  const activeAsFinished = await brain.probeExistingWorkerHealth(manifestPath, {
    http: liveHealth("active"),
  });
  check("and it still recognises a live brain as finished, off the same real body",
    activeAsFinished !== null && activeAsFinished.version === PRODUCT_VERSION &&
      activeAsFinished.acceptingDocuments === true,
    JSON.stringify(activeAsFinished));

  // A body that is unreadable for any OTHER reason is still no verdict: the
  // ok gate moved into the finished-brain probe, it did not disappear.
  const notOkActive = await brain.probeExistingWorkerHealth(manifestPath, {
    http: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        ok: false, version: PRODUCT_VERSION,
        vector_writer_protocol: "lease-v1", vector_drain_mode: "active", accepting_documents: true,
      }),
    }),
  });
  check("a brain that reports itself not ok is never called finished, whatever its drain says",
    notOkActive === null, JSON.stringify(notOkActive));

  let storageSchemaReads = 0, storageSourceReads = 0, storageFlagReads = 0, storageCauseReads = 0;
  const storageUnavailableHealth = async () => worker.fetch(
    new Request(`https://${DOMAIN}/health`),
    {
      ...workerEnv("active"),
      STORAGE: "d1",
      DB: {
        prepare(sql) {
          if (/install_state/.test(sql)) {
            storageSchemaReads++;
            return { first: async () => { throw new Error("fixture schema unavailable"); } };
          }
          // Public health also reads the bank and answer-check flags (0.4.30).
          // They fail like the rest of an unreadable database and are counted
          // apart from the source-registry decision point.
          if (/FROM bank_feed_items|FROM llm_call_log/.test(sql)) {
            storageFlagReads++;
            const unavailable = async () => { throw new Error("fixture health flag unavailable"); };
            return { bind() { return this; }, all: unavailable, first: unavailable };
          }
          // So are the last daily run, with whether one is planned, and the open
          // bank balance difference (0.4.45).
          if (/^SELECT at AS observed_at,detail,EXISTS\(SELECT 1 FROM sources[^;]+\) AS scheduled\s+FROM source_events|FROM bank_balance_checks/.test(sql)) {
            storageCauseReads++;
            return { bind() { return this; }, first: async () => { throw new Error("fixture health cause unavailable"); } };
          }
          storageSourceReads++;
          return { all: async () => { throw new Error("fixture source registry unavailable"); } };
        },
      },
    },
    { waitUntil() {} },
  );
  const storageBody = JSON.parse(await (await storageUnavailableHealth()).text());
  check("an active Worker names an unreadable D1 without changing its pause fields",
    storageBody.ok === false && storageBody.status === "storage-unavailable" &&
      storageBody.vector_drain_mode === "active" && storageBody.accepting_documents === true,
    JSON.stringify(storageBody));
  check("the storage-unavailable health arm reached both D1 decision points",
    storageSchemaReads === 1 && storageSourceReads === 1,
    JSON.stringify({ storageSchemaReads, storageSourceReads }));
  check("the storage-unavailable health arm reads each public flag once and reports both unknown",
    storageFlagReads === 2 && storageBody.bank === "unknown" && storageBody.answers === "unknown",
    JSON.stringify({ storageFlagReads, bank: storageBody.bank, answers: storageBody.answers }));
  check("the storage-unavailable health arm reads each health cause once and claims no daily result",
    storageCauseReads === 2 && storageBody.daily_last_result === "unknown" && storageBody.daily_last_run_age_h === null && storageBody.daily_missed === null,
    JSON.stringify({ storageCauseReads, daily: storageBody.daily_last_result, age: storageBody.daily_last_run_age_h, missed: storageBody.daily_missed }));

  const storageAsFinished = await brain.probeExistingWorkerHealth(manifestPath, {
    http: storageUnavailableHealth,
  });
  check("the existing-Worker probe preserves the database failure for setup",
    storageAsFinished?.storageUnavailable === true && storageAsFinished.version === PRODUCT_VERSION,
    JSON.stringify(storageAsFinished));

  let storageHealthFailure = null;
  try {
    await quiet(() => brain.cmdHealth(manifestPath, { request: storageUnavailableHealth }));
  } catch (error) { storageHealthFailure = error; }
  const storageHealthMessage = String(storageHealthFailure?.message || "");
  check("the health command names the database instead of falsely blaming deployment",
    storageHealthFailure?.constructor?.name === "Fatal" && /database/i.test(storageHealthMessage) &&
      !/deploy is not live|previous build|not being replaced/i.test(storageHealthMessage),
    storageHealthMessage || "no refusal");

  /* ------------------------------------------------------------------------
   * 2. setup REFUSES a paused brain, driven through the REAL probes
   * --------------------------------------------------------------------- */

  let googleReads = 0;
  const googleEffects = [];
  const unexpectedGoogle = effect => () => {
    googleEffects.push(effect);
    throw new Error("paused setup fixture must only inspect its injected Google record");
  };
  const setupOptions = (overrides, touched) => ({
    googleConnectOptions: {
      env: {},
      loadGoogleTokens: () => {
        googleReads++;
        return { google: { client_id: "fixture.apps.googleusercontent.com" } };
      },
      saveGoogleTokens: unexpectedGoogle("save"),
      authorizeGoogle: unexpectedGoogle("authorize"),
      fetchConnectedAccountEmail: unexpectedGoogle("identify"),
    },
    flags: {},
    ask: async (_question, fallback) => fallback || "",
    doctorRunAll: async () => [],
    configureStandardAdminKeyStorage: () => ({ changed: false }),
    prepareSetupAdminKey: async () => ({ source: "durable", value: "k".repeat(48), plan: { backend: "file" } }),
    setupWorkerScriptExists: async () => true,
    ensureSetupDrainSchedule: async () => {},
    captureSetupD1Bookmark: async () => { touched.push("bookmark"); return "never"; },
    waitForVectorDrainQuiescence: async () => { touched.push("wait"); },
    cmdVerify: async () => { touched.push("verify"); },
    cmdProvision: async () => { touched.push("provision"); },
    cmdMigrate: async () => { touched.push("migrate"); },
    cmdDeploy: async () => { touched.push("deploy"); },
    cmdSecrets: async () => { touched.push("secrets"); },
    cmdDrain: async () => { touched.push("drain"); },
    cmdHealth: async () => { touched.push("health"); },
    wireAgents: async () => { touched.push("wire"); return { wired: [], failures: [], skipped: [] }; },
    backlogCount: async () => 0,
    installedManifestOptions,
    ...overrides,
  });

  /** Setup's own probes, unmodified, with only the network replaced. */
  const realProbes = (drainMode) => ({
    probeExistingWorkerHealth: (pinned) =>
      brain.probeExistingWorkerHealth(pinned, { http: liveHealth(drainMode) }),
    probeExistingWorkerDrainMode: (pinned) =>
      brain.probeExistingWorkerDrainMode(pinned, { http: liveHealth(drainMode) }),
  });

  const pausedTouched = [];
  let refusal = null;
  try {
    await quiet(() => brain.cmdSetup(manifestPath,
      setupOptions(realProbes("paused-for-upgrade"), pausedTouched)));
  } catch (error) { refusal = error; }
  const refusalMessage = String(refusal?.message || "");

  check("setup REFUSES a brain that is paused for an upgrade, and exits nonzero",
    refusal !== null && refusal.constructor?.name === "Fatal" && /paused/i.test(refusalMessage),
    refusalMessage || "no refusal");
  check("the refusal names `brain update` as the command that finishes the upgrade",
    /brain update/.test(refusalMessage), refusalMessage);
  check("the refusal never sends the operator back to setup or drain",
    !/(?:^|\s)(?:re-?run|run|try|use)\s+`?brain\s+(?:setup|drain)/i.test(refusalMessage) &&
      /do not run/i.test(refusalMessage),
    refusalMessage);
  check("setup stops at the check: only the read-only stages ran, nothing destructive",
    JSON.stringify(pausedTouched) === JSON.stringify(["verify", "provision"]),
    JSON.stringify(pausedTouched));

  const storageTouched = [];
  let storageRefusal = null, storageDrainProbeCalls = 0;
  try {
    await quiet(() => brain.cmdSetup(manifestPath, setupOptions({
      probeExistingWorkerHealth: (pinned) =>
        brain.probeExistingWorkerHealth(pinned, { http: storageUnavailableHealth }),
      probeExistingWorkerDrainMode: async () => {
        storageDrainProbeCalls++;
        return "active";
      },
    }, storageTouched)));
  } catch (error) { storageRefusal = error; }
  const storageRefusalMessage = String(storageRefusal?.message || "");
  check("setup refuses an existing lease-v1 Worker whose database cannot be read",
    storageRefusal?.constructor?.name === "Fatal" && /database/i.test(storageRefusalMessage),
    storageRefusalMessage || "no refusal");
  check("the storage refusal does not claim that the deploy is absent or stale",
    !/deploy is not live|previous build|not being replaced/i.test(storageRefusalMessage),
    storageRefusalMessage);
  check("setup makes no cutover call after the storage-unavailable decision",
    JSON.stringify(storageTouched) === JSON.stringify(["verify", "provision"]) && storageDrainProbeCalls === 0,
    JSON.stringify({ storageTouched, storageDrainProbeCalls }));

  /* ------------------------------------------------------------------------
   * 3. unknown health after a denied subdomain read never authorizes a pause
   * --------------------------------------------------------------------- */

  check("the installer exports the read-only existing-Worker address probe",
    typeof brain.resolveExistingWorkerProbeDomain === "function",
    typeof brain.resolveExistingWorkerProbeDomain);

  if (typeof brain.resolveExistingWorkerProbeDomain === "function") {
    const domainless = installedManifest();
    delete domainless.brain.domain;
    writeFileSync(manifestPath, JSON.stringify(domainless, null, 2) + "\n");

    const deniedTouched = [];
    let deniedError = null;
    const deniedRead = new Error("fixture account subdomain read denied");
    deniedRead.namedProfileSessionRejected = true;
    try {
      await quiet(() => brain.cmdSetup(manifestPath, setupOptions({
        setupWorkerScriptExists: async () => {
          deniedTouched.push("inventory");
          return true;
        },
        resolveExistingWorkerProbeDomain: (pinned) =>
          brain.resolveExistingWorkerProbeDomain(pinned, {
            resolveAccount: async () => ({ id: ACCOUNT_ID }),
            cf: async () => {
              deniedTouched.push("subdomain probe");
              throw deniedRead;
            },
          }),
      }, deniedTouched)));
    } catch (error) {
      deniedError = error;
    }
    const deniedMessage = String(deniedError?.message || "");
    const expectedDeniedMessage =
      "setup found an existing Worker, but could not determine whether it is active or paused because the exact " +
      "account subdomain read was denied. Nothing was changed.\n" +
      "      Sign in again through the browser when prompted, then rerun the same command.\n" +
      "      Do not start a paused deployment or change the Workers subdomain setting while this Worker's health is unknown.";
    check("a denied subdomain read returns the complete owner-facing sign-in refusal",
      deniedMessage === expectedDeniedMessage, deniedMessage);
    check("the denied case reaches inventory and the address probe, then makes zero pause calls",
      JSON.stringify(deniedTouched) === JSON.stringify([
        "verify", "provision", "inventory", "subdomain probe",
      ]), JSON.stringify(deniedTouched));

    check("refused setup decisions stop before the injected Google storage read", googleReads === 0);
    const readableTouched = [];
    let readableError = null;
    try {
      await quiet(() => brain.cmdSetup(manifestPath, setupOptions({
        setupWorkerScriptExists: async () => {
          readableTouched.push("inventory");
          return true;
        },
        resolveExistingWorkerProbeDomain: (pinned) =>
          brain.resolveExistingWorkerProbeDomain(pinned, {
            resolveAccount: async () => ({ id: ACCOUNT_ID }),
            cf: async () => {
              readableTouched.push("subdomain probe");
              return { subdomain: "owner-subdomain" };
            },
          }),
        probeExistingWorkerHealth: (pinned, { domain } = {}) => {
          readableTouched.push(`health probe:${domain}`);
          return brain.probeExistingWorkerHealth(pinned, { domain, http: liveHealth("active") });
        },
        probeExistingWorkerDrainMode: async () => {
          readableTouched.push("drain-mode probe");
          return "should-not-run";
        },
      }, readableTouched)));
    } catch (error) {
      readableError = error;
    }
    check("control: a readable subdomain lets the healthy Worker continue without a cutover",
      readableError === null && JSON.stringify(readableTouched) === JSON.stringify([
        "verify", "provision", "inventory", "subdomain probe", `health probe:${DOMAIN}`,
        "secrets", "drain", "health", "wire",
      ]), String(readableError?.message || JSON.stringify(readableTouched)));

    check("the readable control reaches the injected Google storage decision once", googleReads === 1);
    writeFileSync(manifestPath, JSON.stringify(installedManifest(), null, 2) + "\n");
  }

  /* ------------------------------------------------------------------------
   * 4. an ACTIVE brain takes the unchanged path
   * --------------------------------------------------------------------- */

  const activeTouched = [];
  let drainModeConsulted = false;
  let activeError = null;
  try {
    await quiet(() => brain.cmdSetup(manifestPath, setupOptions({
      ...realProbes("active"),
      probeExistingWorkerDrainMode: (pinned) => {
        drainModeConsulted = true;
        return brain.probeExistingWorkerDrainMode(pinned, { http: liveHealth("active") });
      },
    }, activeTouched)));
  } catch (error) { activeError = error; }
  check("a live brain on this release still finishes setup, unchanged",
    activeError === null &&
      JSON.stringify(activeTouched) === JSON.stringify(["verify", "provision", "secrets", "drain", "health", "wire"]),
    String(activeError?.message || JSON.stringify(activeTouched)));
  check("and the pause probe is not even asked once the brain answers as finished",
    drainModeConsulted === false, String(drainModeConsulted));
  check("both successful setup controls reach Google storage without connection effects",
    googleReads === 2 && googleEffects.length === 0);

  /* ------------------------------------------------------------------------
   * 5. the AUTH_REQUIRED copy points at update, and at explicit consent
   * --------------------------------------------------------------------- */

  for (const platform of new Set([process.platform, "win32", "darwin", "linux"])) {
    let authFailure = null, tokenCalls = 0, actionCalls = 0;
    const action = async () => { actionCalls++; return "authorized-control"; };
    try {
      await quiet(() => brain.withCloudflareControlCredential(action, {
        platform,
        withToken: async () => { tokenCalls++; throw new Error("fixture: no Cloudflare credential in this shell"); },
      }));
    } catch (error) { authFailure = error; }
    const authMessage = brain.renderCliCommands(String(authFailure?.message || ""), { platform });
    const shown = (text) => brain.renderCliCommands(text, { platform });

    check(`${platform}: missing access reaches the credential decision without running the action`,
      tokenCalls === 1 && actionCalls === 0);
    check(`${platform}: the no-credential failure is still classified AUTH_REQUIRED`,
      authFailure?.code === "AUTH_REQUIRED", JSON.stringify({ code: authFailure?.code }));
    check(`${platform}: AUTH_REQUIRED never offers setup as the way out`,
      !authMessage.includes(shown("brain setup")), authMessage);
    check(`${platform}: AUTH_REQUIRED names the supported update command and sign-in route`,
      authMessage.includes(shown(platform === "win32"
        ? "brain update <manifest> --adopt-cloudflare-profile" : "brain update <manifest>")) &&
        (platform === "win32" ? /Claude should follow the update page's Windows sign-in guidance/i : /interactive terminal/i).test(authMessage),
      authMessage);
    check(`${platform}: it names explicit consent without an environment bypass`,
      /--adopt-cloudflare-profile/.test(authMessage) &&
        !/BRAIN_ADOPT_CLOUDFLARE_PROFILE=1/.test(authMessage), authMessage);
    check(`${platform}: consent is described as the owner's, not something to assume`,
      /approv/i.test(authMessage), authMessage);
    if (platform === "win32") {
      check("Windows gives one adoption command and no token-entry or setup route",
        authMessage.split(shown("brain update <manifest> --adopt-cloudflare-profile")).length === 2 &&
          /will not ask you to type a key/.test(authMessage) &&
          !/--browser-sign-in|--cloudflare-token|recovery.only hidden token entry|Stop here/i.test(authMessage), authMessage);
    }
    const control = await quiet(() => brain.withCloudflareControlCredential(action, {
      platform, withToken: async (run) => { tokenCalls++; return run(); },
    }));
    check(`${platform}: authorized control reaches the same decision and runs the action once`,
      control === "authorized-control" && tokenCalls === 2 && actionCalls === 1);
  }

  /* ------------------------------------------------------------------------
   * 6. doctor never sends a stuck brain to setup either
   * --------------------------------------------------------------------- */

  // Doctor is what an operator runs against a brain that is already stuck, and
  // it cannot tell a paused install from a fresh one. Its ordinary owner advice
  // must use browser sign-in and must never be the command that pauses it again.
  const doctorAdvice = readFileSync(join(ROOT, "doctor.mjs"), "utf8").split("\n")
    .filter((line) => /browser sign-in|supported Brain command in an interactive terminal/.test(line));
  check("doctor carries the ordinary owner browser-sign-in advice where an operator meets it",
    doctorAdvice.length >= 4, String(doctorAdvice.length));
  check("and not one line of it sends a stuck brain to `brain setup`",
    !doctorAdvice.some((line) => /brain setup/.test(line)),
    doctorAdvice.filter((line) => /brain setup/.test(line)).join("\n"));
  check("the owner advice uses an interactive terminal and does not assign token creation",
    doctorAdvice.some((line) => /interactive terminal/.test(line)) &&
      !doctorAdvice.some((line) => /create.*token|API Tokens/.test(line)),
    doctorAdvice.join("\n"));
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(`\n${ran - fail}/${ran} checks passed`);
if (fail) process.exit(1);
