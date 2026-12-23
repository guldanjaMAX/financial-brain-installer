// Another program (a virus scan, a backup) holds the daily's receipt file open on Windows.
// The sources that still wait for their turn must run, and the last receipt must tell the end.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDailyRefreshCli } from "../operations/daily-refresh-run.mjs";

const windows = { skip: process.platform !== "win32" };

async function hold(path, ms) {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `$f=[IO.File]::Open('${path.replaceAll("'", "''")}','Open','Read','Read');'held';Start-Sleep -Milliseconds ${ms};$f.Close()`],
  { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "exit");
  assert.match(String((await once(child.stdout, "data"))[0]), /held/);
  return { closed, stop() { child.kill(); return closed; } };
}

async function daily(t, during) {
  const home = mkdtempSync(join(tmpdir(), "daily-receipt-lock-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const manifest = join(home, "brain.manifest.json"), folder = join(home, ".brain", "daily-receipts"), path = join(folder, "v1-lock.json");
  writeFileSync(manifest, "{}\n");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path, "{}\n");
  const ran = [];
  const run = () => runDailyRefreshCli(manifest, {
    home, platform: "linux", brainModule: {}, silent: true, readUpdateTransaction: () => null, writeFailureLog() {},
    buildPlan: async () => ({ ready: true, enabled: true, identity: { id: "v1-lock" }, manifest_path: manifest,
      sources: ["first", "second"].map(key => ({ key, run_key: key, source_names: [key], class: "machine-pull", owner: "daily-task", status: "ready" })) }),
    acquireLock: () => ({ assertOwned() {}, release() {} }), readFreshness: async () => ({}),
    runSource: async source => { ran.push(source.key); await during(path, ran.length); return { entries: [{ key: source.key, status: "loaded" }] }; },
  });
  return { run, ran, folder, saved: () => JSON.parse(readFileSync(path, "utf8")) };
}

test("a receipt held for a moment is written after it is free", windows, async t => {
  let lock;
  const f = await daily(t, async (path, n) => { if (n === 1) lock = await hold(path, 700); });
  await f.run();
  await lock.closed;
  assert.equal(f.ran.length, 2);
  assert.equal(f.saved().kind, "daily_refresh");
  assert.equal(f.saved().sources.length, 2);
});

test("a receipt held through a source's end does not cost the next source its turn", windows, async t => {
  let lock;
  const f = await daily(t, async (path, n) => { if (n === 1) lock = await hold(path, 60_000); else await lock.stop(); });
  try { await f.run(); } finally { await lock?.stop(); }
  assert.equal(f.ran.length, 2, "the second source ran");
  assert.equal(f.saved().sources.length, 2, "the closing receipt names both sources");
  assert.deepEqual(readdirSync(f.folder), ["v1-lock.json"], "no left-over file");
});

test("a closing receipt that cannot be saved is still reported", windows, async t => {
  let lock;
  const f = await daily(t, async (path, n) => { if (n === 2) lock = await hold(path, 60_000); });
  try { await assert.rejects(f.run(), { supportCode: "LOCAL_FILE_LOCKED" }); }
  finally { await lock?.stop(); }
  assert.deepEqual(readdirSync(f.folder), ["v1-lock.json"], "no left-over file");
});
