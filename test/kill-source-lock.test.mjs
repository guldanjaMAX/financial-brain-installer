// A load that is stopped while it takes or gives back its source lock must not block that source for good.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireSourceIngestLock, sourceIngestLockPath } from "../operations/source-ingest-lock.mjs";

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
