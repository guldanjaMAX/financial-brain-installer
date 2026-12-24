import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { toEnvelope, GMAIL_EXTRACTION_POLICY_VERSION } from "../connectors/gmail.mjs";
import { credentialRefusalOf } from "../brain.mjs";
import { ownerSourceRows } from "../operations/owner-checklist.mjs";
import { freshnessReport, sourceInventory } from "../worker/src/lib/store-d1.js";
import { createProductFixture } from "../worker/test/product-contract-fixture.mjs";
import { dailyFixture, fixture, storeReadableGmail } from "./helpers/gmail-batch-fixture.mjs";

const badId = "synthetic-bad-message";
const hash = createHash("sha256").update(badId).digest("hex");
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const raw = text => Buffer.from(text).toString("base64url");
const healthy = raw("Subject: Synthetic mail\r\n\r\nOrdinary synthetic correspondence for the next Gmail refresh.");
const brokenAttachment = raw([
  "Subject: Synthetic mail", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="fixture"', "",
  "--fixture", "Content-Type: text/plain", "", "Ordinary invented body for the Gmail attachment test.",
  "--fixture", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="synthetic.pdf"',
  "Content-Transfer-Encoding: base64", "", "%%%%", "--fixture--", "",
].join("\r\n"));

// Reuse the year-end probe's invented 1099 and exact MIME bytes. The body and
// filename contain no amount; only opening the attached PDF can recover it.
const yearend = name => readFileSync(new URL(`./fixtures/yearend/${name}`, import.meta.url));
function pdfMail(parts) {
  return raw([
    "Subject: Synthetic attachment probe", "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="yearend"', "",
    "--yearend", "Content-Type: text/plain", "", "Synthetic message body remains available when a PDF cannot be read.",
    ...parts.flatMap(([name, bytes, mime = "application/pdf"]) => [
      "--yearend", `Content-Type: ${mime}`, `Content-Disposition: attachment; filename="${name}"`,
      "Content-Transfer-Encoding: base64", "", bytes.toString("base64"),
    ]), "--yearend--", "",
  ].join("\r\n"));
}

test("Gmail stores the year-end native 1099 as a verified child of its delivery message", () => fixture(async f => {
  assert.equal(GMAIL_EXTRACTION_POLICY_VERSION, 2, "previous filename-only receipts must be reconsidered");
  f.ids = ["yearend-notice"];
  nativeBodies(f, () => { throw new Error("unrelated bad-message fixture must not be read"); });
  f.providerFetch = url => {
    assert.equal(new URL(url).pathname, "/gmail/v1/users/me/messages/yearend-notice");
    return json({ raw: yearend("synthetic-tax-notice.eml").toString("base64url"),
      labelIds: ["INBOX"], historyId: "yearend-revision", threadId: "yearend-thread" });
  };
  const run = await f.once();
  assert.ifError(run.error);
  assert.deepEqual(f.reads, ["yearend-notice","yearend-notice"], "the real connector reached both body and file reads");
  const parent = f.remoteParts.get("yearend-notice"), doc=f.remoteParts.get("yearend-notice#mime1.2");
  assert.ok(parent && doc, "the message and its independently identified attachment were acknowledged");
  assert.match(doc.content, /1099-NEC/);assert.match(doc.content, /120000\.00/);
  assert.match(doc.content, /Nonemployee compensation/);
  assert.doesNotMatch(parent.content,/120000\.00/,'the same amount is not copied into the body');
  assert.equal(doc.uri, "https://mail.google.com/mail/u/0/#all/yearend-notice");
  assert.equal(parent.metadata.thread_id, "yearend-thread");
  assert.equal(doc.metadata.family_of,'gmail:yearend-notice');
  assert.equal(doc.metadata.attachment.status,'extracted');
  assert.equal(doc.metadata.attachment.sha256,createHash("sha256").update(yearend("synthetic-1099-nec-2025.pdf")).digest("hex"));
  assert.equal(doc.text_source,"native");assert.equal(doc.text_reliable,true);
  assert.equal(parent.metadata.extraction_incomplete,undefined);
}));

async function attachmentEnvelope(t, message) {
  let reads = 0;
  t.mock.method(globalThis, "fetch", async url => {
    assert.equal(new URL(url).pathname, "/gmail/v1/users/me/messages/attachment-probe");
    reads++;
    return json({ raw: message, labelIds: ["INBOX"], historyId: "fixture-revision" });
  });
  const result = await toEnvelope(async () => "fixture", "attachment-probe");
  assert.equal(reads, 1, "the real message and MIME decision were reached");
  assert.ok(result.envelope, "the message remains usable when attachment evidence is missing");
  return result;
}

test("Gmail names a no-text PDF gap and preserves independently readable sibling evidence", async t => {
  const result = await attachmentEnvelope(t, pdfMail([
    ["scan.pdf", yearend("synthetic-no-text.pdf")],["form.pdf", yearend("synthetic-1099-nec-2025.pdf")],
  ]));
  assert.deepEqual(result.attachments.map(p=>p.status),['scan_only','extracted']);
  const [scan,form]=result.attachments.map(p=>p.envelope);
  assert.match(scan.content,/no text layer/i);assert.match(scan.content,/OCR/);assert.match(scan.title,/scan\.pdf/);
  assert.match(form.content,/120000\.00/);assert.match(form.title,/form\.pdf/);
  assert.equal(scan.text_reliable,false);assert.equal(form.text_reliable,true);
  assert.equal(result.envelope.metadata.extraction_incomplete,true);
  assert.equal(result.envelope.text_reliable,false,"missing sibling contents remain measured");
});

test("Gmail names corrupt and oversized files, reads through file thirteen while time remains", async t => {
  const result = await attachmentEnvelope(t, pdfMail([
    ["broken.pdf", Buffer.from("not a PDF")],["large.pdf", Buffer.alloc(8 * 1024 * 1024 + 1, 32)],
    ...Array.from({ length: 11 }, () => ["form.pdf", yearend("synthetic-1099-nec-2025.pdf")]),
  ]));
  assert.match(result.envelope.content,/Synthetic message body/);
  assert.equal(result.attachments.length,13);
  assert.equal(result.attachmentsPending,undefined);
  assert.equal(result.attachments[0].status,'type_mismatch');
  assert.equal(result.attachments[1].status,'file_limit');
  assert.ok(result.attachments.slice(2).every(part => part.status === 'extracted'));
  assert.match(result.attachments[0].envelope.content,/contents are missing/);
  assert.match(result.attachments[1].envelope.content,/8 MiB file limit/);
  assert.match(result.attachments.at(-1).envelope.content,/120000\.00/);
  assert.equal(result.unread.attachments,2);
  assert.equal(result.envelope.metadata.extraction_incomplete,true);assert.equal(result.envelope.text_reliable,false);
});

test("Gmail retains complete native PDF readings in separate bounded child envelopes without truncating either copy", async t => {
  const line = "Synthetic bounded attachment text. ".repeat(10);
  const large = textPdf(Array.from({ length: 2000 }, (_, i) => `${line} record${i} item${i}`));
  const result = await attachmentEnvelope(t, pdfMail([["first.pdf", large], ["second.pdf", large]]));
  assert.deepEqual(result.attachments.map(p=>p.status),['extracted','extracted']);
  for(const part of result.attachments) {
    assert.equal(part.envelope.content.match(/Synthetic bounded attachment text/g).length,20_000,
      "each attachment is whole and neither is silently truncated");
    assert.equal(part.envelope.metadata.attachment.sha256,createHash('sha256').update(large).digest('hex'));
  }
  assert.doesNotMatch(result.envelope.content,/Synthetic bounded attachment text/);
  assert.equal(result.envelope.metadata.extraction_incomplete,undefined);
});

test("Gmail retains sparse PDF text as a partial child reading without certifying its missing content", async t => {
  const result=await attachmentEnvelope(t,pdfMail([["sparse.pdf",textPdf("Synthetic sparse native PDF text.")]]));
  const doc=result.attachments[0].envelope;
  assert.match(doc.content,/Synthetic sparse native PDF text/);
  assert.match(doc.content,/little or no readable text layer|probably a scan/);
  assert.equal(result.attachments[0].status,'incomplete');assert.equal(doc.text_reliable,false);
  assert.equal(result.envelope.metadata.extraction_incomplete,true);assert.equal(result.envelope.text_reliable,false);
});

function textPdf(lines) {
  // Keep long size-probe lines inside the page; PDF.js clips off-page glyphs.
  const stream = (Array.isArray(lines) ? lines : [lines]).map(line => `BT /F1 1 Tf 40 740 Td (${line}) Tj ET`).join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [i, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(n => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

test("the complete attachment credential gate withholds sensitive PDF text before any child splitting or storage", () => fixture(async f => {
  const marker=["sk","proj","A7".repeat(20)].join("-");
  const message=pdfMail([["form.pdf",textPdf(`Synthetic credential safety probe only. API key ${marker}. This text is intentionally longer than the native sparse-text floor.`)]]);
  f.ids=["attachment-secret"];
  f.customEnvelope=async(id,options,readOptions)=>{
    const result=await toEnvelope(async()=>"fixture",id,options,readOptions);
    assert.equal(result.attachments[0].status,options.attachmentBudget?.defer ? 'waiting' : 'credential_withheld',"the complete-document privacy decision was reached");
    assert.equal(credentialRefusalOf(result.envelope),null,'the independently safe email body remains usable');
    assert.equal(JSON.stringify(result).includes(marker),false,'no sensitive attachment text leaves extraction');
    return result;
  };
  f.providerFetch=()=>json({raw:message,labelIds:["INBOX"],historyId:"fixture-revision"});
  const run=await f.once();assert.ifError(run.error);
  assert.deepEqual(f.reads,["attachment-secret","attachment-secret"]);
  assert.deepEqual(f.calls,[["attachment-secret"],["attachment-secret#mime1.2"]], 'the writer accepted the body before the withheld marker');
  assert.equal(f.calls.flat().length,2,'both safe body and explicit withheld marker were delivered');
  assert.equal(f.stored.size,2);assert.equal(JSON.stringify([...f.remoteParts.values()]).includes(marker),false);
  assert.equal(f.remoteParts.get('attachment-secret#mime1.2').metadata.attachment.status,'credential_withheld');
}));

function nativeBodies(f, badResponse) {
  f.customEnvelope = (id, options, readOptions) => toEnvelope(async () => "fixture", id, options, readOptions);
  f.providerFetch = url => new URL(url).pathname.endsWith("/" + badId) ? badResponse() :
    json({ raw: healthy, labelIds: ["INBOX"], historyId: "fixture-revision" });
}

for (const [code, response] of [
  ["malformed_mime", () => json({ raw: "%%%%", labelIds: ["INBOX"] })],
  ["message_oversize", () => json({ raw: raw("Subject: " + "x".repeat(257 * 1024)), labelIds: ["INBOX"] })],
  ["provider_4xx", () => json({ error: { errors: [{ reason: "badRequest" }] } }, 400)],
  ["provider_5xx", () => json({ error: { errors: [{ reason: "backendError" }] } }, 503)],
]) {
  test("Gmail isolates " + code + " and only commits the fully seen page", () => fixture(async f => {
    f.ids = ["good-before", badId, "good-after"];
    f.hasMore = true;
    nativeBodies(f, response);
    const first = await f.once();
    assert.ok(f.stored.has("gmail:good-before"));
    assert.ok(f.stored.has("gmail:good-after"), "mail after the failed message must reach storage");
    assert.ifError(first.error);
    assert.equal(first.state.history_id, "next");
    assert.equal(first.result.more_history, true);
    const record = first.state.gmail_set_aside?.[hash];
    assert.ok(record, "the exact failed message has a durable hashed record");
    assert.equal(record.failure_class, code);
    assert.ok(Number.isFinite(Date.parse(record.first_seen)));
    assert.equal(record.first_seen, record.last_seen);
    assert.equal(record.attempt_count, 1);
    assert.doesNotMatch(JSON.stringify(record), /synthetic-bad-message|Subject|synthetic.pdf/);
    f.ids = ["next-page-mail"];
    f.marker = "end";
    f.hasMore = false;
    const next = await f.once();
    assert.ifError(next.error);
    assert.ok(f.stored.has("gmail:next-page-mail"));
    assert.equal(next.state.history_id, "end");
    assert.equal(next.state.gmail_set_aside[hash].attempt_count, 1, "the next immediate run respects backoff");
    assert.equal(next.receipt.status, "ready");
    assert.equal(next.receipt.provider_check_complete, true);
    assert.equal(next.receipt.complete_sweep, false);
  }));
}

test("Gmail preserves readable mail around an unreadable attachment and keeps its exact child gap durable",()=>fixture(async f=>{
  f.ids=["good-before",badId,"good-after"];f.hasMore=true;
  nativeBodies(f,()=>json({raw:brokenAttachment,labelIds:["INBOX"]}));
  const first=await f.once();assert.ifError(first.error);
  assert.ok(f.reads.includes(badId),'the real malformed attachment decision was reached');
  assert.ok(f.stored.has('gmail:good-before')&&f.stored.has('gmail:good-after'));
  const child=f.remoteParts.get(badId+'#mime1.2');assert.ok(child,'the exact child gap is durable');
  assert.equal(child.metadata.attachment.status,'type_mismatch');assert.equal(child.text_reliable,false);
  assert.match(child.content,/contents are missing/);
  assert.equal(first.state.gmail_set_aside?.[hash],undefined,'one bad file no longer sets aside a readable message');
  assert.equal(first.state.gmail_attachment_messages['gmail:'+badId].outcomes[0].status,'type_mismatch');
  assert.equal(first.state.history_id,'next');assert.equal(first.result.more_history,true);
  f.ids=['next-page-mail'];f.marker='end';f.hasMore=false;
  const next=await f.once();assert.ifError(next.error);assert.equal(next.state.history_id,'end');
  assert.ok(f.stored.has('gmail:next-page-mail'));assert.equal(next.receipt.status,'ready');
  assert.equal(next.receipt.provider_check_complete,true);assert.equal(next.receipt.complete_sweep,false);
  assert.equal(next.state.gmail_attachment_messages['gmail:'+badId].outcomes[0].status,'type_mismatch');
}));

test("Gmail confirms daily freshness and shows a plain omission count while retaining closed codes", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const headers = { "X-Admin-Key": product.env.ADMIN_KEY };
  const scheduled = await product.post("/api/admin/brain/source-expectation", {
    source: "gmail", kind: "gmail", expected_refresh_seconds: 86400,
  }, headers);
  assert.equal(scheduled.status, 200);
  await fixture(async f => {
    f.ids = [badId, "healthy"];
    nativeBodies(f, () => json({ error: { message: "synthetic message subject and sender" } }, 503));
    const fresh = () => freshnessReport(product.env);
    const daily = await dailyFixture(f, { now: Date.now() }, {
      confirmReceipts: async receipts => {
        for (const receipt of receipts) {
          const result = await product.post("/api/admin/brain/source-receipt", receipt, headers);
          assert.equal(result.status, 200);
        }
        if (f.stored.has("gmail:healthy")) storeReadableGmail(product, "healthy");
      },
      readFreshness: async () => {
        const row = (await sourceInventory(product.env)).rows[0];
        return row ? { gmail: { ...row.receipt, kind: row.kind } } : {};
      },
    });
    assert.equal(daily.sources[0].status, "complete");
    assert.equal(daily.sources[0].check_verified, true);
    assert.equal(daily.sources[0].gmail_set_aside_count, 1);
    const source = (await fresh()).sources[0];
    assert.equal(source.state, "ok");
    assert.equal(source.gmail_set_aside_count, 1);
    assert.deepEqual(source.gmail_set_aside_reasons, { provider_5xx: 1 });
    const note = ownerSourceRows([source]).join("\n");
    assert.match(note, /OK: Gmail.*1 email.*the email service was temporarily unavailable.*nothing you need to do/);
    assert.doesNotMatch(note, /provider_5xx|synthetic|subject|sender|[a-f0-9]{64}/);
  });
});

test("Gmail writes failure evidence when a measured storage failure closes the run", () => fixture(async f => {
  f.ids = [badId, "healthy"];
  const accept = f.respond;
  f.respond = docs => docs[0].source_id === badId
    ? json({ results: [{ source_id: badId, status: "failed", error: "synthetic private error" }] })
    : accept(docs);
  const run = await f.once();
  assert.ok(f.stored.has("gmail:healthy"));
  assert.equal(run.receipt.status, "error");
  assert.equal(run.receipt.docs_failed, 1);
  assert.equal(run.receipt.failure_evidence?.operation_class, "gmail_ingest_batch");
  assert.equal(run.receipt.failure_evidence.http_status, 200);
  assert.equal(run.receipt.failure_evidence.provider_reason, null);
  assert.doesNotMatch(JSON.stringify(run.receipt), /synthetic private error/);
}));

test("a bad singleton page can advance after an independent read without consuming that message", () => fixture(async f => {
  f.ids = [badId];
  f.hasMore = true;
  f.messagePage = () => ({ ids: [badId, "still-unseen"], nextPageToken: null });
  nativeBodies(f, () => json({ error: { errors: [{ reason: "backendError" }] } }, 503));
  const first = await f.once();
  assert.ifError(first.error);
  assert.equal(first.state.history_id, "next");
  assert.equal(first.result.more_history, true);
  assert.ok(first.state.gmail_set_aside[hash]);
  assert.ok(!f.stored.has("gmail:still-unseen"), "a witness is not a history item or an acceptance receipt");
  f.ids = ["still-unseen"];
  f.marker = "end";
  f.hasMore = false;
  const second = await f.once();
  assert.ifError(second.error);
  assert.ok(f.stored.has("gmail:still-unseen"));
  assert.equal(second.state.history_id, "end");
}));

test("a window keeps unseen siblings pending even after a set-aside decision is durable", () => fixture(async f => {
  f.ids = [badId, "pending-sibling"];
  nativeBodies(f, () => json({ error: { errors: [{ reason: "backendError" }] } }, 503));
  f.ingestOverrides = { async *prefetch(ids, read) { yield await read(ids[0]); } };
  const partial = await f.once();
  assert.ifError(partial.error);
  assert.equal(partial.state.history_id, "prior");
  assert.equal(partial.state.gmail_set_aside[hash].attempt_count, 1);
  assert.deepEqual(partial.state.gmail_batch_window.remaining_ids, ["pending-sibling"]);
  assert.equal(partial.receipt.failure_evidence.operation_class, "gmail_coverage_check");
  assert.ok(!f.stored.has("gmail:pending-sibling"));
  f.ingestOverrides = {};
  const next = await f.once();
  assert.ifError(next.error);
  assert.equal(next.state.history_id, "next");
  assert.ok(f.stored.has("gmail:pending-sibling"));
}));

test("the Worker records sanitized evidence for legacy Gmail error receipts", async t => {
  const product = await createProductFixture();
  t.after(() => product.close());
  const response = await product.post("/api/admin/brain/source-receipt", {
    source: "gmail", kind: "gmail", status: "error", run_id: "legacy-run",
    issue_code: "INGEST_FAILED", detail: "synthetic unstructured details",
  }, { "X-Admin-Key": product.env.ADMIN_KEY });
  assert.equal(response.status, 200);
  const run = await product.env.DB.prepare("SELECT failure_evidence FROM sync_runs WHERE run_id='legacy-run'").first();
  const evidence = JSON.parse(run.failure_evidence);
  assert.equal(evidence.operation_class, "gmail_unknown");
  assert.equal(evidence.http_status, null);
  assert.equal(evidence.provider_reason, null);
  assert.doesNotMatch(run.failure_evidence, /synthetic/);
});

test("a provider precondition failure keeps the bookmark and reports the closed HTTP evidence", () => fixture(async f => {
  f.ids = ["good-before", badId, "pending"];
  nativeBodies(f, () => json({ error: { errors: [{ reason: "failedPrecondition" }] } }, 400));
  const run = await f.once();
  assert.ok(run.error);
  assert.ok(f.stored.has("gmail:good-before"));
  assert.ok(!f.stored.has("gmail:pending"));
  assert.equal(run.state.history_id, "prior");
  assert.equal(run.state.gmail_set_aside, undefined);
  assert.equal(run.receipt.failure_evidence.operation_class, "gmail_message_read");
  assert.equal(run.receipt.failure_evidence.http_status, 400);
  assert.equal(run.receipt.failure_evidence.provider_reason, "failed_precondition");
}));

test("a set-aside retry drains on empty history with increasing backoff and stops after the fifth attempt", () => fixture(async f => {
  const minuteMs = 60_000;
  let now = 10 * minuteMs;
  f.options = { ingestNowMs: () => now };
  f.ids = [badId, "healthy"];
  nativeBodies(f, () => json({ error: { errors: [{ reason: "backendError" }] } }, 503));
  let run = await f.once();
  assert.ifError(run.error);
  const firstSeen = run.state.gmail_set_aside[hash].first_seen;
  f.ids = [];
  for (const [attempt, waitMinutes] of [15, 30, 60, 120].entries()) {
    assert.equal(run.state.gmail_set_aside[hash].attempt_count, attempt + 1);
    const due = Date.parse(run.state.gmail_set_aside[hash].next_attempt_at);
    assert.equal(due - now, waitMinutes * minuteMs);
    now = due - 1;
    run = await f.once();
    assert.equal(run.state.gmail_set_aside[hash].attempt_count, attempt + 1);
    now = due;
    run = await f.once();
    assert.ifError(run.error);
    assert.equal(run.receipt.provider_check_complete, true);
    assert.equal(run.state.gmail_set_aside[hash].last_seen, new Date(now).toISOString());
    assert.equal(run.state.gmail_set_aside[hash].first_seen, firstSeen);
  }
  assert.equal(run.state.gmail_set_aside[hash].attempt_count, 5);
  assert.equal(run.state.gmail_set_aside[hash].next_attempt_at, null);
  assert.equal(run.state.gmail_set_aside_pending?.[hash], undefined);
  f.ids = [badId, "later-healthy"];
  f.marker = "end";
  now += 24 * 60 * minuteMs;
  run = await f.once();
  assert.ifError(run.error);
  assert.equal(run.state.history_id, "end");
  assert.equal(f.reads.filter(id => id === badId).length, 5);
  assert.ok(f.stored.has("gmail:later-healthy"));
  assert.deepEqual(run.receipt.gmail_set_aside, { provider_5xx: 1 });
}));

test("a failed checkpoint write keeps the bookmark and a later retry can clear the set-aside count", () => fixture(async f => {
  let now = 5000;
  f.options = { ingestNowMs: () => now };
  f.ids = [badId, "healthy"];
  nativeBodies(f, () => json({ raw: "%%%%", labelIds: ["INBOX"] }));
  f.beforeSave = state => {
    if (state.gmail_set_aside?.[hash]) throw new Error("synthetic checkpoint failure");
  };
  const failed = await f.once();
  assert.ok(failed.error);
  assert.equal(failed.state.history_id, "prior");
  assert.ok(failed.state.gmail_batch_window.remaining_ids.includes(badId));
  assert.equal(failed.state.gmail_set_aside, undefined);
  assert.equal(failed.receipt.status, "error");
  assert.equal(failed.receipt.failure_evidence.cursor_preservation, "present_preserved");
  f.beforeSave = null;
  const resumed = await f.once();
  assert.ifError(resumed.error);
  assert.ok(f.stored.has("gmail:healthy"));
  assert.equal(resumed.state.history_id, "next");
  f.ids = [];
  now = Date.parse(resumed.state.gmail_set_aside[hash].next_attempt_at);
  nativeBodies(f, () => json({ raw: healthy, labelIds: ["INBOX"], historyId: "fixture-revision" }));
  const recovered = await f.once();
  assert.ifError(recovered.error);
  assert.ok(f.stored.has("gmail:" + badId));
  assert.equal(recovered.state.gmail_set_aside, undefined);
  assert.deepEqual(recovered.receipt.gmail_set_aside, {});
}));
