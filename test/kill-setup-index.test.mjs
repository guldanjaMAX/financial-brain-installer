// Setup stopped after Cloudflare made the search index and before the setup
// file named it. Starting setup again must use that index, not refuse it.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { creationFixture } from "./helpers/setup-creation-fixture.mjs";
import { freshVectorizeIndexName } from "../operations/vectorize-index-name.mjs";

const scratch = mkdtempSync(join(tmpdir(), "setup-index-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const DATABASE = "11111111-2222-4333-8444-555555555555", OTHER = "99999999-2222-4333-8444-555555555555";
let sequence = 0;
function fixture(state = {}, cloudflare = {}) {
  const manifest = join(scratch, `manifest-${++sequence}.json`), provider = join(scratch, `provider-${sequence}.json`);
  writeFileSync(manifest, JSON.stringify({ client: { slug: "synthetic", display_name: "Synthetic" },
    brain: { worker_name: "synthetic-brain", domain: "synthetic.example.invalid" },
    infrastructure: { cloudflare: { account_id: "a".repeat(32), d1_database_name: "synthetic-brain", storage: "d1", ...cloudflare } } }));
  writeFileSync(provider, JSON.stringify({ created: [], metadata: [], databaseId: DATABASE, ...state }));
  return { manifest, provider };
}
const saved = f => JSON.parse(readFileSync(f.manifest, "utf8")).infrastructure.cloudflare;
const creates = r => r.calls.filter(call => call.method === "POST" && call.path.endsWith("/vectorize/v2/indexes"));

test("setup continues with its own index after a stop before the name was saved", async () => {
  const f = fixture(), own = freshVectorizeIndexName("synthetic", DATABASE);
  await assert.rejects(creationFixture(f.manifest, f.provider, { fault: "create-timeout-committed" }), error => {
    assert.equal(creates(error.fixture).length, 1, "the index was made");
    return error.code === "CREATE_REPLY_LOST";
  });
  assert.equal(saved(f).vectorize_index, undefined, "the setup file does not name it yet");
  const again = await creationFixture(f.manifest, f.provider);
  assert.equal(creates(again).length, 0, "no second index");
  assert.equal(saved(f).vectorize_index, own);
  assert.equal(again.calls.filter(call => call.path.endsWith("/metadata_index/create")).length, 6, "its search filters are made as well");
  assert.deepEqual(again.state.created, ["d1", "vectorize"]);
});

test("an index with only the Brain's plain name is still refused", async () => {
  const f = fixture({ database: true, index: true, indexName: "synthetic-brain", created: ["d1", "vectorize"] }, { d1_database_id: DATABASE });
  await assert.rejects(creationFixture(f.manifest, f.provider), /manifest did not name it/u);
  assert.equal(saved(f).vectorize_index, undefined);
});

test("an index made for another database is never taken", async () => {
  const f = fixture({ database: true, index: true, indexName: freshVectorizeIndexName("synthetic", OTHER), created: ["d1", "vectorize"] }, { d1_database_id: DATABASE });
  // The fixture allows one index only, so reaching the create call is the proof.
  await assert.rejects(creationFixture(f.manifest, f.provider), /no duplicate index creation/u);
  assert.equal(saved(f).vectorize_index, undefined);
});
