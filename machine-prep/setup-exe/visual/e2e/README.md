# Hosted Windows standard-user calibration and installer stop

This is a candidate for a MAIN-dispatched GitHub Windows run. Local offline
checks do not prove a hosted desktop works. The run must first prove a usable
medium-integrity standard-user process before it launches the signed installer.
It stops at the visible, enabled **Sign in to Cloudflare** button, without
invoking it. Browser handoff, sign-in and resume are outside this run.

## Integrate and dispatch

MAIN copies `out/visual-e2e-rehearsal.yml` to
`.github/workflows/visual-e2e-rehearsal.yml` and the complete `out/e2e/` directory
to `machine-prep/setup-exe/visual/e2e/`, or applies `out/FIX.diff` to the full
matching checkout. The surrounding `visual/ui/flow.json` and product C# files
must exist; the supplied ZIP did not include them. No placeholder catalogue
belongs in the repository. The workflow runs both test files without filtering.

Run required repository gates before pushing the reviewed harness branch. MAIN
owns the push and dispatch. A new workflow needs to be discoverable on the
repository's default branch before a branch dispatch can work; use the existing
approved workflow registration process if it is not already there.

```bash
HARNESS_REF='<reviewed-harness-branch>'
EXE_URL='<HTTPS-URL-of-approved-signed-one-window-EXE>'
EXPECTED_SHA256='<independently-reviewed-64-hex-build-hash>'

gh workflow run visual-e2e-rehearsal.yml --ref "$HARNESS_REF" \
  -f exe_url="$EXE_URL" -f expected_sha256="$EXPECTED_SHA256"
gh run list --workflow visual-e2e-rehearsal.yml --branch "$HARNESS_REF" \
  --event workflow_dispatch --limit 5
RUN_ID='<id-of-that-dispatch>'
gh run watch "$RUN_ID" --exit-status
gh run download "$RUN_ID" --pattern "visual-e2e-rehearsal-$RUN_ID-*" \
  --dir "./visual-e2e-$RUN_ID"
```

Download the artifact even after a failed run. Never take the expected hash from
the download being tested. Before launching Setup, the controller requires that
hash, valid Authenticode and the exact existing publisher check. Setup launches
with the inherited supported `--skip-update` flag and rechecks its hash.

## Account and desktop mechanism

The administrator controller creates a random local account, adds it only to
the built-in Users group (resolved by SID), and confirms it is absent from the
Administrators group. Its random password remains only in process memory and
is passed directly to the Windows API; it is never a command-line argument,
environment variable, file, repository secret or artifact.

The controller must already be in a nonzero `WinSta0\Default` session with an
accessible input desktop. It grants only the new account SID window-station and
desktop access, plus modify access to disposable scratch, home and artifact
directories. Harness source gets read/execute access. Original desktop DACLs
are saved in memory. `CreateProcessWithLogonW` with `LOGON_WITH_PROFILE`, an
explicit `winsta0\default` desktop and a null environment starts the driver
under that account's actual profile. A sanitized tool PATH is supplied through
the controller config; runner credentials and environment are not inherited.

This shares the runner's existing desktop; it does not create a separate
Winlogon/Explorer session for the new account. No reboot, autologon, UAC change,
SYSTEM task, restricted administrator token, PsExec download or replacement
Explorer is used. A fresh standard account avoids depending on a filtered token
that UAC-disabled runners may not have.

The child measures its SID, `TokenIntegrityLevel` RID (exactly 8192), absence of
administrator membership, matching nonzero session, window station, thread
desktop and input-desktop name. A group check alone cannot pass. Setup's own
process token and session are measured too. Missing desktop permission or an
API failure remains a nonzero result; native failures include a static stage
marker and Win32 error number without arbitrary exception text.

Cleanup stops remaining processes owned by that disposable account, restores
both original desktop DACLs and removes the account. A cleanup failure makes
the run fail. Its profile and SID-specific file ACL entries die with the hosted
VM; profile files are not uploaded.

## Calibration must pass before Setup starts

A separate PowerShell process under the same account displays a native form
with a large red button and a random nonce in its label. The UIA driver:

1. Checks the form PID, SID, medium token and session, foregrounds it and finds
   the enabled on-screen button by AutomationId.
2. Reads `Before <nonce>` through UIA and copies the visible button pixels.
3. Invokes its UIA InvokePattern exactly once and reacquires the element until
   UIA reads `After <nonce>`.
4. Copies fresh visible button pixels and requires a red-to-green change across
   more than 70% of a grid of over 100 pixels, ordered capture/invoke times and
   different SHA-256 hashes. A hidden form, stale/blank image, wrong foreground,
   missing readback or inaccessible desktop fails.

`calibration.json` contains the measurements and capture hashes. The Node
policy must accept them before Setup is launched. Finalization rechecks the
receipt, hashes of both uploaded captures, worker/Setup token receipts, terminal
stop and event order. A late calibration, completed capture alone or claimed
complete event cannot make the run pass.

The form closes automatically after 45 seconds. The parent worker has an
18-minute limit, its controller a 19-minute wait and independent 120-second
screen/heartbeat watchdog, and video a 20-minute bound. The job retains the
35-minute limit and always-run summary/artifact steps.

## Installer scope and evidence

The inherited UIA path fills synthetic choices and uses the real native folder
picker for two invented local files. It can defer the separate Claude Code
connection and passkey setup through existing visible choices. It never
approves provider provisioning, a plan purchase, account selection or key entry.
At Cloudflare it reveals an off-screen sign-in button if needed, captures the
screen and rechecks the visible enabled control, then stops without invoking it.
Normal close is cleanup, not resume proof. No browser is launched by this harness.

The existing artifact name, retention and output paths are preserved:
`SUMMARY.md`, `timings.json`, `events.ndjson`, screenshots, `contact-sheet.png`,
`video.mp4`, `video-probe.json`, `build.json`, launcher logs and inventory,
`oauth-evidence.json` and `resume-evidence.json`. The last two explicitly say
`NOT_RUN` at the terminal stop. New files include `calibration.json`, both
calibration button PNGs, `desktop-token.json`, `setup-token.json`,
`stop-evidence.json` and `stop-uia.json`. Launcher logs are collected by the
standard-user worker from its own profile, not the administrator's profile.
Early failures retain partial evidence and cannot claim a visual pass.

A successful hosted run proves that this runner image and this account can
operate the calibrated desktop and reach the signed installer's pre-auth
Cloudflare screen. It does not prove a pristine owner machine, ordinary UAC or
SmartScreen, dependency absence, browser OAuth, consent, passkeys, account
access, deployment, ingestion, answer correctness, full installation or release
acceptance. The founder's owner-answer contract and full release gates remain
unchanged.

## MAIN's one-run decision

Inspect the native parser/C# compile step, both unfiltered Node suites,
`desktop-token.json`, `calibration.json`, matching visible before/after PNGs,
`setup-token.json`, terminal UIA/screenshot and playable video. If the hosted
runner lacks an interactive session or this standard-account calibration fails,
retain the failure evidence and drop hosted desktop automation at the time box.
Use hosted build/offline checks and a controlled Windows desktop VM for UI smoke.
Do not weaken the integrity, screenshot or readback guards to get green.

Local/native syntax checks in the complete checkout:

```powershell
$root = 'machine-prep/setup-exe/visual/e2e'
foreach ($file in (Get-ChildItem $root -Filter '*.ps1')) {
    $tokens = $null; $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors.Message -join "`n") }
}
Add-Type -Path (Join-Path $root 'hosted-native.cs')
node --check "$root/policy.mjs"
# Use a scratch HOME and BRAIN_NO_WRANGLER_LOGIN=1, as in the workflow.
node --test "$root/rehearsal.test.mjs" "$root/hosted-desktop.test.mjs"
```
