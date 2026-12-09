# Updating the visual installer

This is offline review material for scoreboard row S11. It has not been compiled, signed, installed or published. The original engine and its approval gates remain in copied sources. The supplied bank-free kit does not yet implement the entire approved storyboard.

## Change wording or help text

1. Open `ui/flow.json`. Each screen has a title, introduction and message. Shared labels, trust text, phases and step names are in this same file. Change words here.
2. Keep `schema: 1`. Increase the four-part Setup version for a release. The native build generates the executable version from this file; no C# edit is needed.
3. Until a measured install is approved, keep `timing.measured` false and use the approved welcome pill, “About 1.5 to 2 hours”. The bold line is “You're only needed for the sign-ins.” The five `steps[].estimateMinutes` values total 105 planning minutes. The bridge sums unfinished stages at each real event; the UI labels this “About N min left”. It is a planning estimate, not a measured countdown, and never advances on a timer. Replace estimates only with reviewed timing evidence. Keep `timing.totalMinutes` and `timing.evidence` null until then.
4. Use only the approved badge wording, with no pending labels. Windows shows “Microsoft-verified publisher”, “Insured”, and “Bank links through Plaid”. A future Mac renderer uses “Notarized by Apple” instead of the Windows badge. This is display copy approval; MAIN still verifies publisher, insurance, bank capability and platform release evidence before publication. No Mac host or notarization was built here. Keep technical preparation consent inside the collapsed “Installer details” disclosure. Original native safety and payment prompts remain intact.
5. Add a short entry to `CHANGES.md` and run `python3 refresh-integrity.py`. It updates the four UI file checksums, source pins and synthetic screen fixtures.
6. Run the offline UI self-test, then have MAIN run the screenshots and Windows gates in `NATIVE-RERUN.md`. For any node command, honor the packet's exact MAC-QUIET wait first.

The signed executable embeds the local UI, bridge, updater, host and SDK DLLs in a bundle with a signed manifest. The launcher verifies the complete allowlist and every hash before use. The native verifier separately compares embedded scripts and UI with the reviewed source. Editing an extracted temporary file does not create an approved release. Rebuild and sign the next Setup through the reviewed workflow.

## Change steps

The display order and labels live in `flow.json`. Rewording or reordering the display does not change what the engine does. To change real behavior, first add a reproducing test, then change the existing PowerShell stage and its corresponding event boundary. All safety and account approvals remain required. The renderer never runs a command, chooses an account, follows a sign-in URL, parses a private console or starts an automatic retry.

Each screen declares a current `progressStage`, permitted `allowedCompleted` ids, and a separate synthetic `previewCompleted` list. Only completed ids supplied by actual stage-boundary events become live ticks. The native host and UI reject completion regressions; conservative launcher completion requires the five engine stage ids. The displayed list includes bank history, documents and email throughout, keeping the denominator at eight; later product screens use `recordProgress` to validate these extra completions; full ready requires all eight. These extra stages stay behind the existing product-hook emission guard. Full ready remains blocked by the live bridge until product acceptance hooks exist. Phase completion also uses completed ids, not the current screen number.

Every event uses a screen id. Its message, phase, allowed actions and estimate come from the flow file. Only ids in `engineEmits` may be emitted during a real run. The pending storyboard screens are fixtures for design review, not running features. Add a product hook and proof before admitting one to `engineEmits`. See `SCREEN-MAP.md` and `PRODUCT-QUESTIONS.md`.

The complete path is still Setup prerequisites, verified ZIP, number 1, number 2, number 3, number 4, interactive Claude. Initial preparation consent appears once in the visual welcome. Product, private-account, safety and Ready confirmations remain separate. The original Ready confirmation is retained after the visual Ready screen, then Windows shows its own prompt. Remote control cannot approve Windows administrator prompts.

## Change the product package

The new Route A candidate is Setup 0.4.46.1 with the frozen C9 0.4.46 base. `candidate-pins.json` records the reviewed archive filename, SHA-256 and byte count, canonical identity filename/hash/size, and source commit. Keep those bytes unchanged. The four-part Setup version follows the version rule above; it does not recut the runtime archive.

Run the shared offline pin policy with `node ci/candidate-pins.cjs --plan`, or `ci/build-signed-candidate.ps1 -Root <visual-root> -Plan` on PowerShell. The plan accepts only this reviewed pin set and reports byte verification and build readiness separately. A pin-plan pass is not archive/identity/ZIP readback or a compiled installer.

The inherited embedded engine and numbered-kit fixtures still bind the legacy 0.4.36 package. The C9 archive, canonical identity bytes and rebuilt client ZIP receipt are not in this source handoff. Assembly deliberately stops before SDK preparation or compilation. MAIN must supply the reviewed C9 engine/ZIP binding and independent resource readback, preserving the live text Setup path and its runtime-package-pin.json. Do not relabel the legacy engine, edit its identity fixtures, or rebuild C9 to clear this stop. The existing engine-source byte-drift guard also requires a reviewed separation from the live text engine before that candidate can be assembled.

## First-use release setup on MAIN

The release driver is `release-installer.zsh`. It is a host-only integration draft; its live path has not run.

- Copy `release-config.example.json` to a private local config outside Git and supply approved checkout/workspace paths, repository slugs and executable host gate wrappers. Values are paths and identities, never secret values. The Google Desktop-app file is supplied separately by path and never printed.
- Integrate and review the workflow changes on each repository's default branch before the first dispatch. They dispatch from the default branch and build only the exact supplied source SHA. Artifact Signing still uses its protected environment and expected repository guard.
- Provide `dependencies/webview2-sdk.lock.json` in the installer repository. It must pin the official NuGet package URL, version, bytes, SHA-256 and all three x64/.NET DLL hashes. `webview2-sdk.lock.example.json` pins Microsoft.Web.WebView2 1.0.4370.26 with explicit PIN_ME byte-count/hash placeholders; it is not a release lock. Follow `WEBVIEW2-SDK.md`. Both package preparation and build check all three hashes and valid Microsoft Authenticode signatures. The protected signing workflow continues to sign only our EXE. No SDK package was fetched in this lane.
- Supply the original builder's complete baseline workspace: `inputs/client-bundle` package/identity/helpers, `patch_encoding.py`, the site baseline and reference site files, `baseline/setup-exe`, `What each file does.txt`, and the original site directory. These were not included in this packet. The original builder and verifier run as supplied on these inputs.
- Prepare clean, owner-approved `installer/<four-part-version>` branches in the two checkouts. The driver does not create branches, stash unrelated changes, merge a PR or publish. It fast-forwards those branches before rewriting generated material and stops if they are dirty or wrong.
- Set the smoke workflow's approved `INSTALLER_SITE_REPOSITORY` repository variable through the normal owner process. Its GitHub token must be able to read the candidate ZIP on that site branch. If cross-repository access is unavailable, the smoke stops. No credential is added by the driver.
- The installer host gate must cover Windows PowerShell 5.1 parsing and self-tests, x64 compilation and embedded-resource readback, privacy checks and rendered UI. The native signature gate must verify the downloaded candidate with Windows trust or an existing approved verifier. The site gate must validate the candidate page, immutable artifacts and pointer.

Dry-run, with no files, accounts or remote changes:

```zsh
zsh release-installer.zsh --dry-run package.tgz
```

After MAIN integrates and validates the driver and its inputs:

```zsh
zsh release-installer.zsh --config /approved/private-release-config.json --google-client /approved/desktop-app.json /approved/package.tgz
```

The execution path rebuilds with the supplied builder, runs its verifier and host gates, commits only installer sources/tests/UI/workflows, pushes the prepared installer branch, dispatches source-bound signing, waits for a successful non-skipped job, downloads and verifies the signed artifact, creates immutable candidate downloads and `setup-latest.json`, opens a draft site PR, requires nonempty green checks, and dispatches the original thirteen-stage fresh-Windows smoke with the signed candidate and pinned ZIP read from the site branch. It records run ids, source SHA and PR number. It never merges or publishes. A red step stops the script and preserves all earlier writes; inspect the receipt and remote state before manually resuming. Automatic resume is not implemented.

The first run must be rehearsed on disposable repositories/branches. The dry-run prints the plan; it does not validate real paths, prerequisites or logins.

## Self-update behavior

A visual Setup reads `https://financialbrain.ai/download/setup-latest.json` once before starting the engine. It accepts only a newer four-part version and an immutable HTTPS download on the same host, with no credentials, query, fragment or redirect. Pointer and download sizes are bounded. The file must match size and SHA-256, have Windows `Valid` trust, the exact expected publisher name, a timestamp certificate and the declared executable version. A read lock remains open through verification and process creation. The replacement starts with `--skip-update`, preventing a relaunch loop. Any check, transport or process-creation failure keeps the current Setup. It never changes the current file or installs over it.

The engine never starts before the startup update decision. After the visual host takes ownership the outer launcher cannot start a second text engine. Missing WebView2 runtime or pre-engine WebView initialization failure opens the original console path. Text-only compatibility builds intentionally omit the visual bundle and updater and are not the intended visual release.

Native verification of trust, timestamp semantics, read-lock compatibility and replacement process startup remains required. No self-update request was made here.

## Windows screenshot test mode, Setup 0.4.46.1

`FinancialBrainSetup-0.4.46.1.exe --render-screens C:\scratch\fresh-screens` uses the same local UI in the real WebView2 WinForms host. Supply an absolute path that does not exist. Test mode skips the updater, all setup operations, all action replies and text fallback. It exits 0 only after 132 captures and a complete receipt. Argument errors, missing runtime/SDK, render timeouts and capture failures exit 2. A partial output directory is preserved for review and must never be reused. Missing WebView2 during a normal launch still falls back to the original text flow.

The host loads each independent synthetic state at 1280x800, 1920x1080 and 390x844. It waits for matching screen/id/sequence acknowledgement after fonts and two paint frames before `CapturePreviewAsync(Png, stream)`. Capture does not start from NavigationStarting. It verifies actual viewport size, horizontal overflow, minimum visible text size and action height. PNG captures show the current viewport; MAIN also uses the existing full-page browser harness to inspect content below it. No private console output enters a fixture or screenshot.

The fresh-Windows smoke validates the candidate hash, byte count, publisher and timestamp, invokes `render-mode-self-test.ps1` against that candidate, and uploads `setup-exe-windows-screens`. The native test requires exact catalogue coverage, actual PNG headers/dimensions, varied captures and zero engine/fallback attempts. Existing output paths and malformed invocations are tested before and after a green capture. The signing workflow runs the two new offline renderer/message suites and the SDK trust mocks before compiling. MAIN must integrate these reviewed workflow drafts before dispatching them. None ran in this lane.

## Round 3 integration boundary

Follow `CI-RUN.md` and `ci/copy-map.json` for this round. The visual source tree is nested under `machine-prep/setup-exe/visual/`; its internal layout is preserved. Only `.github/workflows/visual-installer-ci.yml` is installed as a workflow for the initial run. Do not apply the inherited round 2 replacement signing/smoke drafts over the working text path.

The SDK example lock is now the CI input and additionally requires `sha512`, copied from NuGet catalog packageHash after MAIN verifies identity and SHA512 algorithm. SHA-256, byte size, exact members, all three DLL pins and Microsoft signatures remain mandatory. `ci/runtime-installer.lock.example.json` is needed only when the runner has no Runtime. It accepts a reviewed direct Microsoft delivery URL and pinned x64 standalone installer bytes, then requires Microsoft trust before runner-only installation.

`--test-text-fallback <fresh-absolute-output>` is fixture-only and bypasses updater/elevation before any setup path. The shared runtime decision is forced missing only by this explicit mode. It replaces only that process's fresh extracted setup script with a fixed sentinel child and records the reached fallback and child counters. Normal launches have no environment-variable override and retain the original text setup fallback. `--render-screens` stays fixture-only and never updates or runs setup. Capture-only window sizing permits the 1920x1080 test viewport even when the hosted desktop has a smaller monitor; the actual viewport/dimensions still must pass.

Keep signing in the protected `setup-exe-signing.yml`. After MAIN reviews a green run for the exact source, `ci/setup-exe-signing-extension.patch` is an optional additive extension against the original text-workflow snapshot. Its default-false input keeps the text steps intact. When enabled, all visual CI gates rerun before any visual signing; the visual EXE is signed and independently verified/uploaded separately. Existing OIDC/environment/repository guards are retained; the added visual signing step uses HTTPS for the same timestamp host, as shown in Microsoft's MSIX signing guide. The patch is not applied or included in the initial CI map. Rebase it manually if the real workflow differs. No signer, release pointer or live artifact was changed here.
