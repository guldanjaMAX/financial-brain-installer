// "When is my next call with ...?" A calendar entry named "Intro call", "1:1" or
// "Kickoff meeting" is filed as somebody's memory by its title. The date guard
// ignored such entries, so it threw away every true answer about them.
// Made-up owner and client; the real connector builds every entry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProductFixture } from "./product-contract-fixture.mjs";
import { buildEnvelope } from "../../connectors/google-calendar.mjs";
import { applyTemporalVeto } from "../src/lib/temporal-guard.js";

const NOW = Date.parse("2031-04-07T19:45:00Z"); // Monday 12:45 PM in Phoenix
const people = { attendees: [{ displayName: "Priya Raman", email: "praman@harborpine.invalid" }] };
const entry = (id, summary, extra = {}) => ({ ...buildEnvelope({
  id, summary, status: "confirmed", updated: "2031-04-01T10:00:00Z", ...people,
  start: { dateTime: "2031-04-08T14:00:00-07:00", timeZone: "America/Phoenix" },
  end: { dateTime: "2031-04-08T14:45:00-07:00", timeZone: "America/Phoenix" }, ...extra,
}, { sourceName: "calendar" }).envelope });
const at = (day, time) => ({ start: { dateTime: `${day}T${time}:00-07:00` }, end: { dateTime: `${day}T${time}:30-07:00` } });

/** Load the entries, ask, and let an approving checker leave the date guard as the only judge. */
async function ask(t, { question, answer, docs, filtered = true }) {
  t.mock.method(Date, "now", () => NOW);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network forbidden"); });
  let draft = "", checks = 0;
  const fixture = await createProductFixture({ env: { BRAIN_TIMEZONE: "America/Phoenix", AI: { async run(model, input) {
    if (model.includes("bge-")) return { data: [[0.1, 0.2, 0.3]] };
    if (String(input.messages?.[0]?.content).includes("verify a proposed answer")) {
      checks++;
      return { response: { supported: true, complete: true, conflicts: [], reason: "made-up approval",
        evidence: [...draft.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])) } };
    }
    const prompt = input.messages.map(message => message.content).join("\n");
    draft = answer.replace(/\{([^}]+)\}/g, (_, title) => {
      const heading = prompt.split("\n").find(line => line.startsWith("[") && line.includes(`) ${title}`));
      assert.ok(heading, "the calendar entry reaches the answer model");
      return heading.match(/^\[\d+\]/)[0];
    });
    return { response: draft };
  } } } });
  try {
    fixture.raw("INSERT INTO sources(name,kind,status,created_at) VALUES ('calendar','calendar','ready','2031-04-01')");
    const loaded = await fixture.post("/api/admin/brain/ingest/batch", { docs }, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    assert.deepEqual((await loaded.json()).results.map(row => row.status), docs.map(() => "created"));
    fixture.env.VECTORIZE.query = async () => ({ matches: fixture.rows("SELECT chunk_uid AS id FROM chunks") });
    // A date filter keeps all the seeded events but routes the question through
    // document retrieval, where a model draft actually reaches the date guard.
    const reply = await fixture.post("/api/rag/think", { q: question, limit: 20, ...(filtered ? { from: "2031-04-01" } : {}) }, { "X-Admin-Key": fixture.env.ADMIN_KEY });
    assert.equal(reply.status, 200);
    const body = await reply.json();
    if (filtered) {
      assert.ok(draft && checks > 0, "the model drafted an answer and the verifier approved it");
    } else {
      assert.ok(body.calendar);
      assert.equal(draft, "");
      assert.equal(checks, 0);
    }
    return body;
  } finally { fixture.close(); }
}

for (const [title, kind] of [["Harbor & Pine intro call", "call"], ["1:1 with Priya Raman", "meeting"],
  ["Kickoff meeting", "meeting"], ["Standup", "meeting"], ["Interview: Priya Raman", "session"]]) {
  test(`the true start of "${title}" is accepted`, async t => {
    const body = await ask(t, { question: `When is my next ${kind} with Priya Raman?`,
      answer: `Your next ${kind} with Priya Raman is on April 8, 2031 at 2:00 PM {${title}}.`, docs: [entry("e1", title)] });
    assert.equal(body.evidence_gate.supported, true, body.evidence_gate.reason);
    assert.equal(body.gaps.some(gap => gap.type === "temporal_conflict"), false);
  });
}

test("a wrong time, a call that is over and a later call named as next are still refused", async t => {
  const question = "When is my next call with Priya Raman?";
  const said = (day, time, title) => `Your next call with Priya Raman is on ${day} at ${time} {${title}}.`;
  for (const [why, answer, docs] of [
    ["4:00 PM is not in the entry", said("April 8, 2031", "4:00 PM", "Intro call"), [entry("e1", "Intro call")]],
    ["that call is over", said("April 4, 2031", "2:00 PM", "Intro call"), [entry("e2", "Intro call", at("2031-04-04", "14:00"))]],
    // Before, the earlier entry was invisible to the guard for the same reason.
    ["there is a call the day before", said("April 9, 2031", "9:00 AM", "Second call"),
      [entry("e3", "Second call", at("2031-04-09", "09:00")), entry("e4", "First call")]],
  ]) {
    const body = await ask(t, { question, answer, docs });
    assert.equal(body.evidence_gate.supported, false, why);
    assert.equal(body.gaps.some(gap => gap.type === "temporal_conflict"), true, why);
    // The ordinary owner route reads the calendar directly. Check the actual
    // answer as well as the guard on the independent document route.
    const direct = await ask(t, { question, answer, docs, filtered: false });
    assert.equal(direct.evidence_gate.supported, true, why);
    assert.match(direct.answer, /Coverage:[\s\S]*Missing or counted twice:[\s\S]*Estimates:[\s\S]*How to check:/);
    assert.doesNotMatch(direct.answer, /4:00 PM|Confidence:|\d+%/);
    const lead = direct.answer.split("\n")[0];
    if (docs.length === 2) {
      assert.match(lead, /First call.*April 8.*2:00 PM/);
      assert.doesNotMatch(lead, /Second call/);
      assert.match(direct.answer, /After that:.*Second call/);
    } else if (answer.includes("April 4")) {
      assert.match(lead, /Nothing .*coming up/);
    } else {
      assert.match(lead, /Intro call.*April 8.*2:00 PM/);
    }
  }
});

test("call notes and entries written by an assistant still do not set the next date", () => {
  const doc = { n: 1, title: "Intro call with Priya Raman", snippet: "Call with Priya Raman on April 8, 2031 at 2:00 PM.",
    ts: "2031-04-08", occurred_at: "2031-04-08T21:00:00Z", date_reliable: true, text_source: "native", text_reliable: true,
    authority: { eligible: true, tier: "T4" } };
  const verdict = extra => applyTemporalVeto({ question: "When is my next call with Priya Raman?",
    answer: "Your next call with Priya Raman is on April 8, 2031 at 2:00 PM [1].", now: NOW, timeZone: "America/Phoenix",
    evidenceGate: { supported: true, complete: true, evidence: [1] }, docs: [{ ...doc, ...extra }] }).evidenceGate.supported;
  assert.equal(verdict({ date_source: "calendar:event_start" }), true, "control: the calendar entry itself");
  assert.equal(verdict({ date_source: "zoom:start_time" }), false, "a record of a call is a memory");
  assert.equal(verdict({ date_source: "calendar:event_start", lineage: { kind: "agent_derived" } }), false);
  assert.equal(verdict({ date_source: "calendar:event_start", authority: { eligible: false, tier: "T4" } }), false);
  assert.equal(verdict({ date_source: "calendar:event_start", calendar_status: "cancelled" }), false);
});
