import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { spawnSync } from "node:child_process";
import { cmdIngest, driveConnectorConfig, PROVIDER_CONNECTOR_IDS } from "../brain.mjs";
import worker from "../worker/src/index.js";
import { splitOversized, MAX_DOC_CHARS } from "../ingest/envelope-batching.mjs";
import { createIngestRemovalReview, applyApprovedProvenanceFamily, removalDigest, requestIngestRemovalPlan } from "../operations/ingest-removal-plan.mjs";
import { buildDriveRemovalPlan, DriveRemovalReviewRequired } from "../operations/drive-removal-plan.mjs";
import { renderCliCommands } from "../operations/cli-guidance.mjs";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";
import { previewIngestRemovals, applyIngestRemovals } from "../worker/src/lib/ingest-removal-plan.js";

function fixture(count = 20, options = {}) {
  const store = ingestPlanStore();
  for (let index = 0; index < count; index++) store.put(`drive:item${index}`);
  const state = { version: 1, done: {}, skipped: {} };
  const manifest = { safety: { ocr: { enabled: false } } };
  let runtime = "runtime-one";
  let saves = 0;
  const review = createIngestRemovalReview({ state, saveState: () => { saves++; },
    source: "drive", manifest, manifestPath: "/fixture/manifest.json",
    base: "https://fixture.invalid", request: store.request, runtime: () => runtime, ...options });
  const plan = () => buildDriveRemovalPlan({ storedFamilies: store.uids(), vanishedCandidates: ["drive:item0"] });
  const stop = async () => {
    await assert.rejects(review.finish({ sourcePlan: plan() }), { code: "SAFETY_REVIEW_REQUIRED" });
    assert.deepEqual(state.ingest_removal_plan.targets, ["drive:item0"]);
    assert.ok(store.calls.preview > 0);
    return state.ingest_removal_plan.fingerprint;
  };
  return { store, state, manifest, review, stop, setRuntime: (next) => { runtime = next; }, saves: () => saves };
}

for (const lane of ["upload", "drive", "gmail", "imap", "calendar", ...PROVIDER_CONNECTOR_IDS, "quickbooks-desktop"]) {
  test(`the printed ${lane} command dispatches and applies only its exact approved plan`, async () => {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "printed-removal-")));
    const store = ingestPlanStore();
    const provider = PROVIDER_CONNECTOR_IDS.includes(lane) || lane === "quickbooks-desktop";
    const kind = provider ? (lane === "quickbooks-desktop" ? "quickbooks" : "upload") : lane;
    const source = lane === "quickbooks-desktop" ? "quickbooks_desktop" : "fixture_source";
    const manifestPath = join(directory, "fixture.manifest.json");
    const manifest = { client: { slug: "fixture" }, brain: { domain: "fixture.invalid" },
      safety: { private_path_prefixes: [] }, corpora: { google_drive: { root_folder_ids: ["fixture-root"] } } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    writeFileSync(join(directory, ".brain-admin-key"), randomBytes(32).toString("hex"), { mode: 0o600 });
    const checkpoint = { cursor: "fixture-cursor" };
    let state = { version: 1, done: {}, skipped: {}, ...(provider ? {
      ingest_provider: lane, ingest_provider_checkpoint: removalDigest(checkpoint),
    } : {}) };
    const statePath = join(directory, `.brain-ingest-${source}.json`);
    const saveState = () => writeFileSync(statePath, JSON.stringify(state));
    const review = createIngestRemovalReview({ state, saveState, source, kind, manifest, manifestPath,
      base: "https://fixture.invalid", request: store.request, runtime: () => "fixture-runtime",
      policy: () => kind === "drive" ? driveConnectorConfig(manifest, manifestPath) : null });
    try {
      store.put(`${source}:removed`); store.put(`${source}:retained`); store.put("other:retained");
      const sourcePlan = buildDriveRemovalPlan({ storedFamilies: [`${source}:removed`, `${source}:retained`], vanishedCandidates: [`${source}:removed`] });
      let output;
      await assert.rejects(review.finish({ sourcePlan }), error => { output = renderCliCommands(error.message); return error.code === "SAFETY_REVIEW_REQUIRED"; });
      assert.deepEqual(state.ingest_removal_plan.targets, [`${source}:removed`]);
      const command = output.split("Review this plan, then run: ")[1];
      const prefix = renderCliCommands("brain ingest <manifest>");
      assert.ok(command.startsWith(prefix + " "));
      const { values: flags } = parseArgs({ args: command.slice(prefix.length + 1).split(" "), options: {
        from: { type: "string" }, source: { type: "string" }, "apply-removals": { type: "string" }, "approve-removals": { type: "string" },
      } });
      assert.equal(flags.from, provider ? lane : kind === "upload" ? undefined : kind);
      assert.equal(flags.source, source);
      let leases = 0; let checkpointReads = 0;
      const applied = await cmdIngest(manifestPath, { flags,
        withBrainLifecycleLock: async (_input, task) => task({ assertOwned() {} }),
        desktopBindingLockHeld: lane === "quickbooks-desktop",
        withSourceIngestLock: async (_input, task) => { leases++; return task({ assertOwned() {} }); },
        ingestLib: async () => ({ loadState: path => JSON.parse(readFileSync(path)), saveState: (path, value) => writeFileSync(path, JSON.stringify(value)) }),
        resolveBaseUrl: async () => "https://fixture.invalid",
        removalPlanRequest: store.request, removalPlanRuntime: () => "fixture-runtime",
        oauth: { loadProviderSyncState: async () => { checkpointReads++; return checkpoint; } },
        bindingStore: { read: async () => { checkpointReads++; return checkpoint; } },
      });
      assert.equal(applied.removed, 1);
      assert.equal(applied.cursor_advanced, false);
      assert.ok(leases > 0);
      assert.equal(checkpointReads, provider ? 1 : 0);
      assert.deepEqual(store.uids(), [`${source}:retained`, "other:retained"].sort());
      assert.equal(JSON.parse(readFileSync(statePath)).ingest_removal_plan, undefined);
    } finally { store.db.close(); rmSync(directory, { recursive: true, force: true }); }
  });
}

test("the review command names an exact plan without disclosing target identities", async () => {
  const f = fixture();
  try {
    let stopped;
    try { await f.stop(); } catch (error) { throw error; }
    const fingerprint = f.state.ingest_removal_plan.fingerprint;
    try { await f.review.finish({ sourcePlan: f.state.ingest_removal_plan.sourcePlan }); }
    catch (error) { stopped = error; }
    assert.ok(renderCliCommands(stopped.message).includes(renderCliCommands(
      `brain ingest <manifest> --source drive --apply-removals ${fingerprint}`,
    )));
    assert.deepEqual(stopped.removal_review, {
      source: "drive",
      kind: "upload",
      stored_documents_to_remove: 1,
      source_removals: 1,
      replacement_family_reviews: 0,
      source_cleanup_percentage: 5,
      source_stored_documents: 20,
      reasons: { source_deleted: 1, source_policy: 0, intentional_skip: 0 },
      removal_causes: { explicit_deletion: 0, window_exit: 0, scope_or_filter_change: 0,
        blank_or_quality: 0, permission_or_visibility: 0, unknown: 1 },
      approval_fingerprint: null,
      fingerprint,
    }, "the real stopped ingest carries only aggregate review facts needed by unattended diagnostics");
    assert.doesNotMatch(stopped.message, /item0|\/fixture\/|fixture\.invalid/);
    assert.ok(f.saves() >= 2);
    await f.review.apply(fingerprint);
    assert.equal(f.store.calls.apply, 1);
    assert.equal(f.store.uids().includes("drive:item0"), false);
  } finally { f.store.db.close(); }
});

for (const drift of ["fingerprint", "state", "policy", "runtime", "inventory", "worker-runtime"]) {
  test(`${drift} drift refuses a nonempty plan; a fresh matching plan applies`, async () => {
    const f = fixture();
    try {
      const fingerprint = await f.stop();
      if (drift === "state") f.state.done.other = "changed";
      if (drift === "policy") f.manifest.safety.ocr.enabled = true;
      if (drift === "runtime") f.setRuntime("runtime-two");
      if (drift === "inventory") f.store.put("drive:item1", {}, "new-revision");
      if (drift === "worker-runtime") f.store.env.INGEST_VERSION.id = "fixture-runtime-two";
      await assert.rejects(f.review.apply(drift === "fingerprint" ? "f".repeat(64) : fingerprint));
      assert.equal(f.store.calls.apply, 0);
      assert.ok(f.store.uids().includes("drive:item0"));
      const fresh = await f.stop();
      await f.review.apply(fresh);
      assert.equal(f.store.calls.apply, 1);
      assert.equal(f.store.uids().includes("drive:item0"), false);
    } finally { f.store.db.close(); }
  });
}

test("the original over-ten-percent refusal remains an additional gate", async () => {
  const f = fixture(2);
  try {
    const fingerprint = await f.stop();
    assert.equal(f.state.ingest_removal_plan.sourcePlan.tooLarge, true);
    await assert.rejects(f.review.apply(fingerprint), { code: "SAFETY_REVIEW_REQUIRED" });
    assert.equal(f.store.calls.apply, 0);
    await f.review.apply(fingerprint, f.state.ingest_removal_plan.sourcePlan.fingerprint);
    assert.equal(f.store.calls.apply, 1);
  } finally { f.store.db.close(); }
});

test("approval prints the source ratio and aggregate reasons before any removal", async () => {
  const f = fixture(101);
  try {
    const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(), intentionalCandidates: f.store.uids() });
    await assert.rejects(f.review.finish({ sourcePlan }), error => {
      assert.match(error.message, /would remove 101 of 101 stored documents \(100\.0%\)/);
      assert.match(error.message, /Aggregate reasons: source policy 0; source removal 0; intentional skip 101/);
      return error.code === "SAFETY_REVIEW_REQUIRED";
    });
    assert.equal(f.state.ingest_removal_plan.targets.length, 101);
    assert.ok(f.store.calls.preview > 0);
    assert.equal(f.store.calls.apply, 0);
    await f.review.apply(f.state.ingest_removal_plan.fingerprint, sourcePlan.fingerprint);
    assert.equal(f.store.uids().length, 0);
  } finally { f.store.db.close(); }
});

test("a writer between preflight and DELETE is fenced inside the transaction", async () => {
  const store = ingestPlanStore();
  try {
    store.put("gmail:original");
    const families = [{ base_doc_uid: "gmail:original", keep_doc_uids: [] }];
    const plan = await previewIngestRemovals(store.env, { families });
    assert.deepEqual(plan.targets, ["gmail:original"]);
    let reached = 0;
    store.beforeBatch(() => { reached++; store.put("gmail:concurrent"); });
    await assert.rejects(applyIngestRemovals(store.env, plan), /malformed JSON/);
    assert.equal(reached, 1);
    assert.ok(store.uids().includes("gmail:original"));
    store.beforeBatch(null);
    const fresh = await previewIngestRemovals(store.env, { families });
    const receipt = await applyIngestRemovals(store.env, fresh);
    assert.equal(receipt.documents, 1);
    assert.deepEqual(store.uids(), ["gmail:concurrent"]);
  } finally { store.db.close(); }
});

test("deferred replacement families survive restart and remove only obsolete members", async () => {
  const f = fixture();
  try {
    f.store.put("message:old", { family_of: "drive:export" });
    f.store.put("message:current", { family_of: "drive:export" });
    f.state.done.export = "accepted";
    f.review.remember([{ stateKey: "export", hash: "accepted", base_doc_uid: "drive:export",
      keep_doc_uids: ["message:current"], family_kind: "declared" }]);
    await assert.rejects(f.review.finish(), { code: "SAFETY_REVIEW_REQUIRED" });
    assert.deepEqual(f.state.ingest_removal_plan.targets, ["message:old"]);
    const reloadedState = JSON.parse(JSON.stringify(f.state));
    const reloaded = createIngestRemovalReview({ state: reloadedState, saveState() {},
      source: "drive", manifest: f.manifest, manifestPath: "/fixture/manifest.json",
      base: "https://fixture.invalid", request: f.store.request, runtime: () => "runtime-one" });
    await reloaded.apply(reloadedState.ingest_removal_plan.fingerprint);
    assert.ok(f.store.uids().includes("message:current"));
    assert.equal(f.store.uids().includes("message:old"), false);
  } finally { f.store.db.close(); }
});

test("zero-removal replacement commits without a decision and makes no delete call", async () => {
  const f = fixture();
  try {
    f.state.done.item0 = "accepted";
    f.review.remember([{ stateKey: "item0", hash: "accepted", base_doc_uid: "drive:item0",
      keep_doc_uids: ["drive:item0"], family_kind: "structural" }]);
    await f.review.finish();
    assert.ok(f.store.calls.preview > 0);
    assert.equal(f.store.calls.apply, 0);
    assert.equal(f.state.ingest_removal_plan, undefined);
    assert.equal(f.store.uids().length, 20);
  } finally { f.store.db.close(); }
});

test("the authenticated route previews without mutation, refuses drift, and honors the upgrade pause", async () => {
  const store = ingestPlanStore();
  const key = randomBytes(32).toString("hex");
  store.env.ADMIN_KEY = key;
  const route = (body, authorized = true) => worker.fetch(new Request("https://fixture.invalid/api/admin/brain/ingest-removal-plan", {
    method: "POST", headers: { "Content-Type": "application/json", ...(authorized ? { "X-Admin-Key": key } : {}) },
    body: JSON.stringify(body),
  }), store.env, { waitUntil() {} });
  try {
    store.put("drive:original");
    const families = [{ base_doc_uid: "drive:original", keep_doc_uids: [] }];
    assert.equal((await route({ action: "preview", families }, false)).status, 401);
    const response = await route({ action: "preview", families });
    assert.equal(response.status, 200);
    const plan = await response.json();
    assert.deepEqual(plan.targets, ["drive:original"]);
    assert.equal(store.calls.batches, 0);
    store.env.VECTOR_DRAIN_MODE = "paused-for-upgrade";
    assert.equal((await route({ action: "apply", targets: plan.targets, marker: plan.marker })).status, 503);
    assert.ok(store.uids().includes("drive:original"));
    delete store.env.VECTOR_DRAIN_MODE;
    store.put("drive:neighbor");
    assert.equal((await route({ action: "apply", targets: plan.targets, marker: plan.marker })).status, 409);
    const fresh = await (await route({ action: "preview", families })).json();
    assert.equal((await route({ action: "apply", targets: fresh.targets, marker: fresh.marker })).status, 200);
    assert.deepEqual(store.uids(), ["drive:neighbor"]);
  } finally { store.db.close(); }
});

test("multiple bounded groups delete only their named targets and read back the final generation", async () => {
  const f = fixture(120);
  try {
    const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(),
      vanishedCandidates: f.store.uids().slice(0, 101) });
    await assert.rejects(f.review.finish({ sourcePlan }), { code: "SAFETY_REVIEW_REQUIRED" });
    const plan = f.state.ingest_removal_plan;
    assert.equal(plan.targets.length, 101);
    const kept = f.store.uids().filter((uid) => !plan.targets.includes(uid));
    await assert.rejects(f.review.apply(plan.fingerprint), { code: "SAFETY_REVIEW_REQUIRED" });
    assert.equal(f.store.calls.apply, 0);
    await f.review.apply(plan.fingerprint, sourcePlan.fingerprint);
    assert.equal(f.store.calls.apply, 3);
    assert.deepEqual(f.store.uids(), kept);
  } finally { f.store.db.close(); }
});


test("an expired source observation refuses its nonempty plan and a fresh observation applies", async () => {
  const anchor = Date.parse("2026-10-07T00:00:00.000Z");
  let now = anchor;
  const f = fixture(20, { now: () => now });
  try {
    const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(), vanishedCandidates: ["drive:item0"] });
    const expiresAt = new Date(anchor + 24 * 60 * 60 * 1000).toISOString();
    await assert.rejects(f.review.finish({ sourcePlan, expiresAt }), { code: "SAFETY_REVIEW_REQUIRED" });
    assert.deepEqual(f.state.ingest_removal_plan.targets, ["drive:item0"]);
    now = Date.parse(expiresAt);
    await assert.rejects(f.review.apply(f.state.ingest_removal_plan.fingerprint), /observation expired/);
    assert.equal(f.store.calls.apply, 0);
    await f.stop();
    await f.review.apply(f.state.ingest_removal_plan.fingerprint);
    assert.equal(f.store.calls.apply, 1);
  } finally { f.store.db.close(); }
});

test("equal generation counters from diverged restore histories are not interchangeable", async () => {
  const f = fixture();
  try {
    const fingerprint = await f.stop();
    f.store.db.exec("UPDATE ingest_removal_generation SET nonce = lower(hex(randomblob(16))) WHERE id = 1");
    await assert.rejects(f.review.apply(fingerprint), /changed/);
    assert.equal(f.store.calls.apply, 0);
    assert.ok(f.store.uids().includes("drive:item0"));
    await f.review.apply(await f.stop());
    assert.equal(f.store.calls.apply, 1);
  } finally { f.store.db.close(); }
});


test("a lost successful apply response preserves the checkpoint and cannot replay its old approval", async () => {
  const f = fixture();
  try {
    const fingerprint = await f.stop();
    let lost = false;
    const review = createIngestRemovalReview({ state: f.state, saveState() {}, source: "drive",
      manifest: f.manifest, manifestPath: "/fixture/manifest.json", base: "https://fixture.invalid",
      runtime: () => "runtime-one", request: async (input) => {
        const result = await f.store.request(input);
        if (input.body.action === "apply") { lost = true; throw new Error("fixture lost response"); }
        return result;
      } });
    await assert.rejects(review.apply(fingerprint), /lost response/);
    assert.equal(lost, true);
    assert.equal(f.store.calls.apply, 1);
    assert.equal(f.state.ingest_removal_plan.fingerprint, fingerprint);
    await assert.rejects(f.review.apply(fingerprint), /changed/);
    assert.equal(f.store.calls.apply, 1);
    await f.review.finish({ sourcePlan: buildDriveRemovalPlan({ storedFamilies: f.store.uids(), vanishedCandidates: ["drive:item0"] }) });
    assert.equal(f.state.ingest_removal_plan, undefined);
    assert.equal(f.store.uids().length, 19);
  } finally { f.store.db.close(); }
});


test("runtime binding works in a packed installation without a lockfile and covers root modules", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "removal-runtime-")));
  try {
    for (const folder of ["operations", "connectors", "ingest", "worker/src/lib"]) mkdirSync(join(root, folder), { recursive: true });
    for (const path of ["operations/ingest-removal-plan.mjs", "operations/drive-removal-plan.mjs",
      "operations/removal-causes.mjs", "operations/load-removal-review.mjs",
      "operations/cli-guidance.mjs", "operations/source-family-inventory-retry.mjs", "operations/command-display.mjs",
      "connectors/google-connect-client.mjs", "connectors/google-auth.mjs",
      "operations/installer-session.mjs", "operations/desktop-browser.mjs", "operations/local-check.mjs",
      "worker/src/lib/help-provider-diagnostics.js", "worker/src/lib/help-provider-codes.js",
      "operations/current-user-file.mjs", "operations/windows-dpapi-session.mjs", "operations/windows-dpapi-signed.mjs",
      "worker/src/lib/stored-family-identity.js", "worker/src/lib/secret-scan.js"]) {
      const bytes = readFileSync(new URL(`../${path}`, import.meta.url));
      writeFileSync(join(root, path), bytes);
      console.log(`copied-runtime-source ${path} sha256=${createHash("sha256").update(bytes).digest("hex")}`);
    }
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", dependencies: {},
      files: ["brain.mjs", "support-recovery.mjs", "operations/", "connectors/", "ingest/", "worker/src/"] }));
    writeFileSync(join(root, "brain.mjs"), "// synthetic dispatcher\n");
    const helper = join(root, "support-recovery.mjs");
    writeFileSync(helper, "// first helper revision\n");
    const { ingestRemovalRuntime } = await import(pathToFileURL(join(root, "operations/ingest-removal-plan.mjs")));
    let first;
    assert.doesNotThrow(() => { first = ingestRemovalRuntime(); }, "npm omits package-lock.json from the published artifact");
    writeFileSync(helper, "// second helper revision\n");
    assert.notEqual(ingestRemovalRuntime(), first, "a root runtime module change must invalidate approval");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("legacy family previews remain read-only and bare confirmation has no deletion authority", async () => {
  const store = ingestPlanStore();
  const key = randomBytes(32).toString("hex");
  store.env.ADMIN_KEY = key;
  let requests = 0;
  const route = body => {
    requests++;
    return worker.fetch(new Request("https://fixture.invalid/api/admin/brain/forget", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Admin-Key": key }, body: JSON.stringify(body),
    }), store.env, { waitUntil() {} });
  };
  try {
    store.put("drive:old");
    const families = [{ base_doc_uid: "drive:old", keep_doc_uids: [] }];
    const preview = await route({ families });
    assert.equal(preview.status, 200);
    assert.deepEqual((await preview.json()).targets, ["drive:old"]);
    assert.equal(store.calls.batches, 0);
    for (const extra of [{}, { authorization: "provenance-repair" }, { approvalId: "a".repeat(64) }]) {
      const response = await route({ families, confirm: true, ...extra });
      assert.equal(response.status, 409);
      const refusal = await response.json();
      assert.equal(refusal.code, "INGEST_REMOVAL_PLAN_REQUIRED");
      assert.match(refusal.error, /update.*CLI/i);
      assert.equal(store.calls.batches, 0);
      assert.deepEqual(store.uids(), ["drive:old"]);
    }
    assert.equal(requests, 4, "authenticated route and nonempty preview were reached");
    const explicitForget = await route({ doc_uids: ["drive:old"], confirm: true });
    assert.equal(explicitForget.status, 200);
    assert.equal((await explicitForget.json()).documents, 1);
    assert.deepEqual(store.uids(), []);
  } finally { store.db.close(); }
});

test("separately approved provenance cleanup fences exact structural targets and retains replacements", async () => {
  const store = ingestPlanStore();
  try {
    store.put("upload:original");
    store.put("upload:original#part1of2", { part: 1, part_count: 2, part_of: "original" });
    store.put("upload:original#part2of2", { part: 2, part_count: 2, part_of: "original" });
    const families = [{ base_doc_uid: "upload:original", keep_doc_uids: ["upload:original#part1of2", "upload:original#part2of2"] }];
    const input = { families, request: store.request, assertOwned() {} };
    await assert.rejects(applyApprovedProvenanceFamily(input), /separately approved/);
    assert.equal(store.calls.preview, 0);
    let reached = 0;
    await assert.rejects(applyApprovedProvenanceFamily({ ...input, approvalId: "a".repeat(64), request: async input => {
      const result = await store.request(input);
      if (input.body.action === "preview") {
        assert.deepEqual(result.targets, ["upload:original"]);
        reached++;
        store.put("upload:neighbor");
      }
      return result;
    } }), /changed/);
    assert.equal(reached, 1);
    assert.equal(store.calls.batches, 0);
    assert.ok(store.uids().includes("upload:original"));
    assert.equal(await applyApprovedProvenanceFamily({ ...input, approvalId: "a".repeat(64) }), 1);
    assert.deepEqual(store.uids(), ["upload:neighbor", "upload:original#part1of2", "upload:original#part2of2"]);
    assert.equal(store.calls.batches, 1);
  } finally { store.db.close(); }
});

test("approved structural Drive cleanup runs the aggregate guard before exact deletion", async () => {
  const store = ingestPlanStore();
  try {
    store.put("drive:original");
    store.put("drive:original#part1of2", { part: 1, part_count: 2, part_of: "original" });
    store.put("drive:original#part2of2", { part: 2, part_count: 2, part_of: "original" });
    store.put("drive:neighbor");
    const families = [{ base_doc_uid: "drive:original",
      keep_doc_uids: ["drive:original#part1of2", "drive:original#part2of2"] }];
    const sourcePlan = buildDriveRemovalPlan({
      storedFamilies: ["drive:original", "drive:neighbor"],
      intentionalCandidates: ["drive:original"],
    });
    assert.equal(sourcePlan.total, 1);
    assert.equal(sourcePlan.tooLarge, true);
    let previews = 0;
    const input = { families, approvalId: "a".repeat(64), request: async input => {
      const result = await store.request(input);
      if (input.body.action === "preview" && !input.body.marker) {
        previews++;
        assert.deepEqual(result.targets, ["drive:original"]);
      }
      return result;
    } };
    for (const approval of [undefined, "f".repeat(64)]) {
      const before = previews;
      await assert.rejects(applyApprovedProvenanceFamily({
        ...input, sourcePlan, sourceApproval: approval,
      }), { code: "SAFETY_REVIEW_REQUIRED" });
      assert.equal(previews, before + 1, "the nonempty exact inventory must reach the guard");
      assert.equal(store.calls.apply, 0);
      assert.ok(store.uids().includes("drive:original"));
    }
    // Omitting or substituting the aggregate plan cannot bypass its gate.
    for (const aggregate of [null, buildDriveRemovalPlan({
      storedFamilies: ["drive:original", "drive:neighbor"],
      intentionalCandidates: ["drive:neighbor"],
    })]) {
      const before = previews;
      await assert.rejects(applyApprovedProvenanceFamily({
        ...input, sourcePlan: aggregate, sourceApproval: aggregate?.fingerprint,
      }), { code: "SAFETY_REVIEW_REQUIRED" });
      assert.equal(previews, before + 1);
      assert.equal(store.calls.apply, 0);
    }
    const actions = [];
    assert.equal(await applyApprovedProvenanceFamily({
      ...input, sourcePlan, sourceApproval: sourcePlan.fingerprint,
      request: async input => {
        actions.push(input.body.action);
        return store.request(input);
      },
    }), 1);
    assert.deepEqual(actions, ["preview", "apply", "preview"]);
    assert.equal(store.calls.apply, 1);
    assert.deepEqual(store.uids(), ["drive:neighbor", "drive:original#part1of2", "drive:original#part2of2"]);
  } finally { store.db.close(); }
});


for (const collision of [false, true]) {
  test(`structural cleanup preserves independent originals, collision=${collision}`, async () => {
    const store = ingestPlanStore();
    try {
      const base = "upload:records/original.txt";
      const independent = collision ? `${base}#partner.txt` : `${base}.other.txt`;
      store.put(base);
      for (let part = 1; part <= 2; part++) {
        store.put(`${base}#part${part}of2`, { part, part_count: 2, part_of: "records/original.txt" });
      }
      store.put(independent);
      const families = [{ base_doc_uid: base, keep_doc_uids: [base], family_kind: "structural" }];
      const observed = await previewIngestRemovals(store.env, { families });
      assert.equal(observed.targets.length >= 2, true, "nonempty obsolete family reached the decision");
      assert.deepEqual(observed.targets, [`${base}#part1of2`, `${base}#part2of2`]);
      assert.equal(observed.excluded_documents, collision ? 1 : 0);
      const result = await applyIngestRemovals(store.env, observed);
      assert.equal(result.documents, 2);
      assert.equal(store.calls.batches, 1);
      assert.deepEqual(store.uids(), [base, independent].sort());
    } finally { store.db.close(); }
  });
}

test("structural membership requires exact part syntax and provenance; inconsistent keep refuses", async () => {
  const store = ingestPlanStore();
  try {
    const base = "upload:records/original.txt";
    store.put(base);
    const rejected = [
      ["#partner.txt", { part_of: "records/original.txt" }],
      ["#part01of2", { part_of: "records/original.txt" }],
      ["#part0of2", { part_of: "records/original.txt" }],
      ["#part3of2", { part_of: "records/original.txt" }],
      ["#part1of2.txt", { part_of: "records/original.txt" }],
      ["#part1of2\n", { part_of: "records/original.txt" }],
      ["#part1of2", {}],
      ["#part2of2", { part_of: "records/neighbor.txt" }],
      ["#part1of3", { part_of: "records/original.txt ", part: 1 }],
      ["#part2of3", { part_of: "records/original.txt", part: 1 }],
    ];
    for (const [suffix, meta] of rejected) store.put(base + suffix, meta);
    const valid = `${base}#part3of3`;
    store.put(valid, { part: 3, part_count: 3, part_of: base });
    const family = { base_doc_uid: base, keep_doc_uids: [base], family_kind: "structural" };
    const observed = await previewIngestRemovals(store.env, { families: [family] });
    assert.deepEqual(observed.targets, [valid], "a verified obsolete part reaches the plan");
    assert.equal(observed.excluded_documents, rejected.length);
    await assert.rejects(previewIngestRemovals(store.env, { families: [{ ...family,
      keep_doc_uids: [base, `${base}#part1of2`] }] }), /keep.*belong/);
    assert.equal(store.calls.batches, 0, "inconsistent keep stops before writes");
    await applyIngestRemovals(store.env, observed);
    assert.equal(store.calls.batches, 1);
    assert.equal(store.uids().includes(valid), false);
    assert.ok(rejected.every(([suffix]) => store.uids().includes(base + suffix)));
  } finally { store.db.close(); }
});


test("the exact character ceiling never creates a one-part split", () => {
  for (const content of ["x".repeat(MAX_DOC_CHARS), "x".repeat(MAX_DOC_CHARS - 1) + "é"]) {
    assert.equal(content.length, MAX_DOC_CHARS, "the split decision reaches the exact ceiling");
    const envelope = { source_type: "upload", source_id: "records/limit.txt", content };
    const result = splitOversized(envelope);
    assert.equal(result.length, 1);
    assert.equal(result[0].source_id, envelope.source_id, "no synthetic one-part identity");
    assert.equal(result[0].metadata.part_of, undefined);
    assert.equal(result[0].content, content);
    const oversized = splitOversized({ ...envelope, content: content + "x" });
    assert.equal(oversized.length, 2, "the above-ceiling control still splits");
    assert.deepEqual(oversized.map(part => part.metadata.part_count), [2, 2]);
    assert.equal(oversized.map(part => part.content).join(""), content + "x");
  }
});

test("an existing one-part split is reviewable while an unrelated one-part identity is preserved", async () => {
  const store = ingestPlanStore();
  try {
    const base = "upload:records/legacy.txt";
    const legacy = `${base}#part1of1`;
    store.put(base);
    store.put(legacy, { part_of: "records/legacy.txt", part: 1, part_count: 1 });
    const families = [{ base_doc_uid: base, keep_doc_uids: [base], family_kind: "structural" }];
    const observed = await store.request({ body: { action: "preview", families } });
    assert.equal(store.calls.preview, 1, "the authenticated review decision was reached");
    assert.deepEqual(observed.targets, [legacy]);
    assert.equal(observed.excluded_documents, 0);
    const result = await applyIngestRemovals(store.env, observed);
    assert.equal(result.documents, 1);
    assert.equal(store.calls.batches, 1);
    assert.deepEqual(store.uids(), [base]);
    store.put(legacy, { part_of: "records/independent.txt", part: 1, part_count: 1 });
    const excluded = await store.request({ body: { action: "preview", families } });
    assert.equal(store.calls.preview, 2);
    assert.deepEqual(excluded.targets, []);
    assert.equal(excluded.excluded_documents, 1);
    assert.deepEqual(store.uids(), [base, legacy]);
  } finally { store.db.close(); }
});

test("excluded-family warning offers safe next steps through the native command renderer", async () => {
  const store = ingestPlanStore();
  const warnings = [];
  const previous = console.warn;
  console.warn = text => warnings.push(text);
  try {
    const base = "upload:records/overlap.txt";
    store.put(base);
    store.put(`${base}#partner.txt`);
    const state = { done: { original: "accepted" }, skipped: {} };
    const review = createIngestRemovalReview({ state, saveState: () => {}, source: "upload",
      manifest: {}, manifestPath: "/fixture/manifest.json", base: "https://fixture.invalid",
      request: store.request, runtime: () => "fixture-runtime" });
    review.remember([{ base_doc_uid: base, keep_doc_uids: [base], family_kind: "structural",
      stateKey: "original", hash: "accepted" }]);
    await review.finish();
    assert.equal(store.calls.preview, 1, "the real exclusion decision was reached");
    assert.equal(store.calls.apply, 0);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /preserved 1 stored document/);
    assert.match(warnings[0], /Nothing was lost/);
    assert.match(warnings[0], /review.*support.*retry/i);
    assert.ok(warnings[0].includes(renderCliCommands("brain support --explain SAFETY_REVIEW_REQUIRED")));
    assert.doesNotMatch(warnings[0], /records\/|partner|result_family|fixture\.invalid/);
  } finally { console.warn = previous; store.db.close(); }
});

function unverifyStoredBinding(store, uid) {
  store.db.exec("INSERT INTO source_original_id_key_state (tenant_id, signing_salt) VALUES ('primary', lower(hex(randomblob(32))))");
  store.db.prepare("UPDATE documents SET document_revision_id='rev-v1:' || lower(hex(randomblob(32))), source_original_binding_hash=? WHERE doc_uid=?")
    .run("sha256:" + "ab".repeat(32), uid);
}

test("0.4.10 removal markers recover for legacy rows but cannot approve unverifiable stored rows", async () => {
  for (const unverifiable of [false, true]) {
    const f = fixture();
    try {
      // The old checkpoint has no saved exact plan. Its retry marker alone
      // cannot establish membership of a row with a broken stored binding.
      f.state.done["drive:item0"] = "old-version";
      f.state.removed = { "drive:item0": "2026-09-01T00:00:00.000Z" };
      if (unverifiable) unverifyStoredBinding(f.store, "drive:item0");
      const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(), vanishedCandidates: Object.keys(f.state.removed) });
      assert.equal(sourcePlan.total, 1);
      for (let attempt = 0; attempt < (unverifiable ? 2 : 1); attempt++) {
        await assert.rejects(f.review.finish({ sourcePlan }), error => {
          assert.equal(error.code, "SAFETY_REVIEW_REQUIRED");
          if (unverifiable) {
            assert.match(error.message, /could not be verified, so they were kept/);
            assert.ok(renderCliCommands(error.message).includes(renderCliCommands("brain support --explain SAFETY_REVIEW_REQUIRED")));
            assert.doesNotMatch(error.message, /--apply-removals/);
          }
          return true;
        });
      }
      assert.equal(f.store.calls.preview, unverifiable ? 4 : 1);
      assert.equal(f.store.calls.apply, 0);
      if (unverifiable) {
        assert.equal(f.state.ingest_removal_plan, undefined);
        assert.ok(f.store.uids().includes("drive:item0"));
        assert.equal(f.state.removed["drive:item0"], "2026-09-01T00:00:00.000Z");
        await assert.rejects(f.review.apply("a".repeat(64)), /No matching saved removal plan/);
      } else {
        assert.deepEqual(f.state.ingest_removal_plan.targets, ["drive:item0"]);
        await f.review.apply(f.state.ingest_removal_plan.fingerprint);
        assert.equal(f.store.uids().includes("drive:item0"), false);
        assert.deepEqual(f.state.removed, {});
      }
    } finally { f.store.db.close(); }
  }
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), "removal-support-")));
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("../brain.mjs", import.meta.url)),
      "support", "--explain", "SAFETY_REVIEW_REQUIRED"], {
      encoding: "utf8", timeout: 30000,
      env: { HOME: home, USERPROFILE: home, BRAIN_NO_WRANGLER_LOGIN: "1", NO_COLOR: "1" },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Ask the technician to review the plan/);
    assert.doesNotMatch(result.stdout, /--apply-removals|--target/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an excluded source target refuses before an empty preview can commit progress", async () => {
  const f = fixture();
  try {
    unverifyStoredBinding(f.store, "drive:item0");
    const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(), vanishedCandidates: ["drive:item0"] });
    assert.equal(sourcePlan.total, 1, "nonempty source decision reached");
    await assert.rejects(f.review.finish({ sourcePlan }), (error) =>
      error instanceof DriveRemovalReviewRequired && error.code === "SAFETY_REVIEW_REQUIRED");
    assert.equal(f.store.calls.preview, 2, "combined and source-only previews reached");
    assert.equal(f.state.ingest_removal_plan, undefined);
    assert.equal(f.store.calls.apply, 0);
    assert.ok(f.store.uids().includes("drive:item0"));
    // With the unverifiable row resolved, the same review can complete.
    f.store.db.prepare("DELETE FROM documents WHERE doc_uid=?").run("drive:item0");
    await f.review.finish({ sourcePlan });
    assert.equal(f.store.calls.preview, 3);
  } finally { f.store.db.close(); }
});

test("an exclusion confined to a replacement family still warns and completes", async () => {
  const f = fixture();
  const warnings = [];
  const priorWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  try {
    const uid = "drive:item0#part1of2";
    f.store.put(uid, { part_of: "item0", part: 1, part_count: 2 });
    unverifyStoredBinding(f.store, uid);
    const replacement = { stateKey: "item0", hash: "accepted", base_doc_uid: "drive:item0",
      keep_doc_uids: ["drive:item0"], family_kind: "structural" };
    f.state.done.item0 = "accepted";
    f.review.remember([replacement]);
    await f.review.finish();
    assert.equal(f.store.calls.preview, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /preserved 1 stored document/);
    assert.equal(f.state.ingest_removal_plan, undefined);
    assert.equal(f.store.calls.apply, 0);
    assert.ok(f.store.uids().includes(uid));
    // A now-absent source target must not inherit a replacement-only refusal
    // when the combined preview causes the source-only recheck to run.
    const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(), vanishedCandidates: ["drive:item1"] });
    f.store.db.prepare("DELETE FROM documents WHERE doc_uid=?").run("drive:item1");
    f.review.remember([replacement]);
    await f.review.finish({ sourcePlan });
    assert.equal(f.store.calls.preview, 3);
    assert.equal(warnings.length, 2);
    assert.equal(f.state.ingest_removal_plan, undefined);
    // Verifiable obsolete members must still enter the saved removal plan.
    f.store.db.prepare("UPDATE documents SET document_revision_id=NULL, source_original_binding_hash=NULL WHERE doc_uid=?").run(uid);
    f.review.remember([replacement]);
    await assert.rejects(f.review.finish(), { code: "SAFETY_REVIEW_REQUIRED" });
    assert.deepEqual(f.state.ingest_removal_plan.targets, [uid]);
  } finally { console.warn = priorWarn; f.store.db.close(); }
});

// Transport probes use the real authenticated route and SQLite transaction fence.
// Faults never contact a service and their private-shaped messages must not escape.
function transportFixture(t) {
  const store = ingestPlanStore();
  t.after(() => store.db.close());
  const key = randomBytes(32).toString("hex");
  store.env.ADMIN_KEY = key;
  const calls = [], notices = [], delays = [];
  let fault = null;
  let clock = 0;
  const route = (url, options) => worker.fetch(new Request(url, options), store.env, { waitUntil() {} });
  const request = input => requestIngestRemovalPlan({
    ...input, base: "https://fixture.invalid", adminKey: key,
    sleep: async ms => { delays.push(ms); clock += ms; }, now: () => clock, random: () => 0.5,
    onProgress: line => notices.push(line),
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push(body);
      return fault ? fault(body, () => route(url, options)) : route(url, options);
    },
  });
  return { store, request, calls, notices, delays,
    fault: fn => { fault = fn; }, advance: ms => { clock += ms; } };
}

for (const failure of [500, 429, "network", "timeout"]) {
  test(`transport preview retries ${failure} in place and reports safe progress`, async t => {
    const f = transportFixture(t);
    f.store.put("drive:target");
    const body = { action: "preview", families: [{ base_doc_uid: "drive:target", keep_doc_uids: [] }] };
    let attempted = 0;
    f.fault((_body, next) => {
      if (++attempted !== 1) return next();
      if (typeof failure === "number") return Response.json({ error: "private-fixture.invalid/private-content" }, { status: failure });
      throw Object.assign(new Error("private-fixture.invalid/private-content"), { name: failure === "timeout" ? "TimeoutError" : "TypeError" });
    });
    const result = await f.request({ body });
    assert.deepEqual(result.targets, ["drive:target"]);
    assert.equal(attempted, 2);
    assert.deepEqual(f.calls[0], f.calls[1]);
    assert.deepEqual(f.delays, [1000]);
    assert.match(f.notices.join("\n"), /temporary.*retrying/i);
    assert.doesNotMatch(f.notices.join("\n"), /private-fixture|private-content|drive:target/);
    assert.equal(f.store.calls.batches, 0);
  });
}

test("transport retry is bounded, reports HTTP status, and never repeats authentication refusals", async t => {
  const f = transportFixture(t);
  const body = { action: "preview", families: [] };
  for (const [status, count] of [[503, 4], [401, 1], [403, 1], [409, 1]]) {
    f.calls.length = 0;
    f.fault(() => Response.json({ error: "private-content", code: "PRIVATE_UNTRUSTED_CODE" }, { status }));
    await assert.rejects(f.request({ body }), error => {
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.doesNotMatch(error.message, /private-content|PRIVATE_UNTRUSTED_CODE/);
      return error.code === "SAFETY_REVIEW_REQUIRED";
    });
    assert.equal(f.calls.length, count, "the HTTP decision point was reached");
  }
  f.calls.length = 0;
  f.fault(() => { f.advance(240_000); return new Response(null, { status: 500 }); });
  await assert.rejects(f.request({ body }), /HTTP 500/);
  assert.equal(f.calls.length, 1, "overall elapsed budget prevents another attempt");
  f.fault(null);
  assert.equal((await f.request({ body })).documents, 0, "healthy control succeeds");
});

test("transport Worker distinguishes transient D1 failures from marker drift without exposing raw errors", async t => {
  const f = transportFixture(t);
  f.store.put("drive:target");
  const body = { action: "preview", families: [{ base_doc_uid: "drive:target", keep_doc_uids: [] }] };
  const initial = await f.request({ body });
  const prepare = f.store.env.DB.prepare;
  let faults = 0;
  f.store.env.DB.prepare = sql => {
    if (++faults === 1) throw new Error("D1_ERROR: D1 DB exceeded its CPU time limit and was reset. private-content");
    return prepare(sql);
  };
  assert.deepEqual((await f.request({ body })).targets, initial.targets);
  assert.ok(faults > 1, "the real D1 read failed then recovered");
  f.store.put("drive:neighbor");
  const calls = f.calls.length;
  await assert.rejects(f.request({ body: { ...body, marker: initial.marker } }), /Stored inventory or runtime changed; run ingestion again/);
  assert.equal(f.calls.length, calls + 1, "marker conflict is not retried");
  assert.equal(f.store.calls.batches, 0);
  assert.doesNotMatch(f.notices.join("\n"), /private-content/);
});

test("transport apply retries only after an unchanged authenticated marker readback", async t => {
  const f = transportFixture(t);
  f.store.put("drive:target");
  const preview = await f.request({ body: { action: "preview", families: [{ base_doc_uid: "drive:target", keep_doc_uids: [] }] } });
  let attempts = 0;
  f.fault((body, next) => body.action === "apply" && ++attempts === 1 ? new Response(null, { status: 500 }) : next());
  const receipt = await f.request({ body: { action: "apply", targets: preview.targets, marker: preview.marker } });
  assert.equal(receipt.documents, 1);
  assert.deepEqual(f.calls.map(call => call.action), ["preview", "apply", "preview", "apply"]);
  assert.deepEqual(f.calls[2], { action: "preview", families: [], marker: preview.marker });
  assert.deepEqual(f.calls[1], f.calls[3]);
  assert.equal(f.store.calls.batches, 1);
  assert.deepEqual(f.store.uids(), []);
});

for (const outcome of ["committed", "concurrent", "unavailable", "invalid-proof"]) {
  test(`transport apply does not replay when readback is ${outcome}`, async t => {
    const f = transportFixture(t);
    f.store.put("drive:target");
    const body = { action: "preview", families: [{ base_doc_uid: "drive:target", keep_doc_uids: [] }] };
    const preview = await f.request({ body });
    let attempts = 0, proofs = 0;
    f.fault(async (request, next) => {
      if (request.action === "apply") {
        attempts++;
        if (outcome === "committed") await next();
        if (outcome === "concurrent") f.store.put("drive:neighbor");
        throw new TypeError("private-content");
      }
      proofs++;
      if (outcome === "unavailable") return new Response(null, { status: 503 });
      if (outcome === "invalid-proof") return Response.json({ marker: preview.marker, documents: 0 });
      return next();
    });
    await assert.rejects(f.request({ body: { action: "apply", targets: preview.targets, marker: preview.marker } }), error => {
      assert.match(error.message, /may have completed/);
      if (["committed", "concurrent"].includes(outcome)) {
        assert.match(error.message, /Stored inventory or runtime changed; run ingestion again/);
      }
      assert.match(error.message, /run ingestion again/i);
      assert.doesNotMatch(error.message, /private-content/);
      return true;
    });
    assert.equal(attempts, 1);
    assert.ok(proofs > 0, "uncertain apply reached the readback decision");
    assert.equal(f.store.calls.batches, outcome === "committed" ? 1 : 0);
    f.fault(null);
    if (outcome === "committed") f.store.put("drive:target");
    const fresh = await f.request({ body });
    assert.equal((await f.request({ body: { action: "apply", targets: fresh.targets, marker: fresh.marker } })).documents, 1);
  });
}

for (const expiry of ["after-send", "unexpired", "before-send"]) {
  test(`transport committed response loss retains uncertainty with observation ${expiry}`, async t => {
    const f = transportFixture(t);
    f.store.put("drive:target");
    f.store.put("other:retained");
    const state = { done: {}, skipped: {}, cursor: "prior" };
    let clock = Date.parse("2026-10-01T00:00:00Z"), saves = 0;
    const sourcePlan = buildDriveRemovalPlan({ storedFamilies: ["drive:target"], vanishedCandidates: ["drive:target"] });
    const review = createIngestRemovalReview({ state, saveState() { saves++; }, source: "drive", manifest: {},
      manifestPath: "/fixture/manifest.json", runtime: () => "fixture-runtime", now: () => clock,
      request: f.request, onProgress() {} });
    const plan = async () => {
      await assert.rejects(review.finish({ sourcePlan, expiresAt: new Date(clock + 1000).toISOString() }),
        { code: "SAFETY_REVIEW_REQUIRED" });
      assert.deepEqual(state.ingest_removal_plan.targets, ["drive:target"], "a nonempty approved decision is reached");
    };
    await plan();
    const savedPlan = state.ingest_removal_plan;
    let writes = 0;
    f.fault(async (body, next) => {
      if (body.action !== "apply") return next();
      writes++;
      assert.equal((await next()).status, 200, "the real authenticated apply committed before its response was lost");
      if (expiry === "after-send") clock += 1001;
      throw new TypeError("synthetic-response-loss");
    });
    if (expiry === "before-send") clock += 1001;
    let failure;
    await assert.rejects(review.apply(savedPlan.fingerprint, sourcePlan.fingerprint), error => {
      failure = error;
      return error.code === "SAFETY_REVIEW_REQUIRED";
    });
    const sent = expiry !== "before-send";
    assert.equal(writes, sent ? 1 : 0, "no apply is replayed after the refusal");
    assert.equal(f.store.calls.batches, sent ? 1 : 0);
    assert.deepEqual(f.store.uids(), sent ? ["other:retained"] : ["drive:target", "other:retained"]);
    assert.deepEqual(f.calls.map(body => body.action), expiry === "before-send" ? ["preview"]
      : expiry === "after-send" ? ["preview", "preview", "apply"] : ["preview", "preview", "apply", "preview"]);
    assert.deepEqual(f.delays, [], "local refusal cannot back off or retry");
    assert.equal(state.cursor, "prior");
    assert.equal(state.ingest_removal_plan, savedPlan);
    assert.equal(saves, 1, "failure does not save completion");
    assert.notEqual(failure.removalBatchMayShrink, true);
    // Prove the same path can succeed before checking the diagnostic regression.
    f.fault(null);
    if (sent) f.store.put("drive:target");
    await plan();
    assert.equal((await review.apply(state.ingest_removal_plan.fingerprint, sourcePlan.fingerprint)).removed, 1);
    assert.equal(state.ingest_removal_plan, undefined);
    assert.deepEqual(f.store.uids(), ["other:retained"]);
    if (expiry !== "unexpired") assert.match(failure.message, /observation expired/);
    assert.doesNotMatch(failure.message, /synthetic-response-loss|drive:target|fixture\.invalid/);
    if (sent) {
      assert.match(failure.message, /Some approved removals may have completed/);
      assert.match(failure.message, /The source cursor was not advanced/);
      assert.match(failure.message, /review.*(?:fresh|new).*plan/i);
    } else assert.doesNotMatch(failure.message, /may have completed/);
  });
}

test("transport repeats local approval and lease checks after backoff before apply replay", async t => {
  const f = transportFixture(t);
  f.store.put("drive:target");
  const preview = await f.request({ body: { action: "preview", families: [{ base_doc_uid: "drive:target", keep_doc_uids: [] }] } });
  let attempts = 0, checks = 0;
  f.fault((body, next) => {
    if (body.action === "apply") { attempts++; return new Response(null, { status: 500 }); }
    return next();
  });
  await assert.rejects(f.request({ body: { action: "apply", targets: preview.targets, marker: preview.marker },
    beforeAttempt: () => { checks++; if (f.delays.length) throw new Error("fixture approval expired"); },
  }), /fixture approval expired/);
  assert.equal(attempts, 1);
  assert.ok(checks >= 2);
  assert.equal(f.store.calls.batches, 0);
  f.fault(null);
  assert.equal((await f.request({ body: { action: "apply", targets: preview.targets, marker: preview.marker } })).documents, 1);
});

test("transport capacity failures shrink previews and untouched apply batches without widening approval", async t => {
  const f = transportFixture(t);
  for (let i = 0; i < 101; i++) f.store.put(`drive:target${i}`);
  const state = { done: {}, skipped: {} }, progress = [];
  const review = createIngestRemovalReview({ state, saveState() {}, source: "drive", manifest: {},
    manifestPath: "/fixture/manifest.json", base: "https://fixture.invalid", runtime: () => "fixture-runtime",
    request: f.request, onProgress: line => progress.push(line) });
  f.fault((body, next) => (body.families || body.targets).length > 25
    ? Response.json({ code: "INGEST_REMOVAL_CAPACITY" }, { status: 503 }) : next());
  const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(), vanishedCandidates: f.store.uids() });
  await assert.rejects(review.finish({ sourcePlan }), { code: "SAFETY_REVIEW_REQUIRED" });
  assert.equal(state.ingest_removal_plan?.targets.length, 101, "adaptive preview reached a nonempty exact plan");
  const result = await review.apply(state.ingest_removal_plan.fingerprint, sourcePlan.fingerprint);
  assert.equal(result.removed, 101);
  assert.equal(f.store.calls.batches, 5);
  assert.deepEqual(f.store.uids(), []);
  assert.match(progress.join("\n"), /checked 101 of 101 families/i);
  assert.doesNotMatch(progress.join("\n"), /drive:target/);
});

test("transport backoff expiry is checked by the saved-plan apply path before replay", async t => {
  const f = transportFixture(t);
  f.store.put("drive:target");
  f.store.put("drive:kept");
  const state = { done: {}, skipped: {} };
  let clock = Date.parse("2026-10-01T00:00:00Z");
  const sourcePlan = buildDriveRemovalPlan({ storedFamilies: f.store.uids(), vanishedCandidates: ["drive:target"] });
  const review = createIngestRemovalReview({ state, saveState() {}, source: "drive", manifest: {},
    manifestPath: "/fixture/manifest.json", runtime: () => "fixture-runtime", now: () => clock,
    request: f.request, onProgress() {} });
  const plan = () => review.finish({ sourcePlan, expiresAt: new Date(clock + 1000).toISOString() });
  await assert.rejects(plan(), { code: "SAFETY_REVIEW_REQUIRED" });
  assert.deepEqual(state.ingest_removal_plan.targets, ["drive:target"]);
  let attempts = 0;
  f.fault((body, next) => {
    if (body.action === "apply") {
      attempts++;
      clock += 1001;
      return new Response(null, { status: 500 });
    }
    return next();
  });
  await assert.rejects(review.apply(state.ingest_removal_plan.fingerprint, sourcePlan.fingerprint), /expired/);
  assert.equal(attempts, 1);
  assert.equal(f.store.calls.batches, 0);
  f.fault(null);
  await assert.rejects(plan(), { code: "SAFETY_REVIEW_REQUIRED" });
  assert.equal((await review.apply(state.ingest_removal_plan.fingerprint, sourcePlan.fingerprint)).removed, 1);
});

test("transport apply replay still loses to a concurrent writer at the transaction fence", async t => {
  const f = transportFixture(t);
  f.store.put("drive:target");
  const body = { action: "preview", families: [{ base_doc_uid: "drive:target", keep_doc_uids: [] }] };
  const preview = await f.request({ body });
  let attempts = 0, fenceReached = 0;
  f.fault((request, next) => {
    if (request.action === "apply") {
      attempts++;
      if (attempts === 1) return new Response(null, { status: 500 });
      f.store.beforeBatch(() => { fenceReached++; f.store.put("drive:concurrent"); });
    }
    return next();
  });
  await assert.rejects(f.request({ body: { action: "apply", targets: preview.targets, marker: preview.marker } }), /may have completed/);
  assert.equal(attempts, 2);
  assert.equal(fenceReached, 1);
  assert.ok(f.store.uids().includes("drive:target"));
  f.fault(null);
  f.store.beforeBatch(null);
  const fresh = await f.request({ body });
  assert.equal((await f.request({ body: { action: "apply", targets: fresh.targets, marker: fresh.marker } })).documents, 1);
});

test("transport healthy control previews and applies an exact nonempty batch without retry", async t => {
  const f = transportFixture(t);
  f.store.put("drive:target");
  const preview = await f.request({ body: { action: "preview", families: [{ base_doc_uid: "drive:target", keep_doc_uids: [] }] } });
  assert.deepEqual(preview.targets, ["drive:target"]);
  const receipt = await f.request({ body: { action: "apply", targets: preview.targets, marker: preview.marker } });
  assert.equal(receipt.documents, 1);
  assert.equal(f.store.calls.batches, 1);
  assert.deepEqual(f.store.uids(), []);
  assert.deepEqual(f.calls.map(body => body.action), ["preview", "apply"]);
  assert.equal(f.delays.length, 0);
});
