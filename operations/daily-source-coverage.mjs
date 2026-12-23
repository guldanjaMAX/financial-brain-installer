/** Local planning evidence only. No provider, credential, or inventory I/O. */
export function dailyTaskReadiness(plan, schedule) {
  if (!schedule?.installed) return { reason_code: "task_not_installed", reason: "The daily task is not installed for this Brain and user." };
  if (!schedule.enabled) return { reason_code: "task_paused", reason: "The daily task is paused." };
  if (plan.enabled === false) return { reason_code: "daily_plan_paused", reason: "Daily imports are off in this manifest." };
  if (schedule.registered_node_present === false || schedule.registered_node_usable === false) {
    return { reason_code: "task_node_unavailable", reason: "The daily task needs its installed Node runtime restored." };
  }
  if (schedule.registered_runner_usable === false) {
    return { reason_code: "task_runner_unavailable", reason: "The daily task needs its installed tools restored." };
  }
  const traveling = plan.timezone_only_mismatch === true && schedule.plan_matches_registered_definition === true;
  if (plan.ready === false && !traveling) return { reason_code: "daily_plan_not_ready", reason: "The daily source plan needs review before imports can run." };
  if (schedule.verified !== true && schedule.plan_matches_registered_definition !== true) {
    return { reason_code: "task_definition_changed", reason: "The daily task needs to be updated to match this manifest." };
  }
  return null;
}

export function dailySourceCoverage(plan, schedule) {
  const task = dailyTaskReadiness(plan, schedule);
  const scheduled = [], outside = [];
  for (const source of plan.sources) {
    let decision;
    if (source.class === "disabled") decision = { reason_code: "source_disabled", reason: "This source is not enabled in the manifest." };
    else if (source.class === "held") decision = { reason_code: "source_held", reason: source.hold_reason || source.reason || "This source is waiting for its saved review." };
    else if (source.class === "connect-required") decision = { reason_code: "connection_needed", reason: "This source needs to be connected on this computer." };
    else if (source.class === "unsupported") decision = { reason_code: "source_unavailable", reason: "This version has no daily reader for this source." };
    else if (source.owner === "existing-local-scheduler") decision = { reason_code: "separate_local_schedule", reason: "A separate local schedule handles this source." };
    else if (source.class === "server-managed") decision = { reason_code: "worker_managed", reason: "The Brain's own schedule handles this source." };
    else if (source.class === "push") decision = { reason_code: "push_managed", reason: "This source sends updates directly to the Brain." };
    else if (source.class === "resident-capture") decision = { reason_code: "resident_capture", reason: "This source uses its separate capture process." };
    else if (source.class === "snapshot") decision = { reason_code: "snapshot", reason: "This source is a saved snapshot with no daily import." };
    else if (source.class === "machine-pull" && source.owner === "daily-task") {
      decision = source.status !== "ready"
        ? { reason_code: "source_not_ready", reason: source.reason || "This source needs its local connection or settings checked." }
        : task;
      if (!decision) { scheduled.push(source.key); continue; }
    } else decision = { reason_code: "separate_refresh", reason: "This source has no reader assigned to the daily task." };
    outside.push(Object.freeze({ source: source.key, ...decision }));
  }
  return Object.freeze({ scope: "local_plan", scheduled_sources: Object.freeze(scheduled), will_not_run: Object.freeze(outside) });
}
