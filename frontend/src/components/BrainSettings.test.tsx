import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OwnerWorkspace } from "../App";
import { FinanceScopeProvider } from "./FinanceScope";
import { brainSettingsText } from "../lib/brain-settings";

describe("Brain settings", () => {
  it("mounts one existing summary control and three read-only rows in owner Settings", () => {
    const html = renderToStaticMarkup(<FinanceScopeProvider><OwnerWorkspace owner="" view="settings"
      me={{ signed_in: true, brain: "Fixture", principal: { kind: "owner", grant_id: null }, devices: [], connections: [] }}
      setView={() => {}} refresh={async () => {}} /></FinanceScopeProvider>);
    expect(html).toContain("Brain settings");
    expect(html.match(/Save chat summaries/g)).toHaveLength(1);
    expect(html).toContain("Checking your chat summary setting");
    expect(html).toContain("Scanned-page reading");
    expect(html).toContain("about $0.15-0.39 per 100 pages, inside your daily cap");
    expect(html).toContain("Daily load");
    expect(html).toContain("Drive folders");
    expect(html).toContain("Ask Claude: check my Brain");
    expect(html).not.toContain('role="switch"');
    expect(html).not.toContain(">Off<");
  });

  it("distinguishes confirmed off, last attempt and folder selection count", () => {
    const labels = brainSettingsText({
      ocr_enabled: false, daily: { age_hours: 0, result: "partial" },
      drive: { folder_selections: 1, last_ingest_at: "2026-12-01T12:30:00.000Z" },
    });
    expect(labels.ocr).toBe("Off");
    expect(labels.daily).toContain("less than an hour ago");
    expect(labels.daily).toContain("partial");
    expect(labels.folders).toBe("1 folder selected");
    expect(brainSettingsText({ drive: { folder_selections: 2, multiple_sources: true } }).folders)
      .toBe("2 folder selections across Drive sources");
    expect(labels.loaded).toContain("2026");
    expect(brainSettingsText({ ocr_enabled: true }).ocr).toBe("On");
    expect(brainSettingsText({ drive: { folder_selections: 0 } }).folders).toBe("0 folders selected");
  });

  it("keeps unavailable fields unknown, including malformed successes", () => {
    const empty = brainSettingsText(undefined);
    expect(empty.ocr).toBe("Unconfirmed");
    expect(empty.folders).toBe("Folder count unavailable");
    expect(empty.loaded).toBe("Last load unavailable.");
    expect(empty.daily).toBe("Last run unavailable.");
    expect(brainSettingsText({ ocr_enabled: "false", daily: { result: "unknown", age_hours: -1 },
      drive: { folder_selections: -1, last_ingest_at: "2026-02-31T00:00:00.000Z" } })).toEqual(empty);
  });
});
