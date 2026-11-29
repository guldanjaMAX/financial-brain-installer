import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCfToken, checkWorkersPaidPlan, FAIL, WARN } from "../doctor.mjs";

const accountId = "0".repeat(32);
const credential = "fixture-credential";
const unreadable = "Cloudflare sent a reply this check could not read. Try again in a minute.";
const reply = (fields, status = 502) =>
  new Response(JSON.stringify({ success: false, ...fields }), { status });

for (const [shape, errors] of [
  ["text", "unexpected reply"],
  ["object", { code: 9109, message: "permission required" }],
  ["list containing null", [null]],
]) {
  test(`plan handles errors as ${shape}`, async () => {
    const row = await checkWorkersPaidPlan(accountId, credential, async () => reply({ errors }));
    assert.equal(row.status, WARN);
    assert.equal(row.detail, "not checked: unexpected response (HTTP 502)");
  });

  test(`token verification handles errors as ${shape}`, async () => {
    const row = await checkCfToken(credential, { fetchImpl: async () => reply({ errors }) });
    assert.equal(row.status, WARN);
    assert.equal(row.detail, unreadable);
  });

  test(`token capability probe handles errors as ${shape}`, async () => {
    const row = await checkCfToken(credential, {
      accountId,
      fetchImpl: async (url) => url.endsWith("/tokens/verify")
        ? new Response(JSON.stringify({ success: true, result: { status: "active" } }))
        : reply({ errors }),
    });
    assert.equal(row.status, WARN);
    assert.equal(row.detail, unreadable);
  });
}

test("plan uses a normal error code to identify a scope refusal", async () => {
  const row = await checkWorkersPaidPlan(accountId, credential,
    async () => reply({ errors: [{ code: 9109, message: "permission required" }] }));
  assert.equal(row.status, WARN);
  assert.equal(row.detail, "cannot be read with this token's scopes, so it is not verified here");
});

test("plan uses the HTTP status when errors is absent", async () => {
  const row = await checkWorkersPaidPlan(accountId, credential, async () => reply({}));
  assert.equal(row.status, WARN);
  assert.equal(row.detail, "not checked: unexpected response (HTTP 502)");
});

test("token verification uses a normal error message to identify expiration", async () => {
  const row = await checkCfToken(credential, {
    fetchImpl: async () => reply({ errors: [{ code: 1000, message: "token expired" }] }),
  });
  assert.equal(row.status, FAIL);
  assert.equal(row.detail, "the token has expired");
});

test("token verification still checks account visibility when errors is absent", async () => {
  const row = await checkCfToken(credential, { fetchImpl: async () => reply({}) });
  assert.equal(row.status, FAIL);
  assert.equal(row.detail, "Cloudflare rejected this credential and it can see no account either");
});

const rejectFetch = async () => { throw new Error("socket hang up"); };

test("plan still reports a fetch rejection as a network problem", async () => {
  const row = await checkWorkersPaidPlan(accountId, credential, rejectFetch);
  assert.equal(row.status, WARN);
  assert.match(row.fix, /Transient network trouble/);
});

test("token verification still reports a fetch rejection as a network problem", async () => {
  const row = await checkCfToken(credential, { fetchImpl: rejectFetch });
  assert.equal(row.status, WARN);
  assert.match(row.fix, /once the network is back/);
});
