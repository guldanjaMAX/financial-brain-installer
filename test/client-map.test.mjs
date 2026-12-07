import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { planLoad, uploadFoldersOf } from "../brain.mjs";
import { prepareFeedAddition } from "../operations/feed-folders.mjs";

function fixture(t, count = 40) {
  const root = realpathSync.native(mkdtempSync(join(process.env.TEMP || tmpdir(), "qbd-company-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reportRoot = join(root, "reviewed reports");
  mkdirSync(reportRoot);
  const folders = Array.from({ length: count }, (_, index) => {
    const serial = String(index + 1).padStart(2, "0");
    const company_id = `synthetic-${serial}`;
    const path = join(reportRoot, `company-${serial}`);
    mkdirSync(path);
    return {
      path, source: `qbd-report-${company_id}`, feed: true,
      report_company: {
        company_id,
        client_id: index < 3 ? "synthetic-client-shared" : `synthetic-parent-${serial}`,
        category: index < 30 ? "client" : index < 35 ? "firm" : "personal",
        printed_company: `Synthetic Example Company ${serial}`,
      },
    };
  });
  const manifestPath = join(root, "manifest.json");
  const manifest = {
    brain: { domain: "fixture.invalid" },
    corpora: { upload: { enabled: true, report_root: reportRoot, folders } },
  };
  const save = () => writeFileSync(manifestPath, JSON.stringify(manifest));
  save();
  return { root, reportRoot, manifest, manifestPath, folders, save };
}

function plan(f, m = f.manifest) {
  return planLoad({ m, manifestPath: f.manifestPath, flags: { only: "upload" } });
}

test("40 approved companies keep exact company and source identities when reloaded and replanned", async (t) => {
  const f = fixture(t);
  const expected = f.folders.map(({ path, source, report_company }) =>
    [path, source, report_company.company_id, report_company.client_id]);
  for (const manifest of [f.manifest, JSON.parse(readFileSync(f.manifestPath, "utf8"))]) {
    const [upload] = await plan(f, manifest);
    assert.equal(upload.status, "ready");
    assert.deepEqual(upload.legs.map((leg) => leg.source), expected.map((row) => row[1]));
    const projected = uploadFoldersOf(manifest.corpora.upload);
    assert.deepEqual(projected.map(({ path, source, report_company }) =>
      [path, source, report_company?.company_id, report_company?.client_id]), expected);
    assert.equal(new Set(projected.map((folder) => folder.source)).size, 40);
    assert.equal(new Set(projected.map((folder) => folder.report_company.company_id)).size, 40);
  }
});

test("planning reaches capacity, overlap, collision and invalid identifier checks", async (t) => {
  const f = fixture(t, 65);
  const last = f.folders.pop();
  const [control] = await plan(f);
  assert.equal(control.status, "ready");
  assert.equal(control.legs.length, 64);
  const cases = [
    [(folders) => folders.push(last), /64.*report/i],
    [(folders) => { folders[1].path = join(folders[0].path, "child"); }, /direct child|overlap/i],
    [(folders) => { folders[1].source = folders[0].source; }, /source/i],
    [(folders) => { folders[1].report_company = folders[0].report_company; }, /company|source/i],
    [(folders) => { folders[1].report_company.printed_company = folders[0].report_company.printed_company; }, /printed company/i],
    [(folders) => { folders[1].source += " "; }, /source/i],
    [(folders) => { folders[1].report_company.company_id = "Synthetic-02"; }, /company ID/i],
    [(folders) => { delete folders[1].report_company; }, /mapping/i],
  ];
  for (const [mutate, reason] of cases) {
    const manifest = structuredClone(f.manifest);
    mutate(manifest.corpora.upload.folders);
    const [refused] = await plan(f, manifest);
    assert.equal(refused.status, "unavailable");
    assert.match(refused.reason, reason);
    assert.deepEqual(refused.legs, []);
  }
});

test("a report roster leaves all six ordinary feed slots available", (t) => {
  const f = fixture(t);
  let manifest = f.manifest;
  for (let index = 0; index < 7; index++) {
    const path = join(f.root, `ordinary-${index}`);
    mkdirSync(path);
    if (index < 6) {
      manifest = prepareFeedAddition(manifest, path, `ordinary-${index}`).manifest;
    } else {
      assert.throws(() => prepareFeedAddition(manifest, path, "ordinary-overflow"), /maximum of 6/);
    }
  }
  assert.equal(manifest.corpora.upload.folders.length, 46);
  assert.throws(() => prepareFeedAddition(manifest, f.reportRoot, "mixed"), /company mapping/);
});
