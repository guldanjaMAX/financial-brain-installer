import "./helpers/credential-helper-guard.cjs";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reportAnticipatedCliFailure } from "../brain.mjs";
import { privateRuntimeInventory } from "../operations/private-update-runtime.mjs";
import { VERSION } from "./fixtures/update-acceptance-1202.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

// Seen on Windows 11 on 2026-12-24. Up to six seconds after the update copies
// a program file, Windows security writes a mark of its own onto it
// ($KERNEL.PURGE.SEC.FILEHASH). No byte changes, only the file's change time
// moves. A read that overlapped it ended the update with
// PACKAGE_BUNDLE_ARCHIVE_INVALID, after the online Brain had already changed.

function program(t) {
  const root = fs.realpathSync.native(mkdtempSync(join(tmpdir(), "calm-read-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  mkdirSync(join(root, "operations"));
  writeFileSync(join(root, "brain.mjs"), "console.log('1.0.0');\n");
  writeFileSync(join(root, "operations", "helper.exe"), "made-up program bytes");
  writeFileSync(join(root, "package.json"), '{"name":"brain-installer","version":"1.0.0"}');
  return root;
}

// The same kind of write: the bytes, the size and the saved time stay, the change time moves.
// The clock behind the change time ticks about once a millisecond, so two writes
// in one tick look like none. Write until the time has moved.
function mark(file) {
  const before = fs.statSync(file);
  const mode = before.mode & 0o777;
  do {
    fs.chmodSync(file, mode ^ 0o200);
    fs.chmodSync(file, mode);
  } while (fs.statSync(file).ctimeMs === before.ctimeMs);
}

/** Let another program act on one file at a chosen moment of the update's read. */
function during(t, file, moment, times, act = mark) {
  const real = { openSync: fs.openSync, readSync: fs.readSync };
  const seen = { count: 0 };
  let descriptor;
  const restore = () => { Object.assign(fs, real); syncBuiltinESMExports(); };
  fs.openSync = (path, ...rest) => {
    const mine = String(path) === file;
    if (mine && moment === "locked" && seen.count < times) {
      seen.count++;
      throw Object.assign(new Error("EBUSY: resource busy or locked, open"), { code: "EBUSY" });
    }
    // The update has looked at the file by now and opens it next.
    if (mine && moment === "open" && seen.count < times) { seen.count++; act(file); }
    const opened = real.openSync(path, ...rest);
    if (mine) descriptor = opened;
    return opened;
  };
  fs.readSync = (fd, ...rest) => {
    const read = real.readSync(fd, ...rest);
    if (fd === descriptor && moment === "read" && seen.count < times) { seen.count++; descriptor = undefined; act(file); }
    return read;
  };
  syncBuiltinESMExports();
  t.after(restore);
  return Object.assign(seen, { restore });
}

for (const [moment, words] of [
  ["open", "between the first look and the opening"],
  ["read", "while its bytes are read"],
  ["locked", "and holds it locked for a moment"],
]) test(`a program file that another program marks ${words} is read again`, t => {
  const root = program(t);
  const calm = privateRuntimeInventory(root);
  const waits = [];
  const other = during(t, join(root, "operations", "helper.exe"), moment, 2);
  const inventory = privateRuntimeInventory(root, { sleep: ms => waits.push(ms) });
  other.restore();
  assert.equal(other.count, 2, "the other program acted twice");
  assert.equal(inventory, calm, "the same files and the same bytes are recorded");
  assert.equal(waits.length, 2, "one short wait before each new read");
  assert.ok(waits.every(ms => ms > 0 && ms <= 2_000));
});

test("a file that never holds still ends the read with its own reason after a bounded wait", t => {
  const root = program(t);
  const waits = [];
  const other = during(t, join(root, "brain.mjs"), "open", Infinity);
  let failure;
  try { privateRuntimeInventory(root, { sleep: ms => waits.push(ms) }); } catch (error) { failure = error; }
  other.restore();
  assert.equal(failure?.code, "RUNTIME_FILE_BUSY");
  assert.equal(failure.cause?.code, "PACKAGE_BUNDLE_ARCHIVE_INVALID", "the refused read is kept as the cause");
  assert.ok(waits.length >= 3 && waits.length <= 10, `${waits.length} waits`);
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 10_000, "at most ten seconds for one file");
  assert.equal(other.count, waits.length + 1, "every read was a full new read");
});

test("reading again never hides bytes that really changed", t => {
  const root = program(t);
  const calm = privateRuntimeInventory(root);
  const file = join(root, "operations", "helper.exe");
  const other = during(t, file, "read", 1, () => writeFileSync(file, "made-up program BYTES"));
  const inventory = privateRuntimeInventory(root, { sleep() {} });
  other.restore();
  assert.equal(other.count, 1);
  assert.notEqual(inventory, calm, "the changed bytes give another record, so the update's comparison still refuses them");
  assert.equal(JSON.parse(inventory).length, JSON.parse(calm).length);
});

const busy = () => Object.assign(new Error("a Brain program file did not hold still while it was read"), { code: "RUNTIME_FILE_BUSY" });
const said = failure => {
  const output = [];
  assert.equal(reportAnticipatedCliFailure(failure, { write: line => output.push(line) }), true);
  return output;
};

test("busy program files before the online change stop the update with a clear sentence and change nothing", async t => {
  const f = updateFixture(t, { installedVersion: "0.4.80", acceptanceOptions: { healthyRetrieval: true } });
  Object.assign(f.options, { pendingUpdateRecovery: true, updateProgressOptions: { home: f.root, windowsAcl() {} },
    stageStableRuntime: () => { throw busy(); } });
  const manifest = readFileSync(f.manifestPath, "utf8");
  let failure;
  try { await f.run(); } catch (caught) { failure = caught; }
  assert.deepEqual(f.events.filter(event => /^(?:deploy|migration|daily:false)/u.test(event)), [], "nothing online and no daily import was touched");
  assert.equal(f.workerVersion(), "0.4.80");
  assert.equal(f.state().enabled, true, "daily imports keep running");
  assert.equal(f.transaction(), null);
  assert.equal(readFileSync(f.manifestPath, "utf8"), manifest);
  assert.deepEqual(said(failure), ["Another program on this computer was still checking the new Brain files, so the update did not start. " +
    "Nothing was changed. Wait a few minutes, then run the update again."]);
});

test("busy program files after the online change are waited for, and the update finishes", async t => {
  const f = updateFixture(t, { installedVersion: "0.4.80", acceptanceOptions: { healthyRetrieval: true } });
  const waits = [], lines = [];
  let switches = 0;
  t.mock.method(console, "log", line => lines.push(String(line)));
  Object.assign(f.options, { pendingUpdateRecovery: true, updateProgressOptions: { home: f.root, windowsAcl() {} },
    stageStableRuntime() {}, runtimeBusySleep: async ms => { waits.push(ms); },
    activateStableRuntime: () => { if (++switches <= 2) throw busy(); } });
  await f.run();
  assert.equal(switches, 3, "the switch to the new tools was tried until it went through");
  assert.equal(waits.length, 2);
  assert.equal(lines.filter(line => line.includes("Another program on this computer is still checking the new Brain files. " +
    "The update waits for it for up to 3 minutes. Keep this window open.")).length, 1, "the owner reads once why it takes longer");
  assert.equal(f.workerVersion(), VERSION);
  assert.equal(f.manifest().brain.version, VERSION);
  assert.equal(f.state().enabled, true, "daily imports run again");
  assert.equal(f.transaction(), null, "no unfinished update is left");
});

test("program files that stay busy leave a saved update with a clear sentence, and the next run finishes it", async t => {
  const f = updateFixture(t, { installedVersion: "0.4.80", acceptanceOptions: { healthyRetrieval: true } });
  const waits = [];
  let switches = 0, calm = false;
  t.mock.method(console, "log", () => {});
  Object.assign(f.options, { pendingUpdateRecovery: true, updateProgressOptions: { home: f.root, windowsAcl() {} },
    stageStableRuntime() {}, runtimeBusySleep: async ms => { waits.push(ms); }, startsRecovery: false,
    activateStableRuntime: () => { switches++; if (!calm) throw busy(); } });
  let failure;
  try { await f.run(); } catch (caught) { failure = caught; }
  assert.ok(waits.length >= 3, "it waited several times first");
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 180_000, "for at most 3 minutes");
  assert.equal(switches, waits.length + 1);
  assert.equal(f.transaction()?.phase, "recovery_required", "the unfinished update is saved, not forgotten");
  assert.deepEqual(said(failure), ["Your online Brain is updated, but this computer still uses the earlier Brain tools: " +
    "another program kept the new files busy. Daily updates are paused until the update is finished. Run the update again to finish it."],
    "one sentence with one instruction");
  assert.equal(f.state().enabled, false, "and it is true: daily imports wait");
  calm = true;
  await f.run();
  assert.equal(switches, waits.length + 2, "the second run made the switch");
  assert.equal(f.manifest().brain.version, VERSION);
  assert.equal(f.state().enabled, true, "daily imports run again");
  assert.equal(f.transaction(), null, "nothing unfinished is left");
});
