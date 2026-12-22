import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.js";
import { isD1Pressure } from "../src/lib/d1-busy.js";

/* Field pattern, 12-21: a public health read waits several seconds behind
   other database work and is then refused, while the read straight after it
   is fast. The retry wrapper cannot help, because its 1.6 s deadline has
   passed by the time the refusal arrives. Health must not call that one lost
   turn an outage, and must still call a real outage an outage. */

const QUEUED = "D1_ERROR: D1 DB is overloaded. Requests queued for too long.";
let advance;
test.beforeEach(t => {
  t.mock.timers.enable({ apis:["Date"], now:Date.parse("2026-12-21T12:00:00Z") });
  advance = ms => t.mock.timers.tick(ms);
});

function fixture({ schema = [], sources = [] } = {}) {
  const calls = { schema: 0, sources: 0 };
  const step = async (plan, index, value) => {
    const fault = plan[Math.min(index, plan.length - 1)];
    if (!fault) return value;
    if (fault.afterMs) advance(fault.afterMs);
    throw new Error(fault.message);
  };
  const env = {
    BRAIN_NAME: "fixture-client",
    STORAGE: "d1",
    DB: {
      prepare(sql) {
        if (/install_state/.test(sql)) return { first: () => step(schema, calls.schema++, { schema_version: 48 }) };
        if (/FROM sources s/.test(sql)) return { all: () => step(sources, calls.sources++, { results: [] }) };
        throw new Error(`unexpected fixture SQL: ${sql}`);
      },
    },
  };
  return { env, calls };
}
const health = async (env) => (await worker.fetch(new Request("https://b.example/health"), env, {})).json();
// Refused only after waiting past the wrapper's 1.6 s deadline, as in the field.
const late = { afterMs: 1700, message: QUEUED };

for (const lost of ["schema", "sources", "both"]) {
  test(`one queued-too-long refusal on ${lost} is read again and health stays honest and ok`, async () => {
    const { env, calls } = fixture({
      schema: lost !== "sources" ? [late, null] : [],
      sources: lost !== "schema" ? [late, null] : [],
    });
    const body = await health(env);
    assert.equal(body.status, "ok");
    assert.equal(body.ok, true);
    assert.equal(body.schema_version, 48, "the schema version was really read in this request");
    assert.equal(body.sources_total, 0, "the source counts were really read in this request");
    assert.equal(body.storage_busy_retry, true, "the pressure stays visible on the ok answer");
    assert.equal("reason" in body, false);
    assert.deepEqual(calls, { schema: lost === "sources" ? 1 : 2, sources: lost === "schema" ? 1 : 2 });
  });
}

test("a refusal with unknown wording that arrived only after a long wait is also read again", async () => {
  const { env, calls } = fixture({ schema: [{ afterMs: 1700, message: "D1_ERROR: internal error" }, null] });
  const body = await health(env);
  assert.equal(body.status, "ok");
  assert.equal(body.schema_version, 48);
  assert.equal(body.storage_busy_retry, true);
  assert.deepEqual(calls, { schema: 2, sources: 1 });
});

test("a database that stays overloaded is still reported as storage-unavailable", async () => {
  const { env, calls } = fixture({ schema: [late], sources: [late] });
  const body = await health(env);
  assert.equal(body.ok, false);
  assert.equal(body.status, "storage-unavailable");
  assert.match(body.reason, /database.*could not be read/i);
  assert.equal("schema_version" in body, false);
  assert.equal("sources_total" in body, false);
  assert.equal(body.storage_busy_retry, true);
  assert.deepEqual(calls, { schema: 2, sources: 2 }, "exactly one extra attempt per failed read");
});

test("a failure that is not pressure is never read again", async () => {
  for (const message of ["fixture source read failed", "D1_ERROR: no such table: sources: SQLITE_ERROR"]) {
    const { env, calls } = fixture({ sources: [{ message }] });
    const body = await health(env);
    assert.equal(body.status, "storage-unavailable");
    assert.equal(body.schema_version, 48);
    assert.equal("storage_busy_retry" in body, false);
    assert.deepEqual(calls, { schema: 1, sources: 1 });
  }
});

test("a healthy read is unchanged and carries no retry mark", async () => {
  const { env, calls } = fixture();
  const body = await health(env);
  assert.equal(body.status, "ok");
  assert.equal("storage_busy_retry" in body, false);
  assert.deepEqual(calls, { schema: 1, sources: 1 });
});

test("pressure is recognised narrowly", () => {
  assert.equal(isD1Pressure(new Error(QUEUED)), true);
  assert.equal(isD1Pressure(new Error("D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.")), true);
  assert.equal(isD1Pressure(new Error("D1_ERROR: Network connection lost.")), true);
  assert.equal(isD1Pressure(Object.assign(new Error("refused"), { code: 7429 })), true);
  assert.equal(isD1Pressure(new Error("D1_ERROR: no such table: sources")), false);
  assert.equal(isD1Pressure(new Error("fixture schema read failed")), false);
  assert.equal(isD1Pressure(null), false);
});

test("a busy read cannot authorize retrying a separate missing table", async () => {
  const { env, calls } = fixture({ schema: [late, null],
    sources: [{message:"D1_ERROR: no such table: sources: SQLITE_ERROR"}, null] });
  const body = await health(env);
  assert.deepEqual(calls, { schema: 2, sources: 1 });
  assert.equal(body.status, "storage-unavailable");
  assert.equal(body.ok, false);
});

test("at the 15-second request boundary no extra health read starts", async () => {
  const { env, calls } = fixture({ schema: [{afterMs:15000, message:QUEUED}, null] });
  const body = await health(env);
  assert.deepEqual(calls, { schema: 1, sources: 1 });
  assert.equal(body.status, "storage-unavailable");
  assert.equal("storage_busy_retry" in body, false);
});

test("a delayed schema error still is not a busy read", async () => {
  const { env, calls } = fixture({sources:[{
    afterMs:1700, message:"D1_ERROR: no such column: unavailable_column: SQLITE_ERROR"},null]});
  const body = await health(env);
  assert.deepEqual(calls, {schema:1, sources:1});
  assert.equal(body.status, "storage-unavailable");
  assert.equal("storage_busy_retry" in body, false);
});

for (const afterMs of [12000, 14000]) test('one late pressure rejection recovers at '+afterMs+' ms', async () => {
  const {env,calls} = fixture({schema:[{afterMs,message:QUEUED},null]});
  const body = await health(env);
  assert.deepEqual(calls,{schema:2,sources:1});
  assert.equal(body.storage_busy_retry,true);
  assert.equal(body.status,'ok');
  assert.equal(body.schema_version,48);
});
