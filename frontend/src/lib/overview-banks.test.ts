import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { OwnerConnections } from "../components/OwnerConnections";
import type { BankConnection, BankStatus, SystemStatus } from "./api";
import { overview } from "./owner-screens";

const NOW = Date.parse("2026-12-24T18:00:00.000Z");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => vi.useRealTimers());

// Invented banks. One failed read turns the shared "Bank activity" source to "needs you" on the server.
const checked = "2026-12-24T15:15:00.000Z";
const bank = (name: string, more: object = {}, health: object = {}) => ({ item_ref: name, institution_label: name, status: "connected", connected_at: "2026-10-01T00:00:00.000Z",
  accounts_needing_owner: 0, ...more, health: { state: "healthy", last_successful_sync_at: checked, next_due_at: "2026-12-25T15:00:00.000Z", last_error_code: null, ...health } }) as BankConnection;
const fine = bank("Juniper Bank");
const out = bank("Cedar Credit Union", { status: "reauth_required", action: "reauthorise" }, { state: "login_required", needs_sign_in: true });
const retry = bank("Harbor Bank", { status: "error" }, { state: "error", last_error_code: "BANK_SYNC_FAILED" });
const source = (kind: string, tier: string) => ({ kind, label: kind, state: tier === "ok" ? "ok" : "broken", owner_status: { tier, label: "", sentence: "" } });
const home = (connections: BankConnection[], sources: object[], summary?: string) => overview({ configured: true, provider: "plaid", time_zone: "America/Phoenix", connections } as BankStatus,
  { sources, unavailable: [], source_status_summary: summary } as unknown as SystemStatus, [], 0);
const WAITS = "In your Brain, 1 source is current and 1 is waiting for you.";

it("counts one bank once, although the shared bank source needs a look too", () => {
  expect(home([fine, out], [source("bank_activity", "needs_you")])).toBe("Cedar Credit Union needs you.");
  expect(home([fine, out], [source("bank_activity", "needs_you"), source("gmail", "needs_you")])).toBe("2 connections need you.");
});

it("does not ask for the owner on Home when Banks says that there is nothing to do", () => {
  expect(home([fine, retry], [source("bank_activity", "needs_you"), source("gmail", "ok")], WAITS)).toBe("Nothing needs you right now. One bank is still being checked.");
  expect(home([fine, retry], [source("bank_activity", "needs_you")], "The daily update did not run today. " + WAITS)).toBe("The daily update did not run today. One bank is still being checked.");
});

it("keeps every other alarm", () => {
  expect(home([fine, retry], [source("bank_activity", "needs_you"), source("gmail", "needs_you")], WAITS)).toBe("A connection needs your attention.");
  expect(home([fine], [source("bank_activity", "needs_you")], WAITS)).toBe("A connection needs your attention.");
  // An open balance does not stop a read, so it cannot be the reason.
  expect(home([bank("Harbor Bank", {}, { tie_out_reason: "tie_out_gap" })], [source("bank_activity", "needs_you")], WAITS)).toBe("A connection needs your attention.");
  expect(home([], [source("bank_activity", "needs_you")], WAITS)).toBe("A connection needs your attention.");
});

it("Your connections does not say it a second time in other words", () => {
  const shared = { ...source("bank_activity", "needs_you"), owner_status: { tier: "needs_you", label: "", sentence: "The last update did not finish. Say help." } };
  const html = (connections: BankConnection[]) => renderToStaticMarkup(createElement(OwnerConnections, { banks: { configured: true, provider: "plaid", connections } as BankStatus,
    system: { sources: [shared], unavailable: [] } as unknown as SystemStatus, connections: [], summary: "", pending: false, check() {}, openAccount() {} }));
  expect(html([fine, retry])).toContain("Each bank has its own line above.");
  expect(html([fine, retry])).not.toContain("Say help.");
  expect(html([fine])).toContain("Say help.");
});
