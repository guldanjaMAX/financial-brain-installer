import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import "./fixtures/support-journal-acl-preload.mjs";
import { readHelpSyncLog, HELP_SYNC_WINDOW_MS } from "../worker/src/lib/help-sync-log.js";
import catalog from "../worker/src/lib/help-provider-codes.js";

const { buildHelpReasonLines, validHelpReasonLine } = await import("../help-reasons.mjs");
const { projectHelpBundle } = await import("../help-bundle-data.mjs");
const { MAX_SEALED_HELP_BYTES, openHelpBundle, sealHelpBundle } = await import("../help-seal.mjs");
const { runSupportSend, SEALED_HELP_CHOICES, SEALED_HELP_QUESTION } = await import("../support-send.mjs");

const now = Date.parse("2026-12-05T20:00:00Z");
const reference = "FB-ABAB-ABAB-ABAB-ABAB";
const keys = async () => {
  const identities = await Promise.all([generateX25519Identity(), generateX25519Identity()]);
  return { identities, recipients: await Promise.all(identities.map(identityToRecipient)) };
};
const bundle = {
  reference_id: reference, observed_at: now, versions: { product: "0.4.40", worker: "0.4.40" }, schema: 88,
  doctor: { completed: true, checks: ["Check Node: pass (CHECK_OK)"] },
  sources_available: true, banks_available: true,
  banks: [{ provider: "plaid", reason_code: "ITEM_LOGIN_REQUIRED", state: "sign-in-required",
    provider_error_code: "ITEM_LOGIN_REQUIRED", provider_error_message: "The Item requires user login.",
    last_attempt_at: now - 3600_000, last_good_run_at: now - 3 * 86400_000 }],
  sources: [{ kind: "drive", state: "broken", provider_error_code: "invalid_grant",
    provider_error_message: "Token has been expired or revoked.", last_good_run_at: now - 2 * 86400_000 }],
  schedules: ["Reason daily schedule: SCHEDULE_OFF | present no | enabled no | fired other | last fired other | exit other | update checkpoint none"],
  lifecycle: ["Reason Update: UPDATE_PROGRESS_SAVED | stage migrate | result started | at 2026-12-05T19Z | exit other | saved step pause"],
  logs: [{ kind: "update", at: now - 3600_000, lines: ["Run line 1: STEP_STARTED (content redacted)"] }],
  sync_log: { available: true, rows: [{ source: 1, lane: "incremental", started_at: now - 3600_000,
    docs_refused: 2, issue_code: "AUTH_EXPIRED" }] },
};
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fb-help-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("1. two fresh X25519 recipients open one file, and help-open prints actionable triage", async t => {
  const { identities, recipients } = await keys();
  const refused = { provider: "simplefin", reason_code: "BANK_SYNC_FAILED", state: "attention", http_status: 302, last_attempt_at: now - 3600_000, last_good_run_at: now - 86400_000 };
  const both = { ...bundle, banks: [...bundle.banks, refused] };
  const sealed = await sealHelpBundle(both, recipients, now);
  const expected = JSON.parse(JSON.stringify(projectHelpBundle(both, now)));
  assert.deepEqual([expected.banks[0].http_status, expected.banks[1].http_status, expected.banks[1].http_redirect], [undefined, 302, true]);
  for (const identity of identities) assert.deepEqual(await openHelpBundle(sealed, identity), expected);
  await assert.rejects(openHelpBundle(sealed, await generateX25519Identity()));
  assert.match(sealed.toString("ascii", 0, 24), /^age-encryption\.org\/v1\n/u);
  const temp = scratch(t);
  const file = join(temp, "example.age");
  const key = join(temp, "identity.txt");
  writeFileSync(file, sealed, { mode: 0o600 });
  writeFileSync(key, identities[0] + "\n", { mode: 0o600 });
  const result = spawnSync(process.execPath, ["tools/help-open", file, key], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Bank 1 \(plaid\).*ITEM_LOGIN_REQUIRED/u);
  assert.match(result.stdout, /Provider message: The Item requires user login\./u);
  assert.match(result.stdout, /Bank 2 \(simplefin\): attention \[BANK_SYNC_FAILED\]\n  Last attempt [^\n]*\n  The provider sent back HTTP 302, a redirect to another address that the Brain did not follow\.\n/u);
  assert.match(result.stdout, /Reconnect Google/u);
  assert.match(result.stdout, /Delete the sealed bundle after 30 days/u);
});

test("2. changed header, changed body, missing tail and added bytes fail authentication", async () => {
  const { identities, recipients } = await keys();
  const sealed = await sealHelpBundle(bundle, recipients, now);
  for (const offset of [45, sealed.length - 1]) {
    const changed = Buffer.from(sealed);
    changed[offset] ^= 1;
    await assert.rejects(openHelpBundle(changed, identities[0]));
  }
  await assert.rejects(openHelpBundle(sealed.subarray(0, -1), identities[0]));
  await assert.rejects(openHelpBundle(Buffer.concat([sealed, Buffer.from([0])]), identities[0]));
});

test("3. file-size cap is enforced and large projected inventories are bounded", async () => {
  const { identities, recipients } = await keys();
  await assert.rejects(openHelpBundle(Buffer.alloc(MAX_SEALED_HELP_BYTES + 1), identities[0]), /size/u);
  const big = { ...bundle, sources: Array.from({ length: 2500 }, () => bundle.sources[0]),
    sync_log: { available: true, rows: Array.from({ length: 1200 }, () => bundle.sync_log.rows[0]) } };
  const sealed = await sealHelpBundle(big, recipients, now);
  assert.ok(sealed.length <= MAX_SEALED_HELP_BYTES);
  const opened = await openHelpBundle(sealed, identities[0]);
  assert.equal(opened.sources.length, 2000);
  assert.equal(opened.sources_truncated, true);
  assert.equal(opened.sync_log.rows.length, 1000);
});

test("4. each of the ten forbidden classes is absent from projection and authenticated plaintext", async () => {
  const { identities, recipients } = await keys();
  const cases = {
    token: "synthetic token alpha", key: "synthetic key beta", password: "synthetic password gamma",
    cookie: "synthetic cookie delta", plaid_access_token: "synthetic plaid access epsilon",
    oauth_refresh_token: "synthetic refresh zeta", worker_secret: "synthetic Worker secret eta",
    document_body: "synthetic embedded document theta", email_body: "synthetic embedded email iota",
    transaction_rows: "synthetic bank transaction kappa",
  };
  for (const [field, value] of Object.entries(cases)) {
    const injected = {
      ...bundle, [field]: value,
      doctor: { checks: [value, "Check Node: pass (CHECK_OK)"] },
      sources: [{ ...bundle.sources[0], [field]: value, provider_error_code: value, provider_error_message: value }],
      banks: [{ ...bundle.banks[0], [field]: value, provider_error_message: "The Item requires user login. " + value }],
      logs: [{ kind: "update", at: now, lines: [value, "Run line 1: STEP_STARTED (content redacted) " + value] }],
      sync_log: { available: true, rows: [{ source: 1, started_at: now, [field]: value, provider_error_message: value }] },
    };
    for (const actual of [projectHelpBundle(injected, now), await openHelpBundle(await sealHelpBundle(injected, recipients, now), identities[0])]) {
      assert.equal(JSON.stringify(actual).includes(value), false, field);
      assert.equal(Object.hasOwn(actual, field), false, field);
    }
  }
});

test("5. declining the sealed layer sends only reviewed note bytes; both and fallback are reference-bound", async t => {
  const { identities, recipients } = await keys();
  const lines = [];
  const calls = [];
  const temp = scratch(t);
  const previousRoot = process.env.BRAIN_TEST_USER_ROOT;
  process.env.BRAIN_TEST_USER_ROOT = temp;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.BRAIN_TEST_USER_ROOT;
    else process.env.BRAIN_TEST_USER_ROOT = previousRoot;
  });
  const deps = {
    temp, platform: "win32", productVersion: "0.4.40", now: () => now,
    readJournal: () => "", readCheckup: () => ({ bundle }),
    helpRecipients: recipients, write: line => lines.push(line),
    random: size => Buffer.alloc(size, size === 8 ? 0xab : calls.length + 1),
    fetch: async (_url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      return Response.json({ ok: true, reference_id: reference, attachment_sha256: body.attachment?.sha256 });
    },
    ask: () => assert.fail("assistant-approved CLI must not prompt again"),
  };
  const prepare = () => runSupportSend({ prepare: true, reply_to: "owner@example.invalid" }, deps);
  const approve = (preview, encrypt) => runSupportSend({ approvedPreview: preview.path, expectSha: preview.sha256, encrypt }, deps);
  const short = await prepare();
  assert.equal(short.question, SEALED_HELP_QUESTION);
  assert.deepEqual(short.choices, SEALED_HELP_CHOICES);
  assert.match(short.review, /🔒 A sealed copy/u);
  assert.doesNotMatch(short.review, /Token has been expired/u);
  assert.equal(calls.length, 0);
  assert.equal((await approve(short, false)).status, "sent");
  assert.deepEqual(calls[0], short.payload);
  assert.equal((await approve(short, true)).status, "changed");
  assert.equal(calls.length, 1);
  const both = await prepare();
  assert.equal((await approve(both, true)).status, "sent");
  assert.equal(lines.at(-1), `Sent encrypted. Reference ${reference}. We'll reply by email.`);
  const bytes = Buffer.from(calls[1].attachment.data, "base64");
  assert.equal(createHash("sha256").update(bytes).digest("hex"), calls[1].attachment.sha256);
  assert.equal((await openHelpBundle(bytes, identities[0])).reference_id, reference);
  deps.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    return body.attachment ? new Response(null, { status: 415 }) : Response.json({ ok: true, reference_id: reference });
  };
  assert.equal((await approve(await prepare(), true)).status, "sent");
  assert.ok(calls[2].attachment);
  assert.equal(calls[3].attachment, undefined);
  assert.ok(lines.some(line => line.startsWith("Attach this file")));
  assert.equal((await openHelpBundle(readFileSync(join(deps.temp, "financial-brain-help" + (process.getuid ? "-" + process.getuid() : ""), reference + ".age")), identities[1])).reference_id, reference);
  const stopped = await runSupportSend({ reply_to: "owner@example.invalid" },
    { ...deps, ask: () => SEALED_HELP_CHOICES[2] });
  assert.equal(stopped.status, "local");
  assert.equal(calls.length, 4);
});

test("6. unknown fields are dropped; codes are exact and D1 sync history is limited to 14 days", async () => {
  assert.equal(Object.keys(catalog).length, 7);
  assert.equal(Object.values(catalog).flat().length, 232);
  const good = buildHelpReasonLines({ sources: [{ kind: "drive", reason_code: "userRateLimitExceeded" }] }, now).at(-1);
  const bad = buildHelpReasonLines({ sources: [{ kind: "outlook", reason_code: "userRateLimitExceeded" }] }, now).at(-1);
  assert.match(good, /: userRateLimitExceeded /u);
  assert.match(bad, /: other /u);
  assert.equal(validHelpReasonLine(good.replace(/kind drive/u, "kind outlook")), false);
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE sync_runs(source, lane, started_at INTEGER, finished_at, walk_complete, provider_check_complete, docs_added, docs_updated, docs_unchanged, docs_refused, docs_failed, metrics_version, error, failure_evidence)");
    const add = database.prepare("INSERT INTO sync_runs VALUES ('synthetic-local-name','incremental',?,NULL,0,0,0,0,0,1,2,1,'AUTH_EXPIRED',?)");
    const failure = JSON.stringify({ help_provider: { code: "invalid_grant", message: "Token has been expired or revoked.", unknown: "private detail" } });
    for (const at of [now, now + 1, now - HELP_SYNC_WINDOW_MS - 1, new Date(now - 86_400_000).toISOString()]) add.run(at, failure);
    const d1 = { prepare: sql => ({ bind: (...args) => ({ all: async () => ({ results: database.prepare(sql).all(
      Object.fromEntries(args.map((value, index) => [String(index + 1), value]))) }) }) }) };
    const sync_log = { available: true, ...await readHelpSyncLog(d1, [{ name: "synthetic-local-name", kind: "drive" }], now) };
    const actual = projectHelpBundle({ ...bundle, sync_log, unknown: "DROP", logs: [...bundle.logs, { kind: "setup", at: now, lines: [] }, { kind: "update", at: now, lines: [] }] }, now);
    assert.equal(actual.sync_log.rows.length, 2);
    assert.equal(actual.sync_log.rows[0].provider_error_code, "invalid_grant");
    assert.equal(actual.sync_log.rows[0].provider_error_message, "Token has been expired or revoked.");
    assert.equal(actual.logs.length, 2);
    assert.equal(actual.daily.last_result, "unknown");
    assert.equal(actual.daily.available, false);
    const bytes = JSON.stringify(actual);
    // Reject the injected field at every depth without rejecting the valid
    // closed-enum value used when no daily result has been observed.
    for (const text of ["DROP", '"unknown":', "synthetic-local-name", "private detail"]) assert.equal(bytes.includes(text), false);
  } finally { database.close(); }
});
