import { ownerSourceStatus } from "../../../worker/src/lib/owner-source-status.js";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FinanceScopeProvider } from "./FinanceScope";
import { AttentionList, FirstFinancialEntityPrompt, Glance, Home, needsFirstFinancialEntity, pendingCountLabel, PhaseNotice, SourceCoverage, SourceCoverageDetailView, SourceChip, SystemProblems } from "./Home";
import { CashSection } from "./ThisYear";
import { UnsortedReview } from "./AddReview";
import type { FinSnapshot } from "../lib/api";
import { derivePhase, phraseFor } from "../lib/phase";

describe("home composition", () => {
  it("shows two search counts without a percentage bar while meaning search catches up", () => {
    const status = {
      status: "ok",
      accepting_documents: true,
      documents: 12,
      unavailable: [],
      sources: [],
      vectors: {
        ready: false, expected: 48_000, visible: 12_400,
        pending: 35_600, pending_is_capped: false, percent_visible: 25,
      },
    } as never;

    const html = renderToStaticMarkup(<PhaseNotice phase="indexing" status={status} />);
    expect(html).toContain("Meaning search covers 12,400 of 48,000 chunks; keyword search covers all");
    expect(html).toContain("Keyword search covers everything");
    expect(html).not.toContain("25%");
    expect(html).not.toContain("width:");
    expect(html).not.toContain("rounded-full overflow-hidden");
  });

  it("shows counting without a bar or percentage when the meaning-search total is unknown", () => {
    const status = {
      status: "ok",
      accepting_documents: true,
      documents: 12,
      unavailable: [],
      sources: [],
      vectors: {
        ready: false, expected: null, visible: 12_400,
        pending: 10_001, pending_is_capped: true, percent_visible: null,
      },
    } as never;

    const html = renderToStaticMarkup(<PhaseNotice phase="indexing" status={status} />);
    expect(html).toContain("Meaning search is still counting chunks; keyword search covers all");
    expect(html).not.toMatch(/\d+%/);
    expect(html).not.toContain("width:");
  });

  it("shows no meaning-search catch-up line when every chunk is visible", () => {
    const status = {
      status: "ok",
      accepting_documents: true,
      documents: 12,
      unavailable: [],
      sources: [],
      vectors: {
        ready: true, expected: 48_000, visible: 48_000,
        pending: 0, pending_is_capped: false, percent_visible: 100,
      },
    } as never;
    const html = renderToStaticMarkup(<PhaseNotice phase="ready" status={status} />);
    expect(html).not.toContain("Meaning search covers");
    expect(html).not.toContain("Meaning search is still counting");
  });

  it("explains that questions can start during indexing without inventing a completion time", () => {
    const html = renderToStaticMarkup(<PhaseNotice phase="indexing" status={null} />);
    expect(html).toContain("You can ask questions now");
    expect(html).toContain("differently worded records may not appear");
    expect(html).not.toMatch(/\d+ minutes|\d+%/);
  });

  it("gives an empty Brain a concrete next step without claiming records were loaded", () => {
    const html = renderToStaticMarkup(<PhaseNotice phase="empty" status={null} />);
    expect(html).toContain("To add your first files or email, say “Help with my Brain” in Claude.");
    expect(html).toContain("has not read anything yet");
    expect(html).not.toContain("href=\"#brain-status\"");
  });

  it("renders partial diagnostics with measured records as uncertainty and a next step", () => {
    const status = {
      status: "ok",
      accepting_documents: true,
      documents: 12,
      unavailable: ["diagnose"],
      sources: [],
      vectors: null,
    } as never;

    const phase = derivePhase(status);
    const html = renderToStaticMarkup(<PhaseNotice phase={phase} status={status} />);

    expect(phase).toBe("coverage_unknown");
    expect(html).toContain("status check is incomplete");
    expect(html).toContain("Try the status check again");
    expect(html).not.toContain("still loading");
    expect(html).not.toContain("will finish once loading settles");
    expect(html).not.toContain("could not be reached");
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('role="status"');
  });

  it("renders a capped vector queue as a lower bound rather than an exact count", () => {
    expect(pendingCountLabel(10_001, true)).toBe("10,000+");
    expect(pendingCountLabel(105, false)).toBe("105");
  });

  it("reserves the red Problem treatment for critical findings", () => {
    const status = {
      documents: 3,
      problems: [
        { id: "undated", area: "coverage", severity: "warn", count: 3, title: "technical date warning", detail: "operator detail" },
        { id: "damaged", area: "integrity", severity: "crit", count: 1, title: "A critical finding", detail: "Critical detail" },
      ],
    } as never;

    const html = renderToStaticMarkup(<SystemProblems status={status} />);

    expect(html).toContain("Some documents have no date (3 of 3)");
    expect(html).toContain("Questions like &#x27;what&#x27;s the latest?&#x27; can only use dated documents. Nothing is wrong with your Brain.");
    expect(html).toContain("Worth knowing");
    expect(html.match(/Problem/g)).toHaveLength(1);
    expect(html).not.toContain("This is not an owner remedy");

    const phase = derivePhase({
      status: "ok",
      accepting_documents: true,
      documents: 3,
      unavailable: [],
      sources: [],
      vectors: { ready: true, expected: 3, visible: 3, pending: 0, pending_is_capped: false, percent_visible: 100 },
      problem_counts: { crit: 0, warn: 1, info: 0 },
      problems: status.problems.slice(0, 1),
    });
    expect(phase).toBe("ready");
  });

  it("keeps integrity warnings in the installer-owned problems phase", () => {
    const integrityWarning = {
      id: "chunk_document_source_mismatch",
      area: "integrity",
      severity: "warn",
      count: 1,
      title: "Chunk source does not match its document",
      detail: "Source filters and provenance can still be misleading.",
      fix_owner: "installer",
    } as const;
    const status = {
      status: "ok",
      accepting_documents: true,
      documents: 3,
      unavailable: [],
      sources: [],
      vectors: { ready: true, expected: 3, visible: 3, pending: 0, pending_is_capped: false, percent_visible: 100 },
      problem_counts: { crit: 0, warn: 1, info: 0 },
      problems: [integrityWarning],
    };

    expect(status.problems).toContain(integrityWarning);
    const phase = derivePhase(status);
    expect(phase).toBe("problems");
    expect(phraseFor(phase, status)).toBe("You can ask questions from the records your Brain has saved.");
    const html = renderToStaticMarkup(<PhaseNotice phase={phase} status={status} />);
    expect(html).toContain('href="#brain-status"');
    expect(renderToStaticMarkup(<SystemProblems status={status} />)).toContain('id="brain-status"');
  });

  it("mounts durable change history before financial reads resolve", () => {
    const html = renderToStaticMarkup(
      <FinanceScopeProvider><Home /></FinanceScopeProvider>,
    );
    expect(html).toContain("What changed");
    expect(html).not.toContain("visit-to-visit change history is not available");
  });

  it("gives every owner-action row an explicit destination", () => {
    const snapshot = {
      ledger_installed: true,
      deadlines: [{
        deadline_uid: "deadline-1", entity_slug: "mesa", item: "File the return",
        due_date: "2026-10-15", owner_party: "owner", waiting_on: null,
        urgency: "asap", basis_state: "confirmed", consequence: null,
      }],
      exceptions: [{
        exception_uid: "exception-1", entity_slug: "mesa", issue: "Choose a category",
        amount_minor: null, currency: "USD", waiting_on: null,
      }],
      documents: [],
      reconciliations: [],
    } as unknown as FinSnapshot;
    const html = renderToStaticMarkup(
      <AttentionList snapshot={snapshot} entities={[]} scopeName="Mesa Coffee" onNavigate={() => undefined} />,
    );
    expect(html).toContain("Open This Year");
    expect(html).toContain("Open Add &amp; Review");
    expect(html).toContain("min-w-[min(100%,15rem)] flex-1");
    expect(html).not.toContain("flex-wrap shrink-0");
  });

  it("gives a brand-new owner one plain-language path to the reviewed entity form", () => {
    const html = renderToStaticMarkup(<FirstFinancialEntityPrompt onStart={() => undefined} />);

    expect(html).toContain("Start with one part of your finances");
    expect(html).not.toContain("will not guess");
    expect(html).toContain("Add your first person or business");
    expect(html).toContain("STEP 1 of 2");
    expect(html).toContain("bg-card");
    expect(html).not.toContain("bg-amber");
    expect(html).not.toContain("entity_slug");
  });

  it("never mistakes an unselected existing entity or Whole Brain choice for a brand-new Brain", () => {
    const existing = [{
      entity_slug: "example-business",
      label: "Example Business",
      legal_name: "Example Business",
      kind: "business",
      status: "active",
      relationship: "owned",
      counterparty: false,
    }];

    expect(needsFirstFinancialEntity("required", [])).toBe(true);
    expect(needsFirstFinancialEntity("required", existing)).toBe(false);
    expect(needsFirstFinancialEntity("selected", [])).toBe(false);
  });

  it("names unreadable documents and keeps source state out of the owner status", () => {
    const snapshot = {
      ledger_installed: true,
      deadlines: [],
      exceptions: [],
      documents: [{
        fin_doc_uid: "doc-1", entity_slug: "mesa", title: "Receipt scan",
        readable: false, unreadable_reason: "image too dark", availability: "have_it",
      }],
      reconciliations: [],
    } as unknown as FinSnapshot;
    const documents = renderToStaticMarkup(
      <AttentionList snapshot={snapshot} entities={[]} scopeName="Mesa Coffee" />,
    );
    const source = renderToStaticMarkup(<SourceChip state="stale" />);

    expect(documents).toContain("Unreadable copy");
    expect(documents).toContain("This copy could not be read");
    expect(source).toBe("");
  });
});

describe("a rounded bank balance never reads as exact", () => {
  const cash = (rounded: number | undefined) => ({
    ledger_installed: true,
    cash: {
      as_of: "2026-09-20", total_minor: 2536298, currency: "USD", mixed_currency: false,
      covered: [
        { account_slug: "fixture-checking", label: "Checking", amount_minor: 11000, currency: "USD", as_of: "2026-09-20", minor_rounded: false },
        { account_slug: "fixture-savings", label: "Savings", amount_minor: 2525298, currency: "USD", as_of: "2026-09-20", minor_rounded: rounded === 1 },
      ],
      missing: [], excluded: [], accounts_covered: 2, accounts_considered: 2, complete: true,
      ...(rounded === undefined ? {} : { rounded_accounts: rounded }),
    },
  }) as unknown as FinSnapshot;

  it("names the removed account and last date beside current cash on both screens", () => {
    const snapshot = cash(0);
    snapshot.cash!.removed = [{ account_slug: "old", label: "Old savings", reason: "bank_removed", last_confirmed_as_of: "2026-09-19" }];
    for (const html of [renderToStaticMarkup(<Glance snapshot={snapshot} scopeName="Household" />),
      renderToStaticMarkup(<CashSection snapshot={snapshot} />)]) {
      expect(html).toContain("25,362.98");
      expect(html).toMatch(/Old savings.*bank removed.*Sep.*19/i);
    }
  });

  it("names the rounded balance on Home and on This Year", () => {
    const home = renderToStaticMarkup(<Glance snapshot={cash(1)} scopeName="Fixture Household" />);
    const year = renderToStaticMarkup(<CashSection snapshot={cash(1)} />);
    for (const html of [home, year]) {
      expect(html).toContain("Rounded: 1 balance came from the bank with more decimal places than the currency uses");
      expect(html).toContain("not exact");
    }
  });

  it("stays silent for an exact total and for an older Brain that sends no count", () => {
    for (const snapshot of [cash(0), cash(undefined)]) {
      expect(renderToStaticMarkup(<Glance snapshot={snapshot} scopeName="Fixture Household" />)).not.toContain("Rounded:");
      expect(renderToStaticMarkup(<CashSection snapshot={snapshot} />)).not.toContain("Rounded:");
    }
  });

  it("names rounded lines inside an uncategorized spending total", () => {
    const snapshot = {
      ledger_installed: true,
      accounts: [{ account_slug: "fixture-card", label: "Card", account_kind: "card", balance_role: "liability" }],
      unsorted_spending: [{
        account_slug: "fixture-card", currency: "USD", outflow_minor: 2470,
        counted_lines: 3, unreadable_lines: 0, rounded_lines: 2,
      }],
    } as unknown as FinSnapshot;
    expect(renderToStaticMarkup(<UnsortedReview snapshot={snapshot} />)).toContain("Rounded: 2 lines came from the bank");
  });
});


describe("owner coverage text", () => {
  it("shows source names and saved records without printing connector states or zero counts", () => {
    const status = {
      sources: [
        { label: "Email", kind: "gmail", state: "broken", documents: 7, reason: "Gmail refresh error" },
        { label: "Drive", kind: "drive", state: "error", documents: 0, reason: "Drive sync failed" },
        { label: "Calendar", kind: "calendar", state: "never_synced", documents: 0, reason: "Calendar was refused" },
      ],
      problems: [{ id: "empty_source", title: "Source error", detail: "0 documents", severity: "warn" }],
    } as unknown as SystemStatus;
    const html = renderToStaticMarkup(<><SourceCoverage status={status} /><SystemProblems status={status} /></>);
    expect(html).toContain("Email");
    expect(html).toContain("7 documents");
    expect(html).toContain("Drive");
    expect(html).toContain("Calendar");
    expect(html).not.toMatch(/\b(?:error|failed|broken|problem|issue|warning|refused|0 documents)\b/i);
  });

  it("renders both January receipt bounds in the facts and adjacent caveat", () => {
    const coverage = {
      starter_context: { state: "ready" }, live_updates: { state: "current" },
      history: { state: "running" }, meaning_search: { state: "ready" },
      confirmed_range: { from: "2027-01-01T00:00:00.000Z", through: "2027-01-31T23:59:59.000Z" },
      target_range: { from: null, through: null }, current_window: null,
      counts: { seen: 73, accepted: 73, refused: 0, failed: 0 },
      last_progress_at: null, projection_pending: 0, waiting_on_owner_machine: false,
    } as const;
    const html = renderToStaticMarkup(<SourceCoverageDetailView label="Email" coverage={coverage} />);
    expect(html).toContain("73 accepted");
    expect(html.match(/Jan 1, 2027/g)).toHaveLength(2);
    expect(html.match(/Jan 31, 2027/g)).toHaveLength(2);
    expect(html).not.toContain("onward");
    expect(html).toContain("outside this range remains unproven");
    expect(html).toContain("<details");
    expect(html).toContain(">Details</summary>");
    expect(html).not.toMatch(/<details[^>]*\bopen(?:[ =>])/);
  });

  it("shows when a source last made progress", () => {
    const coverage = {
      starter_context: { state: "ready" }, live_updates: { state: "current" },
      history: { state: "running" }, meaning_search: { state: "projecting" },
      confirmed_range: { from: null, through: null },
      target_range: { from: null, through: null }, current_window: null,
      counts: { seen: 73, accepted: 72, refused: 1, failed: 2 },
      last_progress_at: "2027-01-15T23:59:00.000Z",
      projection_pending: 1, waiting_on_owner_machine: false,
    } as const;
    const html = renderToStaticMarkup(<SourceCoverageDetailView label="Email" coverage={coverage} />);
    expect(html).toContain("Last progress Jan 15, 2027");
    expect(html).not.toMatch(/\b(?:error|failed|broken|problem|issue|warning|refused)\b/i);
  });
});


describe("calm source status", () => {
  const now = Date.parse("2026-12-05T15:00:00.000Z");
  const base = { name: "gmail", kind: "gmail", state: "ok", documents: 10000,
    days_since_ingest: 0, last_good_run_at: "2026-12-05T14:00:00.000Z",
    gmail_unreadable_count: 22, gmail_set_aside_count: 22, gmail_set_aside_reasons: { malformed_mime: 22 } };
  for (const { label, source, expected, absent } of [
    { label: "small omissions", source: base, expected: /OK[\s\S]*22 emails|22 emails[\s\S]*OK/, absent: /Needs you/ },
    { label: "backlog with a date", source: { ...base, name: "drive", kind: "drive", state: "indexing", continuation: "catching_up",
      coverage: { confirmed_range: { through: "2026-12-03T23:00:00.000Z" } } }, expected: /Google Drive is caught up through 2026-12-03/, absent: /is up to date/ },
    { label: "Gmail backlog without a date", source: { ...base, state: "indexing", continuation: "catching_up" },
      expected: /caught-up-through date has not been recorded/, absent: /caught up through \d/ },
    { label: "expired access", source: { ...base, state: "broken", issue_code: "AUTH_EXPIRED" }, expected: /Needs you/, absent: /nothing you need to do/ },
    { label: "months old", source: { ...base, days_since_ingest: 92, last_good_run_at: "2026-09-04T14:00:00.000Z" }, expected: /Needs you/, absent: /Gmail is up to date/ },
  ]) {
    it(`renders ${label} from the shared source decision`, () => {
      const status = { sources: [{ ...source, coverage: undefined, label: "Gmail", owner_status: ownerSourceStatus(source, { now, scheduled: true }) }] } as never;
      const html = renderToStaticMarkup(<SourceCoverage status={status} />);
      expect(html).toMatch(expected);
      expect(html).not.toMatch(absent);
      expect(html.replace(/<[^>]*>/g, "")).not.toMatch(/confidence|\bHigh\b|\d+%/i);
    });
  }
});
