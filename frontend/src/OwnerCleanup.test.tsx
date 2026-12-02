import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwnerHeader } from "./App";
import { FinanceScopeProvider } from "./components/FinanceScope";
import { BankConnectionsSection, Settings } from "./components/Settings";
import type { BankConnection } from "./lib/api";

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-28T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); });

it("keeps the approved owner destinations visible", () => {
  const html = renderToStaticMarkup(<OwnerHeader owner="" now="home" go={() => {}} />);
  const nav = html.match(/<nav\b[^>]*>(.*?)<\/nav>/)?.[1] || "";
  expect([...nav.matchAll(/>([^<]+)<\/button>/g)].map((match) => match[1]))
    .toEqual(["Home", "Banks", "Access", "Sources", "Help", "More"]);
});

const base: BankConnection = {
  item_ref: "fixture", institution_label: "Fixture Bank", status: "connected",
  connected_at: "2026-11-28T11:00:00Z",
};

it("keeps installer diagnostics in the owner Access workspace", () => {
  const html = renderToStaticMarkup(
    <FinanceScopeProvider>
      <Settings workspace devices={[]} connections={[]} onChange={async () => {}} />
    </FinanceScopeProvider>,
  );
  expect(html).toContain("Technical details for your installer");
  expect(html).toContain("Passkey checks");
  expect(html).toContain("Recovery key");
  expect(html).not.toContain("Add a bank");
});

it.each([
  ["Connected", { health: { state: "healthy", last_successful_sync_at: "2026-11-27T12:00:00Z" } }],
  ["Syncing", { health: { state: "waiting" } }],
  // A healthy flag alone cannot prove a complete bank check.
  ["Failed", { health: { state: "healthy" } }],
  ["Needs sign-in again", { status: "reauth_required" }],
  ["Stale", { health: { state: "healthy", overdue: true } }],
  ["Failed", { status: "error" }],
  ["Disconnect pending", { status: "permission_revoked", revocation: { state: "pending" } }],
  ["Disconnected", { status: "removed" }],
] as const)("renders %s from saved evidence", (label, patch) => {
  const html = renderToStaticMarkup(<BankConnectionsSection everyday readState="ready"
    banks={{ configured: true, connections: [{ ...base, ...patch }] }} busy={false} onDisconnect={() => {}} />);
  expect(html).toContain('data-bank-state="' + label + '"');
});

it("keeps last saved bank facts visible during an unavailable status read", () => {
  const html = renderToStaticMarkup(<BankConnectionsSection everyday readState="unavailable"
    banks={{ configured: true, connections: [base] }} busy={false} onDisconnect={() => {}} />);
  expect(html).toContain("Bank status could not be checked");
  expect(html).toContain("Fixture Bank");
  expect(html).not.toContain('data-bank-state="Connected"');
  expect(html).not.toContain(">Edit<");
});
