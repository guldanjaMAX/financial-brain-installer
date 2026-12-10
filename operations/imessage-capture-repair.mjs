/** Reconcile opted-in capture only after the caller's lifecycle lease is released. */
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { acquireBrainLifecycleLock, readBrainRecoveryFenceReadOnly } from "./brain-lifecycle-lock.mjs";
import { captureInstalledSchedulerDefinition, launchctlChildEnvironment, renderLaunchAgentPlist,
  schedulerLockHeld } from "./drive-scheduler.mjs";
import { buildImessageSchedulerPlan, IMESSAGE_SCHEDULER_SPEC, installImessageScheduler,
  statusImessageScheduler } from "./imessage-scheduler.mjs";
import { readDisabledSchedulerLabels } from "./update-scheduler-inventory.mjs";
import { captureStatePath, readImessageCaptureProof, imessageCaptureFailureReason } from "./imessage-capture-proof.mjs";
import { loadCaptureState } from "../connectors/imessage.mjs";

const RUNNING = "Messages capture is running. There are no new messages on this Mac to add.";
const DELIVERED = "Messages capture is running again. The waiting messages have been added.";
const OPEN = "Open conversations will be added after they go quiet.";
const UNVERIFIED = "Messages capture has not been verified yet. Messages after the last confirmed capture may be missing.";
const FDA = "In System Settings > Privacy & Security > Full Disk Access, turn on the switch for the Messages capture helper shown here. I will check capture again.";
const unresolved = (reason, withheld = 0) => ({ status: "unverified", reason, message: UNVERIFIED, withheld });
const permissionProblem = (reason, executable) => ({ status: "unverified", reason, withheld: 0,
  message: "Messages capture needs macOS Full Disk Access for its scheduled Node helper. " +
    "Open System Settings > Privacy & Security > Full Disk Access and enable the exact helper" +
    (typeof executable === "string" && !/[\u0000-\u001f\u007f]/u.test(executable) ? `: ${executable}. ` : ". ") +
    "A Terminal grant does not cover this helper. The next scheduled tick will check capture again." });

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
        return { enabled: false, installed: status.installed,
          busy: status.installed && (status.running || schedulerLockHeld(status, scheduler)) };
      }
      const busy = status.running || schedulerLockHeld(status, scheduler);
      if (busy) return { enabled: true, busy };
      const snapshot = captureInstalledSchedulerDefinition(path, { ...scheduler, spec: IMESSAGE_SCHEDULER_SPEC, includeRuntime: true });
      const fullDefinition = snapshot.serialized === renderLaunchAgentPlist(status);
      return {
        enabled: true, loaded: snapshot.wasLoaded, installed: snapshot.exists,
        exact: status.definitionMatches && status.interpreterPresent &&
          [renderLaunchAgentPlist(status), renderLaunchAgentPlist(status, { registrationOnly: true })].includes(snapshot.serialized) &&
          snapshot.runtime?.runAtLoad === fullDefinition,
        lastExit: status.lastExitCode, runs: status.runs, settled: status.state === "not running",
      };
    },
    executable: () => plan().nodePath,
    install: () => installImessageScheduler(path, { ...scheduler, registrationOnly: true }),
    async run({ expectedExecutable } = {}) {
      if (io.fence()) return { reason: "update_recovery_required" };
      const current = io.inspect();
      if (!(current.enabled && current.loaded && current.exact) || !Number.isSafeInteger(current.runs)) return null;
      const target = plan();
      if (expectedExecutable && target.nodePath !== expectedExecutable) return null;
      const before = readProof()?.id;
      const started = launchctl(["kickstart", "-p", target.service]);
      const pid = Number(String(started?.stdout ?? "").trim());
      if (started?.status !== 0 || !Number.isSafeInteger(pid) || pid <= 0) return null;
      const deadline = now() + 5000;
      for (let attempt = 0; attempt < 10 && now() <= deadline; attempt++) {
        const proof = readProof();
        if (proof?.id && proof.id !== before && proof.schedulerPid === pid) {
          const status = io.inspect();
          if (status.enabled && status.loaded && status.exact && status.settled && status.runs > current.runs &&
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
      if (switched === "switch_unavailable") return permissionProblem("full_disk_access_switch_unavailable", executable);
      if (switched === true) proof = await io.run({ expectedExecutable: executable });
    }
    if (proof?.reason === "full_disk_access_denied") return permissionProblem(proof.reason, proof.executable ?? io.executable());
    const withheld = Number.isSafeInteger(proof?.withheld) && proof.withheld > 0 ? proof.withheld : 0;
    if (proof?.complete !== true) return unresolved(imessageCaptureFailureReason(proof), withheld);
    const rebased = proof.rebasedFrom === before && proof.history === "legacy_unverified" &&
      Number.isSafeInteger(proof.highWater) && proof.highWater >= 0 && proof.highWater < before;
    if (!Number.isSafeInteger(proof.highWater) || (proof.highWater < before && !rebased)) return unresolved("history_rewind");
    const after = await io.readWatermark();
    if (after !== proof.highWater || (after < before && !rebased)) return unresolved("delivery_unverified");
    if (rebased) return { status: "partial", reason: "capture_partial", withheld,
      message: "Messages capture is running again from the verified stored-history anchor. Earlier history has not been verified and still needs review." };
    if (withheld) return { status: "partial", reason: "capture_partial", withheld,
      message: "Messages capture is running. Some earlier rows or documents still need review; newer messages continue to be captured." };
    const historyNote = proof.history && proof.history !== "verified"
      ? " Earlier history has not been verified; this confirms current capture only." : "";
    // The capture checkpoint includes intentionally skipped rows and saved open conversations.
    if (after === proof.highWater && (after === before || proof.accepted === 0)) {
      return { status: "quiet", message: (proof.open > 0 ? `Messages capture is running. ${OPEN}` : RUNNING) + historyNote };
    }
    if (after > before && after >= proof.highWater && proof.accepted > 0) {
      return { status: "delivered", message: (proof.open > 0 ? `Messages capture is running again. Completed conversations were added. ${OPEN}` : DELIVERED) + historyNote };
    }
    return unresolved("delivery_unverified");
  } catch (error) {
    return unresolved(error?.code === "brain_lifecycle_recovery_required" ? "update_recovery_required" : imessageCaptureFailureReason(error));
  }
}

/** The newly installed child can register a missing next tick even when its
 * older package parent has no post-lease repair hook. This never runs capture
 * or claims delivery. The scheduled child must obtain its own lifecycle lease. */
export async function registerImessageCaptureAfterUpdate({ manifestPath, manifest, platform, native,
  lifecycle, assertOwned = () => {} }, effects = {}) {
  if (platform !== "darwin" || manifest?.corpora?.imessage?.enabled !== true) return null;
  const io = { ...nativeEffects(manifestPath, { platform, ...native }, lifecycle, delay, Date.now), ...effects };
  try {
    assertOwned();
    const current = await io.inspect();
    if (current.enabled === false && current.installed === false) return { status: "paused" };
    if (current.busy) return { status: "pending", reason: "capture_busy" };
    if (current.enabled && current.installed && current.loaded && current.exact) return { status: "unchanged" };
    if (current.enabled !== true && !(current.enabled === false && current.installed === true)) return unresolved("scheduler_unverified");
    assertOwned();
    await io.install();
    assertOwned();
    const installed = await io.inspect();
    if (!(installed.enabled && installed.installed && installed.loaded && installed.exact)) return unresolved("scheduler_unverified");
    return { status: "registered", message: "Messages capture is scheduled. Its next check will run after this update releases the Brain." };
  } catch {
    return unresolved("scheduler_unverified");
  }
}
