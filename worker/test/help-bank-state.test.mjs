import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createProductFixture } from "./product-contract-fixture.mjs";
import { createGrant, addGrantCredential } from "../src/lib/auth-store.js";
import { hashToken } from "../src/lib/grants.js";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
test.before(() => mock.timers.enable({ apis: ["Date"], now: NOW }));
test.after(() => mock.timers.reset());

for (const [status, stamp, expected] of [
  [null, null, "not-connected"], ["connected", null, "waiting"],
  ["connected", "recent", "connected"], ["connected", "old", "attention"],
  ["reauth_required", "recent", "sign-in-required"], ["error", "recent", "attention"],
]) test("real freshness route carries only a bounded bank label: " + expected, async () => {
  const f = await createProductFixture();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail("bank diagnostic contacted a provider");
  try {
    if (status) {
      const at = new Date(NOW - (stamp === "old" ? 4 * 86400000 : 1000)).toISOString();
      f.raw(`INSERT INTO bank_feed_items (tenant_id,item_ref,institution_label,access_ciphertext,access_iv,environment,status,status_detail,connected_at)
        VALUES ('primary','fixture','private synthetic bank','c3ludGhldGljY2lwaGVy','c3ludGhldGljaXY=','production',?,'private synthetic detail',?)`, status, at);
      if (stamp) f.raw(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_successful_sync_at) VALUES ('primary','fixture',?)`, at);
    }
    const response = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness", { headers: { "X-Admin-Key": f.env.ADMIN_KEY } }), f.env, {});
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.help_diagnostics?.bank_connection, expected);
    assert.ok(f.seen.sql.some(sql => /FROM bank_feed_items/.test(sql)), "real bank observation was reached");
    assert.deepEqual(Object.keys(body.help_diagnostics), ["bank_connection", "bank_connections", "schema", "accepting_documents"]);
    assert.doesNotMatch(JSON.stringify(body.help_diagnostics), /private synthetic|synthetic cipher|synthetic iv|fixture/);
    assert.ok(f.seen.sql.every(sql => /^\s*(SELECT|WITH)/i.test(sql)), "help observation never writes");
  } finally { globalThis.fetch = oldFetch; f.close(); }
});

test("bank read failure preserves source diagnostics and reports unknown", async () => {
  const f = await createProductFixture();
  try {
    f.control.failOn = /FROM bank_feed_items/;
    const response = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness", { headers: { "X-Admin-Key": f.env.ADMIN_KEY } }), f.env, {});
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(f.seen.sql.some(sql => /FROM bank_feed_items/.test(sql)), "failed bank read was attempted");
    assert.ok(Array.isArray(body.sources));
    assert.equal(body.help_diagnostics?.bank_connection, "unknown");
  } finally { f.close(); }
});

test("scoped freshness cannot observe the whole Brain's bank state", async () => {
  const f = await createProductFixture();
  try {
    await createGrant(f.env, { grantId: "fixture-scoped", displayName: "Scoped fixture", capabilities: ["diagnose"], createdBy: "owner",
      scopeInclude: '{"all":true}', scopeExclude: '["private"]' });
    const token = "fixture-scoped-credential";
    await addGrantCredential(f.env, { grantId: "fixture-scoped", tokenHash: await hashToken(token) });
    f.seen.sql.length = 0;
    const response = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness", { headers: { "X-Admin-Key": token } }), f.env, {});
    assert.equal(response.status, 200, "scoped freshness decision was reached");
    const body = await response.json();
    assert.ok(Array.isArray(body.sources));
    assert.equal(Object.hasOwn(body, "help_diagnostics"), false);
    assert.equal(f.seen.sql.some(sql => /FROM bank_feed_items/.test(sql)), false);
  } finally { f.close(); }
});
