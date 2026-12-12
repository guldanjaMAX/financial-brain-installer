import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import child from "node:child_process";
import { createProductFixture } from "../../worker/test/product-contract-fixture.mjs";

// Exercise the distribution entry point against a private in-memory Worker.
// Native scheduler probes are unavailable, so the CLI must say so.
for (const method of ["execFile", "execFileSync", "spawn", "spawnSync", "exec", "execSync"]) {
  const original = child[method];
  child[method] = function (command, args, ...rest) {
    if (/schtasks|scheduledtask|launchctl|systemctl|crontab|keychain/i.test([command, ...(Array.isArray(args) ? args : [])].join(" "))) {
      throw new Error("native service unavailable in fixture");
    }
    return original.call(this, command, args, ...rest);
  };
}
syncBuiltinESMExports();
const fixture = await createProductFixture();
fixture.env.INGEST_VERSION = {id:"synthetic"};
fixture.raw("INSERT INTO source_original_id_key_state VALUES ('primary',lower(hex(randomblob(32))))");
fixture.raw("UPDATE document_family_index_state SET complete=1 WHERE id=1");
process.env.ADMIN_KEY = fixture.env.ADMIN_KEY;
globalThis.fetch = async (input, options) => {
  const request = new Request(input, options);
  assert.equal(new URL(request.url).hostname, "brain.invalid");
  return fixture.worker.fetch(request, fixture.env, {waitUntil(){}});
};
process.on("exit", () => fixture.close());
