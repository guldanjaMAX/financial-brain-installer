import assert from "node:assert/strict";
import { renderCliCommands } from "../operations/cli-guidance.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  credentialScannerFingerprint,
  gmailRetryMessageIds,
  sourceCursorCanAdvance,
  sourceReceiptHasRemoteGap,
  validateBatchReceipt,
} from "../brain.mjs";
import { gmailRefusalReadyReceipt } from "./fixtures/gmail-refusal-receipt.mjs";
import {
  DEFAULT_QUERY,
  gmailLabelDecision,
  gmailPolicyFingerprint,
  gmailQuery,
  normalizeGmailSince,
} from "../connectors/gmail.mjs";
import { readAdminKeyFile } from "../operations/admin-key-file.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const CLI = join(ROOT, "brain.mjs");
const FIXTURE = pathToFileURL(join(HERE, "fixtures", "gmail-incremental-policy-fetch.mjs")).href;
const CURSOR_MUTANT = pathToFileURL(join(HERE, "fixtures", "gmail-cursor-old-behavior-mutant.mjs")).href;
const GREEN_MUTANT = pathToFileURL(join(HERE, "fixtures", "gmail-green-old-behavior-mutant.mjs")).href;
const SYNTHETIC_OPENAI_KEY = `sk-proj-${"A7".repeat(16)}`;
const SYNTHETIC_ADMIN_KEY = "01234567".repeat(8);
const massRefusalIds = Array.from({ length: 101 }, (_, i) => `mass-sensitive-${String(i + 1).padStart(3, "0")}`);
const dilutionOldIds = Array.from({ length: 100 }, (_, i) => `old-absent-${String(i + 1).padStart(3, "0")}`);
const strip = (value) => String(value || "").replace(/\x1b\[[0-9;]*m/g, "");
let ran = 0;
const approvalOf = output => [...output.matchAll(/--approve-removals ([0-9a-f]{64})/g)].at(-1)?.[1] || null;
const check = (name, condition, detail = "") => {
  ran++;
  assert.ok(condition, `${name}${detail ? `: ${detail}` : ""}`);
  console.log(`PASS  ${name}`);
};

function stateFor(mode) {
  const currentScannerFingerprint = credentialScannerFingerprint(true);
  const state = {
    version: 1,
    done: {},
    skipped: {},
    history_id: "history-prior",
    credential_scanner_fingerprint: currentScannerFingerprint,
    gmail_policy_fingerprint: gmailPolicyFingerprint({
      credentialScannerFingerprint: currentScannerFingerprint,
    }),
  };
  if (mode === "policy-change-sweep") {
    state.gmail_policy_fingerprint = "stale-gmail-policy";
  }
  if (["since-safe-sweep", "since-removal-review"].includes(mode)) {
    state.done = mode === "since-safe-sweep"
      ? { "gmail:since-oldest": "since-oldest-v1" }
      : {
          "gmail:since-older": "since-older-v1",
          "gmail:since-retained": "since-retained-v1",
        };
  }
  if (mode === "since-incremental") {
    state.done["gmail:since-incremental-older"] = "since-incremental-older-v1";
    state.gmail_policy_fingerprint = gmailPolicyFingerprint({
      credentialScannerFingerprint: currentScannerFingerprint,
      since: "2022-03-01",
    });
  }
  if (mode === "unclassified") {
    state.done["gmail:unclassified"] = "history-prior-message";
    state.removed = { "gmail:pending-removal": "2026-09-04T00:00:00.000Z" };
  }
  if (mode === "credential-refusal") {
    state.done["gmail:credential-refused"] = "credential-prior-v1";
  }
  if (["deleted", "readback-stale"].includes(mode)) {
    state.done["gmail:gone"] = "history-prior";
  }
  if (mode === "relabeled") {
    state.done["gmail:relabelled"] = "history-prior";
  }
  if (mode === "pending-restored") {
    state.done["gmail:pending-restored"] = "history-current";
    state.removed = { "gmail:pending-restored": "2026-09-04T00:00:00.000Z" };
  }
  if (mode === "pending-retained") {
    state.done["gmail:pending-retained"] = "pending-retained-v1";
    state.removed = { "gmail:pending-retained": "2026-09-04T00:00:00.000Z" };
  }
  if (mode === "pending-absent-unreadable") {
    state.done["gmail:pending-absent-unreadable"] = "pending-absent-unreadable-v1";
    state.removed = { "gmail:pending-absent-unreadable": "2026-09-04T00:00:00.000Z" };
  }
  if (mode === "pending-readback-failure") {
    state.done["gmail:pending-readback"] = "pending-readback-v1";
    state.removed = { "gmail:pending-readback": "2026-09-04T00:00:00.000Z" };
  }
  if (["sweep-query-evidence", "sweep-marker-missing"].includes(mode)) {
    delete state.history_id;
  }
  if (mode === "recoverable-worker-failure") delete state.history_id;
  if (mode === "refusal-only-sweep") delete state.history_id;
  if (mode === "resume-precondition-failure") {
    delete state.history_id;
    state.done = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`gmail:checkpoint-prior-${index + 1}`, `prior-v${index + 1}`]),
    );
    state.skipped = Object.fromEntries(
      Array.from({ length: 3 }, (_, index) => [`gmail:checkpoint-skip-${index + 1}`, "prior policy skip"]),
    );
  }
  if (mode === "incremental-precondition-failure") {
    state.done = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [`gmail:checkpoint-prior-${index + 1}`, `prior-v${index + 1}`]),
    );
    state.skipped = Object.fromEntries(
      Array.from({ length: 3 }, (_, index) => [`gmail:checkpoint-skip-${index + 1}`, "prior policy skip"]),
    );
  }
  if (["scanner-v5", "scanner-v5-omitted", "scanner-v5-retained-untracked", "scanner-v5-progress-missing", "scanner-v5-mass-refusal", "scanner-v5-dilution-guard"].includes(mode)) {
    state.done = mode === "scanner-v5-mass-refusal"
      ? Object.fromEntries(massRefusalIds.map((id) => [`gmail:${id}`, `mass-v1-${id}`]))
      : mode === "scanner-v5-dilution-guard"
        ? Object.fromEntries(dilutionOldIds.map((id) => [`gmail:${id}`, "history-prior"]))
      : {
          "gmail:migration-safe": "migration-safe-v1",
          ...(mode === "scanner-v5"
            ? { "gmail:migration-sensitive": "migration-sensitive-v1" }
            : mode === "scanner-v5-omitted"
              ? { "gmail:migration-omitted": "migration-omitted-v1" }
              : {}),
        };
    const priorScannerFingerprint = credentialScannerFingerprint(true, 4);
    state.credential_scanner_fingerprint = priorScannerFingerprint;
    state.gmail_policy_fingerprint = gmailPolicyFingerprint({
      credentialScannerFingerprint: priorScannerFingerprint,
    });
    state.credential_scanner_progress = {
      fingerprint: credentialScannerFingerprint(true, 4),
      accepted: { "gmail:migration-safe": "migration-safe-v1" },
    };
    if (mode === "scanner-v5-progress-missing") {
      state.credential_scanner_progress = {
        fingerprint: credentialScannerFingerprint(true, 5),
        accepted: { "gmail:migration-safe": "migration-safe-v1" },
      };
    }
  }
  return state;
}

function runCase(mode, { approval = null, apply = null, directory = null, reset = false, printedCommand = null, continuationRuns = 0 } = {}) {
  if (approval && !apply && directory) {
    const plan = JSON.parse(readFileSync(join(directory, ".brain-ingest-gmail.json"), "utf8")).ingest_removal_plan;
    assert.ok(plan?.targets.length > 0, "separate approval must name a nonempty saved plan");
    assert.equal(plan.sourcePlan.fingerprint, approval, "the supplied approval names this reviewed source plan");
    return runApprovedCase(mode, { directory });
  }
  const fresh = directory == null;
  directory ||= realpathSync.native(mkdtempSync(join(tmpdir(), `brain-test-gmail-${mode}-`)));
  const manifestPath = join(directory, "fixture.manifest.json");
  const statePath = join(directory, ".brain-ingest-gmail.json");
  const evidencePath = join(directory, "evidence.json");
  const userRoot = join(directory, "isolated-user-root");
  if (fresh) {
    mkdirSync(join(userRoot, ".brain"), { recursive: true, mode: 0o700 });
    writeFileSync(manifestPath, JSON.stringify({
      client: { slug: "fixture" },
      brain: { domain: "fixture.invalid" },
      infrastructure: { cloudflare: { account_id: "fixture-account", d1_database_id: "fixture-db" } },
      safety: { credential_scanner: { enabled: true }, private_path_prefixes: [] },
      ...(["since-safe-sweep", "since-incremental"].includes(mode)
        ? { corpora: { gmail: { since: "2022-03-01" } } }
        : mode === "since-removal-review"
          ? { corpora: { gmail: { since: "2022-04-01" } } }
          : {}),
    }));
    writeFileSync(join(directory, ".brain-admin-key"), `${SYNTHETIC_ADMIN_KEY}\n`, { mode: 0o600 });
    writeFileSync(statePath, JSON.stringify(stateFor(mode)), { mode: 0o600 });
  }

  const environment = {};
  for (const name of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  Object.assign(environment, {
    HOME: userRoot,
    BRAIN_LIFECYCLE_LOCK_ROOT: join(directory, "machine-locks"),
    NO_COLOR: "1",
    BRAIN_NO_WRANGLER_LOGIN: "1",
    BRAIN_GOOGLE_TOKEN_STORE: "file",
    BRAIN_GMAIL_POLICY_MODE: mode,
    BRAIN_GMAIL_POLICY_EVIDENCE: evidencePath,
    BRAIN_GMAIL_POLICY_USER_ROOT: userRoot,
  });
  const mutant = process.env.BRAIN_GMAIL_CURSOR_MUTANT === "1"
    ? CURSOR_MUTANT
    : process.env.BRAIN_GMAIL_GREEN_MUTANT === "1" ? GREEN_MUTANT : null;
  const args = [
    ...(mutant ? ["--import", mutant] : []),
    "--import", new URL("./fixtures/gmail-policy-runtime.mjs", import.meta.url).href,
    "--import", FIXTURE, CLI, "ingest", manifestPath, "--from", "gmail",
  ];
  if (reset) args.push("--reset");
  if (apply) args.push("--source", "gmail", "--apply-removals", apply);
  if (approval) args.push("--approve-removals", approval);
  if (printedCommand) {
    const prefix = renderCliCommands("brain ingest <manifest>");
    assert.ok(printedCommand.startsWith(prefix + " "));
    // Substitute only the documented manifest placeholder and installed entrypoint.
    // Every option comes from the literal printed command, with no hidden --from.
    args.splice(args.indexOf("ingest") + 2, Infinity, ...printedCommand.slice(prefix.length + 1).split(" "));
  }
  if (process.env.BRAIN_LANE_NODE_WAIT) {
    const quiet = spawnSync("/bin/sh", ["-c", process.env.BRAIN_LANE_NODE_WAIT], { encoding: "utf8" });
    assert.equal(quiet.status, 0);
  }
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env: environment, timeout: 30_000 });
  assert.equal(result.error, undefined, String(result.error || ""));
  assert.equal(result.signal, null, `${mode} Gmail fixture was terminated`);
  const output = strip(`${result.stdout || ""}${result.stderr || ""}`);
  assert.ok(existsSync(evidencePath), `${mode} Gmail fixture wrote no evidence:\n${output}`);
  const snapshot = {
    directory,
    code: result.status,
    output,
    state: JSON.parse(readFileSync(statePath, "utf8")),
    evidence: JSON.parse(readFileSync(evidencePath, "utf8")),
  };
  // Existing policy cases describe a completed sync session. Drain the real
  // bounded CLI invocations, retaining evidence across restarts, rather than
  // assuming a bootstrap finishes in one process. Failures still return once.
  // A held retry is deliberately incomplete and may keep failing. The daily
  // budget owns retry repetition; this completed-policy helper only drains
  // provider/recovery pages, never an unbounded persistent-failure loop.
  if (snapshot.code === 0 && !apply && Object.keys(snapshot.state.gmail_retry || {}).length === 0 &&
      /more history remains/.test(output)) {
    assert.ok(continuationRuns < 12, "bounded policy fixture continuation made progress");
    const next = runCase(mode, { directory, continuationRuns: continuationRuns + 1 });
    next.output = output + "\n" + next.output;
    return next;
  }
  return snapshot;
}

function runApprovedCase(mode, options = {}) {
  let review = runCase(mode, options);
  const approvals = new Set();
  for (let round = 0; round < 12; round++) {
    const plan = review.state.ingest_removal_plan;
    if (!plan) return review;
    assert.equal(review.code, 0, "add-only sync succeeds while the owner reviews its exact removal plan");
    assert.ok(plan.targets.length > 0, "separate apply control reaches a nonempty exact plan");
    assert.ok(!approvals.has(plan.fingerprint), "each bounded owner decision must make progress");
    approvals.add(plan.fingerprint);
    const applied = runCase(mode, { directory: review.directory, apply: plan.fingerprint,
      approval: plan.sourcePlan.tooLarge || plan.requireSourceApproval ? plan.sourcePlan.fingerprint : null });
    if (applied.code !== 0) return applied;
    review = runCase(mode, { directory: review.directory });
  }
  throw new Error("synthetic owner decisions did not make bounded progress");
}

if (process.platform !== "win32") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-test-admin-key-link-")));
  try {
    const target = join(root, "target");
    const linked = join(root, "linked");
    mkdirSync(target, { mode: 0o700 });
    writeFileSync(join(target, ".brain-admin-key"), `${SYNTHETIC_ADMIN_KEY}\n`, { mode: 0o600 });
    symlinkSync(target, linked, "dir");

    check("the admin-key reader accepts the same fixture through its canonical path",
      readAdminKeyFile(join(target, ".brain-admin-key")) === SYNTHETIC_ADMIN_KEY);

    let parentChecks = 0;
    assert.throws(
      () => readAdminKeyFile(join(linked, ".brain-admin-key"), {
        realpath(path) {
          parentChecks++;
          return realpathSync.native(path);
        },
      }),
      /must not pass through a linked directory/,
    );
    check("the admin-key reader still reaches and enforces its linked-parent refusal", parentChecks === 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

{
  check("Gmail advances past failed parts only when every failure has a durable retry identity",
    sourceCursorCanAdvance({ failed: 2 }, { durableRetryFailures: 2 }) === true &&
    sourceCursorCanAdvance({ failed: 2 }, { durableRetryFailures: 1 }) === false);
  assert.throws(
    () => gmailRetryMessageIds({ gmail_retry: { "gmail:bad id": "revision" } }),
    /saved Gmail retry list is invalid/,
  );
  check("a malformed Gmail retry list fails closed before cursor settlement", true);

  const schema = JSON.parse(readFileSync(join(ROOT, "manifest.schema.json"), "utf8"));
  const sinceSchema = schema.properties?.corpora?.properties?.gmail?.properties?.since;
  check("the manifest schema declares Gmail since as an exact calendar date",
    sinceSchema?.type === "string" && sinceSchema?.format === "date" &&
    sinceSchema?.pattern === "^\\d{4}-\\d{2}-\\d{2}$",
    JSON.stringify(sinceSchema));
  // Extraction policy 2 deliberately rechecks older mail for unread attachment contents.
  check("an absent Gmail floor preserves the query and current extraction-policy fingerprint",
    gmailQuery() === DEFAULT_QUERY &&
    gmailPolicyFingerprint({ credentialScannerFingerprint: "fixture-scanner" }) ===
      "61aa6e108cc7f45586dd6a7ed8e4b41946706cd9a1b36da77a3dcea8d4aaf02a",
    gmailQuery());
  check("a Gmail floor changes both the full-list query and policy fingerprint",
    gmailQuery({ since: "2022-03-01" }) === `${DEFAULT_QUERY} after:2022/03/01` &&
    gmailPolicyFingerprint({ credentialScannerFingerprint: "fixture-scanner", since: "2022-03-01" }) !==
      gmailPolicyFingerprint({ credentialScannerFingerprint: "fixture-scanner" }));
  check("Gmail since validation rejects malformed and impossible dates",
    ["2022-3-01", "2022-02-29", " 2022-03-01", 20220301].every((value) => {
      try { normalizeGmailSince(value); return false; } catch { return true; }
    }));
  const older = gmailLabelDecision(["INBOX"], {
    since: "2022-03-01",
    internalDate: String(Date.UTC(2022, 1, 28, 23, 59, 59)),
  });
  const boundary = gmailLabelDecision(["INBOX"], {
    since: "2022-03-01",
    internalDate: String(Date.UTC(2022, 2, 1)),
  });
  check("incremental policy treats pre-floor mail as a deterministic policy exclusion",
    older.allowed === false && older.policy === true && older.cursor_blocking === false &&
    boundary.allowed === true &&
    gmailLabelDecision(["INBOX"], { since: "2022-03-01" }).cursor_blocking === true,
    JSON.stringify({ older, boundary }));
}

{
  const result = runCase("mixed");
  try {
    check("incremental Gmail indexes ordinary inbox mail but not a promotion",
      result.code === 0 && result.evidence.ingested_ids.join(",") === "inbox",
      result.output.slice(-1_200));
    check('the independent bounded attachment inventory was reached and completed',
      result.evidence.attachment_backfill_queries===1&&result.state.gmail_attachment_backfill?.complete===true&&
      result.state.gmail_attachment_backfill.remaining_ids.length===0);
    check("an incremental promotion is a deliberate policy skip, not missing coverage",
      result.state.history_id === "history-current" &&
      result.evidence.final_receipt?.status === "ready" &&
      result.evidence.final_receipt?.docs_refused === 0 &&
      result.evidence.final_receipt?.docs_failed === 0 &&
      /policy_skipped=1; coverage_gaps=0/.test(result.evidence.final_receipt?.detail || ""),
      JSON.stringify(result.evidence.final_receipt));
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("refusal-only");
  try {
    // Mail first: the file inventory now exists for refused mail too, so the
    // ready receipt also carries the (empty) measured set-aside counts.
    const { gmail_set_aside: setAside, ...receipt } = result.evidence.final_receipt;
    check("a refusal-only run reports no set-aside mail", JSON.stringify(setAside) === "{}", JSON.stringify(setAside));
    check("the refusal-only probe reaches two refusals and a closed receipt",
      receipt !== null && receipt?.docs_refused === 2 &&
      result.evidence.receipts.ready + result.evidence.receipts.error === 1,
      JSON.stringify(result.evidence));
    check("two new locally refused Gmail messages close ready without entering the Brain",
      result.code === 0 && result.state.history_id === "history-current" &&
      result.evidence.ingested_ids.length === 0 && result.evidence.forget_targets.length === 0 &&
      !/--approve-removals [0-9a-f]{64}/.test(result.output) &&
      JSON.stringify(receipt) === JSON.stringify(gmailRefusalReadyReceipt({
        runId: receipt?.run_id,
        startedAt: receipt?.started_at,
        completedAt: receipt?.completed_at,
      })),
      `${result.output.slice(-1_200)}\n${JSON.stringify(receipt)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("refusal-only-sweep");
  try {
    check("a refusal-only Gmail sweep is ready without claiming complete history",
      result.code === 0 && result.evidence.final_receipt?.status === "ready" &&
      result.evidence.final_receipt?.complete_sweep === false &&
      result.evidence.final_receipt?.docs_refused === 2 &&
      result.evidence.final_receipt?.docs_failed === 0,
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence.final_receipt)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("refusal-with-failure");
  try {
    check("a Gmail refusal plus a recoverable failure stays failed and retryable",
      result.code === 1 && result.state.history_id === "history-current" &&
      result.evidence.final_receipt?.status === "error" &&
      result.evidence.final_receipt?.issue_code === "INGEST_FAILED" &&
      result.evidence.final_receipt?.docs_refused === 1 &&
      result.evidence.final_receipt?.docs_failed === 1 &&
      result.state.gmail_retry?.["gmail:refusal-failure-worker"] === true,
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence.final_receipt)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  check("only Gmail credential refusals are excluded from the remote-gap decision",
    sourceReceiptHasRemoteGap({ source: "gmail", tally: { failed: 0 }, totalRefused: 2 }) === false &&
    sourceReceiptHasRemoteGap({ source: "drive", tally: { failed: 0 }, totalRefused: 2 }) === true &&
    sourceReceiptHasRemoteGap({ source: "imap", tally: { failed: 0 }, totalRefused: 2 }) === true &&
    [
      { tally: { failed: 1 } },
      { tally: { failed: 0 }, durableRetries: 1 },
      { tally: { failed: 0 }, retryableSkips: 1 },
      { tally: { failed: 0 }, coverageGaps: 1 },
    ].every((shape) => sourceReceiptHasRemoteGap({ source: "gmail", ...shape }) === true));

  let refusedReceiptValidations = 0;
  assert.throws(() => {
    refusedReceiptValidations++;
    validateBatchReceipt({ results: [{ source_id: null, status: "refused" }] }, [{
      envelope: { source_id: "message-001" },
    }]);
  }, /unknown source_id \(empty\)/);
  check("a transport-identity refusal cannot enter the Gmail withheld count",
    refusedReceiptValidations === 1);
}

{
  const result = runCase("unclassified");
  try {
    // Missing evidence is an exact durable retry, not an all-sibling veto.
    // Keep the prior copy and incomplete receipt while healthy mail is accepted.
    // The separate kept owner decision must not pin history or hide the
    // independent unread-label retry.
    check("a late missing-label gap holds only its item and accepts healthy siblings",
      result.code === 0 && result.evidence.ingested_ids.length === 51 &&
      result.state.gmail_retry?.["gmail:unclassified"] === true &&
      result.evidence.forget_targets.length === 0 && /held for retry/i.test(result.output),
      result.output.slice(-1_200));
    check("a late missing-label gap retains prior state and checkpoints every eligible sibling",
      result.state.history_id === "history-current" &&
      result.state.done["gmail:unclassified"] === "history-prior-message" &&
      Object.hasOwn(result.state.removed || {}, "gmail:pending-removal") &&
      Object.keys(result.state.done).filter((key) => key.startsWith("gmail:eligible-")).length === 51,
      JSON.stringify(result.state));
    check("an independent kept decision cannot disguise the missing-label failure",
      result.state.history_id === "history-current" && result.evidence.final_receipt?.status === "error" &&
      result.evidence.final_receipt?.issue_code === "INGEST_FAILED" &&
      !("error" in result.evidence.final_receipt) && !("detail" in result.evidence.final_receipt),
      JSON.stringify(result.evidence.final_receipt));
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runApprovedCase("credential-refusal");
  try {
    check("an incremental credential refusal still commits clean mail and removes the refused family",
      result.evidence.ingested_ids.join(",") === "credential-clean" &&
      result.evidence.forget_targets.includes("gmail:credential-refused") &&
      !("gmail:credential-refused" in result.state.done),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence)}`);
    check("a credential refusal closes ready without freezing Gmail history",
      result.code === 0 && result.state.history_id === "history-current" &&
      result.evidence.final_receipt?.status === "ready" &&
      result.evidence.final_receipt?.docs_refused === 1 &&
      result.evidence.final_receipt?.docs_failed === 0 &&
      !("issue_code" in result.evidence.final_receipt) &&
      /; withheld_for_secrets=1$/.test(result.evidence.final_receipt?.detail || ""),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence.final_receipt)}`);
    check("Gmail credential-refusal diagnostics never echo the synthetic credential",
      !result.output.includes(SYNTHETIC_OPENAI_KEY), result.output.slice(-1_200));
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("worker-refusal");
  try {
    check("a Worker-refused envelope is withheld and closes ready",
      result.code === 0 && result.state.history_id === "history-current" &&
      result.evidence.ingested_ids.join(",") === "worker-refused" &&
      result.evidence.final_receipt?.status === "ready" &&
      result.evidence.final_receipt?.docs_refused === 1 &&
      result.evidence.final_receipt?.docs_failed === 0 &&
      !("issue_code" in result.evidence.final_receipt) &&
      /; withheld_for_secrets=1$/.test(result.evidence.final_receipt?.detail || "") &&
      !Object.hasOwn(result.state, "gmail_retry"),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence.final_receipt)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const first = runCase("recoverable-worker-failure");
  try {
    check("a recoverable Worker failure saves its exact retry before bounded bootstrap can advance",
      first.code === 1 &&
      first.evidence.batch_attempts?.["retry-failed"] === 1 &&
      first.evidence.batch_attempts?.["retry-clean"] === 1 &&
      first.state.history_id === undefined && first.state.gmail_recovery?.stage === "stored" &&
      first.state.gmail_retry?.["gmail:retry-failed"] === true &&
      first.state.done["gmail:retry-clean"] === "history-current" &&
      !Object.hasOwn(first.state.done, "gmail:retry-failed") &&
      first.evidence.final_receipt?.status === "error" &&
      first.evidence.final_receipt?.docs_failed === 1,
      `${first.output.slice(-1_400)}\n${JSON.stringify(first.state)}\n${JSON.stringify(first.evidence)}`);

    const retry = runCase("recoverable-worker-failure", { directory: first.directory });
    check("the next incremental run retries the durable identity after an empty history window and converges",
      retry.code === 0 &&
      retry.evidence.batch_attempts?.["retry-failed"] === 2 &&
      retry.evidence.batch_attempts?.["retry-clean"] === 1 &&
      retry.evidence.ingested_ids.join(",") === "retry-failed,retry-clean,retry-failed" &&
      retry.state.history_id === "history-current" &&
      retry.state.done["gmail:retry-failed"] === "history-current" &&
      !Object.hasOwn(retry.state, "gmail_retry") &&
      retry.evidence.final_receipt?.status === "ready" &&
      retry.evidence.final_receipt?.docs_failed === 0,
      `${retry.output.slice(-1_400)}\n${JSON.stringify(retry.state)}\n${JSON.stringify(retry.evidence)}`);
  } finally { rmSync(first.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("sweep-query-evidence");
  try {
    check("the default filtered full-sweep query supplies sufficient inbox policy evidence",
      result.code === 0 && result.evidence.ingested_ids.join(",") === "sweep-inbox",
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence)}`);
    check("query-proven mail without raw labelIds commits the full-sweep history cursor",
      result.state.history_id === "history-current" &&
      result.state.done["gmail:sweep-inbox"] === "history-current" &&
      result.evidence.final_receipt?.status === "ready",
      `${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence.final_receipt)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("policy-change-sweep");
  try {
    const currentPolicyFingerprint = gmailPolicyFingerprint({
      credentialScannerFingerprint: credentialScannerFingerprint(true),
    });
    check("a changed Gmail policy forces a complete query-bound sweep",
      result.code === 0 && result.evidence.ingested_ids.join(",") === "sweep-inbox" &&
      result.evidence.final_receipt?.lane === "sweep" &&
      result.evidence.final_receipt?.complete_sweep === true,
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence.final_receipt)}`);
    check("a completed Gmail policy sweep persists the current policy fingerprint",
      result.state.history_id === "history-current" &&
      result.state.gmail_policy_fingerprint === currentPolicyFingerprint,
      JSON.stringify(result.state));
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("since-safe-sweep");
  try {
    check("a floor before the oldest stored Gmail message completes with zero removals",
      result.code === 0 && result.evidence.forget_targets.length === 0 &&
      result.state.done["gmail:since-oldest"] === "since-oldest-v1" &&
      result.state.history_id === "history-current" &&
      result.evidence.final_receipt?.complete_sweep === true,
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const review = runCase("since-removal-review");
  try {
    const approval = approvalOf(review.output);
    check("a later Gmail floor reaches the existing removal-review plan while keeping the source current",
      review.code === 0 && !!approval && review.evidence.forget_targets.length === 0 &&
      review.state.history_id === "history-current" &&
      /Kept 1 stored email document\(s\)/.test(review.output) &&
      review.state.ingest_removal_plan.sourcePlan.stored === 1,
      `${review.output.slice(-1_400)}\n${JSON.stringify(review.evidence)}`);
    if (approval) {
      const approved = runCase("since-removal-review", { directory: review.directory, approval });
      check("the exact reviewed floor plan removes only the pre-floor stored family",
        approved.code === 0 &&
        approved.evidence.forget_targets.join(",") === "gmail:since-older" &&
        !Object.hasOwn(approved.state.done, "gmail:since-older") &&
        approved.state.done["gmail:since-retained"] === "since-retained-v1" &&
        approved.state.history_id === "history-current",
        `${approved.output.slice(-1_400)}\n${JSON.stringify(approved.evidence)}`);
    }
  } finally { rmSync(review.directory, { recursive: true, force: true }); }
}

{
  const result = runApprovedCase("since-incremental");
  try {
    check("incremental Gmail applies the same date floor as the full-list query",
      result.code === 0 && result.evidence.ingested_ids.join(",") === "since-incremental-current" &&
      result.evidence.forget_targets.join(",") === "gmail:since-incremental-older" &&
      !Object.hasOwn(result.state.done, "gmail:since-incremental-older") &&
      result.state.history_id === "history-current" &&
      /policy_skipped=1; coverage_gaps=0/.test(result.evidence.final_receipt?.detail || ""),
      `${result.output.slice(-1_400)}\n${JSON.stringify(result.evidence)}`);

  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runApprovedCase("scanner-v5");
  try {
    check("scanner v5 migration re-posts prior safe mail and forgets a newly sensitive family",
      result.evidence.ingested_ids.join(",") === "migration-safe" &&
      result.evidence.forget_targets.includes("gmail:migration-sensitive") &&
      result.state.done["gmail:migration-safe"] === "migration-safe-v1" &&
      !("gmail:migration-sensitive" in result.state.done),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence)}`);
    check("scanner v5 migration commits Gmail history and replaces resumable progress with the v5 fingerprint",
      result.state.history_id === "history-current" &&
      result.state.credential_scanner_fingerprint === credentialScannerFingerprint(true, 5) &&
      !("credential_scanner_progress" in result.state),
      JSON.stringify(result.state));
    check("scanner migration diagnostics never echo the synthetic admin key",
      !result.output.includes(SYNTHETIC_ADMIN_KEY), result.output.slice(-1_200));
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const review = runCase("scanner-v5-omitted");
  try {
    const approval = approvalOf(review.output);
    check("a stored Gmail family omitted from a full sweep keeps its copy under exact cleanup review",
      review.code === 0 && review.state.history_id === "history-current" &&
      review.state.credential_scanner_fingerprint === credentialScannerFingerprint(true, 4) &&
      review.evidence.forget_targets.length === 0 && !!approval &&
      /Kept 1 stored email document\(s\)/.test(review.output) &&
      review.state.ingest_removal_plan.sourcePlan.stored === 1,
      `${review.output.slice(-1_200)}\n${JSON.stringify(review.state)}\n${JSON.stringify(review.evidence)}`);
    if (approval) {
      const approved = runCase("scanner-v5-omitted", { approval, directory: review.directory });
      try {
        check("the approved omitted-family cleanup reads back before scanner v5 commits",
          approved.code === 0 && approved.state.history_id === "history-current" &&
          approved.state.credential_scanner_fingerprint === credentialScannerFingerprint(true, 5) &&
          !Object.hasOwn(approved.state.done, "gmail:migration-omitted") &&
          approved.evidence.forget_targets.includes("gmail:migration-omitted") &&
          approved.evidence.final_receipt?.status === "ready",
          `${approved.output.slice(-1_200)}\n${JSON.stringify(approved.state)}\n${JSON.stringify(approved.evidence)}`);
      } finally { /* review.directory is removed by the outer finally */ }
    }
  } finally { rmSync(review.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("scanner-v5-progress-missing");
  try {
    check("a scanner-resume receipt cannot hide a Gmail family missing from authoritative D1",
      result.code === 0 && result.evidence.ingested_ids.join(",") === "migration-safe" &&
      result.state.done["gmail:migration-safe"] === "migration-safe-v1" &&
      result.state.credential_scanner_fingerprint === credentialScannerFingerprint(true, 5) &&
      !("credential_scanner_progress" in result.state),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("scanner-v5-retained-untracked");
  try {
    check("scanner v5 cannot certify a retained Brain family missing from local resume state",
      result.code === 0 && result.state.gmail_retry?.["gmail:migration-unreadable"] === true &&
      result.evidence.final_receipt?.docs_failed === 1 &&
      result.state.credential_scanner_fingerprint === credentialScannerFingerprint(true, 4) &&
      result.state.credential_scanner_progress?.fingerprint === credentialScannerFingerprint(true, 5) &&
      result.state.skipped["gmail:migration-unreadable"] === "the message had no content" &&
      result.evidence.forget_targets.every((uid) => uid !== "gmail:migration-unreadable") &&
      result.evidence.final_receipt?.issue_code === "INGEST_FAILED",
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runApprovedCase("deleted");
  try {
    check("a typed Gmail deletion removes the prior family and advances only after readback",
      result.code === 0 && result.evidence.forget_targets.join(",") === "gmail:gone" &&
      !Object.hasOwn(result.state.done, "gmail:gone") &&
      result.state.history_id === "history-current" && result.evidence.final_receipt?.status === "ready",
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runApprovedCase("relabeled");
  try {
    check("moving prior mail into an excluded category removes it as deliberate policy",
      result.code === 0 && result.evidence.forget_targets.join(",") === "gmail:relabelled" &&
      result.state.history_id === "history-current" &&
      /policy_skipped=1; coverage_gaps=0/.test(result.evidence.final_receipt?.detail || ""),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("pending-restored");
  try {
    check("an active accepted Gmail message cancels its stale pending removal",
      result.code === 0 && result.evidence.forget_targets.length === 0 &&
      !Object.hasOwn(result.state.removed || {}, "gmail:pending-restored") &&
      result.state.done["gmail:pending-restored"] === "history-current" &&
      result.state.history_id === "history-current",
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const first = runCase("keep-reliability");
  try {
    check("Gmail exits 0 after keeping stronger stored text and creating new mail",
      first.code === 0 && first.evidence.final_receipt?.status === "ready" &&
      first.evidence.final_receipt?.docs_added === 1 && first.evidence.final_receipt?.docs_unchanged === 1 &&
      first.evidence.final_receipt?.docs_failed === 0 && !first.state.gmail_retry,
      first.output);
    const next = runCase("keep-reliability", { directory: first.directory });
    check("the next Gmail command exits 0 without re-queueing the kept identity",
      next.code === 0 && next.evidence.batch_attempts["reliability-retained"] === 1 &&
      next.evidence.final_receipt?.status === "ready" && !next.state.gmail_retry,
      next.output);
  } finally { rmSync(first.directory, { recursive: true, force: true }); }
}

{
  const first = runCase("pending-retained");
  try {
    check("an active unreadable Gmail message retains its pending deletion and a durable fair retry",
      first.code === 0 && first.evidence.forget_targets.length === 0 &&
      first.state.gmail_retry?.["gmail:pending-retained"] === true &&
      Object.hasOwn(first.state.removed || {}, "gmail:pending-retained") &&
      first.state.done["gmail:pending-retained"] === "pending-retained-v1" &&
      first.state.history_id === "history-current" &&
      /held for retry/i.test(first.output),
      `${first.output.slice(-1_200)}\n${JSON.stringify(first.state)}\n${JSON.stringify(first.evidence)}`);
    const retry = runCase("pending-retained", { directory: first.directory });
    check("the retry preserves the prior family and cannot lose a still-required security removal",
      retry.code === 0 && retry.evidence.forget_targets.length === 0 &&
      retry.state.gmail_retry?.["gmail:pending-retained"] === true &&
      Object.hasOwn(retry.state.removed || {}, "gmail:pending-retained") &&
      retry.state.done["gmail:pending-retained"] === "pending-retained-v1" &&
      retry.state.history_id === "history-current",
      `${retry.output.slice(-1_200)}\n${JSON.stringify(retry.state)}\n${JSON.stringify(retry.evidence)}`);
  } finally { rmSync(first.directory, { recursive: true, force: true }); }
}

{
  const first = runCase("pending-absent-unreadable");
  try {
    check("authenticated D1 absence settles an unreadable active Gmail pending marker",
      first.code === 0 && first.evidence.forget_targets.length === 0 &&
      first.state.history_id === "history-current" &&
      !Object.hasOwn(first.state.removed || {}, "gmail:pending-absent-unreadable") &&
      !Object.hasOwn(first.state.done || {}, "gmail:pending-absent-unreadable") &&
      first.state.gmail_retry?.["gmail:pending-absent-unreadable"] === true &&
      first.evidence.final_receipt?.status === "error" && /held for retry/i.test(first.output),
      `${first.output.slice(-1_300)}\n${JSON.stringify(first.state)}\n${JSON.stringify(first.evidence)}`);

    const retry = runCase("pending-absent-unreadable", { directory: first.directory });
    check("the settled absent Gmail pending marker cannot wedge the next empty history window",
      retry.code === 0 && retry.evidence.forget_targets.length === 0 &&
      retry.state.history_id === "history-current" &&
      retry.state.gmail_retry?.["gmail:pending-absent-unreadable"] === undefined &&
      retry.evidence.final_receipt?.status === "ready" && retry.evidence.final_receipt?.docs_failed === 0 &&
      /unreadable=1/.test(retry.evidence.final_receipt?.detail || "") &&
      !Object.hasOwn(retry.state.removed || {}, "gmail:pending-absent-unreadable"),
      `${retry.output.slice(-1_300)}\n${JSON.stringify(retry.state)}\n${JSON.stringify(retry.evidence)}`);
  } finally { rmSync(first.directory, { recursive: true, force: true }); }
}

{
  const result = runApprovedCase("readback-stale");
  try {
    check("an explicit Gmail removal cannot report success while the exact family remains on readback",
      result.code === 1 && result.evidence.forget_targets.join(",") === "gmail:gone" &&
      result.state.history_id === "history-current" &&
      result.state.ingest_removal_plan.targets.includes("gmail:gone") &&
      result.evidence.final_receipt?.status === "ready" &&
      /Removal readback found remaining targets/i.test(result.output),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence)}`);
    const retry = runApprovedCase("readback-stale", { directory: result.directory });
    check("a transient readback failure does not turn the same typed Gmail deletion into a manual-review wedge",
      retry.code === 1 && retry.state.history_id === "history-current" &&
      retry.evidence.forget_targets.filter((uid) => uid === "gmail:gone").length === 2 &&
      !/--approve-removals [0-9a-f]{64}/.test(retry.output) &&
      /Removal readback found remaining targets/i.test(retry.output),
      `${retry.output.slice(-1_300)}\n${JSON.stringify(retry.state)}\n${JSON.stringify(retry.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const first = runApprovedCase("pending-readback-failure");
  try {
    check("a failed Gmail removal readback retains a pending-only retry",
      first.code === 1 &&
      first.evidence.forget_targets.join(",") === "gmail:pending-readback" &&
      first.state.history_id === "history-current" &&
      Object.hasOwn(first.state.removed || {}, "gmail:pending-readback") &&
      /Authenticated removal request failed\. NETWORK_ERROR/i.test(first.output) &&
      /may have completed/i.test(first.output),
      `${first.output.slice(-1_300)}\n${JSON.stringify(first.state)}\n${JSON.stringify(first.evidence)}`);

    const retry = runApprovedCase("pending-readback-failure", { directory: first.directory });
    check("an empty history retry reissues the preserved Gmail removal and converges",
      retry.code === 0 &&
      retry.evidence.forget_targets.filter((uid) => uid === "gmail:pending-readback").length === 2 &&
      retry.state.history_id === "history-current" &&
      !Object.hasOwn(retry.state.removed || {}, "gmail:pending-readback") &&
      !Object.hasOwn(retry.state.done || {}, "gmail:pending-readback"),
      `${retry.output.slice(-1_300)}\n${JSON.stringify(retry.state)}\n${JSON.stringify(retry.evidence)}`);
  } finally { rmSync(first.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("scanner-v5-mass-refusal");
  try {
    check("a scanner change cannot remove an unbounded Gmail set without exact review",
      result.code === 0 && result.evidence.forget_targets.length === 0 &&
      result.state.history_id === "history-current" &&
      result.state.credential_scanner_fingerprint === credentialScannerFingerprint(true, 4) &&
      /Kept 101 stored email document\(s\)/.test(result.output) &&
      result.state.ingest_removal_plan.sourcePlan.inventoryScope === "bounded-window" &&
      result.state.ingest_removal_plan.targets.length === 101 &&
      result.state.ingest_removal_plan.sourcePlan.inventoryScope === "bounded-window" &&
      result.state.ingest_removal_plan.sourcePlan.stored === 101 &&
      /--approve-removals [0-9a-f]{64}/.test(result.output),
      `${result.output.slice(-1_400)}\n${JSON.stringify(result.evidence)}`);
    const command = result.output.split("Review this plan, then run: ").at(-1)?.split("\n")[0];
    assert.ok(command?.includes(" --from gmail --source gmail "));
    const applied = runCase("scanner-v5-mass-refusal", { directory: result.directory, printedCommand: command });
    check("the literal printed Gmail command applies exactly its saved plan while preserving the completed source cursor",
      applied.code === 0 && applied.state.history_id === "history-current" &&
      applied.state.ingest_removal_plan === undefined &&
      JSON.stringify([...applied.evidence.forget_targets].sort()) === JSON.stringify([...result.state.ingest_removal_plan.targets].sort()));
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("scanner-v5-dilution-guard");
  try {
    const approval = approvalOf(result.output);
    check("newly ingested mail cannot dilute review of the entire prior Gmail corpus",
      result.code === 0 && result.evidence.ingested_ids.length === 901 &&
      result.evidence.forget_targets.length === 0 &&
      result.state.history_id === "history-current" &&
      result.state.ingest_removal_plan.targets.length > 0 && result.state.ingest_removal_plan.targets.length <= 100 &&
      result.state.ingest_removal_plan.targets.every(uid => dilutionOldIds.some(id => uid === `gmail:${id}`)) &&
      result.state.ingest_removal_plan.sourcePlan.inventoryScope === "bounded-window" &&
      result.state.ingest_removal_plan.sourcePlan.inventoryScope === "bounded-window" &&
      result.state.ingest_removal_plan.sourcePlan.tooLarge === true &&
      !!approval,
      `${result.output.slice(-1_400)}\n${JSON.stringify(result.evidence.final_receipt)}`);
    if (approval) {
      const retry = runCase("scanner-v5-dilution-guard", { directory: result.directory });
      const retryApproval = approvalOf(retry.output);
      check("a persisted retry keeps the original Gmail removal denominator and approval fingerprint",
        retry.code === 0 && retryApproval === approval &&
        retry.evidence.ingested_ids.length === 901 && retry.evidence.forget_targets.length === 0 &&
        JSON.stringify(retry.state.ingest_removal_plan.targets) === JSON.stringify(result.state.ingest_removal_plan.targets) &&
        retry.state.ingest_removal_plan.sourcePlan.inventoryScope === "bounded-window" &&
        retry.state.ingest_removal_plan.sourcePlan.stored === result.state.ingest_removal_plan.sourcePlan.stored,
        `${retry.output.slice(-1_400)}\n${JSON.stringify(retry.state)}`);
      const approved = runCase("scanner-v5-dilution-guard", {
        directory: result.directory,
        approval,
      });
      check("the persisted exact approval removes only the reviewed prior Gmail corpus",
        approved.code === 0 && approved.evidence.ingested_ids.length === 901 &&
        approved.evidence.forget_targets.length === 100 &&
        approved.state.history_id === "history-current" &&
        approved.state.credential_scanner_fingerprint === credentialScannerFingerprint(true, 5) &&
        !("gmail_removal_safety_baseline" in approved.state),
        `${approved.output.slice(-1_400)}\n${JSON.stringify(approved.state)}`);
    }
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const first = runCase("scanner-v5-dilution-guard", { reset: true });
  try {
    const approval = approvalOf(first.output);
    const retry = runCase("scanner-v5-dilution-guard", {
      directory: first.directory,
      reset: true,
    });
    const retryApproval = approvalOf(retry.output);
    check("repeating --reset cannot discard Gmail's reviewed denominator or bypass exact approval",
      first.code === 0 && retry.code === 0 && !!approval && retryApproval === approval &&
      retry.evidence.forget_targets.length === 0 &&
      JSON.stringify(retry.state.ingest_removal_plan.targets) === JSON.stringify(first.state.ingest_removal_plan.targets) &&
      retry.state.ingest_removal_plan.sourcePlan.inventoryScope === "bounded-window" &&
      retry.state.ingest_removal_plan.sourcePlan.stored === first.state.ingest_removal_plan.sourcePlan.stored,
      `${retry.output.slice(-1_400)}\n${JSON.stringify(retry.state)}`);
  } finally { rmSync(first.directory, { recursive: true, force: true }); }
}

{
  const first = runCase("scanner-v5-dilution-guard");
  try {
    const approval = approvalOf(first.output);
    const statePath = join(first.directory, ".brain-ingest-gmail.json");
    const upgradedState = JSON.parse(readFileSync(statePath, "utf8"));
    // A deployed scanner or Gmail-policy upgrade changes the live baseline key
    // between runs. The stopped plan still owns its original denominator until
    // a complete run commits, even though the new policy may change its digest.
    upgradedState.gmail_removal_safety_baseline = { stored: 100, key: JSON.stringify({
      policy_fingerprint: "superseded-gmail-policy",
    }) };
    writeFileSync(statePath, JSON.stringify(upgradedState), { mode: 0o600 });

    const retry = runCase("scanner-v5-dilution-guard", { directory: first.directory });
    const retryApproval = approvalOf(retry.output);
    check("a policy or scanner upgrade cannot dilute a stopped Gmail removal baseline",
      first.code === 0 && !!approval && retry.code === 0 && retryApproval === approval &&
      retry.evidence.forget_targets.length === 0 &&
      retry.state.gmail_removal_safety_baseline?.stored === 100 &&
      JSON.stringify(retry.state.ingest_removal_plan.targets) === JSON.stringify(first.state.ingest_removal_plan.targets) &&
      retry.state.ingest_removal_plan.sourcePlan.inventoryScope === "bounded-window" &&
      retry.state.ingest_removal_plan.sourcePlan.tooLarge === true,
      `${retry.output.slice(-1_400)}\n${JSON.stringify(retry.state)}`);
  } finally { rmSync(first.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("sweep-marker-missing");
  try {
    check("a bounded Gmail bootstrap without its pre-walk marker stops before reading mail",
      result.code === 1 && result.evidence.ingested_ids.length === 0 &&
      !("history_id" in result.state) && result.evidence.final_receipt?.status === "error" &&
      result.evidence.final_receipt?.issue_code === "REMOTE_NOT_FOUND" &&
      result.evidence.final_receipt?.docs_failed === 0 &&
      result.evidence.final_receipt?.failure_evidence?.operation_class === "gmail_profile_read",
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}\n${JSON.stringify(result.evidence)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("resume-precondition-failure");
  try {
    const receipt = result.evidence.final_receipt;
    // Each ready message now flushes before observing the later provider
    // failure. The 51st healthy body is durable too, rather than left in a batch.
    check("a mid-walk Gmail provider failure preserves every accepted message and withholds the history cursor",
      result.code === 1 && result.evidence.ingested_ids.length === 51 &&
      Object.keys(result.state.done).length === 56 && Object.keys(result.state.skipped).length === 3 &&
      !Object.hasOwn(result.state, "history_id"),
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.state)}`);
    check("the error receipt records closed provider and checkpoint proof from an exact state-file readback",
      receipt?.status === "error" && receipt?.issue_code === "INGEST_FAILED" &&
      receipt?.walk_complete === false && receipt?.files_seen === 52 &&
      receipt?.docs_added === 51 && receipt?.docs_updated === 0 &&
      receipt?.docs_unchanged === 0 && receipt?.docs_refused === 0 && receipt?.docs_failed === 1 &&
      JSON.stringify(receipt?.failure_evidence) === JSON.stringify({
        version: 1,
        operation_class: "gmail_message_read",
        http_status: 400,
        provider_reason: "failed_precondition",
        checkpoint_readback: "verified",
        checkpoint_done: 56,
        checkpoint_skipped: 3,
        cursor_preservation: "absent_preserved",
      }),
      JSON.stringify(receipt));
    check("the durable Gmail fixture evidence contains no provider message, remote path, or token",
      !JSON.stringify(result.evidence).includes("SYNTHETIC_PRIVATE_PROVIDER_SENTINEL") &&
      !JSON.stringify(result.evidence).includes("fixture-secret") &&
      !JSON.stringify(receipt).includes("checkpoint-provider-failure"),
      JSON.stringify(result.evidence));
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

{
  const result = runCase("incremental-precondition-failure");
  try {
    const receipt = result.evidence.final_receipt;
    const evidence = receipt?.failure_evidence;
    check("an incremental Gmail provider failure preserves the exact prior history cursor",
      result.code === 1 && result.state.history_id === "history-prior" &&
      receipt?.files_seen === 1 && receipt?.docs_failed === 1 &&
      evidence?.operation_class === "gmail_message_read" &&
      evidence?.checkpoint_done === 5 && evidence?.checkpoint_skipped === 3 &&
      evidence?.cursor_preservation === "present_preserved",
      `${result.output.slice(-1_200)}\n${JSON.stringify(result.evidence.final_receipt)}`);
  } finally { rmSync(result.directory, { recursive: true, force: true }); }
}

console.log(`\ngmail incremental policy: all ${ran} checks passed`);
