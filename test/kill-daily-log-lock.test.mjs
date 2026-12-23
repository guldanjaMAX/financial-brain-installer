// A daily that is stopped while it opens its log lock must not stop every later daily.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendDailyObservation, readDailyObservation } from "../operations/daily-refresh-observation.mjs";

const identity = { id: "v1-0123456789abcdef01234567" };
const record = (at) => ({ started_at: at, completed_at: at, result: "complete", error: null });
const NEXT = "2026-12-21T09:00:00.000Z";

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), "kill-log-lock-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const options = { home, lockNow: () => Date.parse(NEXT) };
  appendDailyObservation(identity, record("2026-12-20T09:00:00.000Z"), options);
  const root = join(home, ".brain", "logs");
  return { options, lock: join(root, readdirSync(root)[0], "daily.lock") };
}

function leave(lock, contents, at) {
  writeFileSync(lock, contents, { mode: 0o600 });
  if (at) utimesSync(lock, new Date(at), new Date(at));
}

test("an empty log lock left by a stopped daily is cleared and the next result is saved", (t) => {
  const { options, lock } = fixture(t);
  leave(lock, "", Date.parse(NEXT) - 60_000);
  appendDailyObservation(identity, record(NEXT), options);
  assert.equal(readDailyObservation(identity, options).record.completed_at, NEXT);
  assert.equal(existsSync(lock), false);
});

test("an empty log lock dated by a wrong clock does not block for ever either", (t) => {
  const { options, lock } = fixture(t);
  leave(lock, "", Date.parse(NEXT) + 3 * 86_400_000);
  appendDailyObservation(identity, record(NEXT), options);
  assert.equal(readDailyObservation(identity, options).record.completed_at, NEXT);
});

test("a lock made just now, a live writer and unknown contents still block", (t) => {
  const { options, lock } = fixture(t);
  leave(lock, "", NEXT);
  assert.throws(() => appendDailyObservation(identity, record(NEXT), options), /another writer owns/u);
  assert.equal(statSync(lock).size, 0);
  leave(lock, `${process.pid}\n`, Date.parse(NEXT) - 86_400_000);
  assert.throws(() => appendDailyObservation(identity, record(NEXT), options), /another writer owns/u);
  leave(lock, "not a number\n", Date.parse(NEXT) - 86_400_000);
  assert.throws(() => appendDailyObservation(identity, record(NEXT), options), /lock is invalid/u);
  assert.equal(existsSync(lock), true);
});

test("a writer that lost the empty lock cannot publish over a later writer", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { options, lock } = fixture(t);
  const write = fs.writeSync;
  let interrupted = false;
  const stub = t.mock.method(fs, "writeSync", (fd, data, ...args) => {
    if (!interrupted && data === `${process.pid}\n`) {
      interrupted = true;
      fs.unlinkSync(lock);
      leave(lock, `${process.pid}\n`, NEXT);
    }
    return write(fd, data, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => appendDailyObservation(identity, record(NEXT), options), /daily log lock changed/);
    assert.equal(interrupted, true);
    assert.equal(existsSync(lock), true);
    assert.equal(readDailyObservation(identity, options).record.completed_at, "2026-12-20T09:00:00.000Z");
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
});
