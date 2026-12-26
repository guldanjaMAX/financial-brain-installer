import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
const hook = registerHooks({ load(url, context, next) {
  const result = next(url, context);
  // Isolate the host scheduler. Keep real provisioning and read every persisted identity.
  if (url === new URL("../brain.mjs", import.meta.url).href) {
    result.source = String(result.source).replace("export async function saveManifest(path, m, options = {}) {",
      'export async function saveManifest(path, m, options = {}) { return (await import("node:fs")).writeFileSync(path, JSON.stringify(m));');
  }
  return result;
} });
const { cmdProvision, VECTOR_METADATA_INDEXES: filters, withSetupTimings } = await import("../brain.mjs");
hook.deregister();

const names = filters.map(x => x.propertyName);
const reply = result => Response.json({ success: true, result });
const denied = () => Response.json({ success: false, errors: [{ code: 10000, message: "refused" }] }, { status: 403 });

function fixture(t, initial = 0, wrangler = false) {
  const dir = mkdtempSync(join(tmpdir(), "search-"));
  const file = join(dir, "fixture.json"), account = "a".repeat(32);
  writeFileSync(file, JSON.stringify({ client: { slug: "fixture" },
    brain: { worker_name: "fixture-brain", domain: "fixture.invalid" },
    infrastructure: { cloudflare: { account_id: account, storage: "d1", d1_database_name: "fixture-brain" } } }));
  const prior = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = "synthetic-fixture";
  t.after(() => {
    if (prior === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = prior;
    rmSync(dir, { recursive: true, force: true });
  });
  const db = [], indexes = [], calls = [], events = [], lines = [], timings = [];
  const saved = () => JSON.parse(readFileSync(file)).infrastructure.cloudflare;
  const c = { db, indexes, calls, events, lines, timings, saved, ms: 0, active: filters.slice(0, initial), pending: [] };
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms !== 3000) return timer(fn, ms, ...args);
    if (c.interrupt) throw Error("interrupted");
    calls.push("wait");
    c.ms += ms;
    return setImmediate(fn, ...args);
  });
  t.mock.method(console, "log", (...args) => lines.push(args.join(" ")));
  t.mock.method(console, "warn", () => {});
  function list() {
    calls.push("list");
    c.advance?.();
    return c.active;
  }
  function request(row) {
    calls.push(row.propertyName);
    assert.equal(saved().vectorize_index, indexes[0].name);
    assert.equal(saved().d1_database_id, db[0].uuid);
    assert.deepEqual(row, filters.find(x => x.propertyName === row.propertyName));
    if (row.propertyName === c.refused) return false;
    c.pending.push(row);
    return true;
  }
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const path = new URL(input).pathname, post = init.method === "POST";
    if (path.endsWith("/accounts")) return reply([{ id: account, name: "Fixture" }]);
    if (path.endsWith("/d1/database")) {
      if (!post) return reply(db);
      db.push({ uuid: "fixture-id", name: "fixture-brain" });
      return reply(db[0]);
    }
    if (path.endsWith("/query")) return reply([{ results: [] }]);
    if (path.endsWith("/vectorize/v2/indexes")) {
      if (wrangler) return denied();
      if (!post) return reply(indexes);
      indexes.push(JSON.parse(init.body));
      return reply(indexes[0]);
    }
    if (path.endsWith("/metadata_index/list")) {
      const metadataIndexes = list();
      return c.revoke && c.ms ? denied() : reply({ metadataIndexes });
    }
    if (path.endsWith("/metadata_index/create")) {
      if (c.transient) {
        c.transient = false;
        calls.push(JSON.parse(init.body).propertyName);
        return Response.json({ success: false, errors: [{ message: "temporary" }] }, { status: 500 });
      }
      if (!request(JSON.parse(init.body))) return denied();
      if (c.conflict) return Response.json({ success: false, errors: [{ code: 1, message: "already exists" }] }, { status: 409 });
      return reply({ mutationId: "fixture" });
    }
    assert.fail("unexpected provider request");
  });
  function wranglerCommand(args) {
    switch (args[1]) {
      case "list": return { ok: true, out: "[]" };
      case "create": indexes.push({ name: args[2] }); return { ok: true };
      case "list-metadata-index": return { ok: true, stdout: JSON.stringify(list().map(x =>
        ({ propertyName: x.propertyName, type: x.indexType.toUpperCase() }))) };
      case "create-metadata-index": return { ok: request({ propertyName: args[3].split("=")[1], indexType: args[4].split("=")[1] }), out: "permission was refused [code: 10000]" };
      default: assert.fail("unexpected Wrangler command");
    }
  }
  c.advance = () => { if (c.ms) c.active.push(...c.pending.splice(0)); };
  c.run = () => withSetupTimings(dir, () => cmdProvision(file, { nextSteps: false, wranglerCommand,
    onProvisionStep: (task, ready) => { if (task === "vectorize-metadata") events.push([c.ms, ready]); }
  }), { write() {}, emit: r => timings.push(r) });
  return c;
}

for (const wrangler of [false, true]) for (const count of [0, 3, 6]) {
  test((wrangler ? "Wrangler" : "API") + " batches missing filters with " + count + " already active", async t => {
    const c = fixture(t, count, wrangler);
    await c.run();
    assert.deepEqual(c.calls, ["list", ...names.slice(count), ...(count === 6 ? [] : ["wait", "list"])]);
    assert.equal(c.events.at(-1)?.[1], 6);
  });
}

test("a refused create stops at that property and preserves ownership on restart", async t => {
  const c = fixture(t);
  c.refused = "category";
  await assert.rejects(c.run(), /refused|403/);
  assert.deepEqual(c.calls, ["list", "source", "client", "category"]);
  const saved = c.saved();
  c.active.push(...c.pending.splice(0));
  c.calls.length = 0;
  c.refused = null;
  await c.run();
  assert.deepEqual(c.calls, ["list", ...names.slice(2), "wait", "list"]);
  assert.deepEqual(c.saved(), saved);
  assert.equal(c.db.length, 1);
  assert.equal(c.indexes.length, 1);
});

test("already exists still needs a matching list read", async t => {
  const c = fixture(t, 5);
  c.conflict = true;
  await c.run();
  assert.deepEqual(c.calls, ["list", "document_date", "wait", "list"]);
});

test("slow filter gates completion and emits honest progress even with duplicate and unrelated rows", async t => {
  const c = fixture(t, 3);
  c.active.push(filters[0], { propertyName: "unrelated", indexType: "string" },
    { propertyName: "document_date", indexType: "string" });
  c.advance = () => {
    if (c.ms >= 105000) c.active = filters.slice();
    else if (c.ms >= 30000) c.active = filters.slice(0, 5);
  };
  await c.run();
  assert.equal(c.ms, 105000);
  assert.equal(c.calls.filter(x => x === "list").length, 36);
  const updates = c.events.filter(([, n]) => n !== undefined);
  assert.deepEqual(updates[0], [0, 3]);
  assert.deepEqual(updates.at(-1), [105000, 6]);
  for (const [i, [ms, ready]] of updates.entries()) {
    if (i) assert.ok(ms - updates[i - 1][0] <= 15000);
    assert.equal(ready, ms < 30000 ? 3 : ms < 105000 ? 5 : 6);
  }
  assert.ok(c.lines.some(line => line.includes("Setting up search: 3 of 6 ready")));
  assert.ok(c.timings.some(r => r.step === "vectorize-metadata" && r.items === 3));
});

test("one shared fifteen minute limit when none activate", async t => {
  const c = fixture(t);
  c.advance = () => {};
  await assert.rejects(c.run(), /never became active/);
  assert.equal(c.ms, 900000);
  assert.deepEqual(c.calls.slice(0, 7), ["list", ...names]);
  assert.ok(c.calls.filter(x => x === "list").length <= 301);
  assert.ok(!c.events.some(([, n]) => n === 6));
});

test("interruption at first wait resumes against the recorded index and asks only for missing filters", async t => {
  const c = fixture(t);
  c.interrupt = true;
  await assert.rejects(c.run(), /interrupted/);
  assert.deepEqual(c.calls, ["list", ...names]);
  const saved = c.saved();
  c.interrupt = false;
  c.calls.length = 0;
  c.active = filters.slice(0, 3);
  c.advance = () => { if (c.ms) c.active = filters.slice(); };
  await c.run();
  assert.deepEqual(c.calls, ["list", ...names.slice(3), "wait", "list"]);
  assert.deepEqual(c.saved(), saved);
  assert.equal(c.indexes.length, 1);
});

test("Wrangler permission refusal stops the batch with the full reason", async t => {
  const c = fixture(t, 0, true);
  c.refused = "client";
  await assert.rejects(c.run(), /permission was refused.*10000/);
  assert.deepEqual(c.calls, ["list", "source", "client"]);
});

test("a refused readiness read aborts instead of consuming the remaining budget", async t => {
  const c = fixture(t);
  c.revoke = true;
  await assert.rejects(c.run(), /Vectorize could not be provisioned|403/);
  assert.deepEqual(c.calls, ["list", ...names, "wait", "list"]);
});

test("the first pass asks every property before a transient create retry", async t => {
  const c = fixture(t);
  c.transient = true;
  await c.run();
  // A lost reply can hide a committed create. Recheck before retrying only the missing filter.
  assert.deepEqual(c.calls, ["list", ...names, "wait", "list", "source", "wait", "list"]);
  assert.equal(c.events.at(-1)?.[1], names.length);
});

test("the shared deadline bounds a hanging read and stops its progress timer", async t => {
  const { ensureMetadataIndex } = await import("../brain.mjs");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let reads = 0;
  const progress = [];
  const stalled = Promise.withResolvers();
  const run = ensureMetadataIndex({
    indexes: filters, create: async () => {}, sleep: async () => {},
    list: () => ++reads === 1 ? filters.slice(0, 3) : stalled.promise,
    log() {}, onProgress: count => progress.push(count),
    onFatal(message) { throw Error(message); },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 2);
  t.mock.timers.tick(15000);
  assert.ok(progress.length >= 2);
  assert.ok(progress.every(n => n === 3));
  t.mock.timers.tick(885000);
  await assert.rejects(run, /never became active/);
  const stopped = progress.length;
  stalled.resolve(filters);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30000);
  assert.equal(progress.length, stopped);
  assert.equal(reads, 2);
});
