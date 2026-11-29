/** Reconcile opted-in capture only after the caller's lifecycle lease is released. */
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acquireBrainLifecycleLock, readBrainRecoveryFenceReadOnly } from "./brain-lifecycle-lock.mjs";
import { captureInstalledSchedulerDefinition, launchctlChildEnvironment, renderLaunchAgentPlist,
  schedulerLockHeld } from "./drive-scheduler.mjs";
import { buildImessageSchedulerPlan, IMESSAGE_SCHEDULER_SPEC, installImessageScheduler,
  statusImessageScheduler } from "./imessage-scheduler.mjs";
import { readDisabledSchedulerLabels } from "./update-scheduler-inventory.mjs";
import { captureStatePath, readImessageCaptureProof } from "./imessage-capture-proof.mjs";
import { loadCaptureState } from "../connectors/imessage.mjs";

const RUNNING = "Messages capture is running. There are no new messages on this Mac to add.";
const DELIVERED = "Messages capture is running again. The waiting messages have been added.";
const OPEN = "Open conversations will be added after they go quiet.";
const UNVERIFIED = "Messages capture has not been verified yet. Messages after the last confirmed capture may be missing.";
const FDA = "In System Settings > Privacy & Security > Full Disk Access, turn on the switch for the Messages capture helper shown here. I will check capture again.";
const unresolved = (reason, withheld = 0) => ({ status: "unverified", reason, message: UNVERIFIED, withheld });

function nativeEffects(path, native, lifecycle, sleep, now) {
  const launchctl = native.launchctl ?? ((args) => spawnSync("/bin/launchctl", args, {
    encoding: "utf8", env: launchctlChildEnvironment(), timeout: 3000, maxBuffer: 1024 * 1024,
  }));
  const scheduler = { ...native, launchctl };
  const lockOptions = { ...lifecycle, manifestPath: path, operation: "imessage-capture-repair" };
  const readProof = () => readImessageCaptureProof(path);
  const plan = () => buildImessageSchedulerPlan(path, scheduler);
  const io = {
    reserve: () => acquireBrainLifecycleLock(lockOptions),
    fence: () => readBrainRecoveryFenceReadOnly(lockOptions),
    optedIn: () => plan().manifest.corpora.imessage.enabled === true,
    readWatermark: () => loadCaptureState(captureStatePath(path), { strict: true }).last_rowid,
    inspect() {
      const status = statusImessageScheduler(path, scheduler);
      if (readDisabledSchedulerLabels(scheduler).has(status.label)) {
        return { enabled: false, installed: status.installed };
      }
      const busy = status.running || schedulerLockHeld(status, scheduler);
      if (busy) return { enabled: true, busy };
      const snapshot = captureInstalledSchedulerDefinition(path, { ...scheduler, spec: IMESSAGE_SCHEDULER_SPEC });
      return {
        enabled: true, loaded: snapshot.wasLoaded, installed: snapshot.exists,
        exact: status.definitionMatches && status.interpreterPresent &&
          [renderLaunchAgentPlist(status), renderLaunchAgentPlist(status, { registrationOnly: true })].includes(snapshot.serialized),
        lastExit: status.lastExitCode,
      };
    },
    executable: () => plan().nodePath,
    install: () => installImessageScheduler(path, { ...scheduler, registrationOnly: true }),
    async run({ expectedExecutable } = {}) {
      if (io.fence()) return { reason: "update_recovery_required" };
      const current = io.inspect();
      if (!(current.enabled && current.loaded && current.exact)) return null;
      const target = plan();
      if (expectedExecutable && target.nodePath !== expectedExecutable) return null;
      const before = readProof()?.id;
      if (launchctl(["kickstart", target.service])?.status !== 0) return null;
      const deadline = now() + 5000;
      for (let attempt = 0; attempt < 10 && now() <= deadline; attempt++) {
        const proof = readProof();
        if (proof?.id && proof.id !== before) {
          const status = io.inspect();
          if (status.enabled && status.loaded && status.exact &&
              status.lastExit === (proof.complete || proof.reason === "backlog_pending" ? 0 : 1) &&
              plan().nodePath === target.nodePath) {
            return { ...proof, executable: target.nodePath };
          }
        }
        await sleep(500);
      }
      return null;
    },
  };
  return io;
}

export async function repairImessageCapture({ manifestPath, manifest, platform, native, lifecycle, ownerAction }, effects = {}) {
  if (platform !== "darwin" || manifest?.corpora?.imessage?.enabled !== true) return null;
  const sleep = effects.sleep ?? delay;
  const now = effects.now ?? Date.now;
  const io = { ...nativeEffects(manifestPath, { platform, ...native }, lifecycle, sleep, now), ...effects };
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      let lease;
      try { lease = await io.reserve(); }
      catch (error) {
        if (error?.code !== "brain_lifecycle_busy") throw error;
      }
      if (lease) {
        try {
          lease.assertOwned();
          if (await io.fence()) return unresolved("update_recovery_required");
          if (!await io.optedIn()) return null;
          const current = await io.inspect();
          // Explicit pause removes the plist. An interrupted update leaves it in place.
          if (current.enabled === false && current.installed === false) return { status: "paused" };
          if (current.enabled !== true && !(current.enabled === false && current.installed === true)) {
            return unresolved("scheduler_unverified");
          }
          if (!current.busy) {
            if (!current.enabled || !current.loaded || !current.exact || current.lastExit > 0) {
              await io.install();
              const installed = await io.inspect();
              if (!(installed.enabled && installed.loaded && installed.installed && installed.exact)) {
                return unresolved("scheduler_unverified");
              }
            }
            break;
          }
        } finally { lease.release(); }
      }
      if (attempt === 2) return unresolved("capture_busy");
      await sleep(500);
    }

    const before = await io.readWatermark();
    let proof = await io.run();
    if (proof?.reason === "full_disk_access_denied" && ownerAction) {
      // The shared update owns the budget and privately verifies which switch
      // is already present. Daily runs supply no action broker.
      const executable = proof.executable ?? io.executable();
      const switched = await ownerAction({ kind: "imessage_full_disk_access", message: FDA, executable });
      if (switched === "switch_unavailable") return unresolved("full_disk_access_switch_unavailable");
      if (switched === true) proof = await io.run({ expectedExecutable: executable });
    }
    const withheld = Number.isSafeInteger(proof?.withheld) && proof.withheld > 0 ? proof.withheld : 0;
    if (proof?.complete !== true) return unresolved([
      "full_disk_access_denied", "chat_db_missing", "chat_db_unreadable", "history_rewind",
      "update_recovery_required", "backlog_pending",
    ].includes(proof?.reason) ? proof.reason : "capture_unverified", withheld);
    if (!Number.isSafeInteger(proof.highWater) || proof.highWater < before) return unresolved("history_rewind");
    const after = await io.readWatermark();
    if (withheld) return unresolved("capture_partial", withheld);
    // The capture checkpoint includes intentionally skipped rows and saved open conversations.
    if (after === proof.highWater && (after === before || proof.accepted === 0)) {
      return { status: "quiet", message: proof.open > 0 ? `Messages capture is running. ${OPEN}` : RUNNING };
    }
    if (after > before && after >= proof.highWater && proof.accepted > 0) {
      return { status: "delivered", message: proof.open > 0 ? `Messages capture is running again. Completed conversations were added. ${OPEN}` : DELIVERED };
    }
    return unresolved("delivery_unverified");
  } catch (error) {
    return unresolved(error?.code === "brain_lifecycle_recovery_required" ? "update_recovery_required" : "capture_unverified");
  }
}
