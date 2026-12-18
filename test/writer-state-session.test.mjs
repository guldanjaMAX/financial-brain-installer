import assert from "node:assert/strict";
import test from "node:test";
import { cloudflareApiRequest, cmdUpgrade, withWranglerSessionIfNeeded } from "../brain.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

const stale = "a".repeat(40);
const fresh = "b".repeat(40);
const denial = (status = 403, code = 7403) => Response.json({
  success: false, errors: [{ code, message: "The given account is not valid or is not authorized to access this service" }],
}, { status });

async function runProbe(t, { explicit = false, renew = () => fresh, persistent = false, status, code } = {}) {
  const f = updateFixture(t);
  const options = f.options.upgradeOptions;
  const query = options.d1Query;
  delete options.d1Query; // Exercise the real POST, error envelope and session holder.
  const { account_id, d1_database_id } = f.manifest().infrastructure.cloudflare;
  const previous = process.env.CLOUDFLARE_API_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = previous;
  });
  if (explicit) process.env.CLOUDFLARE_API_TOKEN = stale;
  else delete process.env.CLOUDFLARE_API_TOKEN;
  let clock = Date.now(), renewals = 0, proven, nextStageFresh;
  const reads = [], waits = [], lines = [];
  t.mock.method(Date, "now", () => clock);
  t.mock.method(console, "log", (...parts) => lines.push(parts.join(" ")));
  options.waitForVectorDrainQuiescence = async ms => { waits.push(ms); clock += ms; };
  options.cmdMigrate = async (_, settings) => {
    proven = settings.vectorDrainQuiesced;
    await cloudflareApiRequest("/accounts");
  };
  options.cmdTest = async () => {};
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const changed = init.headers.Authorization === `Bearer ${fresh}`;
    if (url.endsWith("/accounts")) {
      nextStageFresh = changed;
      return Response.json({ success: true, result: [] });
    }
    assert.ok(url.endsWith(`/accounts/${account_id}/d1/database/${d1_database_id}/query`));
    assert.equal(init.method, "POST");
    const { sql, params } = JSON.parse(init.body);
    if (/^SELECT vector_drain_lease_owner AS owner/.test(sql)) {
      reads.push({ changed, body: init.body });
      if (!changed || persistent) return denial(status, code);
    }
    return Response.json({ success: true, result: [await query(account_id, d1_database_id, sql, params)] });
  });
  await withWranglerSessionIfNeeded(() => cmdUpgrade(f.manifestPath, options), {
    env: {}, readWranglerOAuthToken: () => stale,
    renewSessionToken: () => { renewals++; return renew(); },
  });
  return { reads, waits, proven, renewals, nextStageFresh, notices: lines.filter(line => /refreshed your Cloudflare sign-in/i.test(line)) };
}

test("a stale writer read renews once, replays immediately and still needs two quiet readings", async t => {
  const r = await runProbe(t);
  assert.deepEqual(r.reads.map(read => read.changed), [false, true, true]);
  assert.equal(new Set(r.reads.map(read => read.body)).size, 1);
  assert.deepEqual(r.waits, [15_000]);
  assert.equal(r.proven, true);
  assert.equal(r.renewals, 1);
  assert.equal(r.nextStageFresh, true);
  assert.equal(r.notices.length, 1);
});

for (const [label, options, renewals, calls] of [
  ["explicit token", { explicit: true }, 0, 6],
  ["same token", { renew: () => stale }, 1, 6],
  ["unavailable renewal", { renew: () => null }, 1, 6],
  ["renewed token also denied", { persistent: true }, 1, 7],
  ["wrong status", { status: 401 }, 0, 6],
  ["different code", { code: 74030 }, 0, 6],
]) test(`writer refusal keeps six attempts and the original deadline: ${label}`, async t => {
  const r = await runProbe(t, options);
  assert.equal(r.proven, false);
  assert.equal(r.reads.length, calls);
  assert.equal(r.renewals, renewals);
  assert.equal(r.notices.length, calls - 6);
  assert.deepEqual(r.waits, [30_000, 30_000, 30_000, 30_000, 30_000, 1_050_000]);
});

test("7403 on a D1 write or unrelated read never renews or replays", async t => {
  let renewals = 0, calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return denial(); });
  await withWranglerSessionIfNeeded(async () => {
    for (const sql of ["UPDATE fixture SET n = 1", "SELECT 1"]) {
      await assert.rejects(cloudflareApiRequest("/accounts/fixture/d1/database/db/query", {
        method: "POST", body: { sql, params: [] },
      }), { status: 403, cloudflareErrorCodes: [7403] });
    }
  }, { env: {}, readWranglerOAuthToken: () => stale, renewSessionToken: () => { renewals++; return fresh; } });
  assert.equal(calls, 2);
  assert.equal(renewals, 0);
});
