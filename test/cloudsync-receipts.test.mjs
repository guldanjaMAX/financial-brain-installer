import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cmdIngestLocal, credentialScannerFingerprint, localReceiptCoverage, describeLoadResult } from "../brain.mjs";
import * as ingest from "../ingest/run.mjs";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";
import worker from "../worker/src/index.js";
import { computeAnswerConfidence } from "../worker/src/lib/confidence.js";
import { sourceInventory, freshnessReport, coverageGapReport } from "../worker/src/lib/store-d1.js";
import { buildHelpEvidence, validHelpEvidence } from "../help-evidence.mjs";

const NOW = "2026-12-04T12:00:00.000Z";
globalThis.fetch = () => assert.fail("unexpected network");

test("waiting is measured separately from refusals and failures", () => {
  const result = localReceiptCoverage({ refused: 0 }, [{ waiting: true, coverage_gap: true }]);
  assert.equal(result.coverageGaps, 1, "the coverage decision saw an actual omission");
  assert.equal(result.docsRefused, 0);
  assert.equal(result.waitingFiles, 1);
});

for (const scannerChange of [false, true]) test(`the local CLI preserves hashes and partial coverage, scanner change=${scannerChange}`, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW) });
  const logs = [];
  t.mock.method(console, "log", (...args) => logs.push(args.join(" ")));
  t.mock.method(console, "warn", (...args) => logs.push(args.join(" ")));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cloud-receipt-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, "fixture.json");
  writeFileSync(manifestPath, "{}");
  // Keep the source separate from its manifest/state.
  const { mkdirSync } = await import("node:fs");
  const source = join(root, "source"); mkdirSync(source);
  for (const name of ["local.txt", "online.txt"]) writeFileSync(join(source, name),
    "Synthetic ordinary native document content for a real production folder read.");
  let online = true, metadataCalls = 0, inventories = 0;
  const cloudMetadata = { platform: "win32", readMetadata(path) {
    metadataCalls++;
    return { attributes: online && path.endsWith("online.txt") ? 0x1000 : 0 };
  } };
  const local = ingest.walk(source, { cloudMetadata }).files[0];
  const hash = (await ingest.prepare(local, { sourceName: "fixture" })).hash;
  const state = { version: 1, done: { "local.txt": hash, "online.txt": hash }, skipped: {},
    credential_scanner_fingerprint: scannerChange ? "prior-scanner" : credentialScannerFingerprint() };
  const store = ingestPlanStore(); t.after(() => store.db.close());
  store.put("fixture:local.txt"); store.put("fixture:online.txt");
  const receipts = [];
  const options = {
    withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
    ingestLib: async () => ({ ...ingest, walk: (path, opts) => ingest.walk(path, { ...opts, cloudMetadata }),
      loadState: () => structuredClone(state), saveState: (_path, next) => Object.assign(state, structuredClone(next)) }),
    resolveBaseUrl: async () => "https://fixture.invalid", resolveAdminKey: () => "fixture-unused",
    postSourceReceipt: async (_base, _key, body) => { receipts.push(body); },
    listStoredSourceFamilies: async () => { inventories++; return store.uids(); },
    removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime",
    reportBacklog: async () => {}, sendBatches: async ({ groups, state, onResult, saveState, statePath }) => {
      assert.equal(scannerChange, true, "unchanged fixtures need no send");
      let updated = 0;
      for (const group of groups) for (const item of group) {
        state.done[item.familyPlan.stateKey] = item.hash;
        onResult(item, { status: "updated" }); updated++;
      }
      saveState(statePath, state);
      return { created: 0, updated, unchanged: 0, refused: 0, failed: 0 };
    },
  };
  const run = () => cmdIngestLocal({ brain: { domain: "fixture.invalid" } }, manifestPath,
    { path: source, source: "fixture" }, options);
  const result = await run();
  assert.ok(metadataCalls > 0 && inventories === 1, "metadata and a nonempty stored-family inventory were reached");
  assert.equal(store.uids().length, 2);
  assert.equal(store.calls.apply, 0);
  assert.equal(state.done["online.txt"], hash);
  assert.equal(result.docs_refused, 0);
  assert.equal(result.waiting_for_cloud, 1);
  assert.equal(result.complete, false);
  const receipt = receipts.at(-1);
  assert.equal(receipt.docs_failed, 0);
  assert.equal(receipt.docs_refused, 0);
  assert.equal(receipt.complete_sweep, false);
  assert.equal(receipt.walk_complete, false);
  assert.equal(state.cloud_waiting.files, 1);
  if (scannerChange) assert.equal(state.credential_scanner_fingerprint, "prior-scanner");
  assert.equal(describeLoadResult(result).partial, true);
  assert.doesNotMatch(logs.join("\n"), /online\.txt|file\(s\) not indexed|refused|failed/i);
  online = false;
  const resumed = await run();
  assert.equal(scannerChange ? resumed.updated : resumed.unchanged, 2);
  assert.equal(state.credential_scanner_fingerprint, credentialScannerFingerprint());
  assert.equal(resumed.waiting_for_cloud, 0);
  assert.equal(receipts.at(-1).complete_sweep, true);
  assert.equal(state.cloud_waiting.files, 0);
});

test("waiting survives the Worker receipt, inventory, help evidence and answer coverage", async t => {
  const store = ingestPlanStore(); t.after(() => store.db.close());
  const env = { ...store.env, ADMIN_KEY: "fixture-receipt-key", SESSION_SIGNING_KEY: "synthetic-cloud-proof" };
  const post = body => worker.fetch(new Request("https://fixture.invalid/api/admin/brain/source-receipt", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": env.ADMIN_KEY },
    body: JSON.stringify({ source: "fixture", kind: "upload", status: "ready", lane: "manual",
      started_at: NOW, completed_at: NOW, files_seen: 1, docs_added: 1, docs_updated: 0,
      docs_unchanged: 0, docs_refused: 0, docs_failed: 0, ...body }),
  }), env, { waitUntil() {} });
  const response = await post({ run_id: "waiting", complete_sweep: false, walk_complete: false,
    refusal_reason: "local_cloud_waiting_v1:2:0:0:0" });
  assert.equal(response.status, 200, "the production Worker receipt route accepted the measured run");
  const now = Date.parse(NOW);
  const inventory = (await sourceInventory(env, { now })).rows.find(row => row.name === "fixture");
  assert.equal(inventory.receipt.latest_run.docs_refused, 0);
  assert.equal(inventory.receipt.latest_run.outcome, "partial");
  assert.equal(inventory.receipt.latest_run.cloud_waiting.files, 2);
  const freshness = await freshnessReport(env, { now });
  assert.equal(freshness.sources[0].cloud_waiting.files, 2);
  const evidence = buildHelpEvidence({ sources: freshness.sources }, now);
  assert.match(evidence, /Source 1 cloud waiting: files: 2; folders: 0/u);
  assert.equal(validHelpEvidence(evidence), true, "the actual help transport accepts the aggregate grammar");
  const coverage = await coverageGapReport(env, { now, allowedSources: ["fixture"] });
  assert.equal(coverage.unavailable, false);
  assert.equal(coverage.gaps.filter(gap => gap.source === "fixture" && gap.type === "history_unproven").length, 1,
    "cloud waiting uses one kind coverage line rather than duplicating generic history copy");
  assert.ok(coverage.gaps.some(gap => gap.source === "fixture" && /still in the cloud/u.test(gap.detail)),
    "waiting evidence reaches data-based answer scoring");
  const approvedDocs = ["one", "two", "three"].map(ref => ({ ref, source: "fixture", ts: NOW,
    date_reliable: true, text_reliable: true, text_source: "native", snippet: "Synthetic approved evidence.",
    lineage: { status: "known", family_tokens: [`synthetic-${ref}`] },
  }));
  assert.equal(computeAnswerConfidence({ approvedDocs }).band, "High", "the complete-data control reaches High");
  const scored = computeAnswerConfidence({ gaps: coverage.gaps, approvedDocs });
  assert.ok(scored.percent < 90, "a declared cloud omission cannot retain a High answer score");
  const isolated = await coverageGapReport(env, { now, allowedSources: ["unrelated"] });
  assert.equal(isolated.gaps.some(gap => /still in the cloud/u.test(gap.detail)), false);
  assert.equal((await post({ run_id: "waiting-meta", complete_sweep: false, walk_complete: false,
    docs_added: 0, refusal_reason: "local_cloud_waiting_v1:0:1:1:0" })).status, 200);
  const uncertain = await coverageGapReport(env, { now, allowedSources: ["fixture"] });
  assert.ok(uncertain.gaps.some(gap => /not yet available to read/u.test(gap.detail)),
    "failed metadata cannot claim the provider definitely holds online-only bytes");
  assert.equal((await post({ run_id: "zlocal", complete_sweep: true, walk_complete: true })).status, 200);
  const refreshed = (await sourceInventory(env, { now })).rows[0];
  assert.equal(refreshed.receipt.latest_run.cloud_waiting, undefined);
});
