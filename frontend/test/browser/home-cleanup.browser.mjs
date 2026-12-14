import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBrowserHarness } from "./browser-harness.mjs";

const screenshots = await mkdtemp(join(tmpdir(), "owner-cleanup-screens-"));
const harness = await startBrowserHarness();
const fixtureBanks = [
  { item_ref: "current", institution_label: "Current Bank", status: "connected", health: { state: "healthy", last_successful_sync_at: "2026-11-27T12:00:00Z" } },
  { item_ref: "syncing", institution_label: "Syncing Bank", status: "connected", connected_at: "2026-11-27T12:00:00Z", health: { state: "waiting" } },
  { item_ref: "signin", institution_label: "Sign-in Bank", status: "reauth_required" },
  { item_ref: "stale", institution_label: "Older Bank", status: "connected", health: { state: "healthy", overdue: true, last_successful_sync_at: "2026-11-20T12:00:00Z" } },
  { item_ref: "failed", institution_label: "Offline Bank", status: "error" },
];

try {
  for (const width of [1280, 390]) {
    const page = await harness.newPage({ viewport: { width, height: 900 } });
    await page.clock.setFixedTime(new Date("2026-11-28T12:00:00Z"));
    let disconnectWrites = 0;
    let connections = fixtureBanks;
    await page.route("**/api/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      const responses = {
        "/api/app/me": { signed_in: true, principal: { kind: "owner", grant_id: null } },
        "/api/app/system": { accepting_documents: true, status: "ready", documents: 4, sources: [
          { label: "Paperwork folder", kind: "local", state: "stale", documents: 4, days_since_ingest: 4, reason: "Newer files are not confirmed." },
        ], problems: [], unavailable: [] },
        "/api/fin/snapshot": { ledger_installed: false, entities: [] },
        "/api/bank-feed/status": { configured: true, connections },
        "/api/bank-feed/accounts": { accounts: [
          { connection_ref: "current", account_ref: "checking", masked_identifier: "Checking ending 1234", institution_label: "Current Bank",
            assignment: { entity_label: "Fixture owner" }, coverage: { covered_from: "2026-11-01", covered_to: "2026-11-27" } },
        ] },
      };
      if (path === "/api/bank-feed/disconnect") {
        assert.deepEqual(route.request().postDataJSON(), { item_ref: "current" });
        disconnectWrites++;
        connections = connections.filter((bank) => bank.item_ref !== "current");
        return route.fulfill({ json: { ok: true, history_kept: true, revocation_state: "confirmed", revoked_at_provider: true } });
      }
      await route.fulfill({ json: responses[path] || {} });
    });
    const screenshot = async (name) => {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, name);
      await page.screenshot({ path: join(screenshots, name + "-" + width + ".png"), fullPage: true });
    };
    await page.goto(harness.origin + "/?classic=1");
    const nav = page.getByRole("navigation", { name: "Primary" });
    await nav.getByRole("button", { name: "Banks", exact: true }).waitFor();
    assert.deepEqual(await nav.getByRole("button").allTextContents(), ["Home", "Banks", "Access", "Sources", "Help", "More"]);
    await page.getByText("Offline Bank", { exact: true }).waitFor();
    await page.getByText("Paperwork folder", { exact: true }).waitFor();
    await page.getByText("4 documents").waitFor();
    assert.equal(await page.getByText("Paperwork folder needs a look.").count(), 0);
    assert.equal(await page.getByText("Newer files are not confirmed.").count(), 0);
    await screenshot("home");
    await nav.getByRole("button", { name: "Banks", exact: true }).click();
    const current = page.locator("li").filter({ has: page.getByRole("heading", { name: "Current Bank", exact: true }) });
    await current.getByText("Account details", { exact: true }).click();
    await page.getByText("Checking ending 1234").waitFor();
    assert.equal(await current.getByText("Saved records Nov 1, 2026 – Nov 27, 2026.", { exact: true }).count(), 1);
    for (const state of ["Connected", "Syncing", "Needs sign-in again", "Stale", "Failed"]) {
      await page.locator('[data-bank-state="' + state + '"]').waitFor();
    }
    await screenshot("banks");
    assert.equal(await page.getByRole("link", { name: "Connect a bank", exact: true }).getAttribute("href"), "/app/connect/bank");
    await screenshot("add-bank-entry");
    assert.equal(await page.getByRole("link", { name: "Sign in again" }).getAttribute("href"), "/app/connect/bank?mode=reauthorise&item_ref=signin");
    await screenshot("edit");
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await page.getByText("Disconnect this bank? New transactions stop. Your saved history stays.").waitFor();
    assert.equal(disconnectWrites, 0);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    assert.equal(disconnectWrites, 0);
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await page.getByRole("button", { name: "Yes", exact: true }).click();
    await page.locator('[data-bank-state="Disconnected"]').waitFor();
    await page.getByText("Bank disconnected. Your saved history stays.", { exact: true }).waitFor();
    assert.equal(disconnectWrites, 1);
    await nav.getByRole("button", { name: "More", exact: true }).click();
    for (const label of ["This Year", "Financial Map", "Add & Review", "Tax evidence", "Activity & summaries", "Set up your financial list", "Ask & Explore"]) {
      await page.getByRole("button", { name: label, exact: true }).waitFor();
    }
    await screenshot("advanced");
    for (const [entry, heading] of [
      ["This Year", "This Year"],
      ["Financial Map", "Financial Map"],
      ["Add & Review", "Add & Review"],
      ["Tax evidence", "Tax evidence"],
      ["Activity & summaries", "What deserves your attention"],
      ["Set up your financial list", "Set up your financial list"],
      ["Ask & Explore", "Ask & Explore"],
    ]) {
      await page.getByRole("button", { name: entry, exact: true }).click();
      const destination = page.getByRole("heading", { name: heading, exact: true });
      await destination.waitFor();
      await nav.getByRole("button", { name: "More", exact: true }).click();
    }
    await nav.getByRole("button", { name: "Sources", exact: true }).click();
    await page.getByRole("heading", { name: "Sources", exact: true }).waitFor();
    await page.getByText("Paperwork folder", { exact: true }).waitFor();
    await page.getByText("4 documents").waitFor();
    assert.equal(await page.getByText("Newer files are not confirmed.").count(), 0);
    await nav.getByRole("button", { name: "Help", exact: true }).click();
    await page.getByRole("button", { name: "Ask & Explore", exact: true }).click();
    await page.getByRole("heading", { name: "Ask & Explore", exact: true }).waitFor();
    await nav.getByRole("button", { name: "Help", exact: true }).click();
    await page.getByRole("button", { name: "Open Access" }).click();
    await page.getByRole("heading", { name: "Access", exact: true }).waitFor();
    await page.close();
  }
  console.log("Owner cleanup screenshots saved to " + screenshots);
} finally {
  await harness.close();
}
