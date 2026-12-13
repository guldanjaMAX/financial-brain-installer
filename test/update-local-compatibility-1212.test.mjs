import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { cmdDeploy, reportAnticipatedCliFailure } from "../brain.mjs";
import { runOwnerCommand } from "../operations/owner-commands.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

test("an invalid old bank feed stops update before adoption, daily pause and paused deploy", async t => {
  const f = updateFixture(t, {
    installedVersion: "0.4.34", throughSchema: 70, manifestSubdirectory: "Financial Brain",
  });
  const manifest = f.manifest();
  delete manifest.infrastructure.cloudflare.auth_profile;
  manifest.corpora.bank_feed = { enabled: true, provider: "custom" };
  writeFileSync(f.manifestPath, JSON.stringify(manifest));
  const before = readFileSync(f.manifestPath);
  const schedule = structuredClone(f.state());
  f.options.adoptCloudflareAuthProfile = async () => { f.events.push("adoption"); };
  f.options.upgradeOptions.cmdDeploy = (path, settings) => {
    f.events.push(settings.pauseVectorDrainForUpgrade ? "dispatch:paused" : "dispatch:active");
    return cmdDeploy(path, settings); // The invalid custom profile refuses before account lookup.
  };

  const failure = await f.run().then(() => assert.fail("update should refuse the bank settings"), error => error);
  assert.deepEqual(f.events.filter(event => event === "daily:false" || event.startsWith("dispatch:")), [],
    "the schedule must stay enabled and the paused deploy must never be dispatched");
  assert.ok(!f.events.includes("adoption"));
  assert.equal(f.writer.receipts.length, 0);
  assert.equal(f.transaction(), null);
  assert.deepEqual(f.state(), schedule);
  assert.deepEqual(readFileSync(f.manifestPath), before);
  assert.equal(f.workerVersion(), "0.4.34");
  assert.equal(f.recordedVersion(), "0.4.34");

  const remedy = 'Your bank feed settings need attention before updating, so say "Help with my Brain" to fix them and retry.';
  const lines = [];
  assert.equal(reportAnticipatedCliFailure(failure, { write: line => lines.push(line) }), true);
  assert.deepEqual(lines, [remedy]);
  const ownerLines = [];
  const status = await runOwnerCommand("owner-update", [], {
    discover: f.options.discoverInstalledManifest, checkRuntime: () => true,
    runUpdate: async () => { throw { code: failure.supportCode ?? failure.code }; },
    write: line => ownerLines.push(line),
  });
  assert.equal(status, 1);
  assert.equal(ownerLines.at(-1), "SHOW THE OWNER: " + remedy);
});
