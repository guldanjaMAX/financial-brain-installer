import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialOwnerView, OwnerWorkspace, visibleView } from "../App";
import { FinanceScopeProvider } from "./FinanceScope";
import { CloudSetup } from "./OwnerConnections";
import { claudeGrant, GOOGLE_MANAGE, isClassicView, isQuestion, matchesSearch, overview, repairLink, unassignedCount } from "../lib/owner-screens";
import { appPageHtml } from "../../../worker/src/lib/app-page.js";
import type { BankStatus, Me, SystemStatus, SourceRow } from "../lib/api";

afterEach(() => vi.unstubAllGlobals());
const me: Me = { signed_in: true, brain: "Fixture", principal: { kind: "owner", grant_id: null }, devices: [], connections: [] };

describe("owner entry points", () => {
  it("opens the new Home by default and the existing Home through its Classic view link", () => {
    const render = () => renderToStaticMarkup(<FinanceScopeProvider><OwnerWorkspace owner="" me={me} view="home" setView={() => {}} refresh={async () => {}} /></FinanceScopeProvider>);
    const html = render();
    expect(html).toContain("What do you want to do?");
    const href = html.match(/href="([^"]+)">Classic view/)!;
    const search = href[1].replaceAll("&amp;", "&");
    vi.stubGlobal("location", { search });
    expect(isClassicView(search)).toBe(true);
    expect(initialOwnerView()).toBe("home");
    expect(render()).toContain(">Banks</button>");
    expect(render()).not.toContain("Search or ask your Brain");
  });
  it("recognizes direct owner links while limiting document guests", () => {
    vi.stubGlobal("location", { search: "?view=connections" });
    expect(initialOwnerView()).toBe("connections");
    expect(visibleView("grant", "connections")).toBe("documents");
    expect(visibleView("grant", "settings")).toBe("documents");
  });
  it.each([undefined, "0", "1"])("gates cloud setup using the worker's install fields (%s)", value => {
    const html = appPageHtml({ CLOUD_GOOGLE_ENABLED: value });
    const google = html.includes('data-google-cloud="1"');
    const rows = renderToStaticMarkup(<CloudSetup google={google} microsoft={false} />);
    expect(rows.includes("Cloud connections")).toBe(value === "1");
    expect(rows.includes("Gmail, Drive")).toBe(value === "1");
    expect(rows).not.toContain("Outlook");
  });
  it("shows Outlook setup independently on a Microsoft-ready installation", () => {
    const html = appPageHtml({ CLOUD_MICROSOFT_ENABLED: "1" });
    const rows = renderToStaticMarkup(<CloudSetup google={html.includes('data-google-cloud="1"')} microsoft={html.includes('data-microsoft-cloud="1"')} />);
    expect(rows).toContain("Outlook mail and calendar setup");
    expect(rows).not.toContain("Gmail, Drive");
  });
  it("retains a local reconnect handoff without trusting arbitrary URLs", () => {
    expect(repairLink({ reconnect_url: GOOGLE_MANAGE } as SourceRow)).toBe(GOOGLE_MANAGE);
    expect(repairLink({ reconnect_url: "https://example.invalid" } as SourceRow)).toBeNull();
  });
});

describe("owner search and status", () => {
  it("matches account masks, record dates, punctuation and setting aliases", () => {
    expect(matchesSearch("oper 1234", "Operating (1234)")).toBe(true);
    expect(matchesSearch("oper 1234", "Operating (4321)")).toBe(false);
    expect(matchesSearch("2026-12 rent", "Monthly rent", "2026-12-04")).toBe(true);
    expect(matchesSearch("sign in", "Sign-in & Claude")).toBe(true);
    expect(isQuestion("How much did I spend in November")).toBe(true);
    expect(isQuestion("operating 1234")).toBe(false);
  });
  it("uses an explicit returned count and preserves unknown assignments", () => {
    expect(unassignedCount(undefined)).toBeNull();
    expect(unassignedCount({ accounts: [{ account_ref: "a", masked_identifier: "A" }] })).toBeNull();
    expect(unassignedCount({ accounts: [], summary: { assignment_required: 0 } })).toBe(0);
  });
  it("reserves all-clear for confirmed inventories and Claude access", () => {
    const connections = [{ name: "Claude", client_id: "c", connected_at: 0, last_used_at: 0, can_write: false }];
    const banks: BankStatus = { configured: true, connections: [] };
    const system = { sources: [], unavailable: [] } as unknown as SystemStatus;
    const clear = "Nothing needs you right now.";
    expect(overview(banks, system, connections, 0)).toBe(clear);
    expect(overview(undefined, system, connections, 0)).not.toBe(clear);
    expect(overview(banks, undefined, connections, 0)).not.toBe(clear);
    expect(overview(banks, system, connections, 1)).not.toBe(clear);
    expect(overview(banks, system, undefined, 0)).not.toBe(clear);
    expect(overview(banks, { ...system, sources: [{ state: "unregistered" } as SourceRow] }, connections, 0)).not.toBe(clear);
    expect(claudeGrant([{ ...connections[0], name: "ChatGPT" }])).toBeUndefined();
  });
});
