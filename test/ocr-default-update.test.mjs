import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import test from "node:test";
import { cmdScanReading, workerBindings } from "../brain.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

const notice = "Your Brain can now read scanned PDFs and photos.";

function fixture(t, ocr) {
  const f = updateFixture(t, { acceptanceOptions: { healthyRetrieval: true } });
  f.options.updateProgressOptions = { home: f.root, windowsAcl() {}, macAcl() {} };
  const m = f.manifest();
  m.safety = { daily_llm_spend_cap_usd: 2.75, ocr };
  writeFileSync(f.manifestPath, JSON.stringify(m));
  const completions = [];
  f.options.reportUpdateCompletion = result => completions.push(result.message);
  const deployments = [];
  const deploy = f.options.upgradeOptions.cmdDeploy;
  f.options.upgradeOptions.cmdDeploy = async (path, settings) => {
    const candidate = JSON.parse(readFileSync(path, "utf8"));
    const vars = workerBindings(candidate, candidate.infrastructure.cloudflare, settings);
    assert.equal(vars.find(row => row.name === "DAILY_LLM_CAP_USD").text, "2.75");
    deployments.push(vars.find(row => row.name === "OCR_ENABLED").text);
    return deploy(path, settings);
  };
  const choose = value => cmdScanReading([f.manifestPath, value], {
    lifecycleLockOptions: f.options.lifecycleLockOptions, dailyRefreshOptions: { platform: "linux" },
  });
  return { ...f, choose, deployments, completions };
}

test("update enables a legacy false once and preserves later owner choices and the shared cap", async t => {
  const original = { enabled: false, max_pages_per_document: 7 };
  const f = fixture(t, original);
  await f.run();
  assert.deepEqual(f.manifest().safety, { daily_llm_spend_cap_usd: 2.75,
    ocr: { ...original, enabled: true, default_on_applied: "2026-12-12" } });
  assert.deepEqual(f.completions.at(-1).split("\n").filter(line => line === notice), [notice]);

  const saved = readFileSync(f.manifestPath);
  const { ino, mtimeNs } = statSync(f.manifestPath, { bigint: true });
  await f.run();
  assert.deepEqual(readFileSync(f.manifestPath), saved);
  const repeated = statSync(f.manifestPath, { bigint: true });
  assert.equal(repeated.ino, ino);
  assert.equal(repeated.mtimeNs, mtimeNs);
  assert.ok(!f.completions.at(-1).includes(notice));
  await f.choose("off");
  assert.equal(f.manifest().safety.ocr.owner_configured, true);
  await f.run();
  assert.equal(f.manifest().safety.ocr.enabled, false);
  assert.equal(f.manifest().safety.ocr.default_on_applied, "2026-12-12");
  assert.ok(!f.completions.at(-1).includes(notice));
  assert.deepEqual(f.deployments, ["1", "1", "0", "0"]);
});

test("an explicit off recorded before the first update wins even on the old false template", async t => {
  const f = fixture(t, { enabled: false });
  await f.choose("off");
  assert.deepEqual(f.manifest().safety.ocr, { enabled: false, owner_configured: true });
  await f.run();
  assert.deepEqual(f.manifest().safety.ocr, { enabled: false, owner_configured: true, default_on_applied: "2026-12-12" });
  assert.ok(!f.completions.at(-1).includes(notice));
  await f.choose("on");
  await f.run();
  assert.equal(f.manifest().safety.ocr.enabled, true);
  assert.deepEqual(f.deployments, ["0", "0", "1", "1"]);
});

test("a failed deployment leaves the migration pending for the retry", async t => {
  const f = fixture(t, {});
  const saved = readFileSync(f.manifestPath);
  f.fault("deployment");
  await assert.rejects(f.run(), /deploy/i);
  assert.deepEqual(readFileSync(f.manifestPath), saved);
  assert.deepEqual(f.completions, []);
  f.fault(null);
  await f.run();
  assert.deepEqual(f.manifest().safety.ocr, { enabled: true, default_on_applied: "2026-12-12" });
  assert.deepEqual(f.deployments, ["1", "1", "1"]);
});
