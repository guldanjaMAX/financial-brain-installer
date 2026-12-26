// An update must not read the bank history twice. The timer of the published 0.4.80 Worker saved these made-up
// connections itself (helpers/published-bank-1224.mjs). The timer of this build goes on with the same rows.
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { DAY, goOn, published, worker } from "./helpers/published-bank-1224.mjs";

const build = await worker(fileURLToPath(new URL("../..", import.meta.url))), owners = published();
const day = time => new Date(time).toISOString().slice(0, 10), early = (date, days) => day(Date.parse(date) - days * DAY);
/** Every shown payment is in the books, and none is there twice. */
const booksHold = ({ shown, after }, from = 0) => assert.deepEqual([...after].sort(), shown.slice(from).sort());
const dates = ({ from, to }) => { const list = []; for (let at = Date.parse(from); at <= Date.parse(to); at += DAY) list.push(day(at)); return list; };
const windows = owner => owner.rows.simplefin_sync_windows.filter(row => row.state === "promoted" && row.errlist_json === "[]").map(row => ({ from: row.window_start, to: row.window_end }));

test("SimpleFIN, history loaded: the daily read asks for the last days only", async () => {
  const owner = owners.simplefin_finished, { backfill_start: first, backfill_next: next, backfill_end: last } = owner.rows.simplefin_connections[0];
  assert.ok(next > last && first < early(last, 700), "0.4.80 had read two years");
  const run = await goOn(build, "simplefin", owner, 4);
  assert.ok(run.asked.length >= 4 && run.asked.length <= 5, `${run.asked.length} requests in four days`);
  for (const asked of run.asked) assert.ok(asked.from >= early(asked.at, 3), `${asked.at} asked from ${asked.from}`);
  assert.equal(new Set(run.asked.map(asked => asked.at)).size, run.asked.length, "one request a day");
  booksHold(run, run.shown.length - run.after.length);
  assert.ok(run.before.length > 0 && run.after.length > run.before.length);
});

test("SimpleFIN, stopped in the history: it goes on at the saved day", async () => {
  const owner = owners.simplefin_loading, { backfill_start: first, backfill_next: next, backfill_end: last } = owner.rows.simplefin_connections[0];
  assert.ok(next > first && next < last, "0.4.80 stopped in the middle");
  const run = await goOn(build, "simplefin", owner, 5), history = run.asked.filter(asked => asked.from < early(asked.at, 3));
  // 0.4.80 reads the newest 90 days first and walks over them once more at the end. So does this build.
  const walked = new Set(windows(owner).filter(window => window.from < next).flatMap(dates));
  assert.deepEqual(history.flatMap(dates).filter(date => walked.has(date)), []);
  assert.equal(history[0].from, next);
  for (let n = 1; n < history.length; n++) assert.equal(history[n].from, day(Date.parse(history[n - 1].to) + DAY));
  assert.equal(history.at(-1).to, last);
  booksHold(run, run.shown.length - run.after.length);
});

test("Plaid, history loaded: every read starts at the saved place", async () => {
  const owner = owners.plaid_finished, place = Number(owner.rows.bank_feed_items[0].cursor.slice(6));
  assert.ok(place >= 12);
  const run = await goOn(build, "plaid", owner, 4);
  assert.ok(run.asked.length >= 4);
  assert.deepEqual(run.asked.filter(asked => asked.from < place), []);
  assert.equal(run.asked.reduce((sum, asked) => sum + asked.count, 0), run.shown.length - place, "each new payment came once");
  booksHold(run);
});

test("Plaid, stopped in the first read: the saved pages are kept and the next page is asked", async () => {
  const owner = owners.plaid_loading, kept = owner.rows.plaid_sync_stage_transactions.length;
  assert.equal(owner.rows.bank_feed_items[0].cursor, null);
  assert.equal(kept, 6);
  const run = await goOn(build, "plaid", owner, 2);
  assert.equal(run.asked[0].from, kept);
  assert.equal(run.asked.reduce((sum, asked) => sum + asked.count, 0), run.shown.length - kept, "each open payment came once");
  booksHold(run);
});
