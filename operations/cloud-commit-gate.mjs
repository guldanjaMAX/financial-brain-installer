// The append-only boundary schema belongs to the prerequisite lane. Older
// databases have no cloud writer and must keep their existing update behavior.
export const CLOUD_COMMIT_GATE_SCHEMA = 73;
const validEpoch = value => Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER - 1;
const fail = () => Object.assign(new Error("The cloud write gate could not be verified. Keep cloud sync paused and retry the verified update."),
  { supportCode: "SAFETY_REVIEW_REQUIRED" });

function single(response) {
  if (!Array.isArray(response?.results) || response.results.length !== 1) throw fail();
  const row = response.results[0];
  if (!validEpoch(row?.epoch) || !["open", "paused"].includes(row.state) ||
      !Number.isSafeInteger(row.now_ms) || row.now_ms < 0) throw fail();
  return row;
}

async function readGate({ queryDatabase, accountId, databaseId }) {
  return single(await queryDatabase(accountId, databaseId,
    `SELECT state, epoch, reason, CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms
       FROM write_barrier WHERE id = 1`));
}

export async function closeCloudCommitGate(context, { reason, epochFloor = 0 } = {}) {
  if (Number.isSafeInteger(context.schemaVersion) && context.schemaVersion < CLOUD_COMMIT_GATE_SCHEMA) return null;
  if (!Number.isSafeInteger(context.schemaVersion) || !["update", "rollback"].includes(reason) ||
      !Number.isSafeInteger(epochFloor) || epochFloor < 0 || epochFloor >= Number.MAX_SAFE_INTEGER - 2) throw fail();
  const { queryDatabase, accountId, databaseId } = context;
  const changed = single(await queryDatabase(accountId, databaseId,
    `UPDATE write_barrier SET state = 'paused', epoch = MAX(epoch, ?) + 1,
            reason = ?, changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = 1 AND epoch >= 1 AND epoch < ?
      RETURNING state, epoch, reason, CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms`,
    [epochFloor, reason, Number.MAX_SAFE_INTEGER - 2]));
  const saved = await readGate(context);
  if (changed.state !== "paused" || changed.reason !== reason || changed.epoch <= epochFloor ||
      saved.state !== changed.state || saved.epoch !== changed.epoch || saved.reason !== reason ||
      saved.now_ms < changed.now_ms) throw fail();
  return Object.freeze({ epoch: saved.epoch, reason, closedAtMs: changed.now_ms });
}

export async function resumeCloudCommitGate(context, pause) {
  if (pause === null) return;
  // A rollback never reopens. Only the verified update that owns this exact
  // paused epoch may resume, and every resume invalidates pre-pause writers.
  if (!validEpoch(pause?.epoch) || pause.reason !== "update") throw fail();
  const { queryDatabase, accountId, databaseId } = context;
  const changed = single(await queryDatabase(accountId, databaseId,
    `UPDATE write_barrier SET state = 'open', epoch = epoch + 1, reason = 'active',
            changed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = 1 AND state = 'paused' AND epoch = ? AND reason = 'update'
      RETURNING state, epoch, reason, CAST(unixepoch('subsec') * 1000 AS INTEGER) AS now_ms`,
    [pause.epoch]));
  const saved = await readGate(context);
  if (changed.state !== "open" || changed.epoch !== pause.epoch + 1 || changed.reason !== "active" ||
      saved.state !== changed.state || saved.epoch !== changed.epoch || saved.reason !== changed.reason) throw fail();
}

export async function requireCloudCommitExpiry(context, pause, { wait, minimumMs, onWaiting = () => {} } = {}) {
  if (pause === null) return;
  if (!validEpoch(pause?.epoch) || !Number.isSafeInteger(pause.closedAtMs) ||
      !Number.isSafeInteger(minimumMs) || minimumMs < 20 * 60_000 || typeof wait !== "function") throw fail();
  const deadline = pause.closedAtMs + minimumMs;
  const before = await readGate(context);
  if (before.state !== "paused" || before.epoch !== pause.epoch || before.reason !== pause.reason) throw fail();
  // Vector quiet does not observe a cloud writer. Time travel can resurrect
  // its old epoch, so keep the full legacy grace separately, measured by D1's
  // non-restored clock, before restoring any boundary state. A short wait or
  // unreadable clock never becomes proof. No fixed wait is added to updates.
  if (before.now_ms < deadline) {
    onWaiting(deadline - before.now_ms);
    await wait(deadline - before.now_ms);
  }
  const after = await readGate(context);
  if (after.state !== "paused" || after.epoch !== pause.epoch || after.reason !== pause.reason ||
      after.now_ms < deadline) throw fail();
}
