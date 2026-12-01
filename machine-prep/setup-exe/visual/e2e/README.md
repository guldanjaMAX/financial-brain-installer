# Visual end-to-end rehearsal

This manual workflow runs one signed one-window installer on a fresh
`windows-latest` desktop, records what it actually displays, presses **Sign in
to Cloudflare**, and stops without signing in. Use it to catch a missing
browser handoff before asking an owner to try a build.

## Dispatch any signed build and download its evidence

MAIN integrates the new workflow and scripts, then dispatches the reviewed
harness ref. A new `workflow_dispatch` workflow must first be discoverable on
the repository's default branch; a branch containing a new workflow alone may
not yet be dispatchable. This lane performs no push, dispatch or endpoint call.

From a checkout of the intended GitHub repository:

```bash
HARNESS_REF='<reviewed-harness-ref>'
EXE_URL='https://financialbrain.ai/install/preview/FinancialBrainSetup-OneWindow-0.4.36.exe'
EXPECTED_SHA256='<64-hex-sha256-from-the-approved-build-receipt>'

gh workflow run visual-e2e-rehearsal.yml --ref "$HARNESS_REF" \
  -f exe_url="$EXE_URL" -f expected_sha256="$EXPECTED_SHA256"

gh run list --workflow visual-e2e-rehearsal.yml --branch "$HARNESS_REF" \
  --event workflow_dispatch --limit 5

RUN_ID='<id-of-the-dispatch-just-created>'
gh run watch "$RUN_ID" --exit-status
# Download even when watch reports failure.
gh run download "$RUN_ID" --pattern "visual-e2e-rehearsal-$RUN_ID-*" \
  --dir "./visual-e2e-$RUN_ID"
```

Do not obtain the expected hash by trusting the same download being tested.
Both the SHA-256 and a valid Authenticode signature from **Financial Brain
LLC** are required before execution. An absent or wrong hash, invalid signature
or different publisher fails the run. No repository secrets are required.

The EXE is launched with its existing `--skip-update` flag so its updater cannot
substitute different bytes after verification. This exercises the downloaded
build's real onboarding and engine, while leaving the self-update path outside
this rehearsal's scope. Both initial launch and reopen recheck the EXE hash.

## What runs

- The workflow checks out the dispatched source SHA, parses all three new
  PowerShell scripts with the Windows PowerShell parser, and runs the offline
  Node decision tests. It uses the repository's existing 40-hex action pins.
- The video tool is the runner's `ffmpeg`, or Chocolatey's `ffmpeg` package if
  absent. This diagnostic dependency is not a product dependency or an EXE
  identity pin. `ffmpeg -version` is in the job log. There is no Playwright or
  Chrome installation, no browser rendering fixture, and no sign-in automation.
- `run.ps1` verifies the EXE, then starts `ffmpeg` with `gdigrab`, four frames per
  second and a hard 1,200-second bound. Fragmented MP4 preserves evidence after
  an interruption; normal completion also flushes the encoder and checks the
  resulting video stream with `ffprobe`.
- GitHub's shell may be elevated. The driver starts through the existing
  Explorer desktop's normal token when needed, then verifies it is the same
  runner user and is not elevated. There is no password, account creation,
  credential helper, `runas` or elevation bypass. No Explorer, inaccessible
  input desktop or inability to obtain the normal user token means FAIL.
- The owner path accepts local setup, fills synthetic names, selects **Claude
  by Anthropic (recommended)** for answers, **No** for scanned-PDF OCR, and
  selects `%USERPROFILE%\VisualE2ESynthetic` through the real native folder
  tree. The two seeded text/CSV files contain fixed invented data. A visible
  folder acknowledgement is required before reviewing the choices.
- The separate Claude Code sign-in can use the real **Continue without it**
  choice. It is distinct from the Claude answer-model option. **Set up later**
  is selected for a passkey if offered before the stop. Fresh installs normally
  offer passkeys after Cloudflare approval, so this run cannot reach that part.
- Every detected screen-title change gets a full Setup-window PNG, a visible
  WebView-area PNG (or native client-area PNG), and an event timestamp. Native
  folder selection, scrolling, the 30-second handoff and the resumed screen get
  extra named captures. PNGs must be nonuniform; a blocked or blank desktop is
  a failure. The contact sheet uses every full-window PNG with its screen title.
- Before pressing Cloudflare sign-in the driver snapshots processes and local
  listeners. For at least 30 seconds afterward it polls `Get-Process`,
  `Win32_Process.CommandLine` and `Get-NetTCPConnection`. PASS requires a new
  external browser process, identified by PID **and creation time**, carrying
  an exact HTTPS `dash.cloudflare.com/oauth...` or `/oauth2/...` URL. WebView2,
  unrelated browser processes, old processes and a listener alone cannot pass.
  URL query strings and fragments stay out of structured command-line evidence. New loopback or
  wildcard listeners are recorded as callback candidates, not proof of login.
- A new browser process is required by this packet. An existing browser that
  opens a tab without a readable new process command line may produce FAIL;
  it cannot be silently treated as proof. Very short-lived launch processes
  can also escape polling. Inspect the desktop video in either case.
- Even a failed browser check proceeds to normal close/reopen when automation
  is still functioning. The first Close may show the real recovery panel while
  the helper drains; subsequent Close requests wait for a normal exit. The
  harness never kills a process to obtain a successful resume verdict. Reopen
  must land on the original **Sign in to Cloudflare** screen with its button
  enabled and a new Setup PID. It does not replay welcome or review screens.

The driver's screen deadline is 120 seconds. A separate controller watchdog
enforces the same deadline if an automation call hangs. The desktop driver has
an 18-minute overall limit, the controller waits at most 19 minutes for it,
video lasts at most 20 minutes, and the workflow reserves time for cleanup and
artifact upload. Failures stay nonzero; no `continue-on-error` is used.

## Artifact and limitations

The artifact is named `visual-e2e-rehearsal-<run-id>-<attempt>` and retained for
seven days. Open `SUMMARY.md` or `contact-sheet.png` first. It contains:

- `screenshots/*.png`: full windows, visible page/native panels and desktop
  captures, with a sequence number and screen title in each filename.
- `contact-sheet.png`, `video.mp4`, `video-probe.json`, `timings.json`,
  `events.ndjson`, `build.json`, `oauth-evidence.json`, `resume-evidence.json`,
  and `SUMMARY.md` with each screen's time and separate browser/resume verdicts.
- `logs/`: new preview `launcher-*.log` files from
  `%LOCALAPPDATA%\FinancialBrainSetup\test-logs\<runner-user>`, and from the
  preferred `%PROGRAMDATA%\FinancialBrain\test-logs\<runner-user>` location
  when present, plus `%LOCALAPPDATA%\FinancialBrainSetup\interrupted-setup-v1.txt`
  if it still exists. These paths come from `SetupHelp.cs`. Logging to disk is
  preview-only; a non-preview build's absent launcher logs appear as zero
  counts in `logs/inventory.json`. Browser profiles, tokens, manifests and installer
  package caches are excluded. A normal close may clear the interruption note.

If trust, desktop, parser or tool setup fails early, the artifact contains the
failure summary and whatever evidence was available; it cannot contain screens
that never opened. Missing required capture files prevent an overall PASS.

**CDP premise:** `VisualLauncher.cs` calls `ClearBridgeEnvironment()` at startup
and clears `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`. `VisualHost.cs` also disables
developer tools. Setting the requested remote-debugging environment therefore
does not expose port 9222 in this source. The driver sets the requested value
but uses Windows UI Automation, without changing the EXE, registry, WebView
policies or installer bridge. A page PNG captures the **visible** document area;
it cannot show off-screen DOM content or claim Playwright full-page coverage.

This run can see owner-visible stops, button availability, external browser
launches, readable OAuth command-line evidence, candidate local callbacks,
screen timings and the actual reopen destination. It cannot establish account
login, consent, Workers Paid, creation, ingestion, answer correctness or final
installation. It cannot substitute for a standard-user PC's SmartScreen/UAC,
real credentials, Windows Hello hardware, or an owner's network policies.
The hosted image's Node/Git and WebView2 inventory also differs from a new
owner PC. There is no account operation beyond starting the sign-in handoff.

MAIN must inspect the first Windows run's desktop availability, Explorer token
handoff, native parser result, UIA control exposure, labelled captures, playable
video and close/resume outcome. A red run exposing a real installer defect is
useful evidence; do not change the test to turn that defect green.

Offline check (no browser or network):

```bash
node --check machine-prep/setup-exe/visual/e2e/policy.mjs
node --check machine-prep/setup-exe/visual/e2e/rehearsal.test.mjs
node --test machine-prep/setup-exe/visual/e2e/rehearsal.test.mjs
```
