// A stop right after setup created its settings file leaves that file empty.
// The next setup must begin again. Synthetic owner only, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdSetup } from "../brain.mjs";

const ACCOUNT = "a".repeat(32);
function world(t) {
  t.mock.method(Date, "now", () => Date.parse("2032-01-01T12:00:00Z"));
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "setup-empty-file-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = join(root, "brain.manifest.json"), stages = [];
  const stage = name => async () => { stages.push(name); };
  const setup = () => cmdSetup(manifest, {
    flags: { name: "Synthetic Owner", slug: "synthetic", "no-connect": true }, ask: async (_question, fallback) => fallback ?? "",
    doctorRunAll: async () => [], listCloudflareAccounts: async () => [{ id: ACCOUNT, name: "Synthetic account" }],
    configureStandardAdminKeyStorage: () => ({ changed: false }),
    prepareSetupAdminKey: async () => ({ source: "generated", value: "k".repeat(48), plan: { backend: "file" } }),
    setupWorkerScriptExists: async () => false, cmdVerify: stage("verify"), cmdProvision: stage("provision"), cmdMigrate: stage("migrate"),
    cmdDeploy: stage("deploy"), cmdSecrets: stage("secrets"), cmdDrain: stage("drain"), cmdHealth: stage("health"),
    domainSaveOptions: { resolveAccount: async () => ({ id: ACCOUNT }), cf: async () => ({ subdomain: "synthetic-owner" }) },
    rememberInstalledManifest: () => stages.push("remember"), backlogCount: async () => 0,
  });
  const quietly = async action => { const log = console.log; console.log = () => {}; try { return await action(); } finally { console.log = log; } };
  const age = seconds => { const at = new Date(Date.now() - seconds * 1000); utimesSync(manifest, at, at); };
  return { root, manifest, stages, setup: () => quietly(setup), age };
}
const saved = w => JSON.parse(readFileSync(w.manifest, "utf8"));

test("setup begins again when a stop left the settings file empty", async t => {
  const w = world(t);
  writeFileSync(w.manifest, ""); w.age(10);
  await w.setup();
  assert.equal(saved(w).client.slug, "synthetic");
  assert.deepEqual(w.stages.slice(0, 4), ["verify", "provision", "migrate", "deploy"]);
});

test("setup resumes from a complete settings file and keeps its answers", async t => {
  const w = world(t);
  await w.setup();
  const first = readFileSync(w.manifest, "utf8");
  await w.setup();
  assert.equal(saved(w).client.display_name, JSON.parse(first).client.display_name);
});

test("an empty file that was made this moment belongs to a setup that is still writing", async t => {
  const w = world(t);
  writeFileSync(w.manifest, ""); w.age(0);
  await assert.rejects(w.setup(), /typing mistake/u);
  assert.equal(existsSync(w.manifest), true, "it is left for its own setup");
  assert.deepEqual(w.stages, []);
});

test("a settings file with a real typing mistake is reported and never removed", async t => {
  const w = world(t);
  const text = "{ \"client\": { \"slug\": \"synthetic\", } }\n";
  writeFileSync(w.manifest, text); w.age(3600);
  await assert.rejects(w.setup(), /typing mistake/u);
  assert.equal(readFileSync(w.manifest, "utf8"), text);
  assert.deepEqual(w.stages, []);
});

test("a single space is an owner's file, not an empty one", async t => {
  const w = world(t);
  writeFileSync(w.manifest, " "); w.age(3600);
  await assert.rejects(w.setup(), /typing mistake/u);
  assert.equal(readFileSync(w.manifest, "utf8"), " ");
});
