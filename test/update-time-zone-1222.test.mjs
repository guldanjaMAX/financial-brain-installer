import "./helpers/credential-helper-guard.cjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { buildConfiguredDailyPlan, reportAnticipatedCliFailure } from "../brain.mjs";
import { planDailyRefresh } from "../operations/daily-refresh-plan.mjs";
import { buildDailyRefreshDefinition } from "../operations/daily-refresh-scheduler.mjs";
import { updateFixture } from "./fixtures/update-completion-1202.mjs";

// The owner lives in Phoenix and updates on a trip. The laptop changed its
// clock by itself. Every source works, so "a source needs attention" is wrong.
for (const [place, zone] of [["on a trip", "America/New_York"], ["at home", "America/Phoenix"]]) {
  test(`an update ${place} ${place === "at home" ? "runs" : "names the time zone, not a source"}`, async t => {
    const f = updateFixture(t, { installedVersion: "0.4.80", acceptanceOptions: { healthyRetrieval: true } });
    const manifest = f.manifest(), feed = join(f.root, "feed");
    mkdirSync(feed);
    writeFileSync(join(feed, "record.txt"), "A made-up record with enough text for a readable original.");
    manifest.client.timezone = "America/Phoenix";
    manifest.operations.daily_refresh.timezone = "America/Phoenix";
    manifest.corpora = { upload: { enabled: true, folders: [{ path: feed, source: "fixture-documents", feed: true }] } };
    writeFileSync(f.manifestPath, JSON.stringify(manifest));
    const daily = f.options.dailyRefreshOptions;
    Object.assign(daily, { principal: "sid:S-1-5-21-fixture", localTimezone: "America/Phoenix", planDailyRefresh });
    f.state().definition = buildDailyRefreshDefinition(
      await buildConfiguredDailyPlan(manifest, f.manifestPath, daily), daily.schedulerOptions);
    daily.localTimezone = zone;
    const before = readFileSync(f.manifestPath, "utf8"), schedule = JSON.stringify(f.state());
    let failure;
    try { await f.run(); } catch (caught) { failure = caught; }
    if (place === "at home") {
      assert.ifError(failure);
      assert.ok(f.events.includes("deploy:active"));
      return;
    }
    assert.equal(f.events.some(event => /^(?:deploy|migration|daily:false)/u.test(event)), false, "nothing was changed");
    assert.equal(readFileSync(f.manifestPath, "utf8"), before);
    assert.equal(JSON.stringify(f.state()), schedule);
    const output = [];
    assert.equal(reportAnticipatedCliFailure(failure, { write: line => output.push(line) }), true);
    assert.deepEqual(output, ["This computer's time zone is America/New_York, but your Brain's daily imports use America/Phoenix. " +
      "Nothing was changed. Set the computer back to America/Phoenix and run the update again. " +
      "If you moved for good, say \"Help with my Brain\"."]);
  });
}
