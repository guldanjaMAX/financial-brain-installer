import { createHash } from "node:crypto";

export const DETECT_STATES = Object.freeze(["ok", "problem_found", "unknown"]);
export const REPAIR_RESULTS = Object.freeze(["fixed", "not_fixed", "rolled_back", "no_change"]);
export const REPAIR_ID = /^[a-z][a-z0-9-]{0,47}$/;
const REPAIR_REASON = /^[a-z][a-z0-9_]{0,47}$/;
const ZERO_HASH = "0".repeat(64);
const MAX_LINE = 1024;
const sha256 = (line) => createHash("sha256").update(line).digest("hex");

export class RepairLedgerError extends Error {
  constructor() {
    super("The repair history could not be verified.");
    this.code = "REPAIR_LEDGER_INVALID";
  }
}

const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);

function fieldsAreValid(record, reasons) {
  const { phase, result, detect_before: before, detect_after: after, reason_code: reason } = record;
  if (before !== "problem_found" || !matches(REPAIR_REASON, reason) || (reasons && !reasons.has(reason))) return false;
  if (phase === "offered") return result === null && after === null && record.duration_ms === 0;
  if (phase === "applied") {
    return after === null && (
      (result === "refused_rate_limit" && ["rate_limit", "needs_team"].includes(reason)) ||
      (result === "refused_stale_plan" && reason === "stale_plan")
    );
  }
  if (phase !== "rechecked" || !REPAIR_RESULTS.includes(result)) return false;
  if (result === "fixed") return after === "ok";
  if (result === "not_fixed") return DETECT_STATES.includes(after) && (after !== "ok" || reason === "fix_failed");
  return DETECT_STATES.includes(after);
}

function canonicalLine(record, seq, previous, reasons) {
  if (!record || typeof record !== "object") throw new RepairLedgerError();
  const {
    schema_version, timestamp, product_version, catalog_version, platform, repair_id, variant,
    phase, detect_before, reason_code, result, detect_after, duration_ms, plan_id_prefix,
  } = record;
  const fields = {
    schema_version, seq, timestamp, product_version, catalog_version, platform, repair_id, variant,
    phase, detect_before, reason_code, result, detect_after, duration_ms, plan_id_prefix, prev_sha256: previous,
  };
  if (Object.keys(record).some((key) => !Object.hasOwn(fields, key)) ||
      schema_version !== 1 || !integer(timestamp) || !integer(duration_ms) ||
      !integer(catalog_version) || catalog_version < 1 ||
      !matches(/^\d{1,8}\.\d{1,8}\.\d{1,8}$/, product_version) ||
      !["win32", "darwin", "linux", "aix", "freebsd", "openbsd", "sunos", "android"].includes(platform) ||
      !matches(REPAIR_ID, repair_id) || !matches(REPAIR_ID, variant) ||
      !matches(/^[a-f0-9]{12}$/, plan_id_prefix) || !fieldsAreValid(fields, reasons)) {
    throw new RepairLedgerError();
  }
  const line = `${JSON.stringify(fields)}\n`;
  if (line.length > MAX_LINE) throw new RepairLedgerError();
  return line;
}

export function decodeLedger(content) {
  if (content === "") return [];
  if (!content.endsWith("\n")) throw new RepairLedgerError();
  let previous = ZERO_HASH;
  return content.slice(0, -1).split("\n").map((raw, index) => {
    if (raw.length >= MAX_LINE) throw new RepairLedgerError();
    const line = `${raw}\n`;
    let record;
    try { record = JSON.parse(raw); } catch { throw new RepairLedgerError(); }
    if (canonicalLine(record, index + 1, previous) !== line) throw new RepairLedgerError();
    previous = sha256(line);
    return Object.freeze(record);
  });
}

export function encodeLedgerRecord(record, records, reasons) {
  const last = records.at(-1);
  const previous = last ? sha256(`${JSON.stringify(last)}\n`) : ZERO_HASH;
  return canonicalLine(record, records.length + 1, previous, reasons);
}
