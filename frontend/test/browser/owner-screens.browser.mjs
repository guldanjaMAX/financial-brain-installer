import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright";
import { appPageHtml } from "../../../worker/src/lib/app-page.js";
import { APP_JS, APP_CSS } from "../../../worker/src/lib/app-assets.js";

const origin = "http://127.0.0.1:19432";
const now = new Date("2026-12-14T15:00:00Z");
const owner = { signed_in: true, principal: { kind: "owner", grant_id: null }, devices: [], connections: [
  { client_id: "fixture", name: "Claude", connected_at: now.getTime(), last_used_at: now.getTime(), can_write: false },
] };
const company = { entity_slug: "studio", label: "Studio", kind: "business", legal_name: "Studio", status: "active", relationship: "owned", counterparty: false };
const bank = { item_ref: "checking", connection_ref: "link", institution_label: "Community Bank", status: "connected",
  health: { state: "healthy", last_successful_sync_at: now.toISOString() } };
const accounts = ["1432", "8932"].map((mask, index) => ({ account_ref: mask, connection_ref: "link", masked_identifier: "Operating • " + mask,
  institution_label: "Community Bank", account_slug: index ? "operating-studio" : null, assignment: { state: "assigned", entity_label: "Studio" },
  coverage: { state: "complete", covered_from: "2026-01-01", covered_to: index ? "2026-12-08" : "2026-11-01" } }));
const sources = [
  { kind: "gmail", label: "Email", state: "ok", documents: 12, days_since_ingest: 1, owner_status: { tier: "ok", label: "OK", sentence: "Gmail is up to date." } },
  { kind: "upload", label: "Files you uploaded", state: "manual", documents: 6, days_since_ingest: 3, owner_status: { tier: null, label: "Saved copy", sentence: "Saved copies are available." } },
  { kind: "drive", label: "Cloud-only Drive", refresh_mode: "cloud", state: "broken", owner_status: { tier: "needs_you", sentence: "Reconnect the cloud source." } },
];
let ready = false, needsRepair = false, unavailable = false, assigned = false;
let thinks = 0, assignmentWrites = 0;
let chatEnabled = false, policyWrites = 0, settingsReads = 0, failedRead = false;
let session = owner;
const requests = [];
const browserEnvironment = {};
for (const key of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA"]) {
  if (process.env[key] !== undefined) browserEnvironment[key] = process.env[key];
}
const browser = await chromium.launch({ headless: true, env: browserEnvironment });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.clock.setFixedTime(now);
page.setDefaultTimeout(8000);
const errors = [];
page.on("pageerror", e => errors.push(e.message));
await page.route("**/*", async route => {
  const u = new URL(route.request().url());
  if (u.origin !== origin) return route.abort();
  if (u.pathname.startsWith("/api/")) requests.push(u.pathname);
  const reply = json => route.fulfill({ json });
  if (u.pathname === "/app") return route.fulfill({ contentType: "text/html", body: appPageHtml({ CLOUD_GOOGLE_ENABLED: ready ? "1" : "0" }, origin) });
  if (u.pathname === "/app/assets/app.js") return route.fulfill({ contentType: "text/javascript", body: APP_JS });
  if (u.pathname === "/app/assets/app.css") return route.fulfill({ contentType: "text/css", body: APP_CSS });
  if (u.pathname === "/api/app/me") return reply(session);
  if (u.pathname === "/api/app/brain-settings") {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), {});
    settingsReads++;
    if (failedRead) return route.fulfill({ status: 503, json: {} });
    return reply({ ocr_enabled: false, daily: { age_hours: 2, result: "complete" },
      drive: { folder_selections: 3, last_ingest_at: "2026-12-14T12:10:00.000Z" } });
  }
  if (u.pathname === "/api/app/conversation-summary-policy") {
    if (route.request().method() === "POST") {
      assert.deepEqual(route.request().postDataJSON(), { conversation_summaries_enabled: !chatEnabled });
      chatEnabled = !chatEnabled;
      policyWrites++;
    }
    return reply({ conversation_summaries_enabled: chatEnabled, revision: policyWrites });
  }
  if (u.pathname === "/api/fin/snapshot") {
    if (route.request().postDataJSON().sections?.includes("cash")) return reply({ cash: { covered: [
      { account_slug: "another-account", as_of: "2026-05-01" }, { account_slug: "operating-studio", as_of: "2026-11-25" },
    ], missing: [] } });
    return reply({ ledger_installed: true, entities: [company], accounts: [], unavailable: false });
  }
  if (u.pathname === "/api/owner/preferences/read") return reply({ preferences: [] });
  if (u.pathname === "/api/app/system") return unavailable ? route.fulfill({ status: 503, json: { error: "unavailable" } }) : reply({
    sources: needsRepair ? [{ ...sources[0], state: "needs_you", reconnect_url: "/app?view=access&google=manage",
      owner_status: { tier: "needs_you", label: "Needs you", sentence: "Sign in to Google again." } }, ...sources.slice(1)] : sources, unavailable: [],
  });
  if (u.pathname === "/api/bank-feed/status") return reply({ configured: true, provider: "plaid", time_zone: "UTC", connections: [bank], needs_attention: [] });
  if (u.pathname === "/api/bank-feed/catch-up") {
    assert.equal(route.request().method(), "POST");
    assert.deepEqual(route.request().postDataJSON(), { item_ref: bank.item_ref });
    delete bank.health.tie_out_reason;
    return reply({ queued: true });
  }
  if (u.pathname === "/api/bank-feed/accounts") return reply({ accounts: accounts.map((row, index) =>
    needsRepair && !assigned && index === 1 ? { ...row, assignment: { state: "assignment_required" } } : row), summary: { assignment_required: needsRepair && !assigned ? 1 : 0 } });
  if (u.pathname === "/api/bank-feed/accounts/assign") {
    const body = route.request().postDataJSON();
    assert.equal(body.account_ref, "8932"); assert.equal(body.entity_slug, "studio");
    assigned = true; assignmentWrites++;
    return reply({ assigned: true, account_ref: body.account_ref, entity_scope: { entity_slug: body.entity_slug } });
  }
  if (u.pathname === "/api/fin/documents") return reply({ ledger_installed: true, documents: [
    { fin_doc_uid: "nov", title: "Rent statement", doc_kind: "statement", period_end: "2026-11-30", entity_slug: "studio", received_from: "Office", readable: true },
    { fin_doc_uid: "dec", title: "Rent statement", doc_kind: "statement", period_end: "2026-12-08", entity_slug: "studio", received_from: "Landlord", readable: true },
  ] });
  if (u.pathname === "/api/rag/unified") return reply({ results: [{ doc_uid: "doc-x", title: "Office lease", source_kind: "drive", snippet: "Extension to March." }] });
  if (u.pathname === "/api/rag/think") thinks++;
  return route.fulfill({ status: 404, json: { error: "unavailable" } });
});
const shot = async name => {
  if (process.env.OWNER_SCREENSHOTS) await page.screenshot({ path: join(process.env.OWNER_SCREENSHOTS, name + ".png"), fullPage: name === "mobile-390" || name.startsWith("settings-"), animations: "disabled" });
};
let passed = 0;
const test = async (label, fn) => { await fn(); console.log("PASS", label); passed++; };
const search = page.getByRole("searchbox");
const dialog = page.getByRole("dialog");
try {
  await page.goto(origin + "/app");
  await test("owner Home and confirmed all-clear", async () => {
    await page.getByRole("heading", { name: "What do you want to do?" }).waitFor();
    await page.getByText("Nothing needs you right now.", { exact: true }).waitFor();
    await shot("desktop-1280");
    await shot("home-1280");
  });
  await test("Brain settings use live reads and one confirmed chat switch at both widths", async () => {
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    const group = page.getByRole("region", { name: "Brain settings" });
    const toggle = group.getByRole("switch", { name: "Save chat summaries" });
    await group.getByText(/3 folders selected/).waitFor();
    await group.getByText(/Last reported run 2 hours ago/).waitFor();
    await group.getByText(/Schedule and next run unconfirmed/).waitFor();
    await toggle.waitFor();
    assert.equal(await group.getByRole("switch").count(), 1);
    assert.equal(await toggle.getAttribute("aria-checked"), "false");
    assert.equal(policyWrites, 0);
    await toggle.click();
    await group.getByRole("switch", { checked: true }).waitFor();
    assert.equal(policyWrites, 1);
    await group.getByText("Off", { exact: true }).waitFor();
    const cdp = await page.context().newCDPSession(page);
    for (const width of [1280, 390]) {
      if (width === 390) await cdp.send("Emulation.setDeviceMetricsOverride", {
        width, height: 844, mobile: true, deviceScaleFactor: 1, screenWidth: width, screenHeight: 844,
      });
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const metrics = await page.evaluate(() => ({
        width: innerWidth, visual: visualViewport.width, scroll: document.documentElement.scrollWidth,
      }));
      console.log("Settings", metrics, "sideways_scroll", metrics.scroll > width ? "yes" : "no");
      assert.equal(metrics.width, width);
      assert.equal(metrics.visual, width);
      assert.ok(metrics.scroll <= width);
      await shot("settings-" + width);
    }
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await cdp.detach();
    failedRead = true;
    const before = settingsReads;
    await group.getByRole("button", { name: "Check status" }).click();
    await group.getByText("Unconfirmed", { exact: true }).waitFor();
    assert.ok(settingsReads > before);
    assert.equal(await group.getByText(/3 folders selected/).count(), 0);
    assert.equal(await toggle.getAttribute("aria-checked"), "true");
    await toggle.click();
    await group.getByRole("switch", { checked: false }).waitFor();
    assert.equal(policyWrites, 2);
    failedRead = false;
    await page.goto(origin + "/app");
    await search.waitFor();
  });
  await test("the exact account opens by keyboard", async () => {
    await page.keyboard.press("/"); await search.fill("Operating 8932"); await page.getByRole("button", { name: /Operating • 8932/ }).waitFor();
    await search.press("Enter");
    await dialog.getByRole("heading", { name: "Operating • 8932" }).waitFor();
    await dialog.getByText(/Dec 8, 2026/).waitFor();
    await dialog.getByText(/Balance as of Nov 25/).waitFor();
    await page.keyboard.press("Escape"); assert.equal(await dialog.count(), 0);
  });
  await test("duplicate record titles retain their identity", async () => {
    await search.fill("Rent 2026-12");
    await page.getByRole("button", { name: /Rent statement.*Landlord/ }).click();
    await dialog.getByText("Received from Landlord").waitFor(); await dialog.getByRole("button", { name: "Close" }).click();
  });
  await test("saved evidence opens the matching passage", async () => {
    await search.fill("office lease");
    await page.getByRole("button", { name: /Office lease.*Drive/ }).waitFor();
    await search.press("Enter"); await dialog.getByText("Extension to March.").waitFor();
    await page.keyboard.press("Escape");
  });
  await test("Enter during discovery opens a unique exact evidence title", async () => {
    await search.fill(""); await search.fill("Office lease"); await search.press("Enter");
    await dialog.getByRole("heading", { name: "Office lease" }).waitFor();
    await page.keyboard.press("Escape");
  });
  await test("money question survives the scope choice without submission", async () => {
    const words = "How much did the studio spend in November?";
    await search.fill(words); await search.press("Enter");
    await dialog.waitFor(); assert.equal(await dialog.getByLabel("Your question").inputValue(), words);
    await dialog.getByRole("button", { name: /Open in Ask/ }).click();
    await page.getByRole("button", { name: "Whole Brain", exact: true }).click();
    assert.equal(await page.getByLabel("Ask your brain anything").inputValue(), words); assert.equal(thinks, 0);
  });
  for (const view of ["banks", "connections"]) await test(view + " clears a balance gap on readback without repair", async () => {
    bank.health.tie_out_reason = "tie_out_gap";
    const start = requests.length;
    await page.goto(origin + "/app?view=" + view);
    await page.getByText(/catching up on transactions and balances/).first().waitFor();
    assert.equal(await page.locator('a[href*="mode=reauthorise"]').count(), 0);
    await page.getByText(/Up to date|The last check finished/).first().waitFor();
    assert.equal(await page.getByText(/catching up on transactions and balances/).count(), 0);
    assert.deepEqual(requests.slice(start).filter(path => /catch-up|link-token/.test(path)), ["/api/bank-feed/catch-up"]);
  });
  await test("local sources render and cloud-only setup stays hidden", async () => {
    needsRepair = true; await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + "/app?view=connections");
    await page.getByRole("link", { name: "Reconnect Gmail" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Reconnect Gmail" }).getAttribute("href"), "/app?view=access&google=manage");
    await page.getByText("Files and folders", { exact: true }).waitFor();
    assert.equal(await page.getByText("Cloud-only Drive", { exact: true }).count(), 0);
    assert.equal(await page.getByRole("heading", { name: "Cloud connections" }).count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await shot("mobile-390");
  });
  await test("unassigned count and reviewed write select the same account", async () => {
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: /Businesses & accounts.*1 unassigned/ }).click();
    await page.getByRole("button", { name: /8932/ }).click(); await dialog.getByRole("combobox").selectOption("studio");
    await dialog.getByRole("button", { name: "Review assignment" }).click();
    assert.equal(assignmentWrites, 0); await dialog.getByRole("button", { name: "Confirm assignment" }).click();
    await page.getByText("0 unassigned accounts.", { exact: true }).waitFor(); assert.equal(assignmentWrites, 1);
  });
  await test("cloud setup follows the install field independently of owner Home", async () => {
    ready = true; await page.goto(origin + "/app?view=connections");
    await page.getByRole("heading", { name: "Cloud connections" }).waitFor();
    await page.getByText("Cloud-only Drive", { exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: /Outlook mail and calendar setup/ }).count(), 0);
  });
  await test("an unavailable source inventory cannot produce an all-clear", async () => {
    unavailable = true; await page.reload(); await page.getByText("Source inventory is unavailable.").first().waitFor();
    assert.equal(await page.getByText("Nothing needs you right now.", { exact: true }).count(), 0);
  });
  await test("search opens the Claude setting with this install's address", async () => {
    await page.getByRole("link", { name: "Home", exact: true }).click(); await search.fill("copy address");
    await page.getByRole("link", { name: /Connect Claude/ }).click();
    assert.equal(await page.getByLabel("Claude connection address").inputValue(), origin + "/mcp");
  });
  await test("Classic view opens the old Home and preserves classic navigation", async () => {
    await page.getByRole("link", { name: "Classic view" }).click();
    const nav = page.getByRole("navigation", { name: "Primary" });
    await nav.getByRole("button", { name: "Banks" }).click();
    await nav.getByRole("button", { name: "Home" }).click();
    assert.equal(new URL(page.url()).searchParams.get("classic"), "1");
    assert.equal(await search.count(), 0); await page.getByRole("link", { name: "Owner Home" }).click(); await search.waitFor();
    assert.deepEqual(errors, []);
  });
  await test("help draft review stays on the device", async () => {
    await page.getByRole("link", { name: "Help with my Brain" }).click();
    const start = requests.length;
    await page.getByLabel("What would you like help with?").fill("The paperwork folder stopped reading.");
    await page.getByRole("checkbox").check(); await page.getByRole("button", { name: "Prepare draft" }).click();
    assert.match(await page.getByLabel("Your draft").inputValue(), /paperwork folder.*review a checkup/s);
    assert.equal(requests.length, start);
  });
  await test("guest and signed-out deep links never load owner inventories", async () => {
    session = { signed_in: true, brain: "Fixture", principal: { kind: "grant", grant_id: "fixture", document_count: 0, capabilities: ["documents:read", "ask"] },
      workspace: { home: false, documents: true, ask: true, add_review: false, access: false, bank: false, targets: false, preferences: false } };
    const start = requests.length;
    await page.goto(origin + "/app?view=connections");
    await page.getByRole("navigation", { name: "Shared workspace" }).waitFor();
    session = { signed_in: false }; await page.goto(origin + "/app?view=settings");
    await page.getByRole("heading", { name: "Sign in to your Financial Brain" }).waitFor();
    await page.getByText("Can't sign in?", { exact: true }).click();
    await page.getByLabel("What would you like help with?").fill("My passkey stopped working.");
    await page.getByRole("button", { name: "Prepare draft" }).click();
    assert.match(await page.getByLabel("Your draft").inputValue(), /My passkey stopped working/);
    assert.equal(requests.slice(start).some(path => /bank-feed|fin\/|app\/(?:system|brain-settings|conversation-summary-policy)/.test(path)), false);
    assert.equal(await page.getByRole("link", { name: "Classic view" }).count(), 0);
  });
  console.log(`Owner screens browser checks: ${passed}/${passed}`);
} finally { await browser.close(); }
