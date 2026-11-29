import assert from "node:assert/strict";
import test from "node:test";
import { freshnessVerdicts } from "../acceptance.mjs";

const gmail = { name: "Gmail", state: "ok" };
const drive = { name: "Drive", state: "ok" };
const verdicts = (...sources) => freshnessVerdicts({ ok: true, payload: { sources } });

test("a Drive review hold fails freshness and explains the hold", () => {
  const [headline, row] = verdicts(gmail, { ...drive, state: "review" });
  assert.equal(headline.status, "fail");
  assert.match(headline.detail, /1 of 2 scheduled source\(s\).*Drive/);
  assert.equal(row?.name, "freshness: Drive");
  assert.equal(row?.status, "fail");
  assert.match(row.detail, /held for review.*not current/);
});

test("healthy Gmail and Drive pass freshness", () => {
  const [headline, ...rows] = verdicts(gmail, drive);
  assert.equal(headline.status, "pass");
  assert.equal(headline.detail, "2 of 2 scheduled source(s) current");
  assert.deepEqual(rows, []);
});

for (const [state, headlineStatus, rowStatus, detail] of [
  ["broken", "fail", "fail", /1 of 2 scheduled source\(s\).*Drive/],
  ["stale", "fail", "fail", /1 of 2 scheduled source\(s\).*Drive \(3d\)/],
  ["unscheduled", "pass", "warn", /1 of 1 scheduled source\(s\) current \(1 unscheduled\)/],
]) {
  test(`a ${state} source keeps its freshness verdict`, () => {
    const [headline, row] = verdicts(gmail, { ...drive, state, days_since_ingest: 3 });
    assert.equal(headline.status, headlineStatus);
    assert.match(headline.detail, detail);
    assert.equal(row?.name, "freshness: Drive");
    assert.equal(row?.status, rowStatus);
  });
}
