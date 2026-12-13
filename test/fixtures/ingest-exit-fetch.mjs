/*
 * Network fixture for the CLI exit-status regression in errors.test.mjs.
 *
 * Node loads this file with --import before brain.mjs, so every Cloudflare,
 * Worker and Google request remains in-process. The values below are inert test
 * labels, not credentials, and no request can leave this fixture unnoticed.
 */

import os from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { normalizeLocalDriveScope } from "../../worker/src/lib/drive-source-scope.js";
import { chunkText } from "../../worker/src/lib/store.js";

const scenario = String(process.env.BRAIN_INGEST_EXIT_TEST || "");
if (!scenario) throw new Error("BRAIN_INGEST_EXIT_TEST is required");

// Redirect os.homedir() inside this test child only, before product modules are
// imported. This keeps both the support journal and the explicit Drive token
// fixture away from a developer's real user storage without changing a process
// home-directory variable.
const userRoot = String(process.env.BRAIN_INGEST_EXIT_USER_ROOT || "");
if (!userRoot) throw new Error("BRAIN_INGEST_EXIT_USER_ROOT is required");
// The fixture config carries only a path. Read its synthetic key here so the
// real ingest CLI never falls through to a host credential backend on Windows.
const adminKeyPath = process.env.BRAIN_TEST_ADMIN_KEY_FILE;
if (!adminKeyPath) throw new Error("BRAIN_TEST_ADMIN_KEY_FILE is required");
process.env.ADMIN_KEY = readFileSync(adminKeyPath, "utf8");
os.homedir = () => userRoot;
syncBuiltinESMExports();

// A file selector alone still migrates plaintext through native DPAPI on
// Windows. Read the fixture with native filesystem rules, without migrating
// a read. Explicit writes use an in-memory protection double and ACL adapter.
const googleStorage = new URL("../../connectors/google-auth.mjs", import.meta.url).href;
const cloudAvailability = new URL("../../ingest/cloud-availability.mjs", import.meta.url).href;
const storageOptions = { backend: "file", platform: process.platform, migrateLegacy: false,
  path: join(userRoot, ".brain", "google-tokens.json"), env: {} };
registerHooks({
  load(url, context, nextLoad) {
    if (url === cloudAvailability) {
      // These ordinary synthetic files are resident. Inject their metadata at
      // the production reader seam; keep the subprocess tripwire fully armed.
      const original = `${cloudAvailability}?isolated-ingest-metadata`;
      return { format: "module", shortCircuit: true,
        source: `export * from ${JSON.stringify(original)};
          import { createCloudAvailabilityReader as reader } from ${JSON.stringify(original)};
          export const createCloudAvailabilityReader = (options = {}) => reader({
            readMetadata: () => ({ attributes: 0, flags: 0 }), ...options,
          });` };
    }
    if (url !== googleStorage) return nextLoad(url, context);
    const original = `${googleStorage}?isolated-ingest-storage`;
    const readers = ["loadTokens", "loadTokensReadOnly", "inspectGoogleTokenStorage", "tokenStorageDescription", "tokenStorageStatus", "verifyTokenStorageReadable"];
    return {
      format: "module", shortCircuit: true,
      source: `export * from ${JSON.stringify(original)};
        import * as original from ${JSON.stringify(original)};
        const options = ${JSON.stringify(storageOptions)};
        const protectedRecords = new Map();
        options.username = "fixture-user";
        options.environment = { SystemRoot: "C:\\\\Windows" };
        options.runAcl = () => ({ status: 0 });
        options.runPowerShell = (_command, args, run) => {
          const operation = args[args.indexOf("-Operation") + 1];
          if (operation === "protect") {
            const id = "fixture-protected-record-" + protectedRecords.size;
            protectedRecords.set(id, Buffer.from(run.input));
            return { status: 0, stdout: Buffer.from(id) };
          }
          const bytes = protectedRecords.get(run.input.toString());
          if (operation !== "unprotect" || !bytes) throw new Error("fixture protection record missing");
          return { status: 0, stdout: Buffer.from(bytes) };
        };
        ${readers.map((name) => `export const ${name} = () => original.${name}(options);`).join("\n")}
        export const saveTokens = (store) => original.saveTokens(store, options);`,
    };
  },
});

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json" },
});

const requestUrl = (input) => new URL(
  typeof input === "string" || input instanceof URL ? String(input) : input.url
);
const remoteParts = new Map();

globalThis.fetch = async (input, options = {}) => {
  const url = requestUrl(input);

  if (url.hostname === "api.cloudflare.com" && url.pathname === "/client/v4/accounts") {
    return json({ success: true, result: [{ id: "fixture-account", name: "Fixture account" }] });
  }

  if (url.hostname === "api.cloudflare.com" && /\/d1\/database\/fixture-db\/query$/.test(url.pathname)) {
    const request = JSON.parse(String(options.body || "{}"));
    if (/^UPDATE sources SET status=/i.test(String(request.sql || "")) && request.params?.[0] === "error") {
      console.log("TEST_LOCAL_ERROR_RECEIPT_RECORDED");
    }
    return json({ success: true, result: [{ results: [], success: true }] });
  }

  if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
    return json({ access_token: "fixture-access", expires_in: 3600 });
  }

  if (url.pathname === "/api/admin/brain/ingest-capabilities") {
    return json({ retained_revision_protocol: 1, bounded_source_receipts: true, schema_version: 65, writes_paused: false });
  }

  if (scenario.startsWith("drive") && url.hostname === "www.googleapis.com" &&
      url.pathname === "/drive/v3/about" && url.searchParams.get("fields") === "user(permissionId)") {
    console.log("TEST_DRIVE_IDENTITY_READ");
    return json({ user: { permissionId: "fixture-permission-id" } });
  }
  if (scenario.startsWith("drive") && url.hostname === "fixture.invalid" &&
      url.pathname === "/api/admin/brain/drive-account") {
    const body = JSON.parse(String(options.body || "{}"));
    if (options.method !== "POST" || body.source !== "drive" ||
        body.account_id !== "fixture-permission-id" || body.grant_generation !== 1 ||
        body.legacy_original !== true) throw new Error("unexpected fixture Drive binding");
    console.log("TEST_DRIVE_BINDING_VERIFIED");
    return json({ bound: true, source: body.source, account_id: body.account_id,
      grant_generation: body.grant_generation });
  }

  if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/changes/startPageToken") {
    return json({ startPageToken: "fixture-next-cursor" });
  }
  if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/changes") {
    if (url.searchParams.get("pageToken") !== "fixture-saved-cursor") throw new Error("unexpected fixture change token");
    return json({ changes: [{ fileId: "fixture-file-one", file: {
      id: "fixture-file-one", name: "fixture-note.txt", mimeType: "text/plain", size: "128",
      createdTime: "2026-08-20T12:00:00.000Z", modifiedTime: "2026-08-20T12:00:00.000Z",
      md5Checksum: "fixture-revision", trashed: false, parents: ["root-fixture"],
    } }], newStartPageToken: "fixture-next-cursor" });
  }

  // The rooted walk proves each reviewed root is a live folder before it reads
  // anything under it, so the fixture has to answer for the root id too.
  if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/files/root-fixture") {
    return json({
      id: "root-fixture",
      name: "Reviewed Root",
      mimeType: "application/vnd.google-apps.folder",
      trashed: false,
      parents: [],
    });
  }

  if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/files") {
    return json({
      files: [{
        id: "fixture-file-one",
        name: "fixture-note.txt",
        mimeType: "text/plain",
        size: "128",
        createdTime: "2026-08-20T12:00:00.000Z",
        modifiedTime: "2026-08-20T12:00:00.000Z",
        md5Checksum: "fixture-revision",
        trashed: false,
        parents: [],
        webViewLink: "https://drive.example/fixture-file-one",
      }],
      nextPageToken: null,
      incompleteSearch: false,
    });
  }

  if (url.hostname === "www.googleapis.com" && url.pathname === "/drive/v3/files/fixture-file-one") {
    if (url.searchParams.get("alt") !== "media") return json({
      id: "fixture-file-one", name: "fixture-note.txt", mimeType: "text/plain", size: "128",
      createdTime: "2026-08-20T12:00:00.000Z", modifiedTime: "2026-08-20T12:00:00.000Z",
      md5Checksum: "fixture-revision", trashed: false, parents: ["root-fixture"],
    });
    return new Response(
      "This fixture note has enough ordinary prose to pass extraction quality and reach the ingest receipt boundary safely.",
      { status: 200, headers: { "content-type": "text/plain" } },
    );
  }

  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/ingest/batch") {
    const docs = JSON.parse(String(options.body || "{}")).docs || [];
    if (scenario === 'drive-healthy') {
      for (const doc of docs) remoteParts.set(doc.source_id, doc);
      console.log('TEST_REMOTE_WRITE_ACCEPTED');
      return json({ created:docs.length, updated:0, unchanged:0, refused:0, failed:0,
        results:docs.map(doc=>({source_id:doc.source_id,status:'created'})) });
    }
    if (scenario === "drive-failed") console.log("TEST_REMOTE_WRITE_FAILED");
    const refused = scenario.endsWith("-refused");
    return json({
      created: 0,
      updated: 0,
      unchanged: 0,
      refused: refused ? docs.length : 0,
      failed: refused ? 0 : docs.length,
      results: docs.map((doc) => refused
        ? { source_id: doc.source_id, status: "refused", labels: ["synthetic_test_label"] }
        : { source_id: doc.source_id, status: "failed", error: "synthetic store failure" }),
    });
  }

  if (url.hostname === 'fixture.invalid' && url.pathname === '/api/admin/brain/ingest-part-proof') {
    const { source, source_ids } = JSON.parse(String(options.body || '{}'));
    return json({ source, database: { instance: '1'.repeat(32), nonce: '2'.repeat(32), generation: remoteParts.size },
      geometry: { size: 1500, overlap: 300 }, parts: source_ids.flatMap(id => {
        const doc = remoteParts.get(id);
        return doc ? [{ source_id: id, content_hash: createHash('sha256').update(`chunk-v1:1500:300\0${doc.content}`).digest('hex'),
          chunk_count: chunkText(doc.content).length }] : [];
      }) });
  }

  if (url.hostname === 'fixture.invalid' && url.pathname === '/api/admin/brain/drive-family') {
    const body = JSON.parse(String(options.body || '{}'));
    return json({ source:body.source, file_id:body.file_id, base_doc_uid:`${body.source}:${body.file_id}`,
      same_identity_single_part:true });
  }

  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/forget") {
    return json({ dry_run: false, documents: 0, chunks: 0, vectors: 0, targets: [] });
  }

  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/source-families") {
    const request = JSON.parse(String(options.body || "{}"));
    return json({
      source: request.source,
      families: [],
      ...(request.include_labels === true ? { family_details: [] } : {}),
      next_cursor: null,
    });
  }

  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/source-receipt") {
    const receipt = JSON.parse(String(options.body || "{}"));
    if (receipt.status === "error") {
      console.log(scenario.startsWith("drive")
        ? "TEST_REMOTE_ERROR_RECEIPT_RECORDED"
        : "TEST_LOCAL_ERROR_RECEIPT_RECORDED");
    }
    const scope = receipt.drive_scope ? normalizeLocalDriveScope(receipt.drive_scope) : null;
    if (scope && (scope.account_id !== "fixture-permission-id" || scope.grant_generation !== 1 ||
        scope.scope.root_folder_ids.length !== 1 || scope.scope.root_folder_ids[0] !== "root-fixture")) {
      throw new Error("unexpected fixture Drive receipt scope");
    }
    return json({ source: receipt.source, status: receipt.status, run_id: receipt.run_id,
      ...(scope ? { drive_scope: scope } : {}) });
  }

  if (url.hostname === "fixture.invalid" && url.pathname === "/api/admin/brain/documents") {
    return json({ vector_backlog: { pending: 0 } });
  }

  throw new Error(`unexpected fixture request: ${options.method || "GET"} ${url.origin}${url.pathname}`);
};
