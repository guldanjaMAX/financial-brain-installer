import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BankConnection } from "../lib/api";
import { BankConnectionsSection } from "./Banks";
import { Settings } from "./Settings";
import { DocumentAccess } from "./DocumentAccess";
import { FinanceScopeProvider } from "./FinanceScope";

const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const firstSync: BankConnection = {
  item_ref: "first-sync", institution_label: "Loading bank", status: "connected",
  connected_at: "2026-11-17T11:00:00.000Z", health: { state: "waiting" },
};
const waiting: BankConnection = {
  ...firstSync, item_ref: "waiting", institution_label: "Waiting bank", accounts_needing_owner: 2,
};
const healthy: BankConnection = {
  ...firstSync, item_ref: "healthy", institution_label: "Current bank",
  last_synced_at: "2026-11-17T11:59:00.000Z",
  status_line: "Bank connection is up to date. Last successful sync: 2026-11-17T11:59:00.000Z.",
  health: { state: "healthy", last_successful_sync_at: "2026-11-17T11:59:00.000Z" },
};
const signin: BankConnection = {
  ...firstSync, item_ref: "signin", institution_label: "Sign-in bank", status: "reauth_required",
  status_line: "Your bank needs you to sign in again. Last successful sync: 2026-11-15T11:59:00.000Z. Sign in again, then use Repair connection in Access > Banks.",
  status_detail: "Your bank needs you to sign in again.",
  health: { state: "login_required", needs_sign_in: true, last_error_code: "ITEM_LOGIN_REQUIRED" },
};

function render(connections: BankConnection[]) {
  const html = renderToStaticMarkup(<BankConnectionsSection readState="ready"
    banks={{ configured: true, connections, needs_attention: connections.filter((bank) => bank !== healthy) }}
    busy={false} onDisconnect={() => { throw new Error("render must not disconnect"); }} />);
  for (const bank of connections) expect(html).toContain(bank.institution_label);
  return html;
}

describe("Banks and Access layout", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows verified sync receipts and the read-only note", () => {
    const html = render([healthy, signin]);
    expect(html).toContain("Bank connections are read-only.");
    expect(html).toContain("Connected. Last full check today at ");
    expect(html).not.toContain("UTC");
    expect(html).toContain("Your bank asks you to sign in again. New records wait until you do.");
    expect(html).toContain("Up to date");
    expect(html.indexOf("Sign-in bank")).toBeLessThan(html.indexOf("Current bank"));
  });

  it("keeps dated facts after a failed read and suppresses bank changes", () => {
    const html = renderToStaticMarkup(<BankConnectionsSection readState="unavailable"
      banks={{ configured: true, connections: [healthy, signin] }} busy={false} onDisconnect={() => undefined} />);
    expect(html).toContain("Last known");
    expect(html).toContain("Last full check <time");
    expect(html).not.toMatch(/>Connected|Up to date/);
    expect(html).not.toMatch(/mode=reauthorise|>Disconnect|>Connect a bank/);
  });

  it("distinguishes configured empty and setup-needed bank lists", () => {
    expect(render([])).toContain("No banks connected yet");
    const html = renderToStaticMarkup(<BankConnectionsSection readState="ready"
      banks={{ configured: true, setup_available: false, connections: [healthy] }} busy={false} onDisconnect={() => undefined} />);
    expect(html).toContain("Bank connections need setup");
    expect(html).toContain("Current bank");
    expect(html).not.toContain('href="/app/connect/bank"');
  });

  it("puts a Banks shortcut after the access controls", () => {
    const html = renderToStaticMarkup(<FinanceScopeProvider><Settings devices={[]} connections={[]} onChange={() => undefined} /></FinanceScopeProvider>);
    expect(html).toMatch(/Your passkeys.*Connected AI.*Shared documents.*Manage banks.*Preferences/);
    expect(html).not.toContain('href="/app/connect/bank"');
  });

  it("shows chat summary settings on Access while the owner policy is loading", () => {
    const html = renderToStaticMarkup(<FinanceScopeProvider><Settings devices={[]} connections={[]} onChange={() => undefined} /></FinanceScopeProvider>);
    expect(html).toContain("Connected AI");
    expect(html).toContain("Save chat summaries");
    expect(html).toContain("Assistants with save access can automatically save short chat summaries without asking each time. Your chat app may still ask for approval. Turn this off to stop all new summaries.");
    expect(html).toContain("Checking your chat summary setting");
    expect(html).not.toContain('aria-labelledby="chat-summary-label"');
  });

  it("places the primary Connect button in the page header", () => {
    const header = render([waiting]).match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0];
    expect(header).toBeDefined();
    expect(header).toContain('href="/app/connect/bank"');
    expect(header).toContain("Connect a bank");
    expect(header).toContain("bg-accent");
  });

  it("gives an owner-waiting row one padded button for account choices", () => {
    const html = render([waiting]);
    const choice = html.match(/<a[^>]+href="\/app\/connect\/bank#accounts"[^>]*>/)?.[0];
    expect(choice).toBeDefined();
    expect(choice).toContain("min-h-11");
    expect(choice).toContain("px-4");
  });

  it("keeps owner choices visible when an overdue sync takes priority", () => {
    const html = render([{
      ...waiting, accounts_needing_owner: 14,
      connected_at: "2026-11-13T12:00:00.000Z",
      last_synced_at: "2026-11-14T12:00:00.000Z",
      status_line: "No successful bank sync for more than 48 hours.",
      health: { state: "overdue", overdue: true, last_successful_sync_at: "2026-11-14T12:00:00.000Z" },
    }]);
    expect(html).toContain(">Choose owner<");
    expect(html).toContain("Last full check Nov 14 at ");
    expect(html).not.toContain("Connected. Your saved records");
    expect(html).toContain("14 accounts need an owner: a person or a business.");
    expect(html).toMatch(/href="\/app\/connect\/bank#accounts"[^>]*>Choose owner<\/a>/);
    // Exclude the section's Connect action; this real row has exactly one action.
    const row = html.split("Waiting bank")[1].split("</li>")[0];
    expect(row.match(/<button\b|<a\b/g)).toHaveLength(1);
    expect(row).not.toContain(">Disconnect<");
  });

  it.each(["signin", "replacement"])("retains the owner count and single recovery action for %s", (recovery) => {
    const bank = recovery === "signin" ? { ...signin, accounts_needing_owner: 14 } : {
      ...waiting, accounts_needing_owner: 14,
      health: { state: "needs_reconnect", needs_reconnect: true, last_error_code: "BANK_ACCESS_REFERENCE_UNREADABLE" },
    };
    const html = render([bank]);
    expect(html).toContain(recovery === "signin" ? "Your bank asks you to sign in again." : "This bank must be linked once more.");
    expect(html).toContain(recovery === "signin" ? ">Sign in again" : ">Link again");
    // The code is for support only: inside the closed Account details, never in the row.
    expect(html.replace(/<details[\s\S]*?<\/details>/g, "")).not.toMatch(/ITEM_LOGIN_REQUIRED|BANK_ACCESS_REFERENCE_UNREADABLE/);
    expect(html).toContain("14 accounts need an owner: a person or a business.");
    const row = html.split(bank.institution_label!)[1].split("</li>")[0];
    expect(row.match(/<button\b|<a\b/g)).toHaveLength(1);
    expect(row).not.toContain("Choose owners");
    expect(row).not.toContain(">Disconnect<");
  });

  it("does not repeat the count in the calm owner-choice row (green control)", () => {
    const html = render([waiting]);
    expect(html).toContain(">Choose owner<");
    expect(html.match(/2 accounts need an owner:/g)).toHaveLength(1);
    expect(html).toMatch(/href="\/app\/connect\/bank#accounts"[^>]*>Choose owner<\/a>/);
  });

  it("gives the Technical details summary its own 44 px target", () => {
    const html = renderToStaticMarkup(<FinanceScopeProvider><Settings devices={[]} connections={[]} onChange={() => undefined} /></FinanceScopeProvider>);
    const summary = html.match(/<summary[^>]*>Technical details for your installer<\/summary>/)?.[0];
    expect(summary).toBeDefined();
    expect(summary).toContain("min-h-11");
  });

  it("shows one sign-in action without a connector code across four distinct states", () => {
    const html = render([waiting, firstSync, healthy, signin]);
    expect(html.replace(/<details[\s\S]*?<\/details>/g, "")).not.toContain("ITEM_LOGIN_REQUIRED");
    expect(html.match(/Your bank asks you to sign in again\./g)).toHaveLength(1);
    expect(html.match(/>Loading</g)).toHaveLength(1);
    // Each name begins a real row; count both button elements and links styled as actions.
    const rows = html.split(/(?:Waiting bank|Loading bank|Current bank|Sign-in bank)/).slice(1);
    expect(rows).toHaveLength(4);
    for (const row of rows) expect((row.split("</li>")[0].match(/<button\b|<a\b/g) || []).length).toBeLessThanOrEqual(1);
  });

  it("keeps receipt details without exposing provider diagnostics", () => {
    const html = render([signin]);
    expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    expect(html).not.toContain("Connection details");
    expect(html).toContain("Account details");
    expect(html).not.toMatch(/<details\b[^>]*\bopen/);
    expect(html).toContain("No full check yet. Your saved records are safe.");
  });

  it("uses a verified last complete sync on healthy rows", () => {
    const html = render([healthy]);
    expect(html).toContain("Up to date");
    expect(html).toContain("Connected. Last full check today at ");
  });

  it("gives a sign-in action without repeating the provider explanation", () => {
    const html = render([{ ...signin, status_line: "The bank asked for another identity check. Try again after completing that check." }]);
    expect(html).toContain("mode=reauthorise");
    expect(html).not.toMatch(/identity check|Try again after completing that check/);
  });

  it("uses owner wording even when the provider sends a joined detail sentence", () => {
    const detail = "The bank needs review. Your saved history stays available.";
    const html = render([{ ...firstSync, status: "error", status_detail: detail }]);
    expect(html).toContain("The last check did not finish. We try again by ourselves. Nothing for you to do.");
    expect(html).not.toContain(detail);
  });

  it("uses a short loading line and a visible unavailable notice", () => {
    const loading = renderToStaticMarkup(<BankConnectionsSection readState="loading" banks={null} busy={false} onDisconnect={() => undefined} />);
    expect(loading).toContain("Checking your banks…");
    const unavailable = renderToStaticMarkup(<BankConnectionsSection readState="unavailable" banks={null} busy={false} onDisconnect={() => undefined} />);
    expect(unavailable).toContain("We couldn’t check your banks");
    expect(unavailable).toContain('role="alert"');
  });

  it("shows owner-facing states, coverage caveat, and guarded Disconnect", () => {
    const html = render([waiting, firstSync, healthy, signin]);
    expect(html).toContain(">Choose owner<");
    expect(html).toContain(">Loading<");
    expect(html).toContain("Up to date");
    expect(html).toContain(">Sign in again<");
    expect(html).toContain("Until this is done, answers may miss some of this bank.");
    expect(html.match(/>Disconnect</g)).toHaveLength(1);
    expect(html.match(/mode=reauthorise/g)).toHaveLength(1);
  });

  it("explains exact-document sharing in owner words without changing its scope", () => {
    const html = renderToStaticMarkup(<FinanceScopeProvider><DocumentAccess /></FinanceScopeProvider>);
    expect(html).toContain("Shared document access");
    expect(html).toContain("Choosing a person or business only helps you find documents. It does not share everything they own.");
    expect(html).toContain("Each access link is limited to the documents you choose, and that list cannot be changed.");
  });
});

describe("Microsoft in Access", () => {
  it("offers the same-origin task page inside Access only when cloud Microsoft is enabled", () => {
    const renderAccess = (enabled: boolean) => renderToStaticMarkup(<FinanceScopeProvider><Settings
      devices={[]} connections={[]} onChange={() => undefined} microsoftCloudEnabled={enabled} /></FinanceScopeProvider>);
    const enabled = renderAccess(true);
    expect(enabled).toContain('href="/app/connect/microsoft"');
    expect(enabled).toContain("Connect Microsoft");
    expect(enabled).toContain("Outlook email and calendar");
    expect(renderAccess(false)).not.toContain('href="/app/connect/microsoft"');
  });
});
