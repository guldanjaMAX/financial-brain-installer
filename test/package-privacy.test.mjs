// PRIVACY GATE for a PUBLIC repository. One file, three jobs:
//
//   1. PACKAGE INVENTORY. `npm pack --dry-run` must produce exactly the
//      reviewed file list in `expected` below, plus the reviewed bundled
//      dependencies. package.json has to use directory entries for npm's
//      packer, so this list is the real allowlist: a new file under one of
//      those directories fails here until a reviewer names it deliberately.
//   2. IDENTITY SCAN. Every tracked or new candidate file, plus every file npm would
//      ship, is read and checked for private identity. Candidate and packed
//      PATHS are checked with the same rules, because a first name reached
//      this repo inside a FILENAME once, where no content scan could see it.
//   3. TARBALL SANITY. The tarball is really built, unpacked, and one module
//      imported out of it, so a packlist that names every file and still hides
//      a broken relative import fails.
//
// SCOPE OF THE IDENTITY SCAN, stated once and correctly: it covers ALL FILES
// TRACKED BY GIT plus new non-ignored candidates, union the npm packlist. It
// is deliberately NOT an allowlist of directories. The version this replaced
// walked only `test/` and `worker/test/` and was therefore blind to 125 of 427
// tracked files, `evidence/` being the largest unwatched block. Leaks were then
// found across `evidence/`, `docs/`, both test trees and a shipped source
// comment, every one of them by hand, because nothing automated was looking.
// Enumerating from git means a directory added tomorrow is covered the day it
// is proposed, with nobody having to remember this file. Exactly two local
// coordination notes, root HANDOFF.md and WORKLOG.md, are excluded only while
// untracked. Tracking or packaging either remains forbidden.
//
// WHY EVERY TRACKED FILE AND NOT JUST THE PACKAGE: this repo is public on
// GitHub. Every committed file is readable by anyone, and git history keeps it
// readable after a later commit deletes it. A private name reaching any
// tracked path is a real exposure the moment it is pushed, whether or not
// `npm install` would ever deliver it.
//
// WHEN THIS RUNS: only under `npm test`. There are no git hooks in this repo
// and this file does not install one, because that is the repository owner's
// call to make on his own machine. docs/privacy-gate.md has the exact opt-in
// command, and what it costs, for anyone who wants it on pre-commit.
//
// TWO MODES. Run with no arguments it does all three jobs above, in about four
// seconds, over half of it spent in two `npm pack` invocations. Run with
// `--scan-only` it does job 2 alone in about two seconds, which is the right
// shape for a pre-commit hook.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  PackageBundleVerificationError,
  assertPackedBundleArchive,
  assertPackedBundleMetadata,
  assertPackedBundleRows,
  inspectNpmArchiveBytes,
  resolveNpmCacheContentRoot,
} from "../operations/package-bundle-verifier.mjs";
import {
  normalizeWindowsLocalPackMetadata,
  normalizeWindowsLocalPackRows,
} from "./windows-local-pack-fixture.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// THE DENYLIST, AND THE PARADOX IT HAS TO SURVIVE
//
// To detect a private string you have to be able to recognise it, and the
// obvious way to do that is to write it down. That made the previous version
// of this file the single densest concentration of real identity in the whole
// repo: eight real names, an organisation and a personal email address, in
// plaintext, in a public repository, sitting under a comment explaining that
// they were private. It then had to exclude itself from its own scan to stay
// green, so the one file guaranteed to contain private identity was the one
// file never checked.
//
// So the values below are stored as SHA-256 digests of their normalised form.
// The plaintext is not in this file, not in the repo, and not in git history.
// This file is no longer excluded from its own scan, and there are no
// exemptions anywhere in this gate.
//
// WHAT HASHING ACTUALLY BUYS, honestly: it defeats reading, grepping, GitHub
// code search and search-engine indexing. Those are the realistic ways a name
// in a public repo gets found, so this is a real improvement and not a
// gesture. It does NOT defeat a guess. SHA-256 of a short lowercase first name
// is recoverable in seconds by anyone who hashes a name dictionary, so treat
// this as "you cannot read the list, you can only test a name you already
// suspect". A confirmation oracle is a much smaller leak than a printed list,
// and it is the best available trade here, because a denylist that cannot
// recognise the string cannot do its job at all.
//
// HOW A ROW IS MATCHED. Text is normalised by turning every run of
// non-alphanumeric characters into a single space, so `a.b.com`, `a/b`, `a_b`
// and `a b` all normalise identically. That is what lets a two-word rule catch
// a domain inside a URL and a one-word rule catch a name inside a filesystem
// path, which plain `\bName\b` word boundaries cannot do.
//
//   mode "word"  the match must be whole words in the normalised text. This is
//                what `\bName\b` used to mean. Short names need it: the
//                three-letter client first name below occurs as a substring of
//                ordinary English words such as "timeline" and "delivery".
//   mode "any"   the match may be any substring, so a value glued into a
//                larger identifier is still caught (a name inside a camelCase
//                variable, a host inside a longer host). Only long, distinctive
//                values are given this mode, where a coincidence is impossible.
//   cs true      the row is case-sensitive. Used for one short organisation
//                name that is also an everyday CSS property word in lowercase.
//
// WHY EXACT VALUES AND NOT SHAPES for the infrastructure ids. A rule matching
// "any 32 hex characters" would fire on this repo's own git SHAs, on dozens of
// deliberately synthetic fixtures, and on every content hash in
// docs/release-evidence/, i.e. it would be pure noise and would be switched off
// within a week. Hashing the handful of real ids that have actually leaked into
// this tree keeps a precise rule with a zero false-positive rate.
//
// ADDING OR ROTATING A ROW without ever typing the value into a file:
//   printf %s 'the value' | node test/package-privacy.test.mjs --hash word ci 'label'
// It prints the row to paste in. Piping from `printf` keeps the value out of
// shell history in a way an argument would not. Full notes in
// docs/privacy-gate.md.
const RULES = [
  { label: "owner first name", mode: "word", cs: false, words: 1, len: 5, fnv: 2953518059,
    sha: "119c9ae6f9ca741bd0a76f87fba0b22cab5413187afb2906aa2875c38e213603" },
  { label: "owner surname", mode: "word", cs: false, words: 1, len: 6, fnv: 2611250378,
    sha: "1afd80c4ad751e1bdd9b76ccd204676c1c02cbeb19764d6f3a04588aac5459d7" },
  { label: "owner organization", mode: "word", cs: false, words: 2, len: 12, fnv: 1585416513,
    sha: "b2163a788b89e956a5d1957910896b87ebe23f619a32d1c7b31c82a9073334e0" },
  // Case-sensitive on purpose: lowercase, this collides with a CSS property
  // word that appears in five legitimate files. Capitalised, it does not.
  { label: "owner organization short name", mode: "word", cs: true, words: 1, len: 5, fnv: 99079550,
    sha: "b1b1b4e5e8d796ce71667cf34f0aa7c824da30757b3ebd41c6aeb0645701d669" },
  // The bare personal domain. Two words after normalisation, so it is caught
  // inside `https://sub.domain.tld/path` and inside an email address, neither
  // of which a word-boundary rule on the first name can see.
  { label: "owner personal domain", mode: "word", cs: false, words: 2, len: 15, fnv: 4039484157,
    sha: "371a0afcb0ba24194f53fe3624c9e04fcff01ac03bb0e8871da99e33cfcb8625" },
  // The host half of that domain, substring mode, so it is caught when glued
  // into an identifier or a home-directory path with no separator.
  { label: "owner personal domain host", mode: "any", cs: false, words: 1, len: 11, fnv: 364680288,
    sha: "6bd3a274516e9e4f240c6b38a1f4f5358afa5d11c1900e916d2eaae61266ea06" },
  { label: "collaborator first name", mode: "word", cs: false, words: 1, len: 3, fnv: 3572349335,
    sha: "bfef4adc39f01b033fe749bb5f28f10b581fef319d34445d21a7bc63fe732fa3" },
  { label: "collaborator surname", mode: "word", cs: false, words: 1, len: 6, fnv: 1854451012,
    sha: "e22608a909f233011372fd1af99d42faaa8446c083c31881397073f6f362770d" },
  { label: "collaborator client first name", mode: "word", cs: false, words: 1, len: 4, fnv: 2453857823,
    sha: "d0faf7d2e765298769fd7647ab532c80e828ff0dc2d8ee527646ef2ca4dacf64" },
  // Two end clients and one family member, all found in this tree by hand and
  // scrubbed. They are here so the same names cannot come back unnoticed.
  { label: "client first name", mode: "word", cs: false, words: 1, len: 3, fnv: 1669880439,
    sha: "27037fccea3062ee8ebaea07a9e2bf8dcb6511fd860ae993442aee0c512b8bbf" },
  { label: "client first name", mode: "word", cs: false, words: 1, len: 5, fnv: 3315428391,
    sha: "68d85a0a124d90d9eea4b9e3b436db429c8223911d52076d70aef4b78d9686c5" },
  { label: "client first name", mode: "word", cs: false, words: 1, len: 7, fnv: 2661555375,
    sha: "fbcaebefcb926027176bff9d66e266a50de140460873bfa9dba6165717a72ae3" },
  { label: "client first name", mode: "word", cs: false, words: 1, len: 7, fnv: 2526642875,
    sha: "9ad241dcbf432e7b773cbd74812bb05a53418a1a385b304daaaa273947eaf544" },
  { label: "family member first name", mode: "word", cs: false, words: 1, len: 6, fnv: 995860805,
    sha: "b675f2f6f1f675bb7be2e6694f55af82c76d063fcdf8c4606839d32bf505ef23" },
  // A client's BUSINESS name. It sat in a test fixture from v0.2.3 through
  // v0.3.3 and this scanner passed every time, because the vocabulary was
  // people: first names and surnames. A company name is an identity too.
  { label: "client business name", mode: "word", cs: false, words: 2, len: 12, fnv: 3350984447,
    sha: "01fad92f4806db6af9ba16fef1c4b985c57fb629c5c0552e56c1deb735be30c7" },
  // Real infrastructure ids that were committed to this repo as fixtures and
  // have since been replaced by same-shape synthetic values.
  { label: "cloudflare account id", mode: "any", cs: false, words: 1, len: 32, fnv: 3998430869,
    sha: "f36e60bbdd043ba7cceb8534ab1abde065257400d5bd16d4b117d120e923006d" },
  { label: "cloudflare account id prefix", mode: "word", cs: false, words: 1, len: 8, fnv: 577085071,
    sha: "9f749c653197b82589eeb38e164bcf02354f1d1cb97a764cfda84410a3f1624d" },
  { label: "cloudflare zone id", mode: "any", cs: false, words: 1, len: 32, fnv: 961214307,
    sha: "0268d272ca07074c10083014fc191b3d82cc3a2210f3142350e4424da34e47c2" },
  { label: "d1 database id", mode: "any", cs: false, words: 5, len: 36, fnv: 2969018041,
    sha: "2c1d79507808d15be2b2c89a21071596d86ebcc4b595a49e85d40a4d9acf1c57" },
  { label: "revoked cloudflare api token", mode: "any", cs: false, words: 3, len: 40, fnv: 1957343082,
    sha: "e18efc466b9505d5355d4f575c4429fbd3a4180c9a8a7e8cc7cd5968828e3d88" },
  { label: "private repo commit sha", mode: "any", cs: false, words: 1, len: 40, fnv: 3046612968,
    sha: "8df85422477019b95adb54b74b34928beb64b540d3a96180a55c7a8a3bb3761c" },
  { label: "stripe product id", mode: "any", cs: false, words: 2, len: 19, fnv: 797592518,
    sha: "d084c80d7e62c37cf62ff21a3cd0588ab9aad710494ff93572a89c7f40142663" },
];

// Punctuation becomes a separator. Everything downstream depends on this being
// applied identically to a rule's value and to the text being searched.
const normalize = (text) => text.replace(/[^A-Za-z0-9]+/g, " ").trim();

// FNV-1a, 32-bit. A cheap non-cryptographic hash used ONLY to decide which of
// the ~30 million candidate windows in this repo are worth a SHA-256. It never
// decides a match by itself; SHA-256 is always the authority, so an FNV
// collision costs one wasted hash and nothing else. Without it the substring
// pass alone takes about fifteen seconds; with it the whole scan takes two.
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// Turns one plaintext value into a stored row. Used at runtime by the canaries
// below, and by `--hash` to mint a real row without the value touching a file.
function compileRule(label, mode, cs, value) {
  const normalized = cs ? normalize(value) : normalize(value).toLowerCase();
  return {
    label, mode, cs,
    words: normalized.split(" ").length,
    len: normalized.length,
    fnv: fnv1a(normalized),
    sha: sha256(normalized),
  };
}

if (process.argv.includes("--hash")) {
  const [mode, sensitivity, label] = process.argv.slice(process.argv.indexOf("--hash") + 1);
  const value = readFileSync(0, "utf8").replace(/\r?\n$/, "");
  if (!value || !["word", "any"].includes(mode) || !["ci", "cs"].includes(sensitivity) || !label) {
    console.error("usage: printf %s 'value' | node test/package-privacy.test.mjs --hash word|any ci|cs 'label'");
    process.exit(2);
  }
  const rule = compileRule(label, mode, sensitivity === "cs", value);
  console.log(`  { label: ${JSON.stringify(rule.label)}, mode: "${rule.mode}", cs: ${rule.cs}, ` +
    `words: ${rule.words}, len: ${rule.len}, fnv: ${rule.fnv},\n    sha: "${rule.sha}" },`);
  process.exit(0);
}

// `--scan-only` runs the identity half and nothing else: no `npm pack`, no
// tarball build, no import probe. It is what a pre-commit hook should call,
// because it costs about two seconds instead of about six and it checks the
// thing a commit can actually get wrong. `npm test` runs the full gate.
const SCAN_ONLY = process.argv.includes("--scan-only");

function buildIndex(rules) {
  const index = {
    wordPrefilter: new Set(), wordDigests: new Map(), wordSizes: new Set(),
    anyPrefilter: new Set(), anyDigests: new Map(), anyLengths: new Set(),
  };
  for (const rule of rules) {
    // A case-sensitive substring rule would silently never fire, because the
    // substring pass folds case. Fail loudly rather than pretend to cover it.
    if (rule.mode === "any" && rule.cs) throw new Error(`rule "${rule.label}" cannot be both "any" and case-sensitive`);
    if (!/^[0-9a-f]{64}$/.test(rule.sha) || !Number.isInteger(rule.fnv) || rule.len < 1 || rule.words < 1) {
      throw new Error(`rule "${rule.label}" is malformed`);
    }
    const prefilter = rule.mode === "word" ? index.wordPrefilter : index.anyPrefilter;
    const digests = rule.mode === "word" ? index.wordDigests : index.anyDigests;
    const sizes = rule.mode === "word" ? index.wordSizes : index.anyLengths;
    prefilter.add(rule.fnv);
    digests.set(rule.sha, [...(digests.get(rule.sha) || []), rule.label]);
    sizes.add(rule.mode === "word" ? rule.words : rule.len);
  }
  index.wordSizes = [...index.wordSizes].sort((a, b) => a - b);
  index.anyLengths = [...index.anyLengths].sort((a, b) => a - b);
  return index;
}

// Returns the set of rule LABELS present in `text`. Never returns, logs or
// stores the matched text itself: a failure report that quotes the match would
// republish the very string this gate exists to keep out of the repo.
function scanText(text, index) {
  const found = new Set();
  const normal = normalize(text);
  if (!normal) return found;
  const words = normal.split(" ");
  for (let start = 0; start < words.length; start++) {
    for (const size of index.wordSizes) {
      if (start + size > words.length) break;
      const phrase = words.slice(start, start + size).join(" ");
      const folded = phrase.toLowerCase();
      for (const candidate of folded === phrase ? [phrase] : [phrase, folded]) {
        if (!index.wordPrefilter.has(fnv1a(candidate))) continue;
        for (const label of index.wordDigests.get(sha256(candidate)) || []) found.add(label);
      }
    }
  }
  if (index.anyLengths.length) {
    const lower = normal.toLowerCase();
    for (const length of index.anyLengths) {
      for (let start = 0; start + length <= lower.length; start++) {
        const window = lower.slice(start, start + length);
        if (!index.anyPrefilter.has(fnv1a(window))) continue;
        for (const label of index.anyDigests.get(sha256(window)) || []) found.add(label);
      }
    }
  }
  return found;
}

// Only ever called for a file that already failed, so the second pass costs
// nothing in the normal case. A match can straddle a line break in wrapped
// prose, in which case no single line reproduces it and the report says so
// rather than inventing a line number.
function locateLines(text, index, labels) {
  const lines = text.split(/\r?\n/);
  const located = new Map(labels.map((label) => [label, []]));
  lines.forEach((line, offset) => {
    for (const label of scanText(line, index)) {
      if (located.has(label)) located.get(label).push(offset + 1);
    }
  });
  return located;
}

// SELF-TEST. The dangerous failure of a hashed denylist is silence: normalise
// or index it wrongly and it matches nothing, stays green forever, and leaks
// the whole time. These canaries are invented strings, safe in plaintext, and
// their digests are computed here at runtime rather than pinned, so they prove
// the live machinery rather than a copy of it. They run before any real file
// is read.
const canaryIndex = buildIndex([
  compileRule("canary word", "word", false, "Zzqcanary"),
  compileRule("canary phrase", "word", false, "Zzqcanary Holdings"),
  compileRule("canary domain", "word", false, "zzqcanary.example.test"),
  compileRule("canary cased", "word", true, "ZzqCased"),
  compileRule("canary glued", "any", false, "zzqglued"),
]);
const canaryFailures = [
  ["a whole word is matched", "the zzqcanary file", ["canary word"]],
  ["a word glued inside a longer word is not", "prezzqcanarypost here", []],
  ["punctuation between words is normalised away", "ZZQCANARY-HOLDINGS, inc", ["canary phrase", "canary word"]],
  ["a domain is matched inside a url", "see https://mail.zzqcanary.example.test/x now", ["canary domain", "canary word"]],
  ["a name is matched inside a filesystem path", "instances/zzqcanary/notes.json", ["canary word"]],
  ["a case-sensitive rule matches its own casing", "the ZzqCased row", ["canary cased"]],
  ["a case-sensitive rule ignores other casing", "the zzqcased row", []],
  ["a substring rule matches a glued value", "prefixzzqgluedsuffix", ["canary glued"]],
  ["ordinary prose matches nothing", "a perfectly ordinary sentence about nothing", []],
].filter(([, sample, want]) =>
  [...scanText(sample, canaryIndex)].sort().join("|") !== [...want].sort().join("|")
).map(([name]) => name);

const index = buildIndex(RULES);
const scanPath = (path) => [...scanText(path, index)];

// ---------------------------------------------------------------------------
const packageJson = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(resolve(ROOT, "package-lock.json"), "utf8"));
const reviewedBundles = new Map([
  ["@e965/xlsx", "0.20.3"],
  ["@imagemagick/magick-wasm","0.0.47"],
  ["@noble/ciphers", "2.4.0"],
  ["@noble/curves", "2.0.1"],
  ["@noble/hashes", "2.0.1"],
  ["@noble/post-quantum", "0.5.4"],
  ["@scure/base", "2.4.0"],
  ["age-encryption", "0.3.1"],
  ["fflate", "0.8.3"],
  ["postal-mime", "4.2.1"],
  ["unpdf", "1.8.1"],
]);
const packed = SCAN_ONLY ? { status: 0, stdout: "[]" } : spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  cwd: ROOT,
  encoding: "utf-8",
  // Windows resolves npm through npm.cmd. Current Node releases require batch
  // files to run through the platform shell; every argument here is fixed.
  shell: process.platform === "win32",
  timeout: 60_000,
});

let packMetadata = null;
let files = [];
try {
  packMetadata = JSON.parse(packed.stdout)?.[0] || null;
  files = packMetadata?.files?.map((entry) => entry.path) || [];
} catch {
  // The failure below includes npm's own diagnostic without inventing a second
  // parse error that hides the useful cause.
}
let bundleMetadataFailure = null;
let bundleCacheContentRoot = null;
if (!SCAN_ONLY && packMetadata) {
  try {
    bundleCacheContentRoot = resolveNpmCacheContentRoot(process.env);
    const localFixture = normalizeWindowsLocalPackMetadata(packMetadata);
    assertPackedBundleMetadata({
      root: ROOT,
      metadata: localFixture.metadata,
      cacheContentRoot: bundleCacheContentRoot,
    });
  }
  catch (error) {
    bundleMetadataFailure = error instanceof PackageBundleVerificationError
      ? error.code
      : "PACKAGE_BUNDLE_METADATA_INVALID";
  }
}

// Structural path denials, plus the identity rules applied to the path itself.
// The identity half used to be a literal first name in this regex; it is now
// the hashed denylist, which covers every identity rather than one, and leaves
// no plaintext in this file.
const forbidden = files.filter((path) =>
  /^(HANDOFF|WORKLOG)\.md$/i.test(path) ||
  /(^|\/)financial-brain-google-client\.json$/i.test(path) ||
  /(^|\/)(instances|eval\/baselines)(\/|$)/i.test(path) ||
  (/^eval\/golden\//i.test(path) && path !== "eval/golden/TEMPLATE.golden.json") ||
  /readiness|\.brain-(?:migration|ingest|drive-live-fixture)|brain-support-|support-bundle/i.test(path) ||
  scanPath(path).length
);
const expected = [
  // Shared Gmail readers and exact reviewed browser modules for the raw Worker upload.
  "ingest/office-readers.mjs",
  "ingest/pdf-result.mjs",
  "scripts/build-worker-gmail-attachments.mjs",
  "worker/src/lib/email-attachments.js",
  "worker/src/lib/gmail-attachment-extract.js",
  "worker/src/lib/gmail-attachment-refresh.js",
  "worker/src/lib/gmail-attachment-state.js",
  "worker/src/lib/gmail-shared/ics.mjs",
  "worker/src/lib/gmail-shared/rtf.mjs",
  "worker/src/lib/gmail-shared/bank-export.mjs",
  "worker/src/lib/gmail-shared/pptx.mjs",
  "worker/src/lib/gmail-shared/mbox.mjs",
  "worker/src/vendor/gmail-postal/address-parser.js",
  "worker/src/vendor/gmail-postal/base64-decoder.js",
  "worker/src/vendor/gmail-postal/base64-encoder.js",
  "worker/src/vendor/gmail-postal/boundary-stack.js",
  "worker/src/vendor/gmail-postal/chunk-writer.js",
  "worker/src/vendor/gmail-postal/decode-strings.js",
  "worker/src/vendor/gmail-postal/errors.js",
  "worker/src/vendor/gmail-postal/html-entities.js",
  "worker/src/vendor/gmail-postal/mime-node.js",
  "worker/src/vendor/gmail-postal/otp-token.js",
  "worker/src/vendor/gmail-postal/pass-through-decoder.js",
  "worker/src/vendor/gmail-postal/postal-mime.js",
  "worker/src/vendor/gmail-postal/qp-decoder.js",
  "worker/src/vendor/gmail-postal/text-format.js",
  "worker/src/vendor/gmail-postal/LICENSE.txt",
  "worker/src/lib/gmail-shared/archive.mjs",
  "worker/src/lib/gmail-shared/envelope-batching.mjs",
  "worker/src/lib/gmail-shared/extract.mjs",
  "worker/src/lib/gmail-shared/office-readers.mjs",
  "worker/src/lib/gmail-shared/pdf-result.mjs",
  "worker/src/lib/gmail-shared/quality.mjs",
  "worker/src/vendor/gmail-fflate.LICENSE.txt",
  "worker/src/vendor/gmail-fflate.mjs",
  "worker/src/vendor/gmail-inventory.json",
  "scripts/pdf-picture-build.mjs",
  "worker/src/lib/pdf-picture-decoders.js",
  "worker/src/vendor/pdfjs-jbig2.mjs",
  "worker/src/vendor/pdfjs-jbig2.LICENSE.txt",
  "worker/src/vendor/pdfjs-openjpeg.mjs",
  "worker/src/vendor/pdfjs-openjpeg.LICENSE.txt",
  "worker/src/vendor/gmail-pdfjs.mjs",
  "worker/src/vendor/gmail-unpdf.LICENSE.txt",
  "worker/src/vendor/gmail-unpdf.mjs",
  "worker/src/vendor/gmail-xlsx.LICENSE.txt",
  "worker/src/vendor/gmail-xlsx.mjs",
  "operations/release-promotion.mjs",
  "scripts/check-test-version-literals.mjs",
  "scripts/owner-smoke.mjs",
  "scripts/prepare-test-gate-cache.mjs",
  "scripts/gate-policy.mjs",
  "CHANGELOG.md",
  "README.md",
  "acceptance.mjs",
  "brain.mjs",
  "components/brain-mcp.mjs",
  "components/brain-mcp-runtime.mjs",
  "components/brain-http.mjs",
  "components/brain-think-date.mjs",
  // Shared closed schema used immediately before Worker JSON serialization
  // and again before the CLI accepts or renders a financial-picture receipt.
  "worker/src/lib/financial-picture-contract.js",
  "worker/src/lib/financial-contract-schema.js",
  "worker/src/lib/financial-money.js",
  "worker/src/lib/financial-snapshot-contract.js",
  "worker/src/lib/financial-answer-plan.js",
  "worker/src/lib/financial-evidence-store.js",
  "docs/FINANCIAL-CONTRACTS.md",
  "docs/CFO-TAX-EVIDENCE.md",
  "scripts/query-spans-probe.mjs",
  "worker/src/lib/query-timing.js",
  "worker/src/lib/entity-fact-answer.js",
  // 0.4.11 bank-to-books matching and tax-return possible-miss review. Reviewed
  // 2026-10-08 at integration: pure functions over the owner's own records, no
  // account, person or credential; the names scan matched only word fragments.
  "worker/src/lib/books-candidate-graph.js",
  "worker/src/lib/books-match.js",
  "worker/src/lib/tax-check-document.js",
  "worker/src/lib/tax-check-rules.js",
  "worker/src/lib/tax-check.js",
  "worker/src/lib/cfo-workflow.js",
  "worker/src/lib/cfo-tax-evidence.js",
  // Local digital tax-PDF field extraction (no network); reviewed 2026-10-08, fixtures invented.
  "ingest/tax-pdf.mjs",
  "components/brain-mcp-timing.mjs",
  "connectors/gmail.mjs",
  // Classifies a refused Gmail message so one refusal never freezes the
  // cursor; no credential, network or message-content output.
  // Listed at 0.4.30 integration.
  "operations/gmail-refusal.mjs",
  "connectors/imap.mjs",
  "connectors/imessage.mjs",
  "connectors/imessage-documents.mjs",
  "connectors/iphone-backup.mjs",
  "connectors/google-auth.mjs",
  "connectors/google-company-client.json",
  "connectors/google-connect-client.mjs",
  "connectors/calendar-delivery.mjs",
  "connectors/google-calendar.mjs",
  // Calendar cancellations are a metadata overlay that keeps the stored record;
  // the CLI side calls the owner's own Brain with the admin key it already
  // uses for ingest. Listed at 0.4.30 integration.
  "operations/calendar-cancellations.mjs",
  "operations/calendar-refresh-bridge.mjs",
  // Reviewed local safety state: digests and closed reasons, never event text.
  "operations/calendar-refusal.mjs",
  "worker/src/lib/calendar-cancellation.js",
  "worker/src/lib/calendar-refresh.js",
  "worker/src/lib/calendar-refresh-protocol.js",
  // The calendar by local day: the repeat rule, the question, the reading and
  // its words. They read saved events and hold product text, never owner data.
  "worker/src/lib/calendar-repeat.js",
  "worker/src/lib/calendar-question.js",
  "worker/src/lib/calendar-days.js",
  "worker/src/lib/calendar-words.js",
  "worker/src/lib/calendar-answer.js",
  "components/brain-mcp-calendar.mjs",
  // Single dates of a repeating event that were called off: ids and dates only.
  "worker/src/lib/calendar-single-dates.js",
  "operations/calendar-single-dates.mjs",
  "connectors/google-drive.mjs",
  "connectors/keychain-write.exp",
  "connectors/zoom.mjs",
  "connectors/whatsapp.mjs",
  "docs/ARCHITECTURE.md",
  "docs/google-oauth-setup.md",
  "docs/google-cloud-connect.md",
  "docs/microsoft-cloud-connect.md",
  "docs/google-free-routes/OWNER-SETUP.md",
  "operations/google-connection.mjs",
  "operations/cloud-google-connect.mjs",
  "operations/cloud-microsoft-connect.mjs",
  "docs/drive-incremental-recovery.md",
  "docs/account-kind-reviews.md",
  "docs/COMPETITIVE-BENCHMARK.md",
  "docs/CONNECTOR-BACKLOG.md",
  "docs/ENGINEERING-STANDARDS.md",
  "docs/EVALUATION.md",
  "docs/MAINTAINER.md",
  "docs/OWNER-WORKSPACE-API.md",
  "docs/RECOVERY.md",
  "docs/LEGACY-SUPABASE-EXIT.md",
  "docs/README-developer.md",
  "docs/bank-connection-recovery.md",
  "docs/help/clean-my-brain.md",
  "docs/decisions/000-template.md",
  "docs/decisions/001-cloudflare-native-standard.md",
  "docs/decisions/002-paused-bootstrap-acceleration.md",
  "docs/decisions/003-staged-source-onboarding.md",
  "docs/decisions/004-version-scoped-release-scope.md",
  "docs/decisions/005-phased-disposable-deployment-proof.md",
  "docs/decisions/006-pin-supervised-install-contract-v2.md",
  "docs/decisions/007-rehome-update-006-arm64-clause.md",
  "docs/decisions/008-rehome-update-025-breadth-into-update-044.md",
  "docs/decisions/009-bind-install-doorway-to-release-state.md",
  "docs/decisions/010-separate-install-and-update-doorway-state.md",
  "docs/decisions/README.md",
  "doctor.mjs",
  "eval/brain-client.mjs",
  "eval/corpus-contract.mjs",
  "eval/eval.config.json",
  "eval/golden/TEMPLATE.golden.json",
  "eval/golden-20.mjs",
  "eval/golden-validation.mjs",
  "eval/profile.mjs",
  "eval/run.mjs",
  "eval/schema/corpus-contract-v1.schema.json",
  "eval/schema/eval-suite-v2.schema.json",
  "eval/schema/gate-policy-v1.schema.json",
  "eval/schema/run-artifact-v2.schema.json",
  "eval/scorer.mjs",
  "ingest/bank-export.mjs",
  "ingest/doc-date.mjs",
  "ingest/envelope-batching.mjs",
  "ingest/extract.mjs",
  "ingest/facebook-messenger-export.mjs",
  "ingest/ics.mjs",
  "ingest/formats.mjs",
  // Reviewed local MIME attachment extraction: shared bounded parsers, scanned
  // text/provenance only; no retained bytes, credentials or account fixtures.
  "ingest/email-attachments.mjs",
  "ingest/mbox.mjs",
  "ingest/ocr-client.mjs",
  "ingest/ocr-spend.mjs",
  "ingest/ocr.mjs",
  "ingest/outcome.mjs",
  "ingest/unread-inputs.mjs",
  "ingest/message-session.mjs",
  "ingest/page-image.mjs",
  "ingest/picture-retry.mjs",
  "ingest/page-print.mjs",
  "ingest/pdf-child.mjs",
  "ingest/quality.mjs",
  "ingest/rtf.mjs",
  "ingest/run.mjs",
  // Metadata-only cloud availability and its fixed Windows native probe.
  "ingest/cloud-availability.mjs",
  "ingest/cloud-metadata.ps1",
  // Physical selected-root consent, metadata inventory and read verification.
  "ingest/chosen-root.mjs",
  // Reads saved sheets once more after a repair of the sheet reader; file names only.
  "ingest/sheet-reread.mjs",
  "ingest/sms-backup.mjs",
  // Append-only journal beside one large saved progress file.
  "ingest/state-journal.mjs",
  "ingest/whatsapp-export.mjs",
  "manifest.schema.json",
  "migrations/d1/0001_install_state.sql",
  "migrations/d1/0002_llm_call_log.sql",
  "migrations/d1/0003_sources.sql",
  "migrations/d1/0004_corpus.sql",
  "migrations/d1/0005_vector_id.sql",
  "migrations/d1/0006_freshness.sql",
  "migrations/d1/0007_filter_metadata.sql",
  "migrations/d1/0008_vector_delete_outbox.sql",
  "migrations/d1/0009_document_content_hash_index.sql",
  "migrations/d1/0010_vector_outbox_generation.sql",
  "migrations/d1/0011_vector_drain_lease.sql",
  "migrations/d1/0012_vector_visibility_receipts.sql",
  "migrations/d1/0013_accelerated_vector_bootstrap.sql",
  "migrations/d1/0014_owner_passkeys.sql",
  "migrations/d1/0015_grants.sql",
  "migrations/d1/0016_zones.sql",
  "migrations/d1/0017_financial_ledger.sql",
  "migrations/d1/0018_bank_feed.sql",
  "migrations/d1/0019_mcp_connector_oauth.sql",
  "migrations/d1/0020_extraction_provenance.sql",
  "migrations/d1/0021_owner_workspace.sql",
  "migrations/d1/0022_document_access_passkey_observability.sql",
  "onboarding/00-pre-install-interview.md",
  "onboarding/01-intake-RUNBOOK.md",
  "onboarding/01-intake-questionnaire.md",
  "onboarding/02-client-effort-and-timeline.md",
  "onboarding/03-kickoff-and-checkins.md",
  "onboarding/04-what-it-can-and-cannot-answer.md",
  "onboarding/05-handoff-and-revocation.md",
  "onboarding/06-runbook-top-ten-failures.md",
  "onboarding/07-ingest-source-matrix.md",
  "onboarding/08-provisioning-prerequisites.md",
  "onboarding/09-technician-setup-and-rehearsal.md",
  "onboarding/10-client-onboarding-scorecard.md",
  "onboarding/11-windows-onboarding-rehearsal.md",
  "onboarding/12-custom-api-source-setup.md",
  // Generic synthetic-only Windows rehearsal launcher. Reviewed 2026-09-11:
  // accepts only a commit SHA, refuses elevation, a different directory,
  // checkout drift, and old Node, then starts the public local fixture. It has
  // no manifest, account, credential, provider, deployment, or live-data input.
  "onboarding/start-windows-rehearsal.ps1",
  "onboarding/client-experience/ACCEPTANCE-AND-HANDOFF.md",
  "onboarding/client-experience/DATA-PROTECTION-DRAFT.md",
  "onboarding/client-experience/README.md",
  "onboarding/client-experience/SUPPORT-AND-OFFLINE.md",
  "onboarding/client-experience/TECHNICIAN-RUNBOOK.md",
  "onboarding/client-experience/support-profile.example.json",
  "onboarding/client-experience/support-profile.schema.json",
  "operations/admin-key-file.mjs",
  "operations/admin-key-persistence.mjs",
  "operations/answer-setup-copy.mjs",
  "operations/answer-setup.mjs",
  "operations/update-key-preflight.mjs",
  "operations/brain-lifecycle-lock.mjs",
  // Per-user lock-folder fallback for shared Windows machines; reads only
  // the local account's own folders, no credential or network input.
  // Listed at 0.4.30 integration.
  "operations/brain-lock-root.mjs",
  // Workers.dev address reservation helper: the caller supplies the
  // credential-bound transport and its output passes the secret scanner.
  // Listed at 0.4.30 integration.
  "operations/workers-subdomain.mjs",
  "operations/daily-refresh-observation.mjs",
  "operations/daily-help-intake.mjs",
  // Content-free durable dispatch intent is required by the migration runner.
  "operations/migration-statement-intent.mjs",
  // One structural validator keeps update, migrate, status, and repair honest.
  "operations/migration-ledger.mjs",
  "operations/upgrade-bookmark.mjs",
  // Database-bound document-presence witness for safe empty-install acceptance.
  "operations/update-acceptance-policy.mjs",
  // Windows default-browser hand-off (the previous release GBROWSER): validates https/http/mailto URIs, no credentials, no network.
  "operations/desktop-browser.mjs",
  "operations/update-corpus-guard.mjs",
  "operations/daily-refresh-plan.mjs",
  "operations/daily-source-coverage.mjs",
  "operations/daily-catchup.mjs",
  "operations/daily-refresh-run.mjs",
  // Fixed Windows Script Host file that starts the daily without a window. It
  // holds no path, credential or network call and only passes on its argument.
  "operations/daily-refresh-host.js",
  "operations/bank-feed-daily.mjs",
  "operations/bank-feed-status.mjs",
  "operations/bank-custody-command.mjs",
  "operations/clean-brain.mjs",
  "operations/clean-brain-codes.mjs",
  "operations/daily-refresh-scheduler.mjs",
  "operations/manifest-daily-transaction.mjs",
  "operations/manifest-settings-lock.mjs",
  "operations/windows-task-contract.mjs",
  "operations/windows-repeating-task.mjs",
  "operations/windows-mail-refresh.mjs",
  "operations/windows-update-bridge.mjs",
  "operations/windows-current-launchers.mjs",
  "operations/windows-command-line.mjs",
  "operations/windows-runtime-context.mjs",
  // Current-user sign-in console: fixed helper, non-secret profile argv,
  // allowlisted environment, no captured output, no manifest or token handoff.
  "operations/windows-update-signin.mjs",
  "operations/windows-update-signin-cli.mjs",
  "operations/windows-wrangler-keyring.mjs",
  "operations/feed-folders.mjs",
  "operations/client-map.mjs",
  "operations/monthly-pack.mjs",
  "operations/wrangler-oauth.mjs",
  "operations/wrangler-runtime-contract.mjs",
  "operations/claude-workspace.mjs",
  "operations/chat-summaries-command.mjs",
  "operations/claude-skill.mjs",
  "operations/local-assistant-repair.mjs",
  "operations/repair/guard.mjs",
  "operations/repair/ledger.mjs",
  "operations/repair/runner.mjs",
  // Generic read-only continuity auditor. Reviewed 2026-09-11 for local path,
  // manifest/resource/source identity, credential-store error, and ambient
  // environment disclosure. Its public report is constrained to fixed status,
  // bounded counts and booleans, and static next-step copy; it performs no
  // install, repair, provider refresh, scheduler change, or Brain mutation.
  "operations/machine-continuity.mjs",
  "operations/provenance-repair.mjs",
  // One-owner-selected-original provenance lane. The pure contract has no
  // credential or I/O authority; the orchestrator keeps every private value
  // behind the leased, authenticated boundary and prints a closed receipt.
  "operations/provenance-target-repair.mjs",
  "operations/provenance-target-cli.mjs",
  // Saved exact-removal approval and runtime binding shared by ingest and
  // independently approved structural repair. No instance state ships.
  "operations/ingest-removal-plan.mjs",
  "operations/load-removal-review.mjs",
  "operations/removal-review-policy.mjs",
  "operations/removal-causes.mjs",
  "operations/ingest-finalization-retry.mjs",
  "operations/provenance-source-assessment.mjs",
  // Held Windows x64 first-source lane. The pure orchestrator owns no I/O; its
  // public receipts omit manifest, source, locator, query, and content. The
  // native gate runs one fixed system PowerShell probe before private reads.
  "operations/first-source-file.mjs",
  "operations/windows-native-architecture.mjs",
  // Local-only exact installed-package preview. It accepts one sealed runtime
  // digest and emits only bounded version/runtime/plan identities; it has no
  // credential, network, browser, update, or workspace-write capability.
  "operations/update-preview.mjs",
  // Fixed fictional field fixture. It has no corpus/path/credential input or
  // live transport and emits only an aggregate plan or D1-count receipt.
  "operations/disposable-recovery-seeder.mjs",
  // Strict private receipt validator for the fixed synthetic deployment. It
  // stores only hashes, counts, opaque provider version identities, and
  // reviewed resource-contract booleans; it owns no provider transport.
  "operations/disposable-recovery-deployment-receipt.mjs",
  // Owner-only append journal for each fixed source/target mutation. Only
  // request/result hashes and closed provider metadata cross this boundary.
  "operations/disposable-recovery-deployment-journal.mjs",
  // Narrow direct API transport for exact Worker version/deployment writes and
  // bounded readback. It is not itself a field-run authorization surface.
  "operations/cloudflare-disposable-deployment-transport.mjs",
  // Fixed-campaign provider. It loads only package-pinned Worker modules,
  // inherits the closed secret-name set, resolves the account token only from
  // macOS Keychain, and uses the narrow transport above.
  "operations/cloudflare-disposable-deployment-provider.mjs",
  // Provider-neutral fixed-campaign orchestration core. It reserves
  // owner-only ambiguity markers before its adapter can be created.
  "operations/disposable-recovery-field-deploy.mjs",
  // Shipped split dispatcher. Preview is local-only, preflight is GET-only,
  // and source A2 and target A4 mutations cannot be combined or exchange
  // approvals. It accepts no credential or token argument and refuses Windows.
  "operations/disposable-recovery-field-deploy-cli.mjs",
  // Fixed A1/A3 provisioning and the private manifest/receipt cross-reader
  // used to pass immutable resource identities into the campaign ladder.
  "operations/disposable-recovery-field-provision.mjs",
  // Closed A12 acceptance validator. It binds the exact active target and its
  // private aggregate evidence without adding provider mutation authority.
  "operations/disposable-recovery-field-acceptance.mjs",
  // K0 creates only the four fixed disposable values after a local preview;
  // reset is separately previewed and approved. Values never enter argv,
  // output, or receipts.
  "operations/disposable-recovery-field-keychain-prep.mjs",
  "operations/disposable-recovery-field-keychain-prep-cli.mjs",
  // A12 evaluates only the exact active disposable target and emits one
  // owner-private aggregate receipt. It has no corpus or provider mutation.
  "operations/disposable-recovery-target-eval.mjs",
  "operations/disposable-recovery-target-eval-cli.mjs",
  // Fixed A13-A16 deletion child and receipt-bound broker. They accept only
  // the two campaign roles, journal before DELETE, and require exact custody
  // and absence evidence before advancing.
  "operations/cloudflare-disposable-teardown-provider.mjs",
  "operations/disposable-recovery-field-teardown.mjs",
  "operations/disposable-recovery-field-teardown-cli.mjs",
  // A17 cross-binds the completed A12/A14/A16 evidence and can remove only
  // four fixed campaign Keychain items while retaining the shared token and
  // required private evidence. It is implemented offline and locally
  // fixture-tested, but remains held, unfielded, and uncertified. It has no
  // field or live proof and grants no release authority.
  "operations/disposable-recovery-field-closeout-journal.mjs",
  "operations/disposable-recovery-field-closeout-terminal-anchor.mjs",
  "operations/disposable-recovery-field-closeout.mjs",
  "operations/disposable-recovery-field-closeout-cli.mjs",
  "operations/recovery-artifact-residue-policy.mjs",
  // Exact 6,001-document field transport. It accepts no corpus/source selector,
  // reserves an owner-only pending receipt before credential/provider work,
  // and uses only the locked runtime plus manifest-bound disposable source.
  "operations/disposable-recovery-field-seed.mjs",
  // Owner-only aggregate field receipts. The helper durably reserves one
  // pending path before any live action, leaves the final path absent until
  // no-replace publication, and refuses ambiguous replacement or recovery state.
  "operations/private-aggregate-receipt.mjs",
  "operations/private-update-command.mjs",
  "operations/private-update-offer.mjs",
  "operations/private-update-package.mjs",
  "operations/private-update-recovery.mjs",
  "operations/private-update-runtime.mjs",
  "operations/private-update-swap.mjs",
  // Saved, credential-free executable closure for the existing update transaction.
  "operations/pending-update-recovery.mjs",
  // Which answers count as busy while an update reads. No credential, transport or saved data.
  "operations/patient-update-reads.mjs",
  // Claude Code connection discovery and the structural trust gate for
  // connections an earlier installer wrote (0.4.6 up to the running version).
  // They read .claude.json and installer package metadata only; no credential.
  "operations/claude-mcp-discovery.mjs",
  "operations/mcp-prior-runtime.mjs",
  "operations/stable-launcher.mjs",
  "operations/stable-runtime.mjs",
  // Shared byte contract for a normalized install-state prefix plus one direct
  // D1 data export. It owns no credential, provider, or command transport.
  "operations/recovery-content-fingerprint.mjs",
  // Provider-neutral encrypted multipart recovery. No transport or key lookup.
  "operations/recovery-multipart.mjs",
  "operations/recovery-sql-parts.mjs",
  "operations/rename-retry.mjs",
  // Reviewed v0.4.8 campaign contracts. Seven are dependency-free or pure
  // hash/shape validators. The teardown D1 proof accepts only an injected,
  // already approved Wrangler boundary, fixes every permitted read/export
  // argument, retains no provider payload, and owns no credential resolution.
  // Together they contain only the public synthetic campaign identifiers,
  // closed secret names, aggregate proofs, and fail-closed validation logic.
  "operations/v048-d1-deletion-state-contract.mjs",
  "operations/v048-disposable-campaign-contract.mjs",
  "operations/v048-exclusive-resource-custody-contract.mjs",
  "operations/v048-target-eval-immutability-contract.mjs",
  "operations/v048-teardown-d1-content-proof.mjs",
  "operations/v048-vectorize-mutation-quiescence-contract.mjs",
  "operations/v048-worker-reference-contract.mjs",
  "operations/v048-worker-version-contract.mjs",
  // Aggregate-only local OCR planner. Reviewed 2026-09-12 for filename, path,
  // content, parser-error, hash, credential, and root-identity disclosure. Its
  // exact schema contains only counts, policy/model/pricing values, ranges,
  // typed unknowns, application-action false flags, and file-provider unknowns;
  // the policy module owns no I/O or external capability.
  "operations/ocr-preflight.mjs",
  // Reviewed read-only Optimize inventory client. It accepts no literal key,
  // validates HTTPS before resolving the protected credential, refuses
  // redirects, and sends only bounded exact filters to the Brain data plane.
  "operations/financial-picture.mjs",
  "operations/ledger-rekey.mjs",
  "operations/ledger-account-kind.mjs",
  "operations/content-refresh-dates.mjs",
  "operations/cloudflare-token-store.mjs",
  // Generic brain check modules. Reviewed 2026-09-05: categories and fixtures
  // are synthetic, with no client identity or credential material.
  "operations/provenance.mjs",
  "operations/contradiction-sweep.mjs",
  "operations/check-probes.mjs",
  "operations/check-run.mjs",
  // Reviewed release enforcement, generic preflight and frozen-fence recovery.
  "docs/UPDATE-AUDIT.md",
  "docs/PLAID-RELEASE-GATE.md",
  "docs/update-incidents.json",
  "operations/cli-guidance.mjs",
  "scripts/audit-updates.mjs",
  "scripts/reproduce-frozen-vector-fence.mjs",
  "scripts/run-approved-release-update.mjs",
  "scripts/run-test-chain.mjs",
  "scripts/test-release-workflow-contract.mjs",
  // Minimal non-secret CI transport for the exact archive-derived update
  // runtime identity. Its schema contains only source/package digests, counts,
  // and the fixed identity scheme; it owns no credential or provider access.
  "scripts/runtime-identity-receipt.mjs",
  "scripts/verify-package-bundles.mjs",
  "scripts/verify-release-assets.mjs",
  "scripts/set-google-company-client.mjs",
  "tools/preflight.ps1",
  "tools/preflight.sh",
  "worker/src/lib/vector-fence-probe.js",
  "worker/src/lib/version.js",
  // Release-line scripts, now shipped because scripts/ is in package files.
  "scripts/check-install-page-version.mjs",
  "scripts/check-private-offer-release-key.mjs",
  // Public metadata authoring only; all private-key transport stays in the stdin signer.
  "scripts/create-unsigned-private-offer.mjs",
  // Stdin-only maintainer signer; no key generation, key files or credential lookup.
  "scripts/sign-private-offer.mjs",
  // Dependency-free literal oracle for the two public supervised-install guides.
  // It performs no I/O and carries only reviewed public URLs, no credential or owner data.
  "scripts/supervised-install-guide-oracle.mjs",
  "scripts/customer-hiccup-lab.mjs",
  "scripts/onboarding-sandbox.mjs",
  "scripts/teardown-test-brain.mjs",
  // Tier 1 of the install SOP. Reads only public financialbrain.ai URLs and
  // writes only into a caller-supplied temp dir. Reviewed for private identity
  // and live credentials before allowlisting: it names no account, no resource,
  // and no token, and it takes every value it checks from the published
  // contract rather than carrying one.
  "operations/npm-cli-runtime.mjs",
  "scripts/install-from-public-contract.mjs",
  "scripts/invoke-public-npm-install.ps1",
  "scripts/windows-public-install-breakaway.cs",
  "scripts/windows-public-update-handoff.ps1",
  "scripts/windows-public-update-worker.ps1",
  "operations/windows-update-prefix.mjs",
  "operations/windows-update-shadow.mjs",
  // Ported from the field line 2026-09-03. Reviewed for private identity and
  // live credentials before allowlisting; both scans clean.
  "CHANGELOG.md",
  "brain.mjs",
  "connectors/catalog.mjs",
  // Supervised meeting export modules carry no account default or acquisition capability.
  "connectors/granola-records.mjs",
  "connectors/granola-export.mjs",
  "connectors/granola-export-reader.mjs",
  "connectors/dropbox.mjs",
  // Reviewed user-linked root discovery; no account defaults or credentials.
  "connectors/dropbox-root.mjs",
  "connectors/hubspot.mjs",
  "connectors/microsoft-file-retry.mjs",
  "connectors/microsoft-graph.mjs",
  "connectors/microsoft-mail-attachments.mjs",
  "connectors/microsoft-mail-transition.mjs",
  // Microsoft civil-time rendering and the settled add-only rules, plus the
  // retained-status overlay; constants and pure functions, no credential or
  // network input. Listed at 0.4.30 integration.
  "connectors/microsoft-time.mjs",
  "connectors/microsoft-week1-rules.mjs",
  "worker/src/lib/microsoft-retained-status.js",
  "connectors/notion.mjs",
  "connectors/offline-rehearsal.mjs",
  "connectors/provider-file.mjs",
  "connectors/provider-oauth.mjs",
  "connectors/provider-runtime.mjs",
  "connectors/provider-sync.mjs",
  // 0.4.11 QuickBooks Desktop, edition guard and refresh schedule. Reviewed
  // 2026-10-08 at integration: synthetic fixtures only, no account, company,
  // person or credential; the names scan matched only fragments inside code words.
  "connectors/quickbooks-desktop-binding.mjs",
  "connectors/quickbooks-desktop-map.mjs",
  "connectors/quickbooks-desktop.mjs",
  "connectors/quickbooks-edition-guard.mjs",
  "connectors/quickbooks-edition-probe.mjs",
  "connectors/quickbooks-guard.mjs",
  "operations/quickbooks-desktop-bridge.mjs",
  "operations/quickbooks-desktop-helper.cs",
  "operations/quickbooks-desktop-requests.json",
  "operations/quickbooks-desktop-signed.mjs",
  "operations/qbd-reader/FinancialBrainQuickBooksReader.cs",
  "operations/qbd-reader/broker.mjs",
  "operations/qbd-reader/company-queue.mjs",
  "operations/qbd-reader/daily-capture.mjs",
  "operations/qbd-reader/qbxml.mjs",
  "operations/qbd-reader/vendor-closing.mjs",
  "operations/qbd-reader/xml.mjs",
  "operations/qbd-reader/read-upload-grant.ps1",
  "operations/qbd-reader/UPLOAD.md",
  "operations/quickbooks-schedule-binding.mjs",
  "operations/quickbooks-schedule-state.mjs",
  "operations/quickbooks-schedule.mjs",
  "scripts/qbd-field-acceptance.mjs",
  "scripts/qbd-helper-il-check.mjs",
  "connectors/quickbooks-online.mjs",
  "connectors/quickbooks-records.mjs",
  "connectors/slack.mjs",
  "ingest/archive.mjs",
  "ingest/linkedin-export.mjs",
  "ingest/pptx.mjs",
  "migrations/d1/0023_support_sessions.sql",
  "migrations/d1/0024_agent_action_receipts.sql",
  "migrations/d1/0025_zoom_deliveries.sql",
  "migrations/d1/0026_plaid_durability.sql",
  "migrations/d1/0027_public_request_quotas.sql",
  "migrations/d1/0028_vector_retry_state.sql",
  "migrations/d1/0029_plaid_provider_outcomes.sql",
  "migrations/d1/0030_plaid_account_entity_assignments.sql",
  "migrations/d1/0031_owner_bank_import.sql",
  "migrations/d1/0032_quickbooks_oauth_intents.sql",
  "migrations/d1/0033_zone_inheritance.sql",
  "migrations/d1/0034_document_source_inventory.sql",
  "migrations/d1/0035_plaid_sync_custody.sql",
  "migrations/d1/0036_vector_projection_events.sql",
  "migrations/d1/0037_memory_supersessions.sql",
  "migrations/d1/0038_source_run_coverage.sql",
  "migrations/d1/0039_document_provenance_assessment.sql",
  "migrations/d1/0040_source_failure_evidence.sql",
  "migrations/d1/0041_owner_financial_map.sql",
  "migrations/d1/0042_source_original_observations.sql",
  "migrations/d1/0043_source_original_result_bindings.sql",
  "migrations/d1/0044_source_original_result_family_receipts.sql",
  "migrations/d1/0045_source_original_accepted_resolutions.sql",
  "migrations/d1/0046_source_original_observation_authority_chain.sql",
  "migrations/d1/0047_ocr_page_idempotency.sql",
  "migrations/d1/0048_custom_api_source.sql",
  "migrations/d1/0049_simplefin_bank_feed.sql",
  "migrations/d1/0050_bank_activity_refresh_generation.sql",
  "migrations/d1/0051_simplefin_window_revisions.sql",
  "migrations/d1/0052_ingest_removal_generation.sql",
  "migrations/d1/0053_financial_evidence.sql",
  "migrations/d1/0054_daily_evidence.sql",
  "migrations/d1/0055_fin_account_links.sql",
  "migrations/d1/0056_content_date_refresh_receipts.sql",
  "migrations/d1/0057_bank_provider_transition.sql",
  "migrations/d1/0058_fin_account_kind_reviews.sql",
  "migrations/d1/0059_document_family_index.sql",
  "migrations/d1/0060_simplefin_account_identity.sql",
  "migrations/d1/0061_balance_position_evidence.sql",
  "migrations/d1/0062_fin_expectations.sql",
  "migrations/d1/0063_bank_feed_health.sql",
  "migrations/d1/0064_plaid_retry_floor.sql",
  "migrations/d1/0065_retained_ingest_stages.sql",
  "migrations/d1/0066_plaid_item_replacement.sql",
  "migrations/d1/0067_plaid_occurrence_lineage.sql",
  "migrations/d1/0068_plaid_pending_observation_retirement.sql",
  "migrations/d1/0069_fin_transactions_uid_index.sql",
  "migrations/d1/0070_owner_removals.sql",
  "migrations/d1/0071_support_session_signout.sql",
  "migrations/d1/0072_gmail_saved_proof_witness.sql",
  "migrations/d1/0073_commit_boundary.sql",
  "migrations/d1/0074_google_cloud_consent.sql",
  "migrations/d1/0075_google_cloud_refresh.sql",
  "operations/bank-access-wrapping-key.mjs",
  // Generic owner-present bank secret custody. Reviewed 2026-09-17: takes only
  // injected list, write, and hidden-prompt callbacks; refuses ambient values
  // and reports secret names, never values.
  "operations/bank-feed-owner-secrets.mjs",
  "operations/bank-provider-command.mjs",
  "operations/custom-api-clipboard.mjs",
  "operations/custom-api-known-moves.mjs",
  "operations/bootstrap-status.mjs",
  // Generic local timing helper. It receives only injected clock/scheduler
  // callbacks and timestamps, with no filesystem, credential, network, or
  // instance inputs.
  "operations/continuous-observation-clock.mjs",
  "operations/cloudflare-account-bootstrap.mjs",
  "operations/cloudflare-device-approval.mjs",
  "operations/cloudflare-keyring-guidance.mjs",
  "operations/cloudflare-oauth-session.mjs",
  "operations/wrangler-named-device-cli.mjs",
  "operations/wrangler-named-device.mjs",
  // Saves the Brain address next to the install record (atomic write, mode 0600);
  // reads no credential and calls no network. Listed at 0.4.30 integration.
  "operations/brain-domain-save.mjs",
  // Owner text for a failed Gmail refresh: fixed product copy only, never the
  // exception text; no filesystem, credential or network calls.
  // Listed at 0.4.30 integration.
  "operations/gmail-failure.mjs",
  "operations/command-display.mjs",
  "operations/zone-assignment-retry.mjs",
  // Bounded retry for one inventory page. Takes only an injected request,
  // sleep and status predicate, with no filesystem or credential inputs.
  "operations/source-family-inventory-retry.mjs",
  "operations/source-inventory-pages.mjs",
  // Response-shape classifier for a Cloudflare D1 reset. Takes only a
  // response body, with no filesystem, credential, network, or instance inputs.
  "operations/d1-transient-fault.mjs",
  "operations/off-provider-backup.mjs",
  "operations/plaid-sandbox-runner.mjs",
  "operations/provider-scheduler.mjs",
  "operations/quickbooks-callback-client.mjs",
  "operations/recovery-artifact-crypto.mjs",
  "operations/windows-dpapi-session.mjs",
  "privacy/credential-dispositions.json",
  "privacy/history-baseline.json",
  // Reviewed metadata for exact founder-approved history classifications;
  // contains object IDs and generic approval text, with no matched identity.
  "privacy/privacy-history-exceptions.json",
  "privacy/public-refs.json",
  "privacy/reviewed-package-bundles.json",
  "scripts/build-windows-onboarding-kit.mjs",
  "scripts/build-worker-bank-export.mjs",
  "scripts/build-worker-upload-extract.mjs",
  "scripts/field-prepare.mjs",
  // Parallel runner for the ordered test chain (test tool; reads the chain
  // list and runs local node processes only). Listed at 0.4.30 integration.
  "scripts/run-test-chain-parallel.mjs",
  "scripts/lib/readback-secret-scan.mjs",
  "scripts/operational-fault-lab.mjs",
  "scripts/privacy-identity.mjs",
  "scripts/recovery-bank-safety-lab.mjs",
  "scripts/scan-git-history-privacy.mjs",
  "scripts/windows-dpapi-release-gate.mjs",
  "worker/build-src/lib/upload-extract.js",
  // Separate role reader and metadata-only boundary; ordinary reader stays intact.
  "worker/src/lib/ledger-answer-role.js",
  "worker/src/lib/ledger-intent-role.js",
  "worker/src/lib/ledger-intent-scope-role.js",
  "worker/src/lib/ledger-role-boundary.js",
  "worker/src/lib/agent-action-receipts.js",
  "worker/src/lib/agent-authority.js",
  "worker/src/lib/bank-activity-doc.js",
  "worker/src/lib/bank-export.js",
  "worker/src/lib/bank-feed-profiles.js",
  "worker/src/lib/bank-provider-transition.js",
  "worker/src/lib/ingestion-outcome.js",
  "worker/src/lib/install-smoke.js",
  "worker/src/lib/owner-bank-import.js",
  "worker/src/lib/plaid-account-entities.js",
  "worker/src/lib/plaid-bank-feed.js",
  "worker/src/lib/plaid-connection-review.js",
  "worker/src/lib/plaid-protocol.js",
  "worker/src/lib/plaid-sync-lease.js",
  "worker/src/lib/provider-sync.js",
  // Closed Dropbox error vocabulary and masked local-cursor evidence only.
  "worker/src/lib/dropbox-errors.js",
  "worker/src/lib/dropbox-configuration.js",
  "worker/src/lib/public-request-guard.js",
  "worker/src/lib/qbo-bank-reconciliation.js",
  "worker/src/lib/quickbooks-callback-crypto.js",
  "worker/src/lib/quickbooks-balance.js",
  // Pure observed-money and label boundaries. No I/O, owner data or secrets.
  "worker/src/lib/quickbooks-label.js",
  "worker/src/lib/quickbooks-money.js",
  "worker/src/lib/monthly-report-pack.js",
  "worker/src/lib/monthly-report-answer.js",
  "worker/src/lib/monthly-report-contract.js",
  "worker/src/lib/monthly-report-reconcile.js",
  "worker/src/lib/monthly-report-store.js",
  "worker/src/lib/money-veto.js",
  "worker/src/lib/money-recall.js",
  "worker/src/lib/temporal-guard.js",
  "worker/src/lib/quickbooks-open-items.js",
  "worker/src/lib/quickbooks-oauth-callback.js",
  "worker/src/lib/reliability-alerts.js",
  "worker/src/lib/source-receipt.js",
  // Closed counts only: no provider text, paths, names or document identities.
  "worker/src/lib/local-cloud-waiting.js",
  "worker/src/lib/unread-inputs.js",
  "worker/src/lib/source-coverage.js",
  // Owner-only D1 source inventory. Reviewed for raw locator, credential,
  // entity/year inference, and package identity disclosure before allowlisting.
  "worker/src/lib/source-inventory-api.js",
  "worker/src/lib/source-inventory-scan.js",
  "worker/src/lib/source-inventory-merge.js",
  "worker/src/lib/source-original-observation.js",
  // Sealed owner map with opaque row references and passkey-only activation.
  "worker/src/lib/owner-financial-map.js",
  // Deterministic offline intent detector plus the reviewed guidance wording
  // for an entity/account status question. No corpus content, no credential,
  // no ledger value: it carries candidate labels and the possible-mention
  // state only, and every string in it is fixed product copy.
  "worker/src/lib/financial-map-interview.js",
  "worker/src/lib/financial-map-question.js",
  "worker/src/lib/support-access.js",
  "worker/src/lib/tax-qbo-reconciliation.js",
  "worker/src/lib/update-status.js",
  "worker/src/lib/upload-extract.js",
  "worker/src/lib/zoom-deliveries.js",
  "operations/session-signing-key.mjs",
  "operations/source-ingest-lock.mjs",
  // Isolated source-writer contract and CLI flag parser: generic bindings only,
  // no account, credential or instance values. Migration grants nothing by default.
  "operations/source-ingest-grant.mjs",
  "operations/source-ingest.mjs",
  "worker/src/lib/source-ingest.js",
  "migrations/d1/0086_source_ingest.sql",
  "migrations/d1/0087_fin_transactions_posted_on_index.sql",
  // Owner report infrastructure contains only generic code/schema/guidance.
  // Private recipes live in the owner's D1; results are private runtime output.
  "docs/SAVED-REPORTS.md",
  "migrations/d1/0088_owner_reports.sql",
  "migrations/d1/0089_plaid_transfer_evidence.sql",
  "migrations/d1/0090_monthly_report_packs.sql",
  "migrations/d1/0091_source_progress.sql",
  "migrations/d1/0092_provider_signin.sql",
  "migrations/d1/0093_bank_balance_checks.sql",
  "migrations/d1/0094_drive_account_identity.sql",
  "migrations/d1/0095_answer_selfcheck_newest.sql",
  "migrations/d1/0096_connector_save_consent.sql",
  "migrations/d1/0097_answer_selfcheck_citation_index.sql",
  "migrations/d1/0099_microsoft_cloud.sql",
  "migrations/d1/0100_cloud_sync_status.sql",
  "migrations/d1/0101_history_load.sql",
  "migrations/d1/0102_conversation_summaries.sql",
  "migrations/d1/0103_conversation_summaries_on_request.sql",
  "migrations/d1/0104_owner_saved_images.sql",
  "migrations/d1/0105_feed_replaces_import.sql",
  "migrations/d1/0106_folder_photo_originals.sql",
  "ingest/folder-photo.mjs",
  "ingest/photo-pages.mjs",
  "worker/src/lib/folder-photo-original.js",
  "worker/src/lib/storage.js",
  "worker/src/lib/folder-photo-format.js",
  "worker/src/lib/saved-report-contract.js",
  "worker/src/lib/saved-reports.js",
  "operations/technician-setup.mjs",
  "operations/rag-proxy-key.mjs",
  "operations/curated-dual-sync.mjs",
  "operations/curated-sync-scheduler.mjs",
  "operations/current-user-file.mjs",
  "operations/drive-removal-plan.mjs",
  "operations/drive-scheduler.mjs",
  // The Windows Setup bootstrap reads the signed witness and owner receipts at runtime.
  "operations/setup-first-proof.mjs",
  "operations/setup-first-update.mjs",
  "operations/second-daily.mjs",
  "operations/update-compatibility.mjs",
  "operations/update-connection-rollback.mjs",
  "operations/update-scheduler-inventory.mjs",
  "operations/update-selfcheck.mjs",
  // Bounded update observations, hashed private recheck markers and one fixed
  // help notice; no embedded credentials, owner identities or source content.
  "operations/update-finish-checks.mjs",
  "operations/update-read-retry.mjs",
  // Private hashed phase markers reuse the existing verified receipt boundary;
  // no endpoint, credential lookup, instance identifier or source content.
  "operations/update-progress.mjs",
  "operations/update-queue-wait.mjs",
  "operations/owner-checklist.mjs",
  "operations/finished-brain.mjs",
  // Generic owner command and observe-mode check tooling. The policy ships
  // without live targets, receipts, credentials or enforcement rules.
  "operations/owner-commands.mjs",
  "operations/canary-cli.mjs",
  "operations/check-baseline.json",
  "operations/check-enforcement.json",
  "operations/check-policy.mjs",
  "operations/real-brain-canary.mjs",
  "scripts/check-real-brain-canary.mjs",
  "operations/answer-selfcheck.mjs",
  "operations/folder-retirement.mjs",
  // Shared installer/settings transaction for chosen physical folders.
  "operations/chosen-folders.mjs",
  "operations/folder-scheduler.mjs",
  "operations/imessage-capture-proof.mjs",
  "operations/imessage-capture-repair.mjs",
  "operations/imessage-scheduler.mjs",
  "operations/imessage-runtime.mjs",
  "operations/whatsapp-daemon.mjs",
  "operations/whatsapp-drain-scheduler.mjs",
  "operations/installed-manifest.mjs",
  // Counts-only disposable bootstrap observer. It has no provider, credential,
  // filesystem, retry, or mutation implementation and receives one fixed
  // aggregate SELECT through injected read-only callbacks.
  "operations/aggregate-field-observer.mjs",
  "operations/answer-route-proof.mjs",
  "operations/install-smoke-reading.mjs",
  "operations/cloudflare-recovery-adapter.mjs",
  "operations/cloud-commit-gate.mjs",
  "operations/locked-wrangler-runtime.mjs",
  "operations/package-bundle-verifier.mjs",
  "operations/verified-recovery.mjs",
  "operations/windows-dpapi.ps1",
  "operations/windows-dpapi-bridge.mjs",
  "operations/windows-dpapi.cs",
  "operations/windows-dpapi-helper.exe",
  "operations/windows-dpapi-signed.mjs",
  "package.json",
  "report-html.mjs",
  "report.mjs",
  "skills/financial-brain-technician/SKILL.md",
  "support-journal.mjs",
  "support-send.mjs",
  "help-diagnostics.mjs",
  "help-evidence.mjs",
  "help-reasons.mjs",
  "help-bundle-data.mjs",
  "help-seal.mjs",
  "help-team-recipients.mjs",
  "worker/src/lib/help-bank-codes.js",
  "worker/src/lib/help-bank-check.js",
  "worker/src/lib/help-intake-contract.js",
  "worker/src/lib/help-note-screen.js",
  "worker/src/lib/help-note.js",
  "worker/src/lib/help-provider-codes.js",
  "worker/src/lib/help-provider-diagnostics.js",
  "worker/src/lib/help-sync-log.js",
  "help-intake-contract.mjs",
  "support-recovery.mjs",
  "templates/brain.manifest.json",
  "templates/owner-contract/answer-contract-v1.md",
  "templates/owner-contract/help-note-v1.md",
  "templates/owner-contract/money-rules-v2-windows.md",
  "templates/owner-contract/money-rules-v2.md",
  "templates/owner-contract/money-rules-v3-windows.md",
  "templates/owner-contract/money-rules-v3.md",
  "templates/reports/personal-financial-statement.md",
  "templates/reports/pfs-layout.json",
  "operations/pfs-workbook.mjs",
  "scripts/render-pfs.mjs",
  "worker/src/index.js",
  "worker/src/lib/microsoft-consent.js",
  "worker/src/lib/microsoft-cloud-page.js",
  "worker/src/lib/microsoft-cloud-enroll.js",
  "worker/src/lib/cloud-outlook-reader.js",
  // Read-only calendar delta, metadata checkpoints and the local/Worker shared
  // event/date conversion. No instance configuration or provider content.
  "worker/src/lib/cloud-outlook-calendar-reader.js",
  "worker/src/lib/outlook-calendar-refresh.js",
  "worker/src/lib/outlook-calendar-protocol.js",
  "worker/src/lib/microsoft-calendar-event.js",
  "worker/src/lib/microsoft-time.js",
  "worker/src/lib/cloud-sync-status.js",
  "worker/src/lib/outlook-refresh.js",
  "worker/src/lib/outlook-attachments.js",
  "worker/src/lib/outlook-refresh-protocol.js",
  "worker/src/lib/google-consent.js",
  "worker/src/lib/drive-account-identity.js",
  "worker/src/lib/drive-source-account.js",
  "operations/drive-source-account.mjs",
  "worker/src/lib/google-calendar-event.js",
  // Reviewed cloud configuration codec, owner task controller and atomic
  // enrollment. They contain only product code; instance values stay in bindings.
  "worker/src/lib/google-cloud-plan.js",
  "worker/src/lib/google-cloud-page.js",
  "worker/src/lib/provider-signin.js",
  "worker/src/lib/provider-signin-page.js",
  "worker/src/lib/google-cloud-enroll.js",
  "worker/src/lib/commit-families.js",
  "worker/src/lib/commit-boundary.js",
  "worker/src/lib/cloud-gmail-reader.js",
  "worker/src/lib/cloud-drive-reader.js",
  "worker/src/lib/doc-date.js",
  "worker/src/lib/quality.js",
  "worker/src/lib/answer-render.js",
  "worker/src/lib/answer-identity.js",
  "worker/src/lib/answer-sentences.js",
  "worker/src/lib/app-assets.js",
  "worker/src/lib/app-page.js",
  "worker/src/lib/auth-store.js",
  "worker/src/lib/bank-feed.js",
  "worker/src/lib/d1-busy.js",
  "worker/src/lib/d1-turns.js",
  "worker/src/lib/worker-env.js",
  "worker/src/lib/answer-budget.js",
  "worker/src/lib/bank-feed-health.js",
  "worker/src/lib/bank-balance-tie-out.js",
  // Existing owner-build helper: tenant-bound, one-way connection references.
  "worker/src/lib/bank-connection-ref.js",
  "worker/src/lib/bank-current.js",
  // The words an owner reads about a bank. No bank data of its own.
  "worker/src/lib/bank-words.js",
  // Which bank on a shared link did not answer: names and dates only.
  "worker/src/lib/bank-link-answers.js",
  "worker/src/lib/public-health-flags.js",
  "worker/src/lib/bank-custody.js",
  "worker/src/lib/plaid-item-replacement.js",
  "worker/src/lib/bank-replacement-page.js",
  "worker/src/lib/bank-coverage-intervals.js",
  "worker/src/lib/simplefin-bank-feed.js",
  "worker/src/lib/simplefin-ledger.js",
  "worker/src/lib/simplefin-minor-unit-evidence.js",
  "worker/src/lib/simplefin-coverage-review.js",
  "worker/src/lib/simplefin-reconciliation.js",
  "worker/src/lib/confidence.js",
  // Owner-facing evidence note that replaces the visible confidence word and
  // score; pure formatting of the internal assessment, no I/O or secrets.
  // Listed at 0.4.30 integration.
  "worker/src/lib/owner-evidence.js",
  // Shared light styles and an escaped message-page helper for owner task
  // pages (UX-1-1117); static CSS and string formatting only, no I/O,
  // scripts, external assets or secrets. Listed at the UX integration.
  "worker/src/lib/owner-page-style.js",
  // UX-10-1117: plain owner message page for browser requests that land on a bank or sign-in
  // error; escaped fixed text and the shared owner page style only, no I/O, scripts or secrets.
  // Listed at the bank UX integration (11-19).
  "worker/src/lib/owner-message-response.js",
  "worker/src/lib/connections.js",
  "worker/src/lib/core.js",
  // Fixed passkey responses and exception handling only. No instance data.
  "worker/src/lib/crypto-boundary.js",
  "worker/src/lib/custom-api-visibility.js",
  "worker/src/lib/diagnose-scan.js",
  "worker/src/lib/document-access.js",
  // Final source-attributed document answer boundary and authorized remainder reads.
  "worker/src/lib/document-answer.js",
  "worker/src/lib/evidence-authority.js",
  "worker/src/lib/evidence-lineage.js",
  // Pure canonical MIME-child identity syntax; removal also verifies stored
  // parent/path/split provenance, never authorizing deletion from a prefix.
  "worker/src/lib/email-attachment-identity.js",
  "worker/src/lib/ingest-envelope.js",
  // Authenticated exact-target preview and transaction-fenced deletion.
  "worker/src/lib/ingest-removal-plan.js",
  "worker/src/lib/owner-removals.js",
  "worker/src/lib/provenance-receipt.js",
  "worker/src/lib/source-original-binding.js",
  "worker/src/lib/source-original-chunk.js",
  "worker/src/lib/source-original-result-family.js",
  "worker/src/lib/source-original-accepted-resolution.js",
  "worker/src/lib/tax-evidence-scope.js",
  "worker/src/lib/fin-api.js",
  // Reviewed owner/admin-only D1 inventory. SELECT statements only, bounded
  // pages and derivation roots, masked account/system identities, no search,
  // inference, mutation, or instance defaults.
  "worker/src/lib/financial-picture.js",
  "worker/src/lib/fin-account-links.js",
  "worker/src/lib/feed-replaces-import.js",
  "worker/src/lib/feed-import-copies.js",
  "worker/src/lib/fin-account-kinds.js",
  "worker/src/lib/fin-d1.js",
  "worker/src/lib/ledger-question.js",
  "worker/src/lib/ledger-reader.js",
  "worker/src/lib/ledger-digit-pairs.js",
  "worker/src/lib/clean-money.js",
  // Reviewed pure platform identity/types and request-local transfer proof.
  "worker/src/lib/money-platform.js",
  "worker/src/lib/clean-money-transfers.js",
  "worker/src/lib/transfer-group-label.js",
  // Pure request-local contributions, frozen periods and portable medians.
  "worker/src/lib/clean-money-contributions.js",
  // Pure request-local money-type evidence decisions; no instance state.
  "worker/src/lib/clean-money-evidence.js",
  "worker/src/lib/clean-money-risk.js",
  // Pure request-local repayment contributions; no instance state.
  "worker/src/lib/clean-interest.js",
  "worker/src/lib/clean-repayments.js",
  // Pure request-local loan-proceeds movement decisions; no instance state.
  "worker/src/lib/clean-money-loan-proceeds.js",
  "worker/src/lib/money-loan-proceeds-confidence.js",
  // Pure request-local headline references (replayable request + digest, no
  // cross-request cache) and a category lookup table built once from constant
  // lists at load; no instance state.
  "worker/src/lib/money-headline-support.js",
  "worker/src/lib/money-operating-categories.js",
  // Pure request-local balance evidence checks; no instance state.
  "worker/src/lib/bank-balance-scope.js",
  "worker/src/lib/money-balance-evidence.js",
  "worker/src/lib/money-balance-recompute.js",
  // Pure request-local duplicate decisions, history holes and pending
  // projection; read-only SQL fragments, no instance state.
  "worker/src/lib/clean-money-duplicates.js",
  "worker/src/lib/money-history.js",
  "worker/src/lib/money-pending.js",
  "worker/src/lib/clean-money-period.js",
  "worker/src/lib/money-query-median.js",
  "worker/src/lib/money-query-budget.js",
  "worker/src/lib/money-query-account-scope.js",
  "worker/src/lib/money-query-exclusions.js",
  "worker/src/lib/money-handoff.js",
  // Public ordered columns and pure SQLite work estimates; no instance state.
  "worker/src/lib/money-query-columns.js",
  // Latest balances read with the request's own connection; pure texts for the
  // chat: dollars next to the cents, shorter replies, the owner's clock. No instance state.
  "worker/src/lib/money-balances.js",
  "worker/src/lib/money-in-dollars.js",
  "worker/src/lib/money-reasons-once.js",
  "worker/src/lib/kept-copies.js",
  "worker/src/lib/storage-pace.js",
  "ingest/old-word.mjs",
  "worker/src/lib/money-reply-fit.js",
  "worker/src/lib/local-date-time.js",
  "worker/src/lib/money-query-contract.js",
  "worker/src/lib/money-query-summary.js",
  "worker/src/lib/money-query-plan.js",
  "worker/src/lib/money-query.js",
  // Pure tax-payment projection and displayed-row subtotals; no I/O or instance defaults.
  "worker/src/lib/money-tax-payments.js",
  // Pure matching of one bill to bank rows already read; public name words only, no I/O.
  "worker/src/lib/find-payment.js",
  "worker/src/lib/find-payment-name.js",
  "worker/src/lib/answer-selfcheck.js",
  // Reviewed closed diagnostic codes and fixed copy only; no private data or I/O.
  "worker/src/lib/answer-selfcheck-reasons.mjs",
  "worker/src/lib/money-query-quality.js",
  "worker/src/lib/money-query-risk.js",
  "worker/src/lib/money-query-confidence.js",
  "worker/src/lib/money-query-overlap.js",
  "worker/src/lib/money-confidence.js",
  "worker/src/lib/money-feed-assignment.js",
  "worker/src/lib/money-overview.js",
  "worker/src/lib/money-tools/_expected-income-helpers.js",
  "worker/src/lib/money-tools/expected_income.js",
  "worker/src/lib/money-tools/_coverage-helpers.js",
  "worker/src/lib/ledger-answer.js",
  "worker/src/lib/document-answer-context.js",
  "worker/src/lib/document-answer-provenance.js",
  "worker/src/lib/document-answer-reading.js",
  "worker/src/lib/ledger-reading-qualification.js",
  "worker/src/lib/ledger-refund-wording.js",
  "worker/src/lib/ledger-activity-reading.js",
  "worker/src/lib/ledger-balance-compound.js",
  "worker/src/lib/ledger-monthly.js",
  "worker/src/lib/ledger-owner-scope.js",
  "worker/src/lib/ledger-owner-aliases.js",
  "worker/src/lib/ledger-period-scope.js",
  "worker/src/lib/ledger-intent.js",
  "worker/src/lib/ledger-intent-contract.js",
  "worker/src/lib/ledger-clarification.js",
  "worker/src/lib/ledger-wording.js",
  "worker/src/lib/money-format.js",
  "worker/src/lib/ledger-intent-calendar.js",
  "worker/src/lib/ledger-intent-scope.js",
  "worker/src/lib/ledger-analysis.js",
  "worker/src/lib/money-analysis.js",
  "worker/src/lib/vendor-aliases.js",
  "worker/src/lib/ledger-refund-basis.js",
  "worker/src/lib/fin-import.js",
  "worker/src/lib/fin-ledger-maintenance.js",
  "worker/src/lib/fin-upload.js",
  "worker/src/lib/grants.js",
  "worker/src/lib/mcp-endpoint.js",
  // What the phone can check about the Brain, and the owner's own words for it.
  // They only read saved status and hold product text, never instance data.
  "worker/src/lib/phone-guide.js",
  "worker/src/lib/phone-request.js",
  "worker/src/lib/connector-read-boundary.js",
  "worker/src/lib/connector-query-policy.js",
  "worker/src/lib/connector-minimize.js",
  "worker/src/lib/connector-disclosure.js",
  "worker/src/lib/mcp-call-receipts.js",
  "worker/src/lib/mcp-tool-results.js",
  "worker/src/lib/mcp-transport.js",
  "worker/src/lib/security-audit.js",
  "worker/src/lib/connector-request-protection.js",
  "worker/src/lib/connector-limits.js",
  "worker/src/lib/oauth-client-identity.js",
  "worker/src/lib/connector-consent.js",
  "worker/src/lib/passkey-recovery-page.js",
  "worker/src/lib/passkey-recovery.js",
  "worker/src/lib/owner-mail-outbox.js",
  "operations/passkey-recovery.mjs",
  "migrations/d1/0084_passkey_recovery.sql",
  "migrations/d1/0083_connector_limits.sql",
  "migrations/d1/0082_owner_mail_outbox.sql",
  "migrations/d1/0081_security_audit.sql",
  "migrations/d1/0080_connector_disclosure.sql",
  "migrations/d1/0079_mcp_call_receipts.sql",
  "migrations/d1/0078_connector_client_identity.sql",
  "migrations/d1/0077_connector_renewal.sql",
  "migrations/d1/0076_connector_consent.sql",
  "worker/src/lib/connector-answer.js",
  // By-time read of calls, whose file a result is, and the map of a long record.
  "worker/src/lib/person-calls.js",
  "worker/src/lib/text-conversations.js",
  "worker/src/lib/text-participants.js",
  "worker/src/lib/saved-texts.js",
  "worker/src/lib/person-call-request.js",
  "worker/src/lib/saved-call-note.js",
  "worker/src/lib/file-owner.js",
  "worker/src/lib/document-outline.js",
  "worker/src/lib/record-tool-rules.js",
  "worker/src/lib/memory-supersession.js",
  "worker/src/lib/oauth.js",
  "worker/src/lib/owner-note-contract.js",
  "worker/src/lib/conversation-memory-contract.js",
  "worker/src/lib/conversation-memory.js",
  "worker/src/lib/think-candidate-policy.js",
  "worker/src/lib/curated-verify.js",
  "worker/src/lib/owner-notes.js",
  "worker/src/lib/remember-contract.js",
  "worker/src/lib/save-anything.js",
  "worker/src/lib/save-anything-schema.js",
  "worker/src/lib/ocr-idempotency.js",
  "worker/src/lib/ocr.js",
  "worker/src/lib/owner-auth.js",
  "worker/src/lib/owner-actions.js",
  "worker/src/lib/owner-activity.js",
  "worker/src/lib/sessions.js",
  "worker/src/lib/webauthn.js",
  "worker/src/lib/query-intent.js",
  "worker/src/lib/content-freshness.js",
  "worker/src/lib/content-freshness-maintenance.js",
  "worker/src/lib/retrieval-expansion.js",
  "worker/src/lib/synthesis-answer.js",
  "worker/src/lib/dated-status-answer.js",
  // Reviewed pure query classifier: dependency-free, with no I/O, secrets,
  // owner data, or network access; it only returns supplemental search filters.
  "worker/src/lib/retrieval-routing.js",
  "worker/src/lib/retrieval-status.js",
  "worker/src/lib/secret-scan.js",
  // Reviewed declarative Worker source: fixed HTTPS origin and path prefix,
  // bounded response and paging, bearer value only from a named Worker secret,
  // sanitized errors, D1 exact-row readback, and no ambient credential access.
  "worker/src/lib/custom-api.js",
  // Reviewed pure string validator: dependency-free, with no I/O, secrets,
  // owner data, or network access.
  // Bounded, default-off refresh kernel, private ownership control and cursor bridge.
  "operations/gmail-refresh-bridge.mjs",
  "worker/src/lib/gmail-policy.js",
  "worker/src/lib/gmail-refresh.js",
  // Closed Google item-obligation codes and counts; no provider transport or content archive.
  "worker/src/lib/google-content-debt.js",
  "operations/drive-history-load-run.mjs",
  "operations/history-load-run.mjs",
  "operations/history-load-scheduler.mjs",
  "worker/src/lib/drive-history.js",
  "worker/src/lib/drive-history-reader.js",
  "worker/src/lib/drive-history-protocol.js",
  // Reviewed pure local policy attestation: returns private IDs, path/name rules,
  // generation and fingerprint; no credential access, content reads, I/O or logs.
  "operations/drive-scope-receipt.mjs",
  // Reviewed owner D1 scope persistence/readback: binds private IDs and path/name
  // rules, returns the proof to the authenticated caller; no tokens, content or logs.
  "worker/src/lib/drive-source-scope.js",
  "worker/src/lib/google-drive-history-load.js",
  "worker/src/lib/google-history-load.js",
  "worker/src/lib/gmail-history.js",
  "worker/src/lib/gmail-history-protocol.js",
  // Saved mail by the time it came in: a word list that reads the question, one
  // scoped query, and the words of the answer. No network, secrets or owner data.
  "worker/src/lib/mail-question.js",
  "worker/src/lib/mail-listing.js",
  "worker/src/lib/mail-answer.js",
  "worker/src/lib/gmail-refresh-protocol.js",
  // Closed cloud Gmail failure-code mapping; pure and dependency-free.
  "worker/src/lib/gmail-refresh-failure.js",
  "worker/src/lib/refresh-laptop.js",
  "operations/laptop-refresh-bridge.mjs",
  "operations/source-progress-checkpoint.mjs",
  "operations/source-progress-policy.mjs",
  "worker/src/lib/source-progress-policy.js",
  "worker/src/lib/item-retry.js",
  "worker/src/lib/refresh-item-retry.js",
  "worker/src/lib/refresh-store.js",
  "worker/src/lib/refresh-runner.js",
  "worker/src/lib/drive-refresh.js",
  "worker/src/lib/drive-folder-work.js",
  "operations/drive-refresh-bridge.mjs",
  "operations/drive-history-refresh-bridge.mjs",
  "worker/src/lib/refresh-control.js",
  "operations/refresh-ownership.mjs",
  "migrations/d1/0085_refresh_runner.sql",
  "migrations/d1/0098_plaid_refresh_owner.sql",
  "worker/src/lib/plaid-refresh.js",
  "worker/src/lib/stored-family-identity.js",
  "worker/src/lib/dedupe.js",
  "worker/src/lib/dedupe-cleanup.js",
  "worker/src/lib/store-d1.js",
  "worker/src/lib/source-family-index.js",
  "worker/src/lib/store.js",
  // Hot source-sized inventory plus an owner-admin exact report. The report
  // pages private family identities inside the Worker and emits aggregates.
  "worker/src/lib/documents-summary.js",
  "worker/src/lib/system-status.js",
  "worker/src/lib/brain-update-guidance.js",
  "worker/src/lib/owner-source-status.js",
  // One clock per source: does it still bring records in, and when did it last do so.
  "worker/src/lib/source-arrivals.js",
  // One judge and one wording for the state of a source, for every place that says it.
  "worker/src/lib/source-state.js",
  "worker/src/lib/owner-times.js",
  "worker/src/lib/owner-status-answer.js",
  "worker/src/lib/store-answer.js",
  "worker/src/lib/store-question.js",
  // Anything missing, stuck or behind: the question, the words, the parts and
  // the names of what could not be read.
  "worker/src/lib/owner-status-question.js",
  "worker/src/lib/owner-status-words.js",
  "worker/src/lib/owner-status-banks.js",
  "worker/src/lib/owner-status-sources.js",
  "worker/src/lib/owner-status-report.js",
  "worker/src/lib/unread-names.js",
  "worker/src/lib/supabase.js",
  "worker/src/lib/vtt.js",
  "worker/src/lib/zoom.js",
  // Reviewed sync entry boundaries, durable part planning and rollback proofs.
  // Instance identities and provider state remain injected, never packaged.
  "docs/gmail-bounded-rollout.md",
  "operations/drive-incremental.mjs",
  // Required by the explicit history check. The walk receives all evidence at runtime.
  "operations/drive-reviewed-history.mjs",
  // Reviewed bounded additions repair; runtime identities stay in private checkpoints.
  "operations/drive-repair.mjs",
  "operations/folder-load.mjs",
  "operations/gmail-batch-window.mjs",
  "operations/gmail-entry.mjs",
  // Reviewed Mac task and half-hourly Gmail run: reuses the existing reader and
  // lock; its local log holds result words and counts, never mail or addresses.
  "operations/mail-refresh.mjs",
  // Fixed-bound local Gmail attachment backfill and content-free checkpoints.
  // Provider reads/writes use the existing injected refresh boundaries.
  "operations/gmail-attachments.mjs",
  "operations/gmail-part-progress.mjs",
  "operations/gmail-quota.mjs",
  "operations/gmail-set-aside.mjs",
  "operations/gmail-read-reasons.mjs",
  "operations/rollback-cutover.mjs",
  "operations/rollback-writer-proof.mjs",
  "worker/src/lib/drive-family.js",
  "worker/src/lib/retained-ingest.js",
  // Reviewed connector restore proofs and composed newest-document/High evidence modules.
  "operations/ingest-part-proof.mjs",
  "worker/src/lib/ingest-part-proof.js",
  "worker/src/lib/document-read-coverage.js",
  "worker/src/lib/document-successors.js",
  "worker/src/lib/money-query-certificate.js",
  "worker/src/lib/money-type-certificate.js",
  // Recovered numbered installer engine; generic source only. The installer
  // namespace carries the unchanged reviewed SQL outside product slot 73.
  "migrations/installer/0001_attempts.sql",
  "operations/installer-cloudflare-return.mjs",
  "operations/installer-doctor.mjs",
  "operations/installer-google-load.mjs",
  "operations/installer-google-sources.mjs",
  "operations/installer-journey.mjs",
  "operations/installer-migration.mjs",
  "operations/installer-numbered-journey.mjs",
  "operations/installer-passkey.mjs",
  "operations/installer-production-journey.mjs",
  "operations/installer-session.mjs",
  "operations/installer-source-state.mjs",
  "operations/setup-proxy-environment.mjs",
  "operations/setup-timings.mjs",
  "operations/vectorize-index-name.mjs",
  "operations/local-check.mjs",
  "operations/update-heartbeat.mjs",
  "operations/vectorize-metadata.mjs",
  "worker/src/lib/installer-passkey.js",
  "worker/src/lib/installer-passkey-page.js",
  // Closed health projection and bounded daily receipt, no instance evidence.
  "worker/src/lib/health-causes.js",
  "operations/health-causes.mjs",
];
// The hidden daily starts before Node. Keep its host in both inventories exactly once.
const dailyHost = "operations/daily-refresh-host.js";
if (expected.filter(path => path === dailyHost).length !== 1 ||
    (!SCAN_ONLY && files.filter(path => path === dailyHost).length !== 1)) {
  throw new Error("The Windows daily host must be reviewed and packed exactly once");
}
const allowed = new Set(expected);
const missing = SCAN_ONLY ? [] : expected.filter((path) => !files.includes(path));
const bundledPathAllowed = (path) => [...reviewedBundles.keys()].some(
  (name) => path.startsWith(`node_modules/${name}/`),
);
const unexpected = SCAN_ONLY ? [] : files.filter((path) => !allowed.has(path) && !bundledPathAllowed(path));
const bundledConfig = Array.isArray(packageJson.bundleDependencies)
  ? [...packageJson.bundleDependencies].sort()
  : [];
const expectedBundles = [...reviewedBundles.keys()].sort();
const bundleConfigMismatch = !SCAN_ONLY && JSON.stringify(bundledConfig) !== JSON.stringify(expectedBundles);
const expectedBins = {
  brain: "./brain.mjs",
  "brain-v048-disposable-deploy":
    "./operations/disposable-recovery-field-deploy-cli.mjs",
  "brain-v048-disposable-keychain-prep":
    "./operations/disposable-recovery-field-keychain-prep-cli.mjs",
  "brain-v048-disposable-target-eval":
    "./operations/disposable-recovery-target-eval-cli.mjs",
  "brain-v048-disposable-teardown":
    "./operations/disposable-recovery-field-teardown-cli.mjs",
  "brain-v048-disposable-closeout":
    "./operations/disposable-recovery-field-closeout-cli.mjs",
};
const expectedLockBins = Object.fromEntries(Object.entries(expectedBins).map(
  ([name, path]) => [name, path.replace(/^\.\//u, "")],
));
const binConfigMismatch = !SCAN_ONLY &&
  (JSON.stringify(packageJson.bin) !== JSON.stringify(expectedBins) ||
   JSON.stringify(lock.packages?.[""]?.bin) !== JSON.stringify(expectedLockBins));
const closedExportsMismatch = !SCAN_ONLY &&
  (JSON.stringify(packageJson.exports) !== "{}" ||
   JSON.stringify(lock.packages?.[""]?.exports) !== "{}");
const dependencyMismatch = SCAN_ONLY ? [] : [...reviewedBundles].filter(([name, version]) =>
  packageJson.dependencies?.[name] !== version ||
  lock.packages?.[`node_modules/${name}`]?.version !== version ||
  !files.includes(`node_modules/${name}/package.json`)
);
const requiredGitIgnored = [
  ".brain-admin-key",
  "financial-brain-google-client.json",
  "connectors/financial-brain-google-client.json",
  ".brain-admin-key.tmp-deadbeef",
  ".brain-curated-sync-plan.json",
  ".brain-curated-sync-ledger.json",
  ".brain-curated-sync-ledger.json.tmp-deadbeef",
  ".brain-recovery-plan.json",
  ".brain-recovery-state.json",
  ".brain-recovery-state.json.tmp-deadbeef",
  ".brain-recovery-export.sql",
  "brain.corpus-contract.json",
  ".brain-recovery-field-gate.lock",
];
const gitIgnoreFailures = requiredGitIgnored.filter((path) =>
  spawnSync("git", ["check-ignore", "--quiet", "--no-index", path], {
    cwd: ROOT,
    encoding: "utf-8",
  }).status !== 0
);
// Git's cached inventory is unconditional. The two known private root notes
// are excluded only from new candidates, without changing shared worktree Git
// metadata. Anchored patterns do not hide similarly named files in subfolders.
function candidateInventory(root) {
  const options = { cwd: root, encoding: "utf-8", maxBuffer: 64 * 1024 * 1024 };
  const cached = spawnSync("git", ["ls-files", "--cached", "-z"], options);
  const others = spawnSync("git", ["ls-files", "--others", "--exclude-standard",
    "--exclude=/HANDOFF.md", "--exclude=/WORKLOG.md", "-z"], options);
  const cachedFiles = cached.status === 0 ? cached.stdout.split("\0").filter(Boolean) : [];
  const newFiles = others.status === 0 ? others.stdout.split("\0").filter(Boolean) : [];
  return { cachedFiles, files: [...new Set([...cachedFiles, ...newFiles])],
    failed: cached.status !== 0 || others.status !== 0 };
}

// Exercise the exact Git behavior: new tests must be scanned before staging,
// local notes remain local, and staging a note cannot evade the cached scan.
const inventoryFixture = mkdtempSync(join(tmpdir(), "brain-privacy-inventory-"));
try {
  if (spawnSync("git", ["init", "--quiet", inventoryFixture]).status !== 0) throw new Error("privacy inventory fixture could not initialize Git");
  mkdirSync(join(inventoryFixture, "worker", "test"), { recursive: true });
  mkdirSync(join(inventoryFixture, "docs"));
  mkdirSync(join(inventoryFixture, "node_modules"));
  for (const name of ["HANDOFF.md", "WORKLOG.md", "docs/HANDOFF.md", "worker/test/untracked-canary.test.mjs", "node_modules/ignored.txt"]) {
    writeFileSync(join(inventoryFixture, name), "synthetic inventory fixture\n");
  }
  writeFileSync(join(inventoryFixture, ".gitignore"), "node_modules/\n");
  const before = candidateInventory(inventoryFixture);
  if (before.failed || !before.files.includes("worker/test/untracked-canary.test.mjs") ||
      !before.files.includes("docs/HANDOFF.md") || before.files.includes("HANDOFF.md") ||
      before.files.includes("WORKLOG.md") || before.files.includes("node_modules/ignored.txt")) {
    throw new Error("privacy inventory failed its untracked candidate boundary fixture");
  }
  if (spawnSync("git", ["add", "--", "HANDOFF.md", "WORKLOG.md"], { cwd: inventoryFixture }).status !== 0) throw new Error("privacy inventory fixture could not stage its synthetic notes");
  const after = candidateInventory(inventoryFixture);
  if (after.failed || !after.cachedFiles.includes("HANDOFF.md") || !after.cachedFiles.includes("WORKLOG.md")) {
    throw new Error("privacy inventory incorrectly hid a staged coordination note");
  }
} finally { rmSync(inventoryFixture, { recursive: true, force: true }); }
const inventory = candidateInventory(ROOT);
const trackedFiles = inventory.files;
const trackedEnumerationFailed = inventory.failed || trackedFiles.length === 0;

// "Is this text?" instead of "is this one of the extensions somebody thought
// of?". The extension allowlist this replaces missed 27 tracked fixtures -
// .vtt .csv .ofx .qfx .mbox .ics .srt .rtf - which are precisely the formats
// real exported personal data arrives in.
function looksBinary(buffer) {
  const sample = buffer.subarray(0, 8192);
  if (sample.length === 0) return false;
  if (sample.includes(0)) return true;
  let control = 0;
  for (const byte of sample) {
    if (byte === 9 || byte === 10 || byte === 13) continue;
    if (byte < 32 || byte === 127) control++;
  }
  return control / sample.length > 0.1;
}

// Every tracked or new candidate file, union everything npm would ship. Bundled dependency
// files are excluded from the CONTENT scan (they are third-party code and
// would only add noise), but their PATHS still go through `forbidden` above.
const privateScanPaths = [...new Set([...trackedFiles, ...expected])].sort();
const skippedBinary = [];
const privateTextMatches = [];
const privatePathMatches = inventory.cachedFiles
  .filter(path => path === "HANDOFF.md" || path === "WORKLOG.md")
  .map(path => `${path} (private coordination note must remain untracked)`);
for (const path of privateScanPaths) {
  for (const label of scanPath(path)) privatePathMatches.push(`${path} (path names: ${label})`);
  let buffer;
  try {
    buffer = readFileSync(resolve(ROOT, path));
  } catch {
    continue; // listed in `expected` but not on disk: `missing` already reports it
  }
  if (path === "operations/windows-dpapi-helper.exe" &&
      createHash("sha256").update(buffer).digest("hex") !==
        "ca94c72a0ca4562629224e9cdb51d02fa2fe132b315e98b12cdbec8128d8f859") {
    throw new Error("Packaged signed DPAPI helper differs from the reviewed binary");
  }
  if (looksBinary(buffer)) {
    skippedBinary.push(path);
    continue;
  }
  const text = buffer.toString("utf8");
  const labels = [...scanText(text, index)];
  if (!labels.length) continue;
  const located = locateLines(text, index, labels);
  for (const label of labels) {
    const lines = located.get(label) || [];
    privateTextMatches.push(lines.length
      ? `${path}:${lines.join(",")} (${label})`
      : `${path} (${label}, spans a line break)`);
  }
}

// A packlist can name every file and still hide a broken relative import or a
// skill that cannot be installed from the packed tree. Build and unpack the
// actual tarball, install one copy under node_modules, prove every package-name
// operations/scripts subpath stays closed, import the reviewed internal modules
// by absolute path, exercise the five v0.4.8 bin entrypoints, then install the reviewed skill
// for Claude Code by default and for Codex only when its config tree already
// exists. Compare every readback with the packed source. Help and usage probes
// are local-only and cannot reach Keychain, credentials, or the network.
let packedAdapterImportFailed = false;
let packedSkillInstallFailed = false;
let packedBundleFailure = bundleMetadataFailure;
const packageProbeDirectory = SCAN_ONLY ? null : mkdtempSync(join(tmpdir(), "brain-package-probe-"));
if (packageProbeDirectory) try {
  // An allowlisted directory bypasses the root Git ignore rules in npm's
  // packer. Exercise the actual files entries with inert private-file canaries.
  const checkpointProbe = join(packageProbeDirectory, "calendar-checkpoint");
  mkdirSync(join(checkpointProbe, "connectors", "._brain-ingest"), { recursive: true });
  writeFileSync(join(checkpointProbe, "package.json"), JSON.stringify({
    name: "synthetic-checkpoint-probe", version: "1.0.0", files: packageJson.files,
  }));
  writeFileSync(join(checkpointProbe, ".gitignore"), readFileSync(join(ROOT, ".gitignore")));
  const canary = "connectors/._brain-ingest/.brain-ingest-calendar.json.delivery";
  const googleKit = "connectors/financial-brain-google-client.json";
  const control = "connectors/synthetic-control.mjs";
  for (const path of [canary, canary + ".tmp-fixture", googleKit, control]) writeFileSync(join(checkpointProbe, path), "");
  const preview = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: checkpointProbe, encoding: "utf8", shell: process.platform === "win32", timeout: 60_000,
  });
  if (preview.status !== 0) throw new Error("Calendar checkpoint pack probe did not complete");
  const probeFiles = JSON.parse(preview.stdout)[0].files.map(({ path }) => path);
  if (!probeFiles.includes(control) || probeFiles.some((path) => path.startsWith(canary))) {
    throw new Error("Calendar checkpoint pack probe did not exclude private state");
  }
  if (probeFiles.includes(googleKit)) throw new Error("The private Google install kit file would ship");

  const actualPack = spawnSync(
    "npm",
    ["pack", "--json", "--ignore-scripts", "--pack-destination", packageProbeDirectory],
    {
      cwd: ROOT,
      encoding: "utf-8",
      shell: process.platform === "win32",
      timeout: 60_000,
    },
  );
  let actualMetadata = null;
  let filename = null;
  try {
    actualMetadata = JSON.parse(actualPack.stdout)?.[0] || null;
    filename = actualMetadata?.filename || null;
  } catch { /* fixed failure below */ }
  if (actualPack.status !== 0 || !filename) {
    packedAdapterImportFailed = true;
  } else {
    try {
      const packedArchivePath = join(packageProbeDirectory, filename);
      const signedHelpers = inspectNpmArchiveBytes(readFileSync(packedArchivePath)).rows
        .filter((row) => row.path.endsWith(".exe"));
      if (signedHelpers.length !== 1 ||
          signedHelpers[0].path !== "operations/windows-dpapi-helper.exe" ||
          signedHelpers[0].sha256 !== "ca94c72a0ca4562629224e9cdb51d02fa2fe132b315e98b12cdbec8128d8f859") {
        throw new Error("Release must carry exactly the reviewed signed DPAPI image");
      }
      const localMetadata = normalizeWindowsLocalPackMetadata(actualMetadata);
      if (localMetadata.normalized) {
        const localRows = normalizeWindowsLocalPackRows(
          inspectNpmArchiveBytes(readFileSync(packedArchivePath)).rows,
        );
        if (!localRows.normalized) throw new Error("Windows local pack mode normalization disagreed");
        let rawArchiveRefusal = null;
        try {
          assertPackedBundleArchive({
            root: ROOT,
            metadata: actualMetadata,
            archivePath: packedArchivePath,
            cacheContentRoot: bundleCacheContentRoot,
          });
        } catch (error) {
          rawArchiveRefusal = error;
        }
        if (!(rawArchiveRefusal instanceof PackageBundleVerificationError) ||
            rawArchiveRefusal.code !== "PACKAGE_BUNDLE_METADATA_INVENTORY_MISMATCH") {
          throw new Error("Windows local pack archive had an unexpected reviewed-bundle delta");
        }
        assertPackedBundleRows({
          root: ROOT,
          metadata: localMetadata.metadata,
          rows: localRows.rows,
          cacheContentRoot: bundleCacheContentRoot,
        });
      } else {
        assertPackedBundleArchive({
          root: ROOT,
          metadata: actualMetadata,
          archivePath: packedArchivePath,
          cacheContentRoot: bundleCacheContentRoot,
        });
      }
    } catch (error) {
      packedBundleFailure = error instanceof PackageBundleVerificationError
        ? error.code
        : "PACKAGE_BUNDLE_ARCHIVE_INVALID";
    }
    const extracted = packedBundleFailure
      ? { status: null }
      : spawnSync("tar", [
          "-xzf", join(packageProbeDirectory, filename), "-C", packageProbeDirectory,
        ], {
          encoding: "utf-8",
          shell: process.platform === "win32",
          timeout: 60_000,
        });
    const consumerRoot = join(packageProbeDirectory, "consumer");
    const installedPackagePath = join(
      consumerRoot,
      "node_modules",
      packageJson.name,
    );
    let installedPackageReady = false;
    if (extracted.status === 0) {
      try {
        mkdirSync(dirname(installedPackagePath), { recursive: true });
        cpSync(join(packageProbeDirectory, "package"), installedPackagePath, {
          recursive: true,
          errorOnExist: true,
        });
        installedPackageReady = true;
      } catch { /* fixed failure below */ }
    }
    const adapterPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "cloudflare-recovery-adapter.mjs",
    );
    const observerPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "aggregate-field-observer.mjs",
    );
    const targetRepairPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "provenance-target-repair.mjs",
    );
    const targetCliPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "provenance-target-cli.mjs",
    );
    const disposableProviderPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "cloudflare-disposable-deployment-provider.mjs",
    );
    const disposableCliPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-deploy-cli.mjs",
    );
    const disposableKeychainPrepPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-keychain-prep.mjs",
    );
    const disposableKeychainPrepCliPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-keychain-prep-cli.mjs",
    );
    const disposableTargetEvalPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-target-eval.mjs",
    );
    const disposableTargetEvalCliPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-target-eval-cli.mjs",
    );
    const disposableTeardownProviderPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "cloudflare-disposable-teardown-provider.mjs",
    );
    const disposableTeardownPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-teardown.mjs",
    );
    const disposableTeardownCliPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-teardown-cli.mjs",
    );
    const disposableCloseoutPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-closeout.mjs",
    );
    const disposableCloseoutTerminalAnchorPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-closeout-terminal-anchor.mjs",
    );
    const disposableCloseoutCliPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "disposable-recovery-field-closeout-cli.mjs",
    );
    const recoveryArtifactResiduePolicyPath = join(
      packageProbeDirectory,
      "package",
      "operations",
      "recovery-artifact-residue-policy.mjs",
    );
    const skillModulePath = join(packageProbeDirectory, "package", "operations", "claude-skill.mjs");
    const skillSourcePath = join(
      packageProbeDirectory,
      "package",
      "skills",
      "financial-brain-technician",
      "SKILL.md",
    );
    // The installer renders the skill's `brain ...` lines for the machine it
    // landed on, so on Windows the installed bytes are deliberately not the
    // packed bytes. Build the expectation through the PACKED renderer, the same
    // module the packed installer uses, so this compares the whole file on
    // every platform instead of asserting the macOS spelling.
    const skillRendererPath = join(packageProbeDirectory, "package", "operations", "cli-guidance.mjs");
    const closedPackageSpecifiers = [
      packageJson.name,
      `${packageJson.name}/operations`,
      `${packageJson.name}/scripts`,
      ...files
        .filter((path) => path.startsWith("operations/") || path.startsWith("scripts/"))
        .map((path) => `${packageJson.name}/${path}`),
    ];
    const packageImportBoundaryProbe = installedPackageReady
      ? spawnSync(process.execPath, [
          "--input-type=module",
          "--eval",
          [
            "for(const specifier of JSON.parse(process.env.PACK_CLOSED_SPECIFIERS)){",
            "let code=null;try{await import(specifier)}catch(error){code=error?.code}",
            "if(code!=='ERR_PACKAGE_PATH_NOT_EXPORTED'){",
            "process.stderr.write(`${specifier}:${code||'OPEN'}\\n`);process.exit(1)}}",
          ].join(""),
        ], {
          cwd: consumerRoot,
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
            PACK_CLOSED_SPECIFIERS: JSON.stringify(closedPackageSpecifiers),
          },
          timeout: 60_000,
        })
      : { status: null };
    const importProbe = extracted.status === 0
      ? spawnSync(process.execPath, [
          "--input-type=module",
          "--eval",
          "const {pathToFileURL}=await import('node:url');for(const path of JSON.parse(process.env.PACK_IMPORT_PATHS))await import(pathToFileURL(path).href)",
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
            PACK_IMPORT_PATHS: JSON.stringify([
              adapterPath,
              observerPath,
              targetRepairPath,
              targetCliPath,
              disposableProviderPath,
              disposableCliPath,
              disposableKeychainPrepPath,
              disposableKeychainPrepCliPath,
              disposableTargetEvalPath,
              disposableTargetEvalCliPath,
              disposableTeardownProviderPath,
              disposableTeardownPath,
              disposableTeardownCliPath,
              disposableCloseoutPath,
              disposableCloseoutTerminalAnchorPath,
              disposableCloseoutCliPath,
              recoveryArtifactResiduePolicyPath,
            ]),
          },
          timeout: 60_000,
        })
      : { status: null };
    const installedBinPath = (name) => join(
      installedPackagePath,
      expectedBins[name].replace(/^\.\//u, ""),
    );
    const dispatcherHelpProbe = installedPackageReady
      ? spawnSync(process.execPath, [
          installedBinPath("brain-v048-disposable-deploy"), "help",
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
          },
          timeout: 60_000,
        })
      : { status: null, stdout: "" };
    const teardownHelpProbe = installedPackageReady
      ? spawnSync(process.execPath, [
          installedBinPath("brain-v048-disposable-teardown"), "help",
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
          },
          timeout: 60_000,
        })
      : { status: null, stdout: "" };
    const keychainPrepHelpProbe = installedPackageReady
      ? spawnSync(process.execPath, [
          installedBinPath("brain-v048-disposable-keychain-prep"), "help",
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
          },
          timeout: 60_000,
        })
      : { status: null, stdout: "" };
    // Target eval deliberately has no broad help command. Missing arguments
    // must take its fixed no-I/O usage-refusal path.
    const targetEvalUsageProbe = installedPackageReady
      ? spawnSync(process.execPath, [
          installedBinPath("brain-v048-disposable-target-eval"),
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
          },
          timeout: 60_000,
        })
      : { status: null, stdout: "", stderr: "" };
    const targetEvalHelpRefusalProbe = installedPackageReady
      ? spawnSync(process.execPath, [
          installedBinPath("brain-v048-disposable-target-eval"), "help",
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
          },
          timeout: 60_000,
        })
      : { status: null, stdout: "", stderr: "" };
    const closeoutHelpProbe = installedPackageReady
      ? spawnSync(process.execPath, [
          installedBinPath("brain-v048-disposable-closeout"), "help",
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
          },
          timeout: 60_000,
        })
      : { status: null, stdout: "" };
    packedAdapterImportFailed = extracted.status !== 0 || !installedPackageReady ||
      packageImportBoundaryProbe.status !== 0 || importProbe.status !== 0 ||
      dispatcherHelpProbe.status !== 0 ||
      !dispatcherHelpProbe.stdout.includes("source-preflight") ||
      !dispatcherHelpProbe.stdout.includes("--approve-a2") ||
      !dispatcherHelpProbe.stdout.includes("target-preflight") ||
      !dispatcherHelpProbe.stdout.includes("--approve-a4") ||
      !dispatcherHelpProbe.stdout.includes("Windows is unsupported") ||
      !dispatcherHelpProbe.stdout.includes("not field-proven") ||
      teardownHelpProbe.status !== 0 ||
      !teardownHelpProbe.stdout.includes("--approve-a14") ||
      !teardownHelpProbe.stdout.includes("--approve-a16") ||
      !teardownHelpProbe.stdout.includes("Windows is unsupported") ||
      !teardownHelpProbe.stdout.includes("unapproved") ||
      keychainPrepHelpProbe.status !== 0 ||
      !keychainPrepHelpProbe.stdout.includes("reset-preview") ||
      !keychainPrepHelpProbe.stdout.includes("--approve-k0-reset") ||
      !keychainPrepHelpProbe.stdout.includes("no writes or provider requests") ||
      targetEvalUsageProbe.status !== 1 ||
      targetEvalUsageProbe.stdout !== "" ||
      targetEvalUsageProbe.stderr !==
        "DISPOSABLE_RECOVERY_TARGET_EVAL_ARGUMENTS_INVALID\n" +
          "usage: brain-v048-disposable-target-eval " +
          "preview|execute <reviewed exact flags>\n" ||
      targetEvalHelpRefusalProbe.status !== 1 ||
      targetEvalHelpRefusalProbe.stdout !== "" ||
      targetEvalHelpRefusalProbe.stderr !==
        "DISPOSABLE_RECOVERY_TARGET_EVAL_ARGUMENTS_INVALID\n" +
          "usage: brain-v048-disposable-target-eval " +
          "preview|execute <reviewed exact flags>\n" ||
      closeoutHelpProbe.status !== 0 ||
      !closeoutHelpProbe.stdout.includes("--approve-a17") ||
      !closeoutHelpProbe.stdout.includes("--artifact-directory") ||
      !closeoutHelpProbe.stdout.includes("--field-receipt") ||
      !closeoutHelpProbe.stdout.includes("--package") ||
      !closeoutHelpProbe.stdout.includes("exclude transient provider runtime directories") ||
      !closeoutHelpProbe.stdout.includes("never calls Cloudflare") ||
      !closeoutHelpProbe.stdout.includes("encrypted provenance artifact") ||
      !closeoutHelpProbe.stdout.includes("held and uncertified") ||
      !closeoutHelpProbe.stdout.includes("no field or live proof") ||
      !closeoutHelpProbe.stdout.includes("grants no release authority");
    const skillInstallProbe = extracted.status === 0
      ? spawnSync(process.execPath, [
          "--input-type=module",
          "--eval",
          [
            "const {pathToFileURL}=await import('node:url')",
            "const {mkdirSync,mkdtempSync,readFileSync,rmSync}=await import('node:fs')",
            "const {tmpdir}=await import('node:os')",
            "const {join}=await import('node:path')",
            "const skill=await import(pathToFileURL(process.env.PACK_SKILL_MODULE).href)",
            "const {renderCliCommands}=await import(pathToFileURL(process.env.PACK_SKILL_RENDERER).href)",
            "const home=mkdtempSync(join(tmpdir(),'brain-packed-skill-'))",
            "try{",
            "const first=skill.installTechnicianSkillEverywhere({home})",
            "if(first.length!==1||first[0]?.root!=='.claude'||first[0]?.status!=='installed')throw new Error('packed skill did not default to Claude Code')",
            "const source=renderCliCommands(readFileSync(process.env.PACK_SKILL_SOURCE,'utf8'))",
            "for(const path of skill.technicianSkillPaths({home}))if(readFileSync(path,'utf8')!==source)throw new Error('installed skill differs from packed source')",
            "const second=skill.installTechnicianSkillEverywhere({home})",
            "if(second.some((x)=>x.status!=='verified'||x.changed!==false))throw new Error('packed skill reinstall was not idempotent')",
            "mkdirSync(join(home,'.codex'),{recursive:true})",
            "const third=skill.installTechnicianSkillEverywhere({home})",
            "if(third.length!==2||third[0]?.status!=='verified'||third[1]?.root!=='.codex'||third[1]?.status!=='installed')throw new Error('packed skill did not add Codex when already present')",
            "for(const path of skill.technicianSkillPaths({home}))if(readFileSync(path,'utf8')!==source)throw new Error('installed assistant skill differs from packed source')",
            "const fourth=skill.installTechnicianSkillEverywhere({home})",
            "if(fourth.some((x)=>x.status!=='verified'||x.changed!==false))throw new Error('packed assistant skill reinstall was not idempotent')",
            "}finally{rmSync(home,{recursive:true,force:true})}",
          ].join(";"),
        ], {
          encoding: "utf-8",
          env: {
            PATH: process.env.PATH || "",
            ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
            ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
            PACK_SKILL_MODULE: skillModulePath,
            PACK_SKILL_SOURCE: skillSourcePath,
            PACK_SKILL_RENDERER: skillRendererPath,
          },
          timeout: 60_000,
        })
      : { status: null };
    packedSkillInstallFailed = extracted.status !== 0 || skillInstallProbe.status !== 0;
  }
} finally {
  rmSync(packageProbeDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 });
}

if (packed.status !== 0 || (!SCAN_ONLY && !files.length) || forbidden.length || missing.length || unexpected.length ||
    bundleConfigMismatch || binConfigMismatch || closedExportsMismatch || dependencyMismatch.length ||
    packedBundleFailure ||
    gitIgnoreFailures.length ||
    canaryFailures.length || trackedEnumerationFailed ||
    privateTextMatches.length || privatePathMatches.length ||
    packedAdapterImportFailed || packedSkillInstallFailed) {
  console.error("FAIL  published package privacy allowlist");
  if (packed.status !== 0) {
    console.error(
      String(packed.stderr || packed.stdout || packed.error?.message || "npm pack failed without a diagnostic").trim()
    );
  }
  if (!SCAN_ONLY && !files.length) console.error("npm returned no packlist");
  if (canaryFailures.length) {
    console.error(`the identity matcher itself is broken and would miss real names: ${canaryFailures.join("; ")}`);
  }
  if (trackedEnumerationFailed) {
    console.error(`git ls-files returned no tracked files, so nothing was scanned: ${String(tracked.stderr || "").trim()}`);
  }
  if (forbidden.length) console.error(`private paths would ship: ${forbidden.join(", ")}`);
  if (missing.length) console.error(`required product paths are missing: ${missing.join(", ")}`);
  if (unexpected.length) console.error(`unreviewed package files would ship: ${unexpected.join(", ")}`);
  if (bundleConfigMismatch) console.error("bundleDependencies does not match the reviewed dependency set");
  if (binConfigMismatch) console.error("package bin entries do not match the reviewed command set");
  if (closedExportsMismatch) console.error("package and lock must expose no npm import subpaths");
  if (dependencyMismatch.length) {
    console.error(`bundled dependency version or package mismatch: ${dependencyMismatch.map(([name]) => name).join(", ")}`);
  }
  if (packedBundleFailure) console.error(`strict bundled dependency verification failed: ${packedBundleFailure}`);
  if (gitIgnoreFailures.length) {
    console.error(`private paths are not ignored by Git: ${gitIgnoreFailures.join(", ")}`);
  }
  if (privatePathMatches.length) {
    console.error(`source-instance identity appears in a tracked path: ${privatePathMatches.join(", ")}`);
  }
  if (privateTextMatches.length) {
    console.error(`source-instance identity appears in tracked text: ${privateTextMatches.join(", ")}`);
    console.error("replace the identity with a role word or an approved persona. Do not delete the sentence,");
    console.error("and do not remove the rule: a hit here is a finding, not a false alarm to be tuned away.");
  }
  if (packedAdapterImportFailed) {
    console.error("packed internal import, closed package subpath, or bin entrypoint probe failed");
  }
  if (packedSkillInstallFailed) console.error("packed technician skill install/readback probe failed");
  process.exit(1);
}

const binaryNote = skippedBinary.length
  ? ` (${skippedBinary.length} binary skipped: ${skippedBinary.join(", ")})`
  : "";
console.log(SCAN_ONLY
  ? `PASS  ${privateScanPaths.length} tracked or new candidate files and paths carry no private identity${binaryNote}`
  : `PASS  published package contains ${files.length} reviewed files, and ${privateScanPaths.length} tracked or new candidate ` +
    `files and paths carry no private identity${binaryNote}`);
