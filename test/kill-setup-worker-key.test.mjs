// A first setup that stops between uploading the Worker and saving its Brain
// key must finish when it is started again. Synthetic owner only, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as brain from "../brain.mjs";

const ACCOUNT = "a".repeat(32), DOMAIN = "synthetic-brain.synthetic-owner.workers.dev";
/** worker: what the account holds. The stages follow the real ones: health needs a saved key, update does too. */
function world(t, { source = "generated", mode = null, secrets = [], listFails = false } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "setup-worker-key-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, "brain.manifest.json"), stages = [], worker = { mode, secrets: [...secrets] };
  let keySaved = source === "durable";
  const m = brain.buildSetupManifest({ display: "Synthetic Owner", slug: "synthetic", accountId: ACCOUNT });
  m.brain.domain = DOMAIN; m.infrastructure.cloudflare.d1_database_id = "11111111-2222-4333-8444-555555555555"; m.infrastructure.cloudflare.vectorize_index = "synthetic-brain";
  writeFileSync(manifest, JSON.stringify(m, null, 2) + "\n");
  let inventoryReads = 0;
  const cf = async (path, options = {}) => {
    inventoryReads++;
    assert.match(path, new RegExp(`^/accounts/${ACCOUNT}/workers/scripts/synthetic-brain/secrets$`, "u")); assert.equal(options.method ?? "GET", "GET");
    if (listFails) throw new Error("synthetic 503");
    const result = worker.secrets.map(name => ({ name, type: "secret_text" })); return options.envelope ? { result, result_info: { total_count: result.length, total_pages: 1 } } : result;
  };
  const options = {
    flags: { "no-connect": true }, ask: async (_question, fallback) => fallback ?? "", doctorRunAll: async () => [],
    configureStandardAdminKeyStorage: () => ({ changed: false }), prepareSetupAdminKey: async () => ({ source, value: "k".repeat(48), plan: { backend: "file" } }),
    setupWorkerScriptExists: async () => true, resolveExistingWorkerProbeDomain: async () => DOMAIN,
    probeExistingWorkerHealth: async () => null, probeExistingWorkerDrainMode: async () => worker.mode, captureSetupD1Bookmark: async () => "synthetic-bookmark", waitForVectorDrainQuiescence: async () => {},
    ...(brain.setupWorkerNeverKeyed ? { setupWorkerNeverKeyed: path => brain.setupWorkerNeverKeyed(path, { cf, resolveAccount: async () => ({ id: ACCOUNT }) }) } : {}),
    cmdVerify: async () => {}, cmdProvision: async () => {}, cmdMigrate: async () => { stages.push("migrate"); },
    cmdDeploy: async (_path, how = {}) => { worker.mode = how.pauseVectorDrainForUpgrade ? "paused-for-upgrade" : "active"; stages.push(how.pauseVectorDrainForUpgrade ? "deploy paused" : "deploy"); },
    cmdHealth: async () => { if (!keySaved) throw new Error("no admin key is available, so health cannot prove the authenticated documents endpoint."); stages.push("health"); },
    cmdSecrets: async () => { keySaved = true; worker.secrets.push("ADMIN_KEY"); stages.push("key"); }, cmdDrain: async () => {},
    rememberInstalledManifest: () => {}, backlogCount: async () => 0,
  };
  const setup = async () => { const log = console.log; console.log = () => {}; try { return await brain.cmdSetup(manifest, options); } finally { console.log = log; } };
  return { stages, worker, setup, inventoryReads: () => inventoryReads };
}

test("setup finishes after a stop between the Worker upload and its key", async t => {
  const w = world(t);
  await w.setup();
  assert.deepEqual(w.stages, ["migrate", "deploy", "key", "health"]);
  assert.equal(w.inventoryReads(), 1);
  assert.equal(w.worker.mode, "active");
});

test("setup also finishes when an earlier version already left that Worker paused", async t => {
  const w = world(t, { mode: "paused-for-upgrade" });
  await w.setup();
  assert.equal(w.inventoryReads(), 1);
  assert.equal(w.worker.mode, "active");
  assert.equal(w.stages.includes("deploy paused"), false);
});

test("a paused Brain with a key on this computer is still left to brain update", async t => {
  const w = world(t, { source: "durable", mode: "paused-for-upgrade", secrets: ["ADMIN_KEY"] });
  await assert.rejects(w.setup(), /paused for an upgrade/u);
  assert.deepEqual(w.stages, []);
});

test("a paused Brain that has a key, seen from a computer without it, is still left alone", async t => {
  const w = world(t, { mode: "paused-for-upgrade", secrets: ["RAG_PROXY_KEY", "ADMIN_KEY"] });
  await assert.rejects(w.setup(), /paused for an upgrade/u);
  assert.deepEqual(w.stages, []);
});

test("an older Worker with a key still takes the paused way", async t => {
  const w = world(t, { source: "durable", secrets: ["ADMIN_KEY"] });
  await w.setup();
  assert.deepEqual(w.stages.slice(0, 4), ["deploy paused", "health", "migrate", "deploy"]);
});

test("a list of keys that cannot be read stops setup before any change", async t => {
  const w = world(t, { listFails: true });
  await assert.rejects(w.setup(), /Nothing was changed/u);
  assert.deepEqual(w.stages, []);
  assert.equal(w.inventoryReads(), 1);
  assert.equal(w.worker.mode, null);
});
