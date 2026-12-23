// "What data is out of date in my brain?" named two sources "This source" and
// said of a bank that was read this morning that its last update is unknown.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProductFixture } from "./product-contract-fixture.mjs";

const NOW = Date.parse("2031-04-08T15:30:00Z");

async function ask(t, sources) {
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network forbidden"); });
  const fixture = await createProductFixture();
  try {
    for (const [name, kind, status, last, sweep, every] of sources) {
      fixture.sqlite.prepare(`INSERT INTO sources(name,kind,status,created_at,last_ingest_at,last_complete_sweep_at,expected_refresh_seconds)
        VALUES (?,?,?,'2031-03-01T00:00:00.000Z',?,?,?)`).run(name, kind, status, last, sweep, every);
    }
    const reply = await fixture.post("/api/rag/think", { q: "What data is missing or out of date in my brain?" }, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    return (await reply.json()).answer;
  } finally { fixture.close(); }
}

test("a bank read this morning gives the day of that read", async t => {
  const answer = await ask(t, [["bank_activity", "bank_activity", "ready", "2031-04-08T13:00:00.000Z", null, 86400]]);
  assert.match(answer, /Bank activity is up to date\. Last successful update 2031-04-08 \[1\]\./);
});

test("a bank that never finished an update still says unknown", async t => {
  const answer = await ask(t, [["bank_activity", "bank_activity", "ready", null, null, 86400]]);
  assert.match(answer, /Bank activity.*Last successful update unknown \[1\]/);
});

test("meeting notes and the owner's own notes are called by name", async t => {
  const answer = await ask(t, [["granola", "granola", "pending", null, null, 86400],
    ["owner-notes", "owner-notes", "ready", "2031-03-28T15:00:00.000Z", "2031-03-28T15:00:00.000Z", null]]);
  assert.doesNotMatch(answer, /This source/);
  assert.match(answer, /Granola/);
  assert.match(answer, /Notes you saved are kept as you wrote them; the last one was saved 11 days ago\./);
  assert.doesNotMatch(answer, /add it again/, "a saved note has no newer copy to add");
});
