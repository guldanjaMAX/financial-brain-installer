import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { OwnerWorkspace } from "../App";
import { ApiError, ownerError, type BankStatus, type Me } from "../lib/api";
import * as BanksPage from "./Banks";
import { FinanceScopeProvider } from "./FinanceScope";
import { PhaseNotice } from "./Home";
import { BankConnectionsSection as SettingsBanks, addPasskeyFailure } from "./Settings";

// Many owners set up alone. For them "your installer" is nobody, and a typed command is no help.
const nobody = /your (Financial Brain )?installer|the installer|brain ledger|--preview|<hash>/i;
const plain = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const me: Me = { signed_in: true, brain: "Fixture", principal: { kind: "owner", grant_id: null }, devices: [], connections: [] };
const banks: BankStatus = { configured: false, connections: [] };

describe("an owner who set up alone", () => {
  it("gets a next step on the Banks page", () => {
    const html = plain(renderToStaticMarkup(<BanksPage.BankConnectionsSection readState="ready" banks={banks} busy={false} onDisconnect={() => {}} />));
    expect(html).toContain("Bank connections need setup To set them up, say “Help with my Brain” in Claude.");
    expect(html).not.toMatch(nobody);
    const failure = (BanksPage as { bankStatusFailure?: (error: unknown) => { message: string } }).bankStatusFailure;
    for (const error of [
      new ApiError(404, {}), new ApiError(503, { code: "BANK_STATUS_AUTH_UNAVAILABLE" }), new ApiError(503, { code: "BANK_STATUS_UNAVAILABLE" }),
    ]) expect(failure?.(error).message).toMatch(/say “Help with my Brain” in Claude\.$/i);
  });

  it("gets a next step under Settings", () => {
    for (const status of [banks, { ...banks, connections: [{ item_ref: "a", institution_label: "Example bank", status: "connected" }] } as BankStatus]) {
      const html = plain(renderToStaticMarkup(<SettingsBanks everyday readState="ready" banks={status} busy={false} onDisconnect={() => {}} />));
      expect(html).toMatch(/[Ss]ay “Help with my Brain” in Claude\./);
      expect(html).not.toMatch(nobody);
    }
    const add = addPasskeyFailure(new ApiError(404, {}), false).message;
    expect(add).toContain("Reload this page and try once more. If it still doesn't work, say “Help with my Brain” in Claude.");
    expect(add).not.toMatch(nobody);
  });

  it("gets a next step in Help and in the first notice", () => {
    const help = plain(renderToStaticMarkup(<FinanceScopeProvider><OwnerWorkspace owner="" me={me} view="help" setView={() => {}} refresh={async () => {}} /></FinanceScopeProvider>));
    expect(help).toContain("If a retry fails, say “Help with my Brain” in Claude.");
    const empty = plain(renderToStaticMarkup(<PhaseNotice phase="empty" status={null} />));
    expect(empty).toContain("To add your first files or email, say “Help with my Brain” in Claude.");
    for (const text of [help, empty]) expect(text).not.toMatch(nobody);
  });
  it("gives help without exposing diagnostics for an upload", () => {
    for (const code of ["owner_upload_ocr_disabled", "owner_upload_pdf_needs_ocr", "unsafe_upload_archive"]) {
      const { message } = ownerError(new ApiError(code === "owner_upload_pdf_needs_ocr" ? 422 : 409, { code, error: "synthetic detail" }));
      expect(message).toMatch(/Nothing was added\./);
      expect(message).toMatch(/say “Help with my Brain” in Claude\.$/);
      expect(message).not.toContain("synthetic detail");
      expect(message).not.toMatch(nobody);
    }
  });
});
