import { WORKER_VERSION } from "../src/lib/version.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { createProductFixture } from "./product-contract-fixture.mjs";
import { createGrant, addGrantCredential } from "../src/lib/auth-store.js";
import { hashToken } from "../src/lib/grants.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdDoctor, readOwnerCheckupEvidence } from "../../brain.mjs";
import { recordHelpCheckup, runSupportSend } from "../../support-send.mjs";
import { validHelpEvidence } from "../../help-evidence.mjs";
import { bankErrorStatement } from "../src/lib/bank-feed-health.js";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
test.before(() => mock.timers.enable({ apis: ["Date"], now: NOW }));
test.after(() => mock.timers.reset());

for (const [status, stamp, expected] of [
  [null, null, "not-connected"], ["connected", null, "waiting"],
  ["connected", "recent", "connected"], ["connected", "old", "attention"],
  ["reauth_required", "recent", "sign-in-required"], ["error", "recent", "attention"],
]) test("real freshness route carries only bounded help observations: " + expected, async () => {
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
    assert.deepEqual(Object.keys(body.help_diagnostics), ["microsoft_calendar", "bank_connection", "bank_connections", "schema", "accepting_documents", "bank_year_coverage", "bank_tie_out_status"]);
    assert.deepEqual(body.help_diagnostics.microsoft_calendar, {state:"unavailable",consent:"unavailable",reason_code:"NOT_RECORDED"});
    assert.equal(body.help_diagnostics.bank_tie_out_status, "unavailable", "missing comparisons never certify a match");
    assert.deepEqual(body.help_diagnostics.bank_year_coverage, { elapsed_months: 11, months_with_rows: [] });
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
    assert.equal(Object.hasOwn(body, "bank_balance_check_lines"), false);
    assert.equal(f.seen.sql.some(sql => /FROM bank_feed_items/.test(sql)), false);
    const sealed = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness?sealed_help=1",
      { headers: { "X-Admin-Key": token } }), f.env, {});
    assert.equal(sealed.status, 403);
  } finally { f.close(); }
});

const ATTEMPT = "2026-11-29T17:23:40.000Z";
const SUCCESS = "2026-11-27T05:36:44.000Z";
const PRODUCT = WORKER_VERSION;

test("owner Help readback adds recent sync evidence while ordinary freshness hides provider messages", async () => {
  const f = await createProductFixture();
  try {
    const owner = { "X-Admin-Key": f.env.ADMIN_KEY, "Content-Type": "application/json" };
    const receipt = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/source-receipt", {
      method: "POST", headers: owner, body: JSON.stringify({
        source: "synthetic-mail", kind: "gmail", status: "error", run_id: "sync_synthetic_fixture",
        lane: "incremental", started_at: ATTEMPT, completed_at: ATTEMPT, issue_code: "AUTH_EXPIRED",
        help_provider: { code: "invalid_grant", message: "Token has been expired or revoked.", unknown: "synthetic private field" },
      }),
    }), f.env, {});
    assert.equal(receipt.status, 200, await receipt.text());
    const freshness = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness", { headers: owner }), f.env, {});
    const regularBody = await freshness.json();
    assert.equal(regularBody.sources[0].provider_error_code, "invalid_grant");
    assert.doesNotMatch(JSON.stringify(regularBody), /Token has been expired or revoked/u);
    const sealed = await f.worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness?sealed_help=1", { headers: owner }), f.env, {});
    assert.equal(sealed.status, 200);
    assert.match(sealed.headers.get("cache-control"), /no-store/u);
    const { help_diagnostics } = await sealed.json();
    const rows = help_diagnostics.sync_log.rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider_error_code, "invalid_grant");
    assert.equal(rows[0].provider_error_message, "Token has been expired or revoked.");
    assert.doesNotMatch(JSON.stringify(rows), /synthetic-l|synthetic-mail|synthetic private field/u);
  } finally { f.close(); }
});

function seedHelpBank(f, code, privateText = "") {
  f.raw(`INSERT INTO bank_feed_items (tenant_id,item_ref,institution_label,access_ciphertext,access_iv,environment,status,status_detail,connected_at)
    VALUES ('primary','fixture-item',?,'c3ludGhldGljY2lwaGVy','c3ludGhldGljaXY=','production','error',?,?)`, privateText, privateText, SUCCESS);
  f.raw(`INSERT INTO bank_feed_health (tenant_id,item_ref,last_successful_sync_at) VALUES ('primary','fixture-item',?)`, SUCCESS);
  return bankErrorStatement(f.env, "primary", "fixture-item", ATTEMPT, code).run();
}

async function helpFixture(t) {
  const f = await createProductFixture();
  const temp = mkdtempSync(join(tmpdir(), "help-reasons-test-"));
  t.after(() => { f.close(); rmSync(temp, { recursive: true, force: true }); });
  const manifest = join(temp, "brain.manifest.json");
  writeFileSync(manifest, JSON.stringify({
    client: { slug: "fixture" }, brain: { domain: "brain.invalid", worker_name: "fixture" },
    infrastructure: { cloudflare: { account_id: "a".repeat(32), d1_database_id: "b".repeat(32), vectorize_index: "fixture" } },
    corpora: { gmail: { enabled: true } }, operations: { daily_refresh: { enabled: true } },
  }));
  const request = (url, init) => {
    assert.equal(new URL(url).origin, "https://brain.invalid");
    return f.worker.fetch(new Request(url, init), f.env, {});
  };
  const prepare = async (extra = {}) => {
    const result = await runSupportSend({ prepare: true, reply_to: "owner@example.invalid", ...extra }, {
      temp, now: () => NOW, productVersion: PRODUCT, platform: "darwin",
      write: () => {}, readJournal: () => "", fetch: () => assert.fail("preparation attempted to send"),
    });
    assert.equal(result.status, "prepared");
    assert.ok(validHelpEvidence(result.payload.diagnostics));
    return result;
  };
  const evidence = () => readOwnerCheckupEvidence(manifest, "https://brain.invalid", {
    resolveKey: () => f.env.ADMIN_KEY, request,
  });
  const doctor = async (extra = {}) => {
    const lines = [];
    const check = name => ({ name, status: "ok" });
    await cmdDoctor(manifest, {
      helpCheckupOptions: { temp, now: () => NOW }, helpEvidenceOptions: { home: temp },
      doctorRunAll: async () => [check("Node")], withAvailableCloudflareToken: fn => fn(),
      buildUpgradePauseCheck: () => check("upgrade state"), buildAnthropicWorkerSecretCheck: () => check("Anthropic Worker key"),
      buildChecksumDriftCheck: () => check("migration checksums"), checkBankFeedRedirect: () => check("Bank feed"),
      checkPrioritySlice: () => check("priority slice"), readOwnerCheckupEvidence: evidence,
      reportChecklist: line => lines.push(line), ...extra,
    });
    return lines.join("\n");
  };
  return { f, temp, request, evidence, doctor, prepare };
}

test("HELPDIAG a: a stored Plaid sign-in code reaches doctor and the reviewed note", async t => {
  const h = await helpFixture(t);
  await seedHelpBank(h.f, "ITEM_LOGIN_REQUIRED");
  const owner = await h.doctor();
  const { review } = await h.prepare();
  const line = "Reason bank 1: ITEM_LOGIN_REQUIRED | last attempt 2026-11-29T17Z | last success 2026-11-27T05Z";
  assert.ok(owner.includes(line));
  assert.ok(review.includes(line));
});

test("HELPDIAG b: a failed Google authorization receipt keeps the last successful run", async t => {
  const h = await helpFixture(t);
  const header = { "X-Admin-Key": h.f.env.ADMIN_KEY, "Content-Type": "application/json" };
  const post = async (route, body) => {
    const response = await h.request("https://brain.invalid/api/admin/brain/" + route, {
      method: "POST", headers: header, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.text());
  };
  await post("source-register", { source: "gmail", kind: "gmail" });
  const metrics = { files_seen: 1, docs_added: 1, docs_updated: 0, docs_unchanged: 0, docs_refused: 0, docs_failed: 0 };
  await post("source-receipt", { source: "gmail", kind: "gmail", lane: "incremental", status: "ready",
    run_id: "fixture-good", started_at: "2026-11-27T05:35:00Z", completed_at: SUCCESS, walk_complete: true, ...metrics });
  await post("source-receipt", { source: "gmail", kind: "gmail", lane: "incremental", status: "error",
    run_id: "fixture-failed", started_at: ATTEMPT, completed_at: "2026-11-29T17:24:00Z", issue_code: "AUTH_EXPIRED",
    walk_complete: false, ...metrics, files_seen: 0, docs_added: 0 });
  const owner = await h.doctor();
  const { review } = await h.prepare();
  const expected = /Reason source \d+: AUTH_EXPIRED \| last attempt 2026-11-29T17Z \| last success 2026-11-27T05Z/u;
  assert.match(owner, expected);
  assert.match(review, expected);
});

test("HELPDIAG c: verified native task absence reaches the reviewed note", async t => {
  const h = await helpFixture(t);
  let observations = 0, connectionChecks = 0;
  await h.doctor({ dailyRefreshOptions: { platform: "win32", home: h.temp, principal: "sid:S-1-5-21-1-2-3-1001",
    probes: { gmail: () => { connectionChecks++; return { connected: true }; } },
    schedulerOptions: { home: h.temp }, schedulerAdapter: { read: () => { observations++; return { exists: false }; } },
    bridgeOptions: { adapter: { inventory: () => [], currentSid: () => "S-1-5-21-1-2-3-1001" } },
  } });
  assert.equal(observations, 1);
  assert.equal(connectionChecks, 1, "the real planner used the injected connection decision without credential access");
  assert.match((await h.prepare()).review, /Reason daily schedule: SCHEDULE_OFF \| present no \| enabled no \| fired other/u);
});

test("HELPDIAG d: provider message and unrelated owner fields never enter the note", async t => {
  const h = await helpFixture(t);
  const privateText = "Fixture Person fixture-mail@private.invalid account 9274529532";
  await seedHelpBank(h.f, "ITEM_LOGIN_REQUIRED", privateText);
  h.f.raw("UPDATE bank_feed_health SET last_attempt_at=? WHERE item_ref='fixture-item'", privateText);
  const evidence = await h.evidence();
  assert.equal(evidence.diagnostics.bank[0].last_attempt_at, null);
  recordHelpCheckup({ productVersion: PRODUCT, completed: true, checks: [{ name: "Bank feed", status: "warn" }],
    sources: [{ name: privateText, kind: "upload", state: "manual", last_attempt_code: privateText }],
    diagnostics: { ...evidence.diagnostics, bank: evidence.diagnostics.bank.map(bank => ({ ...bank, message: privateText })) },
  }, { temp: h.temp, now: () => NOW });
  const { payload, review } = await h.prepare({ routines: [{ source: 1, present: true, result: privateText, title: privateText, last_run_at: ATTEMPT }] });
  assert.match(review, /Reason bank 1: ITEM_LOGIN_REQUIRED/u);
  assert.match(review, /Reason Claude routine for source 1: present yes \| last run 2026-11-29T17Z \| result other/u);
  assert.doesNotMatch(review + JSON.stringify(payload), /Fixture Person|fixture-mail|9274529532|fixture-item/u);
  assert.equal(validHelpEvidence(payload.diagnostics.replace("ITEM_LOGIN_REQUIRED", "UNREVIEWED_WORD")), false);
});

test("HELPDIAG e: an unknown provider code is other, even when shaped like a code", async t => {
  const h = await helpFixture(t);
  await seedHelpBank(h.f, "UNREVIEWED_WORD");
  await h.doctor();
  const { review } = await h.prepare();
  assert.match(review, /Reason bank 1: other \| last attempt 2026-11-29T17Z/u);
  assert.doesNotMatch(review, /UNREVIEWED_WORD/u);
});
