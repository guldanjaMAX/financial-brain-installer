import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { windowsFileChildEnvironment } from "./operations/current-user-file.mjs";
import { previewSupportJournal, readSupportScratch, supportScratchDirectory, writeSupportScratch } from "./support-journal.mjs";

const ENDPOINT = "https://financialbrain.ai/api/help-intake";
const ADDRESS = "help@financialbrain.ai";
const COMPUTERS = new Map([["darwin", "Mac"], ["win32", "Windows"], ["linux", "Linux"]]);
const VERSION = /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,3})?$/u;
const REFERENCE = /^FB-(?:[A-F0-9]{4}-){3}[A-F0-9]{4}$/u;
const SNAPSHOT = /^help-[0-9a-f]{32}\.json$/u;
const TTL = 600_000;
const MAX_BODY = 12_000;
const MAX_ENVELOPE = 26_000;
const QUESTION = "Send this to the Financial Brain team?";
const KEPT = "Kept on this computer. Nothing was sent.";
const CHANGED = "The note changed. Please review the current note before sending.";
const NEED_ADDRESS = "Add the email address where you\u2019d like the team to reply, then review the note before sending.";
const UNSAFE = "This note may include private information. Remove it and review the note again before sending.";
const UNSUPPORTED = "This version cannot send a help note directly. You can review a short note here and open an email to the team.";
const DRAFT_EXPLANATION = "This opens a draft to help@financialbrain.ai. Check the From address, then send it in your email app.";
const TOO_LONG = "This note is too long for an email link. Shorten it here, then review it again before sending.";
const REVIEW_REJECTIONS = new Map([
  [400, UNSAFE],
  [422, UNSAFE],
]);

const REFRESH = "The daily refresh needs attention.";
const CONNECTION = "The connection needs review. Help is still needed.";
const FIGURE = "A figure needs review. No financial records are included in this note.";
const INCOMPLETE = "The check did not finish. Help is still needed.";
const EMPTY = "No recent issue note is available. Help is still needed.";
const GENERIC = "An issue needs review.";
const PHRASES = new Set([REFRESH, CONNECTION, FIGURE, INCOMPLETE, EMPTY, GENERIC]);
const CONNECTION_CHECKS = new Set(["network", "cloudflare-sign-in", "google-connection", "bank-feed-redirect"]);
const CREDENTIAL_INDICATOR = /(?:password|passcode|\bPIN\b|secret|sign[ -]?in code|recovery code|authorization|bearer|credential|(?:api|admin|access|private)[ _-]?key|token)/iu;

export function summarizeHelpJournal(content, diagnosisFailed) {
  if (diagnosisFailed) return INCOMPLETE;
  const events = content.trim().split("\n").filter(Boolean).slice(-5);
  if (!events.length) return EMPTY;
  return [...new Set(events.reverse().map((line) => {
    const event = JSON.parse(line);
    if (event.command === "schedule" || event.source === "scheduler") return REFRESH;
    if (event.error_code === "AUTH_REQUIRED" || CONNECTION_CHECKS.has(event.doctor_check)) return CONNECTION;
    if (event.command === "financial-picture") return FIGURE;
    if (event.command === "doctor") return INCOMPLETE;
    return GENERIC;
  }))].join("\n");
}

function safeText(text) {
  const normalized = text.normalize("NFKC");
  return !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(normalized.replace(/\n/g, "")) &&
    !CREDENTIAL_INDICATOR.test(normalized) &&
    !/[\p{L}\p{N}_+/=-]{24,}|\p{N}(?:[ ._\-()]*\p{N}){6}|\p{Sc}|\b\d+[.,]\d{2}\b/u.test(normalized) &&
    !/\b(?:balance|amount|account|routing|iban|swift|usd|cad|eur|gbp)\s*(?:[:#=-]|\d)|\d\s*(?:dollars|usd|cad|eur|gbp)\b/iu.test(normalized) &&
    !/[@\\/]|(?:[a-z0-9-]+\.)+[a-z]{2,}\b|\b(?:https?|mailto|file|www)\s*:/iu.test(normalized);
}

function validReply(value) {
  if (typeof value !== "string" || value.length > 254 || !/^[\x21-\x7e]+$/u.test(value)) return false;
  const local = value.split("@")[0];
  return local.length <= 64 && !CREDENTIAL_INDICATOR.test(local) &&
    /^[A-Za-z0-9!#$%&'*+\/=?^_{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+\/=?^_{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/u.test(value) &&
    !/\d(?:[._+-]*\d){6}/u.test(value);
}

function direct(payload) {
  return VERSION.test(payload.product_version) && COMPUTERS.has(payload.platform);
}

function validate(payload, manual = false) {
  const { schema_version, product_version, platform, reference_id, summary, reply_to, note } = payload;
  const keys = ["schema_version", "product_version", "platform", "reference_id", "summary", "reply_to"];
  if (!keys.every((key) => Object.hasOwn(payload, key)) ||
      Object.keys(payload).some((key) => !keys.includes(key) && key !== "note") ||
      schema_version !== 1 || typeof product_version !== "string" ||
      typeof platform !== "string" || (!manual && !direct(payload)) ||
      (manual && (!/^[a-z0-9.-]{1,32}$/iu.test(product_version) || !/^[a-z0-9]{1,16}$/u.test(platform))) ||
      typeof reference_id !== "string" || !REFERENCE.test(reference_id) ||
      typeof summary !== "string" || summary.length > 4000 ||
      !summary.split("\n").every((line) => PHRASES.has(line)) || !safeText(summary) ||
      !validReply(reply_to) ||
      (Object.hasOwn(payload, "note") && (typeof note !== "string" || note.length > 1000 || !safeText(note))) ||
      Buffer.byteLength(JSON.stringify(payload)) > MAX_BODY) throw new Error("Invalid help payload");
}

export function renderHelpReview(payload) {
  return [
    "Help with my Brain",
    "Only the note shown here will be sent. Please leave out passwords, sign-in codes, balances, account numbers, file contents and private messages.",
    "To: " + ADDRESS,
    "Reply email: " + payload.reply_to,
    "Reference: " + payload.reference_id,
    "Brain version: " + payload.product_version,
    "Computer: " + (COMPUTERS.get(payload.platform) ?? payload.platform) + " (" + payload.platform + ")",
    "Note format: " + payload.schema_version,
    "Summary: " + payload.summary,
    "Your note (optional): " + (payload.note ?? "None"),
    "Nothing has been sent.",
  ].join("\n");
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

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
  const { format_version, prepared_at, expires_at, payload_json } = record;
  if (format_version !== 1 || !Number.isSafeInteger(prepared_at) ||
      expires_at !== prepared_at + TTL || typeof payload_json !== "string" ||
      Buffer.byteLength(payload_json) > MAX_BODY ||
      JSON.stringify({ format_version, prepared_at, expires_at, payload_json }) !== text) {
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
      for (const suffix of [".draft", ".failed", ".consumed"]) {
        const marker = path + suffix;
        if (lstatSync(marker, { throwIfNoEntry: false }) &&
            readSupportScratch(marker, 64).toString() === sha(record.payload_json)) unlinkSync(marker);
      }
    } catch { /* Unsafe or concurrent files are left alone. */ }
  }
  if (count >= 32) throw new Error("Help scratch is full");
}

async function confirmed(response, reference) {
  if (!Number.isInteger(response.status) || response.status < 200 ||
      response.status >= 300 || response.redirected ||
      !/^application\/json(?:\s*;|$)/iu.test(response.headers.get("content-type") ?? "") ||
      Number(response.headers.get("content-length")) > 2048 || !response.body) return false;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2048) return false;
      chunks.push(value);
    }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    return value?.ok === true && value.reference_id === reference;
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function send(payload, payloadJson, deps) {
  validate(payload);
  deps.write("Sending your reviewed note\u2026");
  const controller = new AbortController();
  let timer;
  try {
    const deadline = new Promise((resolveDeadline) => {
      timer = deps.setTimer(() => {
        resolveDeadline(false);
        controller.abort();
      }, 12_000);
    });
    const attempt = (async () => {
      const response = await deps.fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payloadJson,
        credentials: "omit",
        redirect: "error",
        signal: controller.signal,
      });
      // A review rejection must never become an alternate delivery path.
      return REVIEW_REJECTIONS.get(response.status) ?? await confirmed(response, payload.reference_id);
    })();
    return await Promise.race([deadline, attempt]);
  } catch {
    return false;
  } finally {
    deps.clearTimer(timer);
    controller.abort();
  }
}

function mailUri(payload) {
  validate(payload, !direct(payload));
  const { reference_id, reply_to, product_version, platform, summary, note } = payload;
  const subject = "Help with my Brain: " + reference_id;
  const body = [
    "Reference: " + reference_id, "Reply email: " + reply_to, "Brain version: " + product_version,
    "Computer: " + platform, "Summary: " + summary,
    ...(note === undefined ? [] : ["Your note (optional): " + note]),
  ].join("\r\n");
  const uri = "mailto:" + ADDRESS + "?subject=" + encodeURIComponent(subject) + "&body=" + encodeURIComponent(body);
  return uri.length <= 1800 ? uri : null;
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
    deps.write(TOO_LONG);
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
        const { reply_to, note } = JSON.parse(text);
        finish({ reply_to, note });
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
  const windows = process.platform === "win32";
  const env = windows ? windowsFileChildEnvironment() : Object.fromEntries(
    ["PATH", "HOME", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "LANG"]
      .filter((name) => process.env[name]).map((name) => [name, process.env[name]]),
  );
  if (windows && !isAbsolute(env.SystemRoot ?? "")) return false;
  const command = windows
    ? join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const args = windows
    ? ["-NoProfile", "-NonInteractive", "-Command", "try { Start-Process -FilePath ([Console]::In.ReadToEnd()) -ErrorAction Stop } catch { exit 1 }"]
    : [uri];
  return new Promise((resolveOpen) => {
    const child = spawn(command, args, { env, shell: false, windowsHide: true,
      stdio: [windows ? "pipe" : "ignore", "ignore", "ignore"] });
    const timer = setTimeout(() => {
      child.kill();
      resolveOpen(false);
    }, 4000);
    const finish = (opened) => {
      clearTimeout(timer);
      resolveOpen(opened);
    };
    child.once("error", () => finish(false));
    child.once("exit", (code) => finish(code === 0));
    if (windows) {
      child.stdin.on("error", () => finish(false));
      child.stdin.end(uri);
    }
  });
}

/** Parsed modes. No Brain or connector credentials enter this flow. */
export async function runSupportSend(options, overrides = {}) {
  const deps = {
    readJournal: previewSupportJournal, summarize: summarizeHelpJournal, platform: process.platform,
    write: console.log, ask: askHelpInput, now: Date.now, random: randomBytes, temp: tmpdir(),
    fetch: globalThis.fetch, openDraft: openMailDraft, setTimer: setTimeout, clearTimer: clearTimeout,
    ...overrides,
  };
  const local = (message, status = "local") => {
    deps.write(message);
    return { status };
  };

  let payload;
  let payloadJson;
  let approvedPath;
  const assistant = options.approvedPreview !== undefined;
  if (assistant) {
    try {
      if (options.prepare || options.diagnosisFailed || !/^[0-9a-f]{64}$/u.test(options.expectSha ?? "")) {
        throw new Error("Invalid approval");
      }
      approvedPath = snapshotPath(scratchRoot(deps.temp), options.approvedPreview);
      const bytes = readSupportScratch(approvedPath, MAX_ENVELOPE);
      if (sha(bytes) !== options.expectSha) throw new Error("Changed approval");
      const { prepared_at, expires_at, payload_json } = decodeEnvelope(bytes);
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
      // Reserve before transport, including ambiguous failures and concurrent invocations.
      writeSupportScratch(approvedPath + ".consumed", sha(payloadJson));
      if (deps.now() >= expires_at || sha(readSupportScratch(approvedPath, MAX_ENVELOPE)) !== options.expectSha) {
        throw new Error("Approval changed during reservation");
      }
    } catch {
      return local(CHANGED, "changed");
    }
  } else {
    const reply = options.reply_to ?? (options.prepare ? undefined : await deps.ask("Where should the team reply?"));
    if (!validReply(reply)) {
      deps.write(NEED_ADDRESS);
      return local(KEPT, !options.prepare && reply === undefined ? "local" : "address-needed");
    }
    let summary;
    try { summary = deps.summarize(deps.readJournal(), options.diagnosisFailed); }
    catch { summary = INCOMPLETE; }
    const digits = deps.random(8).toString("hex").toUpperCase().match(/.{4}/gu);
    payload = {
      schema_version: 1,
      product_version: deps.productVersion,
      platform: deps.platform,
      reference_id: "FB-" + digits.join("-"),
      summary,
      reply_to: reply,
      ...(options.note === undefined || options.note === "" ? {} : { note: options.note }),
    };
    const manual = !direct(payload);
    try { validate(payload, manual); } catch { return local(manual ? UNSUPPORTED : UNSAFE, "invalid"); }
    payloadJson = JSON.stringify(payload);
    if (options.prepare) {
      const now = deps.now();
      try {
        const root = scratchRoot(deps.temp);
        pruneScratch(root, now);
        const path = join(root, "help-" + deps.random(16).toString("hex") + ".json");
        const envelope = JSON.stringify({
          format_version: 1, prepared_at: now, expires_at: now + TTL, payload_json: payloadJson,
        });
        writeSupportScratch(path, envelope);
        const prepared = {
          status: "prepared", path, sha256: sha(envelope), payload, review: renderHelpReview(payload),
          ...(manual ? { manual: UNSUPPORTED } : {}),
        };
        deps.write(JSON.stringify(prepared));
        return prepared;
      } catch {
        return local(CHANGED, "changed");
      }
    }
    deps.write(renderHelpReview(payload));
    if (manual) {
      deps.write(UNSUPPORTED);
      return offerDraft(payload, deps);
    }
    deps.write("Type yes to send or no to keep the note on this computer.");
    if (!/^y(?:es)?$/iu.test((await deps.ask(QUESTION))?.trim() ?? "")) return local(KEPT);
  }

  const result = await send(payload, payloadJson, deps);
  if (result === true) {
    return local("Sent. Reference " + payload.reference_id + ". A team member will reply by email.", "sent");
  }
  if (typeof result === "string") return local(result, "invalid");
  deps.write("Sending could not be confirmed. Keep reference " + payload.reference_id +
    ". You can open an email with this same reviewed note.");
  if (assistant && mailUri(payload)) {
    try { writeSupportScratch(approvedPath + ".failed", sha(payloadJson)); }
    catch { return local(draftUnavailable(payload), "draft-unavailable"); }
  }
  return offerDraft(payload, deps, assistant);
}
