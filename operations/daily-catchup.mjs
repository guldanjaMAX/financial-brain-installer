import { onlyPartlyRead, providerNoChangeCheckAt, providerWithheldCheckAt } from "../worker/src/lib/source-receipt.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const COOLDOWN = 15 * MINUTE;

function wallTime(format, instant) {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

export function latestDailySlot(plan, instant) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: plan.timezone, calendar: "iso8601", numberingSystem: "latn",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
  });
  const [minute, hour] = plan.cron.trim().split(/\s+/u).map(Number);
  const today = new Date(wallTime(format, instant));
  today.setUTCHours(hour, minute, 0, 0);

  // Search forward in instant order within the IANA UTC offset bounds. A fold
  // chooses the first occurrence and a gap chooses the first valid local instant.
  const locate = (target) => {
    for (let time = target - 24 * 60 * MINUTE; time <= target + 24 * 60 * MINUTE; time += MINUTE) {
      if (wallTime(format, time) < target) continue;
      // Some IANA offsets and transitions have second precision.
      let earlier = time - MINUTE;
      while (time - earlier > SECOND) {
        const probe = earlier + Math.floor((time - earlier) / (2 * SECOND)) * SECOND;
        if (wallTime(format, probe) < target) earlier = probe;
        else time = probe;
      }
      return time;
    }
    throw new Error("the daily wall-clock slot could not be resolved");
  };
  let slot = locate(today.getTime());
  if (slot > instant.getTime()) {
    // This is arithmetic on the local calendar date encoded as UTC fields.
    today.setUTCDate(today.getUTCDate() - 1);
    slot = locate(today.getTime());
  }
  return new Date(slot).toISOString();
}

export function dailySlotCovered(name, row, slot, now) {
  const run = row?.latest_run;
  const inSlot = (date) => typeof date === "string" && Date.parse(date) >= slot && Date.parse(date) <= now;
  if (row?.status !== "ready" || row.state !== "ok") return false;
  const passed = row?.last_successful_run_at;
  if (passed != null && !(Date.parse(passed) <= now)) return false;
  // Bank freshness is the oldest successful sync across active connections.
  if (name === "bank_activity") return row.kind === "bank_activity" && inSlot(passed);
  if (row.kind === "bank_activity") return false;
  if (providerNoChangeCheckAt(row.kind, run) && inSlot(run.finished_at)) return true;
  if (["drive", "upload"].includes(row.kind) && inSlot(providerWithheldCheckAt(row.kind, run))) return true;
  if (onlyPartlyRead(row.kind, run) && inSlot(run.finished_at)) return true;
  return inSlot(passed) && inSlot(run?.finished_at) &&
    Date.parse(run.finished_at) === Date.parse(passed) &&
    typeof run.started_at === "string" &&
    Date.parse(run.started_at) <= Date.parse(run.finished_at) &&
    run.outcome === "completed" && run.walk_complete === true &&
    !run.error && !run.refusal_reason && !run.docs_failed && !run.docs_refused;
}

export function decideDailyCatchup({ plan, definitionHash, inventory, sourceNames, attempt, now, coverageBlocked, localChecks }) {
  const instant = now();
  const slot = latestDailySlot(plan, instant);
  const metadata = {
    identity: plan.identity.id, definition_hash: definitionHash, source_plan_hash: plan.source_plan_hash,
    slot, attempted_at: instant.toISOString(), outcome: "started",
  };
  const slotTime = Date.parse(slot);
  const checkedAt = instant.getTime();
  const sameAttempt = attempt?.identity === metadata.identity && attempt.definition_hash === definitionHash &&
    attempt.source_plan_hash === metadata.source_plan_hash && attempt.slot === slot;
  // A shared receipt cannot prove this machine walked its physical roots.
  // Require a local check in this slot as well as the durable source receipt.
  const coverage = sourceNames.map(name => {
    if (localChecks?.has(name)) {
      const at = localChecks.get(name);
      if (!sameAttempt || !Number.isSafeInteger(at) || at < slotTime || at > checkedAt) return false;
    }
    return dailySlotCovered(name, inventory?.[name], slotTime, checkedAt);
  });
  if (!coverageBlocked && coverage.length && coverage.every(Boolean)) return { reason: "daily_slot_already_checked" };
  // A local attempt alone can only defer a retry.
  const elapsed = checkedAt - Date.parse(attempt?.attempted_at);
  // A one-hour clock correction can put a completed attempt ahead of us.
  // A local folder still needs a walk on this computer. Never defer
  // missing or unhealthy sources on the strength of a previous attempt.
  if (!coverageBlocked && !localChecks?.size && sourceNames.length &&
      sourceNames.every(name => inventory?.[name]?.status === "ready" && inventory[name].state === "ok") &&
      elapsed < 0 && elapsed >= -60 * MINUTE && attempt.outcome === "complete" &&
      attempt.identity === metadata.identity && attempt.definition_hash === definitionHash &&
      attempt.source_plan_hash === metadata.source_plan_hash &&
      attempt.slot === latestDailySlot(plan, new Date(attempt.attempted_at))) return { reason: "daily_clock_rewind" };
  if (sameAttempt &&
      ["started", "incomplete"].includes(attempt.outcome) && elapsed >= 0 && elapsed < COOLDOWN) {
    return { reason: "daily_slot_retry_cooldown" };
  }
  return { metadata, coveredNames: new Set(sourceNames.filter((_name, index) => coverage[index])) };
}
