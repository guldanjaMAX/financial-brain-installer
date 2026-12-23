import { assertDocumentAnswer } from "./helpers/document-answer-contract.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import worker from "../src/index.js";
import { CUSTOM_API_RUN_PATH, CustomApiError, runCustomApiPull } from "../src/lib/custom-api.js";
import { ownerSourceRows } from "../../operations/owner-checklist.mjs";

const TOKEN = ["fixture", "worker", "sentinel", "42"].join("-");

function env() {
  return {
    STORAGE: "d1",
    ADMIN_KEY: "fixture-admin-key",
    CUSTOM_API_TOKEN_STORE_DASHBOARD: TOKEN,
    CUSTOM_API_CONFIG: JSON.stringify({
      enabled: true,
      display_name: "store dashboard",
      source: "store-dashboard",
      base_url: "https://dashboard.invalid/api/",
      token_secret: "CUSTOM_API_TOKEN_STORE_DASHBOARD",
      cadence_seconds: 86400,
      endpoints: [{
        name: "sales", path: "/sales", row_key: ["store", "period"],
        document: {
          group_by: ["store", "period"],
          title_template: "{{store}} {{period}} sales",
          body_template: "{{rows_table}}",
          fields: ["store", "period", "net_sales"],
        },
      }],
    }),
    DB: {
      prepare() {
        return {
          bind() { return this; },
          async all() { return { results: [] }; },
          async first() { return null; },
          async run() { return {}; },
        };
      },
    },
  };
}

test("admin-only dry run follows a permanent move and performs no D1 write", async () => {
  const original = globalThis.fetch;
  const requested = [];
  let writes = 0;
  const settings = env();
  const prepare = settings.DB.prepare;
  settings.DB.prepare = () => ({
    ...prepare(),
    async run() { writes++; },
  });
  globalThis.fetch = async (input, init) => {
    requested.push(String(input));
    assert.ok(new Headers(init.headers).get("Authorization") === `Bearer ${TOKEN}`);
    if (requested.length === 1) {
      return new Response(null, { status: 308, headers: { Location: "/new/sales" } });
    }
    return new Response(JSON.stringify({ data: [{ store: "Store A", period: "2026-08-01", net_sales: 10 }] }), {
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const response = await worker.fetch(new Request(`https://brain.invalid${CUSTOM_API_RUN_PATH}`, {
      method: "POST",
      headers: { "X-Admin-Key": "fixture-admin-key", "Content-Type": "application/json" },
      body: JSON.stringify({ dry_run: true }),
    }), settings, { waitUntil() {} });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.status, "completed");
    assert.equal(body.dry_run, true);
    assert.deepEqual(body.endpoint_results.map(({ name, rows_received, rows_refused, documents }) => ({
      name, rows_received, rows_refused, documents,
    })), [{ name: "sales", rows_received: 1, rows_refused: 0, documents: 1 }]);
    assert.deepEqual(requested, ["https://dashboard.invalid/api/sales", "https://dashboard.invalid/new/sales"]);
    assert.deepEqual(body.endpoint_results[0].endpoint_moves, [{old_path: "/api/sales", new_path: "/new/sales"}]);
    assert.equal(writes, 0);
    assert.equal(JSON.stringify(body).includes(TOKEN), false);
  } finally {
    globalThis.fetch = original;
  }
});

test("the custom API run route refuses a missing admin key before any fetch", async () => {
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error("must not run"); };
  try {
    const response = await worker.fetch(new Request(`https://brain.invalid${CUSTOM_API_RUN_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dry_run: true }),
    }), env(), { waitUntil() {} });
    assert.equal(response.status, 401);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test("a provider authorization body and bearer value never reach the Worker response or log", async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const originalLog = console.log;
  const logs = [];
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    return new Response(JSON.stringify({ detail: TOKEN }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
  };
  console.warn = (...parts) => logs.push(parts.join(" "));
  console.log = (...parts) => logs.push(parts.join(" "));
  try {
    const response = await worker.fetch(new Request(`https://brain.invalid${CUSTOM_API_RUN_PATH}`, {
      method: "POST",
      headers: { "X-Admin-Key": "fixture-admin-key", "Content-Type": "application/json" },
      body: JSON.stringify({ dry_run: true }),
    }), env(), { waitUntil() {} });
    const text = await response.text();
    assert.equal(response.status, 401);
    assert.equal(fetches, 1, "the provider authorization decision point was reached");
    assert.match(text, /refused the key/i);
    assert.equal(`${text}\n${logs.join("\n")}`.includes(TOKEN), false);
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    console.log = originalLog;
  }
});

test("a request that never returns is aborted at the configured bound", async () => {
  let attempts = 0;
  const config = JSON.parse(env().CUSTOM_API_CONFIG);
  config.timeout_ms = 250;
  config.retries = 1;
  await assert.rejects(
    runCustomApiPull(config, {
      token: TOKEN,
      dryRun: true,
      persistence: { async loadRows() { return []; }, async persist() {} },
      fetchImpl: async (_url, init) => {
        attempts++;
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    }),
    (error) => error instanceof CustomApiError && error.code === "NETWORK_UNREACHABLE",
  );
  assert.equal(attempts, 1, "the bounded request decision point was reached once");
});

test("a monthly answer document carries more than eight stores through the real think route", async () => {
  const documents = [];
  const config = {
    enabled: true,
    source: "store-dashboard",
    base_url: "https://dashboard.invalid/api/",
    token_secret: "CUSTOM_API_TOKEN_STORE_DASHBOARD",
    endpoints: [{
      name: "sales",
      path: "/sales",
      row_key: ["store", "period", "revenue_stream"],
      documents: [{
        name: "monthly",
        group_by: ["period"],
        title_template: "{{period}} sales",
        body_template: "{{rows_table}}",
        fields: ["store", "revenue_stream", "net_sales"],
        aggregates: { net_sales: "sum" },
      }],
    }],
  };
  const result = await runCustomApiPull(config, {
    token: TOKEN,
    now: () => new Date("2026-09-24T15:30:00.000Z"),
    sleep: async () => {},
    fetchImpl: async () => new Response(JSON.stringify({
      data: Array.from({ length: 12 }, (_, index) => ({
        store: `Store ${index}`,
        period: "2026-09-01",
        revenue_stream: "services",
        net_sales: index + 1,
      })),
    }), { headers: { "content-type": "application/json" } }),
    persistence: {
      async loadRows() { return []; },
      async loadResponseHash() { return null; },
      async persist({ documentChanges }) { documents.push(...documentChanges); },
    },
  });
  assert.equal(result.documents, 1);
  assert.equal(documents.length, 1, "the cross-store document reached persistence");

  const document = documents[0];
  const row = {
    chunk_uid: `store-dashboard:${document.source_id}#0`,
    doc_uid: `store-dashboard:${document.source_id}`,
    text: document.content,
    source: "store-dashboard",
    source_kind: "custom-api",
    source_id: document.source_id,
    uri: null,
    title: document.title,
    document_date: Date.parse("2026-09-01T00:00:00.000Z"),
    client: null,
    category: "operations",
    date_reliable: 1,
    date_source: "custom-api:period",
    top_folder: null,
    platform: "custom-api",
    text_source: "native",
    text_reliable: 1,
  };
  const sourceRow = {
    name: "store-dashboard",
    kind: "custom-api",
    zone: null,
    status: "ready",
    last_ingest_at: "2026-09-24T15:30:00.000Z",
    last_complete_sweep_at: "2026-09-24T15:30:00.000Z",
    expected_refresh_seconds: 86400,
    stale_reason: null,
    document_count: 1,
    indexing_started_at: null,
    registered: 1,
  };
  let answerPrompt = "";
  const answerEnv = {
    STORAGE: "d1",
    ADMIN_KEY: "fixture-admin-key",
    DB: {
      prepare(sql) {
        return {
          bind() { return this; },
          async all() {
            if (/FROM sources s/.test(sql)) return { results: [sourceRow] };
            if (/unchunked-tax-document-candidates/.test(sql)) return { results: [] };
            if (/AS total_chunks/.test(sql)) return { results: [{...row,total_chunks:1}] };
            return { results: [row] };
          },
          async first() {
            if (/vector_projection_mutation_id AS mutation_id/.test(sql)) {
              return {
                schema_version: 48,
                mutation_id: null,
                mutation_submitted_at: null,
                projection_status: "verified",
                bootstrap_epoch: 0,
                bootstrap_cursor: null,
                bootstrap_high_water: null,
                expected_vectors: 0,
                pending: 0,
                submitted: 0,
                oldest_queued_at: null,
              };
            }
            if (/FROM vector_outbox/.test(sql)) return { n: 0, oldest: null, upserts: 0, deletes: 0, submitted: 0 };
            if (/count\(\*\)/i.test(sql)) return { n: 0, stored_documents: 0, logical_documents: 0 };
            return null;
          },
          async run() { return {}; },
        };
      },
    },
    VECTORIZE: {
      async query() { return { matches: [] }; },
      async describe() { return { vectorCount: 0, processedUpToMutation: null }; },
    },
    AI: {
      async run(model, input) {
        if (String(model).includes("bge-")) return { data: [[0.1, 0.2, 0.3]] };
        const system = String(input?.messages?.find((message) => message.role === "system")?.content || "");
        if (/verify a proposed answer/i.test(system)) {
          return { response: { supported: true, complete: true, evidence: [1], reason: "direct support" } };
        }
        answerPrompt = String(input?.messages?.find((message) => message.role === "user")?.content || "");
        return { response: "The monthly record includes all 12 stores [1]." };
      },
    },
  };
  const response = await worker.fetch(new Request("https://brain.invalid/api/rag/think", {
    method: "POST",
    headers: { "X-Admin-Key": "fixture-admin-key", "Content-Type": "application/json" },
    body: JSON.stringify({ q: "Which stores are in the September sales record?", rerank: 0 }),
  }), answerEnv, { waitUntil() {} });
  const body = await response.json();

  assert.equal(response.status, 200, JSON.stringify(body));
  assertDocumentAnswer(body, { provisional: true, exact: true });
  assert.match(body.answer, /Grand total \| all \| 78/, "the exact cross-store total remains source evidence");
  for (let index = 0; index < 12; index++) assert.match(body.answer, new RegExp(`Store ${index} \\| services \\| ${index + 1}`));
  assert.equal(body.citations?.[0]?.source_kind, "custom-api");
  for (let index = 0; index < 12; index++) {
    assert.match(answerPrompt, new RegExp(`Store ${index}(?:\\s|\\|)`), `answer prompt includes store ${index}`);
  }
});
test("manual runs return fixed configuration reasons without including request details", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  async function check(settings, code, error, dryRun = true) {
    const response = await worker.fetch(new Request(`https://brain.invalid${CUSTOM_API_RUN_PATH}`, {
      method: "POST",
      headers: { "X-Admin-Key": "fixture-admin-key", "Content-Type": "application/json" },
      body: JSON.stringify({ dry_run: dryRun }),
    }), settings, { waitUntil() {} });
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { code, error, retryable: false });
  }

  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    return new Response(null, { status: 308, headers: { Location: "https://redirect.invalid/private" } });
  };
  const redirect = env();
  const redirectConfig = JSON.parse(redirect.CUSTOM_API_CONFIG);
  redirectConfig.display_name = "https://dashboard.invalid/private";
  redirect.CUSTOM_API_CONFIG = JSON.stringify(redirectConfig);
  await check(redirect, "CONFIG_ENDPOINT_REDIRECT",
    "The custom API moved to https://redirect.invalid/private. Review the new address before changing the setting.");
  assert.equal(fetches, 1);

  globalThis.fetch = async () => Response.json([{ store: "Store A", period: "2026-08-01", net_sales: 10 }]);
  const missingField = env();
  const config = JSON.parse(missingField.CUSTOM_API_CONFIG);
  config.endpoints[0].document.body_template = "{{missing_fixture_field}}";
  missingField.CUSTOM_API_CONFIG = JSON.stringify(config);
  await check(missingField, "CONFIG_TEMPLATE_FIELD_MISSING",
    "A custom API document template requires a field that the pull did not supply.");

  globalThis.fetch = async () => { assert.fail("invalid setup must stop before fetching"); };
  for (const setting of ["{", "{}", JSON.stringify({ ...config, unexpected_setting: true })]) {
    await check({ ...env(), CUSTOM_API_CONFIG: setting }, "CONFIG_WORKER_SETTING_INVALID",
      "The custom API Worker setting is invalid and needs to be redeployed.");
  }

  const clash = env();
  clash.DB.prepare = (sql) => {
    assert.match(sql, /SELECT kind FROM sources/);
    return { bind() { return this; }, async first() { return { kind: "upload" }; } };
  };
  await check(clash, "CONFIG_SOURCE_NAME_CLASH",
    "Another source type already uses the custom API source name.");
});
test("freshness reports only the configured Worker source as active and honors the write pause", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-28T12:00:00Z") });
  const settings = env();
  const prepare = settings.DB.prepare;
  const sourceNames = ["store-dashboard", "old-dashboard"];
  const currentCheck = new Date(Date.now() - 60_000).toISOString();
  let finishedAt = currentCheck;
  let identityBlocked = false;
  settings.DB.prepare = sql => {
    const statement = prepare();
    if (/FROM sources s/u.test(sql)) {
      statement.all = async () => ({ results: sourceNames.map(name => ({
        name, kind: "custom_api", status: "error", expected_refresh_seconds: 86400,
        registered: identityBlocked && name === "store-dashboard" ? 0 : 1,
      })) });
    } else if (/ROW_NUMBER\(\) OVER \(PARTITION BY source/u.test(sql)) {
      statement.all = async () => ({ results: sourceNames.map(source => ({
        source, finished_at: finishedAt, error: "RATE_LIMITED",
      })) });
    } else if (/^SELECT detail FROM source_events/u.test(sql)) {
      statement.first = async () => identityBlocked ? { detail: "CONFIG_SOURCE_IDENTITY_UNVERIFIED" } : null;
    }
    return statement;
  };
  const read = async () => {
    const response = await worker.fetch(new Request("https://brain.invalid/api/admin/brain/freshness", {
      headers: { "X-Admin-Key": "fixture-admin-key" },
    }), settings, { waitUntil() {} });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(JSON.stringify(result).includes(TOKEN), false);
    const rows = result.sources.filter(row => !row.setup_issue);
    return {
      state: Object.fromEntries(rows.map(row => [row.name, row.worker_refresh])),
      retries: ownerSourceRows(rows, { workerSchedule: true }).filter(row => row.includes("next scheduled run")),
    };
  };
  assert.deepEqual(await read(), { state: { "store-dashboard": "active", "old-dashboard": undefined },
    retries: ["Catching up: Business data connection (store dashboard) is catching up; the caught-up-through date has not been recorded; it will continue on its next scheduled run and finish on its own. The service asked us to wait."] });
  finishedAt = new Date(Date.now() - 3 * 86400_000).toISOString();
  assert.deepEqual(await read(), { state: { "store-dashboard": "active", "old-dashboard": undefined }, retries: [] });
  finishedAt = currentCheck;
  settings.VECTOR_DRAIN_MODE = "paused-for-upgrade";
  assert.deepEqual(await read(), { state: { "store-dashboard": "paused", "old-dashboard": undefined }, retries: [] });
  delete settings.VECTOR_DRAIN_MODE;
  delete settings.CUSTOM_API_TOKEN_STORE_DASHBOARD;
  const inactive = { state: { "store-dashboard": undefined, "old-dashboard": undefined }, retries: [] };
  assert.deepEqual(await read(), inactive);
  settings.CUSTOM_API_TOKEN_STORE_DASHBOARD = TOKEN;
  identityBlocked = true;
  assert.deepEqual(await read(), inactive);
});
