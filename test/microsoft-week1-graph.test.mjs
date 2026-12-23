// Settled D1-D4: add-only retention, mailbox-local time, counted skips, and work accounts only.
import test from "node:test";
import assert from "node:assert/strict";
import { syncMicrosoftGraph } from "../connectors/microsoft-graph.mjs";
import { runProviderConnector, normalizeProviderResult } from "../connectors/provider-runtime.mjs";
import { parseProviderWithheldReason } from "../worker/src/lib/source-receipt.js";
import { handleMcp } from "../worker/src/lib/mcp-endpoint.js";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { assertOwnerEvidence } from "./helpers/owner-evidence-contract.mjs";

// Real provider hosts are required by the download allowlist. All fetches are scripted.
globalThis.fetch = async () => { throw new Error("UNSCRIPTED_NETWORK_BLOCKED"); };
const G = "https://graph.microsoft.com/v1.0";
const NOW = Date.parse("2026-11-17T12:00:00Z");
const json = value => Response.json(value);
const terminal = value => json({ value, "@odata.deltaLink": `${G}/terminal` });
const event = (id = "event") => ({ id, subject: "Synthetic meeting", originalStartTimeZone: "Pacific Standard Time",
  start: { dateTime: "2026-11-18T02:00:00.0000000", timeZone: "UTC" },
  end: { dateTime: "2026-11-18T03:00:00.0000000", timeZone: "UTC" } });
const mail = (id = "message") => ({ id, subject: "Synthetic mail", bodyPreview: "Synthetic invoice amount 1200 dollars.",
  receivedDateTime: "2026-11-18T04:00:00Z" });
const file = (id, name, size = 90) => ({ "@odata.type": "#microsoft.graph.fileAttachment", id, name, size,
  contentType: "text/plain", isInline: false });
const opts = { accessToken: "synthetic-access", now: () => NOW, ownerTimeZone: "America/Los_Angeles",
  includePersonalDrive: false, includeCalendar: false, mailFolderIds: [], driveIds: [], siteIds: [] };

test("OneDrive item lookup omits $select and reads the returned download URL", async () => {
  const calls = { delta: 0, item: 0, download: 0 };
  const downloadUrl = "https://synthetic.sharepoint.com/download";
  const content = "The synthetic delivery record contains twelve reviewed packages for December.";
  let itemUrl;
  const result = await syncMicrosoftGraph({ ...opts, driveIds: ["synthetic-drive"], fetchImpl: async value => {
    const url = new URL(value);
    if (url.pathname === "/v1.0/drives/synthetic-drive/root/delta") {
      calls.delta++;
      return terminal([{ id: "synthetic-item", name: "delivery.txt", size: Buffer.byteLength(content),
        file: { mimeType: "text/plain" } }]);
    }
    if (url.pathname === "/v1.0/drives/synthetic-drive/items/synthetic-item") {
      calls.item++;
      itemUrl = url;
      // Graph omits the annotation if it appears in an explicit projection.
      return json(url.searchParams.has("$select") ? { id: "synthetic-item" }
        : { id: "synthetic-item", "@microsoft.graph.downloadUrl": downloadUrl });
    }
    assert.equal(url.toString(), downloadUrl, "the returned annotation chooses the body request");
    calls.download++;
    return new Response(content, { headers: { "content-type": "text/plain" } });
  } }).catch(error => {
    assert.equal(calls.item, 1, "the real fallback item lookup was reached before any failure");
    assert.equal(itemUrl.searchParams.has("$select"), false, "item lookup must request the unprojected annotation");
    throw error;
  });
  assert.deepEqual(calls, { delta: 1, item: 1, download: 1 }, "real delta, lookup and body decisions were reached");
  assert.equal(itemUrl.searchParams.has("$select"), false);
  assert.equal(result.documents.length, 1);
  assert.equal(result.documents[0].content, content);
  assert.equal(result.documents[0].source_id, "drive:item:synthetic-drive:synthetic-item");
});

async function deliver(result, { stored = new Set(), now = NOW } = {}) {
  const calls = { sync: 0, saved: 0, reviews: 0, removes: 0, batches: 0 };
  const receipts = []; let state;
  const run = await runProviderConnector({ provider: "microsoft", source: "microsoft", now: () => new Date(now),
    resolveAccess: async () => ({ accessToken: "synthetic-access" }),
    sync: async () => { calls.sync++; return result; },
    saveState: async value => { calls.saved++; state = value; }, listStoredFamilies: async () => stored,
    sendBatch: async ({ docs }) => { calls.batches++; return { results: docs.map(doc => ({ source_id: doc.source_id, status: "created" })) }; },
    reviewRemovals: async () => { calls.reviews++; assert.fail("provider signals cannot request removal"); },
    removeDocuments: async () => { calls.removes++; assert.fail("provider signals cannot remove history"); },
    postReceipt: async (_base, _key, receipt) => receipts.push(receipt) });
  assert.equal(calls.sync, 1); assert.equal(calls.saved, 1);
  assert.equal(calls.reviews, 0); assert.equal(calls.removes, 0);
  return { run, calls, receipts, state };
}

test("Outlook ingests the attachment body of a message already in the mail delta", async t => {
  const subject = "Synthetic supplier shipment";
  const fileName = "synthetic-packing-list.txt";
  const content = "The synthetic packing list records cobalt latches for the December shipment.";
  const reads = { mail: 0, metadata: 0, bytes: 0 };
  const result = await syncMicrosoftGraph({ ...opts, mailFolderIds: ["inbox"], fetchImpl: async url => {
    const path = new URL(url).pathname;
    if (path === "/v1.0/me/mailFolders/inbox/messages/delta") {
      reads.mail++;
      return terminal([{ ...mail("synthetic-message"), subject, hasAttachments: true }]);
    }
    if (path === "/v1.0/me/messages/synthetic-message/attachments") {
      reads.metadata++;
      assert.equal(new URL(url).searchParams.get("$select")?.includes("contentBytes"), false);
      return json({ value: [file("synthetic-attachment", fileName, Buffer.byteLength(content))] });
    }
    if (path === "/v1.0/me/messages/synthetic-message/attachments/synthetic-attachment/$value") {
      reads.bytes++;
      return new Response(content);
    }
    assert.fail("unexpected synthetic Graph request");
  } });
  assert.equal(reads.mail, 1);
  assert.ok(result.documents.some(doc => doc.title === subject), "the existing local mail decision was reached");
  assert.deepEqual([reads.metadata, reads.bytes], [1, 1], "the in-scope message needs one attachment listing and body read");
  const attachment = result.documents.find(doc => doc.metadata?.attachment_id === "synthetic-attachment");
  assert.ok(attachment?.content.includes(content), "attachment body enters the common document pipeline");
  assert.ok(attachment.title.includes(subject) && attachment.title.includes(fileName));
  const delivered = await deliver(result);
  assert.equal(delivered.state.cursor.mail.inbox, `${G}/terminal`);

  const verifier = { supported: true, complete: true, evidence: [1], reason: "Directly supported by the packing list." };
  const draft = "The December shipment includes cobalt latches [1].";
  for (const claude of [false, true]) {
    const calls = [];
    const fixture = await createProductFixture({ env: {
      ...(claude ? { ANSWER_MODEL: "claude-opus-5-5", GATE_MODEL: "claude-sonnet-5-5", ANTHROPIC_API_KEY: "synthetic-model-fixture" } : {}),
      AI: { async run(model, input) {
        if (model.includes("bge-")) return { data: [[0.1, 0.2, 0.3]] };
        assert.equal(claude, false, "the Claude configuration uses its own mocked transport");
        const checking = input.messages[0].content.includes("verify a proposed answer");
        calls.push(checking ? "verify" : "draft");
        return { response: checking ? verifier : draft };
      } },
    } });
    t.after(fixture.close);
    const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
      assert.equal(claude, true);
      assert.equal(url, "https://api.anthropic.com/v1/messages");
      const request = JSON.parse(init.body);
      const checking = request.system.includes("verify a proposed answer");
      assert.equal(request.model, checking ? "claude-sonnet-5-5" : "claude-opus-5-5");
      calls.push(checking ? "verify" : "draft");
      return json({ content: [{ type: "text", text: checking ? JSON.stringify(verifier) : draft }] });
    });
    try {
      const headers = { "X-Admin-Key": fixture.env.ADMIN_KEY };
      const ingest = await fixture.post("/api/admin/brain/ingest/batch", { docs: result.documents }, headers);
      assert.equal(ingest.status, 200);
      assert.ok((await ingest.json()).results.some(row => row.source_id === attachment.source_id && row.status === "created"));
      fixture.env.VECTORIZE.query = async () => ({
        matches: fixture.rows("SELECT chunk_uid AS id FROM chunks WHERE doc_uid = ?", `microsoft:${attachment.source_id}`),
      });
      const question = "What kind of latches are in the December shipment?";
      const response = await fixture.post("/api/rag/think", { q: question }, headers);
      assert.equal(response.status, 200);
      const answer = await response.json();
      assert.ok(calls.includes("draft") && calls.includes("verify"), "the configured answer and verification ran");
      assert.match(answer.answer, /cobalt latches/);
      assert.ok(answer.citations?.some(cite => cite.title.includes(fileName) && cite.title.includes(subject)));
      const url = new URL("https://fixture.invalid/mcp");
      const mcp = await handleMcp({}, new Request(url, { method: "POST", body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask", arguments: { question } },
      }) }), url, { think: async () => answer, grant: { profile: "read-only" } });
      const reply = (await mcp.json()).result;
      assert.equal(reply.isError, undefined);
      const text = reply.content.map(part => part.text).join("\n");
      assert.match(text, /cobalt latches/);
      assert.ok(text.includes(fileName) && text.includes(subject));
      assertOwnerEvidence(text);
    } finally {
      fetchMock.mock.restore();
    }
  }
});

test("Outlook attachment skips stay visible while scoped updates preserve mail and attachment identities", async () => {
  const rows = [
    { ...mail("old"), receivedDateTime: "2026-11-16T04:00:00Z", hasAttachments: true },
    { id: "removed", "@removed": { reason: "deleted" } },
    mail("one"), // An installed mail delta link can omit the new projection field.
    { ...mail("two"), hasAttachments: true },
    { ...mail("plain"), hasAttachments: false },
  ];
  let revision = 0;
  const requests = [];
  const run = cursor => syncMicrosoftGraph({ ...opts, cursor, mailFolderIds: ["inbox"], mailStartAt: "2026-11-17T00:00:00.000Z",
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      requests.push(path);
      if (path === "/v1.0/terminal") return terminal(rows);
      assert.equal(init.redirect, "manual");
      const match = path.match(/^\/v1\.0\/me\/messages\/(one|two)\/attachments(?:\/([^/]+)\/\$value)?$/u);
      assert.ok(match, "requests are tied to live messages inside the configured cutover");
      const [, id, attachment] = match;
      if (!attachment) return json({ value: [
        file("shared", revision ? "updated.txt" : "packing.txt"),
        ...(id === "one" ? [] : [
          file("unsupported", "picture.gif"), file("large", "large.pdf", 8 * 1024 * 1024 + 1),
          file("oversize-body", "larger-than-declared.txt"),
          { ...file("reference", "linked.txt"), "@odata.type": "#microsoft.graph.referenceAttachment" },
        ]),
      ] });
      if (attachment === "oversize-body") return new Response(new Uint8Array(8 * 1024 * 1024 + 1));
      assert.equal(attachment, "shared", "unsupported and oversized metadata rule out body reads");
      return new Response(`The synthetic packing list records useful controls for revision ${revision}.`);
    },
  });
  const before = await run({ mail: { inbox: `${G}/terminal` } });
  assert.equal(before.documents.filter(doc => doc.metadata?.attachment_id).length, 2);
  assert.equal(requests.filter(path => path.endsWith("/$value")).length, 3);
  assert.deepEqual(before.skip_reasons, { unsupported_file_type: 2, file_too_large: 2 });
  assert.deepEqual(before.documents.find(doc => doc.source_id === "outlook:message:two").metadata.attachment_coverage,
    { skipped: 4, pending: false });
  assert.match(before.documents.find(doc => doc.source_id === "outlook:message:two").content, /4 Outlook attachment/);
  assert.deepEqual(before.deletions, []);
  const saved = await deliver(before);
  assert.equal(saved.state.cursor.mail.inbox, `${G}/terminal`);
  assert.equal(saved.receipts.at(-1).outcome_kind, "partial");
  assert.equal(parseProviderWithheldReason(saved.receipts.at(-1).refusal_reason, "microsoft", 4).count, 4);
  revision++;
  const after = await run(saved.state.cursor);
  const ids = result => result.documents.filter(doc => doc.metadata?.attachment_id).map(doc => doc.source_id);
  assert.equal(new Set(ids(before)).size, 2, "a repeated attachment ID under a different message creates its own document");
  assert.deepEqual(ids(after), ids(before), "attachment rename and body update preserve identity");
  assert.ok(after.documents.filter(doc => doc.metadata?.attachment_id).every(doc => doc.content.includes("revision 1")));
});

test("Outlook saves mail progress across bounded attachment pages and resumes only in the selected folder", async () => {
  const message = { ...mail("paged"), hasAttachments: true };
  const pageOne = Array.from({ length: 12 }, (_, index) => file(`part-${index}`, `part-${index}.txt`));
  const continued = `${G}/me/messages/paged/attachments?$skiptoken=next`;
  const reads = [];
  const fetchImpl = async url => {
    const { pathname, searchParams } = new URL(url);
    reads.push(pathname);
    if (pathname.endsWith("/messages/delta")) return terminal([message]);
    if (pathname.endsWith("/terminal")) return terminal([]);
    if (pathname.endsWith("/mailFolders/inbox/messages/paged")) return json(message);
    if (pathname.endsWith("/paged/attachments")) {
      return searchParams.has("$skiptoken")
        ? json({ value: [file("last", "last.txt")] })
        : json({ value: pageOne, "@odata.nextLink": continued });
    }
    assert.match(pathname, /^\/v1\.0\/me\/messages\/paged\/attachments\/(?:part-\d+|last)\/\$value$/u);
    return new Response("The synthetic equipment list contains a complete set of fasteners.");
  };
  const sync = cursor => syncMicrosoftGraph({ ...opts, cursor, mailFolderIds: ["inbox"], fetchImpl });
  const before = await sync(null);
  assert.equal(reads.filter(path => path.endsWith("/$value")).length, 12);
  assert.match(before.documents.find(doc => doc.source_id === "outlook:message:paged").content, /Outlook attachment reading is incomplete/);
  const saved = await deliver(before);
  assert.equal(saved.state.cursor.mail.inbox, `${G}/terminal`);
  assert.equal(saved.receipts.at(-1).outcome_kind, "partial");
  reads.length = 0;
  const after = await sync(saved.state.cursor);
  assert.deepEqual(reads, ["/v1.0/terminal", "/v1.0/me/mailFolders/inbox/messages/paged",
    "/v1.0/me/messages/paged/attachments", "/v1.0/me/messages/paged/attachments/last/$value"]);
  assert.equal(after.proposed_cursor.mail_attachments, undefined);
  assert.equal(after.coverage_incomplete, false);
  assert.ok(after.documents.some(doc => doc.metadata?.attachment_id === "last"));
  assert.doesNotMatch(after.documents.find(doc => doc.source_id === "outlook:message:paged").content, /incomplete/);

  let checkedFolder = false;
  const moved = await syncMicrosoftGraph({ ...opts, cursor: saved.state.cursor, mailFolderIds: ["inbox"],
    fetchImpl: async url => {
      const { pathname } = new URL(url);
      if (pathname.endsWith("/terminal")) return terminal([{ ...mail("later"), hasAttachments: false }]);
      assert.equal(pathname, "/v1.0/me/mailFolders/inbox/messages/paged", "a moved message cannot reach attachment reads");
      checkedFolder = true;
      return Response.json({}, { status: 404 });
    },
  });
  assert.equal(checkedFolder, true);
  assert.ok(moved.documents.some(doc => doc.source_id === "outlook:message:later"));
  assert.deepEqual(moved.deletions, []);
  assert.equal(moved.proposed_cursor.mail_attachments, undefined);
});

test("F1/F2: over-limit metadata is counted before download; readable control is delivered", async () => {
  let pages = 0; const downloads = [];
  const result = await syncMicrosoftGraph({ ...opts, driveIds: ["drive"], fetchImpl: async url => {
    if (String(url).includes("/root/delta")) { pages++; return terminal([
      { id: "large", name: "large.pdf", size: 8.1 * 1024 * 1024, file: { mimeType: "application/pdf" } },
      { id: "readable", name: "readable.txt", size: 7.9 * 1024 * 1024, file: { mimeType: "text/plain" },
        "@microsoft.graph.downloadUrl": "https://fixture.sharepoint.com/readable" } ]); }
    downloads.push(String(url)); assert.equal(String(url), "https://fixture.sharepoint.com/readable");
    return new Response("Synthetic readable document with a fully recorded invoice amount of 1200 dollars.");
  } });
  assert.equal(pages, 1); assert.equal(downloads.length, 1);
  assert.equal(result.documents.length, 1); assert.equal(result.skipped_count, 1);
  assert.deepEqual(result.skip_reasons, { file_too_large: 1 });
  const f = await deliver(result);
  assert.equal(f.run.cursor_advanced, true); assert.equal(f.run.refresh_succeeded, true);
  assert.equal(f.receipts.at(-1).docs_refused, 1); assert.equal(f.receipts.at(-1).complete_sweep, false);
  assert.equal(parseProviderWithheldReason(f.receipts.at(-1).refusal_reason, "microsoft", 1).count, 1);
});

test("F2: unsupported, scanned, encrypted and unreadable files skip with reasons and save the cursor", async () => {
  let pages = 0; let downloads = 0;
  const extensions = ["jpg", "zip", "mp4", "doc", "pdf", "docx"];
  const result = await syncMicrosoftGraph({ ...opts, driveIds: ["drive"], fetchImpl: async url => {
    if (String(url).includes("/root/delta")) { pages++; return terminal([
      ...extensions.map(ext => ({ id: ext, name: `synthetic.${ext}`, size: 12, file: { mimeType: "application/octet-stream" },
        "@microsoft.graph.downloadUrl": `https://fixture.sharepoint.com/${ext}` })),
      { id: "control", name: "control.txt", file: {}, "@microsoft.graph.downloadUrl": "https://fixture.sharepoint.com/control" } ]); }
    downloads++; return new Response(String(url).endsWith("/control")
      ? "Synthetic readable control with enough useful words to be indexed and checked."
      : new Uint8Array([1, 2, 3]));
  } });
  assert.equal(pages, 1); assert.ok(downloads > 0);
  assert.equal(result.skipped_count, extensions.length); assert.equal(result.documents.length, 1);
  assert.equal(Object.values(result.skip_reasons).reduce((a, b) => a + b, 0), extensions.length);
  const f = await deliver(result); assert.equal(f.run.cursor_advanced, true);
});

for (const reason of ["deleted", "changed", "not_found"]) {
  test(`M3/M4: Outlook ${reason} tombstone retains text, has qualified status and no removal review`, async () => {
    let calls = 0;
    const result = await syncMicrosoftGraph({ ...opts, mailFolderIds: ["inbox"], fetchImpl: async () => {
      calls++; return terminal([{ id: "prior", "@removed": { reason } }, mail()]);
    } });
    assert.equal(calls, 1); assert.deepEqual(result.deletions, []);
    assert.equal(result.authoritative_snapshot, false);
    const status = result.documents.find(doc => doc.metadata?.retained_source_id === "outlook:message:prior");
    assert.ok(status); assert.match(status.content, /deleted|moved/i); assert.doesNotMatch(status.content, /confirmed deleted/i);
    assert.ok(result.documents.some(doc => doc.source_id === "outlook:message:message"));
    const f = await deliver(result, { stored: new Set(["microsoft:outlook:message:prior"]) });
    assert.equal(f.run.removed, 0);
  });
}

test("M5/F3: last duplicate wins before shared identity validation", async () => {
  let calls = 0;
  const result = await syncMicrosoftGraph({ ...opts, mailFolderIds: ["inbox"], fetchImpl: async () => {
    calls++; return terminal([mail(), { ...mail(), subject: "Latest synthetic subject" }]);
  } });
  assert.equal(calls, 1); normalizeProviderResult("microsoft", result);
  assert.equal(result.documents.length, 1); assert.match(result.documents[0].title, /Latest/);
  await deliver(result);
});

test("F4: personal drive 404 keeps mail and calendar and names the file gap", async () => {
  const calls = [];
  const result = await syncMicrosoftGraph({ ...opts, includeCalendar: true, includePersonalDrive: true,
    mailFolderIds: ["inbox"], fetchImpl: async url => {
      calls.push(new URL(url).pathname);
      if (String(url).includes("/me/drive?")) return Response.json({ error: { code: "ResourceNotFound", message: "Synthetic drive unavailable" } }, { status: 404 });
      return terminal(String(url).includes("calendarView") ? [event()] : [mail()]);
    } });
  assert.equal(calls.length, 3); assert.equal(result.documents.length, 2);
  assert.ok(result.warnings.some(line => /MICROSOFT_DRIVE_UNAVAILABLE/.test(line)));
  const f = await deliver(result); assert.ok(f.state.cursor.mail.inbox); assert.ok(f.state.cursor.calendar.delta_link);
  assert.equal(f.receipts.at(-1).provider_check_complete, false, "missing file workload is not a complete provider check");
});

for (const [zone, expectedDate, expectedTime, expectedZone] of [
  ["Pacific Standard Time", "2026-11-17", "6:00 PM", "America/Los_Angeles"],
  ["US Mountain Standard Time", "2026-11-17", "7:00 PM", "America/Phoenix"],
  ["tzone://Microsoft/Custom", "2026-11-17", "6:00 PM", "America/Los_Angeles"],
  ["Customized Time Zone", "2026-11-17", "6:00 PM", "America/Los_Angeles"],
  ["India Standard Time", "2026-11-18", "7:30 AM", "Asia/Kolkata"],
]) {
  test(`C2/C3: timed event uses civil date and named zone (${zone})`, async () => {
    let calls = 0;
    const result = await syncMicrosoftGraph({ ...opts, ownerTimeZone: ["tzone://Microsoft/Custom", "Customized Time Zone"].includes(zone) ? opts.ownerTimeZone : null,
      includeCalendar: true, fetchImpl: async () => {
      calls++; return terminal([{ ...event(), originalStartTimeZone: zone }]);
    } });
    assert.equal(calls, 1); assert.equal(result.documents[0].occurred_at, expectedDate);
    assert.ok(result.documents[0].content.includes(expectedTime)); assert.ok(result.documents[0].content.includes(expectedZone));
  });
}

test("ADD-3: 8 pm Pacific mail keeps local civil date and named Received zone", async () => {
  let calls = 0;
  const result = await syncMicrosoftGraph({ ...opts, mailFolderIds: ["inbox"], fetchImpl: async () => { calls++; return terminal([mail()]); } });
  assert.equal(calls, 1); assert.equal(result.documents[0].occurred_at, "2026-11-17");
  assert.match(result.documents[0].content, /Received:.*2026-11-17.*20:00.*America\/Los_Angeles/);
});

test("C4: a movable clock crossing UTC midnight never reconciles window exits as removals", async () => {
  let clock = Date.parse("2026-11-17T23:55:00Z"); let fetches = 0;
  const sync = cursor => syncMicrosoftGraph({ ...opts, cursor, now: () => clock, includeCalendar: true,
    fetchImpl: async () => { fetches++; return terminal(fetches === 1 ? [event("aged")] : [event("control")]); } });
  const first = await sync(null); clock += 10 * 60 * 1000;
  const second = await sync(first.proposed_cursor);
  assert.equal(fetches, 3, "the event that left the window is looked up once; this answer does not say what became of it");
  assert.equal(second.documents.some(doc => /aged/.test(doc.source_id)), false); assert.ok(second.proposed_cursor.calendar.event_ids.includes("aged"));
  assert.notEqual(first.proposed_cursor.calendar.window_start, second.proposed_cursor.calendar.window_start);
  assert.deepEqual(second.deletions, []); assert.equal(second.authoritative_snapshot, false);
  await deliver(second, { stored: new Set(["microsoft:outlook:event:aged"]) });
});

test("C6: organizer cancellation is kept and clearly marked cancelled", async () => {
  let calls = 0;
  const result = await syncMicrosoftGraph({ ...opts, includeCalendar: true, fetchImpl: async () => {
    calls++; return terminal([{ ...event("cancelled"), isCancelled: true }, event("control")]);
  } });
  assert.equal(calls, 1); assert.deepEqual(result.deletions, []);
  const cancelled = result.documents.find(doc => doc.source_id === "outlook:event:cancelled");
  assert.ok(cancelled); assert.equal(cancelled.metadata.status, "cancelled"); assert.match(cancelled.content, /cancelled/i);
  await deliver(result);
});

test("F3/C6: sparse cancellation and tombstone keep prior text through separate status evidence", async () => {
  let calls = 0;
  const result = await syncMicrosoftGraph({ ...opts, includeCalendar: true, fetchImpl: async () => {
    calls++; return terminal([{ id: "cancelled", isCancelled: true }, { id: "removed", "@removed": { reason: "deleted" } }, event("control")]);
  } });
  assert.equal(calls, 1); assert.deepEqual(result.deletions, []);
  assert.ok(result.documents.some(doc => doc.metadata.retained_source_id === "outlook:event:cancelled" && /cancelled/i.test(doc.content)));
  assert.ok(result.documents.some(doc => doc.metadata.retained_source_id === "outlook:event:removed" && !/confirmed deleted/i.test(doc.content)));
  await deliver(result, { stored: new Set(["microsoft:outlook:event:cancelled", "microsoft:outlook:event:removed"]) });
});

test("M4/C6: restore after a reset supersedes retained removal and cancellation status", async () => {
  for (const workload of ["mail", "calendar"]) {
    const stored = new Map(); let calls = 0;
    const sync = rows => syncMicrosoftGraph({ ...opts, includeCalendar: workload === "calendar",
      mailFolderIds: workload === "mail" ? ["inbox"] : [], cursor: null,
      fetchImpl: async () => { calls++; return terminal(rows); } });
    const first = await sync([{ id: "restored", ...(workload === "mail" ? { "@removed": { reason: "deleted" } } : { isCancelled: true }) }]);
    const run = result => runProviderConnector({ provider: "microsoft", source: "microsoft", now: () => new Date(NOW),
      resolveAccess: async () => ({ accessToken: "synthetic-access" }), sync: async () => result,
      saveState() {}, listStoredFamilies: async () => new Set([...stored.keys()].map(id => `microsoft:${id}`)),
      sendBatch: async ({ docs }) => { docs.forEach(doc => stored.set(doc.source_id, doc));
        return { results: docs.map(doc => ({ source_id: doc.source_id, status: "updated" })) }; }, postReceipt() {} });
    await run(first);
    const original = `outlook:${workload === "mail" ? "message" : "event"}:restored`;
    assert.notEqual(stored.get(`status:${original}`).metadata.microsoft_status, "active");
    await run(await sync([workload === "mail" ? mail("restored") : event("restored")]));
    assert.equal(calls, 2, "the reset took a fresh provider baseline");
    assert.equal(stored.get(`status:${original}`).metadata.microsoft_status, "active", "old status must not survive a live restore");
    assert.ok(stored.has(original), "restored source text is retained too");
  }
});

for (const fileGap of ["skip", "missing-drive"]) {
  test(`F1/F4: known calendar deferral survives independent file ${fileGap}`, async () => {
    let fetches = 0;
    const result = await syncMicrosoftGraph({ ...opts, includeCalendar: true, includePersonalDrive: fileGap === "missing-drive",
      driveIds: fileGap === "skip" ? ["drive"] : [], cursor: { calendar: { event_ids: ["pending"], id_type: "immutable" } },
      fetchImpl: async url => {
        fetches++;
        if (String(url).includes("calendarView")) return terminal([{ id: "pending", subject: "Synthetic pending event", start: null }]);
        if (String(url).includes("/me/drive?")) return Response.json({}, { status: 404 });
        assert.match(String(url), /root\/delta/);
        return terminal([{ id: "too-large", name: "synthetic.pdf", size: 9 * 1024 * 1024, file: {} }]);
      } });
    assert.equal(fetches, 2); assert.equal(result.deferred_count, 1);
    const f = await deliver(result);
    assert.equal(f.run.cursor_advanced, true); assert.deepEqual(f.state.cursor.calendar.pending_event_ids.ids, ["pending"]);
    assert.equal(f.receipts.at(-1).provider_check_complete, fileGap === "skip");
  });
}

test("F1: missing size metadata still respects the streaming cap and saves a counted skip", async () => {
  let pages = 0; let downloads = 0;
  const result = await syncMicrosoftGraph({ ...opts, driveIds: ["drive"], fetchImpl: async url => {
    if (String(url).includes("/root/delta")) { pages++; return terminal([{ id: "stream", name: "synthetic.txt", file: {},
      "@microsoft.graph.downloadUrl": "https://fixture.sharepoint.com/stream" }]); }
    downloads++; return new Response(new Uint8Array(8 * 1024 * 1024 + 1));
  } });
  assert.equal(pages, 1); assert.equal(downloads, 1); assert.deepEqual(result.skip_reasons, { file_too_large: 1 });
  const f = await deliver(result); assert.equal(f.run.cursor_advanced, true); assert.equal(f.receipts.at(-1).docs_refused, 1);
});

test("F3: repeated drive items deliver only the last version", async () => {
  let pages = 0; const downloads = [];
  const item = version => ({ id: "repeated", name: "synthetic.txt", file: {},
    "@microsoft.graph.downloadUrl": `https://fixture.sharepoint.com/${version}` });
  const result = await syncMicrosoftGraph({ ...opts, driveIds: ["drive"], fetchImpl: async url => {
    if (String(url).includes("/root/delta")) { pages++; return json({ value: [item("first")], "@odata.nextLink": `${G}/drive-page-two` }); }
    if (String(url).endsWith("drive-page-two")) { pages++; return terminal([item("last")]); }
    downloads.push(String(url)); return new Response("Synthetic latest readable drive content with complete financial evidence.");
  } });
  assert.equal(pages, 2); assert.deepEqual(downloads, ["https://fixture.sharepoint.com/last"]);
  assert.equal(result.documents.length, 1); normalizeProviderResult("microsoft", result); await deliver(result);
});

for (const original of ["Pacific Standard Time", "tzone://Microsoft/Custom", "Customized Time Zone"]) {
  test(`C3/C10: all-day civil date uses a supported recovery zone (${original})`, async () => {
    const calls = [];
    const result = await syncMicrosoftGraph({ ...opts, includeCalendar: true, fetchImpl: async (url, init) => {
      calls.push({ path: new URL(url).pathname, prefer: init.headers.Prefer });
      const base = { id: "all-day", subject: "Synthetic all-day event", isAllDay: true, originalStartTimeZone: original };
      if (String(url).includes("calendarView")) return terminal([{ ...base,
        start: { dateTime: "2026-11-18T08:00:00", timeZone: "UTC" }, end: { dateTime: "2026-11-19T08:00:00", timeZone: "UTC" } }]);
      assert.match(init.headers.Prefer, /outlook.timezone="America\/Los_Angeles"/);
      assert.doesNotMatch(init.headers.Prefer, /tzone:|Customized/);
      return json({ ...base, start: { dateTime: "2026-11-18T00:00:00", timeZone: "America/Los_Angeles" },
        end: { dateTime: "2026-11-19T00:00:00", timeZone: "America/Los_Angeles" } });
    } });
    assert.equal(calls.length, 2); assert.equal(result.documents[0].occurred_at, "2026-11-18");
    assert.match(result.documents[0].content, /all day/); assert.deepEqual(result.deletions, []);
  });
}

test("C3: Phoenix has no DST while Pacific uses the offset at the event instant", async () => {
  let calls = 0;
  const result = await syncMicrosoftGraph({ ...opts, includeCalendar: true, fetchImpl: async () => {
    calls++; return terminal(["Pacific Standard Time", "US Mountain Standard Time"].map((zone, index) => ({ ...event(`summer-${index}`),
      originalStartTimeZone: zone, start: { dateTime: "2027-07-18T02:00:00", timeZone: "UTC" },
      end: { dateTime: "2027-07-18T03:00:00", timeZone: "UTC" } })));
  } });
  assert.equal(calls, 1); assert.equal(result.documents.length, 2);
  assert.ok(result.documents.every(doc => doc.occurred_at === "2027-07-17" && /7:00 PM/.test(doc.content)));
});

test("C2/C3: stored local time keeps the exact UTC offset for DST-fold ordering", async () => {
  let calls = 0;
  const result = await syncMicrosoftGraph({ ...opts, includeCalendar: true, fetchImpl: async () => {
    calls++; return terminal([event()]);
  } });
  assert.equal(calls, 1); assert.match(result.documents[0].metadata.start, /2026-11-17T18:00:00-08:00$/);
});

test("F2: real scan bytes and a scripted password-locked parser outcome are counted skips", async () => {
  const { scanPdf } = await import("./fixtures/scan-pdf.mjs");
  const { extractProviderFile } = await import("../connectors/provider-file.mjs");
  const { extractPdf } = await import("../ingest/formats.mjs");
  const { register } = await import("../ingest/extract.mjs");
  let lockedParserCalls = 0; let downloads = 0;
  // A real encrypted source is a field gate. Script its parser's documented
  // PasswordException at the existing extraction seam, keeping delivery real.
  register(".pdf", async (bytes, options) => {
    if (bytes.toString() !== "synthetic-locked-parser-input") return extractPdf(bytes, options);
    return extractPdf(bytes, options, { pdfPassImpl: async () => {
      lockedParserCalls++; throw Object.assign(new Error("Synthetic password required"), { name: "PasswordException" });
    } });
  }, "pdf", { binary: true });
  try {
    const bodies = { scan: scanPdf(), locked: Buffer.from("synthetic-locked-parser-input"),
      readable: Buffer.from("Synthetic invoice records the approved amount of 1200 dollars with complete readable evidence.") };
    const readableProbe = await extractProviderFile(bodies.readable, "readable.txt", { provider: "microsoft" });
    assert.ok(readableProbe.ok, JSON.stringify({ code: readableProbe.code, reason: readableProbe.reason }));
    const result = await syncMicrosoftGraph({ ...opts, driveIds: ["drive"], fetchImpl: async url => {
      if (String(url).includes("/root/delta")) return terminal(Object.keys(bodies).map(id => ({ id, name: `${id}.${id === "readable" ? "txt" : "pdf"}`, file: {},
        "@microsoft.graph.downloadUrl": `https://fixture.sharepoint.com/${id}` })));
      downloads++; return new Response(bodies[new URL(url).pathname.slice(1)]);
    } });
    assert.equal(downloads, 3); assert.equal(lockedParserCalls, 1);
    assert.equal(result.skipped_count, 2); assert.equal(result.documents.length, 1);
    assert.ok(result.documents[0].content.includes("1200")); await deliver(result);
  } finally { register(".pdf", extractPdf, "pdf", { binary: true }); }
});

test("F4 CLI: optional drive 404 prints the named gap and help link after saving Outlook progress", async t => {
  const { cmdIngestProvider } = await import("../brain.mjs");
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(homedir(), "drive-gap-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const keyPath = join(home, "fixture-admin-key"); writeFileSync(keyPath, ["synthetic", "admin", "proof"].join("-"), { mode: 0o600 });
  const manifestPath = join(home, "brain.manifest.json");
  const manifest = { client: { timezone: "America/Los_Angeles" }, brain: { domain: "brain.invalid" },
    operations: { admin_key_secret: keyPath }, corpora: { microsoft: { enabled: true, mail_folder_ids: ["inbox"] } } };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const lines = []; let saves = 0; let sent = 0; let providerCalls = 0;
  t.mock.method(console, "log", line => lines.push(String(line)));
  t.mock.method(console, "warn", line => lines.push(String(line)));
  const result = await cmdIngestProvider(manifest, manifestPath, { from: "microsoft" }, {
    withSourceIngestLock: async (_options, run) => run({ assertOwned() {} }),
    resolveAdminKey: () => readFileSync(keyPath, "utf8"), resolveBaseUrl: async () => "https://brain.invalid",
    oauth: { providerAccessToken: async () => ({ accessToken: "synthetic-access" }), loadProviderSyncState: () => ({}),
      saveProviderSyncState: () => { saves++; } },
    sync: options => syncMicrosoftGraph({ ...options, now: () => NOW }),
    fetchImpl: async url => {
      providerCalls++;
      if (String(url).includes("/me/drive?")) return Response.json({}, { status: 404 });
      return terminal(String(url).includes("calendarView") ? [event()] : [mail()]);
    },
    requestIngestBatch: async ({ docs }) => { sent += docs.length; return { results: docs.map(doc => ({ source_id: doc.source_id, status: "created" })) }; },
    listStoredSourceFamilies: async () => new Set(), postSourceReceipt() {},
  });
  assert.equal(providerCalls, 3); assert.equal(saves, 1); assert.equal(sent, 2); assert.equal(result.cursor_advanced, true);
  assert.match(lines.join("\n"), /MICROSOFT_DRIVE_UNAVAILABLE/);
  assert.match(lines.join("\n"), /\/help\/MICROSOFT_DRIVE_UNAVAILABLE/);
  assert.doesNotMatch(lines.join("\n"), /0 item\(s\) withheld by design/);
});


test("D2: calendar display uses the mailbox zone when the event origin differs", async () => {
  let calls = 0;
  const result = await syncMicrosoftGraph({ ...opts, ownerTimeZone: "America/Phoenix", includeCalendar: true,
    fetchImpl: async () => { calls++; return terminal([event()]); } });
  assert.equal(calls, 1); assert.equal(result.documents[0].occurred_at, "2026-11-17");
  assert.match(result.documents[0].content, /7:00 PM/); assert.match(result.documents[0].content, /America\/Phoenix/);
  assert.match(result.documents[0].metadata.start, /19:00:00-07:00$/);
});

test("A7/D1: a replacement binding cannot overwrite old mail, event, file or status identities", async () => {
  const id = "c".repeat(32);
  const connection = { provider_metadata: { microsoft_account_fingerprint: "d".repeat(64) },
    microsoft_binding: { schema_version: 1, active_binding_id: id, bindings: {
      legacy: { state: "replaced", replaced_by: id, sync_states: {} },
      [id]: { state: "active", account_fingerprint: "d".repeat(64) } } } };
  let pages = 0;
  const result = await syncMicrosoftGraph({ ...opts, connection, includeCalendar: true, mailFolderIds: ["inbox"], driveIds: ["drive"],
    fetchImpl: async url => { pages++;
      if (String(url).includes("calendarView")) return terminal([event(), { id: "prior", isCancelled: true }]);
      if (String(url).includes("/messages/")) return terminal([mail(), { id: "prior", "@removed": { reason: "deleted" } }]);
      if (String(url).includes("/root/delta")) return terminal([{ id: "file", name: "synthetic.txt", file: {},
        "@microsoft.graph.downloadUrl": "https://fixture.sharepoint.com/control" }]);
      return new Response("Synthetic retained document with a recorded amount of 1200 dollars.");
    } });
  assert.equal(pages, 4); assert.deepEqual(result.deletions, []); assert.equal(result.authoritative_snapshot, false);
  const scoped = value => value.replace(/^(outlook:(?:event|message):|drive:item:)/, `$1binding:${id}:`);
  for (const raw of ["outlook:event:event", "outlook:message:message", "drive:item:drive:file"]) {
    assert.ok(result.documents.some(doc => doc.source_id === scoped(raw)), `new binding namespaces ${raw}`);
    assert.ok(!result.documents.some(doc => doc.source_id === raw));
  }
  for (const status of result.documents.filter(doc => doc.metadata?.workload === "retained_status")) {
    assert.equal(status.source_id, `status:${status.metadata.retained_source_id}`);
    assert.match(status.metadata.retained_source_id, new RegExp(`:binding:${id}:`));
  }
  const { provenanceReceiptValidationError } = await import("../worker/src/lib/provenance-receipt.js");
  for (const doc of [...result.documents, ...result.status_updates]) {
    assert.equal(provenanceReceiptValidationError(doc), null);
    assert.deepEqual(doc.metadata.provenance_receipt.root_ids, [`microsoft:${doc.source_id}`], "the namespace also binds provenance");
  }
  normalizeProviderResult("microsoft", result);
  await deliver(result, { stored: new Set(["microsoft:outlook:event:event", "microsoft:outlook:message:message", "microsoft:drive:item:drive:file"]) });
});
