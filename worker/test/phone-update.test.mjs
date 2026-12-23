// "Update my Brain" typed on a phone. The connection cannot install a version,
// and nothing said so: the answer was that a source is up to date.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createProductFixture } from "./product-contract-fixture.mjs";

async function phone(t) {
  t.mock.method(globalThis, "fetch", async () => { throw new Error("network forbidden"); });
  const f = await createProductFixture();
  t.after(() => f.close());
  const callback = "https://assistant.invalid/callback", verifier = "s".repeat(64);
  const client = await (await f.post("/oauth/register", { client_name: "Made-up phone", redirect_uris: [callback] })).json();
  const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: callback, response_type: "code", scope: "librarian",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  await f.worker.fetch(new Request("https://brain.invalid/oauth/authorize?" + params), f.env, { waitUntil() {} });
  const approval = await (await f.post("/oauth/authorize/decision?" + params, { save_notes: false }, await f.ownerHeaders())).json();
  const code = new URL(approval.redirect).searchParams.get("code");
  const { access_token: token } = await (await f.post("/oauth/token", { grant_type: "authorization_code", client_id: client.client_id,
    redirect_uri: callback, code_verifier: verifier, code })).json();
  return async (method, args) => (await (await f.post("/mcp", { jsonrpc: "2.0", id: 1, method, params: args },
    { Authorization: "Bearer " + token })).json()).result;
}

test("the phone answer says where updating happens and claims nothing was updated", async t => {
  const call = await phone(t);
  const said = (await call("tools/call", { name: "ask", arguments: { question: "Update my Brain" } })).content[0].text;
  assert.match(said, /not done here/);
  assert.match(said, /computer your Brain was set up on/);
  assert.doesNotMatch(said, /up to date/);
});

test("the connection tells the assistant the same", async t => {
  const call = await phone(t);
  const { instructions } = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "made-up", version: "1" } });
  assert.match(instructions, /updating the Brain needs the computer it was set up on/);
  const { tools } = await call("tools/list", {});
  assert.equal(tools.some(tool => /update|upgrade/i.test(tool.name)), false, "the words must match what the connection can do");
});

test("only the whole request is read as an update of the program", async () => {
  const { brainUpdateAnswer } = await import("../src/lib/brain-update-guidance.js");
  for (const yes of ["Update my Brain", "please upgrade my brain!", "Can you update our financial brain to the latest version?", "update my brain now"]) {
    assert.ok(brainUpdateAnswer(yes), yes);
  }
  for (const no of ["Update my brain with this note: the van is due in May", "is my brain up to date", "update my brainstorm list",
    "what did we update in the brain", "update the rent in my brain"]) assert.equal(brainUpdateAnswer(no), null, no);
});
