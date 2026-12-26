import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BankConnection } from "../lib/api";
import { bankRowOutcome } from "../lib/bank-outcome";
import { BankConnectionsSection } from "./Banks";
import { OwnerConnections } from "./OwnerConnections";
import { BankConnectionsSection as AccessBanks } from "./Settings";

const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const loading: BankConnection = {
  item_ref: "synthetic-bank", institution_label: "Example bank", status: "connected",
  connected_at: "2026-11-17T11:00:00.000Z", health: { state: "waiting" },
};
const healthy: BankConnection = {
  ...loading, last_synced_at: "2026-11-17T11:59:00.000Z",
  health: { state: "healthy", last_successful_sync_at: "2026-11-17T11:59:00.000Z" },
};

function render(bank: BankConnection, needsAttention = true, rehearsal = false) {
  const html = renderToStaticMarkup(<BankConnectionsSection readState="ready"
    banks={{ configured: true, connections: [bank], needs_attention: needsAttention ? [bank] : [] }}
    busy={false} rehearsal={rehearsal} onDisconnect={() => { throw new Error("render must not disconnect"); }} />);
  expect(html).toContain("Example bank"); // Every negative assertion reaches an actual bank row.
  return html;
}

describe("Banks status words and connection guards", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  const raw = "Account ending 0001: The posted ledger comparison is unavailable or has changed since the bank check. Pending holds are excluded from the computed balance (0 holds, net USD 0.00). Net change checked since 2026-12-14T21:33:35.185Z; matching net balances do not prove complete income or spending history.";
  const gap: BankConnection = {
    ...loading, connected_at: "2026-12-14T21:33:35.185Z", status_line: "Bank connection is up to date. " + raw,
    health: { state: "healthy", last_successful_sync_at: "2026-12-21T18:00:00.000Z", tie_out_reason: "tie_out_gap", tie_out_text: raw },
  };
  function ownerPages(bank: BankConnection) {
    const banks = { configured: true, connections: [bank], needs_attention: [] };
    return [
      render(bank, false),
      renderToStaticMarkup(<OwnerConnections banks={banks} summary="" pending={false} check={() => {}} openAccount={() => {}} />),
      ...[false, true].map(everyday => renderToStaticMarkup(<AccessBanks everyday={everyday} readState="ready"
        banks={banks} busy={false} onDisconnect={() => {}} />)),
    ];
  }

  it("shows a healthy link with one open balance as Connected, never as catching up, on every owner page", () => {
    vi.setSystemTime(new Date("2026-12-21T19:23:00Z"));
    expect(bankRowOutcome(gap, Date.now())).toBe("WORKING");
    for (const html of ownerPages(gap)) {
      expect(html).toContain("Connected. Last full check today at ");
      expect(html).toContain("A balance at this bank does not match your records yet. We compare it again at the next daily check. Nothing for you to do now.");
      expect(html.match(/does not match your records yet/g)).toHaveLength(1);
      expect(html).not.toMatch(/posted ledger|Pending holds|2026-12-14|catching up|Sync behind|Problem|Failed|needs attention|Importing transactions|>Disconnect<|text-act\b/);
    }
  });

  it.each(["reauth_required", "permission_revoked", "needs_reconnect"])("keeps %s actionable without joined diagnostics", (reason) => {
    const replace = reason === "needs_reconnect";
    const broken = { ...gap, status: replace ? "connected" : reason, status_detail: raw,
      health: { ...gap.health, state: replace ? "needs_reconnect" : "login_required", needs_sign_in: !replace,
        needs_reconnect: replace, last_error_code: replace ? "BANK_ACCESS_REFERENCE_UNREADABLE" : "ITEM_LOGIN_REQUIRED" } };
    expect(bankRowOutcome(broken, Date.now())).toBe("PROBLEM");
    for (const html of ownerPages(broken)) {
      if (html.includes(">Account details<")) expect(html).toContain(`Code for support: ${broken.health.last_error_code}.`);
      expect(html.replace(/<details[\s\S]*?<\/details>/g, "")).not.toMatch(/ITEM_LOGIN_REQUIRED|BANK_ACCESS_REFERENCE_UNREADABLE/);
      expect(html).toContain(replace ? "mode=replace" : "mode=reauthorise");
      expect(html).not.toMatch(/catching up|posted ledger|Pending holds|2026-12-14/);
    }
  });

  it("also hides successful comparison text and the joined fallback on other errors", () => {
    for (const status of ["connected", "error"]) {
      for (const html of ownerPages({ ...healthy, status, status_line: raw, health: { ...healthy.health!, tie_out_text: raw } })) {
        expect(html).not.toMatch(/posted ledger|Pending holds/);
      }
    }
  });

  it.each([null, "BANK_SYNC_PARTIAL"])("shows a calm first sync with code %s", (code) => {
    const html = render({ ...loading, status_line: "The bank returned incomplete activity; current coverage is not yet verified.",
      health: { state: code ? "error" : "waiting", last_error_code: code } });
    expect(html).toContain(">Loading<");
    expect(html).toContain("Connected. Your first records are on their way.");
    expect(html).not.toMatch(/Problem|Not checked yet|Sign in again|incomplete activity|stopped working/);
    expect(html).toContain("Until this is done, answers may miss some of this bank.");
  });

  it("sends waiting account owners to the account choices", () => {
    const html = render({ ...loading, accounts_needing_owner: 3 });
    expect(html).toContain(">Choose owner<");
    expect(html).toContain("3 accounts need an owner: a person or a business.");
    expect(html).toContain('href="/app/connect/bank#accounts"');
    expect(html).toContain("New records wait until you choose.");
    expect(html).not.toMatch(/Problem|Sign in again|Access &gt; Banks/);
  });

  it("keeps a partly downloaded first sync calm despite a legacy download timestamp", () => {
    const html = render({ ...loading, last_synced_at: "2026-11-17T11:59:00.000Z",
      health: { state: "error", last_error_code: "BANK_SYNC_PARTIAL", last_successful_sync_at: null } });
    expect(html).toContain(">Loading<");
    expect(html).toContain("Connected. Your first records are on their way.");
    expect(html).not.toMatch(/Last full check today|Problem|Sign in again|>Disconnect</);
  });

  it("uses singular words for one waiting account", () => {
    expect(render({ ...loading, accounts_needing_owner: 1 })).toContain("1 account needs an owner: a person or a business.");
  });

  it.each(["needs_sign_in", "reauth_required", "permission_revoked"])("retains the one sign-in step for %s (sign-in control)", (reason) => {
    const bank = { ...loading, status: reason === "needs_sign_in" ? "connected" : reason,
      health: { state: "login_required", needs_sign_in: reason === "needs_sign_in", last_error_code: "ITEM_LOGIN_REQUIRED" } };
    const html = render(bank);
    expect(html).toContain("Your bank asks you to sign in again. New records wait until you do.");
    expect(html).toContain("Sign in again");
    expect(html).toContain("mode=reauthorise");
    expect(html).not.toContain(">Disconnect<");
  });

  it.each([
    loading,
    { ...loading, accounts_needing_owner: 2 },
    { ...loading, health: { state: "error", last_error_code: "BANK_SYNC_PARTIAL" } },
    healthy,
  ])("preserves the original attention-set Disconnect guard (control): %j", (bank) => {
    expect(render(bank)).not.toContain(">Disconnect<");
  });

  it("hides Disconnect when local health adds a loading bank to attention (control)", () => {
    expect(render(loading, false)).not.toContain(">Disconnect<");
    expect(render({ ...loading, accounts_needing_owner: 2 }, false)).not.toContain(">Disconnect<");
  });

  it("shows Up to date without sign-in for a healthy bank outside attention", () => {
    const html = render(healthy, false);
    expect(html).toContain("Up to date");
    expect(html).toContain("Connected. Last full check today at ");
    expect(html).toContain(">Disconnect<");
    expect(html).not.toContain("Sign in again");
  });

  it("keeps Disconnect available for a healthy bank outside attention (green control)", () => {
    expect(render(healthy, false)).toContain(">Disconnect<");
  });

  it("says a first load that takes too long needs help, without offering sign-in", () => {
    const html = render({ ...loading, connected_at: "2026-11-15T11:00:00.000Z",
      status_line: "No successful bank sync for more than 48 hours.",
      health: { state: "overdue", overdue: true, last_error_code: "BANK_SYNC_PARTIAL" } });
    expect(html).toContain(">Not finished<");
    expect(html).toContain("The first load is taking too long. Answers may miss some of this bank. Please get help so we can look.");
    expect(html).toContain('href="/app?view=help"');
    expect(html).not.toMatch(/Sign in again|>Loading<|48 hours/);
  });

  it("retains unreadable-access replacement instead of Repair (control)", () => {
    const html = render({ ...loading, health: { state: "needs_reconnect", needs_reconnect: true,
      last_error_code: "BANK_ACCESS_REFERENCE_UNREADABLE" } });
    expect(html).toContain("This bank must be linked once more. New records wait until you do.");
    expect(html).toContain(">Link again");
    expect(html).toContain("mode=replace");
    expect(html).not.toMatch(/Sign in again|>Disconnect</);
  });

  it("keeps rehearsal links unavailable, including owner choices (control)", () => {
    expect(render({ ...loading, accounts_needing_owner: 2 }, true, true)).not.toContain('href="/app/connect/bank');
  });
});
