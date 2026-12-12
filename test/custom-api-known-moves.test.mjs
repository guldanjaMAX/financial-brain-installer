import { memoryRecoveryScheduler } from "./fixtures/isolated-update-schedulers.mjs";
import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { cmdUpdate, workerBindings } from "../brain.mjs";
import { applyCustomApiKnownMove, openCustomApiKnownMove, planCustomApiKnownMove } from "../operations/custom-api-known-moves.mjs";
import { LOCAL_FILE_LOCKED } from "../operations/rename-retry.mjs";

const before = "https://old-store.invalid/api/financialbrain";
const after = "https://new-store.invalid/api/financialbrain";
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const oldKey = ["store", "period"];
const newKey = [...oldKey, "revenue_stream"];
const digest = (value) => createHash("sha256").update(value).digest();

function seal(destination = after) {
  const cipher = createCipheriv("aes-256-gcm", digest("fb-moved-origin:key:" + before), Buffer.alloc(12));
  const sealed = Buffer.concat([cipher.update(destination), cipher.final(), cipher.getAuthTag()]).toString("base64");
  return [{
    match: digest("fb-moved-origin:match:" + before).toString("hex"),
    destination_match: digest("fb-moved-origin:destination:" + after).toString("hex"),
    sealed,
    sales_row_key: newKey,
  }];
}

function source(base_url = before, row_key = oldKey) {
  return {
    enabled: true, source: "fixture-store", base_url, token_secret: "CUSTOM_API_TOKEN_FIXTURE",
    endpoints: [{
      name: "sales", path: "/sales", row_key,
      document: {
        group_by: ["period"], title_template: "{{period}} sales",
        body_template: "{{rows_table}}", fields: ["store", "period", "revenue_stream"],
      },
    }, { name: "inventory", row_key: oldKey }],
  };
}

test("known move normalizes the lookup and changes only the legacy sales key", () => {
  const original = source(" HTTPS://OLD-STORE.invalid/API/FinancialBrain///?ignored=1 ");
  const fixture = source();
  const moved = applyCustomApiKnownMove(fixture, seal());
  assert.equal(moved.base_url, after);
  assert.deepEqual(moved.endpoints[0].row_key, newKey);
  assert.equal(moved.endpoints[1], fixture.endpoints[1]);
  assert.deepEqual(fixture, source());
  const normalizedMove = openCustomApiKnownMove(original.base_url, seal());
  assert.ok(normalizedMove, "The alternate spelling must match the same sealed move");
  assert.equal(normalizedMove.address, after);
});

test("a current or custom sales key stays intact", () => {
  for (const key of [newKey, ["store", "period", "other"]]) {
    const original = source(before, key);
    const moved = applyCustomApiKnownMove(original, seal());
    assert.equal(moved.base_url, after);
    assert.equal(moved.endpoints[0], original.endpoints[0]);
  }
});

test("a known destination also repairs a two-part key and recognizes a completed move", () => {
  const moved = source(after, newKey);
  assert.deepEqual(planCustomApiKnownMove(moved, seal()), { source: moved, changed: false });
  assert.deepEqual(planCustomApiKnownMove(source(after, ["period", "store"]), seal()), { source: moved, changed: true });
  assert.deepEqual(planCustomApiKnownMove(source(before, ["period", "store"]), seal()), { source: moved, changed: true });
  assert.equal(planCustomApiKnownMove(source(after + "/unrelated"), seal()), null);
});

test("an unknown address and a second migration are no-ops", () => {
  assert.equal(applyCustomApiKnownMove(source("https://unrelated.invalid/api/financialbrain"), seal()), null);
  const wrongMatch = seal();
  wrongMatch[0].match = "0".repeat(64);
  assert.equal(applyCustomApiKnownMove(source(), wrongMatch), null);
  assert.equal(applyCustomApiKnownMove(applyCustomApiKnownMove(source(), seal()), seal()), null);
  assert.equal(applyCustomApiKnownMove(source(), seal(before + "/")), null);
});

test("an unauthenticated or invalid destination is skipped", () => {
  const tampered = seal();
  const bytes = Buffer.from(tampered[0].sealed, "base64");
  bytes[bytes.length - 1] ^= 1;
  tampered[0].sealed = bytes.toString("base64");
  for (const table of [
    tampered, seal(after.replace("https:", "http:")), seal(after + "/other"),
    seal("invalid"),
  ]) {
    assert.equal(applyCustomApiKnownMove(source(), table), null);
  }
});

test("production entry opens to the expected HTTPS path", {
  skip: !process.env.BRAIN_KNOWN_MOVE_OLD_ADDRESS && "Requires the private old address on the authorized host",
}, () => {
  const opened = openCustomApiKnownMove(process.env.BRAIN_KNOWN_MOVE_OLD_ADDRESS);
  assert.ok(opened && new URL(opened.address).protocol === "https:" &&
    new URL(opened.address).pathname.endsWith("/api/financialbrain"), "Production move did not verify");
});

for (const outcome of ["completed", "EBUSY", "EPERM", "error", "refused rows", "all refused", "empty feed", "redirect", "wrong mode", "wrong source", "wrong binding", "upload error", "first deploy error"]) {
  test(`update handles a store preview with ${outcome} without printing feed details`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "brain-known-move-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, "brain.manifest.json");
    const config = source();
    config.endpoints.pop();
    writeFileSync(path, JSON.stringify({
      client: { slug: "fixture" },
      brain: { version, domain: "brain.invalid", answer_model: "@cf/fixture" },
      infrastructure: { cloudflare: { d1_database_id: "fixture-db", storage: "d1" } },
      corpora: { custom_api: config },
    }));
    const originalBytes = readFileSync(path);
    const sharingError = outcome === "EBUSY" || outcome === "EPERM";
    let renameAttempts = 0;
    if (sharingError) {
      const rename = fs.renameSync;
      const mock = t.mock.method(fs, "renameSync", (from, to) => {
        if (to === path && ++renameAttempts === 1) {
          throw Object.assign(new Error("fixture sharing violation"), { code: outcome });
        }
        return rename(from, to);
      });
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
    }
    const events = [];
    const output = [];
    t.mock.method(console, "log", (...args) => output.push(args.join(" ")));
    t.mock.method(console, "error", (...args) => output.push(args.join(" ")));
    const privateDetails = [before, after, "fixture-admin-sentinel", config.token_secret, "revenue_stream"];
    const readSource = (target) => JSON.parse(readFileSync(target, "utf8")).corpora.custom_api;
    let liveBindings;
    const upgradeOptions = {
      customApiKnownMoves: seal(),
      ...(sharingError && { platform: "win32" }),
      customApiDryRunOptions: {
        resolveAdminKey: () => "fixture-admin-sentinel",
        fetchImpl: async (_url, request) => {
          events.push("preview");
          assert.equal(JSON.parse(request.body).dry_run, true);
          if (outcome === "error") {
            return Response.json({ error: `${before} ${after} fixture-admin-sentinel` }, { status: 502 });
          }
          return Response.json({
            status: outcome === "all refused" ? "refused" : "completed",
            dry_run: outcome !== "wrong mode", saved: outcome === "wrong mode",
            source: outcome === "wrong source" ? "another-fixture" : config.source, endpoints: 1,
            refused_rows: ["refused rows", "all refused"].includes(outcome) ? 1 : 0,
            rows: { created: 1, updated: 0, unchanged: 0 }, documents: 1,
            endpoint_results: [{
              name: "sales", rows_received: 1, documents: 1, rows_refused: 0,
              rows_accepted: ["all refused", "empty feed"].includes(outcome) ? 0 : 1,
              ...(outcome === "redirect" && { endpoint_moves: [{ old_path: before, new_path: after }] }),
            }],
          });
        },
      },
      resolveAccount: async () => ({ id: "fixture-account" }),
      d1Query: async (_account, _database, sql) => {
        // Supply the complete typed writer reading used by the real cutover proof.
        if (/SELECT vector_drain_lease_owner/u.test(sql)) return { results: [{ owner: null, expires_at: null, in_flight: 0 }] };
        if (/SELECT has_documents/u.test(sql)) return { results: [{ has_documents: 0, had_documents: 0 }] };
        if (/sqlite_master/i.test(sql)) return { results: [{ name: "install_state" }] };
        if (/SELECT \* FROM install_state/i.test(sql)) return { results: [{ client_slug: "fixture", product_version: version, schema_version: 11 }] };
        if (/SELECT product_version/i.test(sql)) return { results: [{ product_version: version }] };
        return { results: [] };
      },
      cf: async (route) => route.endsWith("/settings") ? { bindings: liveBindings } : { bookmark: "fixture-bookmark" },
      saveUpgradeBookmark: () => null,
      readUpdateBacklog: async () => ({ pending: 0 }),
      waitForVectorDrainQuiescence: async () => {},
      cmdBootstrap: async () => ({
        complete: true, vector_ready: true, epoch: 0, total: 0, confirmed: 0, remaining: 0, rounds: 1,
      }),
      cmdDrain: async () => {},
      cmdMigrate: async () => {},
      cmdDeploy: async (target) => {
        const deployed = JSON.parse(readFileSync(target, "utf8"));
        events.push(deployed.corpora.custom_api);
        if (outcome === "first deploy error" && events.length === 1) {
          throw Object.assign(new Error("fixture first deployment failed"), { supportCode: LOCAL_FILE_LOCKED });
        }
        if (outcome === "upload error" && deployed.corpora.custom_api.base_url === after) {
          throw new Error(privateDetails.join(" "));
        }
        if (outcome !== "wrong binding" || deployed.corpora.custom_api.base_url === before) {
          liveBindings = workerBindings(deployed, deployed.infrastructure.cloudflare);
        }
      },
      cmdHealth: async () => {},
      cmdTest: async (_target, { onOwnerAcceptance }) => onOwnerAcceptance({
        passed: true,
        results: [],
        sources: [{ kind: "custom_api", name: config.source, state: "stale", redirect_address: after }],
      }),
      reconcileWorkerProviderSecrets: async () => {},
    };
    const options = {
      lifecycleLockHeld: true,
      discoverInstalledManifest: () => ({ path, source: "remembered" }),
      adoptCloudflareAuthProfile: async () => null,
      withCloudflareControl: async (work) => work(),
      cmdVerify: async () => ({ id: "fixture-account" }),
      dailyRefreshOptions: { platform: "linux", recoverySchedulerOptions: memoryRecoveryScheduler() },
      upgradeOptions,
    };
    if (outcome === "first deploy error") {
      await assert.rejects(cmdUpdate(path, options), {
        message: /fixture first deployment failed/,
        supportCode: LOCAL_FILE_LOCKED,
      });
      assert.deepEqual(readFileSync(path), originalBytes);
      return;
    }
    if (outcome === "upload error") {
      await assert.rejects(cmdUpdate(path, options), (error) => {
        assert.ok(!privateDetails.some((detail) => error.message.includes(detail)), "Update error exposed a feed detail");
        return true;
      });
      assert.deepEqual(readSource(path), config);
      return;
    }
    await cmdUpdate(path, options);
    const moved = { ...config, base_url: after, endpoints: [{ ...config.endpoints[0], row_key: newKey }] };
    const success = ["completed", "refused rows"].includes(outcome) || sharingError;
    if (sharingError) assert.equal(renameAttempts, 2);
    assert.deepEqual(events, success ? [config, moved, "preview"] : [config, moved, "preview", config]);
    assert.deepEqual(readSource(path), success ? moved : config);
    if (success) {
      const backups = readdirSync(directory).filter((name) => name.includes(".before-update-"));
      assert.equal(backups.length, 1);
      assert.deepEqual(readFileSync(join(directory, backups[0])), originalBytes);
    }
    const lines = output.flatMap((block) => block.split("\n")).filter((line) => line.includes("Your store"));
    const reasons = {
      "all refused": "the new feed had no readable rows",
      "empty feed": "the new feed had no readable rows",
      redirect: "the feed redirected again",
      "wrong binding": "the Worker settings could not be verified",
    };
    const warning = outcome === "refused rows" ? " The preview skipped 1 unreadable row." : "";
    assert.deepEqual(lines, [success
      ? `Your store dashboard's new address is now in your Brain.${warning}`
      : `Your store dashboard address was not moved because ${reasons[outcome] ?? "the new feed could not be previewed"}.`]);
    assert.ok(!output.some((line) => line.includes("Business data connection")));
    for (const privateText of privateDetails) {
      assert.ok(!output.some((line) => line.includes(privateText)), "Update output exposed a feed detail");
    }
    if (success) {
      events.length = 0;
      output.length = 0;
      await cmdUpdate(path, options);
      assert.deepEqual(events, [moved, moved, "preview"]);
      assert.deepEqual(readSource(path), moved);
      assert.equal(readdirSync(directory).filter((name) => name.includes(".before-update-")).length, 1);
      assert.ok(output.some((line) => line.includes("Your store dashboard was already using the new address.")));
      assert.ok(!output.some((line) => line.includes(after)), "Update output exposed a feed detail");
    }
  });
}
