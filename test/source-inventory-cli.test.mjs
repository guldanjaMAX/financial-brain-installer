import assert from "node:assert/strict";
import { mkdtempSync as makeTempDirectory, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  cmdSources,
  cmdProvenanceRepair,
  collectSourceInventoryPages,
  runCliCommandWithCredentialBoundary,
  schedulePlatformLimitation,
  supportErrorCode,
} from "../brain.mjs";
import { renderCliCommands } from "../operations/cli-guidance.mjs";
import { driveFailureDetail } from "../worker/src/lib/source-receipt.js";

const mkdtempSync = (...args) => realpathSync.native(makeTempDirectory(...args));

const WINDOWS_RENDER_OPTIONS = Object.freeze({
  platform: "win32",
  nodePath: "C:\\Program Files\\nodejs\\node.exe",
  scriptPath: "C:\\Program Files\\Financial Brain\\brain.mjs",
  env: { PATH: "" },
  existsSync: () => false,
});

const SNAPSHOT = `sha256:${"a".repeat(64)}`;
const RECOVERY_SNAPSHOT = `sha256:${"b".repeat(64)}`;
const AS_OF = "2026-09-10T12:00:00.000Z";
const OWNER_PROOF = "fixture-owner-proof";
const SAFE_GMAIL_FAILURE = Object.freeze({
  version: 1,
  operation_class: "gmail_message_read",
  http_status: 400,
  provider_reason: "failed_precondition",
  checkpoint_readback: "verified",
  checkpoint_done: 55,
  checkpoint_skipped: 3,
  cursor_preservation: "absent_preserved",
});

const escapeForRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const reasonCounts = () => ({
  no_stored_chunks: 0,
  blank_only_chunks: 0,
  ocr_partial_review: 0,
  provenance_receipt_unassessed: 0,
  extraction_method_missing: 0,
  text_reliability_missing: 0,
  source_record_id_missing: 0,
  derivation_lineage_missing: 0,
  lineage_contract_unrecognized: 0,
});

const recoverySummary = (overrides = {}) => ({
  status: "no_candidates",
  read_only: true,
  candidate_documents: 0,
  candidate_source_groups: 0,
  candidate_pages_at_max_size: 0,
  maximum_page_size: 250,
  priority: "none",
  blocking_signals: [],
  reason_counts: reasonCounts(),
  source_groups: [],
  ...overrides,
});

function sourceRow(name, overrides = {}) {
  return {
    source_id: name,
    name,
    kind: "drive",
    registered: true,
    zone: null,
    connector: { kind: "drive", provider: "google", provider_identity_status: "supported" },
    configuration: { status: "partial", missing_subfields: ["scope_receipt"] },
    storage: { physical_documents: 1, logical_documents: 1, chunks: 1, readable_documents: 1, unreadable_documents: 0 },
    readability: { status: "complete" },
    provenance: { status: "complete", missing_subfields: [] },
    recovery_plan: { status: "no_candidates", candidate_documents: 0 },
    receipt: { status: "ready" },
    last_failure: null,
    freshness: { state: "ok" },
    ...overrides,
  };
}

function inventoryPage({ source, cursor = null, truncated = false, row = null, total = 2 }) {
  return {
    contract_version: 3,
    kind: "source_inventory",
    complete: !truncated,
    total,
    returned: 1,
    truncated,
    cursor,
    as_of: AS_OF,
    snapshot: { id: SNAPSHOT, as_of: AS_OF, stable: true, total },
    sources: [row ?? sourceRow(source)],
    recovery_plan_summary: recoverySummary(),
    limitations: { entity_year_coverage: "not_available" },
  };
}

test("mail cutover is visible in both source inventory JSON and owner text without changing stored rows", async () => {
  await withManifest(async (manifest) => {
    const start = "2026-10-01T07:00:00.000Z";
    writeFileSync(manifest, JSON.stringify({
      brain: { domain: "brain.example.invalid" },
      corpora: { microsoft: { enabled: true, source: "outlook-mail", mail_start_at: start } },
    }));
    let reads = 0;
    const options = {
      resolveAdminKey: () => OWNER_PROOF,
      fetchImpl: async () => {
        reads++;
        return new Response(JSON.stringify(inventoryPage({ source: "exported-mail", total: 1 })));
      },
    };
    const machine = await captureLogs(() => cmdSources(manifest, { ...options, flags: { json: true } }));
    const owner = await captureLogs(() => cmdSources(manifest, { ...options, flags: {} }));
    assert.equal(reads, 2, "both real source inventory reads completed");
    assert.deepEqual(machine.value.sources, owner.value.sources);
    assert.equal(machine.value.sources[0].name, "exported-mail");
    assert.equal(JSON.parse(machine.output).mail_transition.mail_start_at, start);
    assert.equal(machine.value.mail_transition.source, "outlook-mail");
    assert.match(owner.output, /outlook-mail.*2026-10-01T07:00:00.000Z.*inclusive/);
    assert.match(owner.output, /existing citations/);
  });
});

function recoveryPage() {
  const recordId = `hmac-sha256:${"c".repeat(64)}`;
  return {
    contract_version: 3,
    kind: "source_recovery_plan",
    complete: true,
    total: 1,
    returned: 1,
    truncated: false,
    cursor: null,
    as_of: AS_OF,
    snapshot: {
      id: RECOVERY_SNAPSHOT,
      as_of: AS_OF,
      stable: true,
      total: 1,
      basis: "corpus_mutation_receipt",
    },
    source_filter: "drive",
    recovery_plan_summary: recoverySummary({
      status: "review_needed",
      candidate_documents: 1,
      candidate_source_groups: 1,
      candidate_pages_at_max_size: 1,
      candidate_pages_at_requested_size: 1,
      priority: "high",
      blocking_signals: ["records_without_readable_text"],
      page: { limit: 25, returned: 1, truncated: false },
    }),
    candidates: [{
      record_id: recordId,
      locator: { kind: "opaque_document_digest", value: recordId, reversible: false },
      source_id: "drive",
      source_kind: "drive",
      registered: true,
      zone: null,
      ingested_at: AS_OF,
      text: { extraction_method: "native", content_state: "empty" },
      ocr: { likely_candidate: true },
      provenance: { status: "partial", missing_subfields: ["derivation_lineage"] },
      reasons: ["no_stored_chunks", "derivation_lineage_missing"],
      plan: { mode: "preview_only", suggested_next_step: "review_original_for_ocr" },
    }],
    limitations: { read_only: true, repair_performed: false, ocr_performed: false },
  };
}

function withManifest(run, domain = "brain.example.invalid") {
  const directory = mkdtempSync(join(tmpdir(), "brain-source-inventory-cli-"));
  const manifest = join(directory, "brain.manifest.json");
  writeFileSync(manifest, JSON.stringify({ brain: domain === null ? {} : { domain } }));
  return Promise.resolve()
    .then(() => run(manifest))
    .finally(() => rmSync(directory, { recursive: true, force: true }));
}

async function captureLogs(run) {
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(" "));
  try {
    return { value: await run(), output: lines.join("\n") };
  } finally {
    console.log = original;
  }
}

test("source inventory CLI uses only the internal durable credential and collects one stable snapshot", async () => {
  await withManifest(async (manifest) => {
    let resolverCalls = 0;
    const bodies = [];
    const fetchImpl = async (url, init) => {
      assert.equal(url, "https://brain.example.invalid/api/admin/brain/sources");
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("X-Admin-Key"), OWNER_PROOF);
      const body = JSON.parse(init.body);
      bodies.push(body);
      return new Response(JSON.stringify(body.cursor
        ? inventoryPage({ source: "beta", truncated: false })
        : inventoryPage({ source: "alpha", cursor: "opaque-next-page", truncated: true })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const { value, output } = await captureLogs(() => cmdSources(manifest, {
      flags: { json: true },
      fetchImpl,
      resolveAdminKey(path, options) {
        resolverCalls++;
        assert.equal(path, manifest);
        assert.deepEqual(options, { ignoreEnvironment: true });
        return OWNER_PROOF;
      },
    }));

    assert.equal(resolverCalls, 1);
    assert.deepEqual(bodies, [{ mode: "bounded", limit: 5000 }, { limit: 250, cursor: "opaque-next-page" }]);
    assert.deepEqual(value.sources.map((source) => source.source_id), ["alpha", "beta"]);
    assert.equal(value.complete, true);
    assert.equal(value.returned, 2);
    assert.doesNotMatch(output, new RegExp(OWNER_PROOF));
    assert.equal(JSON.parse(output).snapshot.id, SNAPSHOT);
  });
});

test("domainless source inventory gives an actionable exact refusal and a saved-domain control reaches the request", async () => {
  const renderWindowsCommands = (text) => renderCliCommands(text, WINDOWS_RENDER_OPTIONS);
  const expectedMessage = renderWindowsCommands(
    "this manifest has no saved brain.domain, so the source inventory has no verified Brain address. " +
      "Restore the deployed HTTPS hostname to brain.domain from a known-good manifest backup, or run `brain health <manifest>` " +
      "from an interactive terminal with this Brain's Cloudflare access to look up and prove its workers.dev hostname before " +
      "saving it. Then rerun `brain sources <manifest> --json`. Do not guess the address. No Cloudflare sign-in was attempted.",
  );
  await withManifest(async (manifest) => {
    let credentialReads = 0;
    let requests = 0;
    await assert.rejects(
      cmdSources(manifest, {
        flags: { json: true },
        renderCliCommands: renderWindowsCommands,
        resolveAdminKey() { credentialReads++; return OWNER_PROOF; },
        fetchImpl() { requests++; throw new Error("domainless inventory must refuse before request"); },
      }),
      (error) => {
        assert.equal(error.payload?.error?.code, "brain_domain_missing",
          "the domainless decision point must be reached");
        assert.equal(supportErrorCode(error, { command: "sources" }), "BRAIN_DOMAIN_MISSING",
          "the domainless refusal must retain its typed support classification");
        assert.equal(error.payload?.error?.message, expectedMessage);
        return true;
      },
    );
    assert.equal(credentialReads, 0, "the refusal happens before durable credential access");
    assert.equal(requests, 0, "the refusal happens before a request");
  }, null);

  await withManifest(async (manifest) => {
    let requests = 0;
    const value = await cmdSources(manifest, {
      flags: { json: true },
      resolveAdminKey: () => OWNER_PROOF,
      fetchImpl: async (url) => {
        requests++;
        assert.equal(url, "https://brain.example.invalid/api/admin/brain/sources");
        return new Response(JSON.stringify(inventoryPage({ source: "control", truncated: false, total: 1 })), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(requests, 1, "a saved-domain control must reach the source-inventory request");
    assert.equal(value.sources[0].source_id, "control");
  });
});

test("domainless source guidance repeats the add, refresh, or provenance-repair command actually run", async () => {
  const cases = [
    {
      label: "add",
      flags: { add: "localdocs", kind: "upload" },
      command: "brain sources <manifest> --add <name> --kind <kind>",
    },
    {
      label: "refresh",
      flags: { refresh: "daily", source: "localdocs" },
      command: "brain sources <manifest> --refresh <schedule> --source <name>",
    },
    {
      label: "add and refresh",
      flags: { add: "localdocs", refresh: "daily", source: "localdocs" },
      command: "brain sources <manifest> --add <name> --refresh <schedule> --source <name>",
    },
  ];
  for (const variant of cases) {
    await withManifest(async (manifest) => {
      let credentialReads = 0;
      let requests = 0;
      const error = await cmdSources(manifest, {
        flags: variant.flags,
        resolveAdminKey() { credentialReads += 1; return OWNER_PROOF; },
        fetchImpl() { requests += 1; throw new Error("domainless source command reached a request"); },
      }).then(() => null, (caught) => caught);
      const message = error?.payload?.error?.message || error?.message || "";
      const renderedCommand = renderCliCommands(variant.command);
      assert.match(message, new RegExp(escapeForRegExp(`Then rerun \`${renderedCommand}\``)),
        `${variant.label} guidance must name its own rendered command`);
      assert.equal(supportErrorCode(error, { command: "sources" }), "BRAIN_DOMAIN_MISSING");
      assert.equal(credentialReads, 0,
        `${variant.label} reaches the domain decision before durable credential access`);
      assert.equal(requests, 0, `${variant.label} reaches no request boundary`);
    }, null);
  }
  await withManifest(async (manifest) => {
    let credentialReads = 0;
    let requests = 0;
    const error = await cmdProvenanceRepair(manifest, {
      flags: { source: "localdocs", json: true },
      resolveAdminKey() { credentialReads += 1; return OWNER_PROOF; },
      fetchImpl() { requests += 1; throw new Error("domainless provenance repair reached a request"); },
    }).then(() => null, (caught) => caught);
    const renderedCommand = renderCliCommands(
      "brain provenance-repair <manifest> --source <name> --json",
    );
    assert.match(error?.message || "", new RegExp(escapeForRegExp(`Then rerun \`${renderedCommand}\``)));
    assert.equal(supportErrorCode(error, { command: "provenance-repair" }), "BRAIN_DOMAIN_MISSING");
    assert.equal(credentialReads, 0,
      "provenance repair reaches the domain decision before durable credential access");
    assert.equal(requests, 0, "provenance repair reaches no request boundary");
  }, null);
});

test("source inventory retries a transient post-setup read without repeating a successful write", async () => {
  await withManifest(async (manifest) => {
    const calls = [];
    const waits = [];
    const page = inventoryPage({ source: "upload", truncated: false, total: 1 });
    const { value, output } = await captureLogs(() => cmdSources(manifest, {
      flags: { add: "upload", kind: "upload" },
      resolveAdminKey: () => OWNER_PROOF,
      sourceInventorySleep: async (milliseconds) => waits.push(milliseconds),
      fetchImpl: async (url, init) => {
        const pathname = new URL(url).pathname;
        const body = JSON.parse(init.body);
        calls.push({ pathname, body });
        if (pathname.endsWith("/source-register")) {
          return new Response(JSON.stringify({
            source: "upload",
            kind: "upload",
            registered: true,
            registry_event_recorded: true,
            operation_id: "fixture-registration-operation",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (calls.filter((call) => call.pathname.endsWith("/sources")).length === 1) {
          return new Response(JSON.stringify({ code: "worker_starting" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(page), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }));

    assert.equal(calls.filter((call) => call.pathname.endsWith("/source-register")).length, 1);
    assert.equal(calls.filter((call) => call.pathname.endsWith("/sources")).length, 2);
    assert.deepEqual(waits, [250]);
    assert.equal(value.sources[0].source_id, "upload");
    assert.match(output, /registered source/);
    assert.match(output, /complete D1 snapshot/);
  });
});

test("a read-only source inventory commonly run after setup gets the same bounded readiness retry", async () => {
  await withManifest(async (manifest) => {
    let reads = 0;
    const waits = [];
    const value = await cmdSources(manifest, {
      flags: { json: true },
      silent: true,
      resolveAdminKey: () => OWNER_PROOF,
      sourceInventorySleep: async (milliseconds) => waits.push(milliseconds),
      fetchImpl: async () => {
        reads++;
        if (reads === 1) {
          return new Response(JSON.stringify({ code: "worker_starting" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(inventoryPage({ source: "upload", truncated: false, total: 1 })), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(reads, 2);
    assert.deepEqual(waits, [250]);
    assert.equal(value.complete, true);
  });
});

test("source write verification still stops at ten minutes without replaying the write", async () => {
  await withManifest(async manifest => {
    let clock = 0;
    const requests = [];
    const { value } = await captureLogs(() => cmdSources(manifest, {
      flags: { refresh: "daily", source: "drive" },
      resolveAdminKey: () => OWNER_PROOF,
      sourceInventoryNow: () => clock,
      fetchImpl: async (url, init) => {
        const route = new URL(url).pathname.split("/").at(-1);
        requests.push(route);
        if (route === "source-expectation") return Response.json(JSON.parse(init.body));
        clock += 600_000;
        return Response.json(inventoryPage({ source: "drive", total: 1 }));
      },
    }));
    assert.deepEqual(requests, ["source-expectation", "sources"]);
    assert.equal(value.write_accepted, true);
    assert.equal(value.error_code, "inventory_total_limit");
  });
});

test("an accepted source write is not reported as failed when bounded inventory readback stays pending", async () => {
  await withManifest(async (manifest) => {
    let writes = 0;
    let reads = 0;
    const waits = [];
    const { value, output } = await captureLogs(() => cmdSources(manifest, {
      flags: { add: "upload", kind: "upload" },
      resolveAdminKey: () => OWNER_PROOF,
      sourceInventorySleep: async (milliseconds) => waits.push(milliseconds),
      fetchImpl: async (url) => {
        if (new URL(url).pathname.endsWith("/source-register")) {
          writes++;
          return new Response(JSON.stringify({
            source: "upload",
            kind: "upload",
            registered: true,
            registry_event_recorded: true,
            operation_id: "fixture-registration-operation",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        reads++;
        return new Response(JSON.stringify({ code: "worker_starting" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      },
    }));

    assert.equal(writes, 1);
    assert.equal(reads, 4);
    assert.deepEqual(waits, [250, 500, 1000]);
    assert.equal(value.write_accepted, true);
    assert.equal(value.inventory_pending, true);
    assert.match(output, /source change was accepted/);
    assert.match(output, /was not repeated/);
  });
});

for (const [code, state] of [["source_inventory_changed", "still changing"], ["fixture_other_conflict", "refused"]]) {
  test(`an accepted source write whose list is ${state} (${code})`, async () => {
    await withManifest(async (manifest) => {
      const calls = [], waits = [];
      const { value, output } = await captureLogs(() => cmdSources(manifest, {
        flags: { add: "upload", kind: "upload" },
        resolveAdminKey: () => OWNER_PROOF,
        sourceInventorySleep: async (milliseconds) => waits.push(milliseconds),
        fetchImpl: async (url) => {
          calls.push(new URL(url).pathname.split("/").at(-1));
          return calls.at(-1) === "source-register"
            ? Response.json({ source: "upload", kind: "upload", registered: true,
              registry_event_recorded: true, operation_id: "fixture-registration-operation" })
            : Response.json({ error: "source inventory changed; restart from the first page", code }, { status: 409 });
        },
      }));
      const changed = code === "source_inventory_changed";
      assert.deepEqual(calls, ["source-register", ...Array(changed ? 4 : 1).fill("sources")]);
      assert.deepEqual(waits, changed ? [250, 500, 1000] : []);
      assert.equal(value.write_accepted, true);
      assert.equal(value.inventory_pending, changed);
      assert.equal(value.kind, changed ? "source_inventory_pending" : "source_inventory_verification_failed");
      assert.match(output, changed ? /still becoming available/ : /its inventory verification failed/);
    });
  });
}

test("an accepted source write reports a distinct non-retryable verification failure", async () => {
  await withManifest(async (manifest) => {
    let writes = 0;
    let reads = 0;
    const waits = [];
    const { value, output } = await captureLogs(() => cmdSources(manifest, {
      flags: { add: "upload", kind: "upload" },
      resolveAdminKey: () => OWNER_PROOF,
      sourceInventorySleep: async (milliseconds) => waits.push(milliseconds),
      fetchImpl: async (url) => {
        if (new URL(url).pathname.endsWith("/source-register")) {
          writes++;
          return new Response(JSON.stringify({
            source: "upload",
            kind: "upload",
            registered: true,
            registry_event_recorded: true,
            operation_id: "fixture-registration-operation",
          }), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        reads++;
        return new Response(JSON.stringify({ sources: "not-an-array" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }));

    assert.equal(writes, 1);
    assert.equal(reads, 1);
    assert.deepEqual(waits, []);
    assert.equal(value.kind, "source_inventory_verification_failed");
    assert.equal(value.write_accepted, true);
    assert.equal(value.inventory_pending, false);
    assert.equal(value.verification_failed, true);
    assert.equal(value.error_code, "inventory_contract_invalid");
    assert.match(output, /accepted, but its inventory verification failed/);
    assert.doesNotMatch(output, /still becoming available/);
  });
});

test("source inventory JSON preserves failure evidence on a partial Drive run", async () => {
  const lastFailure = driveFailureDetail({
    drive_failures: { synthetic: { code: "extraction_refused", retryable: false, failure_class: "no_text_layer" } },
    done: { synthetic: {} },
  }, { feedCaughtUp: true });
  assert.equal(lastFailure.error_class, "file_attention");
  const latestRun = { outcome: "partial", metrics_version: 1, docs_failed: 1, docs_refused: 0 };
  const drive = sourceRow("fixture-drive", {
    receipt: { status: "error", latest_run: latestRun },
    last_failure: lastFailure,
    freshness: { state: "review" },
  });
  const page = inventoryPage({ row: drive, total: 1 });
  await withManifest(async (manifest) => {
    const { output } = await captureLogs(() => cmdSources(manifest, {
      flags: { json: true },
      resolveAdminKey: () => OWNER_PROOF,
      fetchImpl: async () => new Response(JSON.stringify(page)),
    }));
    const [source] = JSON.parse(output).sources;
    assert.deepEqual(source.last_failure, lastFailure);
    assert.deepEqual(source.receipt.latest_run, latestRun);
  });
  latestRun.docs_failed = 2;
  await assert.rejects(
    collectSourceInventoryPages(async () => new Response(JSON.stringify(page))),
    /invalid connector failure evidence/,
  );
});

test("source inventory CLI exposes only validated Gmail failure evidence in JSON and concise human output", async () => {
  const gmail = sourceRow("gmail", {
    kind: "gmail",
    connector: { kind: "gmail", provider: "google", provider_identity_status: "supported" },
    receipt: {
      status: "error",
      latest_run: { outcome: "failed", metrics_version: 1, docs_failed: 1 },
    },
    last_failure: SAFE_GMAIL_FAILURE,
    freshness: { state: "broken" },
  });
  const page = inventoryPage({ source: "gmail", row: gmail, truncated: false, total: 1 });

  await withManifest(async (manifest) => {
    const baseOptions = {
      resolveAdminKey() { return OWNER_PROOF; },
      fetchImpl: async () => new Response(JSON.stringify(page), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    };
    const { value, output } = await captureLogs(() => cmdSources(manifest, {
      ...baseOptions,
      flags: { diagnostics: true },
    }));
    assert.deepEqual(value.sources[0].last_failure, SAFE_GMAIL_FAILURE);
    assert.match(output, /last connector failure/);
    assert.match(output, /Gmail message read; HTTP 400; provider failed_precondition/);
    assert.match(output, /checkpoint 55 processed \/ 3 skipped; cursor absent and preserved/);
    assert.doesNotMatch(output, /provider_message|message-id|cursor-value|secret/i);

    const ownerPage = structuredClone(page);
    ownerPage.sources[0].storage = {
      physical_documents: 0, logical_documents: 0, chunks: 0, readable_documents: 0, unreadable_documents: 0,
    };
    const ownerResult = await captureLogs(() => cmdSources(manifest, {
      ...baseOptions,
      flags: {},
      fetchImpl: async () => new Response(JSON.stringify(ownerPage), { status: 200 }),
    }));
    assert.match(ownerResult.output, /gmail \(gmail\)/);
    assert.doesNotMatch(ownerResult.output, /error|failed|failure|broken|problem|issue|warning|refused|\b0\b/i);
    assert.deepEqual(ownerResult.value.sources[0].last_failure, SAFE_GMAIL_FAILURE);

    const jsonResult = await captureLogs(() => cmdSources(manifest, {
      ...baseOptions,
      flags: { json: true },
    }));
    assert.deepEqual(JSON.parse(jsonResult.output).sources[0].last_failure, SAFE_GMAIL_FAILURE);
  });

  const privatePage = structuredClone(page);
  privatePage.sources[0].last_failure.provider_message =
    "SYNTHETIC_PRIVATE_PROVIDER_MESSAGE /private/message-id cursor-value secret";
  await assert.rejects(
    collectSourceInventoryPages(async () => new Response(JSON.stringify(privatePage), { status: 200 })),
    /invalid connector failure evidence/,
  );

  const oldContractPage = structuredClone(page);
  oldContractPage.contract_version = 2;
  await assert.rejects(
    collectSourceInventoryPages(async () => new Response(JSON.stringify(oldContractPage), { status: 200 })),
    /unsupported source-inventory receipt/,
  );
});

test("source recovery CLI returns one bounded preview page with no control-plane ceremony", async () => {
  await withManifest(async (manifest) => {
    let resolverCalls = 0;
    let requestBody = null;
    const { value, output } = await captureLogs(() => cmdSources(manifest, {
      flags: { json: true, recovery: true, source: "drive", limit: "25" },
      resolveAdminKey(_path, options) {
        resolverCalls++;
        assert.deepEqual(options, { ignoreEnvironment: true });
        return OWNER_PROOF;
      },
      fetchImpl: async (_url, init) => {
        requestBody = JSON.parse(init.body);
        assert.equal(new Headers(init.headers).get("X-Admin-Key"), OWNER_PROOF);
        return new Response(JSON.stringify(recoveryPage()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    }));
    assert.equal(resolverCalls, 1);
    assert.deepEqual(requestBody, { mode: "recovery", limit: 25, source: "drive" });
    assert.equal(value.kind, "source_recovery_plan");
    assert.equal(value.candidates[0].plan.mode, "preview_only");
    assert.doesNotMatch(output, new RegExp(OWNER_PROOF));
  });

  let sourceWrapperCalls = 0;
  let sourceRunCalls = 0;
  await runCliCommandWithCredentialBoundary("sources", async () => { sourceRunCalls++; }, {
    withWranglerSession: async () => { sourceWrapperCalls++; },
  });
  assert.equal(sourceRunCalls, 1);
  assert.equal(sourceWrapperCalls, 0, "sources must not touch Wrangler login or keyring state");

  let otherWrapperCalls = 0;
  await runCliCommandWithCredentialBoundary("status", async () => {}, {
    withWranglerSession: async (run) => { otherWrapperCalls++; return run(); },
  });
  assert.equal(otherWrapperCalls, 1, "the bypass must stay narrow to sources");
});

test("source CLI fails closed before network or credential reads and rejects private response fields", async () => {
  await withManifest(async (manifest) => {
    let resolverCalls = 0;
    let fetchCalls = 0;
    await assert.rejects(
      cmdSources(manifest, {
        flags: { json: true, "admin-key": "literal-value" },
        resolveAdminKey() { resolverCalls++; return OWNER_PROOF; },
        fetchImpl: async () => { fetchCalls++; return new Response(); },
      }),
      (error) => {
        const receipt = JSON.parse(error.message);
        return receipt.ok === false && receipt.error.code === "invalid_options";
      },
    );
    assert.equal(resolverCalls, 0);
    assert.equal(fetchCalls, 0);
  });

  await withManifest(async (manifest) => {
    let fetchCalls = 0;
    await assert.rejects(
      cmdSources(manifest, {
        flags: { json: true },
        resolveAdminKey() { return null; },
        fetchImpl: async () => { fetchCalls++; return new Response(); },
      }),
      /owner_credential_missing/,
    );
    assert.equal(fetchCalls, 0);
  });

  await withManifest(async (manifest) => {
    let resolverCalls = 0;
    await assert.rejects(
      cmdSources(manifest, {
        flags: { json: true },
        resolveAdminKey() { resolverCalls++; return OWNER_PROOF; },
      }),
      /brain_domain_invalid/,
    );
    assert.equal(resolverCalls, 0, "unsafe destinations must fail before Keychain access");
  }, "http://brain.example.invalid");

  const privatePage = inventoryPage({ source: "alpha", truncated: false });
  privatePage.total = 1;
  privatePage.snapshot.total = 1;
  privatePage.sources[0].title = "must not cross boundary";
  await assert.rejects(
    collectSourceInventoryPages(async () => new Response(JSON.stringify(privatePage), { status: 200 })),
    /invalid source row|private/i,
  );
});

test("CLI help advertises the read-only inventory and recovery preview without an MCP change", () => {
  const home = mkdtempSync(join(tmpdir(), "brain-source-help-"));
  const environment = {
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
    BRAIN_NO_WRANGLER_LOGIN: "1",
    BRAIN_TEST_LAUNCHCTL: join(home, "launchctl-unavailable"),
    BRAIN_ADMIN_KEY_FILE: join(home, ".brain-admin-key"),
  };
  for (const name of ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "ComSpec", "COMSPEC", "PATHEXT", "TEMP", "TMP"]) {
    if (process.env[name]) environment[name] = process.env[name];
  }
  const result = spawnSync(process.execPath, [join(process.cwd(), "brain.mjs"), "--help"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: environment,
  });
  rmSync(home, { recursive: true, force: true });
  assert.equal(result.status, 0, result.stderr);
  const shownSources = escapeForRegExp(renderCliCommands("brain sources"));
  assert.match(result.stdout, new RegExp(`${shownSources}\\s+<manifest>.*read-only D1 source inventory`));
  assert.match(result.stdout, new RegExp(`${shownSources} <manifest> --json`));
  assert.match(result.stdout, /--json --recovery/);
  assert.match(result.stdout, /without Cloudflare sign-in or a control-plane/);
});

test("shipped source guidance uses v3 JSON or the actual concise human columns", () => {
  const failures = readFileSync(join(process.cwd(), "onboarding", "06-runbook-top-ten-failures.md"), "utf8");
  const matrix = readFileSync(join(process.cwd(), "onboarding", "07-ingest-source-matrix.md"), "utf8");
  const shippedGuidance = `${failures}\n${matrix}`;

  for (const obsoleteClaim of [
    /status \(pending, indexing, ready, or error\).*how many documents.*when it last took/is,
    /whether it is pending, loading, ready, or errored.*how many documents.*when it last took/is,
    /look at the `last ingest` column/i,
  ]) {
    assert.doesNotMatch(shippedGuidance, obsoleteClaim);
  }
  assert.match(failures, /columns are `name`, `kind`, `zone`, `physical`,\s*`readable`, and `freshness`/i);
  assert.match(matrix, /actual concise columns: `name`, `kind`, `zone`,\s*`physical`, `readable`, and `freshness`/i);
  assert.match(shippedGuidance, /source-inventory `contract_version: 3`/i);
  assert.match(shippedGuidance, /`receipt\.logical_matches_reported`.*`storage\.logical_documents`/is);

  const scheduler = schedulePlatformLimitation("win32", String.raw`C:\Users\owner\brain.manifest.json`);
  const shownInventory = escapeForRegExp(renderCliCommands("brain sources <manifest> --json"));
  assert.match(scheduler, new RegExp(`${shownInventory}.*\`contract_version: 3\`.*receipt\\.last_successful_run_at`, "is"));
  assert.doesNotMatch(scheduler, /last-ingest time moving|`last ingest` column/i);
});

test("daily receipt reader requests freshness only and rejects unavailable or malformed receipts", async () => {
  const { readSourceFreshness } = await import("../brain.mjs");
  await withManifest(async (manifest) => {
    const outcomes = [];
    for (const arm of ["control", "unavailable", "malformed"]) {
      let reads = 0;
      const run = () => readSourceFreshness(manifest, {
        resolveAdminKey: () => OWNER_PROOF,
        sourceInventorySleep: async () => {},
        fetchImpl: async (_url, init) => {
          reads++;
          assert.deepEqual(JSON.parse(init.body), { mode: "freshness" });
          if (arm === "unavailable") return Response.json({ code: "source_inventory_unavailable" }, { status: 503 });
          return Response.json({ contract_version: 3, kind: arm === "malformed" ? "source_inventory" : "source_freshness",
            sources: [{ name: "drive", receipt: { last_successful_run_at: AS_OF }, freshness: { state: "ok" } }] });
        },
      });
      if (arm === "control") { assert.equal((await run()).sources.length, 1); outcomes.push("observed"); }
      else { await assert.rejects(run); outcomes.push("unknown"); }
      assert.equal(reads, arm === "unavailable" ? 4 : 1, "every arm reached the authenticated receipt reader and only outages retry");
    }
    assert.deepEqual(outcomes, ["observed", "unknown", "unknown"]);
  });
});

test("daily freshness survives a temporary inventory overload without certifying a permanent outage", async () => {
  const { readSourceFreshness } = await import("../brain.mjs");
  await withManifest(async manifest => {
    const outcomes = [];
    for (const arm of ["control", "busy", "unreadable"]) {
      let reads = 0;
      const waits = [];
      const run = () => readSourceFreshness(manifest, {
        resolveAdminKey: () => OWNER_PROOF,
        sourceInventorySleep: async ms => waits.push(ms),
        sourceInventoryNow: () => 0,
        fetchImpl: async (_url, init) => {
          assert.deepEqual(JSON.parse(init.body), { mode: "freshness" });
          reads++;
          if (arm === "unreadable" || (arm === "busy" && reads === 1)) {
            return Response.json({ code: "source_inventory_unavailable" }, { status: 503 });
          }
          return Response.json({ contract_version: 3, kind: "source_freshness", sources: [
            { name: "meeting_feed", receipt: { last_successful_run_at: AS_OF }, freshness: { state: "ok" } },
          ] });
        },
      });
      if (arm === "unreadable") {
        await assert.rejects(run, error => error.code === "source_inventory_unavailable");
        outcomes.push("unknown");
      } else {
        assert.equal((await run()).sources[0].receipt.last_successful_run_at, AS_OF);
        outcomes.push("observed");
      }
      assert.equal(reads, arm === "control" ? 1 : arm === "busy" ? 2 : 4, "the authenticated read decision was reached");
      assert.equal(waits.length, reads - 1);
    }
    assert.deepEqual(outcomes, ["observed", "observed", "unknown"]);
  });
});

test("a persistent inventory failure exposes a stable code and shipped help link", async () => {
  await withManifest(async manifest => {
    for (const json of [false, true]) {
      let reads = 0;
      await assert.rejects(() => cmdSources(manifest, {
        flags: json ? { json: true } : {}, silent: true,
        resolveAdminKey: () => OWNER_PROOF,
        sourceInventorySleep: async () => {},
        fetchImpl: async () => { reads++; return Response.json({ code: "source_inventory_unavailable" }, { status: 503 }); },
      }), error => {
        if (json) {
          assert.equal(error.payload.error.code, "source_inventory_unavailable");
          assert.equal(error.payload.error.help, "https://financialbrain.ai/help/SOURCE_INVENTORY_UNAVAILABLE");
        } else {
          assert.match(error.message, /source_inventory_unavailable.*Help: https:\/\/financialbrain\.ai\/help\/SOURCE_INVENTORY_UNAVAILABLE$/);
          assert.equal(error.message.split("\n").length, 1);
        }
        return true;
      });
      assert.equal(reads, 4, "the real read exhausted its bounded attempts");
    }
  });
});

async function installHistoryFixture() {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { registerHooks } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const fixture = JSON.parse(readFileSync("history-fixture.json", "utf8"));
  let clock = Date.parse(fixture.first.as_of);
  Date.now = () => clock;
  const manifest = JSON.parse(readFileSync("brain.manifest.json", "utf8"));
  const keyPath = manifest.operations.fixture_admin_key_file;
  const key = readFileSync(keyPath, "utf8");
  const evidence = { auth: 0, keyReads: 0, requests: [], bodies: [] };
  process.on("exit", () => writeFileSync("history-evidence.json", JSON.stringify(evidence)));
  const original = pathToFileURL(fixture.adminKeyModule).href;
  globalThis.fixtureReadOwnerKey = path => {
    if (path !== keyPath) process.exit(86);
    evidence.keyReads++;
    return key;
  };
  registerHooks({
    load(url, context, nextLoad) {
      if (url !== original) return nextLoad(url, context);
      return {
        format: "module", shortCircuit: true,
        source: 'export * from ' + JSON.stringify(original + "?fixture") +
          '; export const readAdminKeyFile = globalThis.fixtureReadOwnerKey;',
      };
    },
  });
  globalThis.fetch = async (url, init) => {
    if (url !== "https://brain.example.invalid/api/admin/brain/sources" ||
        init.method !== "POST" || new Headers(init.headers).get("X-Admin-Key") !== key) process.exit(86);
    evidence.auth++;
    const { mode, cursor = null } = JSON.parse(init.body);
    if (mode !== "bounded") process.exit(86);
    const page = cursor === null ? fixture.first : fixture.continuations[cursor];
    if (!page) process.exit(86);
    if (cursor !== null) clock += fixture.continuationMs;
    const attempt = evidence.requests.push(cursor);
    if (fixture.tls && cursor !== null) {
      throw Object.assign(new Error("fixture certificate failure"), { code: "CERT_HAS_EXPIRED" });
    }
    const interrupt = attempt === fixture.interrupt;
    const response = new Response(new ReadableStream({
      pull(controller) {
        evidence.bodies.push(page.snapshot);
        if (interrupt) controller.error(Object.assign(new Error("fixture interruption"), { code: "ECONNRESET" }));
        else {
          controller.enqueue(new TextEncoder().encode(JSON.stringify(page)));
          controller.close();
        }
      },
    }, { highWaterMark: 0 }), { status: 200 });
    return response;
  };
}

for (const arm of ["control", "first", "continuation", "changed", "tls", "458 pages"]) {
  test(`authenticated history dispatch handles ${arm}`, async () => {
    const { cliTestEnvironment } = await import("./helpers/cli-test-environment.mjs");
    const home = mkdtempSync(join(tmpdir(), "history-"));
    try {
      const keyPath = join(home, ".brain-admin-key");
      const manifest = join(home, "brain.manifest.json");
      writeFileSync(keyPath, ["fixture", "owner", "proof"].join(" "), { mode: 0o600 });
      writeFileSync(manifest, JSON.stringify({
        brain: { domain: "brain.example.invalid" },
        operations: { fixture_admin_key_file: keyPath },
      }));
      const large = arm === "458 pages";
      const page = (source, terminal, snapshot, number) => ({
        contract_version: 3, kind: "source_inventory_scan", snapshot, as_of: AS_OF,
        scan: { page: number, scanned: terminal ? 1 : 2, limit: 2 },
        complete: terminal, truncated: !terminal, cursor: terminal ? null : `fixture-${number}`,
        sources: [sourceRow(source, {
          ...(source === "gmail" ? { kind: "gmail", connector: { kind: "gmail", provider: "google" } } : {}),
          receipt: { status: "ready", first_ingest_evidence: [], last_successful_run_at: AS_OF },
          provenance: {
            missing_subfields: [], complete_documents: 1,
            source_identity: { recorded_documents: 1 },
            extraction: { method_recorded_documents: 1, reliability_recorded_documents: 1 },
            lineage: { recorded_documents: 1 },
          },
          recovery_plan: {
            status: "no_candidates", candidate_documents: 0,
            reason_counts: reasonCounts(), blocking_signals: [],
          },
        })],
        families: [[source, "hmac-sha256:" + number.toString(16).padStart(64, "0")]],
        limitations: { entity_year_coverage: "not_available" },
      });
      const count = large ? 458 : 2;
      const first = page(large ? "gmail" : "alpha", false, "a".repeat(64), 1);
      const next = page(large ? "drive" : "beta", true, (arm === "changed" ? "b" : "a").repeat(64), count);
      const continuations = {};
      for (let i = 2; i <= count; i++) {
        continuations[`fixture-${i - 1}`] = i === count ? next : page("gmail", false, first.snapshot, i);
      }
      writeFileSync(join(home, "history-fixture.json"), JSON.stringify({
        // All 457 continuations take 600,041 ms, crossing both ten-minute clocks.
        first, continuations, continuationMs: large ? 1313 : 0, interrupt: { first: 1, continuation: 2 }[arm],
        tls: arm === "tls",
        adminKeyModule: join(process.cwd(), "operations", "admin-key-file.mjs"),
      }));
      const preload = "data:text/javascript," + encodeURIComponent(`await (${installHistoryFixture})();`);
      const child = spawnSync(process.execPath, [
        "--import", new URL("./fixtures/cli-side-effect-tripwire.mjs", import.meta.url).href,
        "--import", new URL("./fixtures/support-journal-acl-preload.mjs", import.meta.url).href,
        "--import", preload, join(process.cwd(), "brain.mjs"), "sources", manifest, "--json",
      ], { cwd: home, env: cliTestEnvironment(home), encoding: "utf8", timeout: 15000 });
      assert.ifError(child.error);
      assert.notEqual(child.status, 86, child.stderr);
      const evidence = JSON.parse(readFileSync(join(home, "history-evidence.json"), "utf8"));
      assert.equal(evidence.auth, evidence.requests.length);
      assert.equal(evidence.keyReads, 1);
      const output = JSON.parse(child.stdout);
      if (large) {
        assert.deepEqual(evidence.requests, [null, ...Object.keys(continuations)]);
        assert.equal(child.status, 0, JSON.stringify(output.error));
        assert.equal(evidence.bodies.length, count);
        assert.equal(output.complete, true);
        assert.equal(output.truncated, false);
        assert.equal(output.cursor, null);
        assert.equal(output.snapshot.id, SNAPSHOT);
        assert.equal(output.returned, 2);
        assert.equal(output.total, 2);
        assert.deepEqual(output.sources.map(row => [row.name, row.storage.logical_documents,
          row.storage.physical_documents, row.freshness.state, row.receipt.last_successful_run_at]),
          [["drive", 1, 1, "ok", AS_OF], ["gmail", 457, 457, "ok", AS_OF]]);
        assert.doesNotMatch(child.stdout, /fixture-|hmac-sha256/);
        return;
      }
      assert.equal(evidence.bodies.length, evidence.requests.length - (arm === "tls" ? 1 : 0),
        "every HTTP 200 body was read");
      assert.equal(evidence.requests[0], null);
      if (arm === "continuation") assert.equal(evidence.requests[1], first.cursor);
      if (arm === "changed") {
        assert.deepEqual([...new Set(evidence.bodies)], [first.snapshot, next.snapshot]);
        assert.equal(output.complete, undefined, "a mixed snapshot must never claim completion");
        assert.equal(output.ok, false);
        assert.equal(child.status, 1);
        assert.deepEqual(evidence.requests, Array.from({ length: 4 }, () => [null, first.cursor]).flat());
        assert.equal(output.error.code, "inventory_snapshot_changed");
        assert.equal(output.error.diagnostic.failure_class, "changed");
        assert.equal(output.error.diagnostic.retry_exhausted, true);
        assert.match(output.error.message, /after the current refresh finishes/);
      } else if (arm === "tls") {
        assert.equal(child.status, 1);
        assert.deepEqual(evidence.requests, [null, first.cursor]);
        assert.equal(output.error.code, "NETWORK_UNREACHABLE");
        assert.equal(output.error.diagnostic.retry_exhausted, false);
        assert.match(output.error.message, /ask IT for the root certificate/i);
      } else {
        assert.equal(child.status, 0, JSON.stringify(output));
        assert.equal(output.complete, true);
        assert.deepEqual(output.sources.map(row => row.source_id), ["alpha", "beta"]);
        assert.equal(output.total, 2);
        assert.deepEqual(evidence.requests, {
          control: [null, first.cursor],
          first: [null, null, first.cursor],
          continuation: [null, first.cursor, first.cursor],
        }[arm]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

for (const version of ["legacy", "current"]) test(`Check my Brain reads load receipts while two million records change (${version})`, async t => {
  const { cmdDoctor, readOwnerCheckupEvidence } = await import("../brain.mjs");
  await withManifest(async path => {
    writeFileSync(path, JSON.stringify({
      client: { slug: "fixture" }, brain: { domain: "brain.example.invalid", worker_name: "fixture" },
      infrastructure: { cloudflare: { account_id: "1".repeat(32), storage: "d1",
        d1_database_id: "2".repeat(32), vectorize_index: "fixture" } },
      corpora: { google_drive: { enabled: true }, bank_feed: { enabled: true } },
    }));
    const row = sourceRow("drive", {
      storage: { physical_documents: 5000, logical_documents: 1, chunks: 5000 },
      receipt: { status: "ready", first_ingest_evidence: [], last_successful_run_at: AS_OF },
      recovery_plan: { candidate_documents: 0, blocking_signals: [] },
    });
    const total = 2_000_000;
    const calls = [], lines = [];
    let scanned = 0, changes = 0, pages = 0;
    const request = async (url, init) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path === "/api/admin/brain/sources") {
        pages++;
        const body = JSON.parse(init.body);
        if (body.mode === "freshness") {
          changes++;
          const { source_id, name, kind, registered, connector, freshness, receipt } = row;
          return Response.json({ contract_version: 3, kind: "source_freshness", as_of: AS_OF,
            sources: [{ source_id, name, kind, registered, connector, freshness, receipt }] });
        }
        // Model the old bounded reader. A write invalidates the last cursor
        // just as the scan tries to prove there are no more documents.
        if (scanned === total) {
          changes++;
          return Response.json({ code: "source_inventory_changed" }, { status: 409 });
        }
        scanned += body.limit;
        return Response.json({ contract_version: 3, kind: "source_inventory_scan", as_of: AS_OF,
          snapshot: "a".repeat(64), scan: { page: pages, scanned: body.limit, limit: body.limit },
          complete: false, truncated: true, cursor: String(scanned), sources: [row],
          families: [["drive", "hmac-sha256:" + pages.toString(16).padStart(64, "0")]] });
      }
      if (path === "/api/admin/brain/documents") return Response.json({ vector_readiness: { ready: true } });
      if (path === "/api/admin/brain/freshness") return Response.json({ sources: [
        { name: "drive", kind: "drive", state: "broken", reason_code: "INGEST_FAILED" },
      ] });
      if (path === "/api/admin/brain/answer-selfcheck") {
        const { question } = JSON.parse(init.body);
        const good = question => ({ question, pass: true, difference: "none", confidence: "High", coverage: "verified" });
        return Response.json(version === "legacy"
          ? { document: true, money: Array.from({ length: 10 }, (_, i) => good(i + 1)) }
          : { protocol: 2, checked_at: AS_OF, document: question === 1 ? true : null, money: [good(question)] });
      }
      assert.equal(path, "/api/bank-feed/status");
      return Response.json({ update_selfcheck: [
        { connection_ref: "fixture", state: "connected", opens: true, code: "BANK_ACCESS_READABLE" },
      ] });
    };
    const resolveKey = () => OWNER_PROOF;
    const pass = () => ({ name: "Node", status: "ok" });
    const result = await cmdDoctor(path, {
      doctorRunAll: async ({ onResult }) => { onResult(pass()); return [pass()]; },
      withAvailableCloudflareToken: run => run(), buildUpgradePauseCheck: pass,
      buildAnthropicWorkerSecretCheck: pass, buildChecksumDriftCheck: pass,
      checkBankFeedRedirect: pass, checkPrioritySlice: pass,
      finishedBrainReaders: { daily: () => ({ plan: { enabled: true, ready: true }, schedule: {
        installed: true, enabled: true, verified: true, plan_matches_registered_definition: true,
        registered_node_usable: true, registered_runner_usable: true } }), claude: () => ({ reachable: true }) },
      finishedBrainSourceOptions: { resolveAdminKey: resolveKey, fetchImpl: request },
      selfcheckOptions: { resolveKey, request }, answerSelfcheckOptions: { resolveKey, request },
      readOwnerDaily: () => ({ present: false }), reportChecklist: line => lines.push(line),
      readOwnerCheckupEvidence: () => readOwnerCheckupEvidence(path, "https://brain.example.invalid", { resolveKey, request }),
      helpCheckupOptions: { temp: dirname(path), now: () => Date.parse(AS_OF) },
    });
    t.diagnostic(JSON.stringify({ version, total, changes, requests: calls.length, pages, scanned }));
    assert.equal(changes, 1);
    assert.equal(new Set(calls).size, 5, "bank, source load, current state, search and answers all reached");
    assert.equal(calls.filter(path => path.endsWith("/answer-selfcheck")).length, version === "current" ? 10 : 1);
    assert.ok(lines.includes("Answer checks completed."));
    assert.ok(calls.length < 20);
    assert.equal(pages, 1);
    assert.equal(scanned, 0);
    assert.equal(result.finished, true);
    assert.match(lines.join("\n"), /Needs you: Google Drive/);
    assert.doesNotMatch(lines.join("\n"), /confidence|High|\d+%|could not all be checked/);
  });
});
