import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureOnce, loadCaptureState, saveCaptureState } from "../connectors/imessage.mjs";
import { repairImessageCapture } from "../operations/imessage-capture-repair.mjs";

const input = { platform: "darwin", manifestPath: "unused.json", manifest: { corpora: { imessage: { enabled: true } } } };
const exact = { enabled: true, installed: true, loaded: true, exact: true };
const quiet = { complete: true, highWater: 1, accepted: 0 };

function fixture({ job = exact, installJob = exact, proofs = [quiet], watermarks = [1, 1], locked = 0, fence = null } = {}) {
  const calls = [];
  const scheduledRequests = [];
  let held = false;
  const effects = {
    reserve() {
      calls.push("reserve");
      if (locked-- > 0) throw Object.assign(new Error(), { code: "brain_lifecycle_busy" });
      held = true;
      return { assertOwned() {}, release() { calls.push("release"); held = false; } };
    },
    fence: () => fence,
    optedIn: () => true,
    sleep: () => calls.push("wait"),
    inspect() { calls.push("inspect"); return job; },
    install() { calls.push("install"); job = installJob; },
    readWatermark() { calls.push("watermark"); return watermarks.shift(); },
    run(request) {
      calls.push(held ? "under-lease" : "scheduled");
      scheduledRequests.push(request);
      return proofs.shift();
    },
    executable: () => "fixture helper",
  };
  return { calls, scheduledRequests, effects, run: (ownerAction) => repairImessageCapture({ ...input, ownerAction }, effects) };
}

test("an old watermark does not turn a healthy quiet job into a stopped job", async () => {
  const f = fixture();
  assert.equal((await f.run()).status, "quiet");
  assert.deepEqual(f.calls, ["reserve", "inspect", "release", "watermark", "scheduled", "watermark"]);
});

test("a missing job installs once and reads back before a quiet pass", async () => {
  const f = fixture({ job: { enabled: true, installed: false, loaded: false } });
  assert.equal((await f.run()).status, "quiet");
  assert.deepEqual(f.calls, ["reserve", "inspect", "install", "inspect", "release", "watermark", "scheduled", "watermark"]);
});

test("a stranded update pause installs once and catches up after releasing the lease", async () => {
  const f = fixture({ job: { enabled: false, installed: true, loaded: false } });
  assert.equal((await f.run()).status, "quiet");
  assert.deepEqual(f.calls, ["reserve", "inspect", "install", "inspect", "release", "watermark", "scheduled", "watermark"]);
});

test("a disabled label without a plist stays paused while an enabled unloaded job is repaired", async () => {
  const paused = fixture({ job: { enabled: false, installed: false, loaded: false } });
  assert.equal((await paused.run()).status, "paused");
  assert.deepEqual(paused.calls, ["reserve", "inspect", "release"]);
  const stopped = fixture({ job: { ...exact, loaded: false } });
  assert.equal((await stopped.run()).status, "quiet");
  assert.deepEqual(stopped.calls.slice(0, 5), ["reserve", "inspect", "install", "inspect", "release"]);
});

test("bounded lock wait defers a held writer and starts after a released writer", async () => {
  const held = fixture({ locked: 3 });
  assert.equal((await held.run()).reason, "capture_busy");
  assert.deepEqual(held.calls, ["reserve", "wait", "reserve", "wait", "reserve"]);
  const released = fixture({ locked: 2 });
  assert.equal((await released.run()).status, "quiet");
  assert.deepEqual(released.calls.slice(5, 9), ["inspect", "release", "watermark", "scheduled"]);
});

test("update recovery fence precedes scheduler inspection and catch-up", async () => {
  const blocked = fixture({ fence: {}, job: { enabled: false, installed: true, loaded: false } });
  assert.equal((await blocked.run()).reason, "update_recovery_required");
  assert.deepEqual(blocked.calls, ["reserve", "release"]);
  const cleared = fixture();
  assert.equal((await cleared.run()).status, "quiet");
  assert.ok(cleared.calls.includes("scheduled"));
});

test("only scheduled permission proof counts and update spends its action once", async () => {
  const denied = { reason: "full_disk_access_denied" };
  const daily = fixture({ proofs: [denied, quiet] });
  assert.equal((await daily.run()).reason, "full_disk_access_denied");
  assert.equal(daily.calls.filter(call => call === "scheduled").length, 1);
  const unlisted = fixture({ proofs: [denied, quiet] });
  assert.equal((await unlisted.run(() => "switch_unavailable")).reason, "full_disk_access_switch_unavailable");
  assert.equal(unlisted.scheduledRequests.length, 1);
  const attempts = [];
  const action = (request) => { attempts.push(request); return true; };
  const refused = fixture({ proofs: [denied, denied] });
  assert.equal((await refused.run(action)).reason, "full_disk_access_denied");
  assert.equal(attempts.length, 1);
  assert.deepEqual(refused.calls.filter(call => call === "scheduled"), ["scheduled", "scheduled"]);
  const allowed = fixture({ proofs: [denied, quiet] });
  assert.equal((await allowed.run(action)).status, "quiet");
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].executable, "fixture helper");
  assert.deepEqual(allowed.scheduledRequests, [undefined, { expectedExecutable: "fixture helper" }]);
});

test("a timestamp or rewind cannot replace an acknowledged larger ROWID", async () => {
  const backlog = { complete: true, highWater: 2, accepted: 1, updated_at: "2026-10-01T00:00:00Z" };
  for (const [proof, watermarks, reason] of [
    [backlog, [1, 1], "delivery_unverified"],
    [{ ...backlog, accepted: 0, highWater: 3 }, [1, 2], "delivery_unverified"],
    [{ ...backlog, highWater: 0 }, [1], "history_rewind"],
    [{ ...backlog, withheld: 1 }, [1, 2], "capture_partial"],
  ]) {
    const f = fixture({ proofs: [proof], watermarks });
    assert.equal((await f.run()).reason, reason);
    assert.ok(f.calls.includes("scheduled"));
    assert.ok(!f.calls.includes("install"));
  }
  const success = fixture({ proofs: [backlog], watermarks: [1, 2] });
  assert.equal((await success.run()).status, "delivered");
  assert.deepEqual(success.calls.slice(-3), ["watermark", "scheduled", "watermark"]);
});

test("an anchored scheduled rebase can confirm current delivery while keeping historical coverage held", async () => {
  const f = fixture({ proofs: [{ complete: true, highWater: 3, accepted: 2,
    rebasedFrom: 900, history: 'legacy_unverified' }], watermarks: [900, 3] });
  const result = await f.run();
  assert.ok(f.calls.includes('scheduled'), 'the scheduled proof decision was reached');
  assert.equal(result.status, 'partial');
  assert.match(result.message, /[Ee]arlier history/);
  for (const proof of [
    { complete: true, highWater: 3, accepted: 2, rebasedFrom: 899, history: 'legacy_unverified' },
    { complete: true, highWater: 3, accepted: 2, rebasedFrom: 900, history: 'verified' },
  ]) {
    const blocked = fixture({ proofs: [proof], watermarks: [900, 3] });
    assert.equal((await blocked.run()).reason, 'history_rewind');
    assert.ok(blocked.calls.includes('scheduled'));
  }
});

test("scheduled SQLite rewind keeps the checkpoint, while a quiet database at its watermark completes", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "capture-range-"));
  const db = new DatabaseSync(":memory:");
  t.after(() => {
    db.close();
    rmSync(sandbox, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE message (guid, text, attributedBody, date, is_from_me, handle_id);
    CREATE TABLE handle (id, service);
    CREATE TABLE chat_message_join (chat_id, message_id);
    CREATE TABLE chat (guid, display_name);
    CREATE TABLE chat_handle_join (chat_id);
  `);
  const statePath = join(sandbox, "capture.json");
  let opened = 0;
  const run = () => captureOnce({
    statePath, verifyLocalRange: true, now: () => 1_700_000_000_000,
    sendEnvelopes: () => assert.fail("an empty database cannot send"),
    openDb: () => { opened++; return { db, close() {} }; },
  });
  saveCaptureState(statePath, { version: 1, last_rowid: 2, sessionizer: [] });
  await assert.rejects(run, { reason: "history_rewind" });
  assert.equal(opened, 1);
  assert.equal(loadCaptureState(statePath).last_rowid, 2);
  saveCaptureState(statePath, { version: 1, last_rowid: 0, sessionizer: [] });
  assert.equal((await run()).caught_up, true);
  assert.equal(opened, 2);
});
