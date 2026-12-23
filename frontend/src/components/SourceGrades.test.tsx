import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { overview } from "../lib/owner-screens";
import { SourceCoverage } from "./Home";
import { Trust } from "./Ask";
import type { Answer, SystemStatus } from "../lib/api";
import { finalizeDocumentAnswer } from "../../../worker/src/lib/document-answer.js";

const delayed = { tier: "needs_you", label: "Needs you", delayed: true, sentence: "Gmail last updated 3 days ago." };
const summary = "In your Brain, 1 source is behind.";
const system = { sources: [{ kind: "gmail", state: "broken", label: "Gmail", owner_status: delayed }],
  source_status_summary: summary, unavailable: [] } as unknown as SystemStatus;

it("shows a delayed check as behind while keeping genuine actions visible", () => {
  const banks = { configured: true, connections: [] };
  const connections = [{ name: "Claude", client_id: "c", connected_at: 0, last_used_at: 0, can_write: false }];
  expect(overview(banks, system, connections, 0)).toBe(summary);
  expect(overview(banks, system, connections, 1)).toBe("A connection needs your attention.");
});

it("the source list shows the summary without adding an action badge to a delayed check", () => {
  const html = renderToStaticMarkup(<SourceCoverage status={system} />);
  expect(html).toContain(delayed.sentence);
  expect(html).toContain(summary);
  expect(html).not.toContain("Needs you");
});

it("the visible answer caution names the gap without repeating the technician list", () => {
  const detail = "10 files could not be fully read: 6 too large, 4 unsupported.";
  const answer = finalizeDocumentAnswer({ question: "When is the review?", searchComplete: true,
    docs: [{ n: 1, source: "drive", title: "Schedule", snippet: "The review is on Friday.",
      ts: "2026-12-17", text_reliable: true, date_reliable: true, read_complete: true }],
    gaps: [{ type: "history_unproven", reason_code: "unread_inputs", detail, missing: detail }] });
  expect(answer.confidence.missing).toContain(detail);
  const html = renderToStaticMarkup(<Trust answer={answer as Answer} />);
  expect(html).toContain("could not be fully read");
  expect(html).not.toMatch(/6 too large|4 unsupported|confidence|\d+%/i);
});

import { ConnectionSource } from "./OwnerConnections";
it("shows a check separately from a dated record on both source lists, even when there are no documents", () => {
  const timing = "Last checked 2027-01-16 12:00 UTC. Newest dated item 2026-11-30 12:00 UTC.";
  for (const documents of [0, 3]) {
    const source = { ...system.sources![0], documents, days_since_ingest: 46, timing };
    for (const html of [renderToStaticMarkup(<ConnectionSource source={source} />),
      renderToStaticMarkup(<SourceCoverage status={{ ...system, sources: [source] }} />)]) {
      expect(html).toContain(timing);
      expect(html).not.toMatch(/Last received records|read 46 days ago/);
    }
  }
});
