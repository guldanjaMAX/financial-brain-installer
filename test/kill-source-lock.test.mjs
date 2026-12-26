// A load that is stopped while it takes or gives back its source lock must not block that source for good.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireSourceIngestLock, withSourceIngestLock, sourceIngestLockPath } from "../operations/source-ingest-lock.mjs";

const NOW = new Date("2026-12-21T09:00:00Z"), OLD = new Date(NOW.getTime() - 180_000), DEAD = 99_999_999;

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "kill-source-lock-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const manifestPath = join(home, "brain.manifest.json");
  writeFileSync(manifestPath, "{}");
  const options = { manifestPath, sourceName: "gmail", home, now: () => NOW.getTime() };
  const path = sourceIngestLockPath(options);
  mkdirSync(path, { mode: 0o700 });
  utimesSync(path, NOW, NOW);
  return { options, path };
}

test("an empty lock folder is cleared after the waiting time and the source loads again", (t) => {
  const { options, path } = fixture(t);
  assert.throws(() => acquireSourceIngestLock(options), { code: "source_ingest_already_running" }, "a folder made just now still blocks");
  utimesSync(path, OLD, OLD);
  const lock = acquireSourceIngestLock(options);
  assert.equal(lock.assertOwned(), true);
  assert.throws(() => acquireSourceIngestLock(options), { code: "source_ingest_already_running" }, "the new owner blocks as usual");
  lock.release();
  assert.equal(existsSync(path), false);
});

test("an owner record that is still empty is cleared only when its process is gone", (t) => {
  const { options, path } = fixture(t);
  const record = join(path, `owner-${DEAD}-${"a".repeat(32)}.json`);
  writeFileSync(record, "", { mode: 0o600 });
  utimesSync(record, NOW, NOW);
  assert.throws(() => acquireSourceIngestLock({ ...options, isOwnerAlive: () => false }), { code: "source_ingest_lock_unsafe" });
  utimesSync(record, OLD, OLD);
  assert.throws(() => acquireSourceIngestLock({ ...options, isOwnerAlive: () => true }), { code: "source_ingest_lock_unsafe" });
  assert.equal(existsSync(record), true);
  const lock = acquireSourceIngestLock({ ...options, isOwnerAlive: () => false });
  assert.equal(lock.assertOwned(), true);
  lock.release();
});

test("a load that wakes up after its folder was cleared cannot write beside the new owner", (t) => {
  const { options, path } = fixture(t);
  rmSync(path, { recursive: true });
  let second;
  assert.throws(() => acquireSourceIngestLock({ ...options, writeOwner(ownerPath, contents, settings) {
    // The first load slept here for three minutes. Another load found the empty folder.
    utimesSync(path, OLD, OLD);
    second = acquireSourceIngestLock(options);
    writeFileSync(ownerPath, contents, settings);
  } }), { code: /source_ingest_lock_(?:lost|unsafe)/u });
  assert.equal(readdirSync(path).length, 1, "only the new owner is left");
  assert.equal(second.assertOwned(), true);
  second.release();
});

for (const immediate of [true, false]) test("Windows retries a held owner file " + (immediate ? "on acquisition" : "in the background"), {
  skip: process.platform !== "win32", timeout: 30000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), "test owner's files "));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const manifestPath = join(home, "sample.json");
  writeFileSync(manifestPath, "{}");
  const options = { home, manifestPath, sourceName: "local_folder" };
  let reader, closed;
  try {
    await withSourceIngestLock(options, async ({ assertOwned }) => {
      const lock = sourceIngestLockPath(options);
      const file = join(lock, readdirSync(lock)[0]);
      reader = spawn(join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command",
          "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:TEST_OWNER,'Open','Read','ReadWrite'); " +
          "try { [Console]::WriteLine('open'); [void][Console]::ReadLine() } finally { $f.Dispose() }"],
        { windowsHide: true, env: { SystemRoot: process.env.SystemRoot, USERPROFILE: home,
          HOME: home, TEMP: home, TMP: home, TEST_OWNER: file } });
      closed = once(reader, "close");
      const opened = await Promise.race([once(reader.stdout, "data"), closed]);
      assert.equal(String(opened[0]).trim(), "open");
      assert.equal(assertOwned(), true);
      assert.throws(() => acquireSourceIngestLock(options), { code: "source_ingest_already_running" });
      assert.ok(existsSync(file));
    });
  } finally {
    reader?.stdin.end("\n");
    if (closed) assert.equal((await closed)[0], 0);
  }
  if (!immediate) {
    const limit = Date.now() + 5000;
    while (existsSync(sourceIngestLockPath(options)) && Date.now() < limit) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(existsSync(sourceIngestLockPath(options)), false);
  }
  const next = acquireSourceIngestLock(options);
  assert.equal(next.assertOwned(), true);
  assert.equal(next.release(), true);
  assert.equal(existsSync(next.path), false);
});

// Exercise the real release logic off Windows too. Only the first attempt
// to delete this particular file sees a simulated sharing violation.
for (const mode of ["acquisition", "timer", "successor"]) {
  test("a blocked Windows release retries just its own file on " + mode, async t => {
    const home = mkdtempSync(join(tmpdir(), "retry-release-"));
    const manifestPath = join(home, "sample.json");
    writeFileSync(manifestPath, "{}");
    const options = { manifestPath, sourceName: "local_folder", home, platform: "win32", now: () => NOW.getTime() };
    const lock = sourceIngestLockPath(options);
    const first = acquireSourceIngestLock(options);
    const file = join(lock, readdirSync(lock)[0]);
    const { unlinkSync, readFileSync } = fs;
    let deletes = 0, inspected = 0, nextFile, next;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(fs, "unlinkSync", path => {
      if (path === file && ++deletes === 1) throw Object.assign(new Error("file open"), { code: "EBUSY" });
      return unlinkSync(path);
    });
    t.mock.method(fs, "readFileSync", (path, ...args) => {
      if (nextFile && path === nextFile) inspected++;
      return readFileSync(path, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      next?.release();
      first.release();
      rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    });
    assert.equal(first.assertOwned(), true);
    assert.equal(first.release(), false);
    assert.equal(deletes, 1);
    assert.ok(existsSync(file));
    if (mode === "successor") {
      fs.renameSync(lock, lock + ".prior");
      // A separate module simulates a different process with its own retry queue.
      const other = await import("../operations/source-ingest-lock.mjs?other-process");
      next = other.acquireSourceIngestLock(options);
      nextFile = join(lock, readdirSync(lock)[0]);
      assert.notEqual(nextFile, file);
      t.mock.timers.tick(100);
      assert.equal(inspected, 1, "the delayed retry inspected the successor");
      assert.equal(deletes, 1);
      assert.equal(next.assertOwned(), true);
    } else {
      if (mode === "timer") {
        t.mock.timers.tick(100);
        assert.equal(existsSync(lock), false);
      }
      next = acquireSourceIngestLock(options);
      assert.equal(deletes, 2);
      assert.equal(next.assertOwned(), true);
    }
  });
}
