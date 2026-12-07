import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyCliCredentialBoundary, cmdUpdate, dispatchUpdateCli } from "../brain.mjs";
import { Acceptance } from "../acceptance.mjs";
import { createUpdateQueueWait } from "../operations/update-queue-wait.mjs";
import { isolateUpdateSchedulers } from "./fixtures/isolated-update-schedulers.mjs";

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "brain-busy-update-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    client: { slug: "fixture" },
    brain: { version: "0.4.7", domain: "brain.example.invalid" },
    infrastructure: { cloudflare: {
      storage: "d1", account_id: "1".repeat(32),
      d1_database_id: "11111111-2222-4333-8444-555555555555",
    } },
  }));
  return manifestPath;
}

function clock() {
  let elapsed = 0;
  return { now: () => elapsed, sleep: async (ms) => { elapsed += ms; } };
}

const update = isolateUpdateSchedulers(cmdUpdate);

test("13,809 queued items draining at about 1,500 per hour lead to a daily-run offer", async (t) => {
  const manifestPath = fixture(t);
  const prompts = [];
  const lines = [];
  const time = clock();
  await assert.rejects(() => update(manifestPath, {
    readUpdateBacklog: async () => ({ pending: 13_809 - Math.floor(time.now() * 1_500 / 3_600_000) }),
    updateWaitOptions: {
      ...time,
      log: (line) => lines.push(line),
    },
    interactive: true,
    readDeferredUpdateSchedule: async () => ({ runnable: true }),
    askFn: async (prompt) => { prompts.push(prompt); return "no"; },
    adoptCloudflareAuthProfile: () => assert.fail("profile adoption before queue admission"),
    cmdUpgrade: () => assert.fail("deployment before queue admission"),
  }), (error) => {
    assert.equal(error.supportCode, "UPDATE_WAITING_FOR_INDEXING");
    assert.doesNotMatch(error.message, /run .*update again later/i);
    return true;
  });
  assert.ok(lines.some((line) => /about 9 hours 15 minutes/i.test(line)), lines.join("\n"));
  assert.ok(prompts.some((line) => /next daily run/i.test(line)), prompts.join("\n"));
  assert.equal(existsSync(`${manifestPath}.update-after-indexing.json`), false);
});

test("a short queue clears in the same update after one progress line", async (t) => {
  const manifestPath = fixture(t);
  const lines = [];
  const events = [];
  const time = clock();
  await assert.rejects(() => update(manifestPath, {
    readUpdateBacklog: async () => ({ pending: Math.max(0, 50 - time.now() / 2_400) }),
    updateWaitOptions: { ...time, log: line => lines.push(line) },
    adoptCloudflareAuthProfile: async () => {
      events.push("passed the first queue check");
      throw new Error("fixture stops before credentials");
    },
  }), /fixture stops before credentials/u);
  assert.equal(time.now(), 120_000);
  assert.deepEqual(events, ["passed the first queue check"]);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /about 1 minute left/u);
});

test("a capped queue offers the daily run without inventing a drain time", async (t) => {
  const manifestPath = fixture(t);
  const deferred = `${manifestPath}.update-after-indexing.json`;
  const time = clock();
  const lines = [];
  const result = await update(manifestPath, {
    readUpdateBacklog: async () => ({ pending: 10_001, pending_is_capped: true }),
    updateWaitOptions: { ...time, log: line => lines.push(line) },
    interactive: true,
    readDeferredUpdateSchedule: async () => ({ runnable: true }),
    askFn: async () => "yes",
    adoptCloudflareAuthProfile: () => assert.fail("schedule offer must precede deployment"),
  });
  assert.deepEqual(result, { updated: false, scheduled: true });
  assert.match(lines[0], /no reliable time estimate/u);
  assert.match(lines[1], /saved for the next daily run/u);
  assert.equal(lines.some(line => /\bDone\b/u.test(line)), false);
  const receipt = JSON.parse(readFileSync(deferred, "utf8"));
  assert.match(receipt.manifest_sha256, /^[0-9a-f]{64}$/u);
  assert.equal(receipt.runtime.endsWith("brain.mjs"), true);
  assert.deepEqual(await update(manifestPath, {
    scheduledQueueUpdate: true,
    checkDeferredQueueOnly: true,
    readUpdateBacklog: async () => ({ pending: 0 }),
    adoptCloudflareAuthProfile: () => assert.fail("queue-only check must leave the approval for the update process"),
  }), { queueReady: true });
  assert.equal(existsSync(deferred), true);
  await assert.rejects(() => update(manifestPath, {
    scheduledQueueUpdate: true,
    readUpdateBacklog: async () => ({ pending: 0 }),
    adoptCloudflareAuthProfile: () => { throw new Error("scheduled update reached normal preflight"); },
  }), /scheduled update reached normal preflight/u);
  // A changed manifest cannot borrow the earlier approval.
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.brain.domain = "other.example.invalid";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.deepEqual(await update(manifestPath, {
    scheduledQueueUpdate: true,
    readUpdateBacklog: () => assert.fail("the different manifest has no approved update"),
  }), { updated: false });
});

test("the explicit daily-run flag saves the request without starting work", async (t) => {
  const manifestPath = fixture(t);
  const argv = [manifestPath, "--finish-at-next-daily-run"];
  assert.equal(classifyCliCredentialBoundary("update", argv), "update");
  const result = await dispatchUpdateCli(argv, { updateOptions: {
    lifecycleLockHeld: true,
    readDeferredUpdateSchedule: async () => ({ runnable: true }),
    readUpdateBacklog: () => assert.fail("the explicit schedule command should not read the queue"),
  } });
  assert.deepEqual(result, { updated: false, scheduled: true });
  assert.equal(existsSync(`${manifestPath}.update-after-indexing.json`), true);
});

test("a stalled queue uses one bounded wait and never treats the queue as empty", async () => {
  const time = clock();
  const lines = [];
  const wait = createUpdateQueueWait({ ...time, log: line => lines.push(line) });
  const pending = { pending: 4 };
  const result = await wait(pending, async () => pending);
  assert.equal(time.now(), 240_000);
  assert.equal(result.receipt, pending);
  assert.match(result.pendingMessage, /no reliable time estimate/u);
  assert.equal(lines.length, 1);
});

test("update proof retries unavailable money and search responses and requires both to pass", async () => {
  const paths = ["/api/admin/brain/money-query", "/api/rag/unified"];
  const good = [{ rows: [], row_count: 0 }, { results: [] }];
  const unavailable = [{ code: "MONEY_QUERY_TIMEOUT", rows: null },
    { status: "search_unavailable", degraded: "retrieval", results: [] }];
  for (const recover of [true, false]) {
    const calls = [];
    const suite = new Acceptance({
      base: "https://brain.example.invalid", adminKey: "synthetic-key",
      sleepImpl: async () => {}, retrievalRetry: { attempts: 1 },
      fetchImpl: async (url, init) => {
        const path = new URL(url).pathname;
        const index = paths.indexOf(path);
        assert.ok(index >= 0);
        assert.equal(init.method, "POST");
        assert.ok(init.signal);
        const retrying = calls.includes(path);
        calls.push(path);
        return Response.json(retrying && recover ? good[index] : unavailable[index]);
      },
    });
    await suite.proveUpdateReads();
    assert.deepEqual(calls, [paths[0], paths[0], paths[1], paths[1]]);
    assert.equal(suite.summary().passed, recover);
    assert.deepEqual(suite.results.map(row => row.status), recover ? ["pass", "pass"] : ["fail", "fail"]);
  }
});
