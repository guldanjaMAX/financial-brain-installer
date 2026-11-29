import { strict as assert } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cmdRepair, cmdSecrets, commandPath, runCliCommandWithCredentialBoundary } from "../brain.mjs";
import { withBrainLifecycleLock } from "../operations/brain-lifecycle-lock.mjs";
import { isolatedLifecycleOptions } from "./fixtures/isolated-update-schedulers.mjs";
import { runRepair, buildRepairActions, repairPlanId } from "../operations/repair/runner.mjs";
import { decodeLedger, encodeLedgerRecord } from "../operations/repair/ledger.mjs";
import { assertNotInRepair, REPAIR_IN_FLIGHT_ENV } from "../operations/repair/guard.mjs";
import { syntheticPair } from "./fixtures/repair-pairs.mjs";

function harness(fixtures = [syntheticPair("working"), syntheticPair("failing", "fails"), syntheticPair("guarded", "guard")]) {
  let wire = "";
  let now = 0;
  const deps = {
    registry: fixtures.map(({ pair }) => pair),
    productVersion: "0.4.35", platform: process.platform, manifestFingerprint: () => "manifest",
    now: () => now,
    lock: (task) => task({ assertOwned() {} }),
    actions: { guarded: { guarded: { call: () => assertNotInRepair("guarded") } } },
    ledger: {
      read: () => decodeLedger(wire),
      transaction: (task) => task(),
      append: (record) => { wire += encodeLedgerRecord(record, decodeLedger(wire)); },
    },
  };
  const run = (args = {}) => runRepair({ ...args, applyLine: (id, plan) => `brain repair fixture --apply ${id} --approve ${plan}` }, deps);
  const advance = (ms) => { now += ms; };
  const offer = async () => {
    const plan = (await run()).offer;
    return { apply: plan.repair_id, approve: plan.plan_id };
  };
  return { fixtures, deps, run, advance, offer, edit: (fn) => { wire = fn(wire); } };
}

test("check all rows and offer only the first fault", async () => {
  const h = harness();
  const healthy = await h.run();
  assert.equal(healthy.exit_code, 0);
  assert.deepEqual(healthy.rows.map(({ status }) => status), ["ok", "ok", "ok"]);
  assert.equal(h.deps.ledger.read().length, 0);
  h.fixtures[0].state.fault = h.fixtures[1].state.fault = true;
  const check = await h.run();
  assert.equal(check.exit_code, 2);
  assert.equal(check.offer.repair_id, "working");
  assert.equal(check.lines.filter((line) => line.endsWith("?")).length, 1);
  assert.equal(h.deps.ledger.read().length, 1);
});

test("apply requires current state, an exact offer and its approval window", async () => {
  const h = harness();
  const { state } = h.fixtures[0];
  state.fault = true;
  const unoffered = repairPlanId({
    productVersion: h.deps.productVersion, manifestFingerprint: "manifest",
    pair: h.fixtures[0].pair, evidence: { revision: 0 },
  });
  assert.equal((await h.run({ apply: "working", approve: unoffered })).exit_code, 3);
  const apply = await h.offer();
  assert.equal((await h.run(apply)).exit_code, 3);
  h.advance(90_000);
  assert.equal((await h.run({ ...apply, approve: "f".repeat(64) })).exit_code, 3);
  state.unknown = true;
  assert.equal((await h.run(apply)).exit_code, 3);
  state.unknown = false;
  state.revision++;
  assert.equal((await h.run(apply)).exit_code, 3);
  state.revision--;
  assert.equal(state.calls, 0);
  assert.equal((await h.run(apply)).result, "fixed");
  assert.equal((await h.run()).exit_code, 0);
  assert.equal((await h.run(apply)).exit_code, 3);
  state.fault = true;
  const expiring = await h.offer();
  h.advance(900_001);
  assert.equal((await h.run(expiring)).exit_code, 3);
  assert.equal(state.calls, 1);
});

test("recheck, no change, rollback, and product-version park", async () => {
  const h = harness();
  const { state } = h.fixtures[1];
  state.fault = true;
  async function apply() {
    const args = await h.offer();
    h.advance(5000);
    return h.run(args);
  }
  assert.equal((await apply()).exit_code, 4);
  state.noChange = true;
  const unchanged = await apply();
  assert.equal(unchanged.exit_code, 3);
  assert.equal(unchanged.result, "no_change");
  state.noChange = false;
  assert.equal((await apply()).result, "not_fixed");
  h.advance(86_400_001);
  assert.equal((await apply()).result, "refused_rate_limit");
  assert.equal(state.calls, 3);
  h.deps.productVersion = "0.4.36";
  state.restore = true;
  assert.equal((await apply()).result, "rolled_back");
});

test("rolling rate caps count actual applies across IDs", async () => {
  const cases = [
    [["one", "one", "one", "one"], 3],
    [["one", "one", "one", "two", "two", "two", "three"], 6],
  ];
  for (const [ids, limit] of cases) {
    const h = harness(["one", "two", "three"].map((id) => syntheticPair(id)));
    for (const [index, id] of ids.entries()) {
      const { state } = h.fixtures.find(({ pair }) => pair.id === id);
      state.fault = true;
      const apply = await h.offer();
      h.advance(5000);
      assert.equal((await h.run(apply)).result, index === limit ? "refused_rate_limit" : "fixed");
    }
  }
});

test("edited lines block applies and unsupported fields are rejected", async () => {
  const h = harness();
  const { state } = h.fixtures[0];
  state.fault = true;
  await h.offer();
  const apply = await h.offer();
  h.advance(5000);
  assert.throws(() => encodeLedgerRecord({ ...h.deps.ledger.read()[0], path: "C:/fixture" }, []));
  h.edit((wire) => wire.replace('"timestamp":0', '"timestamp":1'));
  assert.equal((await h.run({ history: true })).exit_code, 1);
  assert.equal((await h.run(apply)).exit_code, 1);
  assert.equal(state.calls, 0);
});

test("a forbidden path parks immediately and clears the process and environment markers", async () => {
  const h = harness();
  h.fixtures[2].state.fault = true;
  const apply = await h.offer();
  h.advance(5000);
  assert.equal((await h.run(apply)).exit_code, 1);
  const last = h.deps.ledger.read().at(-1);
  assert.equal(last.result, "not_fixed");
  assert.equal(last.reason_code, "forbidden_path");
  assert.equal((await h.run(apply)).result, "refused_rate_limit");
  assert.doesNotThrow(() => assertNotInRepair("after"));
  assert.equal(process.env[REPAIR_IN_FLIGHT_ENV], undefined);
});

test("action tables expose only their own frozen, lease-aware functions", async () => {
  let assertions = 0;
  const tables = {
    working: { lockTaking: {
      call: (manifestPath, action, options) => ({ manifestPath, action, ...options }),
      takes_lifecycle_lock: true,
    } },
    failing: { other: { call: () => {} } },
  };
  const actions = buildRepairActions(tables, "working", { assertOwned() { assertions++; } });
  assert(Object.isFrozen(actions));
  assert.deepEqual(Object.keys(actions), ["lockTaking"]);
  assert.equal(actions.other, undefined);
  assert.deepEqual(await actions.lockTaking("fixture", "install", { lifecycleLockHeld: false, sample: true }), {
    manifestPath: "fixture", action: "install", lifecycleLockHeld: true, sample: true,
  });
  assert.equal(assertions, 1);
  assert.deepEqual(Object.keys(buildRepairActions(tables, "working", undefined, { detecting: true })), []);
});

test("the command entry skips Wrangler session lookup", async () => {
  assert.equal(await runCliCommandWithCredentialBoundary("repair", () => "checked", {
    withWranglerSession: () => assert.fail("credential lookup"),
  }), "checked");
});

test("CLI runner and private ledger use a real lifecycle lease for marked calls", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "repair-core-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "brain repair manifest.json");
  writeFileSync(manifestPath, "{}");
  const lifecycleLockOptions = isolatedLifecycleOptions(root);
  const { pair, state } = syntheticPair("guarded", "guard");
  let marked = true;
  let guarded = false;
  let lockError;
  let now = 0;
  const entries = {
    guarded: { call: () => { if (guarded) return cmdSecrets(manifestPath); } },
    lockTaking: {
      get takes_lifecycle_lock() { return marked; },
      async call({ lifecycleLockHeld } = {}) {
        const fix = () => { state.fault = false; };
        if (lifecycleLockHeld) return fix();
        try { return await withBrainLifecycleLock({ ...lifecycleLockOptions, manifestPath, operation: "install" }, fix); }
        catch (error) { lockError = error.code; throw error; }
      },
    },
  };
  const options = {
    lifecycleLockOptions, registry: [pair], actions: { guarded: entries },
    ledgerOptions: { root }, now: () => now, write() {},
  };
  const run = (args) => cmdRepair(manifestPath, { ...options, args });
  assert.equal((await run()).exit_code, 0);
  assert.equal(existsSync(join(root, ".brain", "support")), false);
  const apply = async () => {
    const { offer } = await run();
    assert(offer.apply.includes(commandPath(manifestPath)));
    now += 90_000;
    return run({ apply: pair.id, approve: offer.plan_id });
  };
  state.fault = true;
  marked = false;
  assert.equal((await apply()).result, "not_fixed");
  assert.equal(lockError, "brain_lifecycle_busy");
  marked = true;
  assert.equal((await apply()).result, "fixed");
  assert.equal((await run()).exit_code, 0);
  guarded = true;
  state.fault = true;
  assert.equal((await apply()).exit_code, 1);
  assert.equal(state.fault, true);
  assert.equal(process.env[REPAIR_IN_FLIGHT_ENV], undefined);
  const history = await run({ history: true });
  assert.equal(history.records.length, 6);
  assert.equal(history.records.at(-1).reason_code, "forbidden_path");
  const files = readdirSync(join(root, ".brain", "support"));
  assert.equal(files.length, 1);
  assert.match(files[0], /^repair-[a-f0-9]{32}\.jsonl$/);
  const ledgerPath = join(root, ".brain", "support", files[0]);
  const original = readFileSync(ledgerPath, "utf8");
  writeFileSync(ledgerPath, original.replace('"timestamp":0', '"timestamp":1'));
  assert.equal((await run({ history: true })).exit_code, 1);
  assert.equal(state.fault, true);
});

test("a pair that repairs the lifecycle lock receives no lifecycle lease", async () => {
  const fixture = syntheticPair("repair-lock");
  fixture.pair.works_on_lifecycle_lock = true;
  const fix = fixture.pair.fix;
  fixture.pair.fix = (context) => {
    assert.equal(context.lease, undefined);
    return fix(context);
  };
  fixture.state.fault = true;
  const h = harness([fixture]);
  h.deps.lock = () => assert.fail("lifecycle lock acquired");
  const args = await h.offer();
  h.advance(5000);
  assert.equal((await h.run(args)).result, "fixed");
});

test("history returns only the newest twenty records and writes nothing", async () => {
  const h = harness();
  h.fixtures[0].state.fault = true;
  for (let index = 0; index < 23; index++) await h.offer();
  const history = await h.run({ history: true });
  assert.deepEqual(history.records.map(({ seq }) => seq), Array.from({ length: 20 }, (_, i) => i + 4));
  assert.equal(h.deps.ledger.read().length, 23);
});

test("an unrecorded apply blocks later applies when storage becomes writable again", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "repair-ledger-write-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, "{}");
  const { pair, state } = syntheticPair("write-failure", "fails");
  pair.works_on_lifecycle_lock = true;
  state.fault = true;
  let now = 0;
  let ledgerPath;
  pair.fix = () => {
    state.calls++;
    chmodSync(ledgerPath, 0o400);
  };
  const run = (args) => cmdRepair(manifestPath, {
    args, registry: [pair], ledgerOptions: { root }, now: () => now, write() {},
  });
  const { offer } = await run();
  const support = join(root, ".brain", "support");
  ledgerPath = join(support, readdirSync(support)[0]);
  const args = { apply: pair.id, approve: offer.plan_id };
  now += 5_000;
  try {
    await assert.rejects(run(args));
  } finally {
    chmodSync(ledgerPath, 0o600);
  }
  assert.equal((await run(args)).exit_code, 3);
  assert.equal(state.calls, 1);
});
