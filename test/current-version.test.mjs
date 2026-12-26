import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cmdWhatsnew, renderCliCommands } from "../brain.mjs";
import { LOCKED_WRANGLER_LOCK_ROOT_VERSION } from "../operations/locked-wrangler-runtime.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(resolve(ROOT, path), "utf8");
const json = (path) => JSON.parse(read(path));

const packageJson = json("package.json");
const packageLock = json("package-lock.json");
const manifestTemplate = json("templates/brain.manifest.json");
const changelog = read("CHANGELOG.md");
const readme = read("README.md");
const version = packageJson.version;
// Node 22.0 lacks node:sqlite; the reviewed SQLite/FTS rehearsal starts at 22.16.
assert.equal(packageJson.engines.node, ">=22.16.0", "the declared minimum must run the packaged SQLite rehearsal");
assert.equal(packageLock.packages[""].engines.node, packageJson.engines.node);
const escapedVersion = version.replaceAll(".", "\\.");
const currentEvidencePlan = read(`docs/release-evidence/v${version}-candidate-release-evidence-plan.md`);
const updateAudit = read("docs/UPDATE-AUDIT.md");
const maintainerGuide = read("docs/MAINTAINER.md");
const developerReadme = read("docs/README-developer.md");
const updateIncidents = json("docs/update-incidents.json");
const retiredEvidencePlan = read("docs/release-evidence/v0.4.7-candidate-release-evidence-plan.md");
const hardCodedIncidentCounts = ["/", "41-row release audit has 37 unresolved incidents"].join("");
assert.ok(!read("test/current-version.test.mjs").includes(hardCodedIncidentCounts),
  "the developer status check must derive incident counts instead of pinning number words");
// Every older candidate plan must say it is superseded so its planning cannot
// be read as current release scope, even if separate evidence later sealed it.
{
  const parseVersion = (value) => value.split(".").map(Number);
  const current = parseVersion(version);
  const below = (other) => {
    for (let index = 0; index < 3; index++) {
      if (other[index] !== current[index]) return other[index] < current[index];
    }
    return false;
  };
  const planDirectory = resolve(ROOT, "docs/release-evidence");
  const olderPlans = readdirSync(planDirectory)
    .map((name) => /^v(\d+\.\d+\.\d+)-candidate-release-evidence-plan\.md$/.exec(name))
    .filter((match) => match && below(parseVersion(match[1])));
  assert.ok(olderPlans.length >= 2, "the retired 0.4.7 and 0.4.8 candidate plans must still be found");
  for (const [name, planVersion] of olderPlans) {
    const header = read(`docs/release-evidence/${name}`).split("\n## ")[0];
    assert.match(header, /^- Status: superseded planning record\b/m, `${name} must say it is a superseded planning record`);
    assert.doesNotMatch(header, /planning only; held/i, `${name} must not still read as a held live plan`);
  }
  assert.match(currentEvidencePlan, /the superseded v0\.4\.8 plan/,
    "the current plan must call the v0.4.8 plan superseded");
}
const ciWorkflow = read(".github/workflows/ci.yml");
const windowsRehearsalWorkflow = read(".github/workflows/windows-rehearsal.yml");

const supervisedRecoveryChangelogText = [
  "- **A v0.4.6 or earlier Brain left paused with queued work now stops at supervised",
  "  recovery.** Those Workers do not report their writer mode to update's queue",
  "  check and never process their queue while paused, so \"wait until query-ready\"",
  "  could never come true. When the queue is not empty, update reads the Brain's",
  "  public health check without sending an admin key. If that Worker is paused,",
  "  the refusal names its release and explains that returning it to active needs",
  "  that release's own tools, which use an older Wrangler runtime replaced for a",
  "  security advisory. That step is done only under supervised recovery. Do not",
  "  run `brain deploy` with either release, `brain rollback`, or `brain drain`, and",
  "  do not clear VECTOR_DRAIN_MODE by hand. Run `brain health` and keep its output",
  "  for support. If the health check cannot be read, the refusal says so rather",
  "  than guessing. A paused v0.4.6 Brain with an empty queue still proceeds.",
  "  If the Brain's own report shows the index marked for a full rebuild (what a",
  "  v0.4.6 `brain rollback --yes` leaves) or holding more vectors than the database",
  "  expects, deploying would un-pause a rolled-back Brain that can never become",
  "  query-ready. The refusal names that evidence without claiming an unfinished",
  "  update caused the pause, and gives the same supervised-recovery and support",
  "  path. To check: such a refusal names supervised recovery and does not mention",
  "  `brain deploy` as a remedy.",
].join("\n");

const followingChangelogControl = [
  "- **A Worker older than the release your manifest records can be replaced by",
  "  update again.** If an earlier kit's `brain deploy` or `brain rollback --yes`",
  "  put its older Worker back after an update had finished, `brain update`,",
  "  `brain update --force` and (for a paused Worker) `brain doctor --repair --yes`",
  "  refused with no working remedy. Update now treats that Worker as a stale",
  "  deploy it replaces: an empty queue proceeds, queued work on an active Worker",
  "  gets \"wait until query-ready\", and queued work on a paused Worker gets the",
  "  paused-Brain refusal. A Worker newer than this CLI is still refused. To",
  "  check: `brain health` reports the older Worker version, and `brain update`",
  "  reaches the paused deployment when the queue is empty.",
].join("\n");

assert.match(version, /^\d+\.\d+\.\d+$/, "package version must be a stable semantic version");
assert.equal(version, changelog.match(/^## (\d+\.\d+\.\d+) /m)?.[1], "the integrated candidate must use its own release identity");
assert.equal(packageLock.version, version, "package-lock top-level version drifted");
assert.equal(packageLock.packages?.[""]?.version, version, "package-lock root package version drifted");
assert.equal(manifestTemplate.brain?.version, version, "manifest template version drifted");
// The locked Wrangler runtime refuses any product lockfile whose root version
// differs from this reviewed constant, so a bump that leaves it behind makes
// field-prepare refuse the tree's own lockfile.
assert.equal(LOCKED_WRANGLER_LOCK_ROOT_VERSION, version,
  "locked Wrangler runtime lockfile root version drifted from the package");

// The worker carries its own version so health cannot report a number the
// deployed code does not have. That constant is only trustworthy while it
// matches the package, so it is pinned here with everything else.
const workerVersion = read("worker/src/lib/version.js").match(/WORKER_VERSION = "([^"]+)"/)?.[1];
assert.equal(workerVersion, version, "worker source version drifted from the package");
const preparedDate = currentEvidencePlan.match(/^- Prepared: (\d{4}-\d{2}-\d{2})$/m)?.[1];
assert.ok(preparedDate, "the current evidence plan must give its preparation date");
assert.match(changelog, new RegExp(`^## ${escapedVersion} \\(${preparedDate}\\)$`, "m"),
  "changelog has no dated current-version heading");
assert.match(currentEvidencePlan, new RegExp(`^# v${escapedVersion} candidate release evidence plan$`, "m"),
  "current candidate has no version-matched evidence plan");
assert.match(currentEvidencePlan, /Candidate source commit: unbound[\s\S]*?Field execution: none/,
  "the current plan must not imply final-SHA or field proof before either exists");
const incidentCounts = {
  total: updateIncidents.length,
  unresolved: updateIncidents.filter((item) => item.status !== "verified").length,
  deferred: updateIncidents.filter((item) => item.deferral?.version === version).length,
  closed: updateIncidents.filter((item) => item.status === "verified").length,
};
const smallNumberWords = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
];
const writtenCount = (count) => smallNumberWords[count] ?? String(count);
let developerCountChecks = 0;
function assertDeveloperIncidentCounts(document) {
  developerCountChecks += 1;
  assert.match(document, new RegExp(
    `${incidentCounts.total}-row release audit has ${incidentCounts.unresolved} unresolved incidents, ` +
    `${writtenCount(incidentCounts.deferred)} ${escapedVersion} deferrals, and ` +
    `${writtenCount(incidentCounts.closed)}\\s+` +
    "rows closed on reviewed evidence",
  ), "the developer status must report counts derived from the incident registry");
}
assertDeveloperIncidentCounts(developerReadme);
const plantedWrongCount = developerReadme.replace(
  `${incidentCounts.total}-row release audit`,
  `${incidentCounts.total + 1}-row release audit`,
);
assert.notEqual(plantedWrongCount, developerReadme,
  "the wrong-count probe must alter the developer status line");
assert.throws(() => assertDeveloperIncidentCounts(plantedWrongCount),
  /counts derived from the incident registry/,
  "a planted wrong count must fail the registry-derived check");
assert.equal(developerCountChecks, 2,
  "the count validator must reach both the green control and planted-wrong-count decision points");
// Acceptance-text counts by reference point, verified against the registry at
// each point when written. Since the held 0.4.8 candidate: UPDATE-006,
// UPDATE-012 and UPDATE-025 changed (ADR 007 and ADR 008) and UPDATE-044 was
// added. Since v0.4.6 also UPDATE-036 and UPDATE-037 changed and UPDATE-043
// was added. A later acceptance-text change must restate these counts in all
// three places.
for (const [label, document] of [
  ["update audit", updateAudit],
  ["candidate evidence plan", currentEvidencePlan],
  ["maintainer guide", maintainerGuide],
]) {
  assert.match(document,
    /Since the held 0\.4\.8\s+candidate,\s+three\s+acceptance\s+texts\s+changed\s+and\s+one\s+row\s+was\s+added[\s\S]*?UPDATE-006[\s\S]*?UPDATE-012[\s\S]*?UPDATE-025[\s\S]*?UPDATE-044/,
    `${label} must count three changed acceptance texts and one new row since the held 0.4.8 candidate`);
  assert.match(document,
    /Against the last shipped\s+release,\s+v0\.4\.6,\s+five\s+acceptance\s+texts\s+changed\s+and\s+two\s+rows\s+were\s+added[\s\S]*?UPDATE-043[\s\S]*?UPDATE-03[67][\s\S]*?UPDATE-03[67]/,
    `${label} must count five changed acceptance texts and two new rows since v0.4.6`);
}
// The disposable update gate is only meaningful at the scale that exercises the
// accelerated bootstrap path; a plan that drops it silently weakens the gate.
for (const [pattern, message] of [
  [new RegExp(`Prepare a separately reviewed ${escapedVersion} disposable-resource plan and exact\\s+teardown targets before creating anything`),
    "the current plan must require its own reviewed disposable-resource plan"],
  [/at least 6,001 direct-D1 documents\s+and chunks and at least 3,001 durable epoch admissions/,
    "the current plan must keep the accelerated paused-update scale requirement"],
  [/Interrupt the update at\s+the reviewed non-final point, resume through the supported path/,
    "the current plan must interrupt and resume the paused update"],
  [/restore a bookmark first/, "the current plan must forbid restoring a bookmark first"],
]) assert.match(currentEvidencePlan, pattern, message);
const ciTestJob = ciWorkflow.slice(
  ciWorkflow.indexOf("  test:"),
  ciWorkflow.indexOf("  preflight-traps:"),
);
const windowsRehearsalTestJob = windowsRehearsalWorkflow.slice(
  windowsRehearsalWorkflow.indexOf("  test:"),
  windowsRehearsalWorkflow.indexOf("  preflight-traps:"),
);
for (const [label, job] of [
  ["main CI", ciTestJob],
  ["Windows rehearsal", windowsRehearsalTestJob],
]) {
  assert.match(job,
    /actions\/checkout@[0-9a-f]+[\s\S]*?ref: \$\{\{ github\.sha \}\}[\s\S]*?fetch-depth: 2[\s\S]*?persist-credentials: false/,
    `${label} must fetch the candidate parent for the evidence-anchor shape check`);
  for (const output of [
    "package_version", "package_bytes", "package_file_count",
  ]) {
    assert.match(job, new RegExp(
      `EXPECTED_PACKAGE_${output.slice("package_".length).toUpperCase()}: \\$\\{\\{ needs\\.package\\.outputs\\.${output} \\}\\}`,
    ), `${label} must consume the producer's ${output} output`);
  }
  for (const [environmentName, output] of [
    ["EXPECTED_RUNTIME_IDENTITY_ARTIFACT_SHA256", "runtime_identity_artifact_sha256"],
    ["EXPECTED_RUNTIME_IDENTITY_ARTIFACT_BYTES", "runtime_identity_artifact_bytes"],
    ["EXPECTED_IDENTITY_SCHEME", "identity_scheme"],
    ["EXPECTED_RUNTIME_PAYLOAD_SHA256", "runtime_payload_sha256"],
  ]) {
    assert.match(job, new RegExp(
      `${environmentName}: \\$\\{\\{ needs\\.package\\.outputs\\.${output} \\}\\}`,
    ), `${label} must consume the producer's ${output} output`);
  }
  for (const name of [
    "FILENAME", "VERSION", "BYTES", "FILE_COUNT", "SHA256",
  ]) {
    assert.match(job, new RegExp(
      `echo "BRAIN_TESTED_PACKAGE_${name}=\\$[^"\\n]+" >> "\\$GITHUB_ENV"`,
    ), `${label} must expose ${name.toLowerCase()} to the evidence-anchor test`);
  }
  assert.match(job,
    /echo "BRAIN_TESTED_RUNTIME_IDENTITY_SCHEME=\$EXPECTED_IDENTITY_SCHEME" >> "\$GITHUB_ENV"/,
    `${label} must expose the runtime identity scheme to the evidence-anchor test`);
  assert.match(job,
    /echo "BRAIN_TESTED_RUNTIME_PAYLOAD_SHA256=\$EXPECTED_RUNTIME_PAYLOAD_SHA256" >> "\$GITHUB_ENV"/,
    `${label} must expose the runtime payload SHA-256 to the evidence-anchor test`);
}
assert.match(retiredEvidencePlan, /Status: superseded planning record; no field execution occurred/,
  "the consumed 0.4.7 planning identity must remain explicitly superseded and unexecuted");
assert.match(retiredEvidencePlan, /Superseded by: \[v0\.4\.8 candidate release evidence plan\]/,
  "the retired candidate must point to the current evidence lineage");

// Package identity cannot grant installation approval. The guide must bind
// exact bytes, and standalone bootstrap examples must not bypass that gate.
const normalizedReadme = readme.replaceAll("\r\n", "\n");
const installStart = normalizedReadme.indexOf("## Install it\n");
const installEnd = normalizedReadme.indexOf("\n## Set it up", installStart);
assert.ok(installStart >= 0 && installEnd > installStart,
  "the install guidance decision must inspect a nonempty real README section");
const installGuidance = normalizedReadme.slice(installStart, installEnd);
let installGuidanceChecks = 0;
function assertInstallGuidance(document) {
  installGuidanceChecks += 1;
  assert.match(document, new RegExp(
    `This package identifies itself as brain-installer ${escapedVersion}\\.`),
  "README must identify the current package without granting approval");
  assert.match(document, /match the exact approved package version, byte count and SHA-256/,
    "installation requires the guide's exact package fingerprint");
  assert.match(document, /If the page\s+is on hold, identifies a different package, or the required review is missing,\s+stop before changing anything/,
    "held, mismatched or unreviewed installation must stop");
  assert.match(document, /Earlier candidate records remain historical evidence for their exact bytes;\s+they do not authorize installation of this package/,
    "historical candidate evidence cannot approve changed bytes");
  assert.match(document, /This README does not supply a standalone bootstrap command/,
    "the README must direct installation to the approved guide");
  assert.doesNotMatch(document, /(?:npm(?:\.cmd)?\s+install\b|releases\/download\/)/,
    "the install section must not supply a standalone bootstrap or release URL");
  assert.match(document, /native package-identity\s+check and tiny LOCALAPPDATA physical-path probe before\s+the install command runs/,
    "Windows requires both native identity and physical-path proof before commands");
  assert.match(document, /If the window is packaged, redirected or cannot\s+be verified, stop before installing anything/,
    "unverified Windows contexts must stop");
  assert.match(document, /Do not use Run as administrator\s+or bypass Windows security controls\. Preserve any partial-install checkpoint\s+for review/,
    "guidance must preserve Windows security and partial-install evidence");
  assert.match(document, /Claude starts from the update page's Windows step\. The\s+reviewed helper starts the update through Task Scheduler at least privilege\.\s+If Task Scheduler refuses, the helper uses WMI to start the same worker in the\s+owner's session\./,
    "Claude must enter Windows updates through the reviewed Scheduler-first helper");
  assert.match(document, /The worker verifies its package identity and the physical\s+tools path before npm runs\./,
    "the detached update worker must verify its identity and physical tools path before npm");
}
assertInstallGuidance(installGuidance);
for (const [before, after, failure] of [
  ["byte count and SHA-256", "version only", /exact package fingerprint/],
  ["stop before changing anything", "continue anyway", /installation must stop/],
  ["they do not authorize installation", "they authorize installation", /historical candidate evidence/],
  ["physical-path probe", "environment string", /physical-path proof/],
  ["stop before installing anything", "continue installing", /Windows contexts must stop/],
  ["Preserve any partial-install checkpoint", "Discard any partial-install checkpoint", /partial-install evidence/],
  ["Task Scheduler at least privilege", "an elevated worker", /reviewed Scheduler-first helper/],
  ["physical\ntools path before npm runs", "tools path after npm runs", /detached update worker must verify/],
]) {
  const changed = installGuidance.replace(before, after);
  assert.notEqual(changed, installGuidance, "each negative arm must reach its copy decision");
  assert.throws(() => assertInstallGuidance(changed), failure);
}
const bootstrapProbe = `${installGuidance}\n\`\`\`sh\nnpm install ./package.tgz\n\`\`\`\n`;
assert.ok(bootstrapProbe.length > installGuidance.length,
  "the bootstrap refusal probe must add an actual command");
assert.throws(() => assertInstallGuidance(bootstrapProbe), /standalone bootstrap or release URL/);
assert.equal(installGuidanceChecks, 10,
  "the guidance validator must reach the green control and all nine negative decisions");

async function whatsnewStatusOutput(readStatus, options = {}) {
  const manifestPath = Object.prototype.hasOwnProperty.call(options, "manifestPath")
    ? options.manifestPath
    : resolve(ROOT, "templates/brain.manifest.json");
  const { discoverManifest } = options;
  const output = [];
  const originalLog = console.log;
  console.log = (...values) => output.push(values.join(" "));
  try {
    await cmdWhatsnew(manifestPath, { readStatus, discoverManifest, all: options.all });
  } finally {
    console.log = originalLog;
  }
  const rendered = output.join("\n");
  return options.full ? rendered : rendered.split("# What's new")[0];
}

const currentNotesOnly = await whatsnewStatusOutput(async () => ({
  status: "up_to_date", latest_version: version,
}), { full: true });
assert.match(currentNotesOnly, new RegExp(`## ${escapedVersion} \\(\\d{4}-\\d{2}-\\d{2}\\)`, "u"));
assert.deepEqual([...currentNotesOnly.matchAll(/^## (\d+\.\d+\.\d+)\b/gmu)].map(match => match[1]), [version],
  "whatsnew must show exactly one release heading for the installed version");
assert.ok(currentNotesOnly.includes("- A total can show how much a possible transfer or card payment adds to it. Check the amount beside income or spending."));
assert.ok(currentNotesOnly.includes("- If part of a payment came back, you see the amount and the day. Compare the return with the original payment."));
assert.ok(currentNotesOnly.includes("- A payment in both a linked bank file and the bank feed counts once when the two entries clearly match. Check payments near the end of your file."));
assert.ok(currentNotesOnly.includes("- When a bank starts answering again, your Brain checks each account for missed days. Check the first payment after a gap."));
assert.ok(currentNotesOnly.includes("- You can see when new files arrive while older ones are still loading. Check Sources for files that are waiting."));
assert.ok(currentNotesOnly.includes("- Mail answers use the same load time as the status report. Ask which emails could not be read to see the reasons recorded so far."));
assert.ok(currentNotesOnly.includes("- Your Brain hides private codes in supported email links. Open the original email to use the link."));
assert.ok(currentNotesOnly.includes("- Drive can keep loading other folders when one file needs attention. Check the waiting files after the next update."));
assert.ok(currentNotesOnly.includes("- A text conversation can appear while it is still being saved. Check for a note about missing messages."));
assert.ok(currentNotesOnly.includes("- Ask for next steps after a meeting to see any steps found in its notes."));
assert.ok(currentNotesOnly.includes("- Each bank now says in one line what is fine and in one line what is open. If there is something for you to do, you see one button. Check the Banks page."));
assert.ok(currentNotesOnly.includes("- You can connect another bank while the first one is still loading. Check that each bank has its own line on the Banks page."));
assert.ok(currentNotesOnly.includes("- If you have to connect a bank again, your Brain recognizes the payments it already has and lists only the others. Check the listed payments against your statement."));
assert.ok(currentNotesOnly.includes("- In the evening, a bank date no longer shows tomorrow’s day. It follows your own clock. Check the date next to your balance."));
assert.ok(currentNotesOnly.includes("- While older mail is still loading, new mail keeps coming in every half hour on your Mac. Check the time of your newest message."));
assert.ok(currentNotesOnly.includes("- If your Mac or Windows PC misses an update, it tries again every two hours for eight hours while you are signed in. Check Sources to see what still needs to load."));
assert.ok(currentNotesOnly.includes("- On a large Brain, a search with a date, source or category now finishes several times faster and no longer holds up everyone else. Try a question about last month’s mail."));
assert.ok(currentNotesOnly.includes("- If your Brain could not finish every part of a search, the first line of the answer now says so. Ask again after a few minutes."));
assert.ok(currentNotesOnly.includes("- When a long Google calendar is read again, appointments that changed lately come first. Check one that you changed this week."));
assert.ok(currentNotesOnly.includes("- If Google does not answer when Drive starts to load, your Brain asks up to three times before it waits for the next update. Check the latest file."));
assert.ok(currentNotesOnly.includes("- If a photo takes too long to read on three days, your Brain sets it aside and names it. Change the photo or ask to try again."));
assert.ok(currentNotesOnly.includes("- When you ask about one of your companies, the answer names money that moved between your own companies. It stays out of income and spending. Check which company paid the other."));
assert.ok(currentNotesOnly.includes("- A loan for which your bank sends only a balance is no longer shown as missing its history. Check the balance against your statement."));
assert.ok(currentNotesOnly.includes("- If one bank account does not match your records, your Brain names that account and its day, and says when your other linked accounts are fine. Ask “Do my bank balances match?” to check."));
assert.ok(currentNotesOnly.includes("- An update on Windows now waits up to three minutes while another program checks the new files. It also works when your Windows name has an & in it. Look for the final confirmation before closing the window."));
assert.ok(currentNotesOnly.includes("- An update no longer stops when your Mac’s daily job was not loaded. It loads the job again. Check the time of the last update the next day."));
assert.ok(currentNotesOnly.includes("- After you sign in to Google or Microsoft, select Enable to start loading. Check that each source you approved is listed."));
assert.ok(currentNotesOnly.includes("- The page for a replacement passkey now shows the name and address of your Brain. Check both before you create the passkey."));
assert.ok(currentNotesOnly.includes("- If your Mac loads Gmail each day, it also checks for new mail every half hour while awake. It saves messages first and starts on their attachments in the same check."));
assert.ok(currentNotesOnly.includes("- On Mac and Windows, older Gmail attachments load a few at a time. Check how many are waiting and which files your Brain could not read."));
assert.ok(currentNotesOnly.includes("- Google Drive checks for new files while older files wait for another try. Check the latest file and the waiting count."));
assert.ok(currentNotesOnly.includes("- Your morning update tells you what loaded, what is catching up and what needs your help. Look for the time of the last check."));
assert.ok(currentNotesOnly.includes("- If SimpleFIN does not answer, your Brain can try again later that day. Check the Banks page for a payment that posted late."));
assert.ok(currentNotesOnly.includes("- You can add older bank records from a file. Your installer can show you which payments would leave your totals before taking the file back out."));
assert.ok(currentNotesOnly.includes("- When you link an imported file to its bank account, they appear as one account. Check the total against your statement."));
assert.ok(currentNotesOnly.includes("- If a passkey does not work, the sign-in page tells you how to try again."));
assert.ok(currentNotesOnly.includes('- Your Brain warns you when storage reaches 85% full. At 92%, photos and older files can wait while new changes come in.'));
assert.ok(currentNotesOnly.includes('- Drive checks new changes first and can load several files at once. Check the latest documents while older files catch up.'));
assert.ok(currentNotesOnly.includes('- You can leave photos out of folder, Drive and Microsoft imports. Saved copies stay in your Brain. Scanned PDFs still follow your scan setting.'));
assert.ok(currentNotesOnly.includes('- Setup tries again after a brief interruption. Once your passkey is ready, follow the instruction to return to Setup.'));
assert.match(currentNotesOnly, /^- Ask for your last five emails or mail from today\..*skipped your inbox appears on its own line\.$/mu);
assert.match(currentNotesOnly, /^- Drive lists unreadable files and copies you kept by name on your computer\..*other files are up to date\.$/mu);
assert.match(currentNotesOnly, /^- If Gmail is your only saved mail, ask "What is my newest email\?" Check the subject and receipt time against your newest saved message\.$/mu);
assert.match(currentNotesOnly, /^- Long search results and answers now come in smaller pages\. Ask your assistant to continue reading a cited record from where it stopped\.$/mu);
assert.match(currentNotesOnly, /^- A source waiting for its next retry now leaves room for other scheduled imports\. Check when Gmail last ran while another source was waiting\.$/mu);
assert.match(currentNotesOnly, /^- The updated app shows when your newest saved Gmail message arrived\. If two messages tie, check both subjects and the shared receipt time\.$/mu);
assert.match(currentNotesOnly, /^- Ask for your newest email in Gmail\. Check the subject and receipt time against Gmail\./mu);
assert.match(currentNotesOnly, /^- If indexing holds up the start of an update, your assistant can wait 15 minutes and retry once in the same session\./mu);
assert.match(currentNotesOnly, /^- When a Gmail import resumes, it now checks saved messages in groups so it can reach waiting mail sooner\. Check import progress after the next run\.$/mu);
assert.match(currentNotesOnly, /^- If you approve a Drive folder and its parent, the cloud import now scans the folder once\. Check that files from both folders appear\.$/mu);
assert.match(currentNotesOnly, /^- If your computer cannot read one Drive photo, it can keep importing other files\. Check import progress for files waiting for another try\.$/mu);
assert.match(currentNotesOnly, /^- Ask about this month’s cash flow .*posted deposits and payments\..*cited transactions/mu);
assert.match(currentNotesOnly, /^- A bank difference stays visible until a complete update can check it again\./mu);
assert.match(currentNotesOnly, /^- Drive can keep scanning folders while older files wait for recovery\./mu);
assert.match(currentNotesOnly, /If a file could not be saved earlier, the daily import can now use the time left when the scan makes progress\. Check the entry count and any files still waiting\./u);
assert.match(currentNotesOnly, /^- If Cloudflare rejects your saved sign-in while the update checks for unfinished work, the update can refresh it once and check again\. Wait for the update to confirm it finished\.$/mu);
assert.match(currentNotesOnly, /^- If a money check needs a review, the update now tells you in one line\. Please ask your installer to review it, even if a help note was sent\.$/mu);
assert.match(currentNotesOnly, /^- If your Brain is briefly paused during an update, the update now tries again to confirm your daily import settings\. Check that your schedule still matches your choice\.$/mu);
assert.match(currentNotesOnly, /^- If an update is still finishing, daily imports may wait until the next scheduled run\. Check import progress after that run\.$/mu);
assert.match(currentNotesOnly, /^- If a daily update fails to start, you can still see when Gmail is catching up\. Check the failed update separately\.$/mu);
assert.match(currentNotesOnly, /^- Setup shows your Cloudflare sign-in code with the original capital and lowercase letters\. Enter it exactly as shown\.$/mu);
assert.equal(currentNotesOnly.match(/^- Setup shows your Cloudflare sign-in code /gmu)?.length, 1,
  "the current release notes must show the device code guidance exactly once");
assert.match(currentNotesOnly, /^- Setup checks the Workers plan for your selected Cloudflare account\. If the result is unclear, confirm the plan yourself\.$/mu);
assert.match(currentNotesOnly, /^- When you approve using the bank feed for overlapping dates, each bank debit can replace only one old file entry\. Check repeated purchases against your statement\.$/mu);
assert.match(currentNotesOnly, /^- While older imports continue, daily updates check for new Gmail messages and Drive changes first\. Check import progress to see what remains\.$/mu);
assert.match(currentNotesOnly, /^- Daily imports you approved keep running when you change sources\. Paused imports stay paused\.$/mu);
assert.match(currentNotesOnly, /^- You can search supported Gmail attachments\. Check the cited file and message for the original amount\.$/mu);
assert.match(currentNotesOnly, /^- Windows updates now wait for a slow start instead of stopping early\.$/mu);
assert.match(currentNotesOnly, /Update with one step, including owners installed through Setup/iu);
assert.doesNotMatch(currentNotesOnly, /Save a dated correction beside the original bank or document figure/iu);
assert.doesNotMatch(currentNotesOnly, /Owner notes can confirm a saved note after a brief database read lock/iu);
assert.doesNotMatch(currentNotesOnly, /Gmail adds new messages while it catches up on older mail/iu);
assert.doesNotMatch(currentNotesOnly, /Gmail resumes saved imports when attachment contents still need review/iu);
assert.doesNotMatch(currentNotesOnly, /Dropbox can read a selected team-space folder/iu);
assert.doesNotMatch(currentNotesOnly, /Gmail and Drive keep importing available items/iu);
assert.doesNotMatch(currentNotesOnly, /## 0\.4\.9\b/u,
  "whatsnew must not repeat the already delivered 0.4.9 notes in the current entry");
assert.doesNotMatch(currentNotesOnly, /## 0\.4\.6\b/u,
  "whatsnew must print only the current version by default");
const allNotes = await whatsnewStatusOutput(async () => ({
  status: "up_to_date", latest_version: version,
}), { full: true, all: true });
assert.match(allNotes, /Save a dated correction beside the original bank or document figure/iu);
assert.match(allNotes, /Owner notes can confirm a saved note after a brief database read lock/iu);
assert.match(allNotes, /Gmail adds new messages while it catches up on older mail/iu);
assert.match(allNotes, /Dropbox can read a selected team-space folder/iu);
assert.match(allNotes, /Drive can load again after the first account binding/iu);
assert.match(allNotes, /Gmail and Drive keep importing available items/iu);
assert.match(allNotes, /Every source gets its turn in the daily refresh/iu, "the previous release notes remain available with --all");
assert.match(allNotes, /## 0\.4\.6\b/u, "whatsnew --all must retain the full history");

let checkedInstalledVersion = null;
const heldOutput = await whatsnewStatusOutput(async ({ installedVersion }) => {
  checkedInstalledVersion = installedVersion;
  return { status: "release_held", installed_version: installedVersion };
});
assert.equal(checkedInstalledVersion, version, "whatsnew did not check the manifest's installed version");
assert.match(heldOutput, new RegExp(`You're on ${escapedVersion}\\. No newer version is out yet\\. Nothing to do\\.`),
  "whatsnew must make a held feed an informational nothing-to-do state");
assert.doesNotMatch(heldOutput, /up to date/i,
  "a held public channel cannot be reported as up to date");

const unavailableOutput = await whatsnewStatusOutput(async () => ({ status: "unavailable" }));
assert.match(unavailableOutput, /Unavailable is not current/i,
  "an unavailable release check must not become current");
assert.doesNotMatch(unavailableOutput, /up to date/i,
  "an unavailable release check cannot be reported as up to date");

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
try {
  for (const platform of ["linux", "win32"]) {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    const whatsnewLines = [];
    const originalLog = console.log;
    console.log = (...values) => whatsnewLines.push(values.join(" "));
    try {
      await cmdWhatsnew(null, { discoverManifest: () => null, all: true });
    } finally {
      console.log = originalLog;
    }
    const renderedWhatsnew = whatsnewLines.join("\n");
    // Git's Windows checkout may present CHANGELOG.md with CRLF line endings. The
    // complete-entry assertion is about owner-visible words and command rendering,
    // not the repository checkout's newline convention.
    const normalizedRenderedWhatsnew = renderedWhatsnew.replaceAll("\r\n", "\n");
    assert.ok(
      normalizedRenderedWhatsnew.includes(renderCliCommands(supervisedRecoveryChangelogText, { platform })),
      `whatsnew must render the complete supervised-recovery replacement text on ${platform}`,
    );
    assert.ok(
      normalizedRenderedWhatsnew.includes(renderCliCommands(followingChangelogControl, { platform })),
      `the following older-Worker control case must remain complete and render consistently on ${platform}`,
    );
    assert.doesNotMatch(
      normalizedRenderedWhatsnew,
      /install its own release, run .*brain deploy.*return it to active/is,
      `whatsnew must not retain the retired-runtime deploy remedy on ${platform}`,
    );
  }
} finally {
  Object.defineProperty(process, "platform", originalPlatform);
}

const stableOutput = await whatsnewStatusOutput(async () => ({
  status: "up_to_date", latest_version: version,
}));
assert.match(stableOutput, new RegExp(`public stable release channel confirms this brain is current at ${escapedVersion}`),
  "only exact stable-channel evidence may call the installed version current");

let discoveredWithoutArgument = false;
let noArgumentCheckedVersion = null;
const noArgumentOutput = await whatsnewStatusOutput(async ({ installedVersion }) => {
  noArgumentCheckedVersion = installedVersion;
  return { status: "release_held", installed_version: installedVersion };
}, {
  manifestPath: undefined,
  discoverManifest: (explicitPath) => {
    assert.equal(explicitPath, undefined, "the documented no-argument path must use install discovery");
    discoveredWithoutArgument = true;
    return { path: resolve(ROOT, "templates/brain.manifest.json"), source: "remembered" };
  },
});
assert.equal(discoveredWithoutArgument, true,
  "brain whatsnew without a manifest argument did not discover the installed Brain");
assert.equal(noArgumentCheckedVersion, version,
  "brain whatsnew without a manifest argument did not check the discovered installed version");
assert.match(noArgumentOutput, /No newer version is out yet/i,
  "the documented no-argument path must report the public release state");
assert.doesNotMatch(noArgumentOutput, /up to date/i,
  "the documented no-argument path cannot call a held release up to date");

let checkedWithoutManifest = false;
const missingManifestOutput = await whatsnewStatusOutput(async () => {
  checkedWithoutManifest = true;
  return { status: "up_to_date", latest_version: version };
}, {
  manifestPath: undefined,
  discoverManifest: () => null,
});
assert.equal(checkedWithoutManifest, false,
  "whatsnew cannot query release status without an installed version to compare");
assert.match(missingManifestOutput, /no installed Brain manifest could be read/i,
  "whatsnew must explain why no current-version claim can be made");

console.log(`current version consistency: package, lockfile, template, changelog, and README all use ${version}; ${installGuidanceChecks} installation guidance decisions passed`);
