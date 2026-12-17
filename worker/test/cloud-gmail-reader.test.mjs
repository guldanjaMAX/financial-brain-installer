import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { toEnvelope } from "../../connectors/gmail.mjs";
import { listChanges, readMessage } from "../src/lib/cloud-gmail-reader.js";

const accessToken = randomBytes(24).toString("hex");
const origin = "https://gmail.googleapis.com";
const body = "A synthetic message with enough readable words to pass desktop extraction.";
const id = "abc123";
const headers = [{ name: "Subject", value: "Synthetic follow-up" }];
const plain = {
  mimeType: "text/plain",
  body: { data: Buffer.from(body).toString("base64url") },
};
const attachment = {
  mimeType: "application/octet-stream",
  filename: "fixture.bin",
  body: { attachmentId: "fixture-attachment", size: 42 },
};
const message = (payload = { ...plain, headers }) => ({
  id, threadId: "thread1", labelIds: ["INBOX"], internalDate: "1767225600000", payload,
});
const json = (value) => Response.json(value);

function fixture(...responses) {
  const requests = [];
  return {
    requests,
    deps: {
      accessToken,
      transport: async (url, options) => {
        requests.push({ url: new URL(url), options });
        const response = responses.shift();
        return response ?? new Response(null, { status: 503 });
      },
    },
  };
}

async function desktopText(subject, content, type = "text/plain", sourceName) {
  const raw = Buffer.from([
    ...(subject ? ["Subject: " + subject] : []),
    "Content-Type: " + type, "", content,
  ].join("\r\n")).toString("base64url");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls++;
    assert.equal(new URL(url).origin, origin);
    assert.equal(new URL(url).searchParams.get("format"), "raw");
    return json({ raw, labelIds: ["INBOX"], internalDate: "1767225600000" });
  };
  try {
    const { envelope } = await toEnvelope(async () => accessToken, id, { sourceName });
    assert.equal(calls, 1);
    assert.ok(envelope);
    return envelope;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("1 and 2: identity and plain-text hash match the desktop loader", async () => {
  for (const subject of [headers[0].value, null]) {
    const input = message(subject ? undefined : plain);
    const { deps, requests } = fixture(json(input));
    const result = await readMessage(id, deps);
    const desktop = await desktopText(subject, body);
    assert.equal(requests.length, 1);
    assert.equal(result.outcome, "ok");
    assert.equal(result.envelope.source_type, desktop.source_type);
    assert.equal(result.envelope.source_id, desktop.source_id);
    assert.equal(result.envelope.content, desktop.content);
    assert.equal(result.envelope.content_hash, createHash("sha256").update(desktop.content).digest("hex"));
    assert.equal(JSON.stringify(result).includes(accessToken), false);
    assert.equal(result.envelope.occurred_at, desktop.occurred_at);
  }
});

test("3: the initial Worker message read returns structured metadata before the bounded child pass", async () => {
  const { deps, requests } = fixture(json(message({ headers, parts: [plain, attachment] })));
  await readMessage(id, deps);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.pathname, "/gmail/v1/users/me/messages/" + id);
  assert.equal(requests[0].url.searchParams.get("format"), "full");
  assert.equal(requests[0].options.method, "GET");
  assert.equal(new Headers(requests[0].options.headers).has("Authorization"), true);
});

test("4: attachments are visible as an omission with metadata", async () => {
  const { deps, requests } = fixture(json(message({ headers, parts: [plain, attachment] })));
  const { envelope } = await readMessage(id, deps);
  assert.equal(requests.length, 1);
  const desktop = await desktopText(headers[0].value, [
    "--fixture", "Content-Type: text/plain", "", body,
    "--fixture", "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="fixture.bin"', "", "synthetic", "--fixture--",
  ].join("\r\n"), 'multipart/mixed; boundary="fixture"');
  assert.equal(envelope.source_type + ":" + envelope.source_id, desktop.source_type + ":" + desktop.source_id);
  assert.equal(envelope.partial_flags.attachments_omitted, true);
  assert.equal(envelope.partial_flags.attachments_omitted_count, 1);
  assert.deepEqual(envelope.metadata.attachments, [{ name: "fixture.bin", type: attachment.mimeType, size: 42 }]);
});

const historyPage = {
  historyId: "200",
  history: [{ messagesAdded: [{ message: { id } }] }],
};
const continuation = { ...historyPage, nextPageToken: "second" };
const list = (deps) => listChanges({ cursor: "100", pageSize: 2 }, deps);

test("5: a later failure withholds the cursor and a complete window advances it", async () => {
  const failed = fixture(json(continuation), new Response(null, { status: 503 }));
  const failure = await list(failed.deps);
  assert.equal(failed.requests.length, 2);
  assert.equal(failed.requests[1].url.searchParams.get("pageToken"), "second");
  assert.equal(failure.code, "Retryable");
  assert.equal(Object.hasOwn(failure, "nextCursor"), false);

  const complete = fixture(json(continuation), json(historyPage));
  assert.deepEqual(await list(complete.deps), { messageIds: [id], nextCursor: "200" });
  assert.equal(complete.requests.length, 2);
  assert.equal(complete.requests[0].url.searchParams.get("startHistoryId"), "100");
  assert.equal(complete.requests[0].url.searchParams.get("maxResults"), "2");
});

test("6: expired cursor is distinct from a complete empty page", async () => {
  const expired = fixture(new Response(null, { status: 404 }));
  assert.equal((await list(expired.deps)).code, "CursorExpired");
  assert.equal(expired.requests.length, 1);
  const empty = fixture(json({ historyId: "200" }));
  assert.deepEqual(await list(empty.deps), { messageIds: [], nextCursor: "200" });
});

test("7: redirects are refused before any request to the destination", async () => {
  const { deps, requests } = fixture(Response.redirect("https://redirect.invalid/", 302));
  const result = await readMessage(id, deps);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.origin, origin);
  assert.equal(requests[0].options.redirect, "manual");
  assert.deepEqual(result, { code: "Permanent", reason: "redirect" });
});

test("8: auth and quota errors expose only typed fields", async () => {
  for (const [status, expected] of [
    [429, { code: "RateLimited", retryAfter: "7" }],
    [401, { code: "TokenExpired" }],
  ]) {
    const { deps, requests } = fixture(new Response(accessToken, { status, headers: { "Retry-After": "7" } }));
    assert.deepEqual(await readMessage(id, deps), expected);
    assert.equal(requests.length, 1);
  }
});

test("9: streamed responses exceeding the byte cap are refused", async () => {
  let pulls = 0;
  const { deps, requests } = fixture(new Response(new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(3 * 1024 * 1024));
      if (pulls === 3) controller.close();
    },
  })));
  assert.deepEqual(await readMessage(id, deps), { code: "Permanent", reason: "response_too_large" });
  assert.equal(requests.length, 1);
  assert.equal(pulls, 3);
});

test("10: Worker reader contains no database access or store import", async () => {
  const source = await readFile(new URL("../src/lib/cloud-gmail-reader.js", import.meta.url), "utf8");
  assert.ok(source.length > 0);
  assert.doesNotMatch(source, /\.DB\b|(?:from\s+|import\s*\(\s*)["'][^"']*\/store(?:-d1)?\.js/);
});

test("HTML fallback, missing body and provider removal", async () => {
  const html = { mimeType: "text/html", body: { data: Buffer.from("<p>One &amp; two</p><script>hidden</script>").toString("base64url") } };
  const input = fixture(
    json(message({ headers, parts: [html] })),
    json(message({ headers, parts: [attachment] })),
    json({ ...message(), labelIds: ["TRASH"] }),
    new Response(null, { status: 404 }),
  );
  const { envelope } = await readMessage(id, input.deps);
  const desktop = await desktopText(headers[0].value, "<p>One &amp; two</p><script>hidden</script>", "text/html");
  assert.equal(envelope.source_type + ":" + envelope.source_id, desktop.source_type + ":" + desktop.source_id);
  assert.match(envelope.content, /One & two$/);
  const onlyAttachment=await readMessage(id,input.deps);
  assert.equal(onlyAttachment.outcome,'ok');
  assert.equal(onlyAttachment.envelope.metadata.gmail_attachment_manifest.length,1,'attachment-only mail retains its explicit pending plan');
  assert.equal(onlyAttachment.envelope.partial_flags.attachments_omitted,true);
  assert.equal((await readMessage(id, input.deps)).outcome, "removed");
  assert.equal((await readMessage(id, input.deps)).outcome, "removed");
  assert.equal(input.requests.length, 4);
});

test("invalid or repeated continuation cannot advance a cursor", async () => {
  for (const page of [continuation, { ...historyPage, nextPageToken: "" }, { historyId: "200", history: [{}] }]) {
    const input = fixture(json(continuation), json(page));
    const result = await list(input.deps);
    assert.equal(input.requests.length, 2);
    assert.equal(Object.hasOwn(result, "nextCursor"), false);
    assert.ok(result.code);
  }
});
test("the deadline covers a stalled response stream", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let requestSignal;
  let pulls = 0;
  const pending = readMessage(id, {
    accessToken,
    async transport(_url, { signal }) {
      requestSignal = signal;
      return new Response(new ReadableStream({
        pull() {
          pulls++;
          return new Promise(() => {});
        },
      }));
    },
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(pulls, 1);
  assert.equal(requestSignal.aborted, false);
  t.mock.timers.tick(15_000);
  assert.deepEqual(await pending, { code: "Retryable", reason: "timeout" });
  assert.equal(requestSignal.aborted, true);
});

test("an attachment-only message describes its pending attachment reading", async () => {
  const input = fixture(json(message({ headers, parts: [attachment] })));
  const result = await readMessage(id, input.deps);
  assert.equal(input.requests.length, 1);
  assert.equal(result.outcome, "ok");
  assert.equal(result.envelope.partial_flags.attachments_omitted_count, 1);
  assert.deepEqual(result.envelope.metadata.attachments, [{ name: "fixture.bin", type: attachment.mimeType, size: 42 }]);
  assert.equal(result.envelope.metadata.gmail_attachment_manifest[0].attachmentId,'fixture-attachment');
  assert.doesNotMatch(result.envelope.content,/1234\.56/);
});

test("history includes IDs from deletions and label changes", async () => {
  const input = fixture(json({
    historyId: "200",
    history: [{
      messagesDeleted: [{ message: { id: "removed" } }],
      labelsAdded: [{ message: { id: "relabeled" } }],
      labelsRemoved: [{ message: { id: "relabeled" } }],
    }],
  }));
  assert.deepEqual(await list(input.deps), { messageIds: ["removed", "relabeled"], nextCursor: "200" });
  assert.equal(input.requests.length, 1);
});
test("the runner can bind the reader to its existing desktop source", async () => {
  const input = fixture(json(message()), new Response(null, { status: 404 }));
  const deps = { ...input.deps, sourceName: "gmail" };
  const { envelope } = await readMessage(id, deps);
  const desktop = await desktopText(headers[0].value, body, "text/plain", deps.sourceName);
  assert.equal(input.requests.length, 1);
  assert.equal(envelope.source_type + ":" + envelope.source_id, desktop.source_type + ":" + desktop.source_id);
  const removed = await readMessage(id, deps);
  assert.equal(input.requests.length, 2);
  assert.equal(removed.source_type + ":" + removed.source_id, "gmail:" + id);
});

test("continuation auth, rate-limit and parse failures never expose a cursor", async () => {
  const complete = fixture(json(continuation), json(historyPage));
  assert.deepEqual(await list(complete.deps), { messageIds: [id], nextCursor: "200" });
  assert.equal(complete.requests.length, 2);
  for (const [response, code] of [
    [new Response(null, { status: 401 }), "TokenExpired"],
    [new Response(null, { status: 429, headers: { "Retry-After": "7" } }), "RateLimited"],
    [new Response("{", { status: 200 }), "Retryable"],
  ]) {
    const input = fixture(json(continuation), response);
    const result = await list(input.deps);
    assert.equal(input.requests.length, 2);
    assert.equal(input.requests[1].url.searchParams.get("pageToken"), "second");
    assert.equal(result.code, code);
    assert.equal(Object.hasOwn(result, "nextCursor"), false);
    assert.equal(Object.hasOwn(result, "messageIds"), false);
  }
});
