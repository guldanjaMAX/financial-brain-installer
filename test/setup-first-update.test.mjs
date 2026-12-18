import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CURRENT_VERSION, PREVIOUS_VERSION as version } from "./helpers/package-version.mjs";
import { installerDigest, installerManifestIdentities } from "../operations/installer-session.mjs";
import { PRIVATE_OFFER_PUBLIC_KEY } from "../operations/private-update-offer.mjs";
import { checkPointer, checkReceipts, locations, sha, verifyGrant } from "../operations/setup-first-proof.mjs";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const grant = {
  purpose: "setup_0436_first", from: "0.4.36", guide: "https://financialbrain.ai/update/agent.md",
  witness: "finish-normal-exit-inventory-clear", build: "0.4.36", issued: 100, expires: 200,
  baseRuntime: "41ac6672123d3ede04c4d84c70e599b19823afa88e3fabc7835686596fed1a96",
  host: sha("sample.example.invalid"), path: sha("path"), principal: sha("principal"),
  start: sha("start"), manifest: sha("manifest"), manifestIdentity: sha("identity"),
  release: { version, platform: "win32-x64", entry: "brain.mjs", tag: "v" + version,
    url: `https://github.com/guldanjaMAX/financial-brain-installer/releases/download/v${version}/brain-installer-${version}.tgz`,
    bytes: 1000, sha256: sha("archive"), runtime: sha("runtime") },
};
const signed = grant => ({ grant, signature: sign(null, Buffer.from(JSON.stringify(grant)), privateKey).toString("base64") });

// Trip on attempted transient writes too, even if a reader swallows the error.
function readOnly(t, action) {
  const attempts = [], mocks = [];
  for (const method of ["appendFile", "write", "writeFile", "mkdir", "mkdtemp", "rm", "rmdir", "rename",
    "copyFile", "cp", "link", "symlink", "unlink", "chmod", "utimes", "truncate", "open"]) {
    for (const [api, name] of [[fs, method], [fs, method + "Sync"], [fs.promises, method]]) {
      const original = api[name];
      if (!original) continue;
      mocks.push(t.mock.method(api, name, function(path, flags, ...args) {
        if (method === "open" && (flags === "r" || (typeof flags === "number" && !(flags &
            (fs.constants.O_RDWR | fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))))) {
          return original.call(this, path, flags, ...args);
        }
        attempts.push(name);
        throw Error("unexpected mutation");
      }));
    }
  }
  syncBuiltinESMExports();
  try { return action(); } finally {
    for (const mock of mocks.reverse()) mock.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(attempts, []);
  }
}

test("only a valid independent witness for this exact reviewed release passes", t => {
  const envelope = signed(grant);
  assert.equal(readOnly(t, () => verifyGrant(envelope, publicKey, version, 100)), grant);
  for (const [key, at] of [[PRIVATE_OFFER_PUBLIC_KEY, 150], [publicKey, 99], [publicKey, 200]]) {
    readOnly(t, () => assert.throws(() => verifyGrant(envelope, key, version, at)));
  }
  const changed = { ...envelope, grant: { ...grant, host: sha("other.example.invalid") } };
  readOnly(t, () => assert.throws(() => verifyGrant(changed, publicKey, version, 150)));
});

for (const [field, value] of Object.entries({
  purpose: "setup", witness: "created", guide: "https://example.invalid/update", from: "0.4.48",
  baseRuntime: null, host: "*", principal: null, start: false, manifest: "", manifestIdentity: true, path: null,
  expires: 90000000, "release.version": CURRENT_VERSION, "release.platform": "darwin", "release.tag": "latest",
  "release.url": "https://example.invalid/archive", "release.entry": "other.mjs", "release.bytes": -1,
  "release.sha256": "bad", "release.runtime": "",
})) test("no writes on signed grant refusal for " + field, t => {
  const next = structuredClone(grant);
  if (field.startsWith("release.")) next.release[field.slice(8)] = value;
  else next[field] = value;
  const envelope = signed(next);
  readOnly(t, () => assert.throws(() => verifyGrant(envelope, publicKey, version, 150)));
});

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "first-update-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const settings = { home, platform: "win32", environment: { LOCALAPPDATA: join(home, "AppData", "Local") } };
  const paths = locations(settings, version);
  for (const dir of [paths.run, paths.state]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (name, value) => fs.writeFileSync(join(paths.run, name), typeof value === "string" ? value : JSON.stringify(value));
  const accountId = "1".repeat(32), database = "11111111-2222-4333-8444-555555555555";
  const worker = "sample-brain", slug = "sample", hostname = "sample.example.invalid";
  const ids = installerManifestIdentities({ accountId, database, worker, slug, hostname });
  const manifest = { client: { slug }, brain: { domain: hostname, worker_name: worker, version: "0.4.36" },
    infrastructure: { cloudflare: { account_id: accountId, d1_database_id: database, auth_profile: "financial-brain-" + "2".repeat(24) } } };
  const raw = JSON.stringify(manifest), pin = { target: paths.manifest, manifest, raw, fingerprint: sha(raw) };
  save("brain.manifest.json", raw);
  fs.writeFileSync(paths.pointer, JSON.stringify({ schema_version: 1, manifest_path: pin.target }), { mode: 0o600 });
  const choices = { schema: 2, revision: 1, displayName: "Sample", slug, ocr: false, answerModel: "built-in", folderSelection: { mode: "skip" } };
  const binding = { schema: 2, build: grant.build, choices, folderIdentity: null };
  const start = { ...binding, identity: { accountId, manifestIdentity: ids.manifestIdentity },
    arguments: ["setup", pin.target, "--cloudflare-callback", "--cloudflare-account", "create"],
    choicesDigest: installerDigest({ ...binding, revision: 1 }) };
  const note = { schema: 1, ...ids, receiptId: "1".repeat(32), proof: { document_status: "created", source_status: "ready",
    vector_remaining: 0, contains_customer_data: false, stored_identifiers: false, checked_via: "deployed_authenticated_ingest" } };
  save("CREATE-STARTED.json", start);
  save("SETUP-NOTE-PROOF.json", note);
  save("START-READY.txt", "Preparation completed; this is not setup or release acceptance.");
  for (const stage of ["CREATE", "NUMBER-2", "ANSWER-CHOICE", "SMOKE"]) {
    save(stage + "-DONE.txt", "This stage returned exit zero; live acceptance is separate.");
  }
  const witness = { ...grant, manifestIdentity: ids.manifestIdentity, path: sha(pin.target), start: sha(JSON.stringify(start)) };
  const check = explicit => {
    checkPointer(pin, paths, settings, explicit);
    return checkReceipts(pin, witness);
  };
  return { save, start, note, paths, witness, pin, check };
}

test("legacy proof is read without writing Finish or requiring an adapter", t => {
  const f = fixture(t);
  assert.match(readOnly(t, () => f.check(f.pin.target)), /^[a-f0-9]{64}$/u);
  assert.equal(fs.existsSync(join(f.paths.run, "SETUP-FINISHED.json")), false);
});

test("a selected folder needs a complete FILES proof for this choice, folder and cost revision", t => {
  const f = fixture(t), { start, witness, note } = f;
  const path = join(f.paths.home, "approved");
  fs.mkdirSync(path);
  const stat = fs.lstatSync(path, { bigint: true });
  const fileId = stat.dev.toString(16).padStart(8, "0") + stat.ino.toString(16).padStart(16, "0");
  start.folderIdentity = installerDigest({ path, fileId });
  start.arguments.push("--path", path);
  start.choices.folderSelection = { mode: "selected", selectionId: "1".repeat(32) };
  const { choices, folderIdentity, build } = start;
  start.choicesDigest = installerDigest({ schema: 2, build, choices, revision: choices.revision, folderIdentity });
  f.save("CREATE-STARTED.json", start);
  witness.start = sha(JSON.stringify(start));
  witness.costRevision = sha("approved cost");
  const { manifestIdentity, brainIdentity } = note;
  const scopeDigest = installerDigest({ manifestIdentity, brainIdentity, folderIdentity,
    choicesDigest: start.choicesDigest, costRevision: witness.costRevision });
  const proof = { scopeDigest, accepted: 1, skipped: 0, refused: 0, complete: true, remaining: 0 };
  const save = changes => f.save("SETUP-FILES-PROOF.json", { ...note, receiptId: "2".repeat(32), proof: { ...proof, ...changes } });
  const reject = () => readOnly(t, () => assert.throws(() => f.check()));
  reject();
  for (const change of [{ remaining: 1 }, { skipped: 1 }, { refused: 1 }, { complete: false }, { scopeDigest: sha("other") }]) {
    save(change);
    reject();
  }
  save({});
  assert.match(readOnly(t, () => f.check()), /^[a-f0-9]{64}$/u);
  witness.costRevision = sha("new cost");
  reject();
  witness.costRevision = sha("approved cost");
  fs.renameSync(path, path + "-old");
  fs.mkdirSync(path);
  reject();
});

for (const [name, change] of Object.entries({
  "missing pointer": f => fs.unlinkSync(f.paths.pointer),
  "duplicate pointer field": f => fs.writeFileSync(f.paths.pointer,
    '{"schema_version":2,"schema_version":1,"manifest_path":' + JSON.stringify(f.pin.target) + '}'),
  "explicit conflict": f => join(f.paths.home, "other"),
  "hard-linked receipt": f => fs.linkSync(join(f.paths.run, "CREATE-STARTED.json"), join(f.paths.home, "other")),
  "mixed Finish": f => f.save("SETUP-FINISHED.json", {}),
  "pending load": f => f.save("FIRST-FILES-LEASE.json", {}),
  "missing Start": f => fs.unlinkSync(join(f.paths.run, "CREATE-STARTED.json")),
  "bad identity": f => { f.start.identity.manifestIdentity = null; },
  "bad account": f => { f.start.identity.accountId = "3".repeat(32); },
  "different manifest": f => { f.start.arguments[1] = "other"; },
  "bad choices": f => { f.start.choices.revision++; },
  "bad slug": f => { f.start.choices.slug = "different"; },
  "bad digest": f => { f.start.choicesDigest = sha("other"); },
  "oversized receipt": f => { f.note.payload = "x".repeat(4096); },
  "unrecognized selection": f => { f.start.choices.folderSelection.mode = "unapproved"; },
  "missing stage": f => fs.unlinkSync(join(f.paths.run, "ANSWER-CHOICE-DONE.txt")),
  "wrong hostname": f => { f.witness.host = sha("foreign.example.invalid"); },
  "missing smoke": f => fs.unlinkSync(join(f.paths.run, "SMOKE-DONE.txt")),
  "wrong stage": f => f.save("CREATE-DONE.txt", "done"),
  "wrong note": f => { f.note.brainIdentity = sha("different"); },
  "incomplete note": f => { f.note.proof.vector_remaining = 1; },
  "unsolicited files": f => f.save("SETUP-FILES-PROOF.json", {}),
})) test("no writes on " + name, t => {
  const f = fixture(t);
  const explicit = change(f);
  if (name !== "missing Start" && name !== "hard-linked receipt") {
    f.save("CREATE-STARTED.json", f.start);
    f.witness.start = sha(JSON.stringify(f.start));
  }
  f.save("SETUP-NOTE-PROOF.json", f.note);
  readOnly(t, () => assert.throws(() => f.check(explicit)));
});
