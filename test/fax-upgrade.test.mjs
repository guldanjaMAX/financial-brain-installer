// Old reads are earned by the ordinary file pipeline and saved in SQLite.
// Only the image choice and the absence of the new checkpoint fields are old.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { zipSync } from "fflate";
import { cmdIngestLocal, makeOcrCallback, credentialScannerFingerprint, recordAcceptedDocumentState } from "../brain.mjs";
import * as ingest from "../ingest/run.mjs";
import * as google from "../connectors/google-drive.mjs";
import { driveIncrementalCommand } from "../operations/drive-incremental.mjs";
import { ocrSpendHoldError } from "../ingest/ocr-spend.mjs";
import { encodeGrayPng, pageImagePlanes } from "../ingest/page-image.mjs";
import { getDocumentProxy } from "../worker/src/vendor/gmail-unpdf.mjs";
import { storeFor } from "../worker/src/lib/store.js";
import { handleIngestPartProof } from "../worker/src/lib/ingest-part-proof.js";
import { ingestPlanStore } from "./helpers/ingest-plan-store.mjs";
import * as scans from "./fixtures/fax-scans.mjs";

globalThis.fetch = () => assert.fail("unexpected network");
const stamp = "2026-12-01T08:00:00Z", DAY = 86400000;
const header = "SYNTHETIC BANK MONTHLY ACTIVITY";
const heading = [header, "STATEMENT FOR ACCOUNT 100800001", "PERIOD FROM MARCH TO SEPTEMBER", "DAILY ACTIVITY AND TRANSACTIONS"];
const rows = ["DEPOSITS AND CREDITS", "CLOSING BALANCE $123.45", "SCHEDULED PAYMENTS", "TOTAL CHECKS AND DEBITS $987.65"];

// The wide strips have fewer pixels than the header. The two widths make
// the previous reader choose the header alone, losing both figures.
function fax(short = false, equal = false, pages = 1) {
  const { bitmap, width, height } = scans.drawPage([...(short ? [header, "", "", ""] : heading), ...rows]);
  const images = [];
  for (let y = 0; y < height;) {
    const w = y || equal ? width : 416, h = y ? Math.min(20, height - y) : 94;
    const data = new Uint8Array(w * h);
    for (let line = 0; line < h; line++)
      data.set(bitmap.data.subarray((y + line) * width, (y + line) * width + w), line * w);
    images.push({ image: scans.flateImage({ width: w, height: h, data }), at: [w, 0, 0, h, 0, height - y - h] });
    y += h;
  }
  return scans.scanDocument(Array.from({ length: pages }, () => ({ box: [width, height], images })));
}

// 0.4.81 composePage: equal widths stack, otherwise the most pixels win.
async function oldPage(bytes) {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const planes = await pageImagePlanes(doc, 1);
    const best = planes.reduce((a,b) => a.width * a.height >= b.width * b.height ? a : b);
    const stacked = planes.every(p => p.width === best.width);
    const height = stacked ? planes.reduce((n,p) => n + p.height, 0) : best.height;
    const gray = stacked ? Buffer.concat(planes.map(p => p.gray)) : best.gray;
    return scans.readSentPicture(Buffer.from(encodeGrayPng(gray, best.width, height)).toString("base64"));
  } finally { await doc.loadingTask.destroy(); }
}

function lane(t, drive, files) {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "upgrade-")));
  const folder = join(root, "pages"), manifest = join(root, "manifest.json");
  mkdirSync(folder);
  writeFileSync(manifest, "{}");
  const db = ingestPlanStore(), writer = storeFor(db.env);
  db.db.exec("INSERT INTO source_original_id_key_state VALUES ('primary',lower(hex(randomblob(32))))");
  t.after(() => { db.db.close(); rmSync(root, { recursive: true, force: true }); });
  const source = drive ? "drive" : "papers", fingerprint = credentialScannerFingerprint();
  db.db.prepare("INSERT INTO sources (name,kind,status,created_at) VALUES (?,?,?,?)").run(source,drive?"drive":"upload","ready",stamp);
  const state = { version: 1, done: {}, skipped: {}, credential_scanner_fingerprint: fingerprint };
  // This fixture reports one change count for reads and writes alike. The
  // local writer requires the exact SQLite count for its final binding insert.
  const batch = db.env.DB.batch;
  db.env.DB.batch = async statements => {
    const replies = await batch(statements);
    if (/INSERT INTO source_original_result_bindings/i.test(statements.at(-1)?.sql))
      replies.at(-1).meta.changes = db.db.prepare("SELECT changes() AS n").get().n;
    return replies;
  };
  const f = { state, time: Date.parse(stamp), old: true, calls: [], sent: [], reads: [], receipts: [], feed: [], enabled: true };
  const name = id => files[id].name || id + ".pdf";
  const key = id => drive ? "drive:" + id : name(id);
  const uid = id => drive ? key(id) : source + ":" + key(id);
  const meta = id => ({ id, name: name(id), mimeType: files[id].mime || "application/pdf",
    size: String(files[id].bytes.length), modifiedTime: stamp, parents: ["approved"], webViewLink: "https://example.invalid/" + id });
  for (const [id, file] of Object.entries(files)) writeFileSync(join(folder, name(id)), file.bytes);
  const now = () => f.time;
  const ocr = Object.assign(async (image, context) => {
    const { sourceItemId } = context;
    const id = drive ? sourceItemId : Object.keys(files).find(i => name(i) === sourceItemId);
    f.calls.push(id);
    if (f.old) return { text: await oldPage(files[id].bytes) };
    const text = scans.readSentPicture(image.png_base64);
    return f.answer ? f.answer(id, text, image, context) : { text };
  }, { maxPages: 40 });
  const request = (url, init) => {
    if (f.proofDown && init.headers["X-Brain-Picture-Check"]) {
      f.proofMisses++;
      return Response.json({}, {status:503});
    }
    return handleIngestPartProof(db.env, new Request(url, init));
  };
  const receipt = async item => { f.receipts.push(item); };
  const sendBatches = async ({ groups, onResult }) => {
    const tally = { created:0, updated:0, unchanged:0, refused:0, failed:0 };
    for (const item of groups.flat()) {
      if (f.interrupt) throw Object.assign(new Error("stopped before save"), { fatal:true, system_evidence:true });
      if (f.reject) {
        f.rejected++;
        tally.failed++;
        onResult(item, { status:"failed", code:"ingest_write_failed", retryable:true });
        continue;
      }
      const result = await writer.ingest(db.env, item.envelope);
      f.sent.push(item.envelope);
      tally[result.action]++;
      onResult(item, { status: result.action });
    }
    return tally;
  };
  const base = "https://fixture.invalid";
  const local = () => cmdIngestLocal({ brain:{domain:"fixture.invalid"}, safety:{ocr:{enabled:f.enabled,photos:false}} },
    manifest, { path: folder, source }, {
      ingestNowMs: now, ingestDeadlineAt: f.end,
      withSourceIngestLock: async (_o, run) => run({ assertOwned() {} }),
      ingestLib: async () => ({ ...ingest, loadState: () => structuredClone(state),
        saveState: (_path, next) => { for (const k of Object.keys(state)) delete state[k]; Object.assign(state, structuredClone(next)); },
        prepare: (file, opts) => ingest.prepare(file, { ...opts, ocr: opts.ocr && ocr }),
      }),
      resolveBaseUrl: async () => base, resolveAdminKey: () => "fixture-unused", pictureRequest: request,
      postSourceReceipt: (_base,_key,item) => receipt(item), listStoredSourceFamilies: db.inventory,
      removalPlanRequest: db.request, removalPlanRuntime: () => "fixture-runtime", reportBacklog: async () => {}, sendBatches,
    });
  let token = 0;
  const remote = () => driveIncrementalCommand({
    base, state, sourceName: source, policy:{rootFolderIds:["approved"]}, policyFingerprint:"policy",
    save() {}, now, deadlineAt:f.end, flags:{}, write() {}, display:String, getToken:async () => "made-up",
    scannerOn:true, scannerFingerprint:fingerprint, sanitize:e=>e, refusalOf:()=>null, photos:false,
    batchStream:ingest.batchStream, splitOversized:ingest.splitOversized, acknowledgeOcr:async()=>{}, rememberFamily(){},
    rememberAccepted:recordAcceptedDocumentState, readDriveFamily:async()=>true, request, receipt, sendBatches,
    ocr:f.enabled ? ocr : null,
    drive: { FOLDER_MIME:google.FOLDER_MIME, startPageToken:async()=>"t0",
      listChangePage:async()=>({ changes:f.feed.splice(0).map(fileId=>({fileId})), nextToken:"t"+ ++token, terminal:true }),
      getFileMetadata:async (_get,id)=>id==="approved" ? {id,mimeType:google.FOLDER_MIME} : meta(id),
      changeScope:async()=>({inScope:true,rootIds:["approved"],folders:[]}), folderPathFor:()=>"",
      exclusionReason:()=>null, driveVersion:google.driveVersion, isPermanentFileFailure:()=>false,
      toEnvelope:(get,file,opts)=>google.toEnvelope(get,file,opts,{attempts:1,fetchImpl:async()=>{
        f.reads.push(file.id); return new Response(files[file.id].bytes);
      }}),
    },
  });
  f.run = drive ? remote : local;
  f.key = key;
  f.saved = id => db.db.prepare(`SELECT c.text FROM documents d
    JOIN chunks c ON c.doc_uid=coalesce(json_extract(d.meta,'$.duplicate_of'),d.doc_uid)
    WHERE d.doc_uid=? ORDER BY c.chunk_ix`).all(uid(id)).map(r=>r.text).join("");
  f.count = () => db.uids().length;
  f.seed = async () => {
    if (drive) { await remote(); f.feed.push(...Object.keys(files)); }
    await f.run();
    assert.ok(f.calls.length > 0, "old reader reached the pictures");
    f.first = f.sent.slice();
    f.old = false;
    // Those fields did not exist at the prior release.
    delete state.picture_reader;
    delete state.picture_rechecks;
    for (const item of Object.values(state.unread_inputs?.items || {})) delete item.picture_reader;
    f.calls.length = f.sent.length = f.reads.length = 0;
  };
  return f;
}

for (const drive of [false, true]) {
  const kind = drive ? "Drive" : "folder";
  for (const short of [true, false]) test(kind + (short ? " recovers a 31-character refusal" : " replaces the stored strip once"), async t => {
    const f = lane(t, drive, { fax:{bytes:fax(short)} });
    await f.seed();
    const key = f.key("fax"), version = f.state.done[key];
    if (short) {
      assert.match(f.state.skipped[key], /produced only 31 characters per page/);
      assert.equal(f.count(), 0);
    } else {
      assert.ok(version, f.state.skipped[key]);
      assert.ok(f.saved("fax").includes(header));
      assert.ok(!f.saved("fax").includes("123.45"));
    }
    await f.run();
    assert.deepEqual(f.calls, ["fax"], "whole page reached the reader even with no edit");
    assert.equal(f.sent.length, 1, "the stored content was repaired");
    const e = f.sent[0];
    assert.equal(e.source_id, drive ? "fax" : "fax.pdf");
    assert.equal(e.text_source, "ocr");
    assert.equal(e.text_reliable, false);
    assert.deepEqual(f.saved("fax").match(/\$[0-9.]+/g), ["$123.45", "$987.65"]);
    assert.match(f.saved("fax"), /\[\[page 1 \| OCR\]\]/);
    if (!short) {
      assert.equal(f.state.done[key], version);
      assert.equal(e.uri, f.first[0].uri);
      assert.deepEqual(e.source_original_receipt, f.first[0].source_original_receipt);
    }
    assert.equal(f.state.unread_inputs?.items?.[key], undefined);
    if (drive) f.feed.push("fax");
    await f.run();
    f.time += DAY;
    await f.run();
    assert.deepEqual(f.calls, ["fax"]);
    assert.equal(f.sent.length, 1);
    assert.equal(f.count(), 1);
    if (drive) assert.deepEqual(f.reads, ["fax"]);
  });

  test(kind + " excludes typed pages, intact scans, equal-width strips, Office and disabled photos", async t => {
    const good = scans.fullPage(scans.flateImage(scans.drawPage([...heading,...rows]).bitmap));
    const office = zipSync({ "word/document.xml":Buffer.from("<w:p><w:t>" + heading.join(" ") + "</w:t></w:p>") });
    const f = lane(t, drive, {
      typed:{bytes:scans.scanDocument([{text:heading}])}, intact:{bytes:scans.scanDocument([good])},
      equal:{bytes:fax(false,true)}, office:{bytes:office, name:"office.docx",mime:"application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
      photo:{bytes:Buffer.from("89504e470d0a1a0a","hex"),name:"photo.png",mime:"image/png"},
    });
    await f.seed();
    assert.equal(f.count(), 4);
    assert.equal(f.state.done[f.key("photo")], undefined);
    if (drive) f.feed.push("typed","intact","equal","office","photo");
    await f.run();
    const inspected = f.reads.length;
    await f.run();
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.sent, []);
    assert.equal(f.reads.length, inspected);
    assert.ok(f.reads.every(id=>["intact","equal"].includes(id)));
  });

  test(kind + " charges only for the missed strip and the held scan in a mixed source", async t => {
    const page = scans.fullPage(scans.flateImage(scans.drawPage([...heading,...rows]).bitmap));
    const logo = { image: scans.flateImage(scans.drawPage(["LOGO"], { width:120, height:60 }).bitmap),
      at: [90,0,0,45,500,35] };
    const office = zipSync({ "word/document.xml":Buffer.from("<w:p><w:t>" + heading.join(" ") + "</w:t></w:p>") });
    const f = lane(t, drive, {
      fax:{bytes:fax()}, held:{bytes:fax(true)}, typed:{bytes:scans.scanDocument([{text:heading}])},
      good:{bytes:scans.scanDocument([page])}, equal:{bytes:fax(false,true)},
      stamped:{bytes:scans.scanDocument([{...page,images:[...page.images,logo]}])},
      office:{bytes:office,name:"office.docx",mime:"application/vnd.openxmlformats-officedocument.wordprocessingml.document"},
      photo:{bytes:Buffer.from("89504e470d0a1a0a","hex"),name:"photo.png",mime:"image/png"},
    });
    await f.seed();
    assert.equal(f.count(), 6);
    assert.equal(f.state.unread_inputs.items[f.key("held")].reason, "scan");
    assert.ok(f.saved("fax").includes(header));
    await f.run();
    assert.equal(f.state.picture_budget?.used, 2);
    assert.deepEqual(f.calls.slice().sort(), ["fax","held"]);
    assert.equal(f.count(), 7);
    if (drive) assert.deepEqual(f.reads.slice().sort(), ["equal","fax","good","held","stamped"]);
    await f.run();
    assert.equal(f.sent.length, 2);
    assert.equal(f.calls.length, 2);
  });

  test(kind + " a longer page cannot hide the loss of another page", async t => {
    const f = lane(t, drive, { pair:{bytes:fax(false,false,2)} });
    await f.seed();
    const saved = f.saved("pair");
    assert.match(saved, /page 2/);
    f.answer = (_id, text, _image, {page}) => ({text: page === 1 ? text + "\n" + rows.join(" ") : "[[BLANK]]"});
    await f.run();
    await f.run();
    assert.deepEqual(f.calls, ["pair","pair"]);
    assert.deepEqual(f.sent, []);
    assert.equal(f.saved("pair"),saved);
  });

  test(kind + " a deadline between pages never saves a partial replacement", async t => {
    const f = lane(t, drive, { pair:{bytes:fax(false,false,2)} });
    await f.seed();
    f.end = f.time + 60000;
    f.answer = (_id, text) => { f.time = f.end; return { text }; };
    await f.run();
    assert.deepEqual(f.calls, ["pair"]);
    assert.equal(f.receipts.at(-1).docs_failed, 0);
    assert.deepEqual(f.sent, []);
    assert.ok(!f.saved("pair").includes("987.65"));
    f.end = undefined;
    f.answer = null;
    await f.run();
    assert.deepEqual(f.calls, ["pair"]);
    f.time += DAY;
    await f.run();
    assert.equal(f.sent.length, 1);
    assert.equal(f.saved("pair").match(/987[.]65/g).length, 2);
  });

  test(kind + " keeps the original through blank, name, shorter, incomplete and unavailable readings", async t => {
    const f = lane(t, drive, Object.fromEntries(["blank","name","shorter","partial","down"].map(id=>[id,{bytes:fax()}])));
    await f.seed();
    assert.equal(f.count(),5);
    f.answer = id => ({blank:{text:"[[BLANK]]"},name:{text:"SYNTHETIC COMPANY"},shorter:{text:heading.join(" ").slice(0,105)},
      partial:{text:heading.concat(rows).join(" ")+" [[UNREADABLE]]"},down:{error:"model unavailable"}})[id];
    const saved = f.saved("shorter");
    assert.ok(saved.includes(heading[3]));
    const prior = structuredClone(f.state.done);
    await f.run();
    await f.run();
    assert.deepEqual(f.calls.sort(), ["blank","down","name","partial","shorter"]);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.state.done, prior);
    assert.equal(f.count(), 5);
    assert.ok(f.saved("shorter").includes(heading[3]));
    assert.equal(f.saved("shorter"), saved);
    assert.deepEqual(f.state.unread_inputs?.items || {}, {});
  });

  test(kind + " a new refusal gets no further turn, even on the next day", async t => {
    const f = lane(t, drive, { bad:{bytes:fax(true)} });
    await f.seed();
    f.answer = () => ({text:header});
    await f.run();
    assert.deepEqual(f.calls, ["bad"]);
    assert.equal(f.state.unread_inputs.items[f.key("bad")].status, "review");
    if (drive) f.feed.push("bad");
    f.time += DAY;
    await f.run();
    assert.deepEqual(f.calls, ["bad"]);
    assert.equal(f.count(),0);
  });

  test(kind + " resumes a stopped replacement before retiring it", async t => {
    const f = lane(t, drive, { stopped:{bytes:fax()} });
    await f.seed();
    f.interrupt = true;
    await assert.rejects(f.run(), /stopped before save/);
    assert.deepEqual(f.calls, ["stopped"]);
    assert.ok(f.saved("stopped").includes(header));
    f.interrupt = false;
    for (let i = 0; i < 3; i++) await f.run();
    assert.equal(f.sent.length, 1);
    assert.ok(f.saved("stopped").includes("987.65"));
    assert.equal(f.count(), 1);
  });

  test(kind + " a failed model request retains the old evidence", async t => {
    const f = lane(t, drive, { broken:{bytes:fax()} });
    await f.seed();
    const prior = f.saved("broken"), version = f.state.done[f.key("broken")];
    const unavailable = makeOcrCallback({ model:"@cf/fixture", now:() => f.time,
      httpImpl:async () => Response.json({}, {status:503}) });
    f.answer = (_id, _text, image, context) => unavailable(image, context);
    await assert.rejects(f.run(), { code:"OCR_SYSTEM_UNAVAILABLE" });
    assert.deepEqual(f.calls, ["broken"]);
    assert.deepEqual(f.sent, []);
    assert.equal(f.state.done[f.key("broken")],version);
    assert.equal(f.saved("broken"),prior);
  });

  test(kind + " a day admits at most ten repairs across restarts", async t => {
    const f = lane(t, drive, { first:{bytes:fax()}, second:{bytes:fax()} });
    await f.seed();
    f.state.picture_budget = { day:stamp.slice(0,10), used:9 };
    await f.run();
    await f.run();
    assert.equal(f.calls.length,1);
    assert.equal(f.state.picture_budget.used,10);
    assert.equal(f.receipts.at(-1).docs_failed,0);
    f.time += DAY;
    await f.run();
    assert.deepEqual(f.calls.sort(),["first","second"]);
    assert.equal(f.sent.length,2);
  });

  test(kind + " a 24-hour model-call hold is not a completed read", async t => {
    const f = lane(t, drive, { limited:{bytes:fax()} });
    await f.seed();
    const prior = f.saved("limited");
    let capReplies = 0, healthChecks = 0;
    const capped = makeOcrCallback({ base:"https://fixture.invalid", model:"@cf/fixture", attempts:1,
      now:() => f.time, sleep:async ms => { f.time += ms; },
      httpImpl:async url => {
        if (url.endsWith("/health")) { healthChecks++; return { ok:true }; }
        capReplies++;
        return Response.json({ ocr_request_pending:true, ocr_model_call_cap_exhausted:true,
          model_calls_in_24_hours:3, retry_after_ms:DAY }, { status:425 });
      } });
    f.answer = (_id, _text, image, context) => capped(image, context);
    await f.run();
    await f.run();
    assert.equal(capReplies, 1);
    assert.equal(healthChecks, 1);
    assert.equal(capped.stats.dailyCapHeldPages, 1);
    assert.equal(f.saved("limited"), prior);
    assert.equal(f.receipts.at(-1).docs_failed, 0);
    f.time += DAY;
    f.answer = null;
    await f.run();
    assert.equal(f.sent.length,1);
    assert.ok(f.saved("limited").includes("987.65"));
  });

  test(kind + " a held refusal survives the Worker cap without a failed receipt", async t => {
    const f = lane(t, drive, { held:{bytes:fax(true)} });
    await f.seed();
    let refused = 0;
    const capped = makeOcrCallback({ model:"@cf/fixture", now:() => f.time, httpImpl:async () => {
      refused++;
      return Response.json({llm_cap_exceeded:true}, {status:429});
    } });
    f.answer = (_id, _text, image, context) => capped(image, context);
    await f.run();
    assert.equal(f.receipts.at(-1).docs_failed, 0);
    assert.notEqual(f.receipts.at(-1).status, "error");
    await f.run();
    assert.deepEqual(f.calls, ["held"]);
    assert.equal(refused, 1);
    assert.equal(f.count(),0);
    f.time += DAY;
    f.answer = null;
    await f.run();
    assert.equal(f.sent.length,1);
    assert.ok(f.saved("held").includes("987.65"));
  });

  test(kind + " turning scan reading off leaves the stored strip alone", async t => {
    const f = lane(t, drive, { off:{bytes:fax()} });
    await f.seed();
    f.enabled = false;
    if (drive) f.feed.push("off");
    await f.run();
    assert.ok(f.saved("off").includes(header));
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.reads, []);
    f.enabled = true;
    await f.run();
    assert.deepEqual(f.calls, ["off"]);
  });

  for (const limit of ["spend","time"]) test(kind + " defers at the " + limit + " boundary and resumes after UTC midnight", async t => {
    const f = lane(t, drive, { a:{bytes:fax()}, b:{bytes:fax()} });
    await f.seed();
    f.end = f.time + 60000;
    f.answer = (_id, text) => {
      if (limit === "spend") throw ocrSpendHoldError();
      f.time = f.end;
      return { text };
    };
    await f.run();
    assert.equal(f.calls.length, 1);
    assert.equal(f.receipts.at(-1).docs_failed, 0);
    assert.notEqual(f.receipts.at(-1).status, "error");
    f.end = undefined;
    await f.run();
    assert.equal(f.calls.length, 1);
    f.time += DAY;
    f.answer = null;
    await f.run();
    assert.equal(f.sent.length, 2);
    assert.equal(f.count(),2);
  });
}

test("a failed folder proof leaves the upgrade pending without spending", async t => {
  const f = lane(t, false, { proof:{bytes:fax()} });
  await f.seed();
  f.proofDown = true;
  f.proofMisses = 0;
  await f.run();
  assert.equal(f.proofMisses, 1);
  assert.deepEqual(f.calls, []);
  assert.ok(f.saved("proof").includes(header));
  f.proofDown = false;
  await f.run();
  assert.deepEqual(f.calls, ["proof"]);
  assert.equal(f.sent.length,1);
});

test("a rejected folder save keeps the accepted version for a safe retry", async t => {
  const f = lane(t, false, { fax:{bytes:fax()} });
  await f.seed();
  const prior = f.state.done[f.key("fax")], saved = f.saved("fax");
  f.reject = true;
  f.rejected = 0;
  await assert.rejects(f.run(), /1 file failed/);
  assert.equal(f.rejected,1);
  assert.equal(f.state.done[f.key("fax")],prior);
  assert.equal(f.saved("fax"),saved);
  f.reject = false;
  f.answer = () => ({text:"[[BLANK]]"});
  await f.run();
  assert.deepEqual(f.calls, ["fax","fax"]);
  assert.equal(f.saved("fax"),saved);
  assert.deepEqual(f.sent, []);
});
