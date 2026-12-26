import { safeText, validReply } from "./worker/src/lib/help-note-screen.js";
import { helpWireVersion } from "./worker/src/lib/version.js";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { localToolEnvironment } from "./doctor.mjs";
import { lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { openBrowser } from "./operations/desktop-browser.mjs";
import { DAILY_REENABLE } from "./operations/daily-refresh-observation.mjs";
import { previewSupportJournal, readSupportScratch, supportScratchDirectory, writeSupportScratch } from "./support-journal.mjs";
import { gmailSetAsideFields, gmailSetAsideOwnerCopy, normalizeGmailSetAside } from "./worker/src/lib/source-receipt.js";

import { buildHelpDiagnostics, completeHelpSummary, isHelpDiagnosticLine } from "./help-diagnostics.mjs";
import { buildHelpEvidence, completeHelpEvidence, validHelpEvidence, boundHelpEvidence, omitHelpEvidenceDetail, groupHelpReasons } from "./help-evidence.mjs";
import { helpRoutineLines } from "./help-reasons.mjs";
import { collectHelpBundle } from "./help-bundle-data.mjs";
import { helpEncryptionAvailable, MAX_SEALED_HELP_BYTES, sealHelpBundle } from "./help-seal.mjs";

import { HELP_ADDRESS as ADDRESS, HELP_SCHEMA_VERSION, HELP_VERSION as VERSION, HELP_REFERENCE as REFERENCE,
  HELP_MAX_BODY_BYTES as MAX_BODY, HELP_MAX_DIAGNOSTICS_BYTES, HELP_MAX_SUMMARY_LENGTH, HELP_MAX_NOTE_LENGTH, HELP_REQUIRED_FIELDS,
  HELP_OPTIONAL_FIELDS, HELP_PROBE_REPLY, HELP_PRIVACY_REJECTION, CHECKUP_PHRASES, REFRESH, CONNECTION, FIGURE, INCOMPLETE,
  UNAVAILABLE, EMPTY, GENERIC, isHelpSummaryLine } from "./help-intake-contract.mjs";

const ENDPOINT = "https://financialbrain.ai/api/help-intake";
const COMPUTERS = new Map([["darwin", "Mac"], ["win32", "Windows"], ["linux", "Linux"]]);
const SNAPSHOT = /^help-[0-9a-f]{32}\.json$/u;
const TTL = 600_000;
const MAX_ENVELOPE = 50_000;
const MAX_CHECKUP = MAX_ENVELOPE + MAX_SEALED_HELP_BYTES;
const QUESTION = "Send this to the Financial Brain team?";
export const SEALED_HELP_QUESTION = "Encrypt this and send it securely to Financial Brain support? Only our team can unlock it. Passwords, keys, documents, emails and bank transactions are never included.";
export const SEALED_HELP_CHOICES = ["Yes, encrypt and send", "Send the short note only", "Not now"];
const SEALED_HELP_COPY = "A sealed copy of your Brain's technical logs is included. Only the Financial Brain team can open it. It contains no passwords, keys, documents, emails or transactions.";
const KEPT = "Kept on this computer. Nothing was sent.";
const CHANGED = "The note changed. Please review the current note before sending.";
const NEED_ADDRESS = "Add the email address where you\u2019d like the team to reply, then review the note before sending.";
const UNSAFE = "This note may include private information. Remove it and review the note again before sending.";
const REJECTED = "Could not send. Here is the note so you can email it to " + ADDRESS;
const UNSUPPORTED = "This version cannot send a help note directly. You can review a short note here and open an email to the team.";
const DRAFT_EXPLANATION = "This opens a draft to help@financialbrain.ai. Check the From address, then send it in your email app.";
const TOO_LONG = "This note is too long for an email link. Shorten it here, then review it again before sending.";
const CHECKUP_FILE = /^doctor-(\d{13})-[0-9a-f]{32}\.json$/u;
const validSummary = summary => typeof summary === "string" && summary.length <= HELP_MAX_SUMMARY_LENGTH &&
  summary.split("\n").every(line => isHelpSummaryLine(line) || isHelpDiagnosticLine(line));

/** Immutable, short-lived local receipts, separate from the issue journal. */
export function recordHelpCheckup(checkup, { temp = tmpdir(), now = Date.now, random = randomBytes, receiptPath, sealedBinding } = {}) {
  const root = scratchRoot(temp);
  const path = receiptPath ?? join(root, `doctor-${now()}-${random(16).toString("hex")}.json`);
  const match = CHECKUP_FILE.exec(basename(path));
  if (!match || resolve(path) !== join(root, basename(path)) || !VERSION.test(helpWireVersion(checkup.productVersion))) {
    throw new Error("Invalid checkup receipt");
  }
  // The filename orders starts; the final observation can finish after that
  // start's TTL (a full doctor can take more than ten minutes).
  const checkedAt = receiptPath ? now() : Number(match[1]);
  let bundle;
  if (receiptPath && sealedBinding) {
    const candidate = collectHelpBundle(checkup, now());
    if (Buffer.byteLength(JSON.stringify(candidate)) < MAX_SEALED_HELP_BYTES) bundle = candidate;
  }
  const record = JSON.stringify({ format_version: 1, checked_at: checkedAt,
    product_version: checkup.productVersion, summary: buildHelpDiagnostics(checkup, checkedAt),
    diagnostics: buildHelpEvidence(checkup, checkedAt), ...(bundle ? { bundle, sealed_binding: sealedBinding } : {}) });
  writeSupportScratch(path + (receiptPath ? ".done" : ""), record);
  return path;
}

function readHelpCheckup({ temp, now, productVersion, sealedBinding }) {
  const root = scratchRoot(temp);
  const receipts = readdirSync(root).filter(name => CHECKUP_FILE.test(name)).sort();
  const latest = receipts.at(-1);
  if (!latest) return undefined;
  // Random IDs are not an ordering signal. If the newest start times tie,
  // neither result can be certified as the latest observation.
  if (receipts.length > 1 && CHECKUP_FILE.exec(receipts.at(-2))[1] === CHECKUP_FILE.exec(latest)[1]) {
    throw Object.assign(new Error("Unavailable checkup receipt"), { code: "AMBIGUOUS_RUN_ORDER" });
  }
  const path = join(root, latest);
  const completedPath = path + ".done";
  // Choose the latest started run, even if it stopped or its receipt is invalid.
  // Never fall back to an earlier green run after a newer interrupted check.
  const decode = (path, final = false) => {
    const record = JSON.parse(readSupportScratch(path, MAX_CHECKUP));
    if (Number.isSafeInteger(record.checked_at) && now() < record.checked_at) throw Object.assign(new Error("Unavailable checkup receipt"), { code: "CHECKUP_CLOCK_INVALID" });
    if (record.product_version !== productVersion) throw Object.assign(new Error("Unavailable checkup receipt"), { code: "CHECKUP_VERSION_MISMATCH" });
    if (!["checked_at,format_version,product_version,summary", "checked_at,diagnostics,format_version,product_version,summary",
      "bundle,checked_at,diagnostics,format_version,product_version,sealed_binding,summary"].includes(Object.keys(record).sort().join(",")) ||
        record.format_version !== 1 || !Number.isSafeInteger(record.checked_at) ||
        record.checked_at < Number(CHECKUP_FILE.exec(latest)[1]) ||
        (!final && record.checked_at !== Number(CHECKUP_FILE.exec(latest)[1])) ||
        now() < record.checked_at ||
        record.product_version !== productVersion || !validSummary(record.summary) ||
        !CHECKUP_PHRASES.has(record.summary.split("\n")[0]) ||
        (Object.hasOwn(record, "diagnostics") && !validHelpEvidence(record.diagnostics))) throw new Error("Unavailable checkup receipt");
    return record;
  };
  const started = decode(path);
  const record = lstatSync(completedPath, { throwIfNoEntry: false }) ? decode(completedPath, true) : started;
  if (now() >= record.checked_at + TTL) throw Object.assign(new Error("Unavailable checkup receipt"), { code: "CHECKUP_EXPIRED" });
  return { summary: record.summary, diagnostics: record.diagnostics,
    bundle: sealedBinding && record.sealed_binding === sealedBinding ? record.bundle : undefined };
}

const CONNECTION_CHECKS = new Set(["network", "cloudflare-sign-in", "google-connection", "bank-feed-redirect"]);

export function summarizeHelpJournal(content, diagnosisFailed) {
  if (diagnosisFailed) return INCOMPLETE;
  const events = content.trim().split("\n").filter(Boolean).slice(-5);
  if (!events.length) return EMPTY;
  return [...new Set(events.reverse().map((line) => {
    const event = JSON.parse(line);
    if (event.command === "schedule" || event.source === "scheduler") return REFRESH;
    if (event.error_code === "AUTH_REQUIRED" || CONNECTION_CHECKS.has(event.doctor_check)) return CONNECTION;
    if (event.command === "financial-picture") return FIGURE;
    if (event.command === "doctor") return UNAVAILABLE;
    return GENERIC;
  }))].join("\n");
}


function direct(payload) {
  return VERSION.test(payload.product_version) && COMPUTERS.has(payload.platform);
}

function validate(payload, manual = false) {
  const { schema_version, product_version, platform, reference_id, summary, reply_to, note, diagnostics } = payload;
  const keys = HELP_REQUIRED_FIELDS;
  if (!keys.every((key) => Object.hasOwn(payload, key)) ||
      Object.keys(payload).some((key) => !(keys.includes(key) || (key !== "synthetic" && HELP_OPTIONAL_FIELDS.includes(key)))) ||
      schema_version !== HELP_SCHEMA_VERSION || typeof product_version !== "string" ||
      typeof platform !== "string" || (!manual && !direct(payload)) ||
      (manual && (!/^[a-z0-9.-]{1,32}$/iu.test(product_version) || !/^[a-z0-9]{1,16}$/u.test(platform))) ||
      typeof reference_id !== "string" || !REFERENCE.test(reference_id) ||
      typeof summary !== "string" || summary.length > HELP_MAX_SUMMARY_LENGTH ||
      !validSummary(summary) ||
      !validReply(reply_to) || reply_to === HELP_PROBE_REPLY ||
      (Object.hasOwn(payload, "diagnostics") && !validHelpEvidence(diagnostics)) ||
      (Object.hasOwn(payload, "note") && (typeof note !== "string" || note.length > HELP_MAX_NOTE_LENGTH || !safeText(note))) ||
      Buffer.byteLength(JSON.stringify(payload)) > MAX_BODY) throw new Error("Invalid help payload");
}

// The receipt of a checkup that was stopped is reused as it is, with no new checkup: it is short too.
const shortCheckup = payload => /^(?:Checkup unavailable: |Collection checks: failed \(CHECKUP_TIMEOUT\)|Checkup completion: interrupted$)/mu.test(payload.diagnostics ?? "");

export function renderHelpReview(payload, encrypted = false) {
  return [
    "Help with my Brain",
    ...(shortCheckup(payload) ? [
      "The checkup did not finish, so this note is short. You can send it now or decline and ask for help again later to run a new checkup.",
    ] : []),
    ...(/^Check Daily update: attention \(SCHEDULE_RUN_FAILED\)$/mu.test(payload.summary) ? [DAILY_REENABLE] : []),
    encrypted ? "🔒 " + SEALED_HELP_COPY : "Only the note shown here will be sent. Please leave out passwords, sign-in codes, balances, account numbers, file contents and private messages.",
    ...(/^Bank check count: /mu.test(payload.diagnostics ?? "") ? [
      "The bank check lines include dates, account types and the rough size and direction of differences. They leave out account numbers, names and individual payments.",
    ] : []),
    "To: " + ADDRESS,
    "Reply email: " + payload.reply_to,
    "Reference: " + payload.reference_id,
    "Brain version: " + payload.product_version,
    "Computer: " + (COMPUTERS.get(payload.platform) ?? payload.platform) + " (" + payload.platform + ")",
    "Note format: " + payload.schema_version,
    "Summary: " + payload.summary,
    ...(payload.diagnostics ? ["Diagnostics:", payload.diagnostics] : []),
    "Your note (optional): " + (payload.note ?? "None"),
    "Nothing has been sent.",
  ].join("\n");
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export function helpCheckupBinding(manifestPath) {
  try { return sha(realpathSync(manifestPath)); } catch { return undefined; }
}

function scratchRoot(temp) {
  const base = realpathSync(temp);
  for (let folder = base; ; folder = dirname(folder)) {
    if (/^(?:onedrive(?: .*)?|dropbox|google drive|icloud drive)$/iu.test(basename(folder)) ||
        lstatSync(join(folder, ".git"), { throwIfNoEntry: false })) {
      throw new Error("Unsafe help scratch directory");
    }
    if (folder === dirname(folder)) break;
  }
  const uid = process.getuid?.();
  const root = join(base, uid === undefined ? "financial-brain-help" : "financial-brain-help-" + uid);
  supportScratchDirectory(root);
  return root;
}

function snapshotPath(root, filename) {
  if (typeof filename !== "string" || !SNAPSHOT.test(basename(filename)) ||
      resolve(filename) !== join(root, basename(filename))) throw new Error("Invalid help snapshot");
  return resolve(filename);
}

function decodeEnvelope(bytes) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const record = JSON.parse(text);
  const { format_version, prepared_at, expires_at, payload_json, attachment_sha256 } = record;
  if (format_version !== 1 || !Number.isSafeInteger(prepared_at) ||
      expires_at !== prepared_at + TTL || typeof payload_json !== "string" ||
      Buffer.byteLength(payload_json) > MAX_BODY ||
      (attachment_sha256 !== undefined && !/^[a-f0-9]{64}$/u.test(attachment_sha256)) ||
      JSON.stringify({ format_version, prepared_at, expires_at, payload_json,
        ...(attachment_sha256 ? { attachment_sha256 } : {}) }) !== text) {
    throw new Error("Invalid help snapshot");
  }
  return record;
}

function pruneScratch(root, now) {
  const names = readdirSync(root).filter((name) => SNAPSHOT.test(name));
  let count = names.length;
  for (const name of names) {
    const path = join(root, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.mtimeMs > now - TTL) continue;
    try {
      const record = decodeEnvelope(readSupportScratch(path, MAX_ENVELOPE));
      if (record.expires_at > now) continue;
      const payload = JSON.parse(record.payload_json);
      validate(payload, !direct(payload));
      const current = lstatSync(path);
      if (current.dev !== stat.dev || current.ino !== stat.ino ||
          current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) continue;
      // Unlink the snapshot before releasing its reservation.
      unlinkSync(path);
      count--;
      if (record.attachment_sha256) {
        const sealed = path + ".age";
        if (lstatSync(sealed, { throwIfNoEntry: false }) &&
            sha(readSupportScratch(sealed, MAX_SEALED_HELP_BYTES)) === record.attachment_sha256) unlinkSync(sealed);
      }
      for (const suffix of [".draft", ".failed", ".consumed"]) {
        const marker = path + suffix;
        if (lstatSync(marker, { throwIfNoEntry: false }) &&
            readSupportScratch(marker, 64).toString() === sha(record.payload_json)) unlinkSync(marker);
      }
    } catch { /* Unsafe or concurrent files are left alone. */ }
  }
  if (count >= 32) throw new Error("Help scratch is full");
}

async function readHelpResponse(response) {
  if (response.redirected ||
      !/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "") ||
      Number(response.headers.get("content-length")) > 2048 || !response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) return null;
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function postHelp(payload, payloadJson, deps, attachment) {
  const controller = new AbortController();
  let timer;
  let rejection;
  try {
    const deadline = new Promise((resolveDeadline) => {
      timer = deps.setTimer(() => {
        resolveDeadline(rejection ?? "unconfirmed");
        controller.abort();
      }, 12_000);
    });
    const attempt = (async () => {
      const response = await deps.fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: attachment ? JSON.stringify({ ...payload, attachment: {
          filename: payload.reference_id + ".age", content_type: "application/octet-stream", encoding: "base64",
          sha256: attachment.sha256, data: attachment.bytes.toString("base64"),
        } }) : payloadJson,
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      if (attachment && [413, 415, 501].includes(response.status)) return "attachment-unavailable";
      if (response.status === 400 || response.status === 422) {
        rejection = "rejected";
        const result = await readHelpResponse(response);
        return result?.code === HELP_PRIVACY_REJECTION ? "unsafe" : rejection;
      }
      if (!response.ok) return "unconfirmed";
      const result = await readHelpResponse(response);
      // A real receipt may omit the probe flag or explicitly set it to false.
      const synthetic = result?.synthetic === undefined ? false : result.synthetic;
      if (result?.ok !== true || result.reference_id !== payload.reference_id ||
          synthetic !== (payload.synthetic === true)) return "unconfirmed";
      return attachment && result.attachment_sha256 !== attachment.sha256 ? "note-only" : "confirmed";
    })();
    return await Promise.race([deadline, attempt]);
  } catch {
    return rejection ?? "unconfirmed";
  } finally {
    deps.clearTimer(timer);
    controller.abort();
  }
}

export async function probeHelpIntake(productVersion, {
  fetch = globalThis.fetch, platform = process.platform, now = Date.now, random = randomBytes,
  setTimer = setTimeout, clearTimer = clearTimeout,
} = {}) {
  // Exercise the actual builders with fixed diagnostics. No manifest, journal,
  // doctor result, owner address, or credential enters this request.
  const observedAt = now();
  const observation = {
    completed: true,
    checks: [{ name: "Network", status: "ok" }],
    sources: [{ kind: "drive", state: "stale", reason_code: "SOURCE_STALE", schedule: "on" }],
    diagnostics: {
      brain_host: "brain.example.invalid",
      observed_at: new Date(observedAt).toISOString(),
      daily_sources: [{ kind: "drive", source: 1 }],
      update: { acceptance_failures: [{ name: "source freshness", reason_code: "projection-catching-up" }] },
    },
  };
  const digits = random(8).toString("hex").toUpperCase().match(/.{4}/gu);
  const payload = {
    schema_version: HELP_SCHEMA_VERSION, product_version: helpWireVersion(productVersion), platform,
    reference_id: "FB-" + digits.join("-"), reply_to: "owner@example.invalid",
    summary: buildHelpDiagnostics(observation, observedAt),
    diagnostics: buildHelpEvidence(observation, observedAt, undefined, { includeReasons: false }),
  };
  try { validate(payload); }
  catch { return "unconfirmed"; }
  const synthetic = { ...payload, reply_to: HELP_PROBE_REPLY, synthetic: true, contract_probe: true };
  return postHelp(synthetic, JSON.stringify(synthetic), { fetch, setTimer, clearTimer });
}

function draftContents(payload) {
  const { reference_id, reply_to, product_version, platform, summary, note, diagnostics } = payload;
  const subject = "Help with my Brain: " + reference_id;
  const body = [
    "Reference: " + reference_id, "Reply email: " + reply_to, "Brain version: " + product_version,
    "Computer: " + platform, "Summary: " + summary,
    ...(diagnostics ? ["Diagnostics:", diagnostics] : []),
    ...(note === undefined ? [] : ["Your note (optional): " + note]),
  ].join("\r\n");
  return { subject, body };
}

function mailUri(payload) {
  validate(payload, !direct(payload));
  const { subject, body } = draftContents(payload);
  const uri = "mailto:" + ADDRESS + "?subject=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
  // Keep the complete reviewed note together. The bounded URL is passed via
  // stdin on Windows, never through a shell command line.
  return uri.length <= 8000 && encodeURIComponent(payload.note ?? "").length <= 1800 ? uri : null;
}

function draftUnavailable(payload) {
  return "The email draft did not open. You can contact " + ADDRESS + " and include reference " +
    payload.reference_id + ". Your help note is still here.";
}

async function openReviewedDraft(uri, payload, deps) {
  let opened;
  try { opened = await deps.openDraft(uri); } catch { opened = false; }
  deps.write(opened ? "Your email app was asked to open a draft. Send it from your email app when you're ready." : draftUnavailable(payload));
  return { status: opened ? "draft" : "draft-unavailable" };
}

async function offerDraft(payload, deps, assistant = false) {
  const uri = mailUri(payload);
  if (!uri) {
    deps.write(TOO_LONG + " For help, email " + ADDRESS + " with reference " + payload.reference_id + ".");
    return { status: "draft-too-long" };
  }
  deps.write("Open email");
  deps.write(DRAFT_EXPLANATION);
  if (assistant || !/^open email$/iu.test(await deps.ask("Open email") ?? "")) {
    return { status: "draft-offered" };
  }
  return openReviewedDraft(uri, payload, deps);
}

export function askHelpInput(question, { input = process.stdin, output = process.stdout } = {}) {
  if (!input.isTTY || !output.isTTY || input.destroyed || input.readableEnded) return Promise.resolve(undefined);
  return new Promise((resolveAnswer) => {
    const reader = createInterface({ input, output, terminal: true });
    const timeout = setTimeout(() => reader.close(), 60_000);
    reader.once("close", () => {
      clearTimeout(timeout);
      resolveAnswer(undefined);
    });
    reader.once("SIGINT", () => reader.close());
    reader.question(question + " ", (answer) => {
      resolveAnswer(answer);
      reader.close();
    });
  });
}

export function readHelpReviewInput(input = process.stdin) {
  if (input.isTTY || input.destroyed || input.readableEnded) return Promise.resolve({});
  return new Promise((resolveInput) => {
    let text = "";
    const finish = (result) => {
      clearTimeout(timer);
      input.off("data", onData).off("end", onEnd).off("error", onError);
      input.pause();
      resolveInput(result);
    };
    const onError = () => finish({});
    const onEnd = () => {
      try {
        const { reply_to, note, routines } = JSON.parse(text);
        finish({ reply_to, note, ...(routines === undefined ? {} : { routines }) });
      } catch { finish({}); }
    };
    const onData = (chunk) => {
      text += chunk;
      if (Buffer.byteLength(text) > 8192) finish({});
    };
    const timer = setTimeout(onError, 1000);
    input.setEncoding("utf8");
    input.on("data", onData).once("end", onEnd).once("error", onError);
  });
}

function openMailDraft(uri) {
  return openBrowser(uri, { timeoutMs: 4000 });
}

function killHelpCheckupTree(child, env) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || env.WINDIR || "C:\\Windows";
    const result = spawnSync(join(systemRoot, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(child.pid)], {
      env, stdio: "ignore", windowsHide: true, timeout: 1000,
    });
    if (result.status === 0) return;
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch { /* Fall back to the doctor process if the group is unavailable. */ }
  }
  try { child.kill("SIGKILL"); } catch { /* Doctor may have exited during cleanup. */ }
}

/** Run only ordinary read-only doctor, with no login, repair or desktop output.
 * A hard process deadline prevents a late receipt from changing reviewed bytes.
 * Nonzero doctor exits still have useful completed or partial receipts. */
export async function runReadOnlyHelpCheckup(manifestPath, {
  sealed = false,
  command = [process.execPath, fileURLToPath(new URL("./brain.mjs", import.meta.url)), "doctor", manifestPath,
    ...(sealed ? ["--sealed-help"] : [])],
  timeoutMs = 15 * 60_000, run = spawn, environment = process.env, progress,
} = {}) {
  const failure = code => Object.assign(new Error("Help checkup unavailable"), { code });
  if (!manifestPath) throw failure("CHECKUP_MANIFEST_MISSING");
  const env = localToolEnvironment(environment, { BRAIN_NO_WRANGLER_LOGIN: "1" });
  let child;
  try {
    const [executable, ...args] = command;
    child = run(executable, args, {
      env, stdio: "ignore", windowsHide: true, shell: false, detached: process.platform !== "win32",
    });
  } catch { throw failure("CHECKUP_FAILED"); }
  const heartbeat = progress && setInterval(() => progress("Your checkup is still running. Nothing has been sent."), 60_000);
  await new Promise((resolveCheckup, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(failure("CHECKUP_TIMEOUT"), { timeoutMs }));
      killHelpCheckupTree(child, env);
    }, timeoutMs);
    child.once("error", () => {
      clearTimeout(timer);
      reject(failure("CHECKUP_FAILED"));
    });
    child.once("exit", (_code, signal) => {
      clearTimeout(timer);
      if (signal) reject(failure("CHECKUP_FAILED"));
      else resolveCheckup();
    });
    progress?.("I’m checking your Brain. This can take up to 15 minutes. You’ll review the note before sending.");
  }).finally(() => clearInterval(heartbeat));
}

/** Parsed modes. Only the reviewed diagnostic projection enters the payload. */
export async function runSupportSend(options, overrides = {}) {
  const deps = {
    readJournal: previewSupportJournal, summarize: summarizeHelpJournal, platform: process.platform,
    write: console.log, ask: askHelpInput, now: Date.now, random: randomBytes, temp: tmpdir(),
    fetch: globalThis.fetch, openDraft: openMailDraft, setTimer: setTimeout, clearTimer: clearTimeout,
    ...overrides,
  };
  const local = (message, status = "local") => {
    deps.write(message);
    return status === "sent" ? { status, reference_id: payload.reference_id } : { status };
  };

  let payload;
  let payloadJson;
  let approvedPath;
  let attachment;
  const assistant = options.approvedPreview !== undefined;
  if (assistant) {
    try {
      if (options.prepare || options.diagnosisFailed || !/^[0-9a-f]{64}$/u.test(options.expectSha ?? "")) {
        throw new Error("Invalid approval");
      }
      approvedPath = snapshotPath(scratchRoot(deps.temp), options.approvedPreview);
      const bytes = readSupportScratch(approvedPath, MAX_ENVELOPE);
      if (sha(bytes) !== options.expectSha) throw new Error("Changed approval");
      const { prepared_at, expires_at, payload_json, attachment_sha256 } = decodeEnvelope(bytes);
      const now = deps.now();
      if (now < prepared_at || now >= expires_at) throw new Error("Expired approval");
      payloadJson = payload_json;
      payload = JSON.parse(payloadJson);
      validate(payload, options.openEmail === true && !direct(payload));
      if (JSON.stringify(payload) !== payloadJson) throw new Error("Noncanonical payload");
      if (options.openEmail) {
        if (direct(payload) && readSupportScratch(approvedPath + ".failed", 64).toString() !== sha(payloadJson)) {
          throw new Error("Draft was not offered");
        }
        const uri = mailUri(payload);
        if (!uri) return local(TOO_LONG, "draft-too-long");
        writeSupportScratch(approvedPath + ".draft", sha(payloadJson));
        deps.write(DRAFT_EXPLANATION);
        return openReviewedDraft(uri, payload, deps);
      }
      if (options.encrypt === true) {
        const attachmentBytes = readSupportScratch(approvedPath + ".age", MAX_SEALED_HELP_BYTES);
        if (attachmentBytes.length === 0 || sha(attachmentBytes) !== attachment_sha256) throw new Error("Changed attachment");
        attachment = { bytes: attachmentBytes, sha256: attachment_sha256 };
      }
      // Reserve before transport, including ambiguous failures and concurrent invocations.
      writeSupportScratch(approvedPath + ".consumed", sha(payloadJson));
      if (deps.now() >= expires_at || sha(readSupportScratch(approvedPath, MAX_ENVELOPE)) !== options.expectSha) {
        throw new Error("Approval changed during reservation");
      }
    } catch {
      return local(CHANGED, "changed");
    }
  } else {
    let savedReply;
    if (options.reply_to === undefined) {
      try { savedReply = deps.readReplyPreference?.(); } catch { /* Missing preference needs an address, never a guessed recipient. */ }
    }
    const reply = options.reply_to ?? (validReply(savedReply) && savedReply !== HELP_PROBE_REPLY ? savedReply : undefined)
      ?? (options.prepare ? undefined : await deps.ask("Where should the team reply?"));
    if (!validReply(reply)) {
      deps.write(NEED_ADDRESS);
      return local(KEPT, !options.prepare && reply === undefined ? "local" : "address-needed");
    }
    let summary;
    let journal;
    let journalError;
    let diagnostics;
    let bundle;
    let checkupError;
    let checkupAttemptError;
    const sealedHelp = helpEncryptionAvailable(deps.helpRecipients);
    const checkupOptions = { temp: deps.temp, now: deps.now, productVersion: deps.productVersion,
      sealedBinding: sealedHelp ? deps.readSealedBinding?.() : undefined };
    try { journal = deps.readJournal(); } catch (error) { journalError = error; }
    try {
      const receipt = (deps.readCheckup ?? readHelpCheckup)(checkupOptions);
      const text = typeof receipt === "string" ? receipt : receipt?.summary;
      diagnostics = typeof receipt === "object" ? receipt?.diagnostics : undefined;
      bundle = receipt?.bundle;
      if (options.diagnosisFailed && !text?.startsWith(INCOMPLETE)) diagnostics = undefined;
      summary = options.diagnosisFailed
        ? text?.startsWith(INCOMPLETE) ? text : INCOMPLETE
        : text ?? (journal === undefined ? UNAVAILABLE : deps.summarize(journal, false));
    } catch (error) { checkupError = error; summary = options.diagnosisFailed ? INCOMPLETE : UNAVAILABLE; }
    // Receipt loss/expiry must lead to a bounded observation, not an empty note.
    // This branch is preparation-only; approval always sends its frozen bytes.
    const needsCheckup = !diagnostics || !/^Brain base URL: /mu.test(diagnostics) || !/^Daily sources: /mu.test(diagnostics);
    const refreshedCheckup = Boolean((needsCheckup || checkupError || (sealedHelp && !bundle)) && deps.runCheckup);
    if (refreshedCheckup) {
      // Keep prepare stdout a single JSON document for the assistant.
      const progress = options.prepare ? console.error : deps.write;
      try { await deps.runCheckup({ sealed: sealedHelp, progress }); }
      catch (error) { checkupAttemptError = error; }
      try {
        const receipt = (deps.readCheckup ?? readHelpCheckup)(checkupOptions);
        if (!receipt?.summary || !receipt.diagnostics) throw Object.assign(new Error("Missing checkup result"), { code: "CHECKUP_NO_RESULT" });
        if (checkupAttemptError === undefined) summary = receipt.summary;
        diagnostics = receipt.diagnostics;
        if (!/^Checkup completion: completed$/mu.test(diagnostics)) {
          checkupAttemptError ??= { code: "CHECKUP_FAILED" };
        }
        bundle = receipt.bundle;
        checkupError = undefined;
      } catch (error) {
        checkupError = error;
        checkupAttemptError ??= Object.assign(new Error("Missing checkup result"), { code: "CHECKUP_NO_RESULT" });
      }
    }
    if (!diagnostics && deps.readLocalEvidence) {
      try {
        const localEvidence = deps.readLocalEvidence({ sealed: sealedHelp });
        diagnostics = buildHelpEvidence(localEvidence, deps.now());
        if (sealedHelp) bundle ??= collectHelpBundle(localEvidence, deps.now());
      }
      catch (error) {
        diagnostics = buildHelpEvidence({ diagnostics: { collection: [
          { part: "identity", status: "failed", code: error?.code },
        ] } }, deps.now());
      }
    }
    if (options.diagnosisFailed && !diagnostics) diagnostics = buildHelpEvidence({ completed: false,
      productVersion: deps.productVersion }, deps.now());
    if (options.diagnosisFailed && summary.startsWith(INCOMPLETE)) diagnostics = diagnostics.replace(/^Checkup completion: .+$/mu, "Checkup completion: interrupted");
    summary = completeHelpSummary(summary, journal);
    const gmail = gmailSetAsideOwnerCopy(gmailSetAsideFields(normalizeGmailSetAside(options.gmailSetAside)));
    if (gmail) summary += `\nGmail has ${gmail}.`;
    diagnostics = boundHelpEvidence(completeHelpEvidence(diagnostics, { journal, journalError, now: deps.now(),
      productVersion: deps.productVersion, checkupError, checkupAttemptError }));
    const routineRows = !refreshedCheckup && !options.diagnosisFailed && !checkupError && checkupAttemptError === undefined
      ? helpRoutineLines(options.routines, diagnostics, deps.now()) : [];
    if (options.prepare && !options.diagnosisFailed && checkupAttemptError === undefined && !needsCheckup && !checkupError) {
      if (routineRows.length) diagnostics = boundHelpEvidence(groupHelpReasons(diagnostics, routineRows));
    }
    const digits = deps.random(8).toString("hex").toUpperCase().match(/.{4}/gu);
    payload = {
      schema_version: HELP_SCHEMA_VERSION,
      product_version: helpWireVersion(deps.productVersion),
      platform: deps.platform,
      reference_id: "FB-" + digits.join("-"),
      summary,
      diagnostics,
      reply_to: reply,
      ...(options.note === undefined || options.note === "" ? {} : { note: options.note }),
    };
    // A Brain with a bank link adds its bank check to the same reviewed note:
    // one line per link and per account, in listed words only. It is read
    // here and nowhere else, and a failed read leaves the note as it was.
    if (!options.diagnosisFailed && deps.readBankHelp) {
      try {
        const { formatBankHelp } = await import("./worker/src/lib/help-bank-check.js");
        const observed = await deps.readBankHelp();
        for (const budget of [14000, 9000, 5000, 2500]) {
          const lines = formatBankHelp(observed, deps.now(), budget).diagnostics;
          if (!lines) break;
          const added = { ...payload, diagnostics: payload.diagnostics + "\n" + lines };
          if (Buffer.byteLength(added.diagnostics) <= HELP_MAX_DIAGNOSTICS_BYTES && Buffer.byteLength(JSON.stringify(added)) < MAX_BODY &&
              Buffer.byteLength(renderHelpReview(added)) < 24000) {
            payload = added;
            break;
          }
        }
      } catch { /* The ordinary note is complete without these lines. */ }
    }
    // Bound the final JSON and visible note together, after journal/run merging.
    // Keep section totals and collection failures even when detail lists overflow.
    let omitted = 0;
    const rows = payload.diagnostics.split("\n");
    while (Buffer.byteLength(JSON.stringify(payload)) >= MAX_BODY || Buffer.byteLength(renderHelpReview(payload)) >= 24000) {
      if (!omitHelpEvidenceDetail(rows)) break;
      omitted++;
      payload.diagnostics = [...rows, `Omitted detail rows: ${omitted}`].join("\n");
    }
    const manual = !direct(payload);
    try { validate(payload, manual); } catch { return local(manual ? UNSUPPORTED : UNSAFE, "invalid"); }
    payloadJson = JSON.stringify(payload);
    if (sealedHelp && bundle && !manual) {
      try {
        const attachmentBytes = await sealHelpBundle({ ...bundle, reference_id: payload.reference_id,
          schedules: [...(bundle.schedules ?? []), ...routineRows] }, deps.helpRecipients, deps.now());
        attachment = { bytes: attachmentBytes, sha256: sha(attachmentBytes) };
      } catch { /* The short note can still be reviewed and sent. */ }
    }
    if (options.prepare) {
      const now = deps.now();
      try {
        const root = scratchRoot(deps.temp);
        pruneScratch(root, now);
        const path = join(root, "help-" + deps.random(16).toString("hex") + ".json");
        if (attachment) {
          try { writeSupportScratch(path + ".age", attachment.bytes); }
          catch { attachment = undefined; }
        }
        const envelope = JSON.stringify({
          format_version: 1, prepared_at: now, expires_at: now + TTL, payload_json: payloadJson,
          ...(attachment ? { attachment_sha256: attachment.sha256 } : {}),
        });
        try { writeSupportScratch(path, envelope); }
        catch (error) {
          if (attachment) unlinkSync(path + ".age");
          throw error;
        }
        const prepared = {
          status: "prepared", path, sha256: sha(envelope), payload, review: renderHelpReview(payload, Boolean(attachment)),
          ...(attachment ? { question: SEALED_HELP_QUESTION, choices: SEALED_HELP_CHOICES } : {}),
          ...(manual ? { manual: UNSUPPORTED } : {}),
        };
        deps.write(JSON.stringify(prepared));
        return prepared;
      } catch {
        return local(CHANGED, "changed");
      }
    }
    deps.write(renderHelpReview(payload, Boolean(attachment)));
    if (manual) {
      deps.write(UNSUPPORTED);
      return offerDraft(payload, deps);
    }
    if (attachment) {
      deps.write(SEALED_HELP_CHOICES.join(" / "));
      const choice = await deps.ask(SEALED_HELP_QUESTION);
      if (choice === SEALED_HELP_CHOICES[1]) attachment = undefined;
      else if (choice !== SEALED_HELP_CHOICES[0]) return local(KEPT);
    } else {
      deps.write("Type yes to send or no to keep the note on this computer.");
      if (!/^y(?:es)?$/iu.test((await deps.ask(QUESTION))?.trim() ?? "")) return local(KEPT);
    }
  }

  deps.write("Sending your reviewed note\u2026");
  let result = await postHelp(payload, payloadJson, deps, attachment);
  const detail = shortCheckup(payload) ? " The note went out without a full checkup." : "";
  if (attachment && result === "confirmed") {
    return local("Sent encrypted. Reference " + payload.reference_id + "." + detail + " We'll reply by email.", "sent");
  }
  if (result === "attachment-unavailable") result = await postHelp(payload, payloadJson, deps);
  if (attachment && (["unconfirmed", "confirmed", "note-only"].includes(result))) {
    try {
      const path = join(scratchRoot(deps.temp), payload.reference_id + ".age");
      writeSupportScratch(path, attachment.bytes);
      deps.write("Attach this file to your email to Financial Brain support for " + payload.reference_id + ": " + path);
    } catch {
      deps.write("The encrypted file could not be saved. Reference " + payload.reference_id + ".");
    }
  }
  if (result === "confirmed" || result === "note-only") {
    return local("Sent. Reference " + payload.reference_id + "." + detail + " A team member will reply by email.", "sent");
  }
  if (result === "unsafe") return local(UNSAFE, "invalid");
  if (result === "rejected") {
    const { subject, body } = draftContents(payload);
    deps.write(`${REJECTED}\nTo: ${ADDRESS}\nSubject: ${subject}\n\n${body}`);
  } else {
    deps.write("Sending could not be confirmed. Keep reference " + payload.reference_id +
      ". You can open an email with this same reviewed note.");
  }
  if (assistant && mailUri(payload)) {
    try { writeSupportScratch(approvedPath + ".failed", sha(payloadJson)); }
    catch { return local(draftUnavailable(payload), "draft-unavailable"); }
  }
  return offerDraft(payload, deps, assistant);
}
