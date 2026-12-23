// "Are any bank transactions or dates missing this month?" looked at connected
// accounts only. An account loaded from files, with weeks missing, was not
// mentioned, so the answer read as if everything had been checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProductFixture, seedOwnedEntity } from "./product-contract-fixture.mjs";

const NOW = Date.parse("2031-04-08T15:30:00Z"), AT = "2031-04-01T00:00:00Z";

async function ask(t, accounts, question = "Are any bank transactions or dates missing this month?") {
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network forbidden"); });
  const f = await createProductFixture({ env: { BRAIN_TIMEZONE: "America/Phoenix" } });
  try {
    seedOwnedEntity(f, "yard", "Made-up Yard");
    for (const { slug, label, mask = null, mode = "manual", days, to = null, status = "open" } of accounts) {
      f.raw(`INSERT INTO fin_accounts(account_slug,entity_slug,label,mask,account_kind,balance_role,currency,feed_mode,status,provenance,basis_state,recorded_at)
        VALUES (?,'yard',?,?,'checking','asset','USD',?,?,'owner_stated','confirmed',?)`, slug, label, mask, mode, status, AT);
      for (const [i, day] of days.entries()) f.raw(`INSERT INTO fin_transactions(txn_uid,account_slug,posted_on,amount_minor,direction,currency,description,provenance,basis_state,recorded_at)
        VALUES (?,?,?,1000,'inflow','USD','Made-up entry','owner_stated','confirmed',?)`, `${slug}-${i}`, slug, day, AT);
      if (to) f.raw(`INSERT INTO fin_account_coverage (account_slug,coverage_status,covered_from,covered_to,computed_at,provenance,basis_state,recorded_at)
        VALUES (?,'partial',?,?,?,'owner_stated','confirmed',?)`, slug, days[0], to, AT, AT);
    }
    return (await (await f.post("/api/rag/think", { q: question }, { "X-Admin-Key": f.env.ADMIN_KEY })).json()).answer;
  } finally { f.close(); }
}

test("a file account that stops before today says where, and which month is empty", async t => {
  const answer = await ask(t, [{ slug: "yard", label: "Yard checking", mask: "7788", days: ["2030-12-05", "2031-01-09", "2031-03-12"], to: "2031-03-31" }]);
  assert.match(answer, /Yard checking ending 7788 is loaded from files, not from a bank connection\. Its records stop at 2031-03-31; later days are not loaded\. No entries are saved for 2031-02 \[1\]\./);
});

test("without a statement end the last entry is the limit, and digits in the name are not said twice", async t => {
  const answer = await ask(t, [{ slug: "yard", label: "account ending 7788", mask: "7788", days: ["2031-02-05", "2031-03-12"] }]);
  assert.match(answer, /^Account ending 7788 is loaded from files.*stop at 2031-03-12; later days are not loaded \[1\]\./);
});

test("connected, closed and current accounts get no such line", async t => {
  const answer = await ask(t, [{ slug: "live", label: "Fed account", mode: "live", days: ["2031-01-02"] },
    { slug: "shut", label: "Shut account", status: "closed", days: ["2030-01-02"] },
    { slug: "now", label: "Current file account", days: ["2031-03-02", "2031-04-08"] }]);
  assert.doesNotMatch(answer, /loaded from files, not/);
});

test("the answer about data that is out of date holds the same line", async t => {
  const answer = await ask(t, [{ slug: "yard", label: "Yard checking", mask: "7788", days: ["2031-02-05"] }], "What data is missing or out of date in my brain?");
  assert.match(answer, /Yard checking ending 7788 is loaded from files.*stop at 2031-02-05/);
});
