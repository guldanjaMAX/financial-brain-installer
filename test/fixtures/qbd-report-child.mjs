import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cmdIngestLocal } from "../../brain.mjs";
import * as ingestRuntime from "../../ingest/run.mjs";

export const localReportOptions = {
  resolveBaseUrl: () => "https://fixture.invalid",
  resolveAdminKey: () => "fixture-admin-key",
  resolveAccount: () => assert.fail("unexpected account lookup"),
  reportBacklog: () => {},
  ingestLib: async () => ({
    ...ingestRuntime,
    walk: (path, options) => ingestRuntime.walk(path, { ...options, cloudMetadata: { platform: "linux" } }),
  }),
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.env.BRAIN_NO_WRANGLER_LOGIN, "1");
  const pending = new Map();
  let id = 0;
  process.on("message", (response) => {
    const complete = pending.get(response.id);
    pending.delete(response.id);
    complete(new Response(response.body, { status: response.status, headers: response.headers }));
  });
  globalThis.fetch = async (url, options) => {
    const { signal, ...init } = options;
    const requestId = ++id;
    return new Promise((complete) => {
      pending.set(requestId, complete);
      process.send({
        kind: "request", id: requestId, url: String(url),
        init: { ...init, headers: [...new Headers(init.headers)] },
      });
    });
  };
  const [manifestPath, path] = process.argv.slice(2);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const value = await cmdIngestLocal(manifest, manifestPath, { path }, localReportOptions);
  process.send({ kind: "result", value }, () => process.disconnect());
}
