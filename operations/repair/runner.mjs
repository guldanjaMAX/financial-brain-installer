import { createHash } from "node:crypto";
import { assertRepairStayedWithinGuard, enterRepair, leaveRepair } from "./guard.mjs";
import { DETECT_STATES, RepairLedgerError } from "./ledger.mjs";

export const REPAIR_REGISTRY = Object.freeze([]);
const CATALOG_VERSION = 1;
const HELD_REPAIRS = Object.freeze([]);
const OFFER_MIN_MS = 5000;
const OFFER_MAX_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export function isRepairHeld(id) {
  return HELD_REPAIRS.includes(id);
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

export function repairPlanId({ productVersion, manifestFingerprint, pair, evidence }) {
  return createHash("sha256").update(JSON.stringify(canonical({
    catalog_version: CATALOG_VERSION, product_version: productVersion,
    repair_id: pair.id, variant: pair.variant, manifest_fingerprint: manifestFingerprint, evidence,
  }))).digest("hex");
}

export function buildRepairActions(tables, id, lease, { detecting = false } = {}) {
  const table = Object.hasOwn(tables, id) ? tables[id] : {};
  const entries = Object.entries(table).filter(([, entry]) =>
    !detecting || (entry.read_only === true && !entry.takes_lifecycle_lock));
  return Object.freeze(Object.fromEntries(entries.map(([name, entry]) => {
    if (!entry.takes_lifecycle_lock) return [name, entry.call];
    return [name, (...args) => {
      lease.assertOwned();
      // Lock-taking CLI functions take their options after positional arguments.
      const last = args.at(-1);
      const options = last == null || typeof last === "object" ? args.pop() : undefined;
      return entry.call(...args, { ...options, lifecycleLockHeld: true });
    }];
  })));
}

function reply(exit_code, line, details = {}) {
  return { exit_code, lines: line ? [line] : [], ...details };
}

function rateRefusal(records, id, version, now) {
  const applies = records.filter((record) => record.phase === "rechecked");
  const current = applies.filter((record) => record.repair_id === id && record.product_version === version);
  const misses = current.filter((record) => record.result !== "no_change").slice(-2);
  if (current.some((record) => record.reason_code === "forbidden_path") ||
      misses.length === 2 && misses.every((record) => record.result === "not_fixed")) return "needs_team";
  const recent = applies.filter((record) => now - record.timestamp < DAY_MS);
  if (recent.length >= 6 || recent.filter((record) => record.repair_id === id).length >= 3) return "rate_limit";
  return null;
}

async function inspect(pair, deps) {
  const actions = buildRepairActions(deps.actions, pair.id, undefined, { detecting: true });
  const result = await pair.detect({ now: deps.now(), actions });
  if (!DETECT_STATES.includes(result.status) || !pair.reasons.includes(result.reason_code) ||
      !result.evidence || typeof result.evidence !== "object" || Array.isArray(result.evidence) ||
      !result.display || typeof result.display !== "object" || Array.isArray(result.display)) {
    throw new TypeError("Invalid repair detector result.");
  }
  return result;
}

async function inspectForPlan(pair, deps) {
  const fingerprint = deps.manifestFingerprint();
  const detected = await inspect(pair, deps);
  if (deps.manifestFingerprint() !== fingerprint) return null;
  return { detected, fingerprint };
}

function recordFor(deps, pair, before, plan, fields) {
  return {
    schema_version: 1, timestamp: deps.now(), product_version: deps.productVersion,
    catalog_version: CATALOG_VERSION, platform: deps.platform, repair_id: pair.id, variant: pair.variant,
    phase: "offered", detect_before: before.status, reason_code: before.reason_code,
    result: null, detect_after: null, duration_ms: 0, plan_id_prefix: plan.slice(0, 12),
    ...fields,
  };
}

async function check(args, deps, planFor) {
  const rows = [];
  let first;
  for (const pair of deps.registry) {
    const observation = await inspectForPlan(pair, deps);
    if (!observation) return moved();
    const { detected, fingerprint } = observation;
    rows.push({ repair_id: pair.id, variant: pair.variant, status: detected.status, display: detected.display });
    if (!first && detected.status === "problem_found" && !isRepairHeld(pair.id)) {
      first = { pair, detected, fingerprint };
    }
  }
  const lines = rows.map(({ repair_id, status, display }) => {
    const detail = Object.keys(display).length ? ` ${JSON.stringify(display)}` : "";
    return `${repair_id}: ${status}${detail}`;
  });
  if (!first) return { exit_code: rows.some(({ status }) => status !== "ok") ? 3 : 0, rows, lines };
  const { pair, detected, fingerprint } = first;
  if (deps.manifestFingerprint() !== fingerprint) return moved();
  const plan = planFor(pair, detected, fingerprint);
  const apply = args.applyLine(pair.id, plan);
  await deps.ledger.transaction(() => deps.ledger.append(recordFor(deps, pair, detected, plan)));
  return {
    exit_code: 2, rows, offer: { repair_id: pair.id, plan_id: plan, apply,
      found: pair.found, question: pair.question, change: pair.change },
    lines: [...lines, pair.found, pair.question, pair.change, `Plan ID: ${plan}`, apply],
  };
}

function moved() {
  return reply(3, "The repair plan changed. Run the repair check again.");
}

async function applyRepair(args, deps, planFor) {
  const pair = deps.registry.find(({ id }) => id === args.apply);
  if (!pair || isRepairHeld(pair.id)) return reply(3, "This repair is unavailable.");
  const observation = await inspectForPlan(pair, deps);
  if (!observation) return moved();
  const { detected: before, fingerprint } = observation;
  if (before.status !== "problem_found") return reply(3, "The repair check no longer shows a confirmed problem.");
  const plan = planFor(pair, before, fingerprint);
  if (plan !== args.approve) return moved();
  const hasOffer = (records, now) => records.some((record) => {
    const age = now - record.timestamp;
    return record.phase === "offered" && record.plan_id_prefix === plan.slice(0, 12) &&
      record.repair_id === pair.id && record.variant === pair.variant &&
      record.product_version === deps.productVersion && record.catalog_version === CATALOG_VERSION &&
      age >= OFFER_MIN_MS && age <= OFFER_MAX_MS;
  });
  const missingOffer = () => reply(3, "This repair needs a current offer and time for your approval.");
  if (!hasOffer(deps.ledger.read(), deps.now())) return missingOffer();
  return deps.ledger.transaction(async () => {
    const records = deps.ledger.read();
    const now = deps.now();
    if (!hasOffer(records, now)) return missingOffer();
    const reason = rateRefusal(records, pair.id, deps.productVersion, now);
    if (reason) {
      const result = "refused_rate_limit";
      deps.ledger.append(recordFor(deps, pair, before, plan, { phase: "applied", result, reason_code: reason }));
      return reply(3, reason === "needs_team" ? "This repair needs the support team." :
        "This repair has reached its daily limit. Try again later.", { result });
    }
    const runFix = async (lease) => {
      // The ledger transaction may have waited behind another command.
      const freshObservation = await inspectForPlan(pair, deps);
      if (!freshObservation) return moved();
      const { detected: fresh, fingerprint: freshFingerprint } = freshObservation;
      if (fresh.status !== "problem_found" || planFor(pair, fresh, freshFingerprint) !== plan) return moved();
      if (!hasOffer(records, deps.now())) return missingOffer();
      lease?.assertOwned();
      const started = deps.now();
      const actions = buildRepairActions(deps.actions, pair.id, lease);
      let result;
      let failed;
      enterRepair(pair.id);
      try {
        try {
          const outcome = await pair.fix({ actions, lease });
          if (outcome?.no_change === true) result = "no_change";
        } finally {
          assertRepairStayedWithinGuard();
        }
      } catch (error) {
        failed = error?.code === "REPAIR_FORBIDDEN_PATH" ? "forbidden_path" :
          error?.rolled_back === true ? "rolled_back" : "fix_failed";
      } finally {
        leaveRepair();
      }
      let after = "unknown";
      if (failed !== "forbidden_path") {
        try { after = (await inspect(pair, deps)).status; } catch { /* A failed readback cannot prove repair. */ }
      }
      result = failed === "rolled_back" ? "rolled_back" : failed ? "not_fixed" :
        result ?? (after === "ok" ? "fixed" : "not_fixed");
      deps.ledger.append(recordFor(deps, pair, fresh, plan, {
        timestamp: started, phase: "rechecked", result, detect_after: after,
        reason_code: failed ?? fresh.reason_code, duration_ms: Math.max(0, deps.now() - started),
      }));
      const exit = failed === "forbidden_path" || failed === "fix_failed" ? 1 :
        result === "no_change" ? 3 : result === "fixed" ? 0 : 4;
      return reply(exit, pair.sentences[result], { result });
    };
    return pair.works_on_lifecycle_lock ? runFix(undefined) : deps.lock(runFix);
  });
}

export async function runRepair(args, deps) {
  const planFor = (pair, { evidence }, manifestFingerprint) => repairPlanId({
    productVersion: deps.productVersion, manifestFingerprint, pair, evidence,
  });
  try {
    if (args.history) {
      const records = deps.ledger.read().slice(-20);
      return { exit_code: 0, records, lines: records.map((record) => JSON.stringify(record)) };
    }
    return await (args.apply ? applyRepair(args, deps, planFor) : check(args, deps, planFor));
  } catch (error) {
    if (error instanceof RepairLedgerError) return reply(1, error.message);
    if (error?.code === "REPAIR_LEDGER_BUSY") {
      return reply(3, "The repair history is locked. Try again later or ask the support team to check it.");
    }
    if (error?.code === "brain_lifecycle_busy" || error?.code === "brain_lifecycle_recovery_required") {
      return reply(3, "Another Brain operation has the lifecycle lock. Try again later.");
    }
    throw error;
  }
}
