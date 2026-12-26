import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import worker from "../../../worker/src/index.js";

const origin = "https://owner.fixture.invalid";
const output = process.env.BRAIN_BROWSER_OUTPUT_DIR;
if (output) await mkdir(output, { recursive: true });
const browserEnv = Object.fromEntries(["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA"]
  .filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
const browser = await chromium.launch({ headless: true, env: browserEnv });
const now = "2026-11-29T19:00:00Z";
const owner = { signed_in: true, principal: { kind: "owner", grant_id: null }, owner: "Owner",
  devices: [{ credential_id: "fixture-device", nickname: "Owner’s laptop", created_at: Date.parse(now), last_used_at: Date.parse(now) }],
  connections: [{ client_id: "fixture-assistant", name: "Connected app", can_write: false, connected_at: Date.parse(now) }] };
const guest = { signed_in: true, principal: { kind: "grant", grant_id: "fixture-grant" }, workspace: {
  home: false, documents: true, ask: true, add_review: false, access: false, bank: false, targets: false, preferences: false,
} };
const banks = { configured: true, setup_available: true, provider: "plaid", time_zone: "America/Phoenix", connections: [
  { item_ref: "fixture-current", institution_label: "Example Bank", status: "connected", health: { state: "healthy", last_successful_sync_at: "2026-11-29T16:24:00Z" } },
  { item_ref: "fixture-behind", institution_label: "Example Credit Union", status: "connected", health: { state: "overdue", last_successful_sync_at: "2026-11-26T21:08:00Z" } },
  { item_ref: "fixture-expired", institution_label: "Example Savings", status: "reauth_required", action: "reauthorise", health: { state: "login_required", needs_sign_in: true, last_successful_sync_at: "2026-11-26T16:12:00Z" } },
  { item_ref: "fixture-unknown", institution_label: "Example Trust", status: "error", health: { state: "error" } },
] };
const inventory = { accounts: [
  { connection_ref: "fixture-current", account_ref: "fixture-checking", masked_identifier: "Checking ending 3003", assignment: { entity_label: "Business" }, coverage: { state: "complete", covered_from: "2026-11-01", covered_to: "2026-11-29" } },
  { connection_ref: "fixture-current", account_ref: "fixture-savings", masked_identifier: "Savings ending 4004", assignment: { entity_label: "Business" }, coverage: { state: "partial", covered_to: "2026-11-29" } },
] };
let passed = 0;
function check(value, label) {
  assert.ok(value, label);
  passed++;
}

try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: width === 390 ? 844 : 1000 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(5000);
    await page.clock.setFixedTime(new Date(now));
    let principal = owner;
    let status = banks;
    let accountResponse = inventory;
    let holdAccounts;
    let entities = [];
    let disconnects = 0;
    let statusGets = 0;
    const errors = [];
    await page.addInitScript(() => {
      window.cspViolations = 0;
      document.addEventListener("securitypolicyviolation", () => window.cspViolations++);
    });
    page.on("pageerror", (error) => errors.push(error.name));
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) { errors.push("off-origin request"); return route.abort(); }
      const json = (body, status = 200) => route.fulfill({ status, json: body });
      if (url.pathname.startsWith("/api/")) assert.equal(request.headers()["x-brain-app"], "1");
      if (url.pathname === "/api/app/me") return json(principal);
      if (url.pathname === "/api/bank-feed/status") {
        statusGets++;
        assert.equal(request.method(), "GET");
        if (status === 401) return json({ code: "session_required" }, 401);
        if (status === 502) return json({ code: "BANK_STATUS_UNAVAILABLE" }, 502);
        return json(status);
      }
      if (url.pathname === "/api/bank-feed/accounts") {
        assert.equal(request.method(), "GET");
        if (holdAccounts) {
          holdAccounts(route);
          holdAccounts = undefined;
          return;
        }
        if (accountResponse === 401) return json({ code: "session_required" }, 401);
        return accountResponse === 502 ? json({ unavailable: true }, 502) : json(accountResponse);
      }
      if (url.pathname === "/api/bank-feed/disconnect") { disconnects++; return json({ ok: true, revoked_at_provider: true }); }
      if (url.pathname === "/api/fin/snapshot") return json({ ledger_installed: true, entities });
      if (url.pathname === "/api/owner/preferences/read") return json({ preferences: [] });
      if (url.pathname === "/api/app/document-access/status") return json({ status: "ready", scope_rule: "exact_document_ids_only", default_access: "owner_only", grants: [] });
      if (url.pathname === "/api/app/devices/revoke") return json({ removed: false, reason: "Keep at least one owner passkey." });
      if (url.pathname.startsWith("/api/")) return json({});
      const response = await worker.fetch(new Request(request.url()), {}, {});
      return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
    });
    const screenshot = async (name, options = {}) => {
      if (output) await page.screenshot({ path: resolve(output, `${name}-${width}.png`), animations: "disabled", ...options });
    };
    const primary = page.getByRole("navigation", { name: "Primary" });
    const heading = (name) => page.getByRole("heading", { name, exact: true });
    await page.goto(`${origin}/app?view=banks`);
    await heading("Your connections").waitFor();
    check((await primary.getByRole("button").allTextContents()).join(" ") === "Home Banks Access Sources Help More", `primary menu at ${width}`);
    check(await primary.getByRole("button", { name: "Banks" }).getAttribute("aria-current") === "page", `active Banks at ${width}`);
    await page.getByText("Up to date", { exact: true }).waitFor();
    check(await page.getByText("Connected. Last full check today at 9:24 AM.", { exact: true }).isVisible(), `owner time zone at ${width}`);
    check(await page.getByText("Bank connections are read-only.", { exact: true }).isVisible(), `read-only note at ${width}`);
    check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), `Banks fits at ${width}`);
    await screenshot("banks", { fullPage: true });
    const repair = page.getByRole("link", { name: "Sign in again", exact: true });
    await repair.focus();
    check(await repair.evaluate((node) => node === document.activeElement), `keyboard repair at ${width}`);
    const currentRow = page.locator("li").filter({ has: heading("Example Bank") });
    const details = currentRow.locator("summary").first();
    await details.focus();
    await details.press("Enter");
    check(await currentRow.getByText("Checking ending 3003", { exact: true }).isVisible(), `masked account at ${width}`);
    check(await currentRow.getByText("Some older records may be missing.", { exact: true }).isVisible(), `coverage caveat at ${width}`);
    await currentRow.getByRole("button", { name: "Disconnect", exact: true }).click();
    check(await currentRow.getByText(/New transactions stop/).isVisible() && disconnects === 0, `disconnect confirmation at ${width}`);

    await primary.getByRole("button", { name: "More" }).click();
    await page.getByRole("button", { name: "Ask & Explore" }).waitFor();
    if (output) await page.locator("header").first().screenshot({ path: resolve(output, `header-${width}.png`) });
    await screenshot("more");
    const accessTab = primary.getByRole("button", { name: "Access" });
    await accessTab.focus();
    await accessTab.press("Enter");
    await heading("Access").waitFor();
    check(await heading("Your passkeys").isVisible() && await heading("Connected AI").isVisible() && await heading("Shared documents").isVisible(), `access controls at ${width}`);
    check(await page.getByRole("link", { name: "Connect a bank" }).count() === 0, `connect entry only in Banks at ${width}`);
    await page.getByText("No documents are shared yet.", { exact: true }).waitFor();
    check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), `Access fits at ${width}`);
    await screenshot("access", { fullPage: true });
    await page.getByLabel("Manage passkey Owner’s laptop").click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await page.getByRole("button", { name: "Yes", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Keep at least one owner passkey." }).waitFor();
    check(await page.getByText("Owner’s laptop", { exact: true }).first().isVisible(), `last passkey guard at ${width}`);
    await page.getByText("Connect an app", { exact: true }).click();
    check(await page.getByRole("button", { name: "Copy", exact: true }).isVisible() && await page.getByText("Reads only").isVisible(), `AI setup and permission at ${width}`);
    await page.getByText("Share documents", { exact: true }).click();
    check(await page.getByText(/helps you find the individual documents/).isVisible(), `document-sharing setup at ${width}`);
    await page.getByText("Preferences", { exact: true }).click();
    await page.getByText("Sign out", { exact: true }).first().click();
    await page.getByText("Technical details for your installer", { exact: true }).click();
    check(await heading("Owner preferences").isVisible() && await heading("Signing out").isVisible() && await heading("Passkey checks").isVisible(), `Access disclosures at ${width}`);
    const manage = page.getByRole("link", { name: "Manage banks" });
    await manage.focus();
    await manage.press("Enter");
    await heading("Your connections").waitFor();
    await page.goBack();
    await heading("Access").waitFor();
    check(new URL(page.url()).searchParams.get("view") === "access", `browser Back at ${width}`);

    accountResponse = 502;
    await primary.getByRole("button", { name: "Banks" }).click();
    await page.getByText("Account details are unavailable.", { exact: true }).first().waitFor();
    check(await heading("Example Bank").isVisible(), `verified link survives account failure at ${width}`);

    const accountStarted = new Promise((done) => { holdAccounts = done; });
    await page.reload();
    await heading("Your connections").waitFor();
    const heldAccounts = await accountStarted;
    accountResponse = inventory;
    await page.getByRole("button", { name: "Check again" }).click();
    await page.locator("li").filter({ has: heading("Example Bank") }).locator("summary").click();
    await page.getByText("Checking ending 3003", { exact: true }).waitFor();
    await heldAccounts.fulfill({ json: { accounts: [] } }).catch(() => {});
    check(await page.getByText("Checking ending 3003", { exact: true }).isVisible(), `late account read at ${width}`);

    status = 502;
    await page.getByRole("button", { name: "Check again" }).click();
    await heading("We couldn’t check your banks").waitFor();
    check(await heading("Last known").isVisible() && await page.getByText(/couldn’t read the saved bank status/).isVisible(), `specific failure at ${width}`);
    check(await repair.count() === 0 && await page.getByRole("link", { name: "Connect a bank" }).count() === 0, `failed read blocks changes at ${width}`);
    await screenshot("banks-unavailable", { fullPage: true });
    status = { ...banks, connections: [] };
    const beforeRetry = statusGets;
    await page.getByRole("button", { name: "Try again" }).click();
    await heading("No banks connected yet").waitFor();
    check(statusGets === beforeRetry + 1, `retry only reads status at ${width}`);
    await screenshot("banks-empty");

    status = 401;
    await primary.getByRole("button", { name: "Access" }).click();
    await primary.getByRole("button", { name: "Banks" }).click();
    await heading("Sign in to your Financial Brain").waitFor();
    check(await page.getByText(/Your sign-in ended/).isVisible(), `status 401 opens sign-in at ${width}`);

    status = banks;
    accountResponse = 401;
    await page.reload();
    await page.getByText(/Your sign-in ended/).waitFor();
    check(await heading("Sign in to your Financial Brain").isVisible(), `account 401 opens sign-in at ${width}`);

    principal = { signed_in: false };
    await page.reload();
    await heading("Sign in to your Financial Brain").waitFor();
    const signIn = page.getByRole("button", { name: "Use your passkey" });
    check(await signIn.isVisible() && (await signIn.boundingBox()).height >= 44, `sign-in action at ${width}`);
    await screenshot("sign-in");
    await signIn.focus();
    check(await signIn.evaluate((node) => node === document.activeElement), `sign-in keyboard focus at ${width}`);
    check(await page.evaluate(() => document.documentElement.scrollWidth === innerWidth), `sign-in fits at ${width}`);
    principal = owner;
    entities = [{ entity_slug: "fixture-business", label: "Business", legal_name: "Business", entity_kind: "business", status: "active" }];
    await page.goto(`${origin}/app?view=advanced`);
    await heading("More").waitFor();
    check(await page.getByRole("button", { name: "Set up your financial list" }).isVisible(), `More deep link at ${width}`);
    await page.getByRole("button", { name: "This Year", exact: true }).click();
    await page.getByRole("button", { name: "Business", exact: true }).waitFor();
    check(await page.getByRole("button", { name: "Whole Brain", exact: true }).count() === 0, `entity-required More entry at ${width}`);
    await primary.getByRole("button", { name: "More" }).click();
    await page.getByRole("button", { name: "Documents", exact: true }).click();
    await page.getByRole("button", { name: "Whole Brain", exact: true }).waitFor();
    check(await page.getByRole("button", { name: "Business", exact: true }).isVisible(), `explicit one-business choice at ${width}`);
    principal = guest;
    await page.goto(`${origin}/app?view=banks`);
    await page.getByRole("button", { name: "Documents", exact: true }).waitFor();
    check(await primary.getByRole("button").count() === 0 && await page.getByRole("button", { name: "Banks" }).count() === 0, `guest scope at ${width}`);
    check(!errors.length && await page.evaluate(() => window.cspViolations) === 0, `browser and CSP at ${width}`);
    await page.close();
  }
} finally {
  await browser.close();
  console.log(`Owner settings browser checks: ${passed} passed`);
}
