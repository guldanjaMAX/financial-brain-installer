import { CURRENT_VERSION } from './helpers/package-version.mjs';
import { helpWireVersion } from '../worker/src/lib/version.js';
import assert from "node:assert/strict";
import vm from "node:vm";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync,
  unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { previewSupportJournal, recordSupportEvent } from "../support-journal.mjs";
import { askHelpInput, probeHelpIntake, runSupportSend, renderHelpReview, summarizeHelpJournal } from "../support-send.mjs";
import { GOOGLE_PROVIDER_REASON_CODES, SOURCE_DETAIL_CLASSES,
  SOURCE_DETAIL_OPERATIONS, validHelpEvidence } from "../help-intake-contract.mjs";
import * as sourceReceipt from "../worker/src/lib/source-receipt.js";

import { cmdDoctor } from "../brain.mjs";
import { ownerCloudSyncRows } from "../operations/owner-checklist.mjs";
import { cliTestEnvironment } from "./helpers/cli-test-environment.mjs";

const noCheckup = (summary, code = "unknown") => [summary, "Checkup items: unavailable",
  "Source freshness: unknown", "Bank connection: unknown", "Claude answers: unknown",
  "Update state: unknown", "Last error code: " + code].join("\n");

const reply = "owner@example.invalid";
const reference = "FB-ABAB-ABAB-ABAB-ABAB";
function fixture(options = {}) {
  const lines = [];
  const calls = [];
  const deps = {
    readJournal: () => '{"command":"schedule","error_code":"SCHEDULE_RUN_FAILED"}\n',
    productVersion: CURRENT_VERSION,
    platform: "win32",
    now: () => 1795890000000,
    random: (length) => Buffer.alloc(length, 0xab),
    write: (line) => lines.push(line),
    ask: async (question) => question.startsWith("Where") ? reply : "yes",
    fetch: async (...args) => {
      calls.push(args);
      return Response.json({ ok: true, reference_id: reference });
    },
    openDraft: async () => assert.fail("unexpected draft"),
    ...options,
  };
  return { deps, lines, calls };
}

test("explicit consent posts precisely the displayed note to the fixed intake", async () => {
  const { deps, lines, calls } = fixture();
  const result = await runSupportSend({}, deps);
  assert.equal(result.status, "sent");
  assert.equal(calls.length, 1);
  const [[url, request]] = calls;
  assert.equal(url, "https://financialbrain.ai/api/help-intake");
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "error");
  assert.equal(request.credentials, "omit");
  assert.deepEqual(request.headers, { "Content-Type": "application/json" });
  assert.equal(lines[0], renderHelpReview(JSON.parse(request.body)));
  assert.match(lines[0], /The daily refresh needs attention/);
  assert.match(lines[0], /Reply email: owner@example.invalid/);
  assert.equal(lines.at(-1), `Sent. Reference ${reference}. A team member will reply by email.`);
});

for (const answer of ["no", undefined, "cancel", "yes please"]) {
  test(`consent ${answer} keeps the reviewed note local`, async () => {
    let asked = 0;
    const { deps, lines, calls } = fixture({
      ask: async (question) => {
        if (question.startsWith("Where")) return reply;
        assert.equal(question, "Send this to the Financial Brain team?");
        asked++;
        return answer;
      },
    });
    const result = await runSupportSend({}, deps);
    assert.equal(result.status, "local");
    assert.equal(asked, 1);
    assert.match(lines[0], /^Help with my Brain/);
    assert.equal(lines.at(-2), "Type yes to send or no to keep the note on this computer.");
    assert.equal(lines.at(-1), "Kept on this computer. Nothing was sent.");
    assert.equal(calls.length, 0);
  });
}

function scratch(t) {
  const temp = mkdtempSync(join(tmpdir(), "brain-help-test-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return temp;
}

function approval(prepared) {
  return { approvedPreview: prepared.path, expectSha: prepared.sha256 };
}

test("prepare freezes exact payload, and concurrent/repeated approvals reserve one POST", async (t) => {
  const temp = scratch(t);
  const { deps, lines, calls } = fixture({ temp });
  const prepared = await runSupportSend({ prepare: true, reply_to: reply, note: "The check stopped & showed a blank page." }, deps);
  assert.equal(prepared.status, "prepared");
  assert.deepEqual(JSON.parse(lines[0]), prepared);
  assert.equal(calls.length, 0);
  const bytes = readFileSync(prepared.path);
  const envelope = JSON.parse(bytes);
  assert.deepEqual(Object.keys(envelope), ["format_version", "prepared_at", "expires_at", "payload_json"]);
  assert.equal(envelope.expires_at - envelope.prepared_at, 600_000);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), prepared.sha256);
  assert.equal(prepared.review, renderHelpReview(JSON.parse(envelope.payload_json)));
  deps.readJournal = () => assert.fail("approved run reread the journal");
  deps.ask = () => assert.fail("approved run prompted");
  const results = await Promise.all([runSupportSend(approval(prepared), deps), runSupportSend(approval(prepared), deps)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ["changed", "sent"]);
  assert.equal((await runSupportSend(approval(prepared), deps)).status, "changed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].body, envelope.payload_json);
});

for (const failure of ["digest", "bytes", "expired", "future", "wrong mode", "missing digest", "link", "unsafe"]) {
  test("snapshot rejects " + failure + " before transport", async (t) => {
    const temp = scratch(t);
    const { deps, lines, calls } = fixture({ temp });
    const prepared = await runSupportSend({ prepare: true, reply_to: reply }, deps);
    assert.equal(prepared.status, "prepared");
    const options = approval(prepared);
    const bytes = readFileSync(prepared.path);
    const envelope = JSON.parse(bytes);
    switch (failure) {
      case "digest": options.expectSha = "a".repeat(64); break;
      case "bytes": writeFileSync(prepared.path, bytes + " "); break;
      case "expired": deps.now = () => envelope.expires_at; break;
      case "future": deps.now = () => envelope.prepared_at - 1; break;
      case "wrong mode": options.prepare = true; break;
      case "missing digest": delete options.expectSha; break;
      case "link": {
        const target = join(temp, "target");
        writeFileSync(target, bytes, { mode: 0o600 });
        unlinkSync(prepared.path);
        if (process.platform === "win32") {
          linkSync(target, prepared.path);
        } else {
          symlinkSync(target, prepared.path);
        }
        break;
      }
      case "unsafe": {
        envelope.payload_json = JSON.stringify({ ...prepared.payload, note: "$" + "720.50" });
        const changed = JSON.stringify(envelope);
        writeFileSync(prepared.path, changed);
        options.expectSha = createHash("sha256").update(changed).digest("hex");
        break;
      }
    }
    deps.ask = () => assert.fail("approval asked for input");
    assert.equal((await runSupportSend(options, deps)).status, "changed");
    assert.match(lines.at(-1), /^The note changed\./);
    assert.equal(calls.length, 0);
    if (failure === "unsafe") {
      assert.equal((await runSupportSend({ ...options, openEmail: true }, deps)).status, "changed");
      assert.equal(calls.length, 0);
    }
  });
}

for (const field of ["note", "to"]) {
  test(`a rehashed approval cannot send a ${field === "note" ? "credential-bearing note" : "note to another recipient"}`, async t => {
    const { deps, calls, lines } = fixture({ temp: scratch(t) });
    const prepared = await runSupportSend({ prepare: true, reply_to: reply, note: "Please help with the checkup." }, deps);
    assert.equal(prepared.status, "prepared");
    const envelope = JSON.parse(readFileSync(prepared.path, "utf8"));
    const payload = JSON.parse(envelope.payload_json);
    payload[field] = field === "note" ? ["api", "key"].join("_") + "=" + ["fixture", "value"].join("-")
      : "other@example.invalid";
    envelope.payload_json = JSON.stringify(payload);
    const bytes = JSON.stringify(envelope);
    writeFileSync(prepared.path, bytes);
    const expectSha = createHash("sha256").update(bytes).digest("hex");
    let approvalClockReads = 0;
    deps.now = () => { approvalClockReads++; return envelope.prepared_at; };
    deps.ask = () => assert.fail("approval must not prompt");
    const result = await runSupportSend({ approvedPreview: prepared.path, expectSha }, deps);
    assert.equal(result.status, "changed");
    assert.equal(approvalClockReads, 1, "the rehashed snapshot reached approval validation");
    assert.match(lines.at(-1), /^The note changed\./);
    assert.equal(calls.length, 0);
    assert.equal(existsSync(prepared.path + ".consumed"), false);
    assert.equal(readFileSync(prepared.path, "utf8"), bytes);

    const green = fixture({ temp: scratch(t) });
    const safe = await runSupportSend({ prepare: true, reply_to: reply, note: "Please help with the checkup." }, green.deps);
    assert.equal(safe.status, "prepared");
    assert.match(safe.review, /^To: help@financialbrain\.ai$/mu);
    assert.equal((await runSupportSend(approval(safe), green.deps)).status, "sent");
    assert.equal(green.calls.length, 1, "the untampered reviewed note reaches the injected transport");
  });
}

test("mapper uses canonical metadata and no poison reaches review, POST, draft or output", async (t) => {
  const root = scratch(t);
  const poison = [
    ["api", "key", "never-copy"].join("_"),
    "$" + "129.80", ["1234", "5678"].join("-"), ["private", "sample.txt"].join("/"),
    "private synthetic subject", "private synthetic message", "raw synthetic error",
  ];
  const stamp = new Date("2026-11-28T12:00:00Z");
  recordSupportEvent({
    command: "schedule", source: "scheduler", errorCode: "SCHEDULE_RUN_FAILED",
    message: poison.join(" "), rawError: poison.join(" "),
  }, { root, now: stamp });
  let canonical;
  let draft;
  const { deps, lines } = fixture({
    readJournal: () => {
      canonical = previewSupportJournal({ root, now: stamp });
      return canonical;
    },
    ask: async (question) => question === "Open email" ? "Open email" : "yes",
    openDraft: async (uri) => { draft = uri; return true; },
  });
  let sent;
  deps.fetch = async (_, { body }) => { sent = body; return new Response(null, { status: 502 }); };
  assert.equal((await runSupportSend({ reply_to: reply }, deps)).status, "draft");
  assert.equal(JSON.parse(canonical).error_code, "SCHEDULE_RUN_FAILED");
  assert.match(lines[0], /The daily refresh needs attention/);
  assert.equal(JSON.parse(sent).summary, noCheckup("The daily refresh needs attention.", "SCHEDULE_RUN_FAILED"));
  assert.match(decodeURIComponent(draft), /The daily refresh needs attention/);
  for (const value of poison) {
    assert.ok(![canonical, ...lines, sent, decodeURIComponent(draft)].some((text) => text.includes(value)));
  }
});

test("known and unknown metadata map to bounded truthful phrases", () => {
  const rows = [
    [{ command: "doctor", doctor_check: "network" }, "The connection needs review. Help is still needed."],
    [{ command: "connect", error_code: "AUTH_REQUIRED" }, "The connection needs review. Help is still needed."],
    [{ command: "financial-picture" }, "A figure needs review. No financial records are included in this note."],
    [{ command: "doctor", doctor_check: "node" }, "The checkup result is unavailable. Help is still needed."],
    [{ command: "unknown" }, "An issue needs review."],
    [{ source: "scheduler" }, "The daily refresh needs attention."],
  ];
  for (const [event, expected] of rows) assert.equal(summarizeHelpJournal(JSON.stringify(event)), expected);
  assert.equal(summarizeHelpJournal(rows.map(([event]) => JSON.stringify(event)).join("\n")).split("\n").length, 5);
});

test("the Gmail help line is part of the approved payload and accepts only closed failure classes", async () => {
  const { deps, calls, lines } = fixture();
  const sent = await runSupportSend({ gmailSetAside: { provider_5xx: 2, malformed_mime: 1 } }, deps);
  assert.equal(sent.status, "sent");
  const payload = JSON.parse(calls[0][1].body);
  assert.equal(payload.summary.split("\n").at(-1), "Gmail has 3 set aside (malformed_mime, provider_5xx).");
  assert.equal(renderHelpReview(payload), lines[0]);
  const injected = fixture({ summarize: () => "Gmail has 3 set aside (private_subject)." });
  assert.equal((await runSupportSend({}, injected.deps)).status, "invalid");
  assert.equal(injected.calls.length, 0);
});

for (const [label, readJournal, diagnosisFailed, summary] of [
  ["empty", () => "", false, "No recent issue note is available. Help is still needed."],
  ["reader failure", () => { throw new Error("raw synthetic error"); }, false, "The checkup result is unavailable. Help is still needed."],
  ["diagnosis failure", () => '{"command":"schedule"}', true, "The check did not finish. Help is still needed."],
]) {
  test(label + " still sends after explicit consent", async () => {
    const { deps, calls, lines } = fixture({ readJournal });
    assert.equal((await runSupportSend({ diagnosisFailed }, deps)).status, "sent");
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(calls[0][1].body).summary, noCheckup(summary, label === "empty" ? "none" : "unknown"));
    assert.ok(lines[0].includes(summary));
    assert.ok(!lines.join("\n").includes("raw synthetic error"));
  });
}

test("missing or malformed reply has no transport or guessed identity", async () => {
  const { deps, calls, lines } = fixture({ ask: async () => assert.fail("prepare prompted") });
  for (const reply_to of [undefined, "owner@example.invalid\n", "owner1234567@example.invalid",
    ["admin", "key", "dummy@example.invalid"].join("_"),
    "x".repeat(65) + "@example.invalid", "owner@example.invalid\r\nCc: fake@example.invalid"]) {
    assert.equal((await runSupportSend({ prepare: true, reply_to }, deps)).status, "address-needed");
    assert.match(lines.at(-2), /^Add the email address/);
  }
  assert.equal(calls.length, 0);
});

test("unsafe notes fail before review, transport and draft; a fresh safe note can send", async () => {
  const { deps, lines, calls } = fixture();
  const poisons = [
    ["api", "key", "abcd"].join("_"),
    ["１２３", "４５６", "７"].join("-"),
    "a".repeat(36),
    "$" + "15.80",
    "12.50",
    "account: " + "22",
    ["https:", "", "example.invalid"].join("/"),
    "owner@example.invalid",
    "hidden\u202econtrol",
    "short\u0000text",
    "notes" + "\u200b" + "here",
    "a ".repeat(500) + "x",
  ];
  for (const note of poisons) {
    assert.equal((await runSupportSend({ reply_to: reply, note }, deps)).status, "invalid");
    assert.equal(lines.at(-1), "This note may include private information. Remove it and review the note again before sending.");
  }
  assert.equal(calls.length, 0);
  assert.equal((await runSupportSend({ reply_to: reply, note: "  Merci & hello 💡.  " }, deps)).status, "sent");
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0][1].body).note, "  Merci & hello 💡.  ");
});

test("noninteractive input cannot supply consent even when it contains yes", async () => {
  const input = Readable.from(["yes\n"]);
  const { deps, lines, calls } = fixture({
    ask: (question) => askHelpInput(question, { input, output: { isTTY: true } }),
  });
  assert.equal((await runSupportSend({ reply_to: reply }, deps)).status, "local");
  assert.match(lines[0], /^Help with my Brain/);
  assert.equal(lines.at(-1), "Kept on this computer. Nothing was sent.");
  assert.equal(input.readableDidRead, false);
  assert.equal(calls.length, 0);
});


for (const [label, response] of [
  ["bad gateway", () => new Response(null, { status: 502 })],
  ["unavailable", () => new Response(null, { status: 503 })],
  ["throttled", () => new Response(null, { status: 429 })],
  ["redirect", () => Response.redirect("https://example.invalid/")],
  ["wrong reference", () => Response.json({ ok: true, reference_id: "FB-AAAA-AAAA-AAAA-AAAA" })],
  ["missing ok", () => Response.json({ reference_id: reference })],
  ["HTML", () => new Response("<html>", { headers: { "content-type": "text/html" } })],
  ["oversize", () => Response.json({ ok: true, reference_id: reference, data: "x".repeat(2048) })],
  ["truncated", () => new Response('{"ok":true', { headers: { "content-type": "application/json" } })],
  ["offline", () => { throw new Error("private synthetic response"); }],
]) {
  test(label + " offers exactly one manual fallback with the same reference", async () => {
    let opened;
    const note = "The check stopped & showed a blank page.";
    const { deps, lines, calls } = fixture({
      ask: async (question) => {
        if (question === "Open email") {
          assert.equal(opened, undefined);
          assert.ok(lines.includes("Open email"));
          return "Open email";
        }
        return "y";
      },
      openDraft: async (uri) => { assert.equal(opened, undefined); opened = uri; return true; },
    });
    deps.fetch = async (...args) => { calls.push(args); return response(); };
    assert.equal((await runSupportSend({ reply_to: reply, note }, deps)).status, "draft");
    assert.equal(calls.length, 1);
    assert.match(lines.join("\n"), new RegExp("Sending could not be confirmed\\. Keep reference " + reference));
    assert.ok(!lines.some((line) => line.startsWith("Sent.") || line.includes("private synthetic response")));
    const uri = new URL(opened);
    assert.equal(uri.protocol + uri.pathname, "mailto:help@financialbrain.ai");
    assert.equal(uri.searchParams.get("subject"), "Help with my Brain: " + reference);
    assert.match(opened, /%26/);
    assert.equal(uri.searchParams.get("body"), [
      "Reference: " + reference, "Reply email: " + reply, `Brain version: ${helpWireVersion(CURRENT_VERSION)}`,
      "Computer: win32", "Summary: " + noCheckup("The daily refresh needs attention.", "SCHEDULE_RUN_FAILED"), "Diagnostics:", JSON.parse(calls[0][1].body).diagnostics, "Your note (optional): " + note,
    ].join("\r\n"));
    assert.equal(lines.at(-1), "Your email app was asked to open a draft. Send it from your email app when you're ready.");
  });
}

for (const stall of ["fetch", "body"]) {
  test("the hard deadline aborts a stalled " + stall + " without retrying", async () => {
    let expire;
    let startedBody = false;
    let signal;
    let attempts = 0;
    let cleared = false;
    const { deps, lines } = fixture({
      setTimer: (callback, ms) => { assert.equal(ms, 12_000); expire = callback; return 42; },
      clearTimer: (id) => { assert.equal(id, 42); cleared = true; },
      ask: async (question) => question === "Open email" ? undefined : "yes",
      fetch: async (_, request) => {
        attempts++;
        signal = request.signal;
        if (stall === "fetch") return new Promise(() => {});
        return new Response(new ReadableStream({ pull() { startedBody = true; return new Promise(() => {}); } }),
          { headers: { "content-type": "application/json" } });
      },
    });
    const done = runSupportSend({ reply_to: reply }, deps);
    await new Promise(setImmediate);
    assert.equal(attempts, 1);
    assert.equal(signal.aborted, false);
    assert.equal(startedBody, stall === "body");
    expire();
    assert.equal((await done).status, "draft-offered");
    assert.equal(signal.aborted, true);
    assert.equal(cleared, true);
    assert.equal(attempts, 1);
    assert.match(lines.join("\n"), /Sending could not be confirmed/);
  });
}

for (const status of [403, 413, 415, 503]) {
  test(`assistant draft after HTTP ${status} requires an offered action and preserves the reference`, async (t) => {
    const temp = scratch(t);
    let opened;
    const { deps, calls } = fixture({
      temp,
      ask: () => assert.fail("assistant prompted"),
      openDraft: (uri) => { assert.equal(opened, undefined); opened = uri; return false; },
    });
    deps.fetch = (...args) => { calls.push(args); return new Response(null, { status }); };
    const note = "The check stopped & showed a blank page.";
    const prepared = await runSupportSend({ reply_to: reply, prepare: true, note }, deps);
    assert.equal(prepared.status, "prepared");
    const options = approval(prepared);
    assert.equal((await runSupportSend({ ...options, openEmail: true }, deps)).status, "changed");
    assert.equal(calls.length, 0);
    assert.equal((await runSupportSend(options, deps)).status, "draft-offered");
    assert.equal(opened, undefined);
    assert.equal((await runSupportSend(options, deps)).status, "changed");
    assert.equal((await runSupportSend({ ...options, openEmail: true }, deps)).status, "draft-unavailable");
    const draft = new URL(opened);
    assert.equal(draft.searchParams.get("subject"), "Help with my Brain: " + reference);
    assert.ok(draft.searchParams.get("body").endsWith("Your note (optional): " + note));
    assert.equal((await runSupportSend({ ...options, openEmail: true }, deps)).status, "changed");
    assert.equal(calls.length, 1);
  });
}

test("1000 UTF-16 units can send intact but a long fallback stays local", async () => {
  const note = "💡 ".repeat(333) + ".";
  assert.equal(note.length, 1000);
  const { deps, calls, lines } = fixture({ ask: async () => "yes" });
  deps.fetch = async (...args) => { calls.push(args); return new Response(null, { status: 503 }); };
  assert.equal((await runSupportSend({ reply_to: reply, note }, deps)).status, "draft-too-long");
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0][1].body).note, note);
  assert.match(lines.at(-1), /^This note is too long for an email link\./);
});

test("unsupported platforms and versions allow only a reviewed manual action", async () => {
  for (const [platform, productVersion] of [["freebsd", "0.4.36"], ["win32", "0.4.36-preview.1"]]) {
    const { deps, calls, lines } = fixture({ platform, productVersion, ask: async () => undefined });
    assert.equal((await runSupportSend({ reply_to: reply }, deps)).status, "draft-offered");
    assert.ok(lines[0].includes(productVersion));
    assert.ok(lines[0].includes(platform));
    assert.match(lines[1], /^This version cannot send a help note directly\./);
    assert.equal(calls.length, 0);
  }
});

test("a development package sends a v1 prerelease label with the exact approved note", async () => {
  const note = "  Please help with the next setup step.  ";
  const { deps, calls, lines } = fixture({ productVersion: "0.4.46-pre" });
  assert.equal((await runSupportSend({ reply_to: reply, note }, deps)).status, "sent");
  assert.equal(calls.length, 1);
  const payload = JSON.parse(calls[0][1].body);
  assert.equal(payload.product_version, "0.4.46-alpha.0");
  assert.equal(payload.note, note);
  assert.equal(lines[0], renderHelpReview(payload));
});


test("a validation rejection prints the complete reviewed draft", async () => {
  for (const status of [400, 422]) {
    const { deps, lines } = fixture({ ask: async () => "yes" });
    deps.fetch = async () => Response.json({ code: "INVALID_PAYLOAD", error: "Please prepare the note again." }, { status });
    await runSupportSend({ reply_to: reply, note: "Help with the checkup." }, deps);
    const output = lines.slice(1).join("\n");
    assert.match(output, /Could not send\. Here is the note so you can email it to help@financialbrain\.ai/);
    assert.match(output, /Help with the checkup\./);
    assert.doesNotMatch(output, /may include private information|Sending could not be confirmed/);
  }
});

test("the shared help schema matches the site revision and the product's diagnostic allowlists", () => {
  const schema = readFileSync(new URL("../help-intake-contract.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const workerSchema = readFileSync(new URL("../worker/src/lib/help-intake-contract.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.equal(workerSchema, schema, "The Worker and tools must use the same help contract");
  assert.equal(createHash("sha256").update(schema).digest("hex"),
    "631b2ca0acd8392d9703d97c4a5bc36d373124c3e81c13ab05cea9effca0ff45",
    "Copy the same schema and update both repos' contract pins together");
  assert.deepEqual(SOURCE_DETAIL_OPERATIONS, sourceReceipt.SOURCE_DETAIL_OPERATIONS);
  const localReviewClasses = ["removal_hold", "removal_kept", "identity_review", "family_review", "item_retry", "unread_hold"];
  assert.deepEqual(SOURCE_DETAIL_CLASSES, sourceReceipt.SOURCE_DETAIL_CLASSES.filter(code => !localReviewClasses.includes(code)));
  assert.deepEqual(sourceReceipt.SOURCE_DETAIL_CLASSES.filter(code => !SOURCE_DETAIL_CLASSES.includes(code)), localReviewClasses);
  assert.deepEqual(GOOGLE_PROVIDER_REASON_CODES, sourceReceipt.GOOGLE_PROVIDER_REASON_CODES);
});

test("synthetic help sends the real diagnostic projection and requires an exact synthetic receipt", async () => {
  const options = { platform: "win32", now: () => Date.UTC(2026, 11, 5, 12), random: n => Buffer.alloc(n, 0xab) };
  const peer = process.env.BRAIN_HELP_SITE_CHECKOUT;
  const route = peer && await import(pathToFileURL(join(peer, "app/api/help-intake/route.ts")).href);
  const priorFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail("no network or email provider may be contacted");
  try {
    for (const [receipt, expected] of [[{ synthetic: true }, "confirmed"], [{}, "unconfirmed"],
      [{ synthetic: true, reference_id: "FB-AAAA-AAAA-AAAA-AAAA" }, "unconfirmed"], [null, "rejected"]]) {
      let posted = false;
      const status = await probeHelpIntake("0.4.40", { ...options, async fetch(url, init) {
        posted = true;
        assert.equal(url, "https://financialbrain.ai/api/help-intake");
        assert.equal(init.credentials, "omit");
        assert.equal(init.redirect, "error");
        const body = JSON.parse(init.body);
        assert.equal(body.synthetic, true);
        assert.equal(body.contract_probe, true);
        assert.equal(body.reply_to, "help-probe@example.invalid");
        assert.equal(body.reference_id, reference);
        assert.ok(validHelpEvidence(body.diagnostics));
        assert.match(body.diagnostics, /Brain base URL: https:\/\/brain\.example\.invalid/);
        assert.match(body.diagnostics, /Update acceptance: source freshness \(projection-catching-up\)/);
        if (route && expected === "confirmed") {
          const peerSchema = readFileSync(join(peer, "help-intake-contract.mjs"), "utf8").replace(/\r\n/g, "\n");
          assert.equal(peerSchema, readFileSync(new URL("../help-intake-contract.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n"));
          assert.deepEqual(body, JSON.parse(readFileSync(join(peer, "test/fixtures/help-intake-synthetic.json"), "utf8")));
          return route.POST(new Request(url, init));
        }
        return receipt ? Response.json({ ok: true, reference_id: body.reference_id, ...receipt })
          : Response.json({ code: "INVALID_DIAGNOSTICS" }, { status: 400 });
      } });
      assert.equal(status, expected);
      assert.equal(posted, true);
    }
  } finally {
    globalThis.fetch = priorFetch;
  }
});

test("a privacy rejection from intake cannot be routed through email", async (t) => {
  const temp = scratch(t);
  const { deps, calls, lines } = fixture({ temp, ask: () => assert.fail("unexpected prompt") });
  deps.fetch = (...args) => {
    calls.push(args);
    return Response.json({ code: "UNSAFE_CONTENT", error: "This note may include private information. Remove it and review the note again before sending." }, { status: 400 });
  };
  const prepared = await runSupportSend({ reply_to: reply, prepare: true }, deps);
  assert.equal(prepared.status, "prepared");
  assert.equal((await runSupportSend(approval(prepared), deps)).status, "invalid");
  assert.match(lines.at(-1), /may include private information/);
  assert.ok(!lines.includes("Open email"));
  assert.equal((await runSupportSend({ ...approval(prepared), openEmail: true }, deps)).status, "changed");
  assert.equal(calls.length, 1);
});


test("native readline handles EOF and Ctrl-C without returning consent", async () => {
  for (const cancel of [(input) => input.end(), (input) => input.write("\x03")]) {
    const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
    const output = Object.assign(new PassThrough(), { isTTY: true });
    let shown = "";
    output.on("data", (data) => { shown += data; });
    const answer = askHelpInput("Send this to the Financial Brain team?", { input, output });
    cancel(input);
    assert.equal(await answer, undefined);
    assert.match(shown, /Send this to the Financial Brain team\?/);
    input.destroy();
    output.destroy();
  }
});

test("public command protects local modes and sends an approved prepared body through a fake intake", (t) => {
  const root = scratch(t);
  const preload = join(root, "no-live-network.mjs");
  const sink = join(root, "posted.json");
  const syntheticKey = join(root, "synthetic-never-created.key");
  writeFileSync(preload, [
    'import os from "node:os";',
    'import fs from "node:fs";',
    'import http from "node:http";',
    'import https from "node:https";',
    'import cp from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'os.tmpdir = () => ' + JSON.stringify(root) + ';',
    'http.request = https.request = http.get = https.get = () => { process.exit(91); };',
    'cp.spawn = () => { process.exit(94); };',
    'cp.spawnSync = (command, args, options) => {',
    '  if (/icacls\\.exe$/i.test(command)) return { status: 0 };',
    // The 0.4.38 .brain ACL probe is the only PowerShell child allowed: the exact
    // System32 binary, flags and target. It reports a healthy inheritable DACL.
    '  if (/\\\\System32\\\\WindowsPowerShell\\\\v1\\.0\\\\powershell\\.exe$/i.test(command) &&',
    '      JSON.stringify(args.slice(0, 4)) === \'["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand"]\' &&',
    '      args.length === 5 && options?.shell === false && options?.env?.BRAIN_ACL_DIRECTORY === ' + JSON.stringify(join(root, ".brain")) + ')',
    '    return { status: 0, stdout: Buffer.from(\'{"sid":"S-1-5-21-1-2-3-1001","protected":true,"inheritable":true}\') };',
    '  process.exit(94);',
    '};',
    'const check = (path) => { if (path === ' + JSON.stringify(syntheticKey) + ') process.exit(92); };',
    'const read = fs.readFileSync;',
    'fs.readFileSync = (path, ...args) => { check(path); return read(path, ...args); };',
    'syncBuiltinESMExports();',
    'globalThis.fetch = async (url, request) => {',
    '  if (!process.argv.includes("--approved-preview") || url !== "https://financialbrain.ai/api/help-intake") process.exit(93);',
    '  fs.writeFileSync(' + JSON.stringify(sink) + ', request.body, { flag: "wx" });',
    '  const note = JSON.parse(request.body).note;',
    '  if (note === "The check stopped.") return new Response(null, { status: 500 });',
    '  if (note === "Help with the checkup.") return Response.json({ code: "INVALID_PAYLOAD", error: "Please prepare the note again." }, { status: 400 });',
    '  if (note === "Help with the daily update.") return new Response(null, { status: 422 });',
    '  return Response.json({ ok: true, reference_id: JSON.parse(request.body).reference_id });',
    '};',
  ].join("\n"));
  const env = Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "USERNAME", "TEMP", "TMP"]
    .filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
  Object.assign(env, { HOME: root, USERPROFILE: root, NO_COLOR: "1",
    BRAIN_NO_WRANGLER_LOGIN: "1", BRAIN_TEST_ADMIN_KEY_FILE: syntheticKey });
  const cli = (args, input = "") => spawnSync(process.execPath,
    ["--import", pathToFileURL(preload).href, fileURLToPath(new URL("../brain.mjs", import.meta.url)), "support", ...args],
    { env, input, encoding: "utf8", timeout: 5000 });
  for (const args of [
    ["--prepare"], ["--approved-preview", "unused", "--expect-sha", "a".repeat(64)],
    ["--send", "--clear", "--yes"], ["--send", "--yes"],
    ["--send", "--export", "unused"], ["--send", "--explain", "AUTH_REQUIRED"], ["--send", "--json"],
    ["--send", "--approved-preview", "unused"], ["--send", "--open-email"],
  ]) {
    const invalid = cli(args);
    assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
    assert.match(invalid.stderr + invalid.stdout, /(?:require --send|one support action|--json pairs|Invalid help review options)/i);
  }
  assert.equal(existsSync(sink), false);
  const noConsent = cli(["--send"], "yes\n");
  assert.equal(noConsent.status, 0, noConsent.stderr);
  assert.match(noConsent.stdout, /Kept on this computer\. Nothing was sent\./);
  assert.equal(existsSync(sink), false);

  recordSupportEvent({ command: "doctor", source: "local", errorCode: "AUTH_REQUIRED" }, { root });
  const preview = cli(["--preview"]);
  const destination = join(root, "local-export.jsonl");
  const exported = cli(["--export", destination]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(preview.stdout, readFileSync(destination, "utf8"));
  assert.match(preview.stdout, /AUTH_REQUIRED/);
  assert.match(cli(["--clear"]).stdout, /nothing was cleared/);
  assert.equal(cli(["--preview"]).stdout, preview.stdout);
  assert.equal(existsSync(sink), false);

  const result = cli(["--send", "--prepare"], JSON.stringify({ reply_to: reply, note: "Merci 💡." }));
  assert.equal(result.status, 0, result.stderr);
  const prepared = JSON.parse(result.stdout);
  assert.equal(prepared.status, "prepared");
  assert.match(prepared.review, /The connection needs review/);
  assert.match(prepared.review, /Merci 💡\./);
  assert.equal(existsSync(sink), false);
  const args = ["--send", "--approved-preview", prepared.path, "--expect-sha", prepared.sha256];
  const sent = cli(args);
  assert.equal(sent.status, 0, sent.stderr);
  assert.match(sent.stdout, /Sent\. Reference FB-/);
  assert.ok(!sent.stdout.includes("Send this to the Financial Brain team?"));
  assert.equal(readFileSync(sink, "utf8"), JSON.parse(readFileSync(prepared.path)).payload_json);
  const duplicate = cli(args);
  assert.equal(duplicate.status, 1, duplicate.stderr);
  assert.match(duplicate.stdout, /^The note changed\./);
  assert.equal(cli(["--clear", "--yes"]).status, 0);
  assert.equal(cli(["--preview"]).stdout, "");

  unlinkSync(sink);
  const failedReview = cli(["--send", "--prepare"], JSON.stringify({ reply_to: reply, note: "The check stopped." }));
  assert.equal(failedReview.status, 0, failedReview.stderr);
  const failed = JSON.parse(failedReview.stdout);
  const unconfirmed = cli(["--send", "--approved-preview", failed.path, "--expect-sha", failed.sha256]);
  assert.match(unconfirmed.stdout, /Sending could not be confirmed/);
  assert.match(unconfirmed.stdout, /Open email/);
  assert.doesNotMatch(unconfirmed.stdout, /^Sent\./m);
  assert.equal(readFileSync(sink, "utf8"), JSON.parse(readFileSync(failed.path)).payload_json);
  assert.equal(unconfirmed.status, 1, unconfirmed.stderr);
  for (const note of ["Help with the checkup.", "Help with the daily update."]) {
    unlinkSync(sink);
    const preview = cli(["--send", "--prepare"], JSON.stringify({ reply_to: reply, note }));
    assert.equal(preview.status, 0, preview.stderr);
    const reviewed = JSON.parse(preview.stdout);
    const rejected = cli(["--send", "--approved-preview", reviewed.path, "--expect-sha", reviewed.sha256]);
    assert.equal(rejected.status, 1);
    assert.equal(rejected.stderr, "");
    assert.match(rejected.stdout, /Could not send\. Here is the note so you can email it to help@financialbrain\.ai/);
    assert.ok(rejected.stdout.includes(reviewed.payload.reference_id));
    assert.ok(rejected.stdout.includes(reviewed.payload.summary));
    assert.ok(rejected.stdout.includes(note));
    assert.doesNotMatch(rejected.stdout, /may include private information|Sending could not be confirmed/);
    assert.equal(readFileSync(sink, "utf8"), JSON.parse(readFileSync(reviewed.path)).payload_json);
  }
});


test("approval cannot post after its snapshot disappears during reservation", async (t) => {
  const temp = scratch(t);
  const { deps, calls } = fixture({ temp });
  const prepared = await runSupportSend({ prepare: true, reply_to: reply }, deps);
  assert.equal(prepared.status, "prepared");
  const anchoredNow = deps.now();
  let called = false;
  deps.now = () => {
    if (!called) {
      called = true;
      unlinkSync(prepared.path);
    }
    return anchoredNow;
  };
  assert.equal((await runSupportSend(approval(prepared), deps)).status, "changed");
  assert.equal(called, true);
  assert.equal(calls.length, 0);
});


test("the full reply limit is exact, and review preserves the selected address", async () => {
  const makeReply = (length) => "a".repeat(64) + "@" + ["b".repeat(63), "c".repeat(63), "d".repeat(length), "invalid"].join(".");
  const maxReply = makeReply(53);
  assert.equal(maxReply.length, 254);
  const { deps, lines, calls } = fixture();
  assert.equal((await runSupportSend({ reply_to: makeReply(54) }, deps)).status, "address-needed");
  assert.equal(calls.length, 0);
  assert.equal((await runSupportSend({ reply_to: maxReply }, deps)).status, "sent");
  assert.ok(lines.some((line) => line.includes("Reply email: " + maxReply)));
  assert.equal(JSON.parse(calls[0][1].body).reply_to, maxReply);
  assert.ok(Buffer.byteLength(calls[0][1].body, "utf8") <= 12_000);
});

test("response byte limit accepts 2048 bytes and rejects even one more", async () => {
  const json = { ok: true, reference_id: reference, padding: "" };
  const padding = 2048 - Buffer.byteLength(JSON.stringify(json));
  for (const [extra, status] of [[0, "sent"], [1, "draft-offered"]]) {
    const { deps, calls } = fixture({ ask: async (question) => question === "Open email" ? undefined : "yes" });
    deps.fetch = async (...args) => {
      calls.push(args);
      return Response.json({ ...json, padding: "y".repeat(padding + extra) });
    };
    assert.equal((await runSupportSend({ reply_to: reply }, deps)).status, status);
    assert.equal(calls.length, 1);
  }
});

test("later preparation prunes expired snapshots and preserves unrelated files", async (t) => {
  const temp = scratch(t);
  const { deps, calls } = fixture({ temp });
  const first = await runSupportSend({ prepare: true, reply_to: reply }, deps);
  assert.equal(first.status, "prepared");
  const unrelated = join(dirname(first.path), "other-local-file");
  writeFileSync(unrelated, "unrelated", { mode: 0o600 });
  const older = new Date(deps.now() - 60_000);
  utimesSync(first.path, older, older);
  assert.equal((await runSupportSend(approval(first), deps)).status, "sent");
  const current = deps.now();
  deps.now = () => current + 600_000;
  deps.random = (length) => Buffer.alloc(length, 0xcd);
  const second = await runSupportSend({ prepare: true, reply_to: reply }, deps);
  assert.equal(second.status, "prepared");
  assert.equal(existsSync(first.path), false);
  assert.equal(existsSync(first.path + ".consumed"), false);
  assert.equal(readFileSync(unrelated, "utf8"), "unrelated");
  assert.equal((await runSupportSend(approval(first), deps)).status, "changed");
  assert.equal(calls.length, 1);
});


test("approval refuses a linked scratch directory even with the original bytes and digest", async (t) => {
  const temp = scratch(t);
  const { deps, calls } = fixture({ temp });
  const prepared = await runSupportSend({ prepare: true, reply_to: reply }, deps);
  assert.equal(prepared.status, "prepared");
  const root = dirname(prepared.path);
  const moved = join(temp, "moved");
  renameSync(root, moved);
  symlinkSync(moved, root, process.platform === "win32" ? "junction" : "dir");
  assert.equal(lstatSync(root).isSymbolicLink(), true);
  assert.equal((await runSupportSend(approval(prepared), deps)).status, "changed");
  assert.equal(calls.length, 0);
});


test("CLI support skips the Wrangler credential wrapper entirely", async () => {
  const { runCliCommandWithCredentialBoundary } = await import("../brain.mjs");
  assert.equal(await runCliCommandWithCredentialBoundary("deploy", () => assert.fail("deploy was not wrapped"),
    { withWranglerSession: () => "wrapped" }), "wrapped");
  let ran = 0;
  const value = await runCliCommandWithCredentialBoundary("support", () => ++ran, {
    withWranglerSession: () => assert.fail("support reached the Wrangler credential wrapper"),
    manifestPath: "unused-synthetic-manifest",
  });
  assert.equal(value, 1);
  assert.equal(ran, 1);
});


// Doctor-to-help regressions share the registered support suite and its privacy controls.
{
const NOW = 1795989600000;
const reply = "owner@example.invalid";
const complete = "The checkup passed. Help is still requested.";
const attention = "The checkup completed and found items needing attention. Help is still needed.";
const incomplete = "The check did not finish. Help is still needed.";
const receiptRoot = temp => join(temp, process.getuid ? "financial-brain-help-" + process.getuid() : "financial-brain-help");
const poison = ["private synthetic content", ["private", "sample.txt"].join("/"),
  ["account", "12345678"].join(":"), "$" + "128.50", ["api", "key", "never-copy"].join("_")];

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), "help-checkup-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const manifest = join(temp, "fixture.manifest.json");
  writeFileSync(manifest, JSON.stringify({ brain: { domain: "fixture.invalid", worker_name: "fixture-brain" },
    infrastructure: { cloudflare: { account_id: "0".repeat(32), d1_database_id: "1".repeat(32),
      vectorize_index: "fixture-index" } }, corpora: { gmail: { enabled: true } } }));
  const calls = [];
  const lines = [];
  const receiptOptions = { temp, now: () => NOW, random: size => Buffer.alloc(size, 1) };
  const check = (name, status = "ok") => ({ name, status, detail: poison.join(" "), fix: poison.join(" ") });
  const options = {
    helpCheckupOptions: receiptOptions,
    doctorRunAll: async ({ onResult }) => {
      calls.push("machine");
      const checks = [check("Node"), check("Network")];
      checks.forEach(onResult);
      return checks;
    },
    withAvailableCloudflareToken: async run => run(),
    buildUpgradePauseCheck: async () => { calls.push("upgrade"); return check("upgrade state"); },
    buildAnthropicWorkerSecretCheck: async () => check("Anthropic Worker key"),
    buildChecksumDriftCheck: async () => check("migration checksums"),
    checkBankFeedRedirect: () => check("Bank feed"),
    checkPrioritySlice: () => check("priority slice"),
    readOwnerDaily: async () => null,
    readOwnerFreshness: async () => {
      calls.push("freshness");
      return [{ name: poison.join(" "), kind: "gmail", state: "ok", days_since_ingest: 0, message: poison.join(" ") }];
    },
    reportChecklist: () => {},
  };
  let posted;
  const deps = {
    ...receiptOptions, productVersion: CURRENT_VERSION, platform: "darwin", write: line => lines.push(line),
    readJournal: () => '{"command":"doctor","doctor_check":"node"}\n',
    ask: () => assert.fail("unexpected prompt"), openDraft: () => assert.fail("unexpected draft"),
    fetch: async (_, request) => {
      calls.push("transport"); posted = request.body;
      return Response.json({ ok: true, reference_id: JSON.parse(request.body).reference_id });
    },
  };
  const prepare = () => runSupportSend({ prepare: true, reply_to: reply }, deps);
  return { temp, manifest, calls, lines, options, deps, check, prepare, posted: () => posted };
}

function summaryLines(prepared) {
  assert.equal(prepared.status, "prepared");
  assert.equal(prepared.review.includes(prepared.payload.summary), true);
  return prepared.payload.summary.split("\n");
}

test("successful real doctor replaces an old incomplete journal summary with every safe check and source state", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.deepEqual(f.calls, ["machine", "upgrade", "freshness"]);
  const prepared = await f.prepare();
  assert.deepEqual(summaryLines(prepared), [complete,
    "Check Node: pass (CHECK_OK)", "Check Network: pass (CHECK_OK)", "Check upgrade state: pass (CHECK_OK)", "Check Anthropic Worker key: pass (CHECK_OK)",
    "Check migration checksums: pass (CHECK_OK)", "Check Bank feed: pass (CHECK_OK)", "Check priority slice: pass (CHECK_OK)", "Source 1 gmail: ok; last good run: unknown",
    "Bank connection: off", "Claude answers: off", "Update state: ready", "Last error code: unknown"]);
  assert.equal(prepared.payload.product_version, helpWireVersion(CURRENT_VERSION));
  assert.equal(f.calls.includes("transport"), false);
  assert.equal(prepared.payload.summary.includes(incomplete), false);
  for (const value of poison) assert.equal(JSON.stringify(prepared).includes(value), false);
});

for (const status of ["warn", "fail"]) test(`completed doctor ${status} stays completed and retains its real outcome`, async t => {
  const f = fixture(t);
  f.options.doctorRunAll = async ({ onResult }) => {
    f.calls.push("machine"); const checks = [f.check("Network", status)]; checks.forEach(onResult); return checks;
  };
  if (status === "fail") await assert.rejects(cmdDoctor(f.manifest, f.options), /checkup found a problem/);
  else await cmdDoctor(f.manifest, f.options);
  assert.equal(f.calls.includes("freshness"), true);
  const prepared = await f.prepare();
  assert.equal(summaryLines(prepared)[0], attention);
  assert.equal(prepared.payload.summary.includes(`Check Network: ${status === "warn" ? "attention (CHECK_WARN)" : "fail (CHECK_FAIL)"}`), true);
  assert.equal(prepared.payload.summary.includes(incomplete), false);
});

test("a thrown doctor check keeps partial results and supersedes an earlier successful checkup", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  f.options.helpCheckupOptions = { ...f.options.helpCheckupOptions, now: () => NOW + 1 };
  f.deps.now = () => NOW + 1;
  f.options.doctorRunAll = async ({ onResult }) => {
    f.calls.push("crash"); onResult(f.check("Node")); throw new Error("synthetic check stopped");
  };
  await assert.rejects(cmdDoctor(f.manifest, f.options), /synthetic check stopped/);
  assert.equal(f.calls.includes("crash"), true);
  assert.deepEqual(summaryLines(await f.prepare()), [incomplete, "Check Node: pass (CHECK_OK)", "Source freshness: unknown", "Bank connection: off", "Claude answers: off", "Update state: unknown", "Last error code: unknown"]);
});

for (const state of ["stale", "indexing", "broken", "review", "never_synced", "unknown", "manual", "unscheduled"]) {
  test(`source freshness ${state} survives without source names or raw details`, async t => {
    const f = fixture(t);
    f.options.readOwnerFreshness = async () => { f.calls.push("freshness"); return [
      { kind: "gmail", name: poison.join(" "), state },
      { kind: "gmail", name: "other private source", state: "ok", days_since_ingest: 0 },
    ]; };
    await cmdDoctor(f.manifest, f.options);
    assert.equal(f.calls.includes("freshness"), true);
    const prepared = await f.prepare();
    assert.equal(summaryLines(prepared)[0], state === "manual" ? complete : attention);
    assert.equal(prepared.payload.summary.includes(`Source 1 gmail: ${state}; last good run: unknown`), true);
    assert.equal(prepared.payload.summary.includes("Source 2 gmail: ok; last good run: unknown"), true);
    for (const value of poison) assert.equal(prepared.review.includes(value), false);
  });
}

test("unavailable source checks say unknown while a green control reports observed states", async t => {
  for (const unavailable of [false, true]) {
    const f = fixture(t);
    f.options.readOwnerFreshness = async () => {
      f.calls.push("freshness");
      if (unavailable) throw new Error(poison.join(" "));
      return [{ kind: "drive", name: "private source", state: "ok", days_since_ingest: 0 }];
    };
    await cmdDoctor(f.manifest, f.options);
    assert.equal(f.calls.includes("freshness"), true);
    const prepared = await f.prepare();
    assert.equal(summaryLines(prepared)[0], unavailable ? attention : complete);
    assert.equal(prepared.payload.summary.includes(unavailable ? "Source freshness: unknown" : "Source 1 drive: ok; last good run: unknown"), true);
  }
});

test("unknown labels and states map to fixed vocabulary rather than copying content", async t => {
  const f = fixture(t);
  f.options.doctorRunAll = async () => { f.calls.push("machine"); return [f.check(poison.join(" "), "warn")]; };
  f.options.readOwnerFreshness = async () => [{ kind: poison.join(" "), name: poison.join(" "), state: poison.join(" ") }];
  await cmdDoctor(f.manifest, f.options);
  assert.equal(f.calls.includes("machine"), true);
  const prepared = await f.prepare();
  assert.equal(summaryLines(prepared)[0], attention);
  assert.equal(prepared.payload.summary.includes("Check Other check: attention (CHECK_WARN)"), true);
  assert.equal(prepared.payload.summary.includes("Source 1 Other source: unknown; last good run: unknown"), true);
  const root = receiptRoot(f.temp);
  const stored = readdirSync(root).filter(name => name.startsWith("doctor-")).map(name => readFileSync(join(root, name), "utf8"));
  assert.equal(stored.length, 2);
  for (const value of poison) assert.equal([...stored, JSON.stringify(prepared)].some(text => text.includes(value)), false);
});

for (const change of ["expired", "future", "version", "malformed"]) test(`a ${change} receipt cannot present old success as current`, async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.equal(summaryLines(await f.prepare())[0], complete, "green control reached receipt selection");
  if (change === "expired") f.deps.now = () => NOW + 600_000;
  if (change === "future") f.deps.now = () => NOW - 1;
  if (change === "version") {
    const previous = f.deps.productVersion;
    const parts = previous.split(".").map(Number);
    parts[2] += 1;
    f.deps.productVersion = parts.join(".");
    assert.notEqual(f.deps.productVersion, previous, "the mismatch probe must select a different release");
  }
  if (change === "malformed") {
    const root = receiptRoot(f.temp);
    const path = join(root, readdirSync(root).find(name => name.startsWith("doctor-")));
    writeFileSync(path, "{}");
  }
  f.deps.random = size => Buffer.alloc(size, 2);
  const prepared = await f.prepare();
  assert.equal(summaryLines(prepared)[0], "The checkup result is unavailable. Help is still needed.");
  assert.equal(prepared.payload.summary.includes("Check Node: pass (CHECK_OK)"), false);
});

test("an explicit incomplete diagnosis cannot reuse a successful cached receipt", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.equal(summaryLines(await f.prepare())[0], complete);
  f.deps.random = size => Buffer.alloc(size, 2);
  const prepared = await runSupportSend({ prepare: true, reply_to: reply, diagnosisFailed: true }, f.deps);
  assert.equal(summaryLines(prepared)[0], incomplete);
  assert.equal(prepared.payload.summary.includes("Check Node: pass (CHECK_OK)"), false);
});

test("reviewed checkup bytes stay frozen across later doctor changes and exact-hash approval", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  const prepared = await f.prepare();
  assert.equal(summaryLines(prepared)[0], complete);
  const original = JSON.parse(readFileSync(prepared.path, "utf8")).payload_json;
  f.deps.readJournal = () => assert.fail("approval reread diagnostics");
  f.deps.readCheckup = () => assert.fail("approval reread checkup");
  const options = { approvedPreview: prepared.path, expectSha: "0".repeat(64) };
  assert.equal((await runSupportSend(options, f.deps)).status, "changed");
  assert.equal(f.calls.includes("transport"), false);
  options.expectSha = prepared.sha256;
  assert.equal((await runSupportSend(options, f.deps)).status, "sent");
  assert.equal(f.posted(), original);
  assert.equal((await runSupportSend(options, f.deps)).status, "changed");
  assert.equal(f.calls.filter(value => value === "transport").length, 1);
});

test("tampered diagnostic text cannot pass validation even with a new envelope hash", async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  const prepared = await f.prepare();
  assert.equal(summaryLines(prepared)[0], complete);
  const envelope = JSON.parse(readFileSync(prepared.path, "utf8"));
  const payload = JSON.parse(envelope.payload_json);
  payload.summary += "\nCheck " + poison.join(" ") + ": ok";
  envelope.payload_json = JSON.stringify(payload);
  const bytes = JSON.stringify(envelope);
  writeFileSync(prepared.path, bytes);
  assert.equal((await runSupportSend({ approvedPreview: prepared.path,
    expectSha: createHash("sha256").update(bytes).digest("hex") }, f.deps)).status, "changed");
  assert.equal(f.calls.includes("transport"), false);
});

for (const platform of new Set([process.platform, "win32"])) test(`public prepare uses real local diagnostics without contact on ${platform}`, async t => {
  const f = fixture(t);
  await cmdDoctor(f.manifest, f.options);
  assert.equal(f.calls.includes("freshness"), true);
  const preload = join(f.temp, "isolated-cli.mjs");
  writeFileSync(preload, [
    'import os from "node:os";',
    'import { syncBuiltinESMExports } from "node:module";',
    'os.tmpdir = () => process.env.BRAIN_TEST_HELP_TEMP;',
    'Date.now = () => Number(process.env.BRAIN_TEST_HELP_NOW);',
    'Object.defineProperty(process, "platform", { value: process.env.BRAIN_TEST_HELP_PLATFORM });',
    'syncBuiltinESMExports();',
  ].join("\n"));
  const tripwire = new URL("./fixtures/cli-side-effect-tripwire.mjs", import.meta.url).href;
  const env = cliTestEnvironment(f.temp, { BRAIN_TEST_HELP_TEMP: f.temp, BRAIN_TEST_HELP_NOW: String(NOW), BRAIN_TEST_HELP_PLATFORM: platform,
    BRAIN_TEST_ADMIN_KEY_FILE: join(f.temp, "fixture-admin-key") });
  writeFileSync(env.BRAIN_TEST_ADMIN_KEY_FILE, ["fixture", "admin"].join("-"), { mode: 0o600 });
  const run = spawnSync(process.execPath, ["--import", tripwire,
    "--import", new URL("./fixtures/support-journal-acl-preload.mjs", import.meta.url).href,
    "--import", pathToFileURL(preload).href,
    fileURLToPath(new URL("../brain.mjs", import.meta.url)), "support", "--send", "--prepare"], {
    env, cwd: f.temp, input: JSON.stringify({ reply_to: reply, checkup: { summary: poison.join(" ") } }),
    encoding: "utf8", timeout: 5000,
  });
  assert.equal(run.status, 0, run.stderr);
  const prepared = JSON.parse(run.stdout);
  assert.equal(summaryLines(prepared)[0], complete);
  assert.equal(prepared.payload.summary.includes("Source 1 gmail: ok; last good run: unknown"), true);
  assert.equal(run.stderr.includes("TEST_SIDE_EFFECT_BLOCKED"), false);
  for (const value of poison) assert.equal(run.stdout.includes(value), false);
});


test("without a doctor receipt, a safe journal note still prepares without transport", async t => {
  const f = fixture(t);
  f.deps.readJournal = () => '{"command":"schedule"}\n';
  const prepared = await f.prepare();
  assert.deepEqual(summaryLines(prepared), noCheckup("The daily refresh needs attention.").split("\n"));
  assert.deepEqual(f.calls, []);
});


test("missing checkup evidence says unavailable rather than inventing an interrupted run", async t => {
  for (const available of [false, true]) {
    const f = fixture(t);
    let reads = 0;
    f.deps.readJournal = () => '{"command":"schedule"}\n';
    f.deps.readCheckup = () => { reads++; if (!available) throw new Error("synthetic receipt unreadable"); };
    const prepared = await f.prepare();
    assert.equal(reads, 1, "the receipt decision point was reached");
    assert.equal(summaryLines(prepared)[0], available ? "The daily refresh needs attention."
      : "The checkup result is unavailable. Help is still needed.");
    assert.deepEqual(f.calls, []);
  }
});

}


test("the existing doctor selfcheck finish seam still works without a help-receipt option", async () => {
  const source = readFileSync(new URL("../brain.mjs", import.meta.url), "utf8");
  const start = source.indexOf("async function finishDoctor(");
  const body = source.slice(start, source.indexOf("\n\n/**", start));
  assert.ok(start > 0 && body.length > 100, "real finish decision body reached");
  let freshnessReads = 0;
  const finish = vm.runInNewContext(`(${body})`, {
    doctorSummarize: () => ({ fatal: 0 }), ownerDoctorRow: () => null,
    ownerDailyRefreshRow: () => null, ownerSourceRows: () => [], IS_MAIN: false,
    ownerCloudSyncRows,
  });
  await finish([{ name: "Network", status: "ok" }], {
    ownerChecklist: true, doctorManifest: {}, manifestPath: "fixture.manifest.json",
    options: { dailyRefreshOptions: { platform: "linux" }, reportChecklist: () => {},
      readOwnerFreshness: async () => { freshnessReads++; return []; } },
  });
  assert.equal(freshnessReads, 1);
});
