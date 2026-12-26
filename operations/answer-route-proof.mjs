import { LOCAL_CHECK_MS, runLocalCheck } from "./local-check.mjs";
import { setupProxyEnvironment } from "./setup-proxy-environment.mjs";
import { readFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { isAbsolute, win32 } from "node:path";
import { LOCAL_OWNER_AGENT_PROFILE, profileHas } from "../worker/src/lib/agent-authority.js";
import { SEARCH_UNAVAILABLE, PROJECTION_CATCHING_UP } from "../worker/src/lib/retrieval-status.js";
import { ownerConfidence } from "../worker/src/lib/confidence.js";
import {
  PUBLIC_INSTALL_SMOKE_CHUNK,
  PUBLIC_INSTALL_SMOKE_CONTENT,
  PUBLIC_INSTALL_SMOKE_ID,
  PUBLIC_INSTALL_SMOKE_SOURCE,
  PUBLIC_INSTALL_SMOKE_TITLE,
} from "../worker/src/lib/install-smoke.js";
import {
  DOCUMENT_RECONCILIATION_HEADINGS, documentDateLabel, documentReconciliationReference, documentRecordTitle,
  INSTALL_SMOKE_QUESTION, installSmokeConfidenceCeiling,
  renderDocumentAttribution, renderInstallSmokeAnswer,
} from "../worker/src/lib/document-answer-reading.js";
import { renderLegacyInstallSmokeAnswer } from "./install-smoke-reading.mjs";
import { ownerOutputText } from "../worker/src/lib/owner-evidence.js";
import { partBReceiptTimingGap, partBRouteReceiptFromTiming, partBRouteTimingShowsFailure } from "../components/brain-mcp-timing.mjs";
import { projectQueryTiming } from "../worker/src/lib/query-timing.js";
import { BUILT_IN_ANSWER_MODEL } from "./answer-setup.mjs";
import { mcpRegistrationDescriptor } from "../brain.mjs";

export const PART_B_ROUTE_CONTROL = Object.freeze({
  name: "brain_think",
  arguments: Object.freeze({
    q: INSTALL_SMOKE_QUESTION,
  }),
});
const MONEY_LINK_CONTROL = Object.freeze({
  name: "brain_money_query",
  arguments: Object.freeze({
    sql: "SELECT 1 AS link_probe FROM fin_accounts LIMIT 1",
    max_rows: 1,
  }),
});

const normalizeSmokeText = (text) => text.replace(/\s+/gu, " ").trim().toLowerCase();
const SMOKE_STATEMENT = normalizeSmokeText(PUBLIC_INSTALL_SMOKE_CONTENT);
const SMOKE_CHUNK = normalizeSmokeText(PUBLIC_INSTALL_SMOKE_CHUNK);

function matchesAttributedClaim(claim, readings, citations) {
  // Reconciliations can repeat a record's marker as a cross-reference. Each
  // actual reading must still be consumed once, with only generated notes left.
  let remainder = `\n${claim}\n`;
  for (const reading of readings.values()) {
    const block = `\n${reading}\n`;
    if (!remainder.includes(block)) return false;
    remainder = remainder.replace(block, "\n");
  }
  if (remainder === "\n") return true;
  if (citations.length < 2) return false;
  const lines = remainder.slice(1, -1).split("\n");
  const headings = Object.values(DOCUMENT_RECONCILIATION_HEADINGS);
  const allowed = new Set([...headings, ...citations.map(documentReconciliationReference)]);
  return headings.includes(lines[0]) && new Set(lines).size === lines.length && lines.every(line => allowed.has(line));
}

// Setup also supports the private built-in pair. During projection catch-up
// its completed answer/check calls prove that route, not the paid Part B pair.
// Keep this exception local to Setup; the five-part reading and exact public
// note checks below still apply, and paid Part B readiness remains unchanged.
function installerBuiltInTiming(timing) {
  const local = projectQueryTiming(timing);
  if (local?.route !== 'mcp.brain_think' || local.outcome !== 'ok' ||
      local.stages.mcp_backend.calls !== 1 || local.stages.mcp_backend.errors !== 0 ||
      !Array.isArray(timing.backend) || timing.backend.length !== 1) return false;
  const backend = projectQueryTiming(timing.backend[0]);
  if (backend?.route !== 'think' || backend.outcome !== 'ok') return false;
  return ['answer_llm', 'verifier_llm'].every(stage => {
    const rows = backend.models.filter(row => row.stage === stage);
    return rows.length === 1 && rows[0].provider === 'cloudflare-workers-ai' &&
      rows[0].id === BUILT_IN_ANSWER_MODEL && rows[0].calls > 0 && rows[0].errors === 0 &&
      backend.stages[stage].calls > 0 && backend.stages[stage].errors === 0;
  });
}

function provesInstallSmokeAnswer(body, timing, { installer = false } = {}) {
  const contract = body.answer_contract;
  const boundedCatchUp = body.degraded === "vector" && body.degraded_reason === PROJECTION_CATCHING_UP;
  const catchUpRoute = partBRouteReceiptFromTiming(timing) || installer && installerBuiltInTiming(timing);
  if ((body.degraded || body.degraded_reason) && (!boundedCatchUp || !catchUpRoute) ||
      body.finalized_answer_mismatch || contract?.version !== 1 || contract.kind !== "document" ||
      ![1, 2, 3].includes(contract.rung) ||
      !Number.isSafeInteger(contract.read_count) || contract.read_count < 1 ||
      !Array.isArray(body.citations)) return false;

  const legacy = !Object.hasOwn(contract, "smoke_reading");
  const canonical = legacy ? renderLegacyInstallSmokeAnswer(body, body.citations) :
    renderInstallSmokeAnswer(contract, body.citations, body.gaps);
  if (!canonical?.matches || body.answer !== ownerOutputText(canonical.answer)) return false;

  const byNumber = new Map();
  for (const citation of body.citations) {
    const n = citation?.n;
    if (!Number.isSafeInteger(n) || n < 1 || byNumber.has(n)) return false;
    byNumber.set(n, citation);
  }
  const otherResults = Array.isArray(body.results) ? body.results.length : 0;
  if (byNumber.size !== contract.read_count || contract.retrieved_count !== byNumber.size + otherResults) return false;
  if (body.confidence && (!Number.isSafeInteger(body.confidence.percent) || body.confidence.percent < 0 ||
      body.confidence.band !== ownerConfidence(body.confidence).band ||
      body.confidence.percent > installSmokeConfidenceCeiling(contract, [...byNumber.values()]))) return false;
  const reserved = [...byNumber.values()].filter(citation => citation.source === PUBLIC_INSTALL_SMOKE_SOURCE &&
    (citation.source_kind === PUBLIC_INSTALL_SMOKE_SOURCE || (legacy || installer) && citation.source_kind === "upload") &&
    citation.ref === PUBLIC_INSTALL_SMOKE_ID);
  if (reserved.length !== 1) return false;
  const [smoke] = reserved;
  const marker = `[${smoke.n}]`;
  if (smoke.title !== PUBLIC_INSTALL_SMOKE_TITLE) return false;
  const citationsInReadingOrder = [...byNumber.values()];
  if (contract.rung === 1) {
    if (byNumber.size !== 1 || body.evidence_gate?.supported !== true || body.evidence_gate.complete !== true ||
        !Array.isArray(body.evidence_gate.evidence) || !body.evidence_gate.evidence.includes(smoke.n)) return false;
    if (legacy) return true;
    // The approved claim is still required to consume the actual smoke clause.
    const citedAnswer = normalizeSmokeText(contract.smoke_reading.claim).replace(/\.$/u, "");
    return citedAnswer.endsWith(marker) &&
      citedAnswer.slice(0, -marker.length).trimEnd().replace(/\.$/u, "") === SMOKE_STATEMENT.slice(0, -1);
  }
  if (legacy) return true;

  const date = documentDateLabel(smoke);
  const relevance = contract.rung === 3 ? "Likely relevant: " : "";
  const prefix = normalizeSmokeText(`${relevance}As of ${date}, the record "${PUBLIC_INSTALL_SMOKE_TITLE}" says:`);
  const isSmokeReading = reading => [SMOKE_CHUNK, SMOKE_STATEMENT].some(text =>
    normalizeSmokeText(reading) === `${prefix} "${text}" ${marker}.`);
  const { claim, attributions } = contract.smoke_reading;
  if (!Array.isArray(attributions) || attributions.length !== byNumber.size) return false;
  const readings = new Map();
  for (const attribution of attributions) {
    const citation = byNumber.get(attribution?.n);
    if (!citation || readings.has(citation.n) || attribution.source !== citation.source ||
        attribution.source_kind !== citation.source_kind || attribution.ref !== citation.ref ||
        attribution.date !== documentDateLabel(citation) ||
        attribution.title !== documentRecordTitle(citation) || typeof attribution.quotation !== "string" ||
        !Array.isArray(attribution.excerpts) || attribution.excerpts.some(excerpt => typeof excerpt !== "string")) return false;
    const reading = renderDocumentAttribution(attribution, contract.rung === 3);
    if (!reading || !reading.match(/\[\d+\]/gu)?.every(value => value === `[${citation.n}]`)) return false;
    readings.set(citation.n, reading);
  }
  return isSmokeReading(readings.get(smoke.n)) && matchesAttributedClaim(claim, readings, citationsInReadingOrder);
}

export const CLAUDE_CODE_FULL_EXIT_CARD = Object.freeze({
  title: "Claude Code is still open",
  message: "Close Claude completely, including Claude Code, the Claude desktop app, and any tray or background process, then rerun the same command.",
});
export const PART_B_ROUTE_READINESS_REASONS = Object.freeze([
  "answer_unproven",
  "brain_url_unavailable",
  "claude_apply_required",
  "claude_code_running",
  "content_invalid",
  "control_invalid",
  "descriptor_invalid",
  "diagnostics_unauthorized",
  "full_exit_boundary_absent",
  "guide_refresh_refused",
  "initialize_failed",
  "json_duplicate_member",
  "manifest_unavailable",
  "model_pair_mismatch",
  "process_stop_failed",
  "receipt_accepted",
  "receipt_conflicting",
  "receipt_malformed",
  "receipt_missing",
  "receipt_nested",
  "receipt_unrecognized",
  "route_receipt_accepted",
  "tool_failed",
  "transport_close_failed",
  "transport_invalid",
  "transport_open_failed",
  "transport_request_failed",
]);

const PART_B_ROUTE_READINESS_REASON_SET = new Set(PART_B_ROUTE_READINESS_REASONS);

export function normalizePartBRouteReadinessReason(reason) {
  return PART_B_ROUTE_READINESS_REASON_SET.has(reason) ? reason : "route_unproven";
}

const CLAUDE_CODE_RUNNING = "CLAUDE_CODE_RUNNING";
const MAX_MCP_LINE_BYTES = 4 * 1024 * 1024;
const MCP_CHILD_ENV_ALLOWLIST = Object.freeze([
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "USER", "USERNAME", "LOGNAME",
  "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG", "TZ",
]);

const RECEIPT_KEYS = Object.freeze([
  "answer_calls",
  "answer_errors",
  "answer_model",
  "answer_provider",
  "backend_route",
  "check_calls",
  "check_errors",
  "check_model",
  "check_provider",
  "fallback_search_calls",
  "outcome",
  "route",
  "schema_version",
]);
const GUIDE_KEYS = Object.freeze([
  "answer_route",
  "guide_generation",
  "managed",
  "operation",
  "outcome",
  "schema_version",
]);
const INITIALIZE_PARAMS = Object.freeze({
  protocolVersion: "2025-06-18",
  capabilities: Object.freeze({}),
  clientInfo: Object.freeze({ name: "brain-installer", version: "1" }),
});

const refusal = reason => Object.freeze({ accepted: false, reason });
const exactKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value) &&
  JSON.stringify(Object.keys(value).sort()) === JSON.stringify(keys);
const safeCount = value => Number.isSafeInteger(value) && value >= 0;

function jsonSyntaxError() {
  const error = new SyntaxError("invalid JSON");
  error.code = "STRICT_JSON_INVALID";
  return error;
}

function parseJsonPreservingMembers(text) {
  let offset = 0;
  const occurrences = [];
  let duplicateMember = false;
  const whitespace = () => {
    while (offset < text.length && /[\u0009\u000a\u000d\u0020]/u.test(text[offset])) offset++;
  };
  const string = () => {
    if (text[offset] !== '"') throw jsonSyntaxError();
    const start = offset++;
    while (offset < text.length) {
      const code = text.charCodeAt(offset);
      if (code === 0x22) {
        offset++;
        try { return JSON.parse(text.slice(start, offset)); }
        catch { throw jsonSyntaxError(); }
      }
      if (code < 0x20) throw jsonSyntaxError();
      if (code === 0x5c) {
        offset++;
        if (offset >= text.length) throw jsonSyntaxError();
        if (text[offset] === "u") {
          if (!/^[0-9a-f]{4}$/iu.test(text.slice(offset + 1, offset + 5))) throw jsonSyntaxError();
          offset += 5;
          continue;
        }
        if (!/["\\/bfnrt]/u.test(text[offset])) throw jsonSyntaxError();
      }
      offset++;
    }
    throw jsonSyntaxError();
  };
  const value = (depth) => {
    whitespace();
    if (text[offset] === "{") return object(depth);
    if (text[offset] === "[") return array(depth);
    if (text[offset] === '"') return string();
    const remaining = text.slice(offset);
    const number = remaining.match(/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u)?.[0];
    if (number) {
      offset += number.length;
      return Number(number);
    }
    for (const [token, parsed] of [["true", true], ["false", false], ["null", null]]) {
      if (remaining.startsWith(token)) {
        offset += token.length;
        return parsed;
      }
    }
    throw jsonSyntaxError();
  };
  const array = (depth) => {
    const result = [];
    offset++;
    whitespace();
    if (text[offset] === "]") {
      offset++;
      return result;
    }
    for (;;) {
      result.push(value(depth + 1));
      whitespace();
      if (text[offset] === "]") {
        offset++;
        return result;
      }
      if (text[offset++] !== ",") throw jsonSyntaxError();
    }
  };
  const object = (depth) => {
    const result = Object.create(null);
    const keys = new Set();
    offset++;
    whitespace();
    if (text[offset] === "}") {
      offset++;
      return result;
    }
    for (;;) {
      whitespace();
      const key = string();
      if (keys.has(key)) duplicateMember = true;
      keys.add(key);
      whitespace();
      if (text[offset++] !== ":") throw jsonSyntaxError();
      const child = value(depth + 1);
      result[key] = child;
      if (key === "route_receipt") occurrences.push({ value: child, topLevel: depth === 0 });
      whitespace();
      if (text[offset] === "}") {
        offset++;
        return result;
      }
      if (text[offset++] !== ",") throw jsonSyntaxError();
    }
  };
  value(0);
  whitespace();
  if (offset !== text.length) throw jsonSyntaxError();
  return { occurrences, duplicateMember };
}

// A malformed document may fail before the recursive parser reaches a later
// property. Scan only syntactically valid JSON string tokens followed by a
// colon, then decode the token before deciding whether it claims a receipt.
function decodedReceiptPropertyClaims(text) {
  let claims = 0;
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '"') continue;
    let end = start + 1;
    for (; end < text.length; end++) {
      const code = text.charCodeAt(end);
      if (code < 0x20) break;
      if (code === 0x5c) {
        end++;
        if (end >= text.length) break;
        if (text[end] === "u") end += 4;
        continue;
      }
      if (code !== 0x22) continue;
      const tokenEnd = end + 1;
      let after = tokenEnd;
      while (after < text.length && /[\u0009\u000a\u000d\u0020]/u.test(text[after])) after++;
      if (text[after] === ":") {
        try {
          if (JSON.parse(text.slice(start, tokenEnd)) === "route_receipt") claims++;
        } catch { /* An invalid string token cannot make a decoded property claim. */ }
      }
      start = end;
      break;
    }
  }
  return claims;
}

function recognizedReceipt(receipt) {
  if (!exactKeys(receipt, RECEIPT_KEYS)) return false;
  if (receipt.schema_version !== 1 || receipt.route !== "mcp.brain_think" ||
      receipt.backend_route !== "think" || receipt.outcome !== "ok" ||
      receipt.answer_provider !== "anthropic" || receipt.answer_model !== "claude-opus-5-5" ||
      receipt.check_provider !== "anthropic" || receipt.check_model !== "claude-sonnet-5-5") return false;
  for (const key of ["answer_calls", "answer_errors", "check_calls", "check_errors", "fallback_search_calls"]) {
    if (!safeCount(receipt[key])) return false;
  }
  return receipt.answer_calls > 0 && receipt.check_calls > 0 &&
    receipt.answer_errors === 0 && receipt.check_errors === 0 && receipt.fallback_search_calls === 0;
}

function singleToolObject(content) {
  if (content?.length !== 1 || content[0]?.type !== "text") return null;
  try {
    const body = JSON.parse(content[0].text);
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch { return null; }
}

async function verifyMoneyLink(transport) {
  try {
    const reply = await transport.request("tools/call", MONEY_LINK_CONTROL);
    if (reply?.error || reply?.result?.isError) return false;
    const body = singleToolObject(reply?.result?.content);
    return Array.isArray(body?.rows) && !body.error && body.row_count === body.rows.length &&
      body.rows.length <= 1 && body.rows.every(row => row?.link_probe === 1);
  } catch { return false; }
}

/**
 * Accept one authorized top-level route receipt from actual MCP tool content.
 * Receipt-shaped evidence in malformed JSON is conflicting evidence, even if a
 * different content item carries an otherwise valid receipt.
 */
export function validatePartBRouteReceiptContent(content, { diagnosticsAuthorized } = {}) {
  if (!Array.isArray(content)) return refusal("content_invalid");
  const occurrences = [];
  let malformedEvidence = false;
  let duplicateMember = false;
  for (const item of content) {
    if (item?.type !== "text" || typeof item.text !== "string") continue;
    try {
      const inspected = parseJsonPreservingMembers(item.text);
      occurrences.push(...inspected.occurrences);
      duplicateMember ||= inspected.duplicateMember;
    }
    catch {
      if (decodedReceiptPropertyClaims(item.text) > 0) malformedEvidence = true;
    }
  }
  if (malformedEvidence) return refusal(occurrences.length ? "receipt_conflicting" : "receipt_malformed");
  if (duplicateMember) return refusal(occurrences.length ? "receipt_conflicting" : "json_duplicate_member");
  if (occurrences.length === 0) return refusal("receipt_missing");
  if (occurrences.length !== 1) return refusal("receipt_conflicting");
  if (!occurrences[0].topLevel) return refusal("receipt_nested");
  if (diagnosticsAuthorized !== true) return refusal("diagnostics_unauthorized");
  if (!recognizedReceipt(occurrences[0].value)) return refusal("receipt_unrecognized");
  return Object.freeze({
    accepted: true,
    reason: "receipt_accepted",
    route_receipt: Object.freeze({ ...occurrences[0].value }),
  });
}

function processNameIsClaudeCode(command) {
  const name = String(command).trim().split(/[\\/]/u).at(-1)?.toLowerCase() || "";
  return /^claude(?:$|[ ._-])/u.test(name);
}

/** Read one current-user process snapshot through one fixed native boundary. */
export function readCurrentUserProcessList({
  platform = process.platform,
  environment = process.env,
  uid = typeof process.getuid === "function" ? process.getuid() : null,
  run = spawnSync,
} = {}) {
  if (platform === "win32") {
    const systemRoot = environment?.SystemRoot || environment?.SYSTEMROOT || environment?.WINDIR;
    if (typeof systemRoot !== "string" || !win32.isAbsolute(systemRoot)) {
      throw new Error("current-user process query unavailable");
    }
    const command = win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const script = [
      "$ErrorActionPreference='Stop'",
      "$current=[Security.Principal.WindowsIdentity]::GetCurrent().Name",
      "$found=0",
      "Get-CimInstance -ClassName Win32_Process -Filter \"Name='claude.exe'\" | ForEach-Object {",
      "  $owner=Invoke-CimMethod -InputObject $_ -MethodName GetOwner",
      "  if ($owner.ReturnValue -eq 0 -and (\"$($owner.Domain)\\$($owner.User)\" -ieq $current)) { $found=1 }",
      "}",
      "[Console]::Out.Write($found)",
    ].join("; ");
    // Windows can refuse the WMI question to a standard account: seen for a
    // sign-in that was not at the screen, and WMI can also be locked down or
    // broken. Then no reconnect could pass, whatever the owner closed. The
    // plain process list needs no WMI. It names no owner, so a Claude of any
    // account counts as open. A caller that Windows boxes in is shown only
    // its own processes, so a list without Windows' System process (always
    // number 4) is no answer at all. Written as one line: see the join above.
    const withoutWmi = "$ErrorActionPreference='Stop'; $all=@(Get-Process); " +
      "if (@($all | Where-Object { $_.Id -eq 4 -or $_.Id -eq $PID }).Count -ne 2) { throw 'partial' }; " +
      "$found=0; if (@($all | Where-Object { $_.ProcessName -ieq 'claude' }).Count -gt 0) { $found=1 }; " +
      "[Console]::Out.Write($found)";
    const ask = input => run(command, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-",
    ], {
      input,
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
      env: { SystemRoot: systemRoot, WINDIR: systemRoot },
    });
    let result = ask(script);
    // An answer of the first question is final, readable or not.
    if (result?.status !== 0) result = ask(withoutWmi);
    if (result?.status !== 0 || !/^[01]$/u.test(String(result.stdout))) {
      throw new Error("current-user process query failed");
    }
    return Object.freeze(result.stdout === "1" ? ["claude"] : []);
  }
  if (!Number.isSafeInteger(uid) || uid < 0) throw new Error("current-user process query unavailable");
  const result = runLocalCheck(run, "/bin/ps", ["-U", String(uid), "-o", "comm="], {
    encoding: "utf8",
    timeout: LOCAL_CHECK_MS,
    env: { LC_ALL: "C" },
  });
  if (result?.status !== 0 || typeof result.stdout !== "string") {
    throw new Error("current-user process query failed");
  }
  return Object.freeze(result.stdout.split(/\r?\n/u).filter(processNameIsClaudeCode).map(() => "claude"));
}

/** The CLI never stops a client process. It proves the full-exit precondition once. */
export async function proveClaudeCodeFullyExited({ readProcessList = readCurrentUserProcessList } = {}) {
  const running = await readProcessList();
  if (!Array.isArray(running)) throw new Error("current-user process query failed");
  if (running.length > 0) {
    const error = new Error(CLAUDE_CODE_FULL_EXIT_CARD.message);
    error.code = CLAUDE_CODE_RUNNING;
    error.card = CLAUDE_CODE_FULL_EXIT_CARD;
    throw error;
  }
}

function mcpChildEnvironment(descriptorEnvironment) {
  const environment = {};
  for (const name of MCP_CHILD_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (typeof value === "string" && value) environment[name] = value;
  }
  Object.assign(environment, setupProxyEnvironment(process.env));
  for (const [name, value] of Object.entries(descriptorEnvironment)) environment[name] = value;
  return environment;
}

/** Spawn exactly one absolute stdio descriptor and expose only MCP request/close. */
export async function openPartBMcpTransport(descriptor, { signal } = {}) {
  const expectedKeys = ["args", "command", "env", "name", "type"];
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor) ||
      JSON.stringify(Object.keys(descriptor).sort()) !== JSON.stringify(expectedKeys) ||
      descriptor.type !== "stdio" || typeof descriptor.command !== "string" ||
      !isAbsolute(descriptor.command) || !Array.isArray(descriptor.args) ||
      descriptor.args.some((arg) => typeof arg !== "string") ||
      !descriptor.env || typeof descriptor.env !== "object" || Array.isArray(descriptor.env) ||
      Object.entries(descriptor.env).some(([name, value]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) || typeof value !== "string")) {
    throw new Error("invalid MCP descriptor");
  }

  const child = spawn(descriptor.command, descriptor.args, {
    env: mcpChildEnvironment(descriptor.env),
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    signal,
  });
  const pending = new Map();
  let nextId = 1;
  let stdout = "";
  let stderrBytes = 0;
  let closed = false;
  let childFailure = null;
  const rejectPending = (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.stderr.on("data", (chunk) => { stderrBytes += Buffer.byteLength(chunk); });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    if (Buffer.byteLength(stdout) > MAX_MCP_LINE_BYTES) {
      childFailure = new Error("MCP response exceeded its fixed bound");
      rejectPending(childFailure);
      child.kill();
      return;
    }
    for (;;) {
      const newline = stdout.indexOf("\n");
      if (newline < 0) break;
      const line = stdout.slice(0, newline).trim();
      stdout = stdout.slice(newline + 1);
      if (!line) continue;
      let reply;
      try { reply = JSON.parse(line); }
      catch {
        childFailure = new Error("MCP returned invalid JSON");
        rejectPending(childFailure);
        child.kill();
        return;
      }
      const waiter = pending.get(reply?.id);
      if (!waiter) {
        childFailure = new Error("MCP returned an unsolicited reply");
        rejectPending(childFailure);
        child.kill();
        return;
      }
      pending.delete(reply.id);
      waiter.resolve(reply);
    }
  });
  const exit = new Promise((resolve, reject) => {
    child.once("error", (error) => {
      childFailure = new Error("MCP child could not start", { cause: error });
      rejectPending(childFailure);
    });
    child.once("close", (code, signal) => {
      closed = true;
      if (!childFailure && (code !== 0 || signal || stderrBytes > 0 || pending.size > 0 || stdout.trim())) {
        childFailure = new Error("MCP child did not close cleanly");
      }
      if (childFailure) {
        rejectPending(childFailure);
        reject(childFailure);
      } else resolve();
    });
  });
  // Prevent an early spawn failure from becoming an unhandled rejection before
  // the authority reaches request() or close().
  exit.catch(() => {});

  const request = (method, params = {}) => {
    if (closed || childFailure) return Promise.reject(childFailure || new Error("MCP transport is closed"));
    const id = nextId++;
    const reply = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
      if (!error) return;
      const waiter = pending.get(id);
      pending.delete(id);
      waiter?.reject(new Error("MCP request could not be written", { cause: error }));
    });
    return reply;
  };
  const close = async () => {
    if (!closed) child.stdin.end();
    await exit;
  };
  return Object.freeze({ request, close });
}

function acceptedGuideRefresh(value) {
  return exactKeys(value, GUIDE_KEYS) && value.schema_version === 1 &&
    value.operation === "claude_workspace_guide.refresh" &&
    ["written", "verified"].includes(value.outcome) && value.managed === true &&
    value.answer_route === "brain_think_first" &&
    Number.isSafeInteger(value.guide_generation) && value.guide_generation > 0;
}

function manifestBaseUrl(manifest) {
  const domain = manifest?.brain?.domain;
  if (typeof domain !== "string" || !domain || domain.trim() !== domain) return null;
  try {
    const explicitLoopback = domain.startsWith("http://") ? new URL(domain) : null;
    if (explicitLoopback) {
      return explicitLoopback.protocol === "http:" &&
        ["127.0.0.1", "localhost"].includes(explicitLoopback.hostname) &&
        explicitLoopback.pathname === "/" && !explicitLoopback.username && !explicitLoopback.password &&
        !explicitLoopback.search && !explicitLoopback.hash ? explicitLoopback.origin : null;
    }
    const url = new URL(`https://${domain}`);
    return url.protocol === "https:" && url.host === domain && url.pathname === "/" &&
      !url.username && !url.password && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}

/** Check the installed stdio route with either included or paid answers. */
export async function readInstallerMcpProof(descriptor, { answer = false, open = openPartBMcpTransport } = {}) {
  let transport;
  let proved = false;
  try {
    transport = await open(descriptor, { signal: AbortSignal.timeout(answer ? 120_000 : 15_000) });
    const initialized = await transport.request('initialize', INITIALIZE_PARAMS);
    if (initialized?.error || !initialized?.result?.capabilities?.tools) return false;
    if (answer) {
      const reply = await transport.request('tools/call', PART_B_ROUTE_CONTROL);
      const body = singleToolObject(reply?.result?.content);
      proved = !reply?.error && reply?.result?.isError !== true && !!body &&
        !body.answer_error && !body.answer_error_code && !body.search_status &&
        reply.result._meta?.timing?.outcome !== 'error' && provesInstallSmokeAnswer(body, reply.result._meta?.timing, { installer: true });
    } else {
      const reply = await transport.request('tools/list');
      proved = !reply?.error && Array.isArray(reply?.result?.tools) &&
        reply.result.tools.some(tool => tool?.name === PART_B_ROUTE_CONTROL.name);
    }
  } catch { return false; }
  finally {
    try { await transport?.close(); } catch { proved = false; }
  }
  return proved === true;
}

/**
 * Own the only Part B pass decision: exact manifest pair, accepted guide
 * generation, full old-process stop, production descriptor, initialized fresh
 * tool call, closed transport, and strict validation of that call's content.
 */
export async function provePartBRouteReadiness({ manifestPath, guideRefresh, control } = {}, {
  stopMcpProcess,
  openMcpTransport,
} = {}) {
  const routeEvents = [];
  const reject = (reason, extra = {}) => Object.freeze({
    ready: false,
    reason,
    route_events: Object.freeze([...routeEvents]),
    ...extra,
  });
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, "utf8")); }
  catch { return reject("manifest_unavailable"); }
  if (manifest?.retrieval?.answer_model !== "claude-opus-5-5" ||
      manifest?.retrieval?.gate_model !== "claude-sonnet-5-5") {
    return reject("model_pair_mismatch");
  }
  if (!acceptedGuideRefresh(guideRefresh)) return reject("guide_refresh_refused");
  if (typeof stopMcpProcess !== "function" || typeof openMcpTransport !== "function") {
    return reject("full_exit_boundary_absent");
  }
  if (control?.name !== "brain_think" || !control.arguments ||
      typeof control.arguments !== "object" || Array.isArray(control.arguments) ||
      typeof control.arguments.q !== "string" || !control.arguments.q.trim()) {
    return reject("control_invalid");
  }
  const baseUrl = manifestBaseUrl(manifest);
  if (!baseUrl) return reject("brain_url_unavailable");

  try {
    routeEvents.push("stop");
    await stopMcpProcess();
  } catch (error) {
    if (error?.code === CLAUDE_CODE_RUNNING) {
      return reject("claude_code_running", { card: CLAUDE_CODE_FULL_EXIT_CARD });
    }
    return reject("process_stop_failed");
  }

  let descriptor;
  try { descriptor = mcpRegistrationDescriptor(manifest, manifestPath, { baseUrl }); }
  catch { return reject("descriptor_invalid"); }

  let transport;
  try {
    transport = await openMcpTransport(descriptor);
    routeEvents.push("open");
  } catch { return reject("transport_open_failed"); }
  if (!transport || JSON.stringify(Object.keys(transport).sort()) !== JSON.stringify(["close", "request"]) ||
      typeof transport.request !== "function" || typeof transport.close !== "function") {
    try { await transport?.close?.(); } catch {}
    return reject("transport_invalid");
  }

  let validation;
  let moneyLinkVerified = false;
  let receiptMissingReason;
  let operationFailure = null;
  try {
    const initialized = await transport.request("initialize", INITIALIZE_PARAMS);
    routeEvents.push("initialize");
    if (!initialized?.result || initialized.error) operationFailure = "initialize_failed";
    else {
      const freshTool = await transport.request("tools/call", control);
      routeEvents.push("brain_think");
      if (freshTool?.error || !freshTool?.result || freshTool.result.isError === true || !Array.isArray(freshTool.result.content)) {
        operationFailure = "tool_failed";
      } else {
        const { content, _meta } = freshTool.result;
        const body = singleToolObject(content);
        const timing = _meta?.timing;
        const diagnosticsAuthorized = descriptor.env.BRAIN_AGENT_PROFILE === LOCAL_OWNER_AGENT_PROFILE &&
          profileHas(descriptor.env.BRAIN_AGENT_PROFILE, "diagnostics:read");
        validation = validatePartBRouteReceiptContent(content, { diagnosticsAuthorized });
        if (validation.reason === "receipt_missing") {
          receiptMissingReason = diagnosticsAuthorized
            ? partBReceiptTimingGap(timing) ?? "receipt_not_emitted"
            : "diagnostics_unauthorized";
        }
        const delivered = typeof body?.answer === "string" && body.answer.trim() !== "" && !body?.search_status &&
          (control.arguments.q !== PART_B_ROUTE_CONTROL.arguments.q || provesInstallSmokeAnswer(body, timing));
        if (body?.answer_error || body?.answer_error_code || timing?.outcome === "error") {
          operationFailure = "tool_failed";
        } else if (partBRouteTimingShowsFailure(timing)) {
          // Observed model errors, a different model or a fallback are
          // evidence of a failed route even when the MCP omitted its receipt.
          operationFailure = "receipt_unrecognized";
        } else if (validation.accepted && !delivered) {
          moneyLinkVerified = await verifyMoneyLink(transport);
          validation = refusal("answer_unproven");
        } else if (receiptMissingReason && body && !body.degraded &&
            body.search_status !== SEARCH_UNAVAILABLE &&
            !(Array.isArray(body.gaps) && body.gaps.some(gap => gap?.type === "anthropic_key_missing"))) {
          // Money availability is independent of answer and receipt completeness.
          moneyLinkVerified = await verifyMoneyLink(transport);
        }
      }
    }
  } catch { operationFailure = "transport_request_failed"; }
  try {
    await transport.close();
    routeEvents.push("close");
  } catch { return reject("transport_close_failed"); }
  const diagnostic = receiptMissingReason ? { receipt_missing_reason: receiptMissingReason } : {};
  if (operationFailure) return reject(operationFailure, diagnostic);

  if (!validation.accepted) return reject(validation.reason, {
    ...diagnostic,
    ...(moneyLinkVerified ? { money_link_verified: true } : {}),
  });
  return Object.freeze({
    ready: true,
    reason: "route_receipt_accepted",
    route_events: Object.freeze([...routeEvents]),
    route_receipt: validation.route_receipt,
  });
}
