// Offline model of one busy Drive. Made-up ids, no real names, no network.
//   node test/fixtures/drive-fast-replay.mjs [cost|hand|days] [one|fast]
// It drives the real loader, connector, part proof and folder walk. Only Google,
// the Brain, the photo scan, the disk and the clock are modelled. Waits overlap
// as they do in Node; building and writing the progress file blocks everything.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as google from '../../connectors/google-drive.mjs';
import { batchStream, splitOversized } from '../../ingest/run.mjs';
import { folderPhotoReader } from '../../ingest/folder-photo.mjs';
import * as loader from '../../operations/drive-incremental.mjs';
import { readCurrentIngestParts } from '../../operations/ingest-part-proof.mjs';
import { chunkText } from '../../worker/src/lib/store.js';
import { recordAcceptedDocumentState } from '../../brain.mjs';

export const sha = value => createHash('sha256').update(value).digest('hex');
const DAY = 86_400_000, MINUTE = 60_000;
export const FAST = loader.DRIVE_FAST ?? { concurrency:6, newestFirst:true, photosLater:true };

/** One thread, many waits. block() is work during which nothing else can run. */
export function virtualClock(start) {
  let time = start, order = 0;
  const timers = [];
  return {
    now: () => time,
    set(value) { time = Math.max(time, value); },
    block(ms) { time += ms; },
    wait: ms => new Promise(resolve => timers.push({ at:time + ms, order:order++, resolve })),
    async run(work) {
      let settled = null;
      work().then(value => { settled = { value }; }, error => { settled = { error }; });
      for (let idle = 0; !settled;) {
        await new Promise(resolve => setImmediate(resolve));
        if (settled) break;
        if (!timers.length) { assert.ok(++idle < 5000, 'the run waits for nothing'); continue; }
        idle = 0;
        timers.sort((a, b) => a.at - b.at || a.order - b.order);
        const next = timers.shift();
        time = Math.max(time, next.at);
        next.resolve();
      }
      if (settled.error) throw settled.error;
      return settled.value;
    },
  };
}

// Seconds. The save is measured (facts.md: 0.35 s to build, 0.25 to 0.6 s to
// write). The request times are set so that the original loader lands on the measured pace:
// about 13 s for a written file and 4 to 5 feed changes a minute.
export const COST = Object.freeze({ save:775, append:3, list:500, metadata:400, download:700, export:1200,
  folder:500, removals:400, batch:8000, proof:500, family:500, inventory:600, ocr:9000, scanLimit:60_000,
  acknowledge:400, receipt:500, start:2500 });

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const words = id => `Record ${id}. The owner reviewed this made-up document and wrote down the decision, the reason and the next step for the team. `;
export const KINDS = Object.freeze({
  text: { ext:'.txt', mimeType:'text/plain' },
  doc: { ext:'', mimeType:'application/vnd.google-apps.document' },
  photo: { ext:'.png', mimeType:'image/png' },
  code: { ext:'.toml', mimeType:'application/octet-stream' },
  media: { ext:'.mp4', mimeType:'video/mp4' },
});

/**
 * Google, the Brain and one saved progress state.
 * `seen` counts requests by kind; `log` keeps the order of writes and scans.
 */
export function world({ clock, cost = COST, state = {}, policy = { rootFolderIds:['root0'] }, slowPhotos = new Set(), textOf = () => null, writers = Infinity, refuseAbove = Infinity }) {
  const files = new Map(), feed = [], stored = new Map(), seen = {}, log = [];
  const count = (kind, ms) => { seen[kind] = (seen[kind] || 0) + 1; return clock.wait(ms); };
  const add = (id, kind, { parent = 'root0', at = clock.now(), size = 900, revision = 1 } = {}) => {
    const { ext, mimeType } = KINDS[kind];
    files.set(id, { id, name:`${id}${ext}`, mimeType, parents:[parent], size:String(size), revision,
      createdTime:new Date(at).toISOString(), modifiedTime:new Date(at).toISOString() });
  };
  const folder = (id, parent = null) => files.set(id, { id, name:id, mimeType:google.FOLDER_MIME, parents:parent ? [parent] : [] });
  for (const id of policy.rootFolderIds) folder(id);
  folder('elsewhere');
  const change = (id, at, extra = {}) => feed.push({ fileId:id, time:new Date(at).toISOString(), ...extra });
  const fileOf = id => { const { revision, ...file } = files.get(id); return structuredClone(file); };
  const content = id => textOf(id, files.get(id)) ?? words(`${id} revision ${files.get(id).revision}`);
  const google404 = () => Response.json({ error:{ code:404, errors:[{ reason:'notFound' }], message:'File not found' } }, { status:404 });
  const transport = { attempts:1, now:clock.now, fetchImpl:async input => {
    const url = new URL(input), path = url.pathname.split('/'), id = decodeURIComponent(path.at(-1));
    if (id === 'startPageToken') { await count('list', cost.list); return Response.json({ startPageToken:`c${feed.length}` }); }
    if (id === 'changes') {
      const from = Number(url.searchParams.get('pageToken').slice(1)), size = Number(url.searchParams.get('pageSize'));
      await count('list', cost.list);
      const page = feed.slice(from, from + size), next = from + page.length;
      // A listing carries each file as it is now, as Google's does.
      const changes = page.map(row => row.removed || row.broken ? { ...row, broken:undefined, ...(row.broken ? { fileId:null } : {}) }
        : { ...row, file:files.has(row.fileId) ? fileOf(row.fileId) : undefined });
      return Response.json({ changes, ...(next >= feed.length ? { newStartPageToken:`c${feed.length}` } : { nextPageToken:`c${next}` }) });
    }
    if (id === 'files') {
      const parent = url.searchParams.get('q').match(/^'([^']+)'/)[1], from = Number(url.searchParams.get('pageToken') || 0);
      await count('folder', cost.folder);
      const all = [...files.values()].filter(file => file.parents.includes(parent)), page = all.slice(from, from + 50);
      return Response.json({ files:page.map(file => fileOf(file.id)), ...(from + 50 < all.length ? { nextPageToken:String(from + 50) } : {}) });
    }
    if (path.at(-1) === 'export') { const doc = path.at(-2); await count('export', cost.export); return new Response(content(doc)); }
    if (url.searchParams.get('alt') === 'media') {
      await count('download', cost.download);
      return new Response(files.get(id).mimeType === 'image/png' ? PNG : content(id));
    }
    await count('metadata', cost.metadata);
    if (!files.get(id)?.mimeType.endsWith('.folder')) seen.fileMetadata = (seen.fileMetadata || 0) + 1;
    if (faults.has(id)) return faults.get(id)();
    return files.has(id) ? Response.json(fileOf(id)) : google404();
  } };
  const drive = { ...google,
    startPageToken: (get, options) => google.startPageToken(get, { ...transport, ...options }),
    getFileMetadata: (get, id, options) => google.getFileMetadata(get, id, { ...transport, ...options }),
    listChangePage: (get, token, options) => google.listChangePage(get, token, { ...transport, ...options }),
    listFolderPage: (get, options) => google.listFolderPage(get, { ...options, opts:{ ...transport, ...options.opts } }),
    changeScope: (get, file, options) => google.changeScope(get, file, { ...options, opts:{ ...transport, ...options.opts } }),
    toEnvelope: (get, file, options, opts) => google.toEnvelope(get, file, options, { ...transport, ...opts }),
  };
  const database = { instance:'1'.repeat(32), nonce:'2'.repeat(32), generation:1 }, geometry = { size:1000, overlap:100 };
  const partOf = envelope => ({ source_id:envelope.source_id, chunk_count:chunkText(envelope.content, geometry).length,
    content_hash:sha(`chunk-v1:${geometry.size}:${geometry.overlap}\0${envelope.content}`) });
  let writing = 0;
  const queue = [];
  const writeSlot = async work => {
    if (writing >= refuseAbove) {
      // What a busy database answers. The writer's own error carries the status.
      seen.refused = (seen.refused || 0) + 1;
      throw Object.assign(new Error('batch 1/1 failed with 503: D1 DB is overloaded'), { driveRunWide:true, status:503 });
    }
    if (writing >= writers) await new Promise(resolve => queue.push(resolve));
    writing++;
    try { return await work(); } finally { writing--; queue.shift()?.(); }
  };
  /** The Brain keeps one document per identity and answers a repeat with "unchanged". */
  const accept = envelope => {
    const part = partOf(envelope), prior = stored.get(envelope.source_id);
    const status = !prior ? 'created' : prior.content_hash === part.content_hash ? 'unchanged' : 'updated';
    stored.set(envelope.source_id, part);
    log.push({ kind:'write', id:envelope.source_id, status, at:clock.now() });
    return status;
  };
  const request = async (url, init, kind = 'proof') => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/ingest-part-proof')) {
      await count(kind, cost.proof);
      return Response.json({ source:body.source, database, geometry, parts:body.source_ids.filter(id => stored.has(id)).map(id => stored.get(id)) });
    }
    await count('family', cost.family);
    return Response.json({ source:body.source, file_id:body.file_id, base_doc_uid:`${body.source}:${body.file_id}`, same_identity_single_part:true });
  };
  // The real photo reader handles a scan that never answers; other photos only cost time.
  const noAnswer = folderPhotoReader({ base:'https://owner.invalid', adminKey:'', model:'example', httpImpl:async () => {
    await clock.wait(cost.scanLimit);
    throw Object.assign(new Error('the private photo scan timed out after 60s (owner.invalid).'), { code:'NETWORK_UNREACHABLE', transport:'timeout', retryable:true });
  } });
  const ocr = { maxPages:40, photo:async (bytes, mediaType, identity) => {
    seen.scan = (seen.scan || 0) + 1;
    log.push({ kind:'scan', id:identity.sourceItemId, at:clock.now() });
    if (slowPhotos.has(identity.sourceItemId)) return noAnswer(bytes, mediaType, identity);
    await clock.wait(cost.ocr);
    return { text:words(`photo ${identity.sourceItemId}`), provenance:{ text_source:'ocr', text_reliable:false, pages_read:1, pages_total:1, original_binary_sha256:sha(bytes) },
      ocr_page_request_ids:[sha(`ocr-${identity.sourceItemId}`)], photo_original:{ media_type:mediaType, sha256:sha(bytes) } };
  } };
  Object.assign(state, { version:1, done:{}, skipped:{}, credential_scanner_fingerprint:'scanner', drive_policy_fingerprint:'scope', ...state });
  // Folder reads and Google errors a test wants to inject, by file id.
  const faults = new Map();
  const lines = [], receipts = [];
  const inventory = async uids => { await count('inventory', cost.inventory); return new Set(uids.filter(uid => stored.has(uid.slice(6)))); };
  const args = {
    drive, state, getToken:async () => 'example', sourceName:'drive', policy, policyFingerprint:'scope',
    scannerOn:true, scannerFingerprint:'scanner', ocr, flags:{}, base:'https://owner.invalid', adminKey:'', statePath:'example', now:clock.now,
    save() { seen.save = (seen.save || 0) + 1; clock.block(cost.save); },
    batchStream, splitOversized, sanitize:value => value, refusalOf:() => null, retrySleep:clock.wait,
    rememberAccepted:recordAcceptedDocumentState,
    acknowledgeOcr:ids => ids.length ? count('acknowledge', cost.acknowledge) : undefined,
    receipt:async row => { receipts.push(row); await count('receipt', cost.receipt); },
    display:String, write:line => lines.push(line), request,
    // The window's own check of accepted files carries a deadline. Count it apart.
    readCurrentParts:input => readCurrentIngestParts({ ...input, request:(url, init) => request(url, init, input.deadlineAt === undefined ? 'proof' : 'check') }),
    readStoredFamilies:inventory, firstLoadInventory:inventory,
    isOwnerRemoved:async () => { await count('removals', cost.removals); return false; },
    ownerRemovedAmong:async () => { await count('removals', cost.removals); return new Set(); },
    async sendBatches({ groups, onResult, saveState }) {
      const tally = { created:0, updated:0, unchanged:0, refused:0, failed:0 };
      for (const group of groups) {
        await writeSlot(() => count('batch', cost.batch));
        for (const item of group) { const status = accept(item.envelope); tally[status]++; onResult(item, { status }); }
        saveState();
      }
      return tally;
    },
  };
  /** Saves as the command does them: an append per step and one full save per window. */
  const fast = { ...FAST, save() { seen.append = (seen.append || 0) + 1; clock.block(cost.append); }, checkpoint:args.save };
  /** `extra.state` resumes from a state that was read back from the disk. */
  const run = (extra = {}) => {
    const current = extra.state || state;
    const rememberFamily = plans => {
      current.ingest_pending_families ||= {};
      for (const plan of plans) current.ingest_pending_families[plan.base_doc_uid] = { stateKey:plan.stateKey, hash:plan.hash,
        family:{ base_doc_uid:plan.base_doc_uid, keep_doc_uids:plan.keep_doc_uids, family_kind:plan.family_kind } };
    };
    return loader.driveIncrementalCommand({ ...args, rememberFamily, ...extra });
  };
  return { files, feed, stored, seen, log, lines, receipts, state, args, fast, faults, add, folder, change, content, drive, google:transport.fetchImpl, run, accept, partOf, clock, policy };
}

/**
 * The gap in facts.md: the feed stands at 2026-12-07T14:23 and today is the 22nd.
 * Three hand runs met 371 changes for 3.5 days of Drive, so about 107 a day.
 * Most carry no text. The first load is at 2 of 11 folder selections. The exact
 * mix was not measured. This one gives that loader its measured windows: 60 to 70 s,
 * 5 to 14 changes, about 13 s for a written file, 4 to 5 changes a minute.
 */
export const MIX = Object.freeze([...Array(34).fill("code"), ...Array(12).fill("media"), ...Array(8).fill("outside"),
  ...Array(23).fill("text"), ...Array(6).fill("doc"), ...Array(12).fill("changed"), ...Array(4).fill("photo"), "removed"]);
/** `slow` makes one photo of the gap never answer; `writers` limits the writes the Brain takes at once. */
export function busyDrive(clock, { from = Date.parse('2026-12-07T14:23:00Z'), perDay = 107, walkFiles = 4000, slow = false, writers = Infinity } = {}) {
  const policy = { rootFolderIds:Array.from({ length:11 }, (_, i) => `root${i}`) };
  const slowPhotos = new Set();
  const w = world({ clock, policy, slowPhotos, writers, state:{ sync_token:'c0', drive_incremental_started_at:'2026-11-30T00:00:00Z',
    drive_change_feed_position:new Date(from).toISOString(), drive_change_token_at:new Date(from).toISOString(),
    drive_failures:{}, drive_restore_pending:{}, drive_pending_removals:{}, drive_accepted_parts:{},
    drive_first_load:policy.rootFolderIds.slice(0, 2).map(id => ({ id, shallow:false, checked:2192 })) } });
  // Folders inside the selections, so a file needs its own folder chain.
  for (let i = 0; i < 60; i++) w.folder(`box${i}`, `root${i % 11}`);
  let made = 0;
  const prefill = id => {
    const envelope = { source_id:id, content:w.content(id) };
    w.stored.set(id, w.partOf(envelope));
    w.state.done[`drive:${id}`] = 'an older version';
    w.state.drive_accepted_parts[`drive:${id}`] = { revision:'an older version', policy_fingerprint:'scope',
      database:{ instance:'1'.repeat(32), nonce:'2'.repeat(32), generation:1 }, geometry:{ size:1000, overlap:100 }, parts:[w.partOf(envelope)] };
  };
  // Every 100 changes hold the same mix, in a fixed shuffled order.
  const mix = MIX.map((kind, i) => ({ kind, key:sha(`mix${i}`) })).sort((a, b) => a.key < b.key ? -1 : 1).map(row => row.kind);
  /** Changes keep arriving while the gap is worked off. */
  const until = end => {
    for (; from + made * DAY / perDay < end; made++) {
      const at = from + made * DAY / perDay, kind = mix[made % 100], id = `${kind}${made}`, parent = `box${made % 60}`;
      if (kind === 'outside') w.add(id, 'text', { parent:'elsewhere', at });
      else if (kind === 'changed') { w.add(id, 'text', { parent, at:at - 30 * DAY }); prefill(id); w.add(id, 'text', { parent, at, revision:2 }); }
      else if (kind !== 'removed') w.add(id, kind, { parent, at });
      if (slow && kind === 'photo' && !slowPhotos.size) slowPhotos.add(w.slowPhoto = id);
      w.change(id, at, kind === 'removed' ? { removed:true } : {});
    }
    return made;
  };
  // The unfinished folder walk behind the feed: mostly stored or without text.
  w.folder('archive', 'root2');
  for (let i = 0; i < walkFiles; i++) {
    const id = `old${String(i).padStart(5, '0')}`, kind = i % 10 < 5 ? 'text' : i % 10 < 9 ? 'code' : 'text';
    w.add(id, kind, { parent:'archive', at:from - 60 * DAY });
    if (i % 10 < 5) w.stored.set(id, w.partOf({ source_id:id, content:w.content(id) }));
  }
  return Object.assign(w, { until, from, perDay });
}

const settledChanges = (w, before) => {
  const page = w.state.drive_change_page, token = Number(w.state.sync_token.slice(1));
  return token + (page?.offset || 0) - before;
};
const written = (w, prefix) => w.log.filter(row => row.kind === 'write' && row.status !== 'unchanged' && prefix(row.id)).length;

/** One hand run of 30 minutes, tonight. */
export async function handRun(mode, { minutes = 30, start = Date.parse('2026-12-22T05:00:00Z'), ...options } = {}) {
  const clock = virtualClock(start), w = busyDrive(clock, options);
  w.until(start);
  const waiting = w.feed.length, windows = [];
  const fast = mode === 'fast' ? w.fast : {};
  let ended = null, result = null, closed = null;
  try {
    result = await clock.run(() => w.run({ ...fast, maxMinutes:minutes, write(line) { w.lines.push(line); if (!line.startsWith('Drive window')) return;
      windows.push(Math.round((clock.now() - start) / 1000));
      if (closed === null && settledChanges(w, 0) >= waiting) closed = (clock.now() - start) / MINUTE; } }));
  } catch (error) { ended = error.message.split('\n')[0]; }
  // A run that closed the gap spends the rest of its time on the folder walk,
  // so its pace is measured up to the window that closed it.
  const elapsed = (clock.now() - start) / MINUTE, settled = settledChanges(w, 0), feed = id => !id.startsWith('old');
  const working = closed ?? elapsed;
  const newest = w.log.find(row => row.kind === 'write' && feed(row.id));
  const isToday = id => { const row = w.feed.find(change => change.fileId === id); return row && start - Date.parse(row.time) < DAY; };
  const today = w.feed.filter(row => !row.removed && isToday(row.fileId) && ['text', 'doc', 'changed'].some(kind => row.fileId.startsWith(kind)));
  const found = today.filter(row => w.log.some(entry => entry.kind === 'write' && entry.id === row.fileId));
  const lastToday = Math.max(...found.map(row => w.log.find(entry => entry.kind === 'write' && entry.id === row.fileId).at));
  return { mode, minutes:+elapsed.toFixed(1), windows:windows.length, waiting, settled, 'gap closed after minutes':closed && +closed.toFixed(1), 'feed changes a minute':+(settled / working).toFixed(1),
    'files written':written(w, () => true), 'files written a minute':+(written(w, () => true) / elapsed).toFixed(1),
    'feed files written':written(w, feed), 'feed files written a minute':+(written(w, feed) / working).toFixed(1),
    'full saves':w.seen.save || 0, appends:w.seen.append || 0, position:w.state.drive_change_feed_position, ended,
    'caught up':result?.feed_caught_up === true, 'today text files':today.length, 'today findable':found.length,
    'today findable after minutes':found.length ? +((lastToday - start) / MINUTE).toFixed(1) : null, 'first feed write':newest?.id ?? null,
    ...(w.slowPhoto ? { 'slow photo':w.state.drive_failures[`drive:${w.slowPhoto}`]?.code ?? 'no record' } : {}),
    photos:w.log.filter(row => row.kind === 'scan').length, 'photos waiting':Object.keys(w.state.drive_photo_queue || {}).length };
}

/** The daily run gives Drive about 16 minutes. `hand` adds one hand run a night. */
export async function daysToCurrent(mode, { lease = 16, hand = 0, limit = 40, start = Date.parse('2026-12-22T14:00:00Z'), ...options } = {}) {
  const clock = virtualClock(start), w = busyDrive(clock, options), fast = mode === 'fast' ? w.fast : {}, rows = [];
  for (let day = 1; day <= limit; day++) {
    const morning = start + (day - 1) * DAY;
    let caught = false, stopped = 0;
    const attempt = async (at, minutes, daily) => {
      clock.set(at); w.until(clock.now());
      const deadlineAt = clock.now() + minutes * MINUTE;
      for (let window = 0; clock.now() < deadlineAt - MINUTE; window++) {
        // Each daily window is its own command: read the file, check the binding.
        clock.block(COST.start + (mode === 'fast' ? 0 : COST.save));
        try {
          const result = await clock.run(() => w.run({ ...fast, deadlineAt, dailyRecent:daily && window === 0, write() {} }));
          if (result.feed_caught_up) caught = true;
          if (!result.more_history) break;
          if (caught) break;
        } catch { stopped++; if (stopped > 60) break; }
      }
    };
    await attempt(morning, lease, true);
    if (hand && !caught) await attempt(morning + 8 * 60 * MINUTE, hand, false);
    rows.push({ day, waiting:w.feed.length - settledChanges(w, 0), position:w.state.drive_change_feed_position, stopped });
    if (caught) return { mode, days:day, rows };
  }
  return { mode, days:null, rows };
}

/** Requests, saves and seconds that one more file of a kind adds to a window. */
export async function costOfOne(kind, mode) {
  const measure = async n => {
    // A slow first listing uses up the time of the window's own check of
    // accepted files, so only the work of the files themselves is counted.
    const clock = virtualClock(Date.parse('2026-12-22T05:00:00Z'));
    const w = world({ clock, cost:{ ...COST, list:21_000 }, state:{ sync_token:'c0', drive_incremental_started_at:'2026-11-30T00:00:00Z' } });
    w.folder('box', 'root0');
    for (let i = 0; i < n; i++) {
      const id = `${kind}${i}`;
      if (kind === 'changed') { w.add(id, 'text', { parent:'box' }); w.accept({ source_id:id, content:w.content(id) }); w.state.done[`drive:${id}`] = 'older'; w.add(id, 'text', { parent:'box', revision:2 }); }
      else w.add(id, kind === 'outside' ? 'text' : kind, { parent:kind === 'outside' ? 'elsewhere' : 'box' });
      w.change(id, clock.now());
    }
    const began = clock.now();
    await clock.run(() => w.run({ ...(mode === 'fast' ? { ...w.fast, concurrency:1 } : {}), deadlineAt:clock.now() + 60 * MINUTE }));
    return { seconds:(clock.now() - began) / 1000, seen:w.seen };
  };
  const quick = ['outside', 'code', 'media'].includes(kind);
  const two = await measure(quick ? 6 : 2), one = await measure(quick ? 5 : 1);
  const per = key => (two.seen[key] || 0) - (one.seen[key] || 0);
  const sum = (...keys) => keys.reduce((total, key) => total + per(key), 0);
  return { kind, google:sum('metadata', 'download', 'export', 'folder'), brain:sum('removals', 'batch', 'proof', 'family', 'scan', 'acknowledge', 'inventory'),
    'full saves':per('save'), appends:per('append'), seconds:+(two.seconds - one.seconds).toFixed(2) };
}

if (process.argv[1]?.endsWith('drive-fast-replay.mjs')) {
  globalThis.fetch = () => assert.fail('unexpected network');
  const [, , what = 'hand', mode = loader.DRIVE_FAST ? 'fast' : 'one'] = process.argv;
  if (what === 'cost') for (const kind of ['outside', 'code', 'text', 'doc', 'photo', 'changed']) console.log(JSON.stringify(await costOfOne(kind, mode)));
  if (what === 'hand') for (const options of [{}, { slow:true }, { writers:2 }, { writers:1 }]) console.log(JSON.stringify({ options, ...await handRun(mode, options) }));
  if (what === 'days') for (const hand of [0, 30]) {
    const run = await daysToCurrent(mode, { hand });
    console.log(JSON.stringify({ mode, 'hand run minutes a night':hand, days:run.days, first:run.rows.slice(0, 3), last:run.rows.at(-1) }));
  }
}
