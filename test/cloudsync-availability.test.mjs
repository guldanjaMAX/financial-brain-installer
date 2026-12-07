import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { walk, prepare } from "../ingest/run.mjs";
import { nativeCloudMetadata, createCloudAvailabilityReader } from "../ingest/cloud-availability.mjs";

globalThis.fetch = () => assert.fail("cloud availability must not contact a provider");

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "cloud-availability-")));
  const text = "A synthetic local document with enough native text to load through the real reader.";
  for (const name of ["local.txt", "online.txt"]) fs.writeFileSync(join(root, name), text);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

for (const [platform, remote] of [
  ["win32", { attributes: 0x1000 }],
  ["win32", { attributes: 0x40000 }],
  ["win32", { attributes: 0x400000 | 0x80000 }],
  ["darwin", { flags: 0x40000000 }],
]) test(`${platform} ${JSON.stringify(remote)}: metadata gates the real walk and reader`, async t => {
  const root = fixture(t);
  const calls = [];
  const cloudMetadata = { platform, readMetadata(path) {
    calls.push(path);
    return path.endsWith("online.txt") ? remote : platform === "win32" ? { attributes: 0 } : { flags: 0 };
  } };
  const result = walk(root, { cloudMetadata });
  // A nonempty result proves the real source path ran; the metadata call log
  // proves an inert injected decision cannot make the zero-read checks pass.
  assert.ok(result.files.length > 0);
  assert.ok(calls.includes(join(root, "online.txt")), "availability decision was reached");
  assert.deepEqual(result.files.map(f => f.rel), ["local.txt"]);
  assert.equal(result.skipped.filter(s => s.waiting === true).length, 1);
  assert.equal(result.skipped[0].reason_code, "cloud_file_waiting");
  assert.equal(result.skipped[0].coverage_gap, true);
  const prepared = await prepare(result.files[0], { sourceName: "fixture" });
  assert.ok(prepared.envelope, "resident bytes use the ordinary production extractor");
  assert.equal(prepared.envelope.source_id, "local.txt");
});

test("PINNED and UNPINNED are intent, not availability", async t => {
  const root = fixture(t);
  let metadataCalls = 0;
  const result = walk(root, { cloudMetadata: { platform: "win32", readMetadata() {
    metadataCalls++;
    return { attributes: 0x100000 | 0x80000 };
  } } });
  assert.ok(metadataCalls > 0);
  assert.equal(result.files.length, 2);
  for (const file of result.files) assert.ok((await prepare(file, { sourceName: "fixture" })).envelope);
});

test("eviction after enumeration is waiting before any content open, including mbox", async t => {
  const root = fixture(t);
  fs.writeFileSync(join(root, "archive.mbox"), "From fixture@example.invalid Thu Jan 1 00:00:00 2026\n\nSynthetic message.\n");
  let evicted = false, decisions = 0, opens = 0;
  const result = walk(root, { cloudMetadata: { platform: "win32", readMetadata() {
    decisions++;
    return { attributes: evicted ? 0x400000 : 0 };
  } } });
  assert.equal(result.files.length, 3);
  evicted = true;
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args) => { opens++; return open(...args); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const before = decisions;
  for (const file of result.files) {
    const prepared = await prepare(file, { sourceName: "fixture" });
    assert.equal(prepared.skip?.waiting, true);
    assert.equal(prepared.envelope, undefined);
  }
  assert.ok(decisions >= before + 3, "fresh availability decisions were reached");
  assert.equal(opens, 0, "even opening an online-only file can recall its bytes");
});

test("unavailable availability metadata waits without opening content", t => {
  const root = fixture(t);
  let calls = 0;
  const result = walk(root, { cloudMetadata: { platform: "win32", readMetadata() {
    calls++;
    throw new Error("synthetic metadata failure");
  } } });
  assert.ok(calls > 0);
  assert.equal(result.files.length, 0);
  assert.ok(result.skipped.length > 0);
  assert.ok(result.skipped.every(s => s.waiting === true));
});

test("resident Cloud Files entries pass while a redirecting reparse link stays excluded", async t => {
  const root = fixture(t);
  const lstat = fs.lstatSync;
  t.mock.method(fs, "lstatSync", (...args) => {
    const st = lstat(...args);
    if (String(args[0]).endsWith(".txt")) {
      st.isSymbolicLink = () => true;
      st.isFile = () => false;
    }
    return st;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let calls = 0;
  const result = walk(root, { cloudMetadata: { platform: "win32", readMetadata(path) {
    calls++;
    return path.endsWith(".txt") ? { attributes: 0x400, reparseTag: path.endsWith("local.txt") ? 0x9000001a : 0xa000000c }
      : { attributes: 0x10 };
  } } });
  assert.ok(calls > 0);
  assert.deepEqual(result.files.map(f => f.rel), ["local.txt"]);
  assert.equal(result.skipped.filter(s => s.waiting).length, 0);
  assert.equal(result.skipped.length, 1);
  assert.ok((await prepare(result.files[0], { sourceName: "fixture" })).envelope);
});

test("native adapters use metadata tools and pass paths only as data", () => {
  const paths = ["C:\\fixture\\one file.txt", "C:\\fixture\\unicode-\u2603-\u{1f4c4}.txt"];
  let calls = 0;
  const rows = nativeCloudMetadata(paths, { platform: "win32", spawn(command, args, options) {
    calls++;
    assert.match(command, /WindowsPowerShell\\v1\.0\\powershell\.exe$/u);
    assert.ok(args.includes("-NoProfile") && args.includes("-NonInteractive"));
    assert.ok(args.includes("-Command"), "metadata commands must not depend on permission to run downloaded ps1 files");
    assert.equal(args.some(arg => paths.includes(arg)), false);
    assert.deepEqual(JSON.parse(options.input), paths);
    assert.match(options.input, /^[\x00-\x7f]*$/u, "stdin must preserve Unicode under legacy Windows console encodings");
    assert.equal(Object.hasOwn(options.env, "HOME"), false);
    return { status: 0, stdout: JSON.stringify([{ attributes: 0x1000 }, { attributes: 0x100000 }]) };
  } });
  assert.equal(calls, 1);
  const read = createCloudAvailabilityReader({ platform: "win32", readManyMetadata: () => rows });
  assert.deepEqual(read.many(paths).map(row => row.waiting), [true, false]);
  nativeCloudMetadata(["/fixture/one file.txt"], { platform: "darwin", spawn(command, args) {
    calls++;
    assert.equal(command, "/usr/bin/stat");
    assert.deepEqual(args, ["-f", "%f", "--", "/fixture/one file.txt"]);
    return { status: 0, stdout: "1073741824\n" };
  } });
  assert.equal(calls, 2);
});

test("a Cloud Files directory can enumerate metadata for resident siblings without opening online-only bytes", async t => {
  const root = fixture(t);
  const nested = join(root, "nested"); fs.mkdirSync(nested);
  fs.writeFileSync(join(nested, "resident.txt"), "A synthetic resident document inside a populated Cloud Files directory.");
  let decisions = 0, contentOpens = 0;
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args) => { contentOpens++; return open(...args); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const result = walk(root, { cloudMetadata: { platform: "win32", readMetadata(path) {
    decisions++;
    if (path === root || path === nested) return { attributes: 0x10 | 0x400 | 0x400000, reparseTag: 0x9000001a };
    return { attributes: 0x400 | (path.endsWith("online.txt") ? 0x400000 : 0), reparseTag: 0x9000001a };
  } } });
  assert.ok(decisions > 0);
  assert.equal(result.files.length, 2, "a parent's recall flag is not proof its children are all online-only");
  assert.equal(result.skipped.filter(skip => skip.waiting).length, 1);
  assert.equal(contentOpens, 0, "directory enumeration reads namespace metadata only");
  for (const file of result.files) assert.ok((await prepare(file, { sourceName: "fixture" })).envelope);
  assert.equal(contentOpens, 2, "only the two resident content files were opened");
});
