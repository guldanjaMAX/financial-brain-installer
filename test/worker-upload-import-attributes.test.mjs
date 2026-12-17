import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cmdDeploy } from "../brain.mjs";

const workerRoot = fileURLToPath(new URL("../worker/src/", import.meta.url));
// Stop at the first comment terminator. Letting a block span later comments
// makes the scan exponential on the vendored spreadsheet module.
const trivia = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n]*(?=[\r\n]|$))*`;
// A static import or re-export puts its attribute clause after a quoted specifier.
const importAttributes = new RegExp(String.raw`["']${trivia}(?:with|assert)${trivia}\{`, "u");

test("import attributes are detected across complete comments", () => {
  assert.ok(importAttributes.test('"./data" /* first */ /* second */ with /* format */ {'));
  assert.ok(importAttributes.test("'./data' // next line\n assert {"));
  assert.ok(!importAttributes.test('"./data" // with {'));
  assert.ok(!importAttributes.test('"./data" /* first */ code /* second */ with {'));
});

test("Worker source modules have no import attributes", () => {
  const offenders = readdirSync(workerRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.[cm]?js$/u.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => importAttributes.test(readFileSync(path, "utf8")))
    .map(path => relative(workerRoot, path).split(sep).join("/"));
  assert.deepEqual(offenders, []);
});

test("the CLI Worker upload has no import attributes", async (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "brain-worker-upload-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const manifestPath = join(sandbox, "brain.manifest.json");
  writeFileSync(manifestPath, JSON.stringify({
    client: { slug: "fixture" },
    brain: { worker_name: "fixture-brain", domain: "fixture.example.invalid" },
    infrastructure: { cloudflare: { storage: "d1", d1_database_id: "fixture-db", vectorize_index: "fixture-index" } },
  }));

  const priorToken = process.env.CLOUDFLARE_API_TOKEN;
  process.env.CLOUDFLARE_API_TOKEN = "fixture-token";
  t.after(() => {
    if (priorToken === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = priorToken;
  });

  const uploads = [];
  const success = result => Response.json({ success: true, result });
  const script = "/client/v4/accounts/fixture-account/workers/scripts/fixture-brain";
  t.mock.method(globalThis, "fetch", async (url, { method, body }) => {
    const path = new URL(url).pathname;
    if (method === "GET" && path === "/client/v4/accounts") {
      return success([{ id: "fixture-account", name: "Fixture" }]);
    }
    if (method === "PUT" && path === script) {
      uploads.push(body);
      return success({});
    }
    if (method === "POST" && path === `${script}/subdomain`) return success({ enabled: true });
    if (method === "GET" && path === `${script}/schedules`) return success([{ cron: "* * * * *" }]);
    assert.fail(`Unexpected offline deploy request ${method} ${path}`);
  });

  await cmdDeploy(manifestPath, { nextSteps: false, pauseVectorDrainForUpgrade: true });
  assert.equal(uploads.length, 1);
  const [upload] = uploads;
  assert.ok(upload instanceof FormData);
  const { main_module: mainModule } = JSON.parse(await upload.get("metadata").text());
  const modules = [...upload].filter(([name]) => name !== "metadata");
  const names = modules.map(([name]) => name);
  assert.ok(names.includes(mainModule));
  assert.ok(names.includes("lib/help-provider-diagnostics.js"));

  const offenders = [];
  for (const [name, part] of modules) {
    assert.equal(part.type, "application/javascript+module", name);
    if (importAttributes.test(await part.text())) offenders.push(name);
  }
  assert.deepEqual(offenders, []);
});
