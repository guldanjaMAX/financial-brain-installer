// A command that is stopped while it clears a dead Brain lock must not block the daily and the update for good.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireBrainLifecycleLock } from "../operations/brain-lifecycle-lock.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";

const DEAD = 99_999_999;
const alive = (pid) => pid === process.pid;

/** One lock whose owner stopped long ago, and the guard of a command that stopped while clearing it. */
function fixture(t, { holder = `${DEAD}-${"a".repeat(32)}`, emptyOwner = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "kill-recovery-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ infrastructure: { cloudflare: { account_id: "synthetic-account", d1_database_id: "synthetic-database" } } }));
  const options = { ...isolatedLifecycleOptions(home, { lockRootOptions: { windowsAccountHome: home } }), manifestPath, isOwnerAlive: alive, now: () => new Date("2026-12-21T09:00:00Z") };
  const first = acquireBrainLifecycleLock({ ...options, operation: "load" });
  const path = first.path;
  first.release();
  mkdirSync(path, { mode: 0o700 });
  const owner = join(path, "owner.json"), then = new Date("2026-12-21T08:20:00Z");
  writeFileSync(owner, emptyOwner ? "" : JSON.stringify({ schema_version: 2, pid: DEAD, token: "b".repeat(32), operation: "load",
    process_instance: "process-lifetime:gone", created_at: then.toISOString() }), { mode: 0o600 });
  utimesSync(owner, then, then);
  const guard = `${path}.recovery`;
  mkdirSync(guard, { mode: 0o700 });
  if (holder) writeFileSync(join(guard, holder), "", { mode: 0o600 });
  return { options, path, guard };
}

for (const operation of ["daily-refresh", "update", "load"]) {
  test(`${operation} continues after a stopped recovery`, (t) => {
    const { options, path, guard } = fixture(t);
    const lock = acquireBrainLifecycleLock({ ...options, operation });
    assert.equal(lock.assertOwned(), true);
    assert.equal(existsSync(guard), false);
    lock.release();
    assert.equal(existsSync(path), false);
  });
}

test("the guard of a running recovery still blocks, whatever its age", (t) => {
  const { options, guard } = fixture(t, { holder: `${process.pid}-${"c".repeat(32)}` });
  assert.throws(() => acquireBrainLifecycleLock({ ...options, operation: "daily-refresh" }), { code: "brain_lifecycle_busy" });
  assert.equal(readdirSync(guard).length, 1);
});

test("a guard without a name still blocks, and so does a guard this process already holds", (t) => {
  const { options, guard } = fixture(t, { holder: null });
  assert.throws(() => acquireBrainLifecycleLock({ ...options, operation: "daily-refresh" }), { code: "brain_lifecycle_busy" });
  assert.deepEqual(readdirSync(guard), []);
});

test("two commands that find the same stopped recovery cannot both continue it", (t) => {
  const { options, path, guard } = fixture(t);
  let second, refused;
  const first = acquireBrainLifecycleLock({ ...options, operation: "daily-refresh", isOwnerAlive(pid) {
    // Between the look at the guard and the take-over another command wins.
    if (existsSync(guard) && !second && !refused) {
      try { second = acquireBrainLifecycleLock({ ...options, operation: "update" }); second.release(); }
      catch (error) { refused = error; }
    }
    return alive(pid);
  } });
  assert.ifError(refused);
  assert.ok(second, "the competing recovery acquired and released first");
  assert.equal(first.assertOwned(), true);
  assert.equal(existsSync(guard), false);
  first.release();
  assert.equal(existsSync(path), false);
});

test("a stopped recovery of an empty owner record is cleared as well", (t) => {
  const { options, guard } = fixture(t, { emptyOwner: true });
  mkdirSync(join(guard, "empty-owner"), { mode: 0o700 });
  const lock = acquireBrainLifecycleLock({ ...options, operation: "daily-refresh" });
  assert.equal(lock.assertOwned(), true);
  assert.equal(existsSync(guard), false);
  lock.release();
});

test("the owner's next command is not refused when only the stopped guard is left", (t) => {
  const { options, path, guard } = fixture(t, { emptyOwner: true });
  mkdirSync(join(guard, "empty-owner"), { mode: 0o700 });
  rmSync(path, { recursive: true });
  const lock = acquireBrainLifecycleLock({ ...options, operation: "daily-refresh", waitSync() {} });
  assert.equal(lock.assertOwned(), true);
  lock.release();
});

test("an interruption at the final owner check leaves a recoverable guard", async t => {
  const { spawnSync } = await import("node:child_process");
  const { options, path, guard } = fixture(t, { holder: null });
  rmSync(guard, { recursive: true });
  const module = new URL("../operations/brain-lifecycle-lock.mjs", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { acquireBrainLifecycleLock } from ${JSON.stringify(module)};
    import { existsSync, writeSync } from "node:fs";
    acquireBrainLifecycleLock({
      ...${JSON.stringify(options)}, operation: "load", now: () => new Date("2026-12-21T09:00:00Z"),
      isOwnerAlive() {
        if (existsSync(${JSON.stringify(guard)})) {
          writeSync(1, "guard held");
          process.exit(65);
        }
        return false;
      },
    });`], { encoding: "utf8", windowsHide: true });
  assert.equal(child.status, 65, child.stderr);
  assert.equal(child.stdout, "guard held");
  assert.ok(existsSync(guard));
  const next = acquireBrainLifecycleLock({ ...options, operation: "update" });
  assert.equal(next.assertOwned(), true);
  next.release();
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(guard), false);
});
