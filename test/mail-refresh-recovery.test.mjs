import test from "node:test";
import { DriveError } from "../connectors/google-drive.mjs";
import assert from "node:assert/strict";
import { fixture, storeReadableGmail } from "./helpers/gmail-batch-fixture.mjs";
import { openRecentGmailWindow } from "../operations/gmail-batch-window.mjs";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { freshnessReport, sourceInventory } from "../worker/src/lib/store-d1.js";
import { inventoryOwnerSourceStatus } from "../worker/src/lib/owner-source-status.js";

const start = Date.parse("2026-12-22T12:00:00Z");
const recent = { recentOnly: true, dailyRecent: true, deferGmailRemovals: true, allowPartialRefresh: true,
  ingestNowMs: () => start, ingestDeadlineAt: start + 300_000 };

test("a policy change after remote acceptance rechecks eligibility and exact parts before resuming", () => fixture(async f => {
  f.options = recent;
  f.messagePage = () => ({ ids: ["sent", "excluded", "waiting", "edge"], nextPageToken: null });
  f.setState({ ...f.state(), done: { "gmail:edge": "revision" } });
  f.beforeSave = () => {
    if (f.remoteParts.size) throw Object.assign(new Error("interrupted after store"), { code: "EIO" });
  };
  const stopped = await f.once();
  assert.ok(stopped.error);
  assert.deepEqual([...f.remoteParts.keys()], ["sent"]);
  assert.equal(stopped.state.done["gmail:sent"], undefined);
  assert.ok(stopped.state.gmail_recent_window.remaining_ids.includes("sent"));
  const before = f.policyReads.length;
  f.beforeSave = null;
  f.setSince("2026-12-01");
  f.policy = id => id === "excluded" ? { allowed: false, policy_skip: true, skip: { id, reason: "outside current rules" } } : { allowed: true };
  const resumed = await f.once();
  assert.ifError(resumed.error);
  assert.deepEqual(f.policyReads.slice(before).sort(), ["excluded", "sent", "waiting"]);
  assert.ok(f.partProofCalls.flat().includes("sent"));
  assert.deepEqual(f.calls.flat(), ["sent", "waiting"]);
  assert.equal(resumed.state.done["gmail:sent"], "revision");
  assert.equal(resumed.state.history_id, "prior");
  assert.equal(resumed.state.gmail_recent_window, undefined);
}));

test("a new policy restarts a parked page beyond a saved prefix and survives sleep", () => fixture(async f => {
  const state = f.state(), old = "e".repeat(64);
  state.gmail_policy_fingerprint = old;
  const saved = Array.from({ length: 50 }, (_, i) => "settled-" + i);
  for (const id of [...saved, "edge"]) state.done["gmail:" + id] = "revision";
  state.gmail_recent_page = { policy: old, anchor: state.history_id, token: "old", listed: 50 };
  openRecentGmailWindow(state, ["waiting"], old, state.history_id, () => true).paged = true;
  f.setState(state);
  const calls = [];
  f.messagePage = (_, { pageToken }) => {
    calls.push(pageToken);
    return pageToken ? { ids: ["waiting", "behind", "edge"], nextPageToken: null }
      : { ids: saved, nextPageToken: "fresh" };
  };
  f.options = recent;
  let saves = 0;
  f.beforeSave = () => { if (++saves === 2) throw Object.assign(new Error("sleep"), { code: "EIO" }); };
  const stopped = await f.once();
  assert.equal(calls[0], null);
  assert.ok(stopped.error);
  assert.equal(stopped.state.gmail_recent_page?.token, "fresh");
  f.beforeSave = null;
  const resumed = await f.once();
  assert.ifError(resumed.error);
  assert.ok(calls.includes("fresh") && !calls.includes("old"));
  assert.deepEqual(f.calls.flat().sort(), ["behind", "waiting"]);
  assert.equal(resumed.state.gmail_policy_fingerprint, old);
  assert.equal(resumed.state.history_id, "prior");
}));

test("arrivals ahead of a parked mark survive a failed read followed by a refused mark", () => fixture(async f => {
  f.options = recent;
  const state = f.state(), policy = state.gmail_policy_fingerprint;
  state.gmail_policy_fingerprint = "old-policy";
  state.done = { "gmail:saved": "revision", "gmail:edge": "revision" };
  state.gmail_recent_page = { policy, anchor: state.history_id, token: "old", listed: 1 };
  f.setState(state);
  let tries = 0;
  f.messagePage = (_, { pageToken }) => {
    if (pageToken === "old") {
      if (++tries === 1) throw Object.assign(new Error("interrupted"), { code: "EIO" });
      throw new DriveError("expired mark", 400, "invalidArgument", { providerStatus: 400 });
    }
    return pageToken ? { ids: ["behind", "edge"], nextPageToken: null }
      : { ids: ["arrival", "saved"], nextPageToken: "fresh" };
  };
  const stopped = await f.once();
  assert.ok(stopped.error);
  assert.deepEqual(stopped.state.gmail_recent_window.remaining_ids, ["arrival"]);
  assert.equal(stopped.state.gmail_recent_page.token, "old");
  const resumed = await f.once();
  assert.ifError(resumed.error);
  assert.equal(tries, 2);
  assert.deepEqual(f.calls.flat().sort(), ["arrival", "behind"]);
  assert.equal(resumed.state.gmail_recent_page, undefined);
  assert.equal(resumed.state.history_id, "prior");
}));

test("a quiet check still reports older retries and reviews without disturbing them", () => fixture(async f => {
  const retry = { "gmail:retry": true }, review = { "gmail:review": true };
  f.setState({ ...f.state(), gmail_retry: retry, gmail_retry_review: review, done: { "gmail:edge": "revision" } });
  f.options = recent;
  f.messagePage = () => ({ ids: ["retry", "review", "edge"], nextPageToken: null });
  const quiet = await f.once();
  assert.ifError(quiet.error);
  assert.equal(f.listPages, 1);
  assert.equal(quiet.result.recent_only, "idle");
  assert.equal(quiet.result.held_for_retry, 1);
  assert.equal(quiet.result.gmail_review_count, 1);
  assert.deepEqual(quiet.state.gmail_retry, retry);
  assert.deepEqual(quiet.state.gmail_retry_review, review);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.receipts, []);
}));

// Every place says up to when the newest mail was read: from the start of that check, so a slow one claims nothing about its last minutes.
const newest = "The newest mail was last checked Tue, Dec 22, 2026, 12:00 PM UTC.";
const sentence = `Gmail is still being checked. ${newest} The full check is not finished yet, so some older emails may still be missing.`;
async function ownerLines(t) {
  const product = await createProductFixture();
  t.after(() => product.close());
  product.raw("INSERT INTO sources(name,kind,status,created_at,expected_refresh_seconds) VALUES ('gmail','gmail','ready','2026-01-01',86400)");
  storeReadableGmail(product, "arrival");
  return {
    async post(receipts) {
      assert.equal(receipts.length, 2);
      for (const receipt of receipts) {
        const response = await product.post("/api/admin/brain/source-receipt", receipt, { "X-Admin-Key": product.env.ADMIN_KEY });
        assert.equal(response.status, 200);
      }
    },
    async at(now) {
      const page = (await freshnessReport(product.env, { now })).sources.find(row => row.name === "gmail");
      const row = (await sourceInventory(product.env, { now })).rows.find(row => row.name === "gmail");
      return [page.owner_status, inventoryOwnerSourceStatus(row, { now, scheduled: true })];
    },
  };
}

for (const percent of [91, 92]) test(`newest status from the start of a slow check at ${percent}% storage`, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const lines = await ownerLines(t);
  await fixture(async f => {
    f.setState({ ...f.state(), gmail_policy_fingerprint: "old-policy", done: { "gmail:edge": "revision" } });
    f.options = { ...recent, ingestNowMs: Date.now };
    f.messagePage = () => {
      t.mock.timers.setTime(start + 60_000);
      return { ids: ["arrival", "edge"], nextPageToken: null };
    };
    f.receipts.push = function (receipt) {
      if (receipt.status === "indexing") receipt.storage_percent = percent;
      return Array.prototype.push.call(this, receipt);
    };
    const run = await f.once();
    assert.ifError(run.error);
    assert.deepEqual(f.calls, [["arrival"]]);
    assert.equal(f.receipts[0].storage_percent, percent);
    await lines.post(f.receipts);
    for (const status of await lines.at(start + 30 * 60_000 - 1)) {
      if (percent === 91) assert.equal(status.sentence, sentence);
      else {
        assert.equal(status.tier, "needs_you");
        assert.match(status.sentence, /make space/iu);
        assert.doesNotMatch(run.output + status.sentence, /Newest mail is current|newest mail was last checked/u);
      }
    }
    // A date does not run out, "is current" did.
    for (const status of await lines.at(start + 30 * 60_000)) {
      assert.doesNotMatch(status.sentence, /Newest mail is current/u);
      assert.equal(status.sentence.includes(newest), percent === 91);
    }
  });
});

for (const arrived of [true, false]) test(`later daily saves cannot restart the newest check clock, arrival=${arrived}`, async t => {
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const lines = await ownerLines(t);
  await fixture(async f => {
    f.setState({ ...f.state(), gmail_policy_fingerprint: "old-policy", done: { "gmail:edge": "revision" } });
    const turn = {};
    f.options = { dailyRecent: true, gmailAttachmentTurn: turn, ingestNowMs: Date.now,
      ingestDeadlineAt: start + 45 * 60_000, deferGmailRemovals: true };
    f.messagePage = (_, opts) => opts.pageSize === 50
      ? { ids: arrived ? ["arrival", "edge"] : ["edge"], nextPageToken: null }
      : { ids: [opts.pageToken ? "older" : "old"], nextPageToken: opts.pageToken ? "last" : "more" };
    const first = await f.once();
    assert.ifError(first.error);
    assert.equal(first.receipt.status, "ready");
    await lines.post(f.receipts.splice(0));
    t.mock.timers.setTime(start + 10 * 60_000);
    f.options.dailyRecent = false;
    const later = await f.once();
    assert.ifError(later.error);
    assert.ok(later.receipt.docs_added > 0);
    assert.match(later.receipt.detail, /newest_mail=1/u);
    await lines.post(f.receipts);
    for (const status of await lines.at(start + 29 * 60_000)) assert.equal(status.sentence === sentence, arrived);
    for (const status of await lines.at(start + 30 * 60_000)) {
      assert.doesNotMatch(status.sentence, /Newest mail is current/u);
      assert.equal(status.sentence.includes(newest), arrived, 'the start of the check that read the newest mail, not the later save');
    }
  });
});

test('both status views show the exact older count and date only the new-mail claim', async t=>{
  t.mock.timers.enable({apis:['Date'],now:start});
  const lines=await ownerLines(t);
  await fixture(async f=>{
    f.ids=['earlier'];
    await f.once();
    f.setSince('2026-12-01'); f.ids=[];
    f.options={allowPartialRefresh:true,deferGmailRemovals:true};
    // The walk after the rule change ends without this mail, so it waits for a fresh read.
    f.inventory=args=>args.singlePage?{families:new Set(),nextCursor:null}
      :new Set([...f.stored].filter(uid=>!args.uids||args.uids.includes(uid)));
    assert.equal((await f.once()).state.gmail_retry,undefined);
    const update=await f.once();
    f.inventory=null;
    assert.equal(update.state.gmail_retry['gmail:earlier'],true);
    f.receipts.length=0;
    f.options={...recent,mailCheckStartedAt:start};
    f.messagePage=()=>({ids:['arrival','earlier'],nextPageToken:null});
    const run=await f.once();
    assert.ifError(run.error);
    assert.ok(f.calls.flat().includes('arrival'));
    await lines.post(f.receipts);
    for(const minutes of [29,30])for(const status of await lines.at(start+minutes*60_000)){
      assert.equal(status.tier,'catching_up');
      assert.match(status.sentence,/not finished yet: 1 older email is still waiting\.$/);
      assert.ok(status.sentence.includes(newest),`${minutes} minutes: ${status.sentence}`);
      assert.doesNotMatch(status.sentence,/Newest mail is current/);
    }
  });
});
