import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  BrainLifecycleLockError,
  acquireBrainLifecycleLock as acquireProductLifecycleLock,
  clearBrainRecoveryFence,
  processStartIdentity,
  readBrainRecoveryFence,
  readBrainRecoveryFenceReadOnly,
  withBrainLifecycleLock,
  writeBrainRecoveryFence,
} from "../operations/brain-lifecycle-lock.mjs";
import { restrictWindowsDirectoryToCurrentUser } from "../operations/current-user-file.mjs";

// A native Windows run must not create account locks in the host profile.
// All probes still enter the product acquisition function with a synthetic
// OS-profile dependency, shared across manifest aliases and scratch homes.
const accountHome = mkdtempSync(join(tmpdir(), "lifecycle-account-"));
function acquireBrainLifecycleLock(options) {
  return acquireProductLifecycleLock({ ...options,
    lockRootOptions: { ...isolatedLifecycleOptions(accountHome).lockRootOptions,
      windowsAccountHome: accountHome, ...options.lockRootOptions } });
}

function fixture({ machineLockRoot: sharedMachineLockRoot } = {}) {
  const root = mkdtempSync(join(tmpdir(), "daily-lock-"));
  const home = join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  const manifestPath = join(root, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    infrastructure: { cloudflare: { account_id: "fixture-account", d1_database_id: "fixture-database" } },
  }), { mode: 0o600 });
  return { home, manifestPath, machineLockRoot: sharedMachineLockRoot || join(root, "machine-locks") };
}

test("read-only recovery lookup neither creates nor permission-repairs the shared root", () => {
  const missing = fixture();
  assert.equal(readBrainRecoveryFenceReadOnly(missing), null);
  assert.equal(existsSync(missing.machineLockRoot), false, "a missing root stays missing");
  if (process.platform === "win32") return;

  const existing = fixture();
  mkdirSync(existing.machineLockRoot, { mode: 0o700 });
  chmodSync(existing.machineLockRoot, 0o700);
  let reached = 0;
  assert.throws(() => readBrainRecoveryFenceReadOnly(existing), (error) => {
    reached += 1;
    return error instanceof BrainLifecycleLockError && error.code === "brain_lifecycle_unsafe";
  });
  assert.equal(reached, 1, "the existing-root permission decision was reached");
  assert.equal(statSync(existing.machineLockRoot).mode & 0o7777, 0o700, "read-only lookup did not chmod");
});

test("a canonical Brain recovery fence blocks writers but permits the verified update recovery lane", () => {
  const { home, manifestPath, machineLockRoot } = fixture();
  const transactionId = "a".repeat(32);
  const update = acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "update" });
  writeBrainRecoveryFence({ manifestPath, machineLockRoot, transactionId });
  update.release();
  assert.equal(readBrainRecoveryFence({ manifestPath, machineLockRoot }).transaction_id, transactionId);

  let blocked = 0;
  assert.throws(
    () => acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "load" }),
    (error) => {
      blocked += 1;
      return error instanceof BrainLifecycleLockError && error.code === "brain_lifecycle_recovery_required";
    },
  );
  assert.equal(blocked, 1, "the writer reached the machine-wide recovery decision point");

  const recovery = acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "update" });
  assert.equal(recovery.assertOwned(), true, "the update recovery control reacquired the canonical Brain lease");
  assert.equal(clearBrainRecoveryFence({ manifestPath, machineLockRoot, transactionId }), true);
  recovery.release();
  const control = acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "load" });
  assert.equal(control.assertOwned(), true);
  control.release();
});

test("going back passes the fence of the update that stopped halfway; every other writer still waits", () => {
  const { home, manifestPath, machineLockRoot } = fixture();
  const transactionId = "c".repeat(32);
  const lease = operation => acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation });
  const update = lease("update");
  writeBrainRecoveryFence({ manifestPath, machineLockRoot, transactionId });
  assert.throws(() => lease("rollback"), { code: "brain_lifecycle_busy" }, "a running update is never interrupted");
  update.release();

  const back = lease("rollback");
  assert.equal(back.assertOwned(), true);
  back.release();

  assert.equal(readBrainRecoveryFence({ manifestPath, machineLockRoot }).transaction_id, transactionId,
    "going back does not settle the update");
  for (const operation of ["ingest", "load", "clean"]) {
    assert.throws(() => lease(operation), { code: "brain_lifecycle_recovery_required" }, operation);
  }
  assert.equal(clearBrainRecoveryFence({ manifestPath, machineLockRoot, transactionId }), true);
});

test("manifest lifecycle lock excludes update, load, and scheduled refresh", async () => {
  const { home, manifestPath, machineLockRoot } = fixture();
  const first = acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "update" });
  let contentionReached = 0;
  await assert.rejects(
    async () => withBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "daily-refresh" }, async () => {}),
    (error) => {
      contentionReached += 1;
      return error instanceof BrainLifecycleLockError && error.code === "brain_lifecycle_busy";
    },
  );
  assert.equal(contentionReached, 1, "the busy decision point was reached");
  assert.equal(first.assertOwned(), true);
  first.release();

  let ran = 0;
  await withBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "load" }, async ({ assertOwned }) => {
    assert.equal(assertOwned(), true);
    ran += 1;
  });
  assert.equal(ran, 1, "green control acquires after release");
});

test("update lock contention names the holder, start time, and retry action", () => {
  const { home, manifestPath, machineLockRoot } = fixture();
  const createdAt = new Date("2026-10-23T12:34:56.000Z");
  const first = acquireBrainLifecycleLock({
    manifestPath,
    home,
    machineLockRoot,
    operation: "ingest",
    now: () => createdAt,
    processInstance: () => "fixture-process-instance",
  });
  let contentionReached = 0;
  assert.throws(
    () => acquireBrainLifecycleLock({
      manifestPath,
      home,
      machineLockRoot,
      operation: "update",
      retryCommand: "the update command",
      now: () => createdAt,
      isOwnerAlive: () => true,
      processInstance: () => "fixture-process-instance",
    }),
    (error) => {
      contentionReached += 1;
      return error?.code === "brain_lifecycle_busy" &&
        /lock is held by ingest since 2026-10-23T12:34:56\.000Z/iu.test(error.message) &&
        /run the update command again/iu.test(error.message);
    },
  );
  assert.equal(contentionReached, 1, "the actionable contention decision point was reached");
  first.release();
});

test("a confirmed dead lock is recovered only after its stale boundary", () => {
  const { home, manifestPath, machineLockRoot } = fixture();
  const first = acquireBrainLifecycleLock({
    manifestPath,
    home,
    machineLockRoot,
    operation: "update",
    now: () => new Date("2026-10-23T12:34:56.000Z"),
    processInstance: () => "dead-process-instance",
  });
  const stale = new Date("2026-10-23T12:34:56.000Z");
  for (const path of new Set([first.path, first.accountPath, first.legacyPath].filter(Boolean))) {
    utimesSync(join(path, "owner.json"), stale, stale);
  }
  let livenessChecks = 0;
  const recovered = acquireBrainLifecycleLock({
    manifestPath,
    home,
    machineLockRoot,
    operation: "update",
    staleMs: 60_000,
    now: () => new Date("2026-10-23T12:36:00.000Z"),
    isOwnerAlive: () => { livenessChecks += 1; return false; },
    processInstance: () => null,
  });
  assert.ok(livenessChecks >= 2, "dead ownership was confirmed again before recovery");
  assert.equal(recovered.assertOwned(), true);
  assert.equal(first.release(), false, "the dead owner's nonce cannot release the recovered lock");
  recovered.release();
});

test("Windows process identity uses the native process start time without PATH or inherited secrets", () => {
  let invocation = null;
  const identity = processStartIdentity(4242, {
    platform: "win32",
    environment: {
      SystemRoot: "C:\\Windows",
      PATH: "C:\\untrusted",
      ANTHROPIC_API_KEY: "must-not-inherit",
    },
    run: (command, args, options) => {
      invocation = { command, args, options };
      return { status: 0, stdout: "638968484960000000\r\n", stderr: "" };
    },
  });
  assert.equal(identity, "win32:638968484960000000");
  assert.match(invocation.command, /\\Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/iu);
  assert.ok(invocation.args.some((arg) => /Get-Process/iu.test(arg)));
  assert.equal(Object.hasOwn(invocation.options.env, "PATH"), false);
  assert.equal(Object.hasOwn(invocation.options.env, "ANTHROPIC_API_KEY"), false);
});

test("POSIX process identity preserves one native ps start token without inherited environment", () => {
  const started = "Fri Oct 23 12:00:00 2026";
  for (const platform of ["darwin", "linux"]) {
    let invocation = null;
    const identity = processStartIdentity(4242, {
      platform,
      environment: { PATH: "/untrusted", ANTHROPIC_API_KEY: "must-not-inherit" },
      run: (command, args, options) => {
        invocation = { command, args, options };
        return { status: 0, stdout: `${started}\n`, stderr: "" };
      },
    });
    assert.equal(identity, `posix:${Date.parse(started)}`);
    assert.equal(invocation.command, "/bin/ps");
    assert.deepEqual(invocation.args, ["-o", "lstart=", "-p", "4242"]);
    assert.deepEqual(invocation.options.env, {});
  }
});

test("the lifecycle lock is keyed by Brain identity across manifest aliases and homes", () => {
  const firstFixture = fixture();
  const secondFixture = fixture({ machineLockRoot: firstFixture.machineLockRoot });
  writeFileSync(secondFixture.manifestPath, readFileSync(firstFixture.manifestPath));
  const first = acquireBrainLifecycleLock({
    manifestPath: firstFixture.manifestPath,
    home: firstFixture.home,
    machineLockRoot: firstFixture.machineLockRoot,
    operation: "update",
  });
  let contentionReached = 0;
  assert.throws(
    () => acquireBrainLifecycleLock({
      manifestPath: secondFixture.manifestPath,
      home: secondFixture.home,
      machineLockRoot: secondFixture.machineLockRoot,
      operation: "load",
    }),
    (error) => {
      contentionReached += 1;
      return error?.code === "brain_lifecycle_busy";
    },
  );
  assert.equal(contentionReached, 1, "the copied-manifest cross-user contention decision was reached");
  first.release();

  const otherManifest = JSON.parse(readFileSync(secondFixture.manifestPath, "utf8"));
  otherManifest.infrastructure.cloudflare.d1_database_id = "fixture-other-database";
  writeFileSync(secondFixture.manifestPath, JSON.stringify(otherManifest));
  const other = acquireBrainLifecycleLock({
    manifestPath: secondFixture.manifestPath,
    home: secondFixture.home,
    machineLockRoot: secondFixture.machineLockRoot,
    operation: "load",
  });
  assert.notEqual(first.path, other.path, "a distinct Brain remains an independent green control");
  other.release();
});

test("old empty crash locks recover without adopting unexpected contents", () => {
  const { home, manifestPath, machineLockRoot } = fixture();
  const first = acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "update" });
  const lockPath = first.path;
  first.release();
  mkdirSync(lockPath, { mode: 0o700 });
  const old = new Date("2026-10-06T10:00:00.000Z");
  utimesSync(lockPath, old, old);
  const recovered = acquireBrainLifecycleLock({
    manifestPath,
    home,
    machineLockRoot,
    operation: "load",
    staleMs: 60_000,
    now: () => new Date("2026-10-06T12:00:00.000Z"),
  });
  assert.equal(recovered.assertOwned(), true, "the abandoned empty-directory decision recovered ownership");
  recovered.release();
});

function interruptedOwner({ ageMinutes = 31, contents = "", extraFile = false } = {}) {
  const options = { ...fixture(), operation: "load" };
  const first = acquireBrainLifecycleLock(options);
  first.release();
  mkdirSync(first.path, { mode: 0o700 });
  const ownerPath = join(first.path, "owner.json");
  writeFileSync(ownerPath, contents, { mode: 0o600 });
  const now = new Date();
  const writtenAt = new Date(now.getTime() - ageMinutes * 60_000);
  utimesSync(ownerPath, writtenAt, writtenAt);
  if (extraFile) writeFileSync(join(first.path, "foreign.txt"), "fixture");
  return { options: { ...options, now: () => now }, lockPath: first.path, ownerPath };
}

test("a stale zero-length lifecycle owner is reclaimed once before a writer can enter", () => {
  const { options, lockPath, ownerPath } = interruptedOwner();
  // A replacement directory must have a new modification time even if the
  // filesystem immediately reuses the abandoned directory's inode.
  const old = new Date(options.now().getTime() - 1000);
  utimesSync(lockPath, old, old);
  const abandonedTime = statSync(lockPath).mtimeMs;
  const recovered = acquireBrainLifecycleLock(options);
  try {
    assert.equal(recovered.assertOwned(), true);
    assert.ok(statSync(ownerPath).size > 0);
    assert.notEqual(statSync(lockPath).mtimeMs, abandonedTime);
    assert.equal(existsSync(lockPath + ".recovery"), false);
    const stale = new Date(options.now().getTime() - 31 * 60_000);
    utimesSync(ownerPath, stale, stale);
    assert.throws(() => acquireBrainLifecycleLock({ ...options, isOwnerAlive: () => true }),
      { code: "brain_lifecycle_busy" });
    assert.equal(recovered.assertOwned(), true);
  } finally {
    assert.equal(recovered.release(), true);
  }
  assert.equal(existsSync(lockPath), false);
});

for (const [description, setup] of [
  ["recent zero-length", { ageMinutes: 5 }],
  ["stale non-empty malformed", { contents: "{" }],
  ["stale zero-length with an extra file", { extraFile: true }],
]) {
  test(`a ${description} lifecycle owner is still unsafe`, () => {
    const { options, ownerPath } = interruptedOwner(setup);
    assert.throws(() => acquireBrainLifecycleLock(options), { code: "brain_lifecycle_unsafe" });
    assert.equal(readFileSync(ownerPath, "utf8"), setup.contents ?? "");
  });
}

test("the lifecycle recovery marker blocks reclamation of a stale zero-length owner", () => {
  const { options, lockPath, ownerPath } = interruptedOwner();
  mkdirSync(lockPath + ".recovery", { mode: 0o700 });
  assert.throws(() => acquireBrainLifecycleLock(options), { code: "brain_lifecycle_busy" });
  assert.equal(statSync(ownerPath).size, 0);
  assert.ok(existsSync(lockPath + ".recovery"));
});

test("a lifecycle publication that resumes during recovery cannot enter as a writer", () => {
  const options = { ...fixture(), operation: "load" };
  const first = acquireBrainLifecycleLock(options);
  first.release();
  const ownerPath = join(first.path, "owner.json");
  const recoveryPath = first.path + ".recovery";
  const emptyOwnerRecovery = join(recoveryPath, "empty-owner");
  let recoveries = 0;
  assert.throws(() => acquireBrainLifecycleLock({
    ...options,
    publishOwner(path, contents, writeOptions) {
      // Model a reaper that holds the marker and has already read the empty slot.
      if (path === ownerPath) mkdirSync(emptyOwnerRecovery, { recursive: true, mode: 0o700 });
      assert.ok(Buffer.isBuffer(contents), "owner publication must take Node's fsync path");
      assert.equal(writeOptions.flush, true);
      writeFileSync(path, contents, writeOptions);
    },
    waitSync() {
      recoveries++;
      unlinkSync(ownerPath);
      rmdirSync(first.path);
      rmdirSync(emptyOwnerRecovery);
      rmdirSync(recoveryPath);
    },
  }), { code: "brain_lifecycle_lost" });
  assert.equal(recoveries, 1);
  const next = acquireBrainLifecycleLock(options);
  try { assert.equal(next.assertOwned(), true); }
  finally { next.release(); }
});

test("unsafe lifecycle lock contents fail closed instead of being adopted", () => {
  const { home, manifestPath, machineLockRoot } = fixture();
  const first = acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "update" });
  first.release();
  mkdirSync(first.path, { mode: 0o700 });
  writeFileSync(join(first.path, "foreign.txt"), "not an owner receipt", { mode: 0o600 });
  let decisionReached = 0;
  assert.throws(
    () => acquireBrainLifecycleLock({ manifestPath, home, machineLockRoot, operation: "load" }),
    (error) => {
      decisionReached += 1;
      return error instanceof BrainLifecycleLockError && error.code === "brain_lifecycle_unsafe";
    },
  );
  assert.equal(decisionReached, 1);
});

test("Windows lifecycle locks receive a private inheritable ACL before the owner receipt", () => {
  let nativeAclCalls = 0;
  assert.equal(restrictWindowsDirectoryToCurrentUser("C:\\ProgramData\\FinancialBrain\\locks\\fixture", {
    environment: { SystemRoot: "C:\\Windows", USERNAME: "fixture-owner" },
    icaclsPath: "C:\\Windows\\System32\\icacls.exe",
    runAcl(command, args, options) {
      nativeAclCalls += 1;
      assert.equal(command, "C:\\Windows\\System32\\icacls.exe");
      assert.deepEqual(args, [
        "C:\\ProgramData\\FinancialBrain\\locks\\fixture",
        "/inheritance:r",
        "/grant:r",
        "fixture-owner:(OI)(CI)F",
      ]);
      assert.deepEqual(options.env, { SystemRoot: "C:\\Windows", USERNAME: "fixture-owner" });
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  }), true);
  assert.equal(nativeAclCalls, 1, "the inheritable icacls boundary was reached");

  const { home, manifestPath, machineLockRoot } = fixture();
  const aclCalls = [];
  const lock = acquireBrainLifecycleLock({
    manifestPath,
    home,
    machineLockRoot,
    operation: "load",
    platform: "win32",
    restrictWindowsDirectory(path) {
      aclCalls.push({ path, entries: readdirSync(path) });
      return true;
    },
  });
  try {
    assert.equal(lock.assertOwned(), true, "the restricted Windows lock remains usable as a green control");
    assert.ok(lock.accountPath && lock.legacyPath, "the fixture holds both additional Windows slots");
  } finally {
    lock.release();
  }
  assert.deepEqual(aclCalls.map(call => call.path),
    [...new Set([dirname(lock.accountPath), lock.accountPath, lock.legacyPath, lock.path].filter(Boolean))],
    "the account root and every retained lease directory reached their ACL decisions");
  for (const call of aclCalls) assert.deepEqual(call.entries, [],
    "each directory was restricted before an owner receipt was written");

  const refusedFixture = fixture();
  let aclFailureCalls = 0;
  let refusalDecisions = 0;
  assert.throws(
    () => acquireBrainLifecycleLock({
      ...refusedFixture,
      operation: "load",
      platform: "win32",
      restrictWindowsDirectory() {
        aclFailureCalls += 1;
        throw new Error("synthetic ACL refusal");
      },
    }),
    (error) => {
      refusalDecisions += 1;
      return error instanceof BrainLifecycleLockError && error.code === "BRAIN_LOCK_FOLDER_UNUSABLE";
    },
  );
  assert.equal(aclFailureCalls, 1, "the refusing ACL boundary was attempted");
  assert.equal(refusalDecisions, 1, "the private-lock refusal decision point was reached");

  let recoveryAclCalls = 0;
  const recovered = acquireBrainLifecycleLock({
    ...refusedFixture,
    operation: "load",
    platform: "win32",
    restrictWindowsDirectory() {
      recoveryAclCalls += 1;
      return true;
    },
  });
  assert.equal(recovered.assertOwned(), true, "an ACL-capable retry is the green control");
  assert.ok(recovered.accountPath && recovered.legacyPath, "the retry still holds account and legacy slots");
  assert.equal(recoveryAclCalls, new Set([dirname(recovered.accountPath), recovered.accountPath,
    recovered.legacyPath, recovered.path].filter(Boolean)).size,
  "the retry restricts the account root and every retained lease slot");
  recovered.release();
});

test("Windows lifecycle ACL refuses a missing system root before process launch", () => {
  let nativeAclCalls = 0;
  assert.throws(() => restrictWindowsDirectoryToCurrentUser(
    "C:\\ProgramData\\FinancialBrain\\locks\\fixture",
    {
      environment: { USERNAME: "fixture-owner" },
      runAcl: () => {
        nativeAclCalls += 1;
        return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    },
  ), /system runtime directory/i);
  assert.equal(nativeAclCalls, 0, "the refusal was reached before any PATH-based ACL launch");
});
