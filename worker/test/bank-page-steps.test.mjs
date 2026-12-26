import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { connectPageHtml } from "../src/lib/bank-feed.js";
import { bankRowOutcome as reactOutcome } from "../../frontend/src/lib/bank-outcome.ts";
import { runBankStatusCommand } from "../../operations/bank-feed-status.mjs";

const NOW = "2026-11-01T12:00:00.000Z";
const config = {
  provider: "plaid", environment: "sandbox", linkGlobal: "Plaid",
  linkSdkUrl: "https://cdn.plaid.com/link/v2/stable/link-initialize.js",
  apiBase: "https://sandbox.plaid.com",
};
const page = () => connectPageHtml(config, { ownerEntityCount: 0 });

// A small DOM runs the shipped inline script, including visibility inherited
// from collapsed steps. No browser, provider, credentials or CLI is involved.
class Node {
  constructor(tag, attrs = {}) {
    this.tagName = tag.toUpperCase(); this.children = []; this.parent = null;
    this.id = attrs.id || ""; this.className = attrs.class || "";
    this.hidden = "hidden" in attrs; this.open = "open" in attrs;
    this.disabled = "disabled" in attrs; this.value = attrs.value || "";
    this.text = "";
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map((node) => node.textContent).join(""); }
  addEventListener(type, fn) { this["on" + type] = fn; }
  get options() { return this.children.filter((node) => node.tagName === "OPTION"); }
  querySelectorAll(selector) {
    const [tag, ...classes] = selector.split(".");
    return this.children.flatMap((node) => [
      ...((!tag || node.tagName === tag.toUpperCase()) && classes.every((name) => node.className.split(" ").includes(name)) ? [node] : []),
      ...node.querySelectorAll(selector),
    ]);
  }
}
function parseBody(html) {
  const root = new Node("body"); const stack = [root]; const nodes = new Map();
  const body = html.split("<body>")[1].split("<script")[0];
  for (const token of body.matchAll(/<\/(\w+)>|<(\w+)\b([^>]*)>|([^<]+)/g)) {
    if (token[1]) { if (stack.at(-1).tagName === token[1].toUpperCase()) stack.pop(); }
    else if (token[2]) {
      const attrs = Object.fromEntries([...token[3].matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1], m[2] || ""]));
      const node = new Node(token[2], attrs); stack.at(-1).append(node);
      if (node.id) nodes.set(node.id, node);
      if (!["input", "br", "meta", "link"].includes(token[2])) stack.push(node);
    } else stack.at(-1).text += token[4];
  }
  return { root, nodes };
}
const visible = (node) => Boolean(node) && !node.hidden && (!node.parent ||
  (visible(node.parent) && (node.parent.tagName !== "DETAILS" || node.parent.open || node.tagName === "SUMMARY")));
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(setImmediate); };
const account = (assigned = false) => ({ account_ref: "fixture-account", institution_label: "Example Bank",
  masked_identifier: "Checking ending 0001", assignment: { state: assigned ? "assigned" : "assignment_required", entity_label: "Owner" } });
const bank = (overrides = {}) => ({ item_ref: "fixture-bank", institution_label: "Example Bank", status: "connected",
  connected_at: "2026-11-01T11:00:00.000Z", accounts_needing_owner: 0,
  health: { state: "never_synced", last_successful_sync_at: null }, ...overrides });
const currentBank = () => bank({ health: { state: "healthy", last_successful_sync_at: "2026-11-01T11:30:00.000Z" } });
async function run({ accounts = [], connections = [], entities = [], failAccounts = false, failStatus = false,
  status = {}, statusGate, pauseOn, storage = new Map(),
  hash = "", search = "", now = NOW, savedLink, accountState, onExchange = () => ({}) } = {}) {
  const { html } = page(); const { root, nodes } = parseBody(html);
  const state = { accounts, connections, failAccounts, failStatus, status, pauseOn }; const calls = []; const timers = [];
  const location = new URL("https://brain.invalid/app/connect/bank" + search + hash);
  const links = [];
  if (savedLink) storage.set("bank_link_session", JSON.stringify(savedLink));
  let requestNumber = 0;
  const context = vm.createContext({
    document: { getElementById: (id) => nodes.get(id), createElement: (tag) => new Node(tag), visibilityState: "visible" },
    location,
    history: { replaceState(_state, _title, url) { location.href = new URL(url, location).href; } },
    crypto: { randomUUID: () => "fixture-request-" + (++requestNumber).toString().padStart(4, "0") },
    Plaid: { create(link) { return { open() { links.push(link); } }; } },
    URL, URLSearchParams, Date: class extends Date { static now() { return Date.parse(now); } },
    sessionStorage: { getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); },
    fetch: async (path, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path, method: init.method, body, headers: init.headers });
      if (path === state.pauseOn) {
        state.status.writes_paused = true;
        return { ok: false, status: 503, json: async () => ({ code: "BANK_WRITES_PAUSED", paused: true, ...state.pauseError }) };
      }
      let data;
      if (path === "/api/bank-feed/accounts") {
        if (state.failAccounts) return { ok: false, status: 503, json: async () => ({ code: "BANK_SYNC_FAILED" }) };
        data = { state: accountState, accounts: state.accounts, summary: { assignment_required: state.accounts.filter((a) => a.assignment.state !== "assigned").length } };
      } else if (path === "/api/bank-feed/status") {
        await statusGate;
        if (state.failStatus) return { ok: false, status: 503, json: async () => ({ code: "BANK_SYNC_FAILED" }) };
        data = { ...state.status, connections: state.connections };
      } else if (path === "/api/bank-feed/catch-up") data = { queued: true };
      else if (path === "/api/fin/snapshot") data = { entities };
      else if (path === "/api/bank-feed/link-token") data = { mode: body.mode, link_token: "fixture-link", session_ref: body.request_id };
      else if (path === "/api/bank-feed/exchange") data = onExchange(state, body);
      else if (path === "/api/bank-feed/accounts/assign") {
        const target = state.accounts.find((value) => value.account_ref === body.account_ref);
        assert.ok(target, "the owner choice names a rendered account");
        assert.ok(entities.some((entity) => entity.entity_slug === body.entity_slug), "the owner choice comes from the loaded list");
        target.assignment = { state: "assigned", entity_label: "Owner", entity_scope: { entity_slug: body.entity_slug } };
        for (const connection of state.connections) connection.accounts_needing_owner = state.accounts.filter((value) => value.assignment.state !== "assigned").length;
        data = { changed: true };
      }
      else throw new Error("Unexpected route in page probe");
      return { ok: true, status: 200, json: async () => data };
    },
  });
  context.window = context;
  const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]).filter(Boolean);
  assert.equal(scripts.length, 1, "the real page script was found");
  vm.runInContext(scripts[0], context); await flush();
  return { nodes, root, storage, state, calls, context, timers, links, async reload() { await vm.runInContext("loadConnections()", context); await flush(); } };
}

const ownedEntity = { entity_slug: "fixture-owner", label: "Owner", status: "active", relationship: "owned" };
const repairSearch = "?mode=reauthorise&item_ref=fixture-bank";
const repairReceipt = { item_ref: "fixture-bank", updated: true, exchanged: false, health_verified: true,
  verified_at: "2026-11-01T11:35:00Z" };
async function completeLink(p, mode) {
  const start = p.nodes.get("start");
  assert.ok(visible(start) && !start.disabled, "the real Link action can be clicked");
  const before = p.links.length;
  await start.onclick(); await flush();
  assert.equal(p.links.length, before + 1, "the Link action reached the SDK");
  const request = p.calls.filter((call) => call.path === "/api/bank-feed/link-token").at(-1);
  assert.equal(request.body.mode, mode);
  assert.equal(request.body.item_ref, mode === "reauthorise" ? "fixture-bank" : null);
  await p.links.at(-1).onSuccess("fixture-public", {}); await flush();
  assert.equal(p.calls.filter((call) => call.path === "/api/bank-feed/exchange").length, before + 1,
    "successful Link reached the real exchange callback");
}

async function chooseAccountOwner(p) {
  const radio = p.nodes.get("accounts").querySelectorAll("input").find((node) => node.type === "radio" && node.value === "mixed");
  assert.ok(visible(radio), "the bank owner question is reachable");
  radio.checked = true; radio.onchange();
  const card = p.nodes.get("accounts").querySelectorAll("article")[0];
  assert.ok(card, "the account reached the real owner renderer");
  const select = card.querySelectorAll("select")[0];
  const button = card.querySelectorAll("button").find((node) => node.textContent === "Assign account");
  assert.ok(visible(select) && visible(button) && !button.disabled, "the owner pick and save are reachable");
  assert.equal(select.value, "", "the owner was not chosen automatically");
  select.value = ownedEntity.entity_slug; select.onchange(); button.onclick(); await flush();
  assert.equal(p.calls.filter((call) => call.path === "/api/bank-feed/accounts/assign").length, 1,
    "the owner's explicit pick reached the assignment route");
  await p.reload();
}

test("STEP 1 has one primary action before accounts exist; later steps and saved connections stay hidden", async () => {
  const p = await run();
  assert.ok(p.calls.some((c) => c.path === "/api/bank-feed/accounts"), "the empty-account decision was reached");
  assert.ok(p.nodes.get("connect-heading")?.textContent.includes("STEP 1 of 3"), "the first step has its number");
  const primary = p.root.querySelectorAll("button").filter((n) => visible(n) && !n.className.includes("secondary"));
  assert.deepEqual(primary.map((n) => n.id), ["start"]);
  assert.equal(visible(p.nodes.get("account-step")), false);
  assert.equal(visible(p.nodes.get("sync-step")), false);
  assert.equal(visible(p.nodes.get("saved-connections")), false);
  assert.ok(p.nodes.get("connect-body").textContent.includes("⏱ About 2 minutes"));
});

test("accounts reveal STEP 2 and preserve the accounts anchor and today's assignment UI", async () => {
  const p = await run({ accounts: [account()], connections: [bank({ accounts_needing_owner: 1 })] });
  assert.equal(p.nodes.get("accounts").querySelectorAll("article").length, 1, "an account reached the real renderer");
  assert.equal(visible(p.nodes.get("account-step")), true);
  assert.ok(p.nodes.get("accounts-heading").textContent.includes("STEP 2 of 3 · Whose accounts are these?"));
  assert.equal(visible(p.nodes.get("accounts")), true, "the Choose owners anchor is inside the visible second step");
  assert.ok(p.nodes.get("account-step").querySelectorAll("div").includes(p.nodes.get("accounts")), "STEP 2 retains id=accounts");
  assert.equal(visible(p.nodes.get("sync-step")), false);
  assert.equal(visible(p.nodes.get("connect-body")), false);
  assert.ok(p.nodes.get("connect-heading").textContent.includes("✓"));
  assert.ok(p.nodes.get("connect-heading").className.includes("ok"));
});

test("assigned accounts collapse STEP 2; first sync is Loading until exact success readback", async () => {
  const p = await run({ accounts: [account(true)], connections: [bank()] });
  assert.equal(p.calls.filter((c) => c.path === "/api/bank-feed/status").length, 1);
  assert.equal(p.nodes.get("account-step").open, false);
  assert.ok(p.nodes.get("accounts-heading").textContent.includes("✓"));
  assert.equal(visible(p.nodes.get("sync-step")), true);
  assert.equal(p.nodes.get("sync-heading").textContent, "STEP 3 of 3 · Loading your records");
  assert.equal(p.nodes.get("sync-status").textContent, "The last 30 days usually come first. You can close this page.");
  assert.ok(!p.nodes.get("sync-heading").textContent.includes("✓"));
  p.state.connections = [currentBank()]; await p.reload();
  assert.ok(p.nodes.get("sync-heading").textContent.includes("STEP 3 of 3 · Done ✓"));
  assert.ok(p.nodes.get("sync-heading").className.includes("ok"));
  assert.equal(visible(p.nodes.get("another")), true);
  assert.ok(p.calls.every((c) => c.method === "GET" || c.path === "/api/fin/snapshot"), "progress only reads data");
});

test("an arriving bank waits in calm words with no owner step until accounts arrive, then advances on refresh", async () => {
  const p = await run({ connections: [bank()] });
  assert.equal(p.nodes.get("connections").children.length, 1, "the arriving bank reached the list");
  assert.ok(p.nodes.get("arrival-status")?.textContent.includes("Plaid is sending your accounts. This usually takes less than a minute."));
  assert.equal(visible(p.nodes.get("account-step")), false);
  p.state.accounts = [account()]; p.state.connections = [bank({ accounts_needing_owner: 1 })]; await p.reload();
  assert.equal(visible(p.nodes.get("accounts")), true);
  assert.equal(p.nodes.get("accounts").querySelectorAll("article").length, 1);
});

const rawCheck = "Account ending 0001: The posted ledger comparison is unavailable or has changed since the bank check. Pending holds are excluded from the computed balance (0 holds, net USD 0.00). Net change checked since 2026-12-14T21:33:35.185Z; matching net balances do not prove complete income or spending history.";
const gapHealth = { state: "healthy", last_successful_sync_at: "2026-12-21T18:00:00.000Z",
  tie_out_reason: "tie_out_gap", tie_out_text: rawCheck, status_line: "Bank connection is up to date. " + rawCheck };
const callTime = "2026-12-21T19:23:00.000Z";

test("STEP 3 says the records are in, then the one open balance, once", async () => {
  const connection = bank({ connected_at: "2026-12-14T21:33:35.185Z", health: gapHealth, status_line: gapHealth.status_line });
  const p = await run({ accounts: [account(true)], connections: [connection], now: callTime });
  const status = p.nodes.get("sync-status");
  assert.ok(visible(status));
  assert.equal(status.className, "note");
  assert.equal(p.nodes.get("sync-heading").textContent, "STEP 3 of 3 · Done");
  assert.equal(status.textContent, "Your records are in. A balance at this bank does not match your records yet. We compare it again at the next daily check. Nothing for you to do now.");
  const line = p.nodes.get("connections").querySelectorAll(".connection-status")[0];
  assert.equal(visible(line), false, "said once: the row under it does not repeat the line");
  assert.doesNotMatch(p.root.textContent, /catching up|posted ledger|Pending holds|Problem|2026-12-\d\dT|Done ✓/);
  assert.equal(p.nodes.get("connections").querySelectorAll("a").length, 0);
  p.state.connections = [{ ...connection, health: { ...gapHealth, tie_out_reason: null } }];
  await p.reload();
  assert.match(p.nodes.get("sync-heading").textContent, /Done ✓/);
  assert.doesNotMatch(p.root.textContent, /posted ledger|Pending holds|catching up/);
});

test("gap catch-up ignores stale repair and OAuth links and the progress read clears STEP 3", async () => {
  for (const search of [repairSearch, "?oauth_state_id=fixture", "?oauth_state_id=legacy"]) {
    const connection = bank({ health: gapHealth });
    const p = await run({ accounts: [account(true)], connections: [connection], now: callTime, search,
      savedLink: search.endsWith("legacy") ? { mode: "connect", link_token: "fixture-link" }
        : { mode: "reauthorise", item_ref: connection.item_ref, link_token: "fixture-link" } });
    assert.equal(visible(p.nodes.get("start")),false);
    await p.nodes.get("start").onclick();
    assert.deepEqual(p.links,[]);
    assert.match(p.nodes.get("sync-status").textContent,/^Your records are in\. A balance at this bank does not match/);
    await p.reload();
    assert.equal(p.calls.filter(c => c.path.endsWith("/link-token")).length,0);
    const wakes = p.calls.filter(c => c.path.endsWith("/catch-up"));
    assert.equal(wakes.length,1);
    assert.equal(wakes[0].method,"POST");
    assert.equal(wakes[0].body.item_ref,connection.item_ref);
    p.state.connections = [bank({health:{...gapHealth,tie_out_reason:null}})];
    await p.timers.find(timer => timer.delay === 5000).fn();
    await flush();
    assert.match(p.nodes.get("sync-heading").textContent,/Done ✓/);
    assert.doesNotMatch(p.root.textContent,/catching up|does not match/);
  }
});

test("STEP 3 names the actual repair action even when the response also has a balance gap", async () => {
  for (const [status, replace] of [["reauth_required", false], ["permission_revoked", false], ["connected", true]]) {
    const connection = bank({ status, status_line: gapHealth.status_line, health: { ...gapHealth,
      needs_sign_in: !replace, needs_reconnect: replace } });
    const p = await run({ accounts: [account(true)], connections: [connection], now: callTime });
    const [action] = p.nodes.get("connections").querySelectorAll("a");
    assert.ok(visible(action));
    assert.ok(action.href.includes(replace ? "mode=replace" : "mode=reauthorise"));
    assert.equal(action.textContent, replace ? "Link again" : "Sign in again");
    assert.equal(p.nodes.get("sync-heading").textContent, "STEP 3 of 3 · One bank needs you");
    assert.match(p.nodes.get("sync-status").textContent, replace ? /must be linked once more/ : /asks you to sign in again/);
    assert.equal(p.root.textContent.split(p.nodes.get("sync-status").textContent).length, 2);
    assert.doesNotMatch(p.root.textContent, /posted ledger|Pending holds|catching up|2026-12-\d\dT/);
  }
});

test("L2 mapping keeps new partial sync calm and real errors or overdue banks as Problem", async () => {
  const p = await run({ accounts: [account(true)], connections: [bank()] });
  const outcome = (value) => vm.runInContext("bankRowOutcome(" + JSON.stringify(value) + ", Date.now())", p.context);
  assert.ok(outcome(bank({ accounts_needing_owner: 2 })).line.includes("2 accounts need an owner"));
  assert.equal(outcome(bank({ health: { state: "error", last_error_code: "BANK_SYNC_PARTIAL" } })).kind, "working");
  assert.equal(outcome(currentBank()).kind, "current");
  for (const value of [
    bank({ connected_at: "2026-10-30T11:00:00.000Z", health: { state: "error", last_error_code: "BANK_SYNC_PARTIAL" } }),
    bank({ status: "reauth_required" }), bank({ status: "permission_revoked" }),
    bank({ health: { needs_reconnect: true } }), bank({ health: { overdue: true } }),
    bank({ health: { last_error_code: "ITEM_LOGIN_REQUIRED", needs_sign_in: true } }),
    bank({ health: { last_error_code: "BANK_SYNC_FAILED" } }),
  ]) assert.equal(outcome(value).kind, "problem");
});

for (const [name, change, current, now = NOW] of [
  ["quiet account with a scheduled poll", { reconciliation: { state: "pending", refresh_pending: false },
    history: { state: "complete", partial: false, transactions_seen: 0 } }, true],
  ["unfinished refresh", { reconciliation: { state: "pending", refresh_pending: true } }, false],
  ["unconfirmed removal", { revocation: { state: "none", outcome_unknown: true } }, false],
  ["unknown removal outcome", { revocation: { outcome_state: "unknown" } }, false],
  ["partial history", { history: { partial: true } }, false],
  ["unfinished backfill", { history: { backfill_complete: false, partial: false } }, false],
  ["balance gap", { health: { ...currentBank().health, tie_out_reason: "tie_out_gap" } }, false],
  ["invalid calendar day", { health: { state: "healthy", last_successful_sync_at: "2026-11-31T12:00:00Z" } }, false, "2026-12-01T13:00:00Z"],
  ["an overdue receipt", { health: { state: "healthy", last_successful_sync_at: "2026-10-30T11:59:59Z" } }, false],
  ["a future receipt", { health: { state: "healthy", last_successful_sync_at: "2026-11-01T12:01:00Z" } }, false],
  ["a sign-in error", { status: "reauth_required", health: { state: "login_required", needs_sign_in: true } }, false],
]) test("bank page, React and local status agree on " + name, async () => {
  const row = { ...currentBank(), ...change };
  const p = await run({ accounts: [account(true)], connections: [row], accountState: "current", hash: "#accounts", now });
  assert.equal(p.nodes.get("connections").children.length, 1);
  assert.ok(visible(p.nodes.get("sync-step")) && visible(p.nodes.get("account-status")));
  const reads = [];
  let text;
  const status = await runBankStatusCommand({ manifestPath: "fixture" }, {
    loadManifest: () => ({ m: { brain: { domain: "brain.invalid" } } }), resolveAdminKey: () => "fixture",
    now: () => Date.parse(now), write: value => { text = value; },
    request: async (url, init) => {
      reads.push([init.method, new URL(url).pathname]);
      return Response.json(reads.length === 1 ? { status: "ok" } : { configured: true, connections: [row] });
    },
  });
  assert.deepEqual(reads, [["GET", "/health"], ["GET", "/api/bank-feed/status"]]);
  assert.match(text, /Example Bank/);
  const decision = vm.runInContext("bankRowOutcome(stepConnections[0], Date.now())", p.context);
  assert.deepEqual({
    connect: decision.kind === "current", done: p.nodes.get("sync-heading").textContent.includes("Done ✓"),
    another: visible(p.nodes.get("another")), react: reactOutcome(row, Date.parse(now)) === "CURRENT",
    local: !status.connections[0].needs_attention, claim: /up to date/i.test(text),
  }, { connect: current, done: current, another: true, react: current, local: current, claim: current });
  if (!current) assert.doesNotMatch(p.root.textContent, /assigned and current|● Current|Transactions are in/);
});

test("failed progress reads cannot report Done; the healthy readback is the green control", async () => {
  const p = await run({ accounts: [account(true)], connections: [currentBank()] });
  assert.ok(p.nodes.get("sync-heading")?.textContent.includes("Done ✓"), "healthy control reached Done");
  p.state.failAccounts = true; await p.reload();
  assert.ok(p.calls.filter((c) => c.path === "/api/bank-feed/accounts").length >= 3, "the failed read was attempted");
  assert.ok(!p.nodes.get("sync-heading").textContent.includes("Done ✓"));
  p.state.failAccounts = false; await p.reload();
  assert.ok(p.nodes.get("sync-heading").textContent.includes("Done ✓"));
  p.state.failStatus = true; await p.reload();
  assert.ok(!p.nodes.get("sync-heading").textContent.includes("Done ✓"));
});

test("CSP remains byte-identical and the disconnect location and saved-history promise stay in a small footer (controls)", () => {
  const { html, csp } = page();
  assert.equal(csp, "default-src 'none'; script-src 'unsafe-inline' https://cdn.plaid.com; style-src 'unsafe-inline'; img-src data:; connect-src 'self' https://sandbox.plaid.com https://cdn.plaid.com; frame-src https://cdn.plaid.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  assert.ok(html.includes("To disconnect a bank later, open your Brain and go to Settings &gt; More &gt; Banks."));
  assert.ok(html.includes("Your saved history stays."));
});

test("the environment and disconnect notes live in a small footer", () => {
  const { root } = parseBody(page().html);
  const footer = root.querySelectorAll("footer")[0];
  assert.ok(footer, "the footer exists");
  assert.ok(footer.className.includes("note"));
  assert.ok(footer.textContent.includes("Test mode: practice banks, no real money."));
  assert.ok(footer.textContent.includes("Settings &gt; More &gt; Banks."));
});


test("a repair deep link keeps its Link action reachable (healthy and sign-in controls)", async () => {
  for (const connection of [bank({ status: "reauth_required", health: { needs_sign_in: true } }), currentBank()]) {
    const p = await run({ accounts: [account(true)], connections: [connection], search: "?mode=reauthorise&item_ref=fixture-bank" });
    assert.ok(p.calls.some((c) => c.path === "/api/bank-feed/status"), "repair navigation reached status readback");
    assert.equal(visible(p.nodes.get("start")), true, "the existing repair action remains reachable");
    assert.equal(p.nodes.get("start").textContent, "Repair connection");
  }
});

test("repair completion leaves the owner pick reachable before a missing or unchanged sync can finish", async () => {
  for (const previousSync of [undefined, null, "2026-11-01T11:30:00.000Z"]) {
    const p = await run({ accounts: [account()], entities: [ownedEntity], search: repairSearch,
      connections: [bank({ status: "reauth_required", accounts_needing_owner: 1,
        health: { needs_sign_in: true, last_successful_sync_at: previousSync } })],
      onExchange(state) {
        state.connections = [bank({ accounts_needing_owner: 1,
          health: { state: "never_synced", last_successful_sync_at: previousSync } })];
        return repairReceipt;
      } });
    const statusReads = p.calls.filter((call) => call.path === "/api/bank-feed/status").length;
    const accountReads = p.calls.filter((call) => call.path === "/api/bank-feed/accounts").length;
    await completeLink(p, "reauthorise");
    assert.ok(p.calls.filter((call) => call.path === "/api/bank-feed/status").length > statusReads,
      "repair completion reached the status readback");
    assert.ok(p.calls.filter((call) => call.path === "/api/bank-feed/accounts").length > accountReads,
      "repair completion reached the account readback");
    assert.equal(p.state.connections[0].health.last_successful_sync_at, previousSync, "sign-in did not invent a successful sync");
    assert.equal(visible(p.nodes.get("accounts")), true, "repair must not hide the choice that unblocks sync");
    assert.equal(visible(p.nodes.get("start")), false, "verified sign-in completes STEP 1 without waiting for transactions");
    await chooseAccountOwner(p);
    assert.equal(visible(p.nodes.get("sync-step")), true, "the owner pick advanced the real page to loading");
    assert.ok(!p.nodes.get("sync-heading").textContent.includes("Done ✓"), "owner assignment alone cannot prove a sync");
    p.state.connections = [bank({ health: { state: "healthy", last_successful_sync_at: "2026-11-01T11:45:00.000Z" } })];
    await p.reload();
    assert.ok(p.nodes.get("sync-heading").textContent.includes("Done ✓"), "a fresh successful sync finishes the repair");
  }
});

test("a reopened repair keeps an existing unassigned account reachable without a new sync", async () => {
  const p = await run({ accounts: [account()], entities: [ownedEntity], search: repairSearch,
    connections: [bank({ accounts_needing_owner: 1 })] });
  assert.ok(p.calls.some((call) => call.path === "/api/bank-feed/status"));
  assert.ok(p.calls.some((call) => call.path === "/api/bank-feed/accounts"));
  await chooseAccountOwner(p);
  assert.equal(p.state.accounts[0].assignment.state, "assigned");
  assert.ok(!p.nodes.get("sync-heading").textContent.includes("Done ✓"));
});

test("normal first connect still reaches an explicit owner pick and verified Done (green control)", async () => {
  const p = await run({ entities: [ownedEntity], onExchange(state) {
    state.accounts = [account()]; state.connections = [bank({ accounts_needing_owner: 1 })];
    return { item_ref: "fixture-bank", exchanged: true };
  } });
  await completeLink(p, "connect");
  await chooseAccountOwner(p);
  assert.equal(visible(p.nodes.get("sync-step")), true);
  assert.ok(!p.nodes.get("sync-heading").textContent.includes("Done ✓"));
  p.state.connections = [currentBank()]; await p.reload();
  assert.equal(visible(p.nodes.get("another")), true);
});

test("a matching verified sign-in waits for a strictly newer complete check of that login", async () => {
  const checked = stamp => bank({ health: { state: "healthy", last_successful_sync_at: stamp } });
  const later = checked("2026-11-01T11:50:00Z");
  const p = await run({ accounts: [account(true)], connections: [currentBank()], search: repairSearch,
    onExchange: () => ({ ...repairReceipt, verified_at: undefined }) });
  await completeLink(p, "reauthorise");
  const status = p.nodes.get("status");
  assert.ok(visible(status));
  assert.doesNotMatch(status.textContent, /sign-in is repaired/i, "sign-in alone is not a completed check");
  for (const row of [
    { ...later, item_ref: "other-login" }, checked("2026-11-01T11:15:00Z"),
    checked("2026-11-01T12:30:00+01:00"), checked("2026-11-01T12:01:00Z"),
    { ...later, history: { partial: true } }, { ...later, reconciliation: { refresh_pending: true } },
  ]) {
    p.state.connections = [row]; await p.reload();
    assert.equal(p.nodes.get("connections").children.length, 1);
    assert.doesNotMatch(status.textContent, /sign-in is repaired/i);
    assert.equal(visible(p.nodes.get("another")), true);
    assert.doesNotMatch(p.nodes.get("sync-heading").textContent, /Done ✓/);
  }
  p.state.connections = [later]; await p.reload();
  assert.match(status.textContent, /Your bank sign-in is repaired/);
  assert.equal(visible(p.nodes.get("another")), true);
});

test("a newer sync cannot confirm an unverified or different sign-in", async () => {
  for (const change of [{ item_ref: "other-login" }, { updated: false }, { health_verified: false }, { exchanged: true }]) {
    const p = await run({ accounts: [account(true)], connections: [currentBank()], search: repairSearch,
      onExchange(state) {
        state.connections = [bank({ health: { state: "healthy", last_successful_sync_at: NOW } })];
        return { ...repairReceipt, ...change };
      } });
    await completeLink(p, "reauthorise");
    assert.ok(p.calls.filter(call => call.path.endsWith("/status")).length > 1);
    assert.doesNotMatch(p.nodes.get("status").textContent, /sign-in is repaired/i);
    assert.equal(visible(p.nodes.get("another")), false);
  }
});

test("a missing prior check and an undated sign-in cannot prove a later check", async () => {
  const p = await run({ accounts: [account(true)], connections: [bank()], search: repairSearch,
    onExchange(state) {
      state.connections = [currentBank()];
      return { ...repairReceipt, verified_at: null };
    } });
  await completeLink(p, "reauthorise");
  assert.ok(p.calls.filter(call => call.path.endsWith("/status")).length > 1);
  assert.doesNotMatch(p.nodes.get("status").textContent, /sign-in is repaired/i);
  assert.equal(visible(p.nodes.get("another")), true);
  assert.doesNotMatch(p.nodes.get("sync-heading").textContent, /Done ✓/);
});

test("a check that advanced before sign-in verification cannot finish a repair, including an OAuth return", async () => {
  for (const restored of [false, true]) {
    const p = await run({ accounts: [account(true)], connections: [currentBank()],
      search: restored ? "?oauth_state_id=fixture" : repairSearch,
      savedLink: restored ? { mode: "reauthorise", item_ref: "fixture-bank", session_ref: "fixture-session" } : null,
      onExchange(state) {
        state.connections = [bank({ health: { state: "healthy", last_successful_sync_at: "2026-11-01T11:45:00Z" } })];
        return { ...repairReceipt, verified_at: "2026-11-01T11:55:00Z" };
      } });
    if (restored) {
      assert.equal(p.links.length, 1);
      await p.links[0].onSuccess("fixture-public", {}); await flush();
      assert.equal(p.calls.filter(call => call.path.endsWith("/exchange")).length, 1);
    } else await completeLink(p, "reauthorise");
    assert.equal(visible(p.nodes.get("another")), true);
    assert.doesNotMatch(p.nodes.get("sync-heading").textContent, /Done ✓/);
    assert.doesNotMatch(p.nodes.get("status").textContent, /sign-in is repaired/i);
    p.state.connections = [bank({ health: { state: "healthy", last_successful_sync_at: NOW } })];
    await p.reload();
    assert.match(p.nodes.get("status").textContent, /Your bank sign-in is repaired/);
  }
});

test("normal repair of assigned accounts still requires a fresh sync for Done (green control)", async () => {
  const p = await run({ accounts: [account(true)], connections: [currentBank()], search: repairSearch,
    onExchange: () => repairReceipt });
  await completeLink(p, "reauthorise");
  assert.ok(!p.nodes.get("sync-heading").textContent.includes("Done ✓"), "an unchanged old healthy receipt is not repair completion");
  p.state.connections = [bank({ health: { state: "healthy", last_successful_sync_at: "2026-11-01T11:45:00.000Z" } })];
  await p.reload();
  assert.equal(visible(p.nodes.get("another")), true);
});

test("Connect another bank after a completed repair requests a fresh connect without the old item", async () => {
  let exchanges = 0;
  const p = await run({ accounts: [account(true)], connections: [currentBank()], search: repairSearch,
    onExchange(state) {
      exchanges++;
      state.connections = [bank({ health: { state: "healthy", last_successful_sync_at: "2026-11-01T11:45:00.000Z" } })];
      if (exchanges === 1) return repairReceipt;
      state.accounts.push({ ...account(true), account_ref: "fixture-second-account" });
      state.connections.push({ ...currentBank(), item_ref: "fixture-second-bank" });
      return { item_ref: "fixture-second-bank", exchanged: true };
    } });
  await completeLink(p, "reauthorise");
  assert.ok(p.nodes.get("sync-heading").textContent.includes("Done ✓"), "the repair reached its completed page");
  assert.equal(visible(p.nodes.get("another")), true);
  p.nodes.get("another").onclick();
  assert.doesNotMatch(p.nodes.get("status").textContent, /sign-in is repaired/i);
  await completeLink(p, "connect");
  assert.equal(p.nodes.get("start").textContent, "Connect my bank");
  assert.equal(p.context.location.search, "", "the old repair URL state was cleared");
  assert.equal(exchanges, 2, "both the repair and new connect reached completion");
  assert.equal(p.state.connections.length, 2, "the fresh connect added a different bank");
  assert.equal(visible(p.nodes.get("start")), false, "the new connection count released the adding-bank step");
  assert.equal(visible(p.nodes.get("another")), true, "the second bank completed the normal flow");
});

test("loading and owner-waiting banks do not invite Repair; a sign-in error keeps its one sign-in button", async () => {
  const p = await run({ accounts: [account()], connections: [bank(), bank({ accounts_needing_owner: 1 }),
    bank({ status: "reauth_required", health: { needs_sign_in: true } })] });
  const rows = p.nodes.get("connections").children;
  assert.equal(rows.length, 3, "loading, waiting and sign-in arms all reached the renderer");
  assert.equal(rows[0].querySelectorAll("a").length, 0);
  assert.equal(rows[1].querySelectorAll("a").length, 0);
  assert.equal(rows[2].querySelectorAll("a")[0].textContent, "Sign in again");
});

test("Done needs a valid successful sync date, including when a health label says healthy", async () => {
  const p = await run({ accounts: [account(true)], connections: [currentBank()] });
  assert.ok(p.nodes.get("sync-heading").textContent.includes("Done ✓"), "valid receipt control completed");
  for (const stamp of [null, "not-a-date", "2026-11-02T12:00:00.000Z", "2026-10-29T12:00:00.000Z"]) {
    p.state.connections = [bank({ health: { state: "healthy", last_successful_sync_at: stamp } })]; await p.reload();
    assert.ok(!p.nodes.get("sync-heading").textContent.includes("Done ✓"), "a missing, malformed, future or overdue receipt cannot complete the step");
  }
});

test("progress polling preserves owner choices, stops after 30 minutes and keeps completed accounts reachable by anchor", async () => {
  const p = await run({ accounts: [account()], connections: [bank({ accounts_needing_owner: 1 })] });
  const originalCard = p.nodes.get("accounts").children[0];
  assert.ok(originalCard, "the account UI was rendered before the poll");
  assert.equal(p.timers.length, 1, "a progress poll was scheduled");
  assert.equal(p.timers[0].delay, 5000);
  p.timers.shift().fn(); await flush();
  assert.equal(p.nodes.get("accounts").children[0], originalCard, "status polling did not replace unsaved owner controls");
  vm.runInContext("Date.now = () => " + (Date.parse(NOW) + 30 * 60 * 1000), p.context);
  p.timers.shift().fn(); await flush();
  assert.equal(p.timers.length, 0, "the polling deadline was reached and stopped scheduling");
  const done = await run({ accounts: [account(true)], connections: [currentBank()], hash: "#accounts" });
  assert.equal(visible(done.nodes.get("accounts")), true, "Choose owners can reopen a completed step");
  done.nodes.get("another").onclick();
  assert.equal(visible(done.nodes.get("start")), true, "a completed bank can start another connection");
  done.state.accounts.push({ ...account(), account_ref: "fixture-second-account" });
  done.state.connections.push(bank({ item_ref: "fixture-second-bank", accounts_needing_owner: 1 }));
  await done.reload();
  assert.equal(visible(done.nodes.get("accounts")), true, "the new bank advanced to owners after connection readback");
});

const gap = () => bank({ health: { ...currentBank().health, tie_out_reason: "tie_out_gap" } });
const needsSignIn = () => bank({ status: "reauth_required", health: { needs_sign_in: true } });
const route = (p, name) => p.calls.filter(call => call.path === "/api/bank-feed/" + name);

test("adding a bank stays reachable outside the owner and transaction steps", async () => {
  for (const [row, accounts] of [
    [gap(), [account(true)]], [bank(), []], [bank({ accounts_needing_owner: 1 }), [account()]],
    [needsSignIn(), [account(true)]], [bank({ health: { state: "error", last_error_code: "BANK_SYNC_FAILED" } }), []],
  ]) {
    const p = await run({ connections: [row], accounts });
    assert.equal(p.nodes.get("connections").children.length, 1);
    assert.doesNotMatch(p.nodes.get("sync-heading").textContent, /Done ✓/);
    assert.ok(visible(p.nodes.get("another")), "add is visible even before STEP 3");
    p.nodes.get("another").onclick();
    await completeLink(p, "connect");
    assert.equal(route(p, "link-token").length, 1);
  }
});

test("a saved bank never opens another connection when setup is unavailable or writes are paused", async () => {
  for (const status of [{ setup_available: false }, { writes_paused: true }]) {
    const p = await run({ connections: [currentBank()], accounts: [account(true)], status });
    assert.equal(p.nodes.get("connections").children.length, 1);
    assert.ok(!visible(p.nodes.get("another")));
    p.nodes.get("another").onclick();
    assert.ok(!visible(p.nodes.get("start")));
  }
});

const returnSearch = "?oauth_state_id=fixture-return";
const newLink = { mode: "connect", session_ref: "fixture-session-0001", link_token: "fixture-link", item_ref: null };
test("a bank website returns past an unrelated gap, once, with the original session and URL", async () => {
  const p = await run({ connections: [gap()], accounts: [account(true)], search: returnSearch, savedLink: newLink });
  assert.equal(route(p, "status").length, 1);
  assert.equal(p.links.length, 1);
  assert.equal(p.links[0].token, newLink.link_token);
  assert.equal(p.links[0].receivedRedirectUri, "https://brain.invalid/app/connect/bank" + returnSearch);
  assert.equal(route(p, "link-token").length, 0);
  assert.equal(p.context.location.search, "");
  await p.reload();
  assert.equal(p.links.length, 1, "a status poll cannot play the same return again");
  await p.links[0].onSuccess("fixture-public", {}); await flush();
  assert.equal(route(p, "exchange").length, 1);
  assert.equal(route(p, "exchange")[0].body.session_ref, newLink.session_ref);
  assert.ok(!p.storage.has("bank_link_session"));
  for (const search of ["", returnSearch]) {
    const again = await run({ connections: [gap()], search, storage: p.storage });
    assert.equal(route(again, "status").length, 1);
    assert.equal(again.links.length, 0, "reload or Back cannot start Link");
    assert.ok(visible(again.nodes.get("another")));
    again.nodes.get("another").onclick();
    await completeLink(again, "connect");
    assert.equal(again.links[0].receivedRedirectUri, undefined);
  }
});

test("only the target login can settle a repair return", async () => {
  const savedLink = { ...newLink, mode: "reauthorise", item_ref: "fixture-bank" };
  for (const target of [needsSignIn(), gap()]) {
    const p = await run({ connections: [{ ...gap(), item_ref: "other" }, target], search: returnSearch, savedLink });
    assert.equal(p.nodes.get("connections").children.length, 2);
    assert.equal(p.links.length, target.status === "reauth_required" ? 1 : 0);
    assert.equal(route(p, "link-token").length, 0);
    if (p.links.length) {
      await p.links[0].onSuccess("fixture-public", {});
      assert.equal(route(p, "exchange")[0].body.session_ref, savedLink.session_ref);
    } else assert.ok(visible(p.nodes.get("another")));
  }
});

test("a copied tab checks its own return before opening, even if a different bank arrived", async () => {
  for (const result of ["completed", "pending", "stale", "ready"]) {
    const p = await run({ connections: [currentBank(), { ...gap(), item_ref: "other" }],
      search: returnSearch, savedLink: newLink, status: { link_return: result } });
    assert.equal(route(p, "status")[0].headers["X-Bank-Link-Session"], newLink.session_ref);
    assert.equal(p.links.length, result === "ready" ? 1 : 0);
    assert.equal(route(p, "link-token").length, 0);
    if (result !== "ready") {
      assert.ok(!p.storage.has("bank_link_session"));
      assert.ok(visible(p.nodes.get("another")));
      if (result !== "completed") assert.match(p.nodes.get("status").textContent, /check|again/i);
    }
  }
});

test("a stale return address cannot pass its state into a fresh sign-in", async () => {
  const p = await run({ search: returnSearch });
  assert.equal(route(p, "status").length, 1);
  assert.equal(p.links.length, 0);
  await completeLink(p, "connect");
  assert.equal(p.links[0].receivedRedirectUri, undefined);
});

test("a repeated success and a late exit cannot exchange twice or replace the result", async () => {
  const p = await run({ search: returnSearch, savedLink: newLink, connections: [gap()] });
  assert.equal(p.links.length, 1);
  const link = p.links[0];
  await Promise.all([link.onSuccess("fixture-public", {}), link.onSuccess("fixture-public", {})]);
  link.onExit({ error_code: "late" });
  assert.equal(route(p, "exchange").length, 1);
  assert.match(p.nodes.get("status").textContent, /^Connected\./);
});

test("a first click during status has a visible next step and cannot start a second connection", async () => {
  for (const search of ["", repairSearch]) {
    const gate = Promise.withResolvers();
    const p = await run({ search, connections: [gap()], statusGate: gate.promise });
    assert.equal(route(p, "status").length, 1);
    const start = p.nodes.get("start");
    assert.ok(visible(start) && !start.disabled);
    const click = start.onclick();
    assert.ok(start.disabled);
    assert.match(p.nodes.get("status").textContent, /checking|preparing/i);
    gate.resolve(); await click; await flush();
    assert.equal(p.nodes.get("connections").children.length, 1);
    assert.equal(route(p, "link-token").length, 0);
    assert.match(p.nodes.get("status").textContent, /Connect another bank/);
    assert.ok(visible(p.nodes.get("another")));
    p.nodes.get("another").onclick();
    await completeLink(p, "connect");
  }
});

test("a click during the return read cannot replace the returning session with a fresh one", async () => {
  const gate = Promise.withResolvers();
  const p = await run({ connections: [gap()], search: returnSearch, savedLink: newLink, statusGate: gate.promise });
  assert.equal(route(p, "status").length, 1);
  const click = p.nodes.get("start").onclick();
  gate.resolve(); await click; await flush();
  assert.equal(p.links.length, 1);
  assert.equal(p.links[0].token, newLink.link_token);
  assert.equal(route(p, "link-token").length, 0);
});

test("early first-bank and real repair clicks continue once when initial status allows them", async () => {
  for (const search of ["", repairSearch]) {
    const gate = Promise.withResolvers();
    const connections = search ? [needsSignIn(), { ...gap(), item_ref: "other" }] : [];
    const p = await run({ connections, search, statusGate: gate.promise });
    const start = p.nodes.get("start");
    const clicks = [start.onclick(), start.onclick()];
    assert.equal(route(p, "status").length, 1);
    assert.equal(route(p, "link-token").length, 0);
    gate.resolve(); await Promise.all(clicks); await flush();
    assert.equal(route(p, "link-token").length, 1);
    assert.equal(route(p, "link-token")[0].body.item_ref, search ? "fixture-bank" : null);
    assert.equal(p.links.length, 1);
  }
});

const pauseLine = "An update of your Brain is not finished yet. New bank records wait until it is. Your saved records are safe.";
const poll = async (p, withExchange = false) => {
  const before = p.calls.length;
  const index = p.timers.findIndex(timer => timer.delay === 5000);
  assert.ok(index >= 0, "an automatic read is scheduled");
  p.timers.splice(index, 1)[0].fn(); await flush();
  const flow = p.calls.slice(before).map(call => call.path.split("/").at(-1))
    .filter(step => step === "status" || step === "exchange");
  assert.deepEqual(flow, withExchange ? ["status", "exchange", "status"] : ["status"]);
};

test("maintenance explains the pause, stops changes and lifts itself even after the normal polling deadline", async () => {
  for (const connections of [[], [gap()], [needsSignIn()]]) {
    const p = await run({ connections, status: { writes_paused: true } });
    assert.equal(route(p, "status").length, 1);
    assert.ok(p.root.querySelectorAll("p").some(n => visible(n) && n.textContent.includes(pauseLine)));
    assert.ok(!visible(p.nodes.get("start")) && !visible(p.nodes.get("another")));
    assert.equal(p.nodes.get("connections").querySelectorAll("a").length, 0);
    await p.nodes.get("start").onclick(); await flush();
    assert.equal(route(p, "link-token").length + route(p, "catch-up").length, 0);
    vm.runInContext("Date.now = () => " + (Date.parse(NOW) + 31 * 60 * 1000), p.context);
    await poll(p);
    p.state.status.writes_paused = false;
    await poll(p);
    assert.ok(!p.root.querySelectorAll("p").some(n => visible(n) && n.textContent.includes(pauseLine)));
    assert.ok(visible(p.nodes.get(connections.length ? "another" : "start")));
    if (connections[0]?.status === "reauth_required") assert.equal(p.nodes.get("connections").querySelectorAll("a").length, 1);
    assert.equal(p.timers.length, 0, "ordinary progress polling remains bounded");
  }
});

test("a return held for maintenance survives a failed read and resumes once", async () => {
  const p = await run({ connections: [gap()], search: returnSearch, savedLink: newLink, status: { writes_paused: true } });
  assert.equal(route(p, "status").length, 1);
  assert.equal(p.links.length, 0);
  assert.ok(p.storage.has("bank_link_session"));
  p.state.failStatus = true;
  await poll(p);
  assert.equal(p.links.length, 0);
  p.state.failStatus = false;
  p.state.status.writes_paused = false;
  await poll(p);
  assert.equal(p.links.length, 1);
  assert.ok(p.links[0].receivedRedirectUri.endsWith(returnSearch));
  await poll(p);
  assert.equal(p.links.length, 1);
  assert.equal(route(p, "link-token").length, 0);
});

test("a pause that begins on the click hides the button and clears without a page reload", async () => {
  const p = await run({ pauseOn: "/api/bank-feed/link-token" });
  await p.nodes.get("start").onclick(); await flush();
  assert.equal(route(p, "link-token").length, 1);
  assert.ok(p.root.querySelectorAll("p").some(n => visible(n) && n.textContent.includes(pauseLine)));
  assert.ok(!visible(p.nodes.get("start")));
  assert.equal(p.links.length, 0);
  p.state.pauseOn = null;
  p.state.status.writes_paused = false;
  await poll(p);
  await completeLink(p, "connect");
});

test("maintenance keeps the owner choice and exchange on hold through a status change", async () => {
  const p = await run({ accounts: [account()], connections: [bank({ accounts_needing_owner: 1 })], entities: [ownedEntity] });
  const first = p.nodes.get("accounts").children[0];
  assert.ok(first);
  p.state.status.writes_paused = true;
  await poll(p);
  assert.equal(p.nodes.get("account-choices")?.disabled, true);
  p.state.status.writes_paused = false;
  await poll(p);
  assert.equal(p.nodes.get("account-choices").disabled, false);
  assert.equal(p.nodes.get("accounts").children[0], first, "the choice survives the pause");
  p.nodes.get("another").onclick();
  await p.nodes.get("start").onclick();
  assert.equal(p.links.length, 1);
  p.state.status.writes_paused = true;
  await poll(p);
  const done = p.links[0].onSuccess("fixture-public", {});
  await flush();
  assert.equal(route(p, "exchange").length, 0);
  p.state.status.writes_paused = false;
  await poll(p, true); await done;
  assert.equal(route(p, "exchange").length, 1);
});

test("only an explicit pre-write pause can defer a submitted exchange until the next open status", async () => {
  const p = await run({ pauseOn: "/api/bank-feed/exchange", savedLink: newLink, search: returnSearch });
  assert.equal(p.links.length, 1);
  const done = p.links[0].onSuccess("fixture-public", {});
  await flush();
  assert.equal(route(p, "exchange").length, 1);
  assert.ok(p.root.querySelectorAll("p").some(n => visible(n) && n.textContent.includes(pauseLine)));
  await poll(p);
  assert.equal(route(p, "exchange").length, 1);
  p.state.pauseOn = null;
  p.state.status.writes_paused = false;
  await poll(p, true); await done; await poll(p);
  const attempts = route(p, "exchange");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1].body, attempts[0].body);
  assert.equal(route(p, "link-token").length, 0);
});

test("an uncertain exchange never runs again on a status read", async () => {
  const p = await run({ pauseOn: "/api/bank-feed/exchange", savedLink: newLink, search: returnSearch });
  assert.equal(p.links.length, 1);
  p.state.pauseError = { outcome_unknown: true, retry_safe: false };
  await p.links[0].onSuccess("fixture-public", {});
  assert.equal(route(p, "exchange").length, 1);
  assert.match(p.nodes.get("status").textContent, /do not try again yet/i);
  p.state.pauseOn = null;
  p.state.status.writes_paused = false;
  await poll(p);
  assert.equal(route(p, "exchange").length, 1);
});

test("each saved-bank state has a way to add by window and website, with repairs scoped to the right login", async () => {
  const states = [
    currentBank(), gap(), bank(), bank({ accounts_needing_owner: 1 }),
    bank({ health: { state: "waiting" } }), bank({ health: { state: "healthy", last_successful_sync_at: "bad" } }),
    bank({ connected_at: "2026-10-28T11:00:00Z" }),
    bank({ health: { state: "error", last_error_code: "BANK_SYNC_PARTIAL" } }),
    bank({ health: { overdue: true } }), bank({ health: { pending_overdue: true } }),
    bank({ health: { last_error_code: "BANK_SYNC_FAILED" } }),
    { ...currentBank(), history: { partial: true } },
    { ...currentBank(), reconciliation: { refresh_pending: true } },
    ...["pending", "running", "retryable", "complete", "unavailable", "refused"].map(state =>
      ({ ...currentBank(), reconciliation: { state } })),
    ...["pending", "retryable", "confirmed", "unavailable", "refused"].map(state => bank({ revocation: { state } })),
    { ...currentBank(), history: { backfill_complete: false } },
    { ...currentBank(), provider_issues: [{ kind: "blocking" }] },
    bank({ status: "revocation_pending" }), bank({ revocation: { outcome_unknown: true } }),
    bank({ status: "removed" }), bank({ status: "error" }),
    needsSignIn(), bank({ status: "permission_revoked" }), bank({ health: { needs_sign_in: true } }),
    bank({ access_reference_state: "unreadable" }), bank({ health: { needs_reconnect: true } }),
    bank({ replacement_ref: "fixture-replacement" }),
  ];
  for (const row of states) {
    const connections = [row, { ...gap(), item_ref: "separate-login" }];
    const p = await run({ connections });
    const rows = p.nodes.get("connections").children;
    assert.equal(rows.length, 2);
    const action = rows[0].querySelectorAll("a")[0];
    if (row.health?.needs_sign_in || ["reauth_required", "permission_revoked"].includes(row.status)) {
      assert.ok(visible(action));
      assert.equal(action.href, "/app/connect/bank" + repairSearch);
      const repair = await run({ connections, search: new URL(action.href, p.context.location).search });
      await completeLink(repair, "reauthorise");
    } else if (row.replacement_ref || row.access_reference_state || row.health?.needs_reconnect) {
      assert.ok(visible(action));
      assert.match(action.href, /mode=replace&item_ref=fixture-bank/);
    // A bank that needs us shows the way to help. That changes no bank and opens no second login.
    } else if (action) assert.equal(action.href, "/app?view=help");
    assert.ok(visible(p.nodes.get("another")));
    p.nodes.get("another").onclick();
    await completeLink(p, "connect");
    const returned = await run({ connections, search: returnSearch, savedLink: newLink });
    assert.equal(returned.links.length, 1);
    await returned.links[0].onSuccess("fixture-public", {});
    assert.equal(route(returned, "exchange")[0].body.session_ref, newLink.session_ref);
    assert.equal(route(returned, "link-token").length, 0);
  }
});

test("step 3 is not Done while the row under it says that newer records are missing", async () => {
  const late = (hours) => bank({ connected_at: "2026-09-01T00:00:00Z", refresh_owner: "cloud", health: { state: "healthy", last_successful_sync_at: "2026-10-31T06:00:00.000Z",
    next_due_at: new Date(Date.parse(NOW) - hours * 3_600_000).toISOString() } });
  for (const [hours, words] of [[2, /Newer records are on their way/], [13, /Our next check is late/]]) {
    const p = await run({ accounts: [account(true)], connections: [late(hours)] });
    assert.equal(p.nodes.get("sync-heading").textContent, "STEP 3 of 3 · One bank is still being checked");
    assert.match(p.nodes.get("sync-status").textContent, words);
    assert.doesNotMatch(p.nodes.get("sync-step").textContent, /Your records are in/);
  }
  const p = await run({ accounts: [account(true)], connections: [currentBank()] });
  assert.equal(p.nodes.get("sync-heading").textContent, "STEP 3 of 3 · Done ✓");
});

test("the switch for where updates run is not offered while it cannot be saved", async () => {
  const connections = [{ ...currentBank(), refresh_owner: "cloud" }];
  assert.equal((await run({ accounts: [account(true)], connections })).nodes.get("update-settings").hidden, false);
  for (const status of [{ writes_paused: true }, { setup_available: false }]) {
    assert.equal((await run({ accounts: [account(true)], connections, status })).nodes.get("update-settings").hidden, true);
  }
});
