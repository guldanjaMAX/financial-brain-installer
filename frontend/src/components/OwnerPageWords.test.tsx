import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OwnerWorkspace } from "../App";
import type { BankStatus, Me, SystemStatus } from "../lib/api";
import { overview } from "../lib/owner-screens";
import { FinanceScopeProvider } from "./FinanceScope";
import { ClaudeLine } from "./OwnerConnections";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
const me: Me = { signed_in: true, brain: "Fixture", principal: { kind: "owner", grant_id: null }, devices: [], connections: [] };
const page = (view: "home" | "more") => renderToStaticMarkup(
  <FinanceScopeProvider><OwnerWorkspace owner="" me={me} view={view} setView={() => {}} refresh={async () => {}} /></FinanceScopeProvider>);

describe("an owner who uses Claude on the computer only", () => {
  // Setup connects Claude on the computer. That connection is never in the list of web connections.
  it("is not told that Claude is waiting", () => {
    const banks: BankStatus = { configured: true, connections: [] };
    const system = { sources: [], unavailable: [] } as unknown as SystemStatus;
    expect(overview(banks, { ...system, sources: [{ owner_status: { tier: "needs_you", delayed: true } }], source_status_summary: "Behind." } as unknown as SystemStatus, [], 0)).toBe("Behind.");
    expect(overview(banks, system, [], 1)).toBe("A connection needs your attention.");
    expect(overview(banks, system, [], 0)).toBe("Nothing needs you right now.");
    expect(overview(banks, system, undefined, 0)).toBe("Connection status is still unconfirmed.");
  });
  it("sees what is not connected, and may skip it", () => {
    const html = page("home");
    expect(html).toContain("No Claude web connection is listed for this Brain. If you use Claude on your computer, you can skip this.");
    expect(html).toContain('href="?view=signin#connector">Connect Claude</a>');
    expect(renderToStaticMarkup(<ClaudeLine connections={[]} />)).toContain("This list does not check Claude on your computer.");
  });
});
