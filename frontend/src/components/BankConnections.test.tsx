import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BankConnection } from "../lib/api";
import { BankConnectionsSection } from "./Banks";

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

  it.each([null, "BANK_SYNC_PARTIAL"])("shows a calm first sync with code %s", (code) => {
    const html = render({ ...loading, status_line: "The bank returned incomplete activity; current coverage is not yet verified.",
      health: { state: code ? "error" : "waiting", last_error_code: code } });
    expect(html).toContain("Importing transactions");
    expect(html).toContain("Loading your transactions");
    expect(html).not.toMatch(/Problem|Not checked yet|Sign in again|incomplete activity|stopped working/);
    expect(html).toContain("Answers about money won&#x27;t include this bank until loading finishes.");
  });

  it("sends waiting account owners to the account choices", () => {
    const html = render({ ...loading, accounts_needing_owner: 3 });
    expect(html).toContain("Owner needed");
    expect(html).toContain("3 accounts need an owner.");
    expect(html).toContain('href="/app/connect/bank#accounts"');
    expect(html).toContain("Choose owners");
    expect(html).not.toMatch(/Problem|Sign in again|Access &gt; Banks/);
  });

  it("keeps a partly downloaded first sync calm despite a legacy download timestamp", () => {
    const html = render({ ...loading, last_synced_at: "2026-11-17T11:59:00.000Z",
      health: { state: "error", last_error_code: "BANK_SYNC_PARTIAL", last_successful_sync_at: null } });
    expect(html).toContain("Importing transactions");
    expect(html).toContain("Loading your transactions");
    expect(html).not.toMatch(/Last checked|Problem|Sign in again|>Disconnect</);
  });

  it("uses singular words for one waiting account", () => {
    expect(render({ ...loading, accounts_needing_owner: 1 })).toContain("1 account needs an owner.");
  });

  it.each(["needs_sign_in", "reauth_required", "permission_revoked"])("retains Problem and Repair for %s (sign-in control)", (reason) => {
    const bank = { ...loading, status: reason === "needs_sign_in" ? "connected" : reason,
      health: { state: "login_required", needs_sign_in: reason === "needs_sign_in", last_error_code: "ITEM_LOGIN_REQUIRED" } };
    const html = render(bank);
    expect(html).toContain("Sign-in expired");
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
    expect(html).toContain("Last complete sync");
    expect(html).toContain(">Disconnect<");
    expect(html).not.toContain("Sign in again");
  });

  it("keeps Disconnect available for a healthy bank outside attention (green control)", () => {
    expect(render(healthy, false)).toContain(">Disconnect<");
  });

  it("keeps overdue partial syncs behind without offering sign-in", () => {
    const html = render({ ...loading, connected_at: "2026-11-15T11:00:00.000Z",
      status_line: "No successful bank sync for more than 48 hours.",
      health: { state: "overdue", overdue: true, last_error_code: "BANK_SYNC_PARTIAL" } });
    expect(html).toContain("Sync behind");
    expect(html).toContain("48 hours");
    expect(html).not.toMatch(/Sign in again|Importing transactions/);
  });

  it("retains unreadable-access replacement instead of Repair (control)", () => {
    const html = render({ ...loading, health: { state: "needs_reconnect", needs_reconnect: true,
      last_error_code: "BANK_ACCESS_REFERENCE_UNREADABLE" } });
    expect(html).toContain("Bank needs re-link");
    expect(html).toContain("Re-link bank");
    expect(html).toContain("mode=replace");
    expect(html).not.toMatch(/Sign in again|>Disconnect</);
  });

  it("keeps rehearsal links unavailable, including owner choices (control)", () => {
    expect(render({ ...loading, accounts_needing_owner: 2 }, true, true)).not.toContain('href="/app/connect/bank');
  });
});
